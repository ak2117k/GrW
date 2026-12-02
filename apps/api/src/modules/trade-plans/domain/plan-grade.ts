import { BAR_MS, type Bar15, type PlanDecisionAction, type PlanDirection, type SetupType } from './plan.types';

/**
 * NIGHTLY PLAN GRADES (spec 2026-11-30 §9a.3, M1 Task 25). Pure, no I/O.
 *
 * Every plan decision is graded — HOLD / MOVE_SL / MOVE_TARGET / EXIT / BOOK / ADD in a trade, and WAIT_FOR /
 * STAND_ASIDE / RE_ENTER (and a HOLD / NO_LOOK while flat) out of one — refused ones too (graded as proposed: the
 * shadow question is "had the plan acted, what then"). 15m closed bars only, net of charges.
 *
 * In a trade (gradeInTrade): both paths are measured from the SAME reference — the contract's close on the 15m bar
 * the decider read (d.barTs; an older bar is used and tagged staleRef when that bar is missing) — so the entry
 * charges and the original entry cancel in the delta:
 *   plan   : EXIT / BOOK ALL exit at the OPEN of the first contract 15m bar opening at or after the decision time d.at
 *            (NEXT_OPEN: the decision is taken after its read bar closed, so neither that close nor the bar already in
 *            progress at d.at is a fill it could get; no such bar → the last bar's close); BOOK n books n lots there
 *            and the rest rides; HOLD / MOVE_* / ADD /
 *            NO_LOOK (as HOLD) ride the SL / nearest target in force on the UNDERLYING's 15m bars after the read bar,
 *            else the plan's own later exit (planExitBarTs), else the venue's analysis close (the last bar).
 *            Fills (FILL_CONVENTION, the replay's): a stop whose underlying bar OPENS beyond it fills at the contract
 *            open (GAP_OPEN); else at the bar's pessimistic contract price — low for long premium, high for short
 *            (BAR_WORST). A target / plan exit / close fills at the contract close. Stop first when both touch a bar.
 *   legacy : what the trade really did — its exit price at its exit time; open through the day → marked at the last
 *            bar's close; already out before the decision → null (no comparison, never 0).
 *   deltaVsLegacy = planPnl − legacyPnl (positive = the plan would have made more).
 * A truncated or gappy feed is BARS_INCOMPLETE (pending), never a CLOSE grade: with `sessionClose` given, the last
 * contract and underlying bars must reach the venue's analysis close, and the ride window (the expected 15m buckets
 * after the reference up to the close) may miss at most UNDERLYING_GAP_TOLERANCE / CONTRACT_GAP_TOLERANCE of them
 * (illiquid options miss some buckets).
 *
 * Out of a trade (gradeWait): the M0 gate_block_grades row of the same decision (move in N15, signed in the refused
 * direction's favour) → SAVED / COST / FLAT (inside ±WAIT_FLAT_N15). The 60-minute move decides; the close move only
 * when the 60-minute one is missing.
 *
 * Readiness (positionOutcomes + promotionStatus): rupees are counted per POSITION (each once, charges once), not as
 * the sum of per-decision rides that overlap; the 20 counts APPLIED decisions that took or managed a position (never a
 * wait, stand-aside or NO_LOOK); a refused (not applied) decision is still graded as proposed but reported separately
 * and never counts toward the 20 or a position's rupees. ready iff sessions ≥ 5 AND graded ≥ 20 AND net > 0 AND beats
 * legacy. It REPORTS only.
 */

/** Carried by every stored in-trade grade. */
export const GRADE_BASIS = Object.freeze({ basis: '15m' as const, netOfCharges: true as const });
/** Carried by wait grades: M0's moves are 1m raw-store rows rolled to 15m analysis buckets by M0's grader. */
export const WAIT_GRADE_BASIS = Object.freeze({ basis: '15m-from-1m' as const, netOfCharges: true as const });
/** Stored on every in-trade grade: how exits were filled. */
export const FILL_CONVENTION =
  'plan EXIT / BOOK = NEXT_OPEN: the contract open of the first 15m bar opening at or after the decision time (else the last close); replay: stop = contract open when the underlying gaps beyond it, else the bar worst (low long / high short premium); target, plan exit and close = contract close';
/** |move| below this many N15 is FLAT (inside one 15m noise unit: neither saved nor cost). */
export const WAIT_FLAT_N15 = 1.0;
/** Share of the ride window's expected 15m buckets a line may miss and still be graded. */
export const UNDERLYING_GAP_TOLERANCE = 0.1;
export const CONTRACT_GAP_TOLERANCE = 0.25;

export type PlanGradeErrorCode = 'NOT_15M' | 'NO_REF_BAR' | 'NO_LOT_SIZE' | 'NO_QTY' | 'NO_MOVE' | 'BARS_INCOMPLETE';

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
  /** The venues' analysis-session close instants of the day (ms). Given → the feed must be complete to grade. */
  sessionClose?: { contract: number; underlying: number } | null;
}

export type ExitWhy = 'DECISION' | 'STOP' | 'TARGET' | 'PLAN_EXIT' | 'CLOSE' | 'LEGACY_EXIT';
export type ExitFill = 'REF_CLOSE' | 'NEXT_OPEN' | 'GAP_OPEN' | 'BAR_WORST' | 'CLOSE' | 'ACTUAL';

export interface InTradeGrade {
  planPnl: number;
  legacyPnl: number | null;
  deltaVsLegacy: number | null;
  refPrice: number;
  refBarTs: number;
  /** The reference bar is older than the bar the decider read (that bar is missing from the contract's feed). */
  staleRef: boolean;
  planExit: { price: number; ts: number; why: ExitWhy; fill: ExitFill };
  legacyExit: { price: number; ts: number; why: ExitWhy; fill: ExitFill } | null;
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

/** BARS_INCOMPLETE unless the line reaches the analysis close and misses ≤ tolerance of the ride window's buckets. */
function assertComplete(bars: readonly Bar15[], fromTs: number, closeTs: number, tolerance: number, label: string): void {
  const last = bars[bars.length - 1];
  if (!last || last.ts + BAR_MS < closeTs) {
    throw new PlanGradeError(
      'BARS_INCOMPLETE',
      `${label} feed ends ${last ? new Date(last.ts + BAR_MS).toISOString() : 'before the decision'}, before the analysis close ${new Date(closeTs).toISOString()}`,
    );
  }
  const have = new Set(bars.map((b) => b.ts));
  let expected = 0;
  let missing = 0;
  for (let t = fromTs + BAR_MS; t < closeTs; t += BAR_MS) {
    expected++;
    if (!have.has(t)) missing++;
  }
  if (missing > Math.floor(expected * tolerance)) {
    throw new PlanGradeError('BARS_INCOMPLETE', `${label} misses ${missing} of ${expected} 15m buckets after the decision`);
  }
}

/** The plan's decision, simulated on 15m bars against what the legacy path really did. */
export function gradeInTrade(d: GradeDecision, i: InTradeInputs): InTradeGrade {
  assert15m(i.contractBars, 'contract');
  assert15m(i.underlyingBars, 'underlying');
  if (!(i.qty > 0)) throw new PlanGradeError('NO_QTY', `open qty ${i.qty}`);
  const ref = [...i.contractBars].reverse().find((b) => b.ts <= d.barTs);
  if (!ref) throw new PlanGradeError('NO_REF_BAR', `no contract bar at or before ${new Date(d.barTs).toISOString()}`);
  if (i.sessionClose) {
    assertComplete(i.contractBars, d.barTs, i.sessionClose.contract, CONTRACT_GAP_TOLERANCE, 'contract');
    assertComplete(i.underlyingBars, d.barTs, i.sessionClose.underlying, UNDERLYING_GAP_TOLERANCE, 'underlying');
  }
  const after = i.contractBars.filter((b) => b.ts > ref.ts);
  const last = after.length ? after[after.length - 1] : ref;
  const side = i.side ?? 'LONG';
  const sign = side === 'LONG' ? 1 : -1;
  const vf = fin(i.valueFactor) && i.valueFactor > 0 ? i.valueFactor : 1;
  const net = (exit: number, qty: number) => sign * (exit - ref.close) * qty * vf - i.charges({ entryPrice: ref.close, exitPrice: exit, qty });

  const decision = obj(d.payload.decision);
  const action = d.action === 'NO_LOOK' ? 'HOLD' : d.action;
  const lotSize = fin(i.lotSize) && i.lotSize > 0 ? i.lotSize : null;

  // ---- the plan's path ----
  // B8: the decision's own exit fills at the next contract bar's OPEN after the decision time (NEXT_OPEN).
  const nextOpen = i.contractBars.find((b) => b.ts >= d.at.getTime());
  const atRef: InTradeGrade['planExit'] = nextOpen
    ? { price: nextOpen.open, ts: nextOpen.ts, why: 'DECISION', fill: 'NEXT_OPEN' }
    : { price: last.close, ts: last.ts, why: 'DECISION', fill: 'CLOSE' };
  let planPnl: number;
  let planExit: InTradeGrade['planExit'];
  const ride = () => rideLevels(d, i, side, ref, after, last, decision, action);
  if (action === 'EXIT' || (action === 'BOOK' && decision.lots === 'ALL')) {
    planExit = atRef;
    planPnl = net(atRef.price, i.qty);
  } else if (action === 'BOOK') {
    const lots = Number(decision.lots);
    if (!lotSize) throw new PlanGradeError('NO_LOT_SIZE', 'BOOK n needs the lot size');
    const booked = Math.min(i.qty, Math.max(0, lots) * lotSize);
    const rest = i.qty - booked;
    planExit = rest > 0 ? ride() : atRef;
    planPnl = (booked > 0 ? net(atRef.price, booked) : 0) + (rest > 0 ? net(planExit.price, rest) : 0);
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
    legacyExit = { price: last.close, ts: last.ts, why: 'CLOSE', fill: 'CLOSE' };
  } else {
    const t = i.legacy.exitAt.getTime();
    const inBar = [...i.contractBars].reverse().find((b) => b.ts <= t) ?? ref;
    legacyExit = fin(i.legacy.exitPrice)
      ? { price: i.legacy.exitPrice, ts: inBar.ts, why: 'LEGACY_EXIT', fill: 'ACTUAL' }
      : { price: inBar.close, ts: inBar.ts, why: 'LEGACY_EXIT', fill: 'CLOSE' };
  }
  if (legacyExit) legacyPnl = net(legacyExit.price, i.qty);

  return {
    planPnl: round2(planPnl),
    legacyPnl: legacyPnl === null ? null : round2(legacyPnl),
    deltaVsLegacy: legacyPnl === null ? null : round2(planPnl - legacyPnl),
    refPrice: ref.close,
    refBarTs: ref.ts,
    staleRef: ref.ts !== d.barTs,
    planExit,
    legacyExit,
    legacyNote,
  };
}

/** Ride the SL / nearest target (underlying touch), the plan's own later exit, else the venue close. */
function rideLevels(
  d: GradeDecision,
  i: InTradeInputs,
  side: 'LONG' | 'SHORT',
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
      if (fin(sl) && (long ? u.low <= sl : u.high >= sl)) {
        const gapped = long ? u.open <= sl : u.open >= sl;
        if (gapped) return { price: b.open, ts: b.ts, why: 'STOP', fill: 'GAP_OPEN' };
        return { price: side === 'LONG' ? b.low : b.high, ts: b.ts, why: 'STOP', fill: 'BAR_WORST' };
      }
      if (target !== null && (long ? u.high >= target : u.low <= target)) return { price: b.close, ts: b.ts, why: 'TARGET', fill: 'CLOSE' };
    }
    if (fin(i.planExitBarTs) && b.ts >= i.planExitBarTs) return { price: b.close, ts: b.ts, why: 'PLAN_EXIT', fill: 'CLOSE' };
  }
  return { price: last.close, ts: last.ts, why: 'CLOSE', fill: 'CLOSE' };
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

/** One graded in-trade decision, as positionOutcomes reads it. */
export interface PositionGradeRow {
  setup: SetupType;
  /** planId:token:open-time of the position's oldest open leg. */
  positionKey: string;
  action: PlanDecisionAction;
  refBarTs: number;
  refPrice: number;
  planExitTs: number;
  planPnl: number;
  qty: number;
  side: 'LONG' | 'SHORT';
  valueFactor: number;
  legacyPnl: number | null;
  /** Was the decision applied to the plan? A refused one never moves the position's rupees. */
  applied: boolean;
}

export interface PositionOutcome {
  setup: SetupType;
  positionKey: string;
  netPnl: number;
  deltaVsLegacy: number | null;
  /** Graded managing decisions on the position (NO_LOOK excluded). */
  decisions: number;
}

/**
 * One rupee outcome per position (charges once). The plan's chain of decisions on a position, oldest first (NO_LOOK
 * dropped): the position ends at the first decision whose simulated exit falls at or before the next decision's
 * read bar (the plan was out before the next look), else at the last decision. Its net = that decision's planPnl
 * (charges once, from its reference) + the move from the FIRST reference to its reference. Legacy = the first
 * decision's legacy outcome (measured from the same first reference).
 */
export function positionOutcomes(rows: readonly PositionGradeRow[]): PositionOutcome[] {
  const by = new Map<string, PositionGradeRow[]>();
  for (const r of rows) if (r.action !== 'NO_LOOK' && r.applied) by.set(r.positionKey, [...(by.get(r.positionKey) ?? []), r]);
  const out: PositionOutcome[] = [];
  for (const [positionKey, list] of [...by].sort(([a], [b]) => a.localeCompare(b))) {
    const chain = [...list].sort((a, b) => a.refBarTs - b.refBarTs);
    let end = chain[chain.length - 1];
    for (let k = 0; k < chain.length - 1; k++) {
      if (chain[k].planExitTs <= chain[k + 1].refBarTs) {
        end = chain[k];
        break;
      }
    }
    const first = chain[0];
    const sign = end.side === 'LONG' ? 1 : -1;
    const netPnl = round2(end.planPnl + sign * (end.refPrice - first.refPrice) * end.qty * (end.valueFactor || 1));
    out.push({
      setup: first.setup,
      positionKey,
      netPnl,
      deltaVsLegacy: fin(first.legacyPnl) ? round2(netPnl - first.legacyPnl) : null,
      decisions: chain.length,
    });
  }
  return out;
}

export interface PromotionInput {
  /**
   * Every graded decision; `counts` = it took or managed a position (never a wait / stand-aside / NO_LOOK);
   * `applied` = the plan applied it (a refused one is reported, never counted).
   */
  decisions: Array<{ setup: SetupType; ymd: string; counts: boolean; applied: boolean }>;
  positions: Array<{ setup: SetupType; netPnl: number; deltaVsLegacy: number | null }>;
}

export interface PromotionStatus {
  setup: SetupType;
  sessions: number;
  graded: number;
  /** Applied graded decisions that do not count toward the 20 (waits / stand-asides / NO_LOOK), reported separately. */
  waits: number;
  /** Graded decisions the plan REFUSED (not applied): graded as proposed, never counted toward the 20 or the rupees. */
  refused: number;
  /** Positions whose rupees make up netPnl (each counted once). */
  positions: number;
  netPnl: number;
  /** Σ delta vs legacy over the comparable positions (null when none). */
  deltaVsLegacy: number | null;
  beatsLegacy: boolean;
  ready: boolean;
}

/** Paper → live readiness per setup (5 sessions or 20 graded decisions, whichever later). Never flips a flag. */
export function promotionStatus(input: PromotionInput, cfg: { promoteSessions: number; promoteDecisions: number }): PromotionStatus[] {
  const setups = new Set<SetupType>([...input.decisions.map((d) => d.setup), ...input.positions.map((p) => p.setup)]);
  return [...setups].sort().map((setup) => {
    const all = input.decisions.filter((d) => d.setup === setup);
    const mine = all.filter((d) => d.applied);
    const counted = mine.filter((d) => d.counts);
    const sessions = new Set(counted.map((d) => d.ymd)).size;
    const positions = input.positions.filter((p) => p.setup === setup);
    const netPnl = round2(positions.reduce((s, p) => s + (fin(p.netPnl) ? p.netPnl : 0), 0));
    const deltas = positions.map((p) => p.deltaVsLegacy).filter(fin);
    const delta = deltas.length ? round2(deltas.reduce((s, v) => s + v, 0)) : null;
    const beatsLegacy = delta !== null && delta > 0;
    const ready = sessions >= cfg.promoteSessions && counted.length >= cfg.promoteDecisions && netPnl > 0 && beatsLegacy;
    return { setup, sessions, graded: counted.length, waits: mine.length - counted.length, refused: all.length - mine.length, positions: positions.length, netPnl, deltaVsLegacy: delta, beatsLegacy, ready };
  });
}
