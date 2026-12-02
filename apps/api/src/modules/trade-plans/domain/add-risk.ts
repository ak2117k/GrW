import type { PlanDirection } from './plan.types';

/**
 * ADD RISK (spec 2026-11-30 §6.4, §6.5; M1 Task 30). Pure — no DB, no DI. The facts the order gate needs to let a plan
 * add one lot to a winning position:
 *
 *  - avgEntryUnderlying: lots-weighted average underlying entry of the open legs (NaN when any leg's entry is unknown).
 *  - slAtOrBeyondEntry: LONG currentSl ≥ average entry, SHORT ≤ — the hard rule (ADD only when the open lots are risk-free).
 *  - worstCaseRupeesAfter: max(0, the open lots' loss at currentSl) + the new lot's loss at currentSl. Open lots whose SL
 *    is at/beyond entry contribute ≤ 0, and their locked profit is NEVER credited against the new lot (a gap through the
 *    stop can take it), so the worst case is the new lot's own risk.
 *  - firstLotRiskRupees: the cap — the first open lot's ORIGINAL risk (its underlying entry → the plan's original SL),
 *    one lot. Without a known original SL it is one lot at the current SL distance (the order gate's own rule).
 *
 * Rupees = underlying points × |delta| × qty × valueFactor. The new lot's delta is used for every lot (same contract);
 * unknown delta → 1 (conservative: an option premium moves at most as much as the underlying). Any unknown input gives
 * NaN ₹ / slAtOrBeyondEntry false, which the gate refuses (fail closed).
 */
export interface AddRiskInput {
  direction: PlanDirection;
  /** The plan's open lot-holding legs (ENTRY / ADD / REENTRY), oldest first; qty in units (lots × lot size). */
  legs: Array<{ lots: number; qty: number; underlyingEntry: number; premiumEntry: number }>;
  /** The plan's stop on the underlying now. */
  currentSl: number;
  /** The plan's original stop on the underlying (body.sl.underlying); null / absent = unknown. */
  originalSl?: number | null;
  newLot: { qty: number; underlyingEntry: number; premiumEntry: number; delta: number | null };
  valueFactor: number;
}

export interface AddRiskResult {
  avgEntryUnderlying: number;
  worstCaseRupeesAfter: number;
  firstLotRiskRupees: number;
  slAtOrBeyondEntry: boolean;
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const r2 = (n: number) => Math.round(n * 100) / 100;

export function addRisk(i: AddRiskInput): AddRiskResult {
  const sign = i.direction === 'LONG' ? 1 : i.direction === 'SHORT' ? -1 : Number.NaN;
  const d = fin(i.newLot.delta) && i.newLot.delta !== 0 ? Math.min(Math.abs(i.newLot.delta), 1) : 1;
  const vf = fin(i.valueFactor) && i.valueFactor > 0 ? i.valueFactor : 1;
  const perPoint = (qty: number) => qty * d * vf;
  const sl = i.currentSl;

  const legs = Array.isArray(i.legs) ? i.legs : [];
  const legsOk = legs.length > 0 && legs.every((l) => fin(l.lots) && l.lots > 0 && fin(l.qty) && l.qty > 0 && fin(l.underlyingEntry) && l.underlyingEntry > 0);
  const lots = legsOk ? legs.reduce((s, l) => s + l.lots, 0) : 0;
  const avg = legsOk && lots > 0 ? legs.reduce((s, l) => s + l.lots * l.underlyingEntry, 0) / lots : Number.NaN;

  const slOk = fin(sl) && sl > 0 && fin(sign);
  const slAtOrBeyondEntry = slOk && fin(avg) && (sign > 0 ? sl >= avg : sl <= avg);

  // Loss (positive) of the open lots if the underlying goes to the SL now.
  const openLoss = slOk && legsOk ? legs.reduce((s, l) => s + sign * (l.underlyingEntry - sl) * perPoint(l.qty), 0) : Number.NaN;
  // The new lot's loss: its entry must still be on the right side of the SL (else the stop is already passed: unknown).
  const newPts = slOk && fin(i.newLot.underlyingEntry) ? sign * (i.newLot.underlyingEntry - sl) : Number.NaN;
  const newLoss = fin(newPts) && newPts > 0 && fin(i.newLot.qty) && i.newLot.qty > 0 ? newPts * perPoint(i.newLot.qty) : Number.NaN;
  const worst = fin(openLoss) && fin(newLoss) ? r2(Math.max(0, openLoss) + newLoss) : Number.NaN;

  // The first lot's original risk, one lot of it.
  let first = Number.NaN;
  const f = legsOk ? legs[0] : null;
  const orig = i.originalSl;
  if (f && fin(orig) && orig > 0 && fin(sign)) {
    const pts = sign * (f.underlyingEntry - orig);
    if (pts > 0) first = r2(pts * perPoint(f.qty / f.lots));
  }
  if (!fin(first) && fin(newLoss) && fin(i.newLot.qty)) first = r2(newLoss);

  return { avgEntryUnderlying: avg, worstCaseRupeesAfter: worst, firstLotRiskRupees: first, slAtOrBeyondEntry };
}
