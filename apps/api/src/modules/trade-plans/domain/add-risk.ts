import type { PlanDirection } from './plan.types';

/**
 * ADD RISK (spec 2026-11-30 §6.4, §6.5; M1 Task 30). Pure — no DB, no DI. The facts the order gate needs to let a plan
 * add one lot to a winning position:
 *
 *  - avgEntryUnderlying: lots-weighted average underlying entry of the open legs (NaN when any leg's entry is unknown).
 *  - slAtOrBeyondEntry: LONG currentSl ≥ average entry, SHORT ≤ — the hard rule on the UNDERLYING.
 *  - premiumSlAtOrBeyondEntry: the same rule in PREMIUM terms — the contract's estimated price with the underlying at the
 *    SL (price now ∓ delta × |underlying now − SL|) must be at/beyond the open lots' average premium entry: ≥ for a long
 *    premium (a bought option, a LONG future), ≤ for a SHORT future. Needs `premiumSide`; absent → false.
 *  - openLotsLossRupees: the open lots' loss if the underlying goes to the SL now (≤ 0 = locked profit).
 *  - worstCaseRupeesAfter: max(0, openLotsLossRupees) + the new lot's loss at currentSl. Locked profit is NEVER credited
 *    against the new lot (a gap through the stop can take it).
 *  - firstLotRiskRupees: the cap — the first lot's REAL ₹ risk when the caller knows it (its entry order's risk, one
 *    lot), else its estimated original risk (first leg's underlying entry → the plan's original SL, one lot). Unknown, or
 *    an original SL not on the risk side, → NaN: never a fallback to the new lot's own risk (that cap would be a
 *    tautology).
 *
 * Rupees = underlying points × |delta| × qty × valueFactor — a delta-LINEAR estimate: it ignores gamma, theta and IV
 * moves, so it is an estimate, not a bound. The caller passes the delta it resolved (greeks, else the ATM default);
 * `delta: null` here uses 1, the largest per-point loss a bought option can have under a linear model.
 * Any unknown input gives NaN ₹ / false, which the caller and the gate refuse (fail closed).
 */
export interface AddRiskInput {
  direction: PlanDirection;
  /** The plan's open lot-holding legs (ENTRY / ADD / REENTRY), oldest first; qty in units (lots × lot size). */
  legs: Array<{ lots: number; qty: number; underlyingEntry: number; premiumEntry: number }>;
  /** The plan's stop on the underlying now. */
  currentSl: number;
  /** The plan's original stop on the underlying (body.sl.underlying); null / absent = unknown. */
  originalSl?: number | null;
  /** The first lot's real ₹ risk for ONE lot (its entry order: |fill − SL| × qty × factor ÷ lots); null = unknown. */
  firstLotRiskRupees?: number | null;
  /** +1 = long premium (bought CE / PE, LONG future), −1 = short premium (SHORT future); absent = unknown. */
  premiumSide?: 1 | -1 | null;
  /** The new lot at the market now: underlyingEntry = the underlying now, premiumEntry = the contract LTP now. */
  newLot: { qty: number; underlyingEntry: number; premiumEntry: number; delta: number | null };
  valueFactor: number;
}

export interface AddRiskResult {
  avgEntryUnderlying: number;
  worstCaseRupeesAfter: number;
  firstLotRiskRupees: number;
  slAtOrBeyondEntry: boolean;
  premiumSlAtOrBeyondEntry: boolean;
  /** The contract's estimated price with the underlying at the SL; NaN = unknown. */
  premiumAtSl: number;
  /** Lots-weighted average premium entry of the open legs; NaN = unknown. */
  avgEntryPremium: number;
  /** The open lots' loss at the SL (negative = locked profit); NaN = unknown. */
  openLotsLossRupees: number;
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
  const premsOk = legsOk && legs.every((l) => fin(l.premiumEntry) && l.premiumEntry > 0);
  const avgPrem = premsOk && lots > 0 ? r2(legs.reduce((s, l) => s + l.lots * l.premiumEntry, 0) / lots) : Number.NaN;

  const slOk = fin(sl) && sl > 0 && fin(sign);
  const slAtOrBeyondEntry = slOk && fin(avg) && (sign > 0 ? sl >= avg : sl <= avg);

  // Loss (positive) of the open lots if the underlying goes to the SL now.
  const openLoss = slOk && legsOk ? r2(legs.reduce((s, l) => s + sign * (l.underlyingEntry - sl) * perPoint(l.qty), 0)) : Number.NaN;
  // The new lot's loss: its entry must still be on the right side of the SL (else the stop is already passed: unknown).
  const newPts = slOk && fin(i.newLot.underlyingEntry) ? sign * (i.newLot.underlyingEntry - sl) : Number.NaN;
  const newLoss = fin(newPts) && newPts > 0 && fin(i.newLot.qty) && i.newLot.qty > 0 ? newPts * perPoint(i.newLot.qty) : Number.NaN;
  const worst = fin(openLoss) && fin(newLoss) ? r2(Math.max(0, openLoss) + newLoss) : Number.NaN;

  // Premium terms: the contract's price with the underlying at the SL, vs the open lots' average premium entry.
  const ps = i.premiumSide === 1 || i.premiumSide === -1 ? i.premiumSide : null;
  const premiumAtSl =
    ps !== null && fin(newPts) && newPts > 0 && fin(i.newLot.premiumEntry) && i.newLot.premiumEntry > 0 ? r2(i.newLot.premiumEntry - ps * d * newPts) : Number.NaN;
  const premiumSlAtOrBeyondEntry = ps !== null && fin(premiumAtSl) && fin(avgPrem) && (ps > 0 ? premiumAtSl >= avgPrem : premiumAtSl <= avgPrem);

  // The cap: the first lot's real risk, else its estimated original risk; never the new lot's own risk.
  let first = fin(i.firstLotRiskRupees) && i.firstLotRiskRupees > 0 ? r2(i.firstLotRiskRupees) : Number.NaN;
  const f = legsOk ? legs[0] : null;
  const orig = i.originalSl;
  if (!fin(first) && f && fin(orig) && orig > 0 && fin(sign)) {
    const pts = sign * (f.underlyingEntry - orig);
    if (pts > 0) first = r2(pts * perPoint(f.qty / f.lots));
  }

  return {
    avgEntryUnderlying: avg,
    worstCaseRupeesAfter: worst,
    firstLotRiskRupees: first,
    slAtOrBeyondEntry,
    premiumSlAtOrBeyondEntry,
    premiumAtSl,
    avgEntryPremium: avgPrem,
    openLotsLossRupees: openLoss,
  };
}
