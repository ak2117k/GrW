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
import { RERUN_JOBS } from '../repairs/rerun-job';

const JOB_LOOKBACK_MS = 8 * DAY_MS;
/** Schedules are learned over job_runs' whole retention (JOB_RUN_RETENTION_DAYS = 30)… */
const JOB_LEARN_MS = JOB_RUN_RETENTION_DAYS * DAY_MS;
/** …and misses are judged over the last 8 days. */
const JOB_JUDGE_MS = 8 * DAY_MS;
/** A job_runs row started this soon after an ops-manager `rerun-job:<alias>` DONE action was triggered by it. */
const RERUN_ATTRIBUTION_MS = 2 * MIN_MS;
/** (jobName, alias) for every name a Task 4 rerun alias may record under. */
const RERUN_PAIRS: ReadonlyArray<{ job: string; alias: string }> = Object.entries(RERUN_JOBS).flatMap(([alias, names]) =>
  names.map((job) => ({ job, alias })),
);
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

type SlotRow = {
  name: string;
  /** IST hour bucket as a naive timestamp: its UTC fields are the IST wall clock. */
  slot: unknown;
  ok: unknown;
  failed: unknown;
  running: unknown;
  /** SUCCESS/FAILED runs here NOT started by an ops-manager rerun — the only ones that teach the schedule. */
  learn: unknown;
  lastOk: unknown;
  lastRunning: unknown;
};

interface JobVerdict {
  name: string;
  missed: number;
  lastOk: Date | null;
  reason: 'NO_SUCCESS' | 'MISSED' | null;
}

/**
 * One job, judged on the schedule {@link learnSchedule} learns from its own rows (30 days), over the last 8.
 * RUNNING rows are neither successes nor failures. A RUNNING row newer than the last success and younger than
 * min(2× the job's period, 26 h) suppresses RED — a long run still in flight. An orphan RUNNING row left by a
 * deploy therefore suppresses RED for at most that long; after it the job is judged on its successes alone.
 */
export function judgeJob(name: string, rows: SlotRow[], now: Date): JobVerdict {
  const clock = liveSessionClock();
  let lastOk: Date | null = null;
  let lastRunning: Date | null = null;
  let runs = 0;
  for (const r of rows) {
    const ok = asDate(r.lastOk);
    const run = asDate(r.lastRunning);
    if (ok && (!lastOk || ok > lastOk)) lastOk = ok;
    if (run && (!lastRunning || run > lastRunning)) lastRunning = run;
    runs += asNum(r.ok) + asNum(r.failed);
  }
  const period = JOB_LEARN_MS / Math.max(1, runs);
  const runningGrace = Math.min(2 * period, 26 * HOUR_MS);
  const covered = !!lastRunning && (!lastOk || lastRunning > lastOk) && now.getTime() - lastRunning.getTime() < runningGrace;
  if (!lastOk) return { name, missed: 0, lastOk, reason: covered ? null : 'NO_SUCCESS' };

  const schedule = learnSchedule(rows);
  // RED after 2 missed slots — or 1 for a job scheduled once a week (a weekly job's "2× period" is past the window).
  const threshold = Math.max(1, Math.min(JOB_MISSED_SLOTS_RED, schedule.size));
  const nowIst = now.getTime() + IST_OFFSET_MS;
  // Misses are judged over the last 8 days only, but from the schedule learned over 30: a stopped job stays RED.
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
    const slot = asDate(r.slot);
    if (!slot || asNum(r.learn) === 0) continue;
    const date = slot.toISOString().slice(0, 10);
    allDates.add(date);
    const key = `${slot.getUTCDay()}:${slot.getUTCHours()}`;
    const dates = seen.get(key) ?? new Set<string>();
    dates.add(date);
    seen.set(key, dates);
  }
  const out = new Set<string>();
  for (const [key, dates] of seen) {
    if (dates.size >= 2 || (allDates.size >= 2 && dates.size * 2 >= allDates.size)) out.add(key);
  }
  return out;
}

/** Every job recorded in job_runs in the 8-day lookback succeeds on its own schedule. */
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
    const pairs = Prisma.join(RERUN_PAIRS.map((p) => Prisma.sql`(${p.job}, ${p.alias})`));
    const window = `${RERUN_ATTRIBUTION_MS / 1000} seconds`;
    // `triggered`: started within 2 min after an ops-manager rerun of this job (ops_actions DONE) — such runs
    // still count as successes but never teach the schedule.
    const rows = await prisma.$queryRaw<SlotRow[]>`
      /* ops:job-runs */
      SELECT x.name,
             date_trunc('hour', x."startedAt" + interval '5 hours 30 minutes') AS slot,
             count(*) FILTER (WHERE x.outcome IN ('SUCCESS', 'SKIPPED_LEASE')) AS ok,
             count(*) FILTER (WHERE x.outcome = 'FAILED') AS failed,
             count(*) FILTER (WHERE x.outcome = 'RUNNING') AS running,
             count(*) FILTER (WHERE x.outcome IN ('SUCCESS', 'SKIPPED_LEASE', 'FAILED') AND NOT x.triggered) AS learn,
             max(x."startedAt") FILTER (WHERE x.outcome IN ('SUCCESS', 'SKIPPED_LEASE')) AS "lastOk",
             max(x."startedAt") FILTER (WHERE x.outcome = 'RUNNING') AS "lastRunning"
      FROM (
        SELECT j."jobName" AS name, j."startedAt", j.outcome::text AS outcome,
               EXISTS (
                 SELECT 1 FROM "ops_actions" a
                 JOIN (VALUES ${pairs}) AS rr(job, alias) ON a.repair_id = 'rerun-job:' || rr.alias
                 WHERE rr.job = j."jobName" AND a.outcome = 'DONE' AND a.at >= ${since}
                   AND j."startedAt" >= a.at AND j."startedAt" < a.at + ${window}::interval
               ) AS triggered
        FROM "job_runs" j
        WHERE j."startedAt" >= ${since}
      ) x
      GROUP BY 1, 2`;
    const byJob = new Map<string, SlotRow[]>();
    for (const r of rows) {
      const list = byJob.get(r.name);
      if (list) list.push(r);
      else byJob.set(r.name, [r]);
    }
    const verdicts = [...byJob].map(([name, rs]) => judgeJob(name, rs, now));
    const late = verdicts.filter((v) => v.reason !== null);
    const numbers = {
      jobsSeen30d: byJob.size,
      late: late.length,
      lateJobs: late.map((l) => l.name).join(',') || null,
    };
    return late.length === 0
      ? green(numbers, `${byJob.size} jobs, none missed ${JOB_MISSED_SLOTS_RED} scheduled runs`)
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
        WHERE "jobName" IN (${Prisma.join(names)}) AND "startedAt" >= ${since} AND outcome::text = 'SUCCESS'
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
      WHERE "jobName" IN (${Prisma.join(names)}) AND "startedAt" >= ${since} AND outcome::text <> 'RUNNING'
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
      WHERE job = 'self-review.diagnose' AND "createdAt" >= ${closedAt}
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
];
