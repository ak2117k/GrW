import type { PlanAction } from './plan.types';

/**
 * Owner-wins rules (spec 2026-11-30-supreme-trader-design.md §9a.1, M1 Task 6). Pure — no DB, no DI.
 *
 * The owner always wins:
 *  - an owner order / fill on the plan's contract is adopted as a leg: the plan's quantity follows the broker;
 *  - an owner-initiated exit ends the position (the caller moves the plan to re-entry WATCHING);
 *  - while the owner has (or may have) a resting order on the contract the agent may not MOVE_SL / ADD / RE_ENTER
 *    (no doubled exposure). Exits keep F3's rule in the executor, so they are never blocked here.
 */

export type OwnerChange =
  | { kind: 'NONE' }
  /**
   * qtyDelta = brokerQty − ledgerQty (signed, informational). CONTRACT: the caller sets ledger = brokerQty;
   * it never computes ledger += qtyDelta.
   */
  | { kind: 'OWNER_ADD' | 'OWNER_REDUCE'; qtyDelta: number; brokerQty: number }
  | { kind: 'OWNER_EXIT' }
  | { kind: 'APP_EXIT' };

/**
 * Compare the plan's ledger quantity with the broker's (signed: + long, − short).
 *  - tracker CLOSED → APP_EXIT when an app exit is in flight, else OWNER_EXIT;
 *  - broker quantity unknown (null / non-finite: a failed positions read — SmartAPI never rejects, so callers must
 *    pass null, not 0, for a failed read) or ledger non-finite → NONE (never act on unknown data);
 *  - broker flat: APP_EXIT when an app exit is in flight; NONE when an app order is in flight (fill lag);
 *    else OWNER_EXIT;
 *  - side flipped (ledger +, broker − or vice versa) → the planned position is gone: APP_EXIT / OWNER_EXIT;
 *  - a size difference while ANY app order/exit is in flight → NONE: the hand-off books the app's leg first and the
 *    next sweep sees whatever difference is left (converges, never double-counts);
 *  - otherwise the difference is the owner's: OWNER_ADD when |broker| > |ledger|, OWNER_REDUCE when smaller.
 */
export function ownerChange(i: {
  ledgerQty: number;
  brokerQty: number | null;
  trackerStatus: 'OPEN' | 'CLOSED';
  appOrderInFlight: boolean;
  appExitInFlight: boolean;
}): OwnerChange {
  const ended = (): OwnerChange => (i.appExitInFlight ? { kind: 'APP_EXIT' } : { kind: 'OWNER_EXIT' });
  if (i.trackerStatus === 'CLOSED') return ended();

  if (i.brokerQty === null) return { kind: 'NONE' };
  const ledger = Number(i.ledgerQty);
  const broker = Number(i.brokerQty);
  if (!Number.isFinite(ledger) || !Number.isFinite(broker)) return { kind: 'NONE' };

  if (broker === 0) {
    if (i.appExitInFlight) return { kind: 'APP_EXIT' };
    if (i.appOrderInFlight) return { kind: 'NONE' };
    return { kind: 'OWNER_EXIT' };
  }
  if (ledger !== 0 && Math.sign(ledger) !== Math.sign(broker)) return ended();

  const sizeChange = Math.abs(broker) - Math.abs(ledger);
  if (sizeChange === 0) return { kind: 'NONE' };
  if (i.appOrderInFlight || i.appExitInFlight) return { kind: 'NONE' };
  return { kind: sizeChange > 0 ? 'OWNER_ADD' : 'OWNER_REDUCE', qtyDelta: broker - ledger, brokerQty: broker };
}

const OWNER_BLOCKED: ReadonlySet<PlanAction> = new Set<PlanAction>(['MOVE_SL', 'ADD', 'RE_ENTER']);

/** True when the owner's resting order on the contract blocks this action. Unknown (null) = blocked. */
export function ownerBlocks(action: PlanAction, ownerRestingOrder: boolean | null): boolean {
  return OWNER_BLOCKED.has(action) && ownerRestingOrder !== false;
}
