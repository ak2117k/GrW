import type { RepairContext, RepairOutcome } from '../domain/ops.types';
import type { RepairSpec } from './index';
import { REPAIR_WAIT_MS, settleWithin } from './rerun-job';

/** SelfReviewRunService.run (already public: the admin backfill path). */
export interface SelfReviewRerunner {
  run(now: Date, trigger: string, opts: { session?: string }): Promise<{ started: boolean; runId?: string; session?: string; reason?: string }>;
}

/** The only stage that fails on its own: the AI diagnosis (scoring re-runs idempotently with it). */
export const RERUNNABLE_STAGES = ['diagnose'] as const;

/**
 * `rerun-self-review-stage`: off-session and never within 60 min of the next venue open, once a day. Re-runs the session's review (`numbers.session` /
 * `numbers.sessionDate`, else the last closed session) through the runner's backfill path: scoring upserts are
 * idempotent and the diagnosis re-runs because a PARTIAL run is not a DONE one.
 */
export function rerunSelfReviewStageSpec(deps: { selfReview?: SelfReviewRerunner; waitMs?: number }): RepairSpec {
  return {
    id: 'rerun-self-review-stage',
    window: 'off-session',
    maxPerDay: 1,
    cooldownMin: 0,
    startLeadMin: 60,
    async act(ctx: RepairContext): Promise<RepairOutcome> {
      if (!deps.selfReview) return { outcome: 'SKIPPED', detail: { reason: 'self-review runner not wired' } };
      const stage = typeof ctx.numbers.stage === 'string' ? ctx.numbers.stage : 'diagnose';
      if (!(RERUNNABLE_STAGES as readonly string[]).includes(stage)) return { outcome: 'SKIPPED', detail: { reason: `stage ${stage} is not re-runnable`, stage } };
      const raw = ctx.numbers.session ?? ctx.numbers.sessionDate;
      const session = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : undefined;
      const run = deps.selfReview.run(ctx.now, 'ops-repair', session ? { session } : {});
      void run.catch(() => undefined);
      const r = await settleWithin(run, deps.waitMs ?? REPAIR_WAIT_MS);
      if (r.pending) return { outcome: 'DONE', detail: { stage, session: session ?? null, pending: true } };
      const out = r.value;
      if (!out.started) return { outcome: 'SKIPPED', detail: { stage, session: session ?? null, reason: out.reason ?? 'not started' } };
      return { outcome: 'DONE', detail: { stage, session: out.session ?? session ?? null, runId: out.runId ?? null } };
    },
  };
}
