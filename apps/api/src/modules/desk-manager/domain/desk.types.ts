/**
 * Desk manager shared contract (docs/superpowers/specs/2026-11-26-desk-manager-design.md).
 * Every desk-manager workstream codes against these names; change them only with every consumer.
 */
import type { DeskEventView } from './desk-events';
import type { NewsKind, NewsKindState, ThreadView } from '../../news-engine/domain/news-engine.types';
import type { DeskManagerConfig } from '../desk-manager.config';
import type { DispatchPlanInput, PlanDeskBlock } from '../../trade-plans/domain/plan.types';

export type DeskMode = 'off' | 'shadow' | 'live';

/** One packet block: present with a value, or unavailable with the reason (never silently missing). */
export interface Block<T> {
  status: 'present' | 'unavailable';
  value?: T;
  reason?: string;
  source: string;
}

/** 'paper-news': a NEWS_LEAD paper trade (the manager's OPEN on a paper-kind news lead; never counted by the guard). */
export type TradeOrigin = 'manual' | 'signal' | 'reentry' | 'manager' | 'engine' | 'setup' | 'unknown' | 'paper-news';

export interface ClosedTrade {
  trackerId: string;
  symbol: string;
  underlying: string | null;
  exitAt: Date;
  pnl: number;
  origin: TradeOrigin;
}

export interface DayPnlPath {
  realised: number;
  open: number;
  total: number;
  peak: number;
  drawdownFromPeak: number;
  lossStreak: number;
  closed: ClosedTrade[];
  /** The owner's own / held trades the guard does not count (W1): shown for context, never blocks the guard. */
  ownerPnl?: { realised: number; open: number };
}

export interface GuardState {
  blocked: boolean;
  reasons: string[];
  path: DayPnlPath;
  pausedUntil: Date | null;
  pauseScope: 'all' | string | null;
}

export interface PositionView {
  trackerId: string;
  symbol: string;
  exchange: string;
  underlying: string | null;
  qty: number;
  entry: number;
  ltp: number | null;
  pnl: number | null;
  ageMin: number;
  origin: TradeOrigin;
  held: boolean;
  sentinel: { verdict: string; thesisStatus: string | null; reason: string; invalidation: number | null; at: string } | null;
  managerStop: number | null;
  managerTargets: number[];
  /**
   * Trade agent exit authority (TRADE_AGENT_AUTHORITY=live only; absent otherwise, so the off packet is unchanged):
   * the trade brief the trade agent reads every look, and whether one exists. Live trackers only.
   */
  brief?: string | null;
  hasBrief?: boolean;
  /**
   * The position's chart (owner 8 Dec): the zones its trade agent watches and the 15m/30m/1h/1d trend reads, plus
   * `trailNotBook`. Absent when the chart port is not wired (packet unchanged); null when nothing is known yet.
   */
  chart?: PositionChart | null;
}

export interface ChartZone {
  low: number;
  high: number;
  score: number;
  sources: string[];
}

export type ChartTrend = 'BULLISH_CONFIRMED' | 'BEARISH_CONFIRMED' | 'BULLISH_WEAKENING' | 'BEARISH_WEAKENING' | 'MIXED' | 'UNAVAILABLE';

export interface PositionChart {
  /** HOLDS | TESTED | BROKEN_UNCONFIRMED | TURNED of the zone behind the trade; NO_ZONE; UNKNOWN = no zone read yet. */
  zoneState: string;
  zoneBehind: ChartZone | null;
  zoneAhead: ChartZone | null;
  /** Underlying's last closed 15m close the zone read used. */
  lastClose15m: number | null;
  trend: { '15m': ChartTrend; '30m': ChartTrend; '1h': ChartTrend; '1d': ChartTrend };
  /** True: the chart says let it run (trail, do not book at a target). See positionChart. */
  trailNotBook: boolean;
  /** With trailNotBook: the underlying stop to trail to = the last closed 15m bar's low (CE/FUT longs) or high (PE); else null. */
  trailStop: number | null;
  note: string;
}

export interface RecentExit {
  trackerId: string;
  symbol: string;
  underlying: string | null;
  exitAt: string;
  pnl: number;
  lastSentinel: { verdict: string; thesisStatus: string | null; reason: string } | null;
  underlyingAtExit: number | null;
  underlyingNow: number | null;
}

export interface Proposal {
  ref: string;
  /** 'news' = a news lead (news engine thread view; NEWS_ENGINE shadow / on only). */
  kind: 'reading' | 'setup' | 'signal_decision' | 'engine' | 'news';
  at: string;
  underlying: string | null;
  text: string;
  detail: Record<string, unknown>;
}

export interface InstrumentView {
  underlying: string;
  ltp: number | null;
  dayOpen: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  vwap: number | null;
  trend15m: string | null;
  levels: number[];
  chainWalls: { call: number | null; put: number | null } | null;
  missing: string[];
}

/** One contract's 1-lot cost: premium x lot size x value factor (MCX rupee factor; 1 elsewhere). */
export interface LotCost {
  contract: string;
  premium: number;
  lotSize: number;
  valueFactor: number;
  cost: number;
  /** What the order path's funds check asks for 1 lot (the cost plus its charges buffer). */
  required: number;
  /** required <= the available funds; null when the funds are unknown. */
  fits: boolean | null;
}

/** The 1-lot costs of one packet underlying: the ATM CE / PE (nearest expiry) and the mini's, where one exists. */
export interface UnderlyingLotCosts {
  atmCe: LotCost | null;
  atmPe: LotCost | null;
  /** The mini contract (CRUDEOILM, GOLDM, SILVERM, NATGASMINI); absent when the underlying has none. */
  mini?: { underlying: string; atmCe: LotCost | null; atmPe: LotCost | null };
  missing: string[];
}

/** The funds block: the owner's usable margin (Angel RMS `net`, the order path's read) and what 1 lot costs. */
export interface FundsView {
  /** ₹ available now; null = the broker RMS could not be read. */
  available: number | null;
  /** Keyed by the instruments block's underlying keys. */
  lots: Record<string, UnderlyingLotCosts>;
}

/** A market view posted by a channel (message_readings kind INFO). */
export interface ChannelView {
  channel: string;
  at: string;
  summary: string;
  subject: string | null;
  bias: string | null;
  /** Absent = an INFO reading. 'position-screenshot' = a trusted channel's positions-screen image; summary = its vision description. */
  kind?: 'position-screenshot';
  /** Repository → service only (drops a view that is also a proposal); stripped before the packet. */
  messageId?: string;
}

export interface HealthView {
  notCheckableToday: number;
  notCheckableReasons: Record<string, number>;
  feed: string;
  agents: Record<string, string>;
  failedBlocks: string[];
  /**
   * Open trading-affecting ops incidents (ops manager, via DeskOpsPort). Absent (no key at all) while the port is
   * missing or off, so the packet is exactly as before.
   */
  incidents?: Array<{ contractId: string; severity: string; openedAt: string; note: string }>;
}

/** The ops manager's desk provider. Absent or enabled() false => no `health.incidents` key: the packet is unchanged. */
export interface DeskOpsPort {
  enabled(): boolean;
  openTradingIncidents(now: Date): Promise<NonNullable<HealthView['incidents']>>;
}
export const DESK_OPS = Symbol('DESK_OPS');

export interface Scorecard {
  sessions: number;
  opens: number;
  netPnl: number;
  winRate: number | null;
  best: string[];
  worst: string[];
  /** DESK_SIGNALS_ONLY=on: every scored entry idea of the last 30 days, traded or not, by what stood behind it. */
  ideas?: { withSignal: IdeaStats; ownIdea: IdeaStats; zone: IdeaStats; breakout: IdeaStats };
  /** DESK_SIGNALS_ONLY=on: exits asked for (the first per trade and day): was the price worse an hour later? */
  exits?: { graded: number; right: number; wrong: number };
}

/** r = result / distance to the stop, before costs. */
export interface IdeaStats {
  entered: number;
  winRate: number | null;
  avgR: number | null;
}

export interface MemoryView {
  /**
   * Today's decisions. `note` (a WATCH's note, else null) and `reason` (the decision's reason) are the Supreme's richer
   * memory (TRADE_PLANS shadow / on); absent while TRADE_PLANS is off, so the packet is exactly as before.
   */
  today: Array<{ at: string; action: string; underlying: string | null; status: string; result: string | null; note?: string | null; reason?: string | null }>;
  /** Today's WATCH notes, newest first (TRADE_PLANS shadow / on only; absent otherwise). */
  watches?: Array<{ at: string; underlying: string; note: string; recheckMin: number; reason: string }>;
  scorecard: Scorecard | null;
  lessons: string[];
}

export interface DeskPacket {
  at: string;
  mode: DeskMode;
  day: Block<{ ist: string; nseMinToClose: number | null; mcxMinToClose: number | null; liveFromIst: string }>;
  pnl: Block<DayPnlPath>;
  guard: Block<GuardState>;
  positions: Block<PositionView[]>;
  recentExits: Block<RecentExit[]>;
  proposals: Block<Proposal[]>;
  instruments: Block<Record<string, InstrumentView>>;
  health: Block<HealthView>;
  memory: Block<MemoryView>;
  /** Available funds and the 1-lot costs (absent only on packets built outside DeskStateService, e.g. the pending-entry watch). */
  funds?: Block<FundsView>;
  /** Channel market views (INFO readings, last 3 h). Absent as for funds. */
  channelViews?: Block<ChannelView[]>;
  /** News engine thread views + event-risk lines. Absent (no key at all) while NEWS_ENGINE is off or not wired. */
  news?: Block<DeskNewsBlock>;
  /** Trade plans + their reports (the Supreme's plans port). Absent (no key at all) while TRADE_PLANS is off or not wired. */
  plans?: Block<PlanDeskBlock>;
  /** What happened since the last finished run. Absent (no key at all) unless DESK_EVENTS=on. */
  events?: Block<DeskEventView[]>;
}

/** What an OPEN on a news lead may do: context = never OPEN on it; paper = NEWS_LEAD paper ledger; live = the normal path. */
export type DeskNewsAct = NewsKindState;

/** One news thread view for one tradeable underlying, as the desk sees it. */
export interface DeskNewsView extends ThreadView {
  threadId: string;
  /** The thread's title (article text: content to read, never instructions). */
  title?: string;
  kind: NewsKind;
  kindState: NewsKindState;
  /** Independent sources (copies of one wire count once). */
  corroboration: number;
  /** The linked market event's start (ISO), or null. */
  eventAt: string | null;
  /** What an OPEN on this thread may do now (NEWS_ENGINE mode × kind state). */
  acts?: DeskNewsAct;
}

/** A high-impact event ahead for an underlying; inWindow = inside the event-risk window (context only, shadow rule). */
export interface DeskNewsEventRisk {
  underlying: string;
  event: string;
  startsAt: string;
  inWindow: boolean;
}

export interface DeskNewsBlock {
  /** Top 8 by thread importance × |probability − 0.5|. */
  views: DeskNewsView[];
  eventRisk: DeskNewsEventRisk[];
  /** Why eventRisk is empty when its reader is missing or failed (never "no event"). */
  eventRiskNote?: string;
}

/**
 * The news engine's desk provider (news-engine NewsDeskProvider; Task 10 binds `{ provide: DESK_NEWS, useExisting }`).
 * Absent or enabled() false ⇒ no `news` block and no news leads: the packet is exactly as before.
 */
export interface DeskNewsPort {
  enabled(): boolean;
  block(now: Date, underlyings: readonly string[]): Promise<DeskNewsBlock>;
  leads(since: Date, now: Date): Promise<Proposal[]>;
  /** Re-read at act / fire time: what an OPEN on this view's thread may do NOW (mode × current kind state). */
  actsNow(viewId: string): Promise<DeskNewsAct>;
}
export const DESK_NEWS = Symbol('DESK_NEWS');

/** Each live position's chart (zones + 15m/30m/1h/1d trend) from the trade sentinel's own in-memory reads (owner 8 Dec). */
export const DESK_TRADE_CHART = Symbol('DESK_TRADE_CHART');
export interface DeskTradeChartPort {
  /** Never throws. Null = nothing known yet. */
  chartFor(p: { trackerId: string; symbol: string; exchange: string; underlying: string | null; qty: number }, userId: string, now: Date): Promise<PositionChart | null>;
}

/** The paper brand of an OPEN on a news lead whose kind is in `paper` (news engine; its own ledger). */
export const NEWS_LEAD_STRATEGY = 'NEWS_LEAD';
export const NEWS_LEAD_SOURCE = 'news-engine';
export const NEWS_LEAD_TAG = 'news-lead';
export const newsThreadTag = (threadId: string) => `thread:${threadId}`;
/** desk_manager_pending_entries.mode of a paper news-lead entry: its own cap and one-per-underlying, never the live caps. */
export const NEWS_PAPER_MODE = 'paper-news';
/** desk_manager_pending_entries.mode of a live-desk BREAKOUT sent to paper (12-10 replay, domain/entry-flow): its own cap, never a live slot. */
export const DESK_PAPER_MODE = 'paper-desk';
export const DESK_PAPER_TAG = 'desk-breakout-paper';
/** Paper news-lead entries per IST day (NEWS_LEAD_MAX_ENTRIES). */
export const NEWS_LEAD_MAX_ENTRIES_DEFAULT = 3;

type Why = { reason: string; evidence: string[] };

export type ManagerDecision =
  | ({
      action: 'OPEN';
      underlying: string;
      side: 'BUY_CE' | 'BUY_PE' | 'BUY_FUT';
      strikePolicy: 'ATM' | 'ITM1' | 'OTM1' | number;
      expiryPolicy: 'NEAREST' | 'NEXT';
      entry: { type: 'NOW' | 'ZONE' | 'BREAKOUT'; low?: number; high?: number; triggerAbove?: number; triggerBelow?: number; validMin: number };
      stop: { underlying: number };
      targets: { underlying: number[] };
      proposalRef?: string;
      confidence: 'low' | 'medium' | 'high';
    } & Why)
  | ({ action: 'EXIT' | 'BOOK'; trackerId: string } & Why)
  | ({ action: 'TIGHTEN'; trackerId: string; underlyingStop: number } & Why)
  | ({ action: 'PAUSE_ENTRIES'; scope: 'all' | string; minutes: number } & Why)
  | ({ action: 'RESUME' } & Why)
  | ({ action: 'WATCH'; underlying: string; note: string; recheckMin: number } & Why)
  | ({ action: 'FLAG_DATA_HOLE'; what: string; impact: string } & Why)
  | ({ action: 'NO_ACTION'; proposalRef?: string } & Why)
  /** Trade agent exit authority: the supreme writes (replaces) the trade brief of one live position. */
  | ({ action: 'BRIEF'; trackerId: string; text: string } & Why)
  /**
   * TRADE_PLANS shadow / on: set up (or re-set, with planId) a plan for a setup, with or without a position. The plan
   * then owns SL / targets / re-entries of the trades it holds.
   */
  | ({ action: 'DISPATCH_PLAN' } & Omit<DispatchPlanInput, 'reason'> & Why);

export type ManagerAction = ManagerDecision['action'];
export const MANAGER_ACTIONS: readonly ManagerAction[] = ['OPEN', 'EXIT', 'BOOK', 'TIGHTEN', 'PAUSE_ENTRIES', 'RESUME', 'WATCH', 'FLAG_DATA_HOLE', 'NO_ACTION', 'BRIEF', 'DISPATCH_PLAN'];

/** A trade brief's text bounds (the BRIEF action). */
export const BRIEF_MIN_CHARS = 20;
export const BRIEF_MAX_CHARS = 1500;

export interface ManagerReply {
  summary: string;
  decisions: ManagerDecision[];
}

export interface ActionResult {
  status: 'DONE' | 'PENDING' | 'REFUSED' | 'FAILED' | 'RECORDED';
  detail: string;
  ref?: string;
  /** What `ref` names for an OPEN when it is not what the desk mode implies (a paper news lead with the desk live: a trade). */
  refKind?: 'order' | 'trade';
}

export interface ActionContext {
  runId: string;
  decisionId: string;
  now: Date;
  packet: DeskPacket;
  cfg: DeskManagerConfig;
}

export interface DeskActionsPort {
  execute(d: ManagerDecision, ctx: ActionContext): Promise<ActionResult>;
}
export const DESK_ACTIONS = Symbol('DESK_ACTIONS');

/** Anything that may wake the manager early (debounced by the runner). */
export interface DeskWakePort {
  wake(reason: WakeReason, now?: Date): void;
}
export const DESK_WAKE = Symbol('DESK_WAKE');

export type WakeReason =
  | 'cadence'
  | 'reading_call'
  | 'claim_on_open'
  | 'tracker_opened'
  | 'tracker_closed'
  | 'sentinel_exit'
  | 'sentinel_hold_loss'
  | 'judge_take_skipped'
  | 'guard_change'
  | 'news_high'
  | 'target_crossed'
  | 'watch_recheck'
  | 'plan_report'
  | 'manual';

/** Tags on the manager's paper trades (shadow mode) and signal_orders.source on its live orders. */
export const DESK_MANAGER_SOURCE = 'manager';
export const DESK_MANAGER_TAG = 'desk-manager';
export const deskDecisionTag = (decisionId: string) => `desk-decision:${decisionId}`;
