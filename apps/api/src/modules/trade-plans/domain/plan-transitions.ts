import { TRADE_PLAN_DEFAULTS, type TradePlansConfig } from '../trade-plans.config';
import {
  BAR_MS,
  TERMINAL_PLAN_STATUSES,
  type NewPlanEvent,
  type PlanAction,
  type PlanActor,
  type PlanBody,
  type PlanDecision,
  type PlanEventKind,
  type PlanPatch,
  type PlanStatus,
  type TradePlanRow,
  type WaitFor,
} from './plan.types';

/**
 * The plan state machine (spec 2026-11-30 §6.2, §6.3, §9a.1, M1 Task 13). Pure: how one decision or one owner event
 * changes a plan. The PlanStore applies the result under the version lock; on a conflict it re-reads and re-runs
 * these functions on the NEW version, so a patch is always computed from the row it is written against.
 *
 * Transitions:
 *   WATCHING + RE_ENTER          → ENTRY_PENDING (+REENTER). reEntriesUsed is counted on the fill, never on the ask.
 *   IN_TRADE + EXIT / BOOK ALL   → WATCHING when reEntriesUsed < min(body.reentry.max, cfg.reentriesPerPlan) and before
 *                                  the plan expires (earlier of body.expiresAt and validUntil), else DONE (+EXIT);
 *                                  lotsOpen 0; a WAIT_FOR whose `then` needs a position (ADD / EXIT) is dropped.
 *   IN_TRADE + BOOK n (< open)   → lotsOpen − n (+BOOK n)
 *   MOVE_SL                      → currentSl + SL_MOVED (+ARM_SL). Ratchet only: transitionProblems blocks a loosen.
 *   MOVE_TARGET                  → currentTargets + TARGET_MOVED
 *   ADD                          → body.pendingAdd = { barTs, version } (+ADD); lots are counted on the fill. A second
 *                                  ADD (or WAIT_FOR then ADD) is refused ADD_PENDING until resolvePendingAdd runs on the
 *                                  ADD leg's fill or reject (callers MUST resolve every refusal too, e.g. ADD_PATH_OFF).
 *   WAIT_FOR                     → body.waitFor + WAIT_FOR (WAIT_CANCELLED with the reason first when one is replaced)
 *   STAND_ASIDE                  → STOOD_ASIDE, body.standAside + STAND_ASIDE (an active wait is cancelled)
 *   HOLD (IN_TRADE / WATCHING / STOOD_ASIDE) → no patch but lastLookAt
 * Every decision stamps lastLookAt; every status change also writes a STATUS event. DONE / CANCELLED are final.
 */

export type PlanEffect =
  | { kind: 'ARM_SL'; underlying: number }
  | { kind: 'EXIT' }
  | { kind: 'BOOK'; lots: number | 'ALL' }
  | { kind: 'REENTER' }
  | { kind: 'ADD' }
  | { kind: 'NONE' };

export interface TransitionResult {
  patch: PlanPatch;
  events: NewPlanEvent[];
  effects: PlanEffect[];
}

export interface DecisionContext {
  actor: PlanActor;
  now: Date;
  cfg: TradePlansConfig;
  /** The look's reason for cancelling an active WAIT_FOR (PlanReply.cancelWait), else null. */
  cancelWait: string | null;
  /**
   * The scheduler acting on a met WAIT_FOR (EXIT / ADD): when the plan's active wait has this id, the same patch writes
   * one WAIT_MET event with `payload` and clears the wait, so the met wait and its action land in ONE transaction.
   */
  consumeWait?: { waitId: string; payload: Record<string, unknown> } | null;
}

export type OwnerEvent =
  /** brokerQty is the broker's signed net quantity: the plan's lots are SET from it (ledger = brokerQty). */
  | { kind: 'OWNER_ADD' | 'OWNER_REDUCE'; qtyDelta: number; brokerQty: number }
  | { kind: 'OWNER_EXIT' | 'APP_EXIT'; price: number };

/** Problems the store checks on EVERY version it writes against (on top of the caller's revalidate). */
export type TransitionProblem = 'TERMINAL' | 'WRONG_STATUS' | 'NO_CURRENT_SL' | 'NEVER_LOOSEN' | 'BOOK_PARTIAL_NEEDS_LOTS' | 'ADD_PENDING';

/** An ADD the plan asked for whose leg has not filled or been rejected yet (stored in the plan body JSON). */
export interface PendingAdd {
  barTs: number;
  version: number;
}
type BodyWithPending = PlanBody & { pendingAdd?: PendingAdd | null };
export function pendingAddOf(plan: TradePlanRow): PendingAdd | null {
  return (plan.body as BodyWithPending | null)?.pendingAdd ?? null;
}

const NOTHING = (): TransitionResult => ({ patch: {}, events: [], effects: [{ kind: 'NONE' }] });
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const IN_TRADE_ACTIONS: readonly PlanAction[] = ['MOVE_SL', 'MOVE_TARGET', 'ADD', 'BOOK', 'EXIT'];
/** HOLD is legal with a position and while watching / standing aside (B2); never with an order in flight. */
const HOLD_STATUSES: readonly PlanStatus[] = ['IN_TRADE', 'WATCHING', 'STOOD_ASIDE'];

export function isTerminal(status: PlanStatus): boolean {
  return (TERMINAL_PLAN_STATUSES as readonly string[]).includes(status);
}

/**
 * Structural checks that must hold on the version being written (the last line of defence when another writer moved
 * the plan between a look's read and its write): status rules, SL ratchet, partial-book lots. Empty = may apply.
 */
export function transitionProblems(plan: TradePlanRow, d: PlanDecision): TransitionProblem[] {
  if (isTerminal(plan.status)) return ['TERMINAL'];
  const out = new Set<TransitionProblem>();
  const s = plan.status;
  if (IN_TRADE_ACTIONS.includes(d.action) && s !== 'IN_TRADE') out.add('WRONG_STATUS');
  if (d.action === 'HOLD' && !HOLD_STATUSES.includes(s)) out.add('WRONG_STATUS');
  if (d.action === 'RE_ENTER' && s !== 'WATCHING') out.add('WRONG_STATUS');
  // Standing aside with a position or an order in flight would orphan it from the bar-close looks.
  if (d.action === 'STAND_ASIDE' && (s === 'IN_TRADE' || s === 'ENTRY_PENDING')) out.add('WRONG_STATUS');
  if (d.action === 'WAIT_FOR') {
    if ((d.then === 'ADD' || d.then === 'EXIT') && s !== 'IN_TRADE') out.add('WRONG_STATUS');
    if (d.then === 'RE_ENTER' && s !== 'WATCHING') out.add('WRONG_STATUS');
  }
  if (d.action === 'MOVE_SL') {
    const cur = plan.currentSl;
    if (!fin(d.underlyingSl)) out.add('NEVER_LOOSEN');
    else if (cur === null || !fin(cur)) {
      if (s === 'IN_TRADE') out.add('NO_CURRENT_SL');
    } else if (plan.direction === 'LONG' ? d.underlyingSl < cur : d.underlyingSl > cur) out.add('NEVER_LOOSEN');
  }
  if (pendingAddOf(plan) && (d.action === 'ADD' || (d.action === 'WAIT_FOR' && d.then === 'ADD'))) out.add('ADD_PENDING');
  if (d.action === 'BOOK' && d.lots !== 'ALL' && (!fin(d.lots) || d.lots < 1 || plan.lotsOpen <= 1 || d.lots > plan.lotsOpen)) {
    out.add('BOOK_PARTIAL_NEEDS_LOTS');
  }
  return [...out];
}

/** Earliest of body.expiresAt and validUntil (ms); NaN-safe: an unparseable one is ignored, none → -Infinity (expired). */
export function planExpiryMs(plan: Pick<TradePlanRow, 'body' | 'validUntil'>): number {
  return expiryMs(plan);
}
function expiryMs(plan: Pick<TradePlanRow, 'body' | 'validUntil'>): number {
  const c = [Date.parse(plan.body?.expiresAt ?? ''), plan.validUntil instanceof Date ? plan.validUntil.getTime() : Number.NaN].filter(Number.isFinite);
  return c.length ? Math.min(...c) : Number.NEGATIVE_INFINITY;
}

/** After the position ends: WATCHING for a re-entry while re-entries remain and the plan has not expired, else DONE. */
function afterExit(plan: TradePlanRow, now: Date, reentriesPerPlan: number): PlanStatus {
  const max = Math.min(fin(plan.body?.reentry?.max) ? plan.body.reentry.max : 0, reentriesPerPlan);
  return plan.reEntriesUsed < max && now.getTime() < expiryMs(plan) ? 'WATCHING' : 'DONE';
}

class Builder {
  readonly patch: PlanPatch = {};
  readonly events: NewPlanEvent[] = [];
  readonly effects: PlanEffect[] = [];
  private body: PlanBody | null = null;

  constructor(
    private readonly plan: TradePlanRow,
    private readonly actor: PlanActor,
    private readonly now: Date,
    private readonly barTs: number | null,
  ) {}

  event(kind: PlanEventKind, payload: Record<string, unknown>): void {
    this.events.push({ planId: this.plan.id, at: this.now, actor: this.actor, kind, payload, barTs: this.barTs, version: this.plan.version });
  }

  /** Copy-on-write body edit (the patch carries the whole body, computed from this version). */
  editBody(f: (b: PlanBody) => void): void {
    if (!this.body) this.body = JSON.parse(JSON.stringify(this.plan.body)) as PlanBody;
    f(this.body);
    this.patch.body = this.body;
  }

  status(to: PlanStatus, extra: Record<string, unknown>): void {
    if (to === this.plan.status) return;
    this.patch.status = to;
    if (to === 'DONE' || to === 'CANCELLED') this.patch.nextLookAt = null;
    this.event('STATUS', { from: this.plan.status, to, ...extra });
  }

  cancelWait(reason: string, onlyIf?: (w: WaitFor) => boolean): void {
    // The current body: a wait consumed earlier in this transition is not cancelled again.
    const w = (this.body ?? this.plan.body)?.waitFor;
    if (!w || (onlyIf && !onlyIf(w))) return;
    this.event('WAIT_CANCELLED', { waitId: w.id, reason });
    this.editBody((b) => {
      b.waitFor = null;
    });
  }

  clearPendingAdd(): void {
    if (!pendingAddOf(this.plan)) return;
    this.editBody((b) => {
      (b as BodyWithPending).pendingAdd = null;
    });
  }

  done(): TransitionResult {
    return { patch: this.patch, events: this.events, effects: this.effects.length ? this.effects : [{ kind: 'NONE' }] };
  }
}

const reasonOf = (cancelWait: string | null, fallback: string) => (typeof cancelWait === 'string' && cancelWait.trim() ? cancelWait.trim() : fallback);

/** How one validated decision changes the plan. Pure; a terminal plan is returned unchanged. */
export function applyDecision(plan: TradePlanRow, d: PlanDecision, ctx: DecisionContext): TransitionResult {
  if (isTerminal(plan.status)) return NOTHING();
  const b = new Builder(plan, ctx.actor, ctx.now, fin(d.barTs) ? d.barTs : null);
  b.patch.lastLookAt = ctx.now;
  const consume = ctx.consumeWait;
  if (consume && consume.waitId && plan.body?.waitFor?.id === consume.waitId) {
    b.event('WAIT_MET', consume.payload);
    b.editBody((body) => {
      body.waitFor = null;
    });
  }
  const cancelReason = reasonOf(ctx.cancelWait, d.reason);
  const reentriesPerPlan = fin(ctx.cfg?.reentriesPerPlan) ? ctx.cfg.reentriesPerPlan : TRADE_PLAN_DEFAULTS.reentriesPerPlan;

  const exit = () => {
    const to = afterExit(plan, ctx.now, reentriesPerPlan);
    b.patch.lotsOpen = 0;
    b.clearPendingAdd();
    if (to === 'WATCHING') b.cancelWait('position closed', (w) => w.then === 'ADD' || w.then === 'EXIT');
    b.status(to, { action: d.action, reason: d.reason });
    b.effects.push({ kind: 'EXIT' });
  };

  switch (d.action) {
    case 'HOLD':
      break;
    case 'RE_ENTER':
      b.cancelWait(cancelReason);
      b.status('ENTRY_PENDING', { action: 'RE_ENTER', reason: d.reason });
      b.effects.push({ kind: 'REENTER' });
      break;
    case 'EXIT':
      exit();
      break;
    case 'BOOK':
      if (d.lots === 'ALL' || d.lots >= plan.lotsOpen) exit();
      else {
        b.patch.lotsOpen = plan.lotsOpen - d.lots;
        b.event('STATUS', { from: plan.status, to: plan.status, action: 'BOOK', lots: d.lots, lotsOpen: plan.lotsOpen - d.lots, reason: d.reason });
        b.effects.push({ kind: 'BOOK', lots: d.lots });
      }
      break;
    case 'MOVE_SL':
      b.patch.currentSl = d.underlyingSl;
      b.event('SL_MOVED', { from: plan.currentSl, to: d.underlyingSl, reason: d.reason });
      b.effects.push({ kind: 'ARM_SL', underlying: d.underlyingSl });
      break;
    case 'MOVE_TARGET':
      b.patch.currentTargets = [...d.underlyingTargets];
      b.event('TARGET_MOVED', { from: plan.currentTargets, to: d.underlyingTargets, reason: d.reason });
      break;
    case 'ADD': {
      const pending: PendingAdd = { barTs: d.barTs, version: plan.version };
      b.editBody((body) => {
        (body as BodyWithPending).pendingAdd = pending;
      });
      b.effects.push({ kind: 'ADD' });
      break;
    }
    case 'WAIT_FOR': {
      b.cancelWait(cancelReason);
      const bars = fin(d.expiresInBars) && d.expiresInBars > 0 ? Math.floor(d.expiresInBars) : 1;
      // The Nth counted bar opens at setBarTs + N bars and closes one bar later; never outlive the plan.
      const exp = Math.min(d.barTs + (bars + 1) * BAR_MS, expiryMs(plan));
      const w: WaitFor = {
        id: `w:${plan.id}:${d.barTs}:${plan.version}`,
        condition: d.condition,
        then: d.then,
        setAt: ctx.now.toISOString(),
        setBarTs: d.barTs,
        expiresAt: new Date(Number.isFinite(exp) ? exp : d.barTs + (bars + 1) * BAR_MS).toISOString(),
        reason: d.reason,
      };
      b.editBody((body) => {
        body.waitFor = w;
      });
      b.event('WAIT_FOR', { waitFor: w });
      break;
    }
    case 'STAND_ASIDE': {
      b.cancelWait(cancelReason);
      const untilAt = fin(d.untilMin) && d.untilMin > 0 ? new Date(ctx.now.getTime() + d.untilMin * 60_000).toISOString() : null;
      const standAside = { until: d.until, untilAt, reason: d.reason };
      b.editBody((body) => {
        body.standAside = standAside;
      });
      b.event('STAND_ASIDE', standAside);
      b.status('STOOD_ASIDE', { action: 'STAND_ASIDE', reason: d.reason });
      break;
    }
  }
  return b.done();
}

/**
 * The owner always wins (§9a.1). OWNER_ADD / OWNER_REDUCE set lotsOpen from the broker's quantity (|brokerQty| /
 * lot size, rounded up so the lot caps only get stricter) — never lotsOpen += delta. OWNER_EXIT (actor owner) and
 * APP_EXIT (actor code) end the position: WATCHING for a re-entry, or DONE when none remain / the plan expired.
 */
export function applyOwnerEvent(
  plan: TradePlanRow,
  e: OwnerEvent,
  now: Date,
  cfg: Pick<TradePlansConfig, 'reentriesPerPlan'> = TRADE_PLAN_DEFAULTS,
): TransitionResult {
  if (isTerminal(plan.status)) return NOTHING();
  const b = new Builder(plan, e.kind === 'APP_EXIT' ? 'code' : 'owner', now, null);

  if (e.kind === 'OWNER_ADD' || e.kind === 'OWNER_REDUCE') {
    const want = expectedSign(plan);
    if (want !== null && fin(e.brokerQty) && e.brokerQty !== 0 && Math.sign(e.brokerQty) !== want) {
      // The broker position is on the other side of the plan: the planned trade is gone; this is not its position.
      b.patch.lotsOpen = 0;
      b.clearPendingAdd();
      b.status('DONE', { cause: e.kind, qtyDelta: e.qtyDelta, brokerQty: e.brokerQty, note: 'DIRECTION_FLIPPED' });
      return b.done();
    }
    const lotSize = plan.body?.contract?.lotSize;
    const lots = fin(lotSize) && lotSize > 0 && fin(e.brokerQty) ? Math.ceil(Math.abs(e.brokerQty) / lotSize) : null;
    if (lots !== null) b.patch.lotsOpen = lots;
    // The owner opened by hand on a plan without a position: the plan now has one.
    const to: PlanStatus = e.kind === 'OWNER_ADD' && (plan.status === 'WATCHING' || plan.status === 'STOOD_ASIDE') ? 'IN_TRADE' : plan.status;
    if (to !== plan.status) b.patch.status = to;
    b.event('STATUS', {
      from: plan.status,
      to,
      cause: e.kind,
      qtyDelta: e.qtyDelta,
      brokerQty: e.brokerQty,
      lotsOpen: lots,
      ...(lots === null ? { note: 'LOT_SIZE_UNKNOWN' } : {}),
    });
    return b.done();
  }

  const reentriesPerPlan = fin(cfg?.reentriesPerPlan) ? cfg.reentriesPerPlan : TRADE_PLAN_DEFAULTS.reentriesPerPlan;
  const positioned = plan.status === 'IN_TRADE' || plan.status === 'ENTRY_PENDING';
  const to = positioned ? afterExit(plan, now, reentriesPerPlan) : plan.status;
  b.patch.lotsOpen = 0;
  b.clearPendingAdd();
  if (to === 'WATCHING') b.cancelWait('position closed', (w) => w.then === 'ADD' || w.then === 'EXIT');
  const price = (e as Extract<OwnerEvent, { price: number }>).price;
  const payload = { from: plan.status, to, cause: e.kind, price };
  if (to !== plan.status) b.status(to, { cause: e.kind, price });
  else b.event('STATUS', payload);
  return b.done();
}

/**
 * Expected sign of the broker's net quantity for this plan: bought options (CE / PE — the app only buys options) are
 * always +; a future is + for LONG, − for SHORT. null = contract unknown (no flip check).
 */
function expectedSign(plan: TradePlanRow): 1 | -1 | null {
  const kind = plan.body?.contract?.kind;
  if (kind === 'CE' || kind === 'PE') return 1;
  if (kind === 'FUT') return plan.direction === 'LONG' ? 1 : -1;
  return null;
}

/**
 * The ADD leg's outcome (fill hook / actuator / ADD service on a refusal): clears body.pendingAdd so a later ADD may be
 * asked. lotsOpen is NOT changed here (the fill hook adds the lots). No pending ADD → nothing.
 */
export function resolvePendingAdd(plan: TradePlanRow, outcome: 'FILLED' | 'REJECTED', now: Date, actor: PlanActor, detail: string | null = null): TransitionResult {
  if (isTerminal(plan.status) || !pendingAddOf(plan)) return NOTHING();
  const b = new Builder(plan, actor, now, null);
  const pending = pendingAddOf(plan);
  b.clearPendingAdd();
  b.event('STATUS', { from: plan.status, to: plan.status, cause: `ADD_${outcome}`, pendingAdd: pending, detail });
  return b.done();
}
