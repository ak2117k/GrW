/**
 * JOBS contracts: night and background jobs, the self-review loop, and "ran but did nothing"
 * (seeded from docs/reviews/2026-11-29-full-check/jobs.md).
 */
import type { HealthContract, ProbeDeps, ProbeResult, RepairId } from '../domain/ops.types';
import { DAY_MS, HOUR_MS, JOB_NAMES, MIN_MS, REALERT_MIN, asDate, asNum, green, iso, red } from './probe-kit';
import { istYmd, nonTradingDaysBetween } from './window';
import { liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';

const JOB_LOOKBACK_MS = 8 * DAY_MS;
/** Slack on top of 2× period so a job is not red while its own run is in flight. */
const JOB_SLACK_MS = 30 * MIN_MS;
/** stopReasons that mean the model finished its answer. */
export const COMPLETE_STOP_REASONS = ['end_turn', 'stop_sequence'];
const FIX_TICKET_MAX_AGE_DAYS = 7;

/**
 * Every job seen in job_runs in the last 48 h has a SUCCESS within 2× its period. The period is the
 * job's own mean gap between recorded runs over 8 days; for daily-or-slower jobs each non-trading day
 * since the last success adds a day (Tue–Sat nightly jobs skip the weekend by design).
 */
const jobRunsSucceed: HealthContract = {
  id: 'jobs.job-runs-succeed',
  module: 'job-registry',
  files: ['apps/api/src/common/job-registry/job-run.repository.ts', 'apps/api/src/common/job-registry/cron-recorder.service.ts'],
  purpose: 'every job recorded in job_runs in the last 48 h has a SUCCESS within 2× its own period',
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const since = new Date(now.getTime() - JOB_LOOKBACK_MS);
    const seen = new Date(now.getTime() - 48 * HOUR_MS);
    const rows = await prisma.$queryRaw<
      Array<{ name: string; runs: unknown; first: unknown; last: unknown; lastOk: unknown; lastFailed: unknown }>
    >`
      /* ops:job-runs */
      SELECT "jobName" AS name,
             count(*) AS runs,
             min("startedAt") AS first,
             max("startedAt") AS last,
             max("startedAt") FILTER (WHERE outcome::text IN ('SUCCESS', 'SKIPPED_LEASE')) AS "lastOk",
             max("startedAt") FILTER (WHERE outcome::text = 'FAILED') AS "lastFailed"
      FROM "job_runs"
      WHERE "startedAt" >= ${since} AND outcome::text <> 'RUNNING'
      GROUP BY "jobName"
      HAVING max("startedAt") >= ${seen}`;
    const clock = liveSessionClock();
    const late: Array<{ name: string; overMin: number }> = [];
    for (const r of rows) {
      const runs = asNum(r.runs);
      const first = asDate(r.first);
      const last = asDate(r.last);
      const lastOk = asDate(r.lastOk);
      const period = runs >= 2 && first && last ? (last.getTime() - first.getTime()) / (runs - 1) : JOB_LOOKBACK_MS;
      if (!lastOk) {
        late.push({ name: r.name, overMin: Number.POSITIVE_INFINITY });
        continue;
      }
      const offDays = period >= 12 * HOUR_MS ? nonTradingDaysBetween(lastOk, now, 'NSE', clock) : 0;
      const allowed = 2 * period + offDays * DAY_MS + JOB_SLACK_MS;
      const since0k = now.getTime() - lastOk.getTime();
      if (since0k > allowed) late.push({ name: r.name, overMin: Math.round((since0k - allowed) / MIN_MS) });
    }
    const numbers = {
      jobsSeen48h: rows.length,
      late: late.length,
      lateJobs: late.map((l) => l.name).join(',') || null,
    };
    return late.length === 0
      ? green(numbers, `${rows.length} jobs, all succeeded within 2× their period`)
      : red(numbers, `${late.length} job(s) without a SUCCESS within 2× period: ${late.map((l) => (Number.isFinite(l.overMin) ? `${l.name} (+${l.overMin}m)` : `${l.name} (no success in 8 d)`)).join(', ')}`);
  },
};

/**
 * A named job's latest SUCCESS after a trading day reported outputCount > 0 ("SUCCESS with zero
 * output" is the silent no-op the hub fix-up was for weeks). Runs whose reference day (start − 12 h)
 * was not an NSE trading day are skipped: zero is right after a holiday.
 */
function outputCount(job: string, repairs: RepairId[], files: string[]): HealthContract {
  return {
    id: `jobs.output-count.${job}`,
    module: 'job-registry',
    files,
    purpose: `${job}: the latest SUCCESS after a trading day reports outputCount > 0 (not a silent no-op)`,
    when: 'always',
    severity: 'DATA',
    realertMin: REALERT_MIN.DATA,
    repairs,
    async probe({ prisma, now }: ProbeDeps): Promise<ProbeResult> {
      const since = new Date(now.getTime() - JOB_LOOKBACK_MS);
      const rows = await prisma.$queryRaw<Array<{ startedAt: unknown; outputCount: unknown }>>`
        /* ops:output-count */
        SELECT "startedAt", "outputCount" FROM "job_runs"
        WHERE "jobName" = ${job} AND "startedAt" >= ${since} AND outcome::text = 'SUCCESS'
        ORDER BY "startedAt" DESC LIMIT 8`;
      if (rows.length === 0) return red({ job, successes8d: 0 }, `${job}: no SUCCESS run recorded in job_runs in 8 days`);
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
      if (out === null) return red(numbers, `${job} run ${iso(at)} SUCCESS but reported no outputCount`);
      return out > 0
        ? green(numbers, `${job} wrote ${out} on its last run`)
        : red(numbers, `${job} run ${iso(at)} SUCCESS with outputCount 0 — ran and did nothing`);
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
  repairs: [`rerun-job:${JOB_NAMES.billingSweep}`],
  async probe({ prisma, now }: ProbeDeps) {
    const since = new Date(now.getTime() - 3 * DAY_MS);
    const rows = await prisma.$queryRaw<Array<{ outcome: string; startedAt: unknown; error: string | null }>>`
      /* ops:billing-sweep */
      SELECT outcome::text AS outcome, "startedAt", left(error, 200) AS error FROM "job_runs"
      WHERE "jobName" = ${JOB_NAMES.billingSweep} AND "startedAt" >= ${since} AND outcome::text <> 'RUNNING'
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
  purpose: 'the latest self-review diagnose answer is complete (stopReason end_turn/stop_sequence) and the run is not a truncated DONE/PARTIAL',
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: ['rerun-self-review-stage'],
  async probe({ prisma, now }: ProbeDeps) {
    const since = new Date(now.getTime() - JOB_LOOKBACK_MS);
    const runs = await prisma.$queryRaw<Array<{ status: string; error: string | null; sessionDate: string; startedAt: unknown }>>`
      /* ops:self-review-run */
      SELECT status, left(error, 200) AS error, session_date AS "sessionDate", started_at AS "startedAt"
      FROM "self_review_runs" WHERE started_at >= ${since}
      ORDER BY started_at DESC LIMIT 1`;
    const calls = await prisma.$queryRaw<Array<{ stopReason: string | null; outputTokens: unknown; createdAt: unknown }>>`
      /* ops:self-review-diagnose */
      SELECT "stopReason", "outputTokens", "createdAt" FROM "ai_calls"
      WHERE job = 'self-review.diagnose' AND "createdAt" >= ${since}
      ORDER BY "createdAt" DESC LIMIT 1`;
    const run = runs[0];
    const call = calls[0];
    const numbers = {
      runStatus: run?.status ?? null,
      runSession: run?.sessionDate ?? null,
      runError: run?.error ?? null,
      diagnoseStopReason: call?.stopReason ?? null,
      diagnoseOutputTokens: call ? asNum(call.outputTokens) : null,
      diagnoseAt: iso(asDate(call?.createdAt)),
    };
    if (!run) return red(numbers, 'no self-review run in 8 days');
    const problems: string[] = [];
    if (call && !COMPLETE_STOP_REASONS.includes(String(call.stopReason ?? ''))) {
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
  outputCount(JOB_NAMES.hubCandleFixup, [`rerun-job:${JOB_NAMES.hubCandleFixup}`], [
    'apps/api/src/modules/market-hub/candles/candle-store.ts',
    'apps/api/src/modules/market-hub/market-hub.service.ts',
  ]),
  outputCount(JOB_NAMES.oiHistoryBackfill, [`rerun-job:${JOB_NAMES.oiHistoryBackfill}`], [
    'apps/api/src/modules/mbm/services/oi-history-backfill.service.ts',
  ]),
  outputCount(JOB_NAMES.mbmExport, [], ['scripts/ops/mbm-export.sh']),
  outputCount(JOB_NAMES.selfReview, ['rerun-self-review-stage'], ['apps/api/src/modules/self-review/services/self-review.cron.ts']),
  billingSweep,
  selfReviewDiagnosis,
  fixTicketsStale,
  exitNoiseFollowed,
];
