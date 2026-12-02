import { BAR_MS, type Bar15, type PlanDecisionAction, type PlanDirection, type SetupType } from './plan.types';

/**
 * NIGHTLY PLAN GRADES (spec 2026-11-30 §9a.3, M1 Task 25). Pure, no I/O.
 *
 * Every plan decision is graded — HOLD / MOVE_SL / MOVE_TARGET / EXIT / BOOK / ADD in a trade, and WAIT_FOR /
 * STAND_ASIDE / RE_ENTER (and a HOLD / NO_LOOK while flat) out of one — refused ones too (graded as proposed: the
 * shadow question is "had the plan acted, what then"). 15m closed bars only, net of charges.
 *
 * In a trade (gradeInTrade): both paths are measured from the SAME reference — the contract's close on the 15m bar
 * the decider read (d.barTs) — so the entry charges and the original entry cancel in the delta:
 *   plan   : EXIT / BOOK ALL exit at the reference; BOOK n books n lots there and the rest rides; HOLD / MOVE_* / ADD /
 *            NO_LOOK (as HOLD) ride the SL / nearest target in force on the UNDERLYING's 15m bars after the read bar
 *            (touch: LONG low ≤ SL / high ≥ target; SHORT mirrored; stop first when both touch one bar), exiting at
 *            that bar's contract close; else at the plan's own later exit (planExitBarTs); else at the venue close
 *            (the day's last analysis bar — the dated NSE auction cut comes from the bars' reader).
 *   legacy : what the trade really did — its exit price at its exit time; open through the day → marked at the last
 *            bar's close; already out before the decision → null (no comparison, never 0).
 *   deltaVsLegacy = planPnl − legacyPnl (positive = the plan would have made more).
 * Approximation (stated, not hidden): intrabar order is unknown on 15m bars, so a touched level exits at that bar's
 * contract close, not at the level.
 *
 * Out of a trade (gradeWait): the M0 gate_block_grades row of the same decision (move in N15, signed in the refused
 * direction's favour) → SAVED (moved against: staying out saved money) / COST (moved in favour) / FLAT (inside
 * ±WAIT_FLAT_N15). The 60-minute move decides; the close move only when the 60-minute one is missing.
 *
 * Promotion (promotionStatus): per setup, ready iff sessions ≥ promoteSessions (5) AND graded ≥ promoteDecisions
 * (20) AND net P&L > 0 AND it beats the legacy path (Σ delta > 0 over at least one comparison). It REPORTS only.
 */

/** Carried by every stored grade. */
export const GRADE_BASIS = Object.freeze({ basis: '15m' as const, netOfCharges: true as const });
/** |move| below this many N15 is FLAT (half a 15m noise unit: inside noise, neither saved nor cost). */
export const WAIT_FLAT_N15 = 0.5;

export type PlanGradeErrorCode = 'NOT_15M' | 'NO_REF_BAR' | 'NO_LOT_SIZE' | 'NO_QTY' | 'NO_MOVE';

/** Data that cannot be graded honestly (never turned into a 0). NOT_15M is a caller bug, not a data gap. */
export class PlanGradeError extends Error {
  constructor(
    readonly code: PlanGradeErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'PlanGradeError';
  }
}

/** Round-trip charges of `qty` bought/sold at entryPrice and closed at exitPrice (trade-sentinel estimateCharges). */
export type ChargeFn = (p: { entryPrice: number; exitPrice: number; qty: number }) => number;

/** The fields of a trade_plan_decisions row the grade reads. */
export interface GradeDecision {
  action: PlanDecisionAction;
  /** Open ts (ms) of the 15m bar the decider read. */
  barTs: number;
  at: Date;
  direction: PlanDirection;
  payload: Record<string, unknown>;
}

export interface LegacyOutcome {
  exitAt: Date | null;
  exitPrice: number | null;
  pnl: number | null;
}

export interface InTradeInputs {
  /** The position's contract, closed 15m analysis bars of the decision's IST day. */
  contractBars: Bar15[];
  /** The plan's underlying, closed 15m analysis bars of the same day (levels are underlying prices). */
  underlyingBars: Bar15[];
  /** What the legacy path did on the same trade; null = no legacy trade (e.g. a paper leg). */
  legacy: LegacyOutcome | null;
  /** Open quantity at the decision (units the price is quoted in). */
  qty: number;
  charges: ChargeFn;
  /** Contract side: a bought option is LONG whatever the plan direction (default LONG). */
  side?: 'LONG' | 'SHORT';
  /** ₹ per unit per point (@td/shared contractValueFactor; 1 outside MCX). */
  valueFactor?: number;
  /** SL / targets (underlying) in force when the decision was taken; the decision's own MOVE_* overrides. */
  levels?: { sl: number | null; targets: number[] };
  /** Qty per lot (BOOK n / ADD). */
  lotSize?: number | null;
  /** Open ts of the read bar of the plan's own later EXIT (same day), if any. */
  planExitBarTs?: number | null;
}

export type ExitWhy = 'DECISION' | 'STOP' | 'TARGET' | 'PLAN_EXIT' | 'CLOSE' | 'LEGACY_EXIT';

export interface InTradeGrade {
  planPnl: number;
  legacyPnl: number | null;
  deltaVsLegacy: number | null;
  refPrice: number;
  refBarTs: number;
  planExit: { price: number; ts: number; why: ExitWhy };
  legacyExit: { price: number; ts: number; why: ExitWhy } | null;
  /** Why there is no legacy comparison, when there is none. */
  legacyNote: string | null;
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const round2 = (n: number) => Math.round(n * 100) / 100;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Throws NOT_15M unless every bar opens on a 15m boundary, strictly ascending. */
export function assert15m(bars: readonly Bar15[], label: string): void {
  let prev = Number.NEGATIVE_INFINITY;
  for (const b of bars) {
    if (!fin(b.ts) || b.ts % BAR_MS !== 0 || b.ts - prev < BAR_MS) {
      throw new PlanGradeError('NOT_15M', `${label} bar at ${fin(b.ts) ? new Date(b.ts).toISOString() : String(b.ts)} is not a 15m bar`);
    }
    prev = b.ts;
  }
}

/** The plan's decision, simulated on 15m bars against what the legacy path really did. */
export function gradeInTrade(d: GradeDecision, i: InTradeInputs): InTradeGrade {
  assert15m(i.contractBars, 'contract');
  assert15m(i.underlyingBars, 'underlying');
  if (!(i.qty > 0)) throw new PlanGradeError('NO_QTY', `open qty ${i.qty}`);
  const ref = [...i.contractBars].reverse().find((b) => b.ts <= d.barTs);
  if (!ref) throw new PlanGradeError('NO_REF_BAR', `no contract bar at or before ${new Date(d.barTs).toISOString()}`);
  const after = i.contractBars.filter((b) => b.ts > ref.ts);
  const last = after.length ? after[after.length - 1] : ref;
  const sign = (i.side ?? 'LONG') === 'LONG' ? 1 : -1;
  const vf = fin(i.valueFactor) && i.valueFactor > 0 ? i.valueFactor : 1;
  const net = (exit: number, qty: number) => sign * (exit - ref.close) * qty * vf - i.charges({ entryPrice: ref.close, exitPrice: exit, qty });

  const decision = obj(d.payload.decision);
  const action = d.action === 'NO_LOOK' ? 'HOLD' : d.action;
  const lotSize = fin(i.lotSize) && i.lotSize > 0 ? i.lotSize : null;

  // ---- the plan's path ----
  const atRef = { price: ref.close, ts: ref.ts, why: 'DECISION' as ExitWhy };
  let planPnl: number;
  let planExit: InTradeGrade['planExit'];
  const ride = () => rideLevels(d, i, ref, after, last, decision, action);
  if (action === 'EXIT' || (action === 'BOOK' && decision.lots === 'ALL')) {
    planExit = atRef;
    planPnl = net(ref.close, i.qty);
  } else if (action === 'BOOK') {
    const lots = Number(decision.lots);
    if (!lotSize) throw new PlanGradeError('NO_LOT_SIZE', 'BOOK n needs the lot size');
    const booked = Math.min(i.qty, Math.max(0, lots) * lotSize);
    const rest = i.qty - booked;
    planExit = rest > 0 ? ride() : atRef;
    planPnl = (booked > 0 ? net(ref.close, booked) : 0) + (rest > 0 ? net(planExit.price, rest) : 0);
  } else if (action === 'ADD') {
    if (!lotSize) throw new PlanGradeError('NO_LOT_SIZE', 'ADD needs the lot size');
    planExit = ride();
    planPnl = net(planExit.price, i.qty + lotSize);
  } else {
    // HOLD / MOVE_SL / MOVE_TARGET (and NO_LOOK as HOLD): ride the levels.
    planExit = ride();
    planPnl = net(planExit.price, i.qty);
  }

  // ---- the legacy path ----
  let legacyPnl: number | null = null;
  let legacyExit: InTradeGrade['legacyExit'] = null;
  let legacyNote: string | null = null;
  if (!i.legacy) {
    legacyNote = 'no legacy trade';
  } else if (i.legacy.exitAt && i.legacy.exitAt.getTime() <= d.at.getTime()) {
    legacyNote = 'legacy was out before the decision';
  } else if (!i.legacy.exitAt || i.legacy.exitAt.getTime() >= last.ts + BAR_MS) {
    legacyExit = { price: last.close, ts: last.ts, why: 'CLOSE' };
  } else {
    const t = i.legacy.exitAt.getTime();
    const inBar = [...i.contractBars].reverse().find((b) => b.ts <= t) ?? ref;
    legacyExit = { price: fin(i.legacy.exitPrice) ? i.legacy.exitPrice : inBar.close, ts: inBar.ts, why: 'LEGACY_EXIT' };
  }
  if (legacyExit) legacyPnl = net(legacyExit.price, i.qty);

  return {
    planPnl: round2(planPnl),
    legacyPnl: legacyPnl === null ? null : round2(legacyPnl),
    deltaVsLegacy: legacyPnl === null ? null : round2(planPnl - legacyPnl),
    refPrice: ref.close,
    refBarTs: ref.ts,
    planExit,
    legacyExit,
    legacyNote,
  };
}

/** Ride the SL / nearest target (underlying touch), the plan's own later exit, else the venue close. */
function rideLevels(
  d: GradeDecision,
  i: InTradeInputs,
  ref: Bar15,
  after: Bar15[],
  last: Bar15,
  decision: Record<string, unknown>,
  action: PlanDecisionAction,
): InTradeGrade['planExit'] {
  const long = d.direction === 'LONG';
  const sl = action === 'MOVE_SL' && fin(decision.underlyingSl) ? decision.underlyingSl : (i.levels?.sl ?? null);
  const targets = (action === 'MOVE_TARGET' && Array.isArray(decision.underlyingTargets) ? (decision.underlyingTargets as unknown[]) : (i.levels?.targets ?? [])).filter(fin);
  const refUnder = [...i.underlyingBars].reverse().find((b) => b.ts <= ref.ts)?.close ?? null;
  const ahead = targets.filter((t) => refUnder === null || (long ? t > refUnder : t < refUnder));
  const target = ahead.length ? (long ? Math.min(...ahead) : Math.max(...ahead)) : null;
  const under = new Map(i.underlyingBars.map((b) => [b.ts, b]));
  for (const b of after) {
    const u = under.get(b.ts);
    if (u) {
      if (fin(sl) && (long ? u.low <= sl : u.high >= sl)) return { price: b.close, ts: b.ts, why: 'STOP' };
      if (target !== null && (long ? u.high >= target : u.low <= target)) return { price: b.close, ts: b.ts, why: 'TARGET' };
    }
    if (fin(i.planExitBarTs) && b.ts >= i.planExitBarTs) return { price: b.close, ts: b.ts, why: 'PLAN_EXIT' };
  }
  return { price: last.close, ts: last.ts, why: 'CLOSE' };
}

export type WaitVerdict = 'SAVED' | 'COST' | 'FLAT';

/** A wait / stand-aside / re-entry graded from its M0 gate_block_grades row (graded rows only). */
export function gradeWait(row: { move60mN15: number | null; moveCloseN15: number | null }): {
  move60mN15: number | null;
  moveCloseN15: number | null;
  verdict: WaitVerdict;
} {
  const m60 = fin(row.move60mN15) ? row.move60mN15 : null;
  const mClose = fin(row.moveCloseN15) ? row.moveCloseN15 : null;
  const m = m60 ?? mClose;
  if (m === null) throw new PlanGradeError('NO_MOVE', 'the M0 row has no move');
  const verdict: WaitVerdict = m >= WAIT_FLAT_N15 ? 'COST' : m <= -WAIT_FLAT_N15 ? 'SAVED' : 'FLAT';
  return { move60mN15: m60, moveCloseN15: mClose, verdict };
}

export interface PromotionRow {
  setup: SetupType;
  /** IST day of the decision. */
  ymd: string;
  graded: boolean;
  netPnl: number;
  deltaVsLegacy: number | null;
}

export interface PromotionStatus {
  setup: SetupType;
  sessions: number;
  graded: number;
  netPnl: number;
  /** Σ delta vs legacy over the comparable graded decisions (null when none). */
  deltaVsLegacy: number | null;
  beatsLegacy: boolean;
  ready: boolean;
}

/** Paper → live readiness per setup (5 sessions or 20 graded decisions, whichever later). Never flips a flag. */
export function promotionStatus(rows: readonly PromotionRow[], cfg: { promoteSessions: number; promoteDecisions: number }): PromotionStatus[] {
  const by = new Map<SetupType, PromotionRow[]>();
  for (const r of rows) by.set(r.setup, [...(by.get(r.setup) ?? []), r]);
  return [...by.keys()].sort().map((setup) => {
    const graded = (by.get(setup) ?? []).filter((r) => r.graded);
    const sessions = new Set(graded.map((r) => r.ymd)).size;
    const netPnl = round2(graded.reduce((s, r) => s + (fin(r.netPnl) ? r.netPnl : 0), 0));
    const deltas = graded.map((r) => r.deltaVsLegacy).filter(fin);
    const delta = deltas.length ? round2(deltas.reduce((s, v) => s + v, 0)) : null;
    const beatsLegacy = delta !== null && delta > 0;
    const ready = sessions >= cfg.promoteSessions && graded.length >= cfg.promoteDecisions && netPnl > 0 && beatsLegacy;
    return { setup, sessions, graded: graded.length, netPnl, deltaVsLegacy: delta, beatsLegacy, ready };
  });
}
