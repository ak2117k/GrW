import { ownerBlocks } from './owner-rules';
import type { PlanAction, PlanReply, TradePlanRow } from './plan.types';
import { parseWaitCondition } from './wait-for';

/**
 * Trading-rule checks on one parsed plan-agent reply (spec 2026-11-30 §6.3, §9a). Pure. Returns the problems; empty =
 * the decision may go on to the order gate (which alone says yes to an order — this is not the gate).
 *
 * Problems (codes, in a fixed order):
 *   STALE_BAR               decision.barTs is not the bar the packet showed
 *   WRONG_STATUS            HOLD/MOVE_SL/MOVE_TARGET/ADD/BOOK/EXIT only when IN_TRADE; RE_ENTER only when WATCHING;
 *                           a WAIT_FOR whose `then` is ADD/EXIT needs IN_TRADE, `then` RE_ENTER needs WATCHING
 *   NEVER_LOOSEN            LONG new SL below the current one; SHORT above
 *   SL_WRONG_SIDE           LONG SL at/above the last 15m close; SHORT at/below
 *   TARGET_WRONG_SIDE       LONG target at/below the last close; SHORT at/above
 *   ADD_NOT_ALLOWED         plan.body.add.allowed is false
 *   BOOK_PARTIAL_NEEDS_LOTS a numeric BOOK when ≤ 1 lot is open, or more lots than are open
 *   GOALPOST_WITHOUT_REASON an active WAIT_FOR replaced by WAIT_FOR / STAND_ASIDE / RE_ENTER with cancelWait empty
 *   NO_PROFIT_RISK          every action but HOLD must state a finite profit:risk ≥ 0
 *   NO_EVIDENCE             no evidence line
 *   OWNER_ORDER             ownerBlocks(action, ownerRestingOrder) — the owner always wins
 *   BAD_WAIT                a WAIT_FOR condition / STAND_ASIDE until that parseWaitCondition rejects
 */

export type PlanProblem =
  | 'STALE_BAR'
  | 'WRONG_STATUS'
  | 'NEVER_LOOSEN'
  | 'SL_WRONG_SIDE'
  | 'TARGET_WRONG_SIDE'
  | 'ADD_NOT_ALLOWED'
  | 'BOOK_PARTIAL_NEEDS_LOTS'
  | 'GOALPOST_WITHOUT_REASON'
  | 'NO_PROFIT_RISK'
  | 'NO_EVIDENCE'
  | 'OWNER_ORDER'
  | 'BAD_WAIT';

export interface PlanValidateContext {
  plan: TradePlanRow;
  /** Open ts (ms) of the closed 15m bar the packet showed. */
  barTs: number;
  /** That bar's close (underlying). */
  lastClose: number;
  /** N15 of the underlying; not used by these checks today (sizing / closeness is the gate's and structure.ts's job). */
  n15: number | null;
  /** Owner has a resting order on the plan's contract: true / false / null = unknown (treated as resting). */
  ownerRestingOrder: boolean | null;
}

const IN_TRADE_ACTIONS: readonly PlanAction[] = ['HOLD', 'MOVE_SL', 'MOVE_TARGET', 'ADD', 'BOOK', 'EXIT'];
const REPLACES_WAIT: readonly PlanAction[] = ['WAIT_FOR', 'STAND_ASIDE', 'RE_ENTER'];

export function validatePlanDecision(r: PlanReply, ctx: PlanValidateContext): PlanProblem[] {
  const d = r.decision;
  const { plan } = ctx;
  const long = plan.direction === 'LONG';
  const close = ctx.lastClose;
  const haveClose = Number.isFinite(close) && close > 0;
  const out = new Set<PlanProblem>();

  if (d.barTs !== ctx.barTs) out.add('STALE_BAR');

  if (IN_TRADE_ACTIONS.includes(d.action) && plan.status !== 'IN_TRADE') out.add('WRONG_STATUS');
  if (d.action === 'RE_ENTER' && plan.status !== 'WATCHING') out.add('WRONG_STATUS');
  if (d.action === 'WAIT_FOR') {
    if ((d.then === 'ADD' || d.then === 'EXIT') && plan.status !== 'IN_TRADE') out.add('WRONG_STATUS');
    if (d.then === 'RE_ENTER' && plan.status !== 'WATCHING') out.add('WRONG_STATUS');
  }

  if (d.action === 'MOVE_SL') {
    const cur = plan.currentSl;
    if (cur !== null && Number.isFinite(cur) && (long ? d.underlyingSl < cur : d.underlyingSl > cur)) out.add('NEVER_LOOSEN');
    if (haveClose && (long ? d.underlyingSl >= close : d.underlyingSl <= close)) out.add('SL_WRONG_SIDE');
  }

  if (d.action === 'MOVE_TARGET' && haveClose) {
    if (d.underlyingTargets.some((t) => (long ? t <= close : t >= close))) out.add('TARGET_WRONG_SIDE');
  }

  if (d.action === 'ADD' && !plan.body.add.allowed) out.add('ADD_NOT_ALLOWED');

  if (d.action === 'BOOK' && d.lots !== 'ALL' && (plan.lotsOpen <= 1 || d.lots > plan.lotsOpen)) out.add('BOOK_PARTIAL_NEEDS_LOTS');

  const cancelReason = typeof r.cancelWait === 'string' ? r.cancelWait.trim() : '';
  if (plan.body.waitFor && REPLACES_WAIT.includes(d.action) && cancelReason.length === 0) out.add('GOALPOST_WITHOUT_REASON');

  if (d.action !== 'HOLD' && !(typeof d.profitRisk === 'number' && Number.isFinite(d.profitRisk) && d.profitRisk >= 0)) out.add('NO_PROFIT_RISK');

  if (!Array.isArray(d.evidence) || !d.evidence.some((e) => typeof e === 'string' && e.trim().length > 0)) out.add('NO_EVIDENCE');

  if (ownerBlocks(d.action, ctx.ownerRestingOrder)) out.add('OWNER_ORDER');

  if (d.action === 'WAIT_FOR' && !parseWaitCondition(d.condition).ok) out.add('BAD_WAIT');
  if (d.action === 'STAND_ASIDE' && d.until !== null && !parseWaitCondition(d.until).ok) out.add('BAD_WAIT');

  return [...out];
}
