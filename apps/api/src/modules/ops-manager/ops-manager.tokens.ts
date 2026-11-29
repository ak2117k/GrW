/**
 * Ops manager DI tokens. The canonical definitions live in domain/ops.types.ts (binding names); re-exported here so
 * modules can import tokens without the domain types.
 */
export { OPS_CONTRACTS, OPS_REPAIRS, JOB_TRIGGERS, OPS_DIAGNOSER } from './domain/ops.types';

/** The parsed OPS_MANAGER flag (OpsMode), provided by OpsManagerModule. */
export const OPS_MODE = 'OPS_MODE';
