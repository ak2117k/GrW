import api from './api';

/**
 * Client for the news engine's story threads (apps/api/src/modules/news-engine/controllers/news-engine.controller.ts).
 * The types mirror that controller's wire contract (dates arrive as ISO strings).
 *
 * Best effort, like newsAi.ts: 404 (an API without the module) resolves to "nothing yet", 5xx is thrown as a
 * NewsEngineError the panel shows as a quiet message (no global "Server error" toast from a background poll),
 * 401 still reaches the shared interceptor so token refresh keeps working.
 */

export type NewsEngineMode = 'off' | 'shadow' | 'on';
export type NewsKindState = 'context' | 'paper' | 'live';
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

export interface CalibrationBucket {
  lo: number;
  hi: number;
  n: number;
  hitRate: number;
}

export interface NewsKindTrack {
  kind: NewsKind;
  state: NewsKindState;
  since: string;
  graded: number;
  brier: number | null;
  /** n-weighted direction hit rate, 0–1; null with no graded views. */
  hitRate: number | null;
  buckets: CalibrationBucket[];
  paperPnl: number;
  ownerOkAt: string | null;
  /** Promotion note: "awaiting owner OK since …", who approved, why it was demoted (null = none). */
  note: string | null;
  stored: boolean;
}

export interface NewsEventRef {
  id: string;
  kind: string;
  title: string;
  startsAt: string;
  impact: string;
}

export interface ThreadUnderlyingView {
  underlying: string;
  direction: 'UP' | 'DOWN';
  /** 0–1 */
  probability: number;
  moveBand: 'SMALL' | 'MEDIUM' | 'LARGE';
  horizonEnd: string;
  /** 0–1 */
  pricedIn: number;
  reasons: string[];
}

export interface Corroboration {
  independent: number;
  sources: Array<{ name: string; type: string; reliability: number }>;
  official: boolean;
  score: number;
}

export interface MarketCheck {
  underlying: string;
  moveAtr: number;
  trend15m: 'UP' | 'DOWN' | 'FLAT';
  oiChangeNear: number | null;
  vix: number | null;
  asOf: string;
}

export interface NewsThreadView {
  id: string;
  revision: number;
  madeAt: string;
  trigger: string;
  model: string;
  backfilled: boolean;
  corroboration: Corroboration;
  market: MarketCheck[];
  views: ThreadUnderlyingView[];
}

export interface NewsThreadSummary {
  id: string;
  kind: NewsKind;
  title: string;
  status: 'OPEN' | 'CLOSED';
  importance: number;
  firstSeen: string;
  lastSeen: string;
  horizonEnd: string | null;
  event: NewsEventRef | null;
  latestView: NewsThreadView | null;
  kindTrack: NewsKindTrack;
}

export interface NewsThreadMember {
  articleId: string;
  title: string | null;
  url: string | null;
  publishedAt: string | null;
  source: string | null;
  sourceType: string | null;
  reliability: number | null;
  wireGroup: string | null;
  addedAt: string;
}

export interface NewsThreadDetail extends NewsThreadSummary {
  members: NewsThreadMember[];
  views: NewsThreadView[];
}

export interface NewsThreadsResponse {
  mode: NewsEngineMode;
  threads: NewsThreadSummary[];
}

export interface NewsKindsResponse {
  mode: NewsEngineMode;
  kinds: NewsKindTrack[];
}

/** What the page gets: `deployed:false` = the API has no news-engine module (404). */
export interface NewsThreadsState extends NewsThreadsResponse {
  deployed: boolean;
}

export class NewsEngineError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'NewsEngineError';
  }
}

const softStatus = (s: number) => (s >= 200 && s < 300) || s === 404 || s >= 500;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function check(status: number, what: string): void {
  if (status >= 500) throw new NewsEngineError(status, `${what} unavailable (${status})`);
}

function expectShape<T>(ok: boolean, data: unknown, what: string): T {
  if (!ok) throw new NewsEngineError(0, `${what}: unexpected response`);
  return data as T;
}

/** Threads with their latest view (default: open ones). */
export async function getNewsThreads(params: { status?: 'OPEN' | 'CLOSED' | 'all'; kind?: NewsKind; limit?: number } = {}): Promise<NewsThreadsState> {
  const res = await api.get('/news-engine/threads', { params, validateStatus: softStatus });
  if (res.status === 404) return { deployed: false, mode: 'off', threads: [] };
  check(res.status, 'News threads');
  const d = res.data as unknown;
  const body = expectShape<NewsThreadsResponse>(isObj(d) && typeof d.mode === 'string' && Array.isArray(d.threads), d, 'News threads');
  return { deployed: true, ...body };
}

/** One thread with its members and every view revision; null when the thread (or the module) is not there. */
export async function getNewsThread(id: string): Promise<NewsThreadDetail | null> {
  const res = await api.get(`/news-engine/threads/${encodeURIComponent(id)}`, { validateStatus: softStatus });
  if (res.status === 404) return null;
  check(res.status, 'News thread');
  const d = res.data as unknown;
  return expectShape<NewsThreadDetail>(isObj(d) && typeof d.id === 'string' && Array.isArray(d.members) && Array.isArray(d.views), d, 'News thread');
}

/** Every kind of news with its promotion state and track record; null without the module. */
export async function getNewsKinds(): Promise<NewsKindsResponse | null> {
  const res = await api.get('/news-engine/kinds', { validateStatus: softStatus });
  if (res.status === 404) return null;
  check(res.status, 'News kinds');
  const d = res.data as unknown;
  return expectShape<NewsKindsResponse>(isObj(d) && Array.isArray(d.kinds), d, 'News kinds');
}
