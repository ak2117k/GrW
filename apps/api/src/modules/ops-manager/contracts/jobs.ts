/**
 * JOBS contracts: night and background jobs, the self-review loop, and "ran but did nothing"
 * (seeded from docs/reviews/2026-11-29-full-check/jobs.md).
 */
import { Prisma } from '@prisma/client';
import type { HealthContract, ProbeDeps, ProbeResult, RepairId } from '../domain/ops.types';
import { DAY_MS, HOUR_MS, MIN_MS, REALERT_MIN, asDate, asNum, green, iso, jobCandidates, red, rerunJobId } from './probe-kit';
import { istMidnight, istYmd, lastDueTradingDay } from './window';
import { liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import { JOB_RUN_RETENTION_DAYS } from '../../../common/job-registry/job-run.types';
import { swingPlanOn } from '../../swing-plan/services/swing-plan.deps';
import { RERUN_JOBS } from '../repairs/rerun-job';

/** Schedules are learned over job_runs' whole retention (JOB_RUN_RETENTION_DAYS = 30)… */
const JOB_LEARN_MS = JOB_RUN_RETENTION_DAYS * DAY_MS;
/** …and misses are judged over the last 8 days (also the output-count lookback). */
const JOB_LOOKBACK_MS = 8 * DAY_MS;
const JOB_JUDGE_MS = JOB_LOOKBACK_MS;
/**
 * A run is an ops-manager rerun when it STARTED within this long BEFORE (or at) its `rerun-job:<alias>` DONE
 * ops_actions row: the loop stamps `at` after the repair returns, and the repair waits up to REPAIR_WAIT_MS (60 s)
 * for the job — so the run starts first, then the action row lands.
 */
export const RERUN_ATTRIBUTION_MS = 3 * MIN_MS;
/** jobName → Task 4 rerun alias, for every name an alias may record under (RERUN_JOBS). */
const ALIAS_OF_JOB: ReadonlyMap<string, string> = new Map(
  Object.entries(RERUN_JOBS).flatMap(([alias, names]) => names.map((job) => [job, alias] as [string, string])),
);
const RERUN_JOB_NAMES = [...ALIAS_OF_JOB.keys()];

/**
 * Jobs removed from the code. A removed job's rows stay in job_runs for the 30-day retention and its learned
 * schedule keeps it RED for about 3 weeks (until its last runs age out of the learning window) — on purpose: the
 * registry is NOT consulted, so a job that silently stopped registering can never silence itself. When a job is
 * deliberately retired, add its jobName here (or to env OPS_RETIRED_JOBS, comma list) and it is never judged.
 */
export const RETIRED_JOB_NAMES: readonly string[] = Object.freeze([
  // 2026-11-29: these crons were unnamed on useExisting-aliased classes, so they fired once per alias and the
  // recorder wrote them as `Class.method@<module>` (and `#2`). They are now named `Class.method`; the old names stop.
  ...[
    'usGiftNight', 'usGiftMorning', 'fii', 'fiiRetry', 'fiiOi', 'fiiOiRetry', 'preOpen', 'commoditiesDay', 'commoditiesLate',
  ].flatMap((m) => [`MarketCuesService.${m}@market-cues`, `MarketCuesService.${m}@trade-sentinel`]),
  ...['daily', 'every2h'].flatMap((m) => [`EventsService.${m}@market-events`, `EventsService.${m}@trade-sentinel`]),
  'OptionsChainService.cleanupOldSnapshots@options-chain',
  'OptionsChainService.cleanupOldSnapshots@ai-setups',
  ...['tick', 'pruneOiSnapshots'].flatMap((m) => [
    `SentinelRunnerService.${m}@trade-sentinel`,
    `SentinelRunnerService.${m}@trade-sentinel#2`,
  ]),
]);

/** RETIRED_JOB_NAMES ∪ OPS_RETIRED_JOBS (trimmed, read at call time). */
export function retiredJobNames(raw: string | undefined = process.env.OPS_RETIRED_JOBS): Set<string> {
  return new Set([...RETIRED_JOB_NAMES, ...String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean)]);
}

const IST_OFFSET_MS = 5.5 * HOUR_MS;
/** A scheduled hour only counts as missed once it is over by this much (the run may still be landing). */
const JOB_SLACK_MS = 30 * MIN_MS;
/** A job is RED once this many of its scheduled hours passed without a SUCCESS ("2× its period"). */
export const JOB_MISSED_SLOTS_RED = 2;
/** stopReasons that mean the model finished its answer. */
export const COMPLETE_STOP_REASONS = ['end_turn', 'stop_sequence'];
const FIX_TICKET_MAX_AGE_DAYS = 7;
/** Self-review for session D runs 00:30 IST on D+1: D's diagnosis is due by 01:00 IST on D+1. */
const SELF_REVIEW_DUE_MIN = 24 * 60 + 60;
/** A session's diagnose call comes after its close (NSE 15:30 IST). */
const SESSION_CLOSE_MIN = 15 * 60 + 30;

/** One job's runs in one IST (date, weekday, hour). */
export type SlotRow = {
  name: string;
  /** IST date 'YYYY-MM-DD' */
  ymd: string;
  /** IST weekday, 0 = Sunday */
  dow: unknown;
  /** IST hour 0–23 */
  hour: unknown;
  /** earliest start in this slot */
  first: unknown;
  ok: unknown;
  failed: unknown;
  running: unknown;
  /** SUCCESS/FAILED runs here NOT started by an ops-manager rerun — the only ones that teach the schedule. */
  learn: unknown;
  lastOk: unknown;
  lastRunning: unknown;
};

/** A raw job_runs row of a job in the rerun set. */
export interface RawRun {
  name: string;
  startedAt: unknown;
  outcome: string;
}

/** An ops_actions DONE row of a `rerun-job:<alias>` repair. */
export interface RerunAction {
  repairId: string;
  at: unknown;
}

/** Was `run` started by one of `actions`? Same alias (any of its jobNames) and startedAt ∈ (at − 3 min, at]. */
export function isRerunTriggered(run: RawRun, actions: readonly RerunAction[]): boolean {
  const alias = ALIAS_OF_JOB.get(run.name);
  const started = asDate(run.startedAt)?.getTime();
  if (!alias || started === undefined) return false;
  return actions.some((a) => {
    const at = asDate(a.at)?.getTime();
    return a.repairId === `rerun-job:${alias}` && at !== undefined && started > at - RERUN_ATTRIBUTION_MS && started <= at;
  });
}

const OK_OUTCOMES = new Set(['SUCCESS', 'SKIPPED_LEASE']);

/** Raw rerun-set runs + their rerun actions → the same (name, IST date, weekday, hour) rows the SQL returns. */
export function rerunSlotRows(runs: readonly RawRun[], actions: readonly RerunAction[]): SlotRow[] {
  const out = new Map<string, SlotRow & { okN: number; failedN: number; runningN: number; learnN: number }>();
  for (const run of runs) {
    const at = asDate(run.startedAt);
    if (!at) continue;
    const istAt = new Date(at.getTime() + IST_OFFSET_MS);
    const ymd = istAt.toISOString().slice(0, 10);
    const hour = istAt.getUTCHours();
    const key = `${run.name}|${ymd}|${hour}`;
    const row =
      out.get(key) ??
      ({ name: run.name, ymd, dow: istAt.getUTCDay(), hour, first: at, ok: 0, failed: 0, running: 0, learn: 0, lastOk: null, lastRunning: null, okN: 0, failedN: 0, runningN: 0, learnN: 0 } as SlotRow & {
        okN: number;
        failedN: number;
        runningN: number;
        learnN: number;
      });
    const outcome = String(run.outcome);
    const later = (prev: unknown) => !asDate(prev) || at > (asDate(prev) as Date);
    if (at < (asDate(row.first) as Date)) row.first = at;
    if (OK_OUTCOMES.has(outcome)) {
      row.okN++;
      if (later(row.lastOk)) row.lastOk = at;
    } else if (outcome === 'FAILED') row.failedN++;
    else if (outcome === 'RUNNING') {
      row.runningN++;
      if (later(row.lastRunning)) row.lastRunning = at;
    }
    if ((OK_OUTCOMES.has(outcome) || outcome === 'FAILED') && !isRerunTriggered(run, actions)) row.learnN++;
    out.set(key, row);
  }
  return [...out.values()].map(({ okN, failedN, runningN, learnN, ...r }) => ({ ...r, ok: okN, failed: failedN, running: runningN, learn: learnN }));
}

interface JobVerdict {
  name: string;
  missed: number;
  lastOk: Date | null;
  reason: 'NO_SUCCESS' | 'MISSED' | null;
}

/**
 * One job, judged on the schedule {@link learnSchedule} learns from its own rows (30 days), over the last 8.
 * RUNNING rows are neither successes nor failures. A RUNNING row newer than the last success and younger than
 * min(2× the job's period, 26 h) suppresses RED — a long run still in flight. The period is the job's own: its
 * history span (first row → now) over its run count. An orphan RUNNING row left by a deploy therefore suppresses
 * RED for at most that long; after it the job is judged on its successes alone.
 */
export function judgeJob(name: string, rows: SlotRow[], now: Date): JobVerdict {
  const clock = liveSessionClock();
  let lastOk: Date | null = null;
  let lastRunning: Date | null = null;
  let first: Date | null = null;
  let runs = 0;
  for (const r of rows) {
    const ok = asDate(r.lastOk);
    const run = asDate(r.lastRunning);
    const f = asDate(r.first);
    if (ok && (!lastOk || ok > lastOk)) lastOk = ok;
    if (run && (!lastRunning || run > lastRunning)) lastRunning = run;
    if (f && (!first || f < first)) first = f;
    runs += asNum(r.ok) + asNum(r.failed);
  }
  const span = first ? Math.max(HOUR_MS, now.getTime() - first.getTime()) : JOB_LEARN_MS;
  const period = span / Math.max(1, runs);
  const runningGrace = Math.min(2 * period, 26 * HOUR_MS);
  const covered = !!lastRunning && (!lastOk || lastRunning > lastOk) && now.getTime() - lastRunning.getTime() < runningGrace;
  if (!lastOk) return { name, missed: 0, lastOk, reason: covered ? null : 'NO_SUCCESS' };

  const schedule = learnSchedule(rows);
  // RED after 2 missed slots — or 1 for a job scheduled once a week (a weekly job's "2× period" is past the window).
  const threshold = Math.max(1, Math.min(JOB_MISSED_SLOTS_RED, schedule.size));
  const nowIst = now.getTime() + IST_OFFSET_MS;
  // Misses are judged over the last 8 days only, from the schedule learned over 30: a stopped job stays RED until
  // its last runs age out of the learning window (about 3 weeks) — see RETIRED_JOB_NAMES for removed jobs.
  const judgeFrom = Math.max(lastOk.getTime(), now.getTime() - JOB_JUDGE_MS) + IST_OFFSET_MS;
  let t = Math.floor(judgeFrom / HOUR_MS) * HOUR_MS + HOUR_MS;
  let missed = 0;
  for (let i = 0; t + HOUR_MS + JOB_SLACK_MS <= nowIst && i < 24 * 9; t += HOUR_MS, i++) {
    const d = new Date(t);
    const dow = d.getUTCDay();
    if (!schedule.has(`${dow}:${d.getUTCHours()}`)) continue;
    // An exchange holiday on a weekday: a trading-calendar job rightly skips it.
    if (dow >= 1 && dow <= 5 && !clock.isTradingDay('NSE', new Date(t - IST_OFFSET_MS + 30 * MIN_MS))) continue;
    missed++;
  }
  return { name, missed, lastOk, reason: missed >= threshold && !covered ? 'MISSED' : null };
}

/**
 * A job's schedule as `"<IST weekday>:<IST hour>"` keys, learned from its rows over the 30-day retention.
 * Only runs that may teach count (`learn`: SUCCESS/FAILED not started by an ops-manager rerun, and not
 * RUNNING). A weekday-hour is scheduled when it was seen on ≥ 2 different dates, or — for a job with a short
 * history (≥ 2 dates in all) — on at least half the dates the job ran. A stray run (boot, manual trigger, a
 * one-off on another weekday) therefore never adds a slot.
 */
export function learnSchedule(rows: SlotRow[]): Set<string> {
  const seen = new Map<string, Set<string>>();
  const allDates = new Set<string>();
  for (const r of rows) {
    if (asNum(r.learn) === 0) continue;
    allDates.add(r.ymd);
    const key = `${asNum(r.dow)}:${asNum(r.hour)}`;
    const dates = seen.get(key) ?? new Set<string>();
    dates.add(r.ymd);
    seen.set(key, dates);
  }
  const out = new Set<string>();
  for (const [key, dates] of seen) {
    if (dates.size >= 2 || (allDates.size >= 2 && dates.size * 2 >= allDates.size)) out.add(key);
  }
  return out;
}

/** Every job recorded in job_runs succeeds on its own schedule. */
const jobRunsSucceed: HealthContract = {
  id: 'jobs.job-runs-succeed',
  module: 'job-registry',
  files: ['apps/api/src/common/job-registry/job-run.repository.ts', 'apps/api/src/common/job-registry/cron-recorder.service.ts'],
  purpose: `every job in job_runs (schedule learned over 30 days) has a SUCCESS before ${JOB_MISSED_SLOTS_RED} of its scheduled hours (1 for a weekly job) pass without one in the last 8 days`,
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const since = new Date(now.getTime() - JOB_LEARN_MS);
    const rerunNames = Prisma.join(RERUN_JOB_NAMES);
    // job_runs."startedAt" is a naive UTC timestamp: every bound is converted explicitly (no session-TZ reliance).
    // Jobs outside the rerun set: aggregated in SQL to (jobName, IST date, weekday, hour) — nothing can mark them.
    const rows = await prisma.$queryRaw<SlotRow[]>`
      /* ops:job-runs */
      SELECT "jobName" AS name,
             to_char("startedAt" + interval '5 hours 30 minutes', 'YYYY-MM-DD') AS ymd,
             extract(dow FROM "startedAt" + interval '5 hours 30 minutes')::int AS dow,
             extract(hour FROM "startedAt" + interval '5 hours 30 minutes')::int AS hour,
             min("startedAt") AS first,
             count(*) FILTER (WHERE outcome::text IN ('SUCCESS', 'SKIPPED_LEASE')) AS ok,
             count(*) FILTER (WHERE outcome::text = 'FAILED') AS failed,
             count(*) FILTER (WHERE outcome::text = 'RUNNING') AS running,
             count(*) FILTER (WHERE outcome::text IN ('SUCCESS', 'SKIPPED_LEASE', 'FAILED')) AS learn,
             max("startedAt") FILTER (WHERE outcome::text IN ('SUCCESS', 'SKIPPED_LEASE')) AS "lastOk",
             max("startedAt") FILTER (WHERE outcome::text = 'RUNNING') AS "lastRunning"
      FROM "job_runs"
      WHERE "startedAt" >= (${since}::timestamptz AT TIME ZONE 'UTC') AND "jobName" NOT IN (${rerunNames})
      GROUP BY 1, 2, 3, 4`;
    // The rerun set (a few nightly jobs): raw rows + the ops-manager's rerun actions, matched in rerunSlotRows.
    const rerunRuns = await prisma.$queryRaw<RawRun[]>`
      /* ops:job-runs-rerun */
      SELECT "jobName" AS name, "startedAt", outcome::text AS outcome FROM "job_runs"
      WHERE "startedAt" >= (${since}::timestamptz AT TIME ZONE 'UTC') AND "jobName" IN (${rerunNames})`;
    const actions = await prisma.$queryRaw<RerunAction[]>`
      /* ops:rerun-actions */
      SELECT repair_id AS "repairId", at FROM "ops_actions"
      WHERE repair_id LIKE 'rerun-job:%' AND outcome = 'DONE' AND at >= ${since}`;
    const retired = retiredJobNames();
    const byJob = new Map<string, SlotRow[]>();
    const retiredSeen = new Set<string>();
    for (const r of [...rows, ...rerunSlotRows(rerunRuns, actions)]) {
      if (retired.has(r.name)) {
        retiredSeen.add(r.name);
        continue;
      }
      const list = byJob.get(r.name);
      if (list) list.push(r);
      else byJob.set(r.name, [r]);
    }
    const judged = [...byJob];
    const verdicts = judged.map(([name, rs]) => judgeJob(name, rs, now));
    const late = verdicts.filter((v) => v.reason !== null);
    const numbers = {
      jobsSeen30d: judged.length,
      retired: retiredSeen.size,
      late: late.length,
      lateJobs: late.map((l) => l.name).join(',') || null,
    };
    return late.length === 0
      ? green(numbers, `${judged.length} jobs, none missed ${JOB_MISSED_SLOTS_RED} scheduled runs`)
      : red(
          numbers,
          `${late.length} job(s) without a SUCCESS on schedule: ${late
            .map((l) => (l.reason === 'NO_SUCCESS' ? `${l.name} (no success in 30 d)` : `${l.name} (${l.missed} missed since ${iso(l.lastOk)})`))
            .join(', ')}`,
        );
  },
};

/**
 * A named job's latest SUCCESS after a trading day reported outputCount > 0 ("SUCCESS with zero
 * output" is the silent no-op the hub fix-up was for weeks). Runs whose reference day (start − 12 h)
 * was not an NSE trading day are skipped: zero is right after a holiday.
 */
function outputCount(alias: string, repairs: RepairId[], files: string[]): HealthContract {
  const names = jobCandidates(alias);
  return {
    id: `jobs.output-count.${alias}`,
    module: 'job-registry',
    files,
    purpose: `${alias}: the latest SUCCESS after a trading day reports outputCount > 0 (not a silent no-op)`,
    when: 'always',
    severity: 'DATA',
    realertMin: REALERT_MIN.DATA,
    repairs,
    async probe({ prisma, now }: ProbeDeps): Promise<ProbeResult> {
      const since = new Date(now.getTime() - JOB_LOOKBACK_MS);
      const rows = await prisma.$queryRaw<Array<{ startedAt: unknown; outputCount: unknown }>>`
        /* ops:output-count */
        SELECT "startedAt", "outputCount" FROM "job_runs"
        WHERE "jobName" IN (${Prisma.join(names)}) AND "startedAt" >= (${since}::timestamptz AT TIME ZONE 'UTC') AND outcome::text = 'SUCCESS'
        ORDER BY "startedAt" DESC LIMIT 8`;
      const job = names.join('|');
      if (rows.length === 0) return red({ job, successes8d: 0 }, `${alias}: no SUCCESS run recorded in job_runs in 8 days`);
      const clock = liveSessionClock();
      const pick = rows.find((r) => {
        const at = asDate(r.startedAt);
        return !!at && clock.isTradingDay('NSE', new Date(at.getTime() - 12 * HOUR_MS));
      });
      if (!pick) return green({ job, successes8d: rows.length }, 'no run after a trading day to judge');
      const at = asDate(pick.startedAt);
      const raw = pick.outputCount;
      const out = raw === null || raw === undefined ? null : asNum(raw);
      const numbers = { job, runAt: iso(at), refDay: at ? istYmd(new Date(at.getTime() - 12 * HOUR_MS)) : null, outputCount: out };
      if (out === null) return red(numbers, `${alias} run ${iso(at)} SUCCESS but reported no outputCount`);
      return out > 0
        ? green(numbers, `${alias} wrote ${out} on its last run`)
        : red(numbers, `${alias} run ${iso(at)} SUCCESS with outputCount 0 — ran and did nothing`);
    },
  };
}

const billingSweep: HealthContract = {
  id: 'jobs.billing-sweep-succeeds',
  module: 'billing',
  files: ['apps/api/src/modules/billing/billing-sweep.service.ts'],
  purpose: 'the 02:00 IST billing sweep (lapsed subscriptions) ends SUCCESS',
  when: 'always',
  severity: 'HYGIENE',
  realertMin: REALERT_MIN.HYGIENE,
  repairs: [rerunJobId('billing-sweep')],
  async probe({ prisma, now }: ProbeDeps) {
    const since = new Date(now.getTime() - 3 * DAY_MS);
    const names = jobCandidates('billing-sweep');
    const rows = await prisma.$queryRaw<Array<{ outcome: string; startedAt: unknown; error: string | null }>>`
      /* ops:billing-sweep */
      SELECT outcome::text AS outcome, "startedAt", left(error, 200) AS error FROM "job_runs"
      WHERE "jobName" IN (${Prisma.join(names)}) AND "startedAt" >= (${since}::timestamptz AT TIME ZONE 'UTC') AND outcome::text <> 'RUNNING'
      ORDER BY "startedAt" DESC LIMIT 1`;
    const r = rows[0];
    const at = asDate(r?.startedAt);
    const numbers = { lastOutcome: r?.outcome ?? null, lastRunAt: iso(at), error: r?.error ?? null };
    if (!r) return red(numbers, 'billing sweep has no recorded run in 3 days');
    return r.outcome === 'SUCCESS' ? green(numbers, 'last sweep SUCCESS') : red(numbers, `last billing sweep ${r.outcome}: ${r.error ?? ''}`.trim());
  },
};

const selfReviewDiagnosis: HealthContract = {
  id: 'jobs.self-review-diagnosis-complete',
  module: 'self-review',
  files: ['apps/api/src/modules/self-review/services/self-review.cron.ts', 'apps/api/src/modules/self-review/'],
  purpose:
    'the last closed session has a self-review run and a complete diagnose answer (stopReason end_turn/stop_sequence), not a truncated DONE/PARTIAL',
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: ['rerun-self-review-stage'],
  async probe({ prisma, now }: ProbeDeps) {
    const session = lastDueTradingDay(now, SELF_REVIEW_DUE_MIN);
    if (!session) return green({ session: null }, 'no closed session due');
    const closedAt = new Date(istMidnight(session).getTime() + SESSION_CLOSE_MIN * MIN_MS);
    const runs = await prisma.$queryRaw<Array<{ status: string; error: string | null; sessionDate: string; startedAt: unknown }>>`
      /* ops:self-review-run */
      SELECT status, left(error, 200) AS error, session_date AS "sessionDate", started_at AS "startedAt"
      FROM "self_review_runs" WHERE session_date = ${session} AND started_at >= ${closedAt}
      ORDER BY started_at DESC LIMIT 1`;
    const calls = await prisma.$queryRaw<Array<{ stopReason: string | null; outputTokens: unknown; createdAt: unknown }>>`
      /* ops:self-review-diagnose */
      SELECT "stopReason", "outputTokens", "createdAt" FROM "ai_calls"
      WHERE job = 'self-review.diagnose' AND "createdAt" >= (${closedAt}::timestamptz AT TIME ZONE 'UTC')
      ORDER BY "createdAt" DESC LIMIT 1`;
    const run = runs[0];
    const call = calls[0];
    const numbers = {
      session,
      sessionDate: run?.sessionDate ?? null,
      runStatus: run?.status ?? null,
      runError: run?.error ?? null,
      diagnoseStopReason: call?.stopReason ?? null,
      diagnoseOutputTokens: call ? asNum(call.outputTokens) : null,
      diagnoseAt: iso(asDate(call?.createdAt)),
    };
    if (!run) return red(numbers, `no self-review run for session ${session}`);
    const problems: string[] = [];
    if (!call) problems.push(`no self-review.diagnose call since session ${session} closed`);
    else if (!COMPLETE_STOP_REASONS.includes(String(call.stopReason ?? ''))) {
      problems.push(`last diagnose stopped: ${call.stopReason ?? 'null (error)'}`);
    }
    const err = String(run.error ?? '').toLowerCase();
    if (run.status === 'PARTIAL' || run.status === 'FAILED') problems.push(`run ${run.sessionDate} status ${run.status}`);
    else if (run.status === 'DONE' && /max_tokens|stopped|trunc/.test(err)) problems.push(`run ${run.sessionDate} DONE with truncation: ${run.error}`);
    return problems.length === 0 ? green(numbers, `run ${run.sessionDate} ${run.status}, diagnosis complete`) : red(numbers, problems.join('; '));
  },
};

const fixTicketsStale: HealthContract = {
  id: 'jobs.fix-tickets-not-stale',
  module: 'self-review',
  files: ['apps/api/src/modules/self-review/'],
  purpose: `no fix_tickets row stays OPEN for more than ${FIX_TICKET_MAX_AGE_DAYS} days`,
  when: 'always',
  severity: 'HYGIENE',
  realertMin: REALERT_MIN.HYGIENE,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const before = new Date(now.getTime() - FIX_TICKET_MAX_AGE_DAYS * DAY_MS);
    const rows = await prisma.$queryRaw<Array<{ n: unknown; oldest: unknown; cost: unknown }>>`
      /* ops:fix-tickets */
      SELECT count(*) AS n, min(first_seen) AS oldest, coalesce(sum(cost_rupees), 0) AS cost
      FROM "fix_tickets" WHERE status = 'OPEN' AND first_seen < ${before}`;
    const n = asNum(rows[0]?.n);
    const numbers = { openOver7d: n, oldestFirstSeen: iso(asDate(rows[0]?.oldest)), costRupees: Math.round(asNum(rows[0]?.cost)) };
    return n === 0 ? green(numbers, 'no stale fix ticket') : red(numbers, `${n} fix ticket(s) OPEN > ${FIX_TICKET_MAX_AGE_DAYS} days`);
  },
};

/** Exit shadow record: every exit-noise read gets its +30 min underlying price (stock underlyings were missing). */
const exitNoiseFollowed: HealthContract = {
  id: 'jobs.exit-noise-followed',
  module: 'exit-noise',
  files: ['apps/api/src/modules/exit-noise/exit-noise-follow.cron.ts'],
  purpose: 'every exit_noise_reads row older than 2 h has underlying_after_30m filled',
  when: 'always',
  severity: 'HYGIENE',
  realertMin: REALERT_MIN.HYGIENE,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const from = new Date(now.getTime() - 7 * DAY_MS);
    const to = new Date(now.getTime() - 2 * HOUR_MS);
    const rows = await prisma.$queryRaw<Array<{ total: unknown; missing: unknown }>>`
      /* ops:exit-noise */
      SELECT count(*) AS total, count(*) FILTER (WHERE underlying_after_30m IS NULL) AS missing
      FROM "exit_noise_reads" WHERE exit_at >= ${from} AND exit_at < ${to}`;
    const total = asNum(rows[0]?.total);
    const missing = asNum(rows[0]?.missing);
    const numbers = { reads7d: total, missingAfter30m: missing };
    return missing === 0 ? green(numbers, `${total} reads all followed`) : red(numbers, `${missing}/${total} exit-noise reads never got their +30 min underlying price`);
  },
};

/** The swing plan's evening job processed the last trading day by 08:00 the next morning. */
const swingPlanProcessed: HealthContract = {
  id: 'jobs.swing-plan-processed',
  module: 'swing-plan',
  files: ['apps/api/src/modules/swing-plan/services/swing-plan-nightly.service.ts'],
  purpose: 'with SWING_PLAN=paper, the last trading day is in swing_plan_days by 08:00 IST the next morning',
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    if (!swingPlanOn()) return green({ last: null }, 'SWING_PLAN is off');
    const rows = await prisma.$queryRaw<Array<{ last: string | null }>>`
      /* ops:swing-plan */
      SELECT max(day) AS last FROM "swing_plan_days"`;
    const last = rows[0]?.last ?? null;
    const due = (lastDueTradingDay(now, (24 + 8) * 60) ?? '').replace(/-/g, '');
    const numbers = { last, due };
    return last !== null && last >= due ? green(numbers, `processed to ${last}`) : red(numbers, `swing plan last processed ${last ?? 'nothing'}, expected ${due}`);
  },
};

export const JOBS_CONTRACTS: HealthContract[] = [
  jobRunsSucceed,
  outputCount('hub-candle-fixup', [rerunJobId('hub-candle-fixup')], [
    'apps/api/src/modules/market-hub/candles/candle-store.ts',
    'apps/api/src/modules/market-hub/market-hub.service.ts',
  ]),
  outputCount('oi-history-backfill', [rerunJobId('oi-history-backfill')], ['apps/api/src/modules/mbm/services/oi-history-backfill.service.ts']),
  outputCount('self-review', ['rerun-self-review-stage'], ['apps/api/src/modules/self-review/services/self-review.cron.ts']),
  billingSweep,
  selfReviewDiagnosis,
  fixTicketsStale,
  exitNoiseFollowed,
  swingPlanProcessed,
];
