import type { PlanAction } from './plan.types';

/**
 * Owner-wins rules (spec 2026-11-30-supreme-trader-design.md §9a.1, M1 Task 6). Pure — no DB, no DI.
 *
 * The owner always wins:
 *  - an owner order / fill on the plan's contract is adopted as a leg: the plan's quantity follows the broker;
 *  - an owner-initiated exit ends the position (the caller moves the plan to re-entry WATCHING);
 *  - while the owner has a resting order on the contract the agent may not MOVE_SL / ADD (exits keep F3's rule
 *    in the executor, so they are never blocked here).
 */

export type OwnerChange =
  | { kind: 'NONE' }
  | { kind: 'OWNER_ADD' | 'OWNER_REDUCE'; qtyDelta: number }
  | { kind: 'OWNER_EXIT' }
  | { kind: 'APP_EXIT' };

/**
 * Compare the plan's ledger quantity with the broker's (signed: + long, − short).
 *  - tracker CLOSED, broker flat, or the side flipped → the planned position is gone: APP_EXIT when an app exit is
 *    in flight, else OWNER_EXIT;
 *  - a size difference while ANY app order/exit is in flight → NONE: the hand-off books the app's leg first and
 *    the next sweep sees whatever difference is left (converges, never double-counts);
 *  - otherwise the difference is the owner's: OWNER_ADD (qtyDelta > 0) / OWNER_REDUCE (qtyDelta < 0), in units of
 *    position size, so `ledger size + qtyDelta = broker size`;
 *  - an unreadable (non-finite) quantity on an OPEN tracker → NONE (never act on unknown data).
 */
export function ownerChange(i: {
  ledgerQty: number;
  brokerQty: number;
  trackerStatus: 'OPEN' | 'CLOSED';
  appOrderInFlight: boolean;
  appExitInFlight: boolean;
}): OwnerChange {
  const ended = (): OwnerChange => (i.appExitInFlight ? { kind: 'APP_EXIT' } : { kind: 'OWNER_EXIT' });
  if (i.trackerStatus === 'CLOSED') return ended();

  const ledger = Number(i.ledgerQty);
  const broker = Number(i.brokerQty);
  if (!Number.isFinite(ledger) || !Number.isFinite(broker)) return { kind: 'NONE' };
  if (broker === 0) return ended();
  if (ledger !== 0 && Math.sign(ledger) !== Math.sign(broker)) return ended();

  const qtyDelta = Math.abs(broker) - Math.abs(ledger);
  if (qtyDelta === 0) return { kind: 'NONE' };
  if (i.appOrderInFlight || i.appExitInFlight) return { kind: 'NONE' };
  return { kind: qtyDelta > 0 ? 'OWNER_ADD' : 'OWNER_REDUCE', qtyDelta };
}

const OWNER_BLOCKED: ReadonlySet<PlanAction> = new Set<PlanAction>(['MOVE_SL', 'ADD']);

/** True when the owner's resting order on the contract blocks this action. Unknown (null) = blocked. */
export function ownerBlocks(action: PlanAction, ownerRestingOrder: boolean | null): boolean {
  return OWNER_BLOCKED.has(action) && ownerRestingOrder !== false;
}
