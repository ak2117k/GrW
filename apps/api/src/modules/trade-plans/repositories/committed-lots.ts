import type { TradePlanRow } from '../domain/plan.types';

/**
 * THE committed-lots count of a plan — one rule shared by the ADD executor (PlanAddService), the re-entry executor and
 * the order gate's plan facts (TradePlanRepository.facts): lots the plan holds + lots of plan orders still working +
 * lots of filled plan orders whose leg is not bound yet. Never only plan.lotsOpen (an order in flight or a fill not yet
 * booked is exposure too).
 *
 *   held     = max(plan.lotsOpen, Σ open entry-side legs' lots)
 *   inFlight = lot-adding orders (ENTRY / ADD / REENTRY / legacy null) CLAIMED / PLACED / PARTIAL / UNCERTAIN with no fill
 *   unbound  = lot-adding orders FILLED (or PARTIAL with a fill) that no leg of the plan references
 *
 * `excludeOrderId`: the order being gated — its own CLAIMED row is already in the table when the gate reads and must
 * not count against itself. Excluded by id in the query AND re-checked in JS. Throws on a read failure (callers fail
 * closed).
 */

/** signal_orders statuses that are still working (UNCERTAIN counts: it may have filled — fail closed). */
export const IN_FLIGHT_ORDER_STATUSES = ['CLAIMED', 'PLACED', 'PARTIAL', 'UNCERTAIN'];
export const FILLED_ORDER_STATUS = 'FILLED';
/** Order intents that add lots to a plan (null = a legacy row on the plan). */
export const LOT_ADDING_INTENTS = ['ENTRY', 'ADD', 'REENTRY'];

export interface CommittedLots {
  /** Lots the plan holds (open legs / lotsOpen). */
  held: number;
  /** Lots of plan orders still working. */
  inFlight: number;
  /** Lots of filled plan orders whose leg is not bound yet. */
  unbound: number;
  note: string;
}

export interface CommittedLotsDb {
  signalOrder: { findMany: (args: any) => Promise<unknown> };
  tradePlanLeg: { findMany: (args: any) => Promise<unknown> };
}

type OrderRow = { id: string; status: string; lots: number | null; qty: number; planIntent: string | null; filledAt?: Date | null; fillQty?: number | null };

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const up = (v: unknown) => String(v ?? '').trim().toUpperCase();

/** A PARTIAL with a fill time / quantity has filled lots (counted as filled, never as still working). */
export const hasFill = (o: { status: string; filledAt?: Date | null; fillQty?: number | null }) =>
  o.status === FILLED_ORDER_STATUS || (o.status === 'PARTIAL' && (!!o.filledAt || (fin(o.fillQty) && o.fillQty > 0)));

export async function countCommittedLots(
  db: CommittedLotsDb,
  plan: Pick<TradePlanRow, 'id' | 'lotsOpen' | 'body'>,
  openLegs: ReadonlyArray<{ lots: number | null }>,
  excludeOrderId: string | null = null,
): Promise<CommittedLots> {
  const legLots = openLegs.reduce((s, l) => s + (fin(l.lots) && l.lots > 0 ? l.lots : 1), 0);
  const rows = ((await db.signalOrder.findMany({
    where: {
      planId: plan.id,
      status: { in: [...IN_FLIGHT_ORDER_STATUSES, FILLED_ORDER_STATUS] },
      ...(excludeOrderId ? { id: { not: excludeOrderId } } : {}),
    },
    select: { id: true, status: true, lots: true, qty: true, planIntent: true, filledAt: true, fillQty: true },
  })) ?? []) as OrderRow[];
  const orders = excludeOrderId ? rows.filter((o) => o.id !== excludeOrderId) : rows;
  const adding = orders.filter((o) => o.planIntent === null || o.planIntent === undefined || LOT_ADDING_INTENTS.includes(up(o.planIntent)));
  const filled = adding.filter(hasFill);
  const bound = filled.length
    ? new Set(
        (((await db.tradePlanLeg.findMany({
          where: { planId: plan.id, signalOrderId: { in: filled.map((o) => o.id) } },
          select: { signalOrderId: true },
        })) ?? []) as Array<{ signalOrderId: string | null }>).map((l) => l.signalOrderId),
      )
    : new Set<string | null>();
  const lotSize = plan.body?.contract?.lotSize;
  const lotsOf = (o: { lots: number | null; qty: number }) =>
    fin(o.lots) && o.lots > 0 ? o.lots : fin(lotSize) && lotSize > 0 && fin(o.qty) ? Math.max(1, Math.ceil(o.qty / lotSize)) : 1;
  const inFlight = adding.filter((o) => IN_FLIGHT_ORDER_STATUSES.includes(o.status) && !hasFill(o)).reduce((s, o) => s + lotsOf(o), 0);
  const unbound = filled.filter((o) => !bound.has(o.id)).reduce((s, o) => s + lotsOf(o), 0);
  const held = Math.max(fin(plan.lotsOpen) ? plan.lotsOpen : 0, legLots);
  return { held, inFlight, unbound, note: `held ${held}, in flight ${inFlight}, filled unbound ${unbound}` };
}
