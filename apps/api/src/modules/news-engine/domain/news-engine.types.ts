/**
 * News engine shared types (2026-11-29, docs/superpowers/specs/2026-11-29-news-engine-design.md,
 * docs/superpowers/plans/2026-11-29-news-engine.md). Every later news-engine task codes against these names —
 * they are binding; add, never rename.
 */

// ─── Flag ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * NEWS_ENGINE env flag.
 *  - off (default): nothing runs — no cron, no AI call, no desk block, no row written.
 *  - shadow: threads, views, grading, calibration, desk `news` block as context, event-risk shadow records —
 *    no paper trades, no live effect.
 *  - on: shadow + paper trades for kinds in `paper` and live eligibility for kinds in `live`.
 */
export type NewsEngineMode = 'off' | 'shadow' | 'on';

/** Parses NEWS_ENGINE: trimmed, case-insensitive; unset or unknown → `off`. */
export function newsEngineModeFrom(raw: string | undefined | null): NewsEngineMode {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'shadow' || v === 'on' ? v : 'off';
}

/**
 * NEWS_DESK (final fix I1): does the desk manager see the news engine? off (default) | on. Only with NEWS_ENGINE
 * shadow / on AND NEWS_DESK=on does the desk packet carry the `news` block and news leads and the manager prompt the
 * NEWS section; otherwise the packet and prompt are byte-identical to v4 (news engine shadow = no desk influence).
 */
export type NewsDeskMode = 'off' | 'on';

/** Parses NEWS_DESK: trimmed, case-insensitive; only `on` is on — unset / unknown → `off`. */
export function newsDeskModeFrom(raw: string | undefined | null): NewsDeskMode {
  return String(raw ?? '').trim().toLowerCase() === 'on' ? 'on' : 'off';
}

// ─── Taxonomy ────────────────────────────────────────────────────────────────────────────────────────────────

/** Kinds of news (initial taxonomy, plan Global Constraints). Calibration and promotion are tracked per kind. */
export type NewsKind =
  | 'rates'
  | 'inflation'
  | 'flows'
  | 'global-cues'
  | 'commodity-supply'
  | 'results'
  | 'corporate-action'
  | 'regulatory'
  | 'geopolitics'
  | 'other';

export const NEWS_KINDS: readonly NewsKind[] = [
  'rates',
  'inflation',
  'flows',
  'global-cues',
  'commodity-supply',
  'results',
  'corporate-action',
  'regulatory',
  'geopolitics',
  'other',
];

export function isNewsKind(x: unknown): x is NewsKind {
  return typeof x === 'string' && (NEWS_KINDS as readonly string[]).includes(x);
}

export type NewsSourceType = 'wire' | 'newspaper' | 'broker_research' | 'regulator' | 'exchange' | 'aggregator';
export const NEWS_SOURCE_TYPES: readonly NewsSourceType[] = ['wire', 'newspaper', 'broker_research', 'regulator', 'exchange', 'aggregator'];

export type NewsThreadStatus = 'OPEN' | 'CLOSED';

/** Promotion track of a kind: context (shown only) → paper (paper trades) → live (desk may OPEN on it). */
export type NewsKindState = 'context' | 'paper' | 'live';

// ─── View inputs and output (stored as JSON on news_thread_views) ─────────────────────────────────────────────

/** The AI's call for one tradeable underlying of a thread. */
export interface ThreadView {
  underlying: string;
  direction: 'UP' | 'DOWN';
  /** Probability the direction is right, 0–1. */
  probability: number;
  moveBand: 'SMALL' | 'MEDIUM' | 'LARGE';
  /** ISO timestamp. */
  horizonEnd: string;
  /** How much of the move is already in the price, 0–1. */
  pricedIn: number;
  reasons: string[];
}

export interface Corroboration {
  /** Independent sources (copies of one wire count once). */
  independent: number;
  sources: Array<{ name: string; type: string; reliability: number }>;
  /** A regulator/exchange source confirms it. */
  official: boolean;
  score: number;
}

export interface MarketCheck {
  underlying: string;
  /** Move since the story began, in daily ATRs (signed). */
  moveAtr: number;
  trend15m: 'UP' | 'DOWN' | 'FLAT';
  oiChangeNear: number | null;
  vix: number | null;
  /** ISO timestamp. */
  asOf: string;
}

export interface HistoryCase {
  threadId: string;
  kind: NewsKind;
  underlying: string;
  direction: 'UP' | 'DOWN';
  probability: number;
  moveAtr: number;
  hit: boolean | null;
}

// ─── DI tokens (sibling services; each task provides its own) ─────────────────────────────────────────────────

/** Task 2: ThreaderService. */
export const NEWS_THREADER = 'NEWS_THREADER';
/** Task 3: CorroboratorService. */
export const NEWS_CORROBORATOR = 'NEWS_CORROBORATOR';
/** Task 4: MarketCheckService. */
export const NEWS_MARKET_CHECK = 'NEWS_MARKET_CHECK';
/** Task 4: HistoryService. */
export const NEWS_HISTORY = 'NEWS_HISTORY';
/** Task 5: ThreadAgentService. */
export const NEWS_THREAD_AGENT = 'NEWS_THREAD_AGENT';
/** Task 6: GraderService. */
export const NEWS_GRADER = 'NEWS_GRADER';
/** Task 6: Promotion / kind-status service. */
export const NEWS_KIND_STATUS = 'NEWS_KIND_STATUS';

// ─── Rows (repository read shapes; Decimal columns returned as numbers) ───────────────────────────────────────

export interface NewsSourceRow {
  id: string;
  name: string;
  host: string | null;
  type: NewsSourceType;
  reliability: number;
  graded: number;
  updatedAt: Date;
}

export interface NewsSourceInput {
  name: string;
  host?: string | null;
  type: NewsSourceType;
  reliability?: number;
  graded?: number;
}
export type NewsSourcePatch = Partial<Omit<NewsSourceInput, 'name'>>;

export interface NewsThreadRow {
  id: string;
  claimKey: string;
  kind: NewsKind;
  title: string;
  status: NewsThreadStatus;
  eventId: string | null;
  horizonEnd: Date | null;
  firstSeen: Date;
  lastSeen: Date;
  importance: number;
}

export interface NewsThreadInput {
  claimKey: string;
  kind: NewsKind;
  title: string;
  status?: NewsThreadStatus;
  eventId?: string | null;
  horizonEnd?: Date | null;
  firstSeen: Date;
  lastSeen: Date;
  importance?: number;
}
export type NewsThreadPatch = Partial<Omit<NewsThreadInput, 'firstSeen'>>;

export interface NewsThreadFilter {
  status?: NewsThreadStatus;
  kind?: NewsKind;
  /** last_seen ≥ since. */
  since?: Date;
  limit?: number;
}

/** A candidate thread from the trigram title search, with its similarity 0–1. */
export interface SimilarThread extends NewsThreadRow {
  similarity: number;
}

export interface NewsThreadMemberRow {
  id: string;
  threadId: string;
  articleId: string;
  sourceId: string | null;
  wireGroup: string | null;
  addedAt: Date;
}

export interface NewsThreadMemberInput {
  threadId: string;
  articleId: string;
  sourceId?: string | null;
  wireGroup?: string | null;
  addedAt: Date;
}
export type NewsThreadMemberPatch = Partial<Pick<NewsThreadMemberInput, 'threadId' | 'sourceId' | 'wireGroup'>>;

export interface NewsThreadViewRow {
  id: string;
  threadId: string;
  revision: number;
  madeAt: Date;
  trigger: string;
  model: string;
  backfilled: boolean;
  corroboration: Corroboration;
  /** One MarketCheck per underlying the view considered. */
  market: MarketCheck[];
  history: HistoryCase[];
  views: ThreadView[];
  raw: unknown;
  /** Earliest views[].horizonEnd (null when views is empty). */
  firstDueAt: Date | null;
  /** Every views[] underlying has a grade row, or the grader closed it (markGradesComplete). */
  gradesComplete: boolean;
  /** Why the view was closed without a full grade set (null when fully graded or still open). */
  gradesNote?: string | null;
}

/** createView input; revision is assigned by the repository (latest + 1 for the thread). */
export interface NewsThreadViewInput {
  threadId: string;
  madeAt: Date;
  trigger: string;
  model: string;
  backfilled?: boolean;
  corroboration: Corroboration;
  market: MarketCheck[];
  history: HistoryCase[];
  views: ThreadView[];
  raw?: unknown;
}

/** A view with at least one underlying past its horizonEnd and not yet graded. */
export interface DueView {
  view: NewsThreadViewRow;
  /** The views[] entries past horizonEnd with no grade row yet. The grader still applies event+settle / calendar. */
  due: ThreadView[];
}

export interface NewsViewGradeRow {
  id: string;
  viewId: string;
  underlying: string;
  kind: NewsKind;
  direction: 'UP' | 'DOWN';
  probability: number;
  gradedAt: Date;
  horizonEnd: Date;
  /** null = the move stayed inside the ±0.3 ATR band (no call either way). */
  directionHit: boolean | null;
  moveAtr: number;
  inBand: boolean;
  tradePnl: number | null;
  paperTradeId: string | null;
  backfilled: boolean;
}

export interface NewsViewGradeInput {
  viewId: string;
  underlying: string;
  kind: NewsKind;
  direction: 'UP' | 'DOWN';
  probability: number;
  gradedAt: Date;
  horizonEnd: Date;
  directionHit: boolean | null;
  moveAtr: number;
  inBand: boolean;
  tradePnl?: number | null;
  paperTradeId?: string | null;
  backfilled?: boolean;
}
export type NewsViewGradePatch = Partial<Pick<NewsViewGradeInput, 'tradePnl' | 'paperTradeId' | 'directionHit' | 'moveAtr' | 'inBand'>>;

export interface NewsViewGradeFilter {
  kind?: NewsKind;
  /** Omit for both; false = live-made only (what promotion counts). */
  backfilled?: boolean;
  /** graded_at ≥ since. */
  since?: Date;
  /** Newest first. */
  limit?: number;
}

export interface CalibrationBucket {
  lo: number;
  hi: number;
  n: number;
  hitRate: number;
  /** Mean stated probability of the bucket's views (Task 6 M4: calibration is judged against it). */
  meanP?: number;
}

export interface NewsKindStatusRow {
  kind: NewsKind;
  state: NewsKindState;
  since: Date;
  graded: number;
  brier: number | null;
  buckets: CalibrationBucket[];
  paperPnl: number;
  ownerOkAt: Date | null;
  note: string | null;
  /** false = no row stored yet; the returned value is the `context` default. */
  stored: boolean;
}

export type NewsKindStatusPatch = Partial<Omit<NewsKindStatusRow, 'kind' | 'stored'>>;

export interface EventRiskShadowRow {
  id: string;
  at: Date;
  underlying: string;
  eventId: string | null;
  decisionRef: string;
  wouldBlock: boolean;
  outcomePnl: number | null;
  outcomeAt: Date | null;
}

export interface EventRiskShadowInput {
  at: Date;
  underlying: string;
  eventId?: string | null;
  decisionRef: string;
  wouldBlock: boolean;
}

export interface EventRiskShadowFilter {
  since?: Date;
  underlying?: string;
  wouldBlock?: boolean;
  /** true = only rows still waiting for their outcome. */
  pendingOutcome?: boolean;
  limit?: number;
}
