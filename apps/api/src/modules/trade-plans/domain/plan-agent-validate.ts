import { ownerBlocks } from './owner-rules';
import type { PlanAction, PlanReply, PlanStatus, TradePlanRow } from './plan.types';
import { parseWaitCondition } from './wait-for';

/**
 * Trading-rule checks on one parsed plan-agent reply (spec 2026-11-30 §6.3, §6.4, §9a). Pure. Returns the problems;
 * empty = the decision may go on to the order gate. This is defence in depth, not the gate: the gate alone says yes to
 * an order, and it re-checks the ADD / re-entry limits itself.
 *
 * A WAIT_FOR whose `then` is ADD or RE_ENTER is checked NOW as that action (status, ADD rules, cap vs noise, owner
 * order), so a deferred action cannot bypass a rule the direct one would hit.
 *
 * Problems (codes, in a fixed order):
 *   STALE_BAR               decision.barTs is not the bar the packet showed
 *   WRONG_STATUS            MOVE_SL/MOVE_TARGET/ADD/BOOK/EXIT only when IN_TRADE; HOLD when IN_TRADE, WATCHING or
 *                           STOOD_ASIDE (never ENTRY_PENDING); RE_ENTER only when WATCHING;
 *                           a WAIT_FOR whose `then` is ADD/EXIT needs IN_TRADE, `then` RE_ENTER needs WATCHING
 *   NO_PRICE                MOVE_SL / MOVE_TARGET with no finite last close to check the side against
 *   NO_CURRENT_SL           MOVE_SL on an IN_TRADE plan whose current SL is unknown (cannot prove it is not a loosen)
 *   NEVER_LOOSEN            LONG new SL below the current one; SHORT above
 *   SL_WRONG_SIDE           LONG SL at/above the last 15m close; SHORT at/below
 *   TARGET_WRONG_SIDE       LONG target at/below the last close; SHORT at/above
 *   ADD_NOT_ALLOWED         plan.body.add.allowed is false
 *   ADD_SL_NOT_AT_ENTRY     the SL on the open lots is not at/beyond entry (LONG ≥, SHORT ≤), or SL / entry unknown;
 *                           entry = the stricter of the entry fill and the entry-band edge
 *   ADD_OVER_MAX_LOTS       lotsOpen + 1 > min(lotsMax, body.add.maxLots, 2)
 *   ADD_PROFIT_RISK_LOW     profitRisk below body.add.minProfitRisk
 *   BOOK_PARTIAL_NEEDS_LOTS a numeric BOOK when ≤ 1 lot is open, or more lots than are open
 *   GOALPOST_WITHOUT_REASON an active WAIT_FOR replaced by WAIT_FOR / STAND_ASIDE / RE_ENTER with cancelWait empty
 *   NO_PROFIT_RISK          every action but HOLD must state a finite profit:risk ≥ 0
 *   NO_EVIDENCE             no evidence line
 *   OWNER_ORDER             ownerBlocks(action — or a WAIT_FOR's `then` — , ownerRestingOrder): the owner always wins
 *   BAD_WAIT                a WAIT_FOR condition / STAND_ASIDE until that parseWaitCondition rejects
 *
 * Warnings (planDecisionWarnings — RECORDED on the decision row and graded, NEVER a refusal):
 *   CAP_INSIDE_NOISE        RE_ENTER / ADD (direct or as a WAIT_FOR's `then`) when the ₹ cap as an underlying distance
 *                           is unknown, N15 is unknown, or the distance is < one N15 (expiry-day finding 2026-12-01).
 *                           Ruling 2026-12-01: record-only — the cap replay showed it does not select worse trades and
 *                           it would block most 2-lot index trades. The prompt keeps it as advice.
 */

export type PlanProblem =
  | 'STALE_BAR'
  | 'WRONG_STATUS'
  | 'NO_PRICE'
  | 'NO_CURRENT_SL'
  | 'NEVER_LOOSEN'
  | 'SL_WRONG_SIDE'
  | 'TARGET_WRONG_SIDE'
  | 'ADD_NOT_ALLOWED'
  | 'ADD_SL_NOT_AT_ENTRY'
  | 'ADD_OVER_MAX_LOTS'
  | 'ADD_PROFIT_RISK_LOW'
  | 'BOOK_PARTIAL_NEEDS_LOTS'
  | 'GOALPOST_WITHOUT_REASON'
  | 'NO_PROFIT_RISK'
  | 'NO_EVIDENCE'
  | 'OWNER_ORDER'
  | 'BAD_WAIT';

/** Recorded on the decision (graded), never a refusal. */
export type PlanWarning = 'CAP_INSIDE_NOISE';

/** Owner decision 2026-11-30: max lots per plan when adding. */
export const PLAN_ADD_LOTS_CAP = 2;

export interface PlanValidateContext {
  plan: TradePlanRow;
  /** Open ts (ms) of the closed 15m bar the packet showed. */
  barTs: number;
  /** That bar's close (underlying). */
  lastClose: number;
  /** N15 of the underlying (typical 15m range); null = unknown. */
  n15: number | null;
  /** Owner has a resting order on the plan's contract: true / false / null = unknown (treated as resting). */
  ownerRestingOrder: boolean | null;
  /** Average entry fill on the underlying for the open lots; null = unknown. */
  avgEntryUnderlying: number | null;
  /**
   * The hard ₹ cap for the order (riskRupees for the lots in question) converted to an underlying distance; null =
   * unknown. Below one N15 the stop is inside the noise (typical on expiry day and the day before).
   */
  capDistanceUnderlying: number | null;
}

const IN_TRADE_ACTIONS: readonly PlanAction[] = ['MOVE_SL', 'MOVE_TARGET', 'ADD', 'BOOK', 'EXIT'];
/** HOLD is legal with a position and while watching / standing aside (B2); never with an order in flight. */
const HOLD_STATUSES: readonly PlanStatus[] = ['IN_TRADE', 'WATCHING', 'STOOD_ASIDE'];
const REPLACES_WAIT: readonly PlanAction[] = ['WAIT_FOR', 'STAND_ASIDE', 'RE_ENTER'];
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The stricter entry: LONG = the higher of fill and band high, SHORT = the lower of fill and band low. null = unknown. */
function strictEntry(plan: TradePlanRow, fill: number | null): number | null {
  const long = plan.direction === 'LONG';
  const edge = plan.body.entry ? (long ? plan.body.entry.high : plan.body.entry.low) : null;
  const known = [fill, edge].filter((v): v is number => fin(v) && v > 0);
  if (known.length === 0) return null;
  return long ? Math.max(...known) : Math.min(...known);
}

/** The action that would place an order: the decision itself, or a WAIT_FOR's deferred ADD / RE_ENTER. */
function effectiveAction(d: PlanReply['decision']): PlanAction | null {
  return d.action === 'WAIT_FOR' ? (d.then === 'ADD' || d.then === 'RE_ENTER' ? d.then : null) : d.action;
}

/** Record-only warnings for a decision (stored on the decision row, graded). Never blocks anything. Pure. */
export function planDecisionWarnings(r: PlanReply, ctx: Pick<PlanValidateContext, 'n15' | 'capDistanceUnderlying'>): PlanWarning[] {
  const effective = effectiveAction(r.decision);
  if (effective !== 'ADD' && effective !== 'RE_ENTER') return [];
  const cap = ctx.capDistanceUnderlying;
  const n15 = ctx.n15;
  return cap === null || !fin(cap) || n15 === null || !fin(n15) || !(n15 > 0) || cap < n15 ? ['CAP_INSIDE_NOISE'] : [];
}

export function validatePlanDecision(r: PlanReply, ctx: PlanValidateContext): PlanProblem[] {
  const d = r.decision;
  const { plan } = ctx;
  const long = plan.direction === 'LONG';
  const close = ctx.lastClose;
  const haveClose = fin(close) && close > 0;
  const out = new Set<PlanProblem>();
  /** The action that would place an order: the decision itself, or a WAIT_FOR's deferred `then`. */
  const effective = effectiveAction(d);

  if (d.barTs !== ctx.barTs) out.add('STALE_BAR');

  if (IN_TRADE_ACTIONS.includes(d.action) && plan.status !== 'IN_TRADE') out.add('WRONG_STATUS');
  if (d.action === 'HOLD' && !HOLD_STATUSES.includes(plan.status)) out.add('WRONG_STATUS');
  if (d.action === 'RE_ENTER' && plan.status !== 'WATCHING') out.add('WRONG_STATUS');
  if (d.action === 'WAIT_FOR') {
    if ((d.then === 'ADD' || d.then === 'EXIT') && plan.status !== 'IN_TRADE') out.add('WRONG_STATUS');
    if (d.then === 'RE_ENTER' && plan.status !== 'WATCHING') out.add('WRONG_STATUS');
  }

  if ((d.action === 'MOVE_SL' || d.action === 'MOVE_TARGET') && !haveClose) out.add('NO_PRICE');

  if (d.action === 'MOVE_SL') {
    const cur = plan.currentSl;
    if (cur === null || !fin(cur)) {
      if (plan.status === 'IN_TRADE') out.add('NO_CURRENT_SL');
    } else if (long ? d.underlyingSl < cur : d.underlyingSl > cur) {
      out.add('NEVER_LOOSEN');
    }
    if (haveClose && (long ? d.underlyingSl >= close : d.underlyingSl <= close)) out.add('SL_WRONG_SIDE');
  }

  if (d.action === 'MOVE_TARGET' && haveClose) {
    if (d.underlyingTargets.some((t) => (long ? t <= close : t >= close))) out.add('TARGET_WRONG_SIDE');
  }

  if (effective === 'ADD') {
    const add = plan.body.add;
    if (!add.allowed) out.add('ADD_NOT_ALLOWED');
    const sl = plan.currentSl;
    const entry = strictEntry(plan, ctx.avgEntryUnderlying);
    if (sl === null || !fin(sl) || entry === null || (long ? sl < entry : sl > entry)) out.add('ADD_SL_NOT_AT_ENTRY');
    const maxLots = Math.min(plan.lotsMax, add.maxLots, PLAN_ADD_LOTS_CAP);
    if (!(plan.lotsOpen + 1 <= maxLots)) out.add('ADD_OVER_MAX_LOTS');
    if (fin(d.profitRisk) && fin(add.minProfitRisk) && d.profitRisk < add.minProfitRisk) out.add('ADD_PROFIT_RISK_LOW');
  }

  if (d.action === 'BOOK' && d.lots !== 'ALL' && (plan.lotsOpen <= 1 || d.lots > plan.lotsOpen)) out.add('BOOK_PARTIAL_NEEDS_LOTS');

  const cancelReason = typeof r.cancelWait === 'string' ? r.cancelWait.trim() : '';
  if (plan.body.waitFor && REPLACES_WAIT.includes(d.action) && cancelReason.length === 0) out.add('GOALPOST_WITHOUT_REASON');

  if (d.action !== 'HOLD' && !(fin(d.profitRisk) && d.profitRisk >= 0)) out.add('NO_PROFIT_RISK');

  if (!Array.isArray(d.evidence) || !d.evidence.some((e) => typeof e === 'string' && e.trim().length > 0)) out.add('NO_EVIDENCE');

  if (ownerBlocks(d.action, ctx.ownerRestingOrder) || (d.action === 'WAIT_FOR' && effective !== null && ownerBlocks(effective, ctx.ownerRestingOrder))) {
    out.add('OWNER_ORDER');
  }

  if (d.action === 'WAIT_FOR' && !parseWaitCondition(d.condition).ok) out.add('BAD_WAIT');
  if (d.action === 'STAND_ASIDE' && d.until !== null && !parseWaitCondition(d.until).ok) out.add('BAD_WAIT');

  return [...out];
}
