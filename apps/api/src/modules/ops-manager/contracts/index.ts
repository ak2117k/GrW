/**
 * THE health-contract registry (ops manager, 2026-11-29): what "working" means for every part of GrW,
 * each as a read-only probe. Seeded from docs/reviews/2026-11-29-full-check/{infra,trading,data,jobs}.md.
 * Adding or changing a contract is a code change; the loop (Task 3) runs them, the repairs (Task 4) fix them.
 */
import type { HealthContract, RepairId } from '../domain/ops.types';
import { DATA_CONTRACTS } from './data';
import { INFRA_CONTRACTS } from './infra';
import { JOBS_CONTRACTS } from './jobs';
import { JOB_NAMES } from './probe-kit';
import { TRADING_CONTRACTS } from './trading';

export { JOB_NAMES };
export { windowOpen } from './window';

/** Jobs Task 4 builds a `rerun-job:<jobName>` repair for (window off-session, 2/day, cooldown 60). */
export const RERUN_JOB_NAMES: readonly string[] = Object.freeze([
  JOB_NAMES.hubCandleFixup,
  JOB_NAMES.instrumentMasterRefresh,
  JOB_NAMES.oiHistoryBackfill,
  JOB_NAMES.billingSweep,
]);

/** Every repair id a contract may name — mirrors Task 4's `buildRepairs` ids exactly. */
export const KNOWN_REPAIR_IDS: readonly RepairId[] = Object.freeze([
  ...RERUN_JOB_NAMES.map((n) => `rerun-job:${n}`),
  'reseed-levels',
  'reconnect-telegram-reader',
  'resubscribe-feed-token',
  'rerun-self-review-stage',
  'mark-stuck-exit-execution',
  'mark-stuck-desk-run',
]);

export const HEALTH_CONTRACTS: HealthContract[] = [
  ...TRADING_CONTRACTS,
  ...DATA_CONTRACTS,
  ...JOBS_CONTRACTS,
  ...INFRA_CONTRACTS,
];
