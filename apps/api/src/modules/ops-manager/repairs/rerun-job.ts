import type { JobTriggers, RepairContext, RepairOutcome } from '../domain/ops.types';
import type { RepairSpec } from './index';

/**
 * The jobs `rerun-job:<alias>` may re-run, and the job_runs names each may be registered under (first one the
 * triggers know wins). Named crons keep their @Cron name; unnamed ones are recorded as `Class.method` (Task 5).
 */
export const RERUN_JOBS: Readonly<Record<string, readonly string[]>> = {
  'hub-candle-fixup': ['hub-candle-fixup', 'MarketHubService.nightlyCandleFixup'],
  'instrument-master-refresh': ['instrument-master-refresh', 'InstrumentMasterRefreshCron.refreshDaily'],
  'oi-history-backfill': ['oi-history-backfill', 'OiHistoryBackfillService.onNightly'],
  'billing-sweep': ['billing-sweep', 'BillingSweepService.runDailySweep'],
};

/** How long a repair waits for a long job before reporting it started (the loop must keep its heartbeat). */
export const REPAIR_WAIT_MS = 60_000;

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 300);

/** The promise's value if it settles within `ms`, else `{ pending: true }`; the work keeps running either way. */
export async function settleWithin<T>(work: Promise<T>, ms: number): Promise<{ pending: false; value: T } | { pending: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ pending: true }>((resolve) => {
    timer = setTimeout(() => resolve({ pending: true }), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work.then((value) => ({ pending: false as const, value })), late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** `rerun-job:<alias>`: off-session only, 2 a day, 60 min apart. Re-runs the job through JOB_TRIGGERS. */
export function rerunJobSpec(alias: string, deps: { triggers?: JobTriggers; waitMs?: number }): RepairSpec {
  const candidates = RERUN_JOBS[alias] ?? [alias];
  return {
    id: `rerun-job:${alias}`,
    window: 'off-session',
    maxPerDay: 2,
    cooldownMin: 60,
    async act(_ctx: RepairContext): Promise<RepairOutcome> {
      if (!deps.triggers) return { outcome: 'SKIPPED', detail: { reason: 'JOB_TRIGGERS not wired' } };
      const known = new Set(deps.triggers.names());
      const jobName = candidates.find((n) => known.has(n));
      if (!jobName) return { outcome: 'SKIPPED', detail: { reason: 'job not registered', candidates: [...candidates] } };
      const run = deps.triggers.run(jobName);
      void run.catch(() => undefined);
      const r = await settleWithin(run, deps.waitMs ?? REPAIR_WAIT_MS);
      if (r.pending) return { outcome: 'DONE', detail: { jobName, pending: true, note: `still running after ${Math.round((deps.waitMs ?? REPAIR_WAIT_MS) / 1000)} s` } };
      if (r.value === 'RAN') return { outcome: 'DONE', detail: { jobName, result: r.value } };
      if (r.value === 'UNKNOWN_JOB') return { outcome: 'SKIPPED', detail: { jobName, reason: 'UNKNOWN_JOB' } };
      return { outcome: 'FAILED', detail: { jobName, result: r.value } };
    },
  };
}
