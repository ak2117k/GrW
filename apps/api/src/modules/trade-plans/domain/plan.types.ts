/**
 * Trade-plan domain types (spec 2026-11-30-supreme-trader-design.md §6, §9, §9a). Declarations only.
 * Vocabulary matches the `trade_plans` / `trade_plan_legs` / `trade_plan_events` / `trade_plan_decisions` columns.
 * Every level here is on the UNDERLYING's closed 15m bars unless the field name says premium.
 */

export type PlanStatus = 'WATCHING' | 'ENTRY_PENDING' | 'IN_TRADE' | 'STOOD_ASIDE' | 'DONE' | 'CANCELLED';
export const TERMINAL_PLAN_STATUSES = ['DONE', 'CANCELLED'] as const;
export type TerminalPlanStatus = (typeof TERMINAL_PLAN_STATUSES)[number];

export type PlanDirection = 'LONG' | 'SHORT';
export type SetupType = 'RANGE' | 'TREND_PULLBACK' | 'DEFAULT';
export type PlanMode = 'shadow' | 'paper' | 'live';
export type PlanActor = 'supreme' | 'trade-agent' | 'code' | 'owner';
export type LegKind = 'ENTRY' | 'ADD' | 'BOOK' | 'EXIT' | 'REENTRY';
export type LegMode = 'PAPER' | 'LIVE' | 'OWNER';
export type OrderIntent = 'ENTRY' | 'ADD' | 'REENTRY';

export type PlanEventKind =
  | 'PLAN_SET'
  | 'SL_MOVED'
  | 'TARGET_MOVED'
  | 'WAIT_FOR'
  | 'WAIT_MET'
  | 'WAIT_MET_STALE'
  | 'WAIT_CANCELLED'
  | 'STAND_ASIDE'
  | 'REPORT'
  | 'INSTRUCTION'
  | 'ACK'
  | 'STATUS'
  | 'LEG';

/** One closed 15m bar of the underlying. `ts` is the bar OPEN time in epoch ms. */
export interface Bar15 {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
}
export const BAR_MS = 900_000;

/** Machine-checkable condition, evaluated by code on closed 15m bars only (hence no timeframe field). */
export type WaitCondition =
  | { kind: 'CLOSE_ABOVE' | 'CLOSE_BELOW'; level: number; closes: 1 | 2 }
  | { kind: 'RETEST_HOLD'; side: 'ABOVE' | 'BELOW'; level: number; withinBars: number }
  | { kind: 'CLOSE_IN_ZONE'; low: number; high: number };

export interface WaitFor {
  id: string;
  condition: WaitCondition;
  then: 'RE_ENTER' | 'ADD' | 'EXIT' | 'LOOK';
  /** ISO time the wait was set. */
  setAt: string;
  /**
   * Open ts (ms) of the 15m bar the setter read. CONTRACT: evaluators count only closed bars with
   * ts >= setBarTs + BAR_MS (see waitSinceTs) — the bar the setter read never counts again.
   */
  setBarTs: number;
  expiresAt: string;
  reason: string;
}

/** Open ts (ms) of the first closed 15m bar a WaitFor may count: the bar after the one the setter read. */
export function waitSinceTs(w: Pick<WaitFor, 'setBarTs'>): number {
  return w.setBarTs + BAR_MS;
}

export interface PlanContract {
  exchange: string;
  token: string;
  tradingsymbol: string;
  lotSize: number;
  tick: number;
  kind: 'CE' | 'PE' | 'FUT';
  expiry: string | null;
}

export interface PlanBody {
  setup: SetupType;
  /** null until the first look resolves it via DeskMarket.underlyingRef. */
  underlyingRef: { exchange: string; token: string; symbol: string } | null;
  contract: PlanContract | null;
  entry: { low: number; high: number } | null;
  sl: { underlying: number | null; premium: number | null; rule: string };
  targets: { underlying: number[]; premium: number[]; rule: string };
  trail: { rule: 'NONE' | 'SWING_15M' | 'N15'; n?: number };
  add: { allowed: boolean; minProfitRisk: number; maxLots: number };
  book: { rule: string };
  reentry: { max: number };
  waitFor: WaitFor | null;
  standAside: { until: WaitCondition | null; untilAt: string | null; reason: string } | null;
  range: { low: number; high: number; touchesLow: number; touchesHigh: number } | null;
  expiresAt: string;
  source: 'DEFAULT_SIGNAL' | 'DEFAULT_THESIS' | 'SUPREME' | 'CODE';
}

/** camelCase view of a `trade_plans` row. */
export interface TradePlanRow {
  id: string;
  userId: string;
  underlying: string;
  direction: PlanDirection;
  setup: SetupType;
  status: PlanStatus;
  ownerAgent: string;
  trackerId: string | null;
  /** Free text (who/what created it); the column is unconstrained. */
  createdBy: string;
  mode: PlanMode;
  body: PlanBody;
  currentSl: number | null;
  currentTargets: number[];
  lotsOpen: number;
  lotsMax: number;
  reEntriesUsed: number;
  /** Optimistic lock. */
  version: number;
  validUntil: Date;
  lastLookAt: Date | null;
  nextLookAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type NewPlan = Omit<TradePlanRow, 'id' | 'version' | 'createdAt' | 'updatedAt'>;

export type PlanPatch = Partial<
  Pick<
    TradePlanRow,
    | 'status'
    | 'ownerAgent'
    | 'trackerId'
    | 'mode'
    | 'body'
    | 'currentSl'
    | 'currentTargets'
    | 'lotsOpen'
    | 'lotsMax'
    | 'reEntriesUsed'
    | 'validUntil'
    | 'lastLookAt'
    | 'nextLookAt'
  >
>;

export interface NewPlanEvent {
  planId: string;
  at: Date;
  actor: PlanActor;
  kind: PlanEventKind;
  payload: Record<string, unknown>;
  /** Open ts (ms) of the 15m bar the writer read, when it read one. */
  barTs: number | null;
  /** Plan version the event was written against. */
  version: number;
}

export interface NewPlanLeg {
  planId: string;
  kind: LegKind;
  mode: LegMode;
  signalOrderId: string | null;
  trackerId: string | null;
  exchange: string;
  token: string;
  tradingsymbol: string;
  lots: number;
  qty: number;
  price: number;
  underlyingPrice: number | null;
  at: Date;
  decidedBy: PlanActor;
}

/** One look's decision. Every action states its reason, evidence, profit:risk and the 15m bar it read. */
export type PlanDecision = (
  | { action: 'HOLD' }
  | { action: 'MOVE_SL'; underlyingSl: number }
  | { action: 'MOVE_TARGET'; underlyingTargets: number[] }
  | { action: 'ADD'; lots: 1 }
  | { action: 'BOOK'; lots: number | 'ALL' }
  | { action: 'EXIT' }
  | { action: 'RE_ENTER' }
  | { action: 'WAIT_FOR'; condition: WaitCondition; then: WaitFor['then']; expiresInBars: number }
  | { action: 'STAND_ASIDE'; until: WaitCondition | null; untilMin: number | null }
) & { reason: string; evidence: string[]; profitRisk: number | null; barTs: number };

export type PlanAction = PlanDecision['action'];
/** A stored decision row's action: a look's action, or NO_LOOK when the look itself failed (e.g. LLM error). */
export type PlanDecisionAction = PlanAction | 'NO_LOOK';

export interface PlanReply {
  decision: PlanDecision;
  report: string;
  /**
   * The REASON (text, not an id) this look cancels or replaces its active WAIT_FOR: what changed on which 15m bar,
   * e.g. "retest failed: 13:00 close 25,880". null = the active wait is kept (moving it without a reason is refused).
   */
  cancelWait: string | null;
}

export interface NewPlanDecision {
  planId: string;
  userId: string;
  at: Date;
  barTs: number;
  action: PlanDecisionAction;
  mode: PlanMode;
  underlying: string;
  direction: PlanDirection;
  underlyingPrice: number | null;
  payload: PlanReply | Record<string, unknown>;
  applied: boolean;
  applyNote: string | null;
  /** What the legacy path did on the same trade (shadow grading). */
  legacy: Record<string, unknown> | null;
  latencyMs: number | null;
}

/** Facts the one order gate reads for a plan-sourced order. null = unknown (gate treats as not proven). */
export interface PlanGateFacts {
  planId: string;
  status: PlanStatus;
  direction: PlanDirection;
  mode: PlanMode;
  lotsOpen: number;
  lotsMax: number;
  reEntriesUsed: number;
  reentriesToday: number | null;
  reentryLossesToday: number | null;
  currentSlUnderlying: number | null;
  avgEntryUnderlying: number | null;
  worstCaseRupeesAfter: number | null;
  firstLotRiskRupees: number | null;
  ownerRestingOrder: boolean | null;
}

/** One plan as the Supreme's desk packet shows it. */
export interface PlanView {
  id: string;
  underlying: string;
  direction: PlanDirection;
  setup: SetupType;
  status: PlanStatus;
  mode: PlanMode;
  trackerId: string | null;
  currentSl: number | null;
  currentTargets: number[];
  lotsOpen: number;
  reEntriesUsed: number;
  /** Human-readable WAIT_FOR, or null. */
  waitFor: string | null;
  /** Human-readable STAND_ASIDE, or null. */
  standAside: string | null;
  lastDecision: { action: PlanDecisionAction; reason: string; at: string } | null;
}

export interface PlanDeskBlock {
  plans: PlanView[];
  reports: Array<{ planId: string; at: string; actor: PlanActor; text: string }>;
}

/** The Supreme's DISPATCH_PLAN payload. */
export interface DispatchPlanInput {
  planId?: string;
  trackerId?: string;
  underlying: string;
  direction: PlanDirection;
  setup: 'RANGE' | 'TREND_PULLBACK';
  entry: { low: number; high: number } | null;
  stop: { underlying: number };
  targets: { underlying: number[] };
  waitFor: WaitCondition | null;
  standAsideIf: WaitCondition | null;
  maxReentries: number;
  validMin: number;
  note: string;
  reason: string;
}
