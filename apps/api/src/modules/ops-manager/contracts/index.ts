/**
 * THE health-contract registry (ops manager, 2026-11-29): what "working" means for every part of GrW,
 * each as a read-only probe. Seeded from docs/reviews/2026-11-29-full-check/{infra,trading,data,jobs}.md.
 * Adding or changing a contract is a code change; the loop (Task 3) runs them, the repairs (Task 4) fix them.
 */
import type { HealthContract, RepairId } from '../domain/ops.types';
import { REPAIR_IDS } from '../repairs';
import { DATA_CONTRACTS } from './data';
import { INFRA_CONTRACTS } from './infra';
import { JOBS_CONTRACTS } from './jobs';
import { PLAN_CONTRACTS } from './plans';
import { JOB_CANDIDATES } from './probe-kit';
import { TRADING_CONTRACTS } from './trading';

export { JOB_CANDIDATES };
export { windowOpen } from './window';

/** Every repair id a contract may name: Task 4's exported REPAIR_IDS (buildRepairs' ids), not a copy. */
export const KNOWN_REPAIR_IDS: readonly RepairId[] = REPAIR_IDS;

export const HEALTH_CONTRACTS: HealthContract[] = [
  ...TRADING_CONTRACTS,
  ...PLAN_CONTRACTS,
  ...DATA_CONTRACTS,
  ...JOBS_CONTRACTS,
  ...INFRA_CONTRACTS,
];
