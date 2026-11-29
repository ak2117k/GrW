/**
 * Story threading rules (news engine Task 2; spec §1 "Story threads", plan Global Constraints). Pure functions, no I/O.
 *
 * An article joins a thread when (1) its claim key equals the thread's, else (2) its title is trigram-similar
 * (pg_trgm similarity ≥ 0.45) to the thread's title and the kinds match — in both cases only while the thread is
 * open: up to its linked event + settle window, else 21 days after its last story. Otherwise it starts a new thread.
 *
 * Claim key = SUBJECT|EVENT|STANCE (e.g. RBI|RBI_MPC-20261204|HIKE). The model's free-text EVENT label is replaced by
 * the linked market_events row (kind + IST date) when one is found, and STANCE synonyms fold to one word, so the same
 * claim keyed on different days by the model ("DEC-MPC", "DECEMBER-POLICY"; "RAISE", "50BPS-HIKE") lands together.
 */
import type { NewsKind, NewsSourceType, NewsThreadRow } from '../domain/news-engine.types';

// ─── Constants ────────────────────────────────────────────────────────────────────────────────────────────────

/** Articles enter threading only with news_ai_reads.importance ≥ this (or a regulator/exchange source). */
export const THREAD_MIN_IMPORTANCE = 40;
/** Trigram title similarity needed to join a thread without the same claim key. */
export const THREAD_TITLE_SIMILARITY = 0.45;
/** A thread with no linked event stays joinable this long after its last story. */
export const THREAD_WINDOW_MS = 21 * 86_400_000;
/** An event further out than this is not linked. */
export const EVENT_LOOKAHEAD_MS = 90 * 86_400_000;
/** Thread candidates are searched this far back (event-linked threads can stay open longer than 21 days). */
export const THREAD_SEARCH_BACK_MS = EVENT_LOOKAHEAD_MS + 7 * 86_400_000;
/** After a provider error an article waits for the AI this long (since fetched) before it is keyed by the fallback. */
export const CLAIM_WAIT_MS = 30 * 60_000;
/** Articles keyed per threader tick. */
export const THREADER_BATCH = 20;
/** Only articles fetched this recently are threaded live (older history is Task 10's backfill). */
export const THREADER_LOOKBACK_MS = 48 * 3_600_000;
/** Prefix of a key made without the AI: never matched by key, only by title similarity. */
export const FALLBACK_KEY_PREFIX = 'FALLBACK';

const SEGMENT_MAX = 40;
const IST_OFFSET_MS = 330 * 60_000;
/** NSE session close, minutes after IST midnight. */
const SESSION_CLOSE_MIN = 15 * 60 + 30;

/** Event kinds the claim may name (market_events.kind values + budget). */
export const CLAIM_EVENT_KINDS = [
  'rbi_mpc',
  'fomc',
  'budget',
  'india_cpi',
  'us_cpi',
  'us_nfp',
  'eia_petroleum',
  'eia_natgas',
  'opec',
  'results',
  'board_meeting',
  'us_election',
] as const;
/** Settle = +2 h after these; every other kind settles at the close of the next trading day. */
const HOUR_SETTLE_KINDS = new Set(['india_cpi', 'us_cpi', 'us_nfp', 'eia_petroleum', 'eia_natgas']);
/** market_events.key of these is the company symbol: link only when the claim's SUBJECT is that symbol. */
const COMPANY_EVENT_KINDS = new Set(['results', 'board_meeting', 'split', 'bonus', 'dividend']);

const STANCE_SYNONYMS: Record<string, string> = {
  HIKE: 'HIKE',
  HIKES: 'HIKE',
  RAISE: 'HIKE',
  RAISES: 'HIKE',
  INCREASE: 'HIKE',
  TIGHTEN: 'HIKE',
  TIGHTENING: 'HIKE',
  HAWKISH: 'HIKE',
  CUT: 'CUT',
  CUTS: 'CUT',
  LOWER: 'CUT',
  REDUCE: 'CUT',
  DOVISH: 'CUT',
  HOLD: 'HOLD',
  PAUSE: 'HOLD',
  UNCHANGED: 'HOLD',
  STEADY: 'HOLD',
};

// ─── Shapes ───────────────────────────────────────────────────────────────────────────────────────────────────

/** An article as threading sees it (news_articles + its news_ai_reads row + its source type). */
export interface ThreadArticle {
  id: string;
  title: string;
  summary: string | null;
  source: string;
  publishedAt: Date;
  fetchedAt: Date;
  /** news_ai_reads.importance; null = not read yet. */
  importance: number | null;
  /** news_ai_reads.takeaway. */
  takeaway: string | null;
  /** news_sources.type of the article's source; null = not in the registry. */
  sourceType: NewsSourceType | null;
}

/** The claim of one article. key = SUBJECT|EVENT|STANCE. */
export interface ClaimKey {
  key: string;
  kind: NewsKind;
  /** The market_events kind the claim is about, or null. */
  eventKind: string | null;
}

/** A market_events row threading can link to. */
export interface LinkableEvent {
  id: string;
  kind: string;
  key: string;
  startsAt: Date;
}

// ─── Trigram similarity (pg_trgm) ─────────────────────────────────────────────────────────────────────────────

/** pg_trgm trigrams: lower-cased alphanumeric words, each padded with two spaces before and one after. */
function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!w) continue;
    const p = `  ${w} `;
    for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  }
  return out;
}

/** pg_trgm `similarity(a, b)`: shared trigrams / all distinct trigrams of both (0–1). */
export function trigramSimilarity(a: string, b: string): number {
  const A = trigrams(a);
  const B = trigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let common = 0;
  for (const t of A) if (B.has(t)) common++;
  return common / (A.size + B.size - common);
}

// ─── Claim keys ───────────────────────────────────────────────────────────────────────────────────────────────

const segment = (s: string): string =>
  s
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, SEGMENT_MAX);

/** SUBJECT|EVENT|STANCE upper-cased with safe characters; null unless exactly three non-empty segments. */
export function normalizeClaimKey(raw: string): string | null {
  const parts = String(raw ?? '').split('|');
  if (parts.length !== 3) return null;
  const segs = parts.map(segment);
  return segs.every((s) => s.length > 0) ? segs.join('|') : null;
}

export function isFallbackKey(key: string): boolean {
  return key.startsWith(`${FALLBACK_KEY_PREFIX}|`);
}

const istDate = (at: Date): string => new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10).replace(/-/g, '');

/** The EVENT segment of a linked event: kind + IST date, e.g. RBI_MPC-20261204. */
export function eventRef(e: Pick<LinkableEvent, 'kind' | 'startsAt'>): string {
  return `${segment(e.kind)}-${istDate(e.startsAt)}`;
}

function canonicalStance(stance: string): string {
  for (const tok of stance.split('-')) {
    const s = STANCE_SYNONYMS[tok];
    if (s) return s;
  }
  return stance;
}

/** Normalized key with stance synonyms folded and, when an event is linked, its EVENT segment = eventRef. */
export function canonicalClaimKey(raw: string, event: Pick<LinkableEvent, 'kind' | 'startsAt'> | null): string | null {
  const k = normalizeClaimKey(raw);
  if (!k || isFallbackKey(k)) return k;
  const [subject, ev, stance] = k.split('|');
  return [subject, event ? eventRef(event) : ev, canonicalStance(stance)].join('|');
}

const KIND_RULES: Array<[NewsKind, RegExp]> = [
  ['results', /\b(q[1-4]|quarterly|results?|earnings|net profit|revenue|ebitda|guidance)\b/i],
  ['rates', /\b(rbi|repo|mpc|monetary policy|rate (hike|cut)s?|interest rates?|fed|fomc|bond yields?|g-?sec)\b/i],
  ['inflation', /\b(inflation|cpi|wpi|prices index)\b/i],
  ['flows', /\b(fii|fpi|dii|outflows?|inflows?|foreign investors?)\b/i],
  ['commodity-supply', /\b(crude|brent|wti|opec\+?|oil (supply|output|production)|natural gas|lng|gold|silver|copper)\b/i],
  ['corporate-action', /\b(dividend|bonus|split|buyback|merger|acquisition|acquires?|stake sale|demerger|rights issue)\b/i],
  ['regulatory', /\b(sebi|circular|norms|regulator|regulation|guidelines|ban)\b/i],
  ['geopolitics', /\b(war|missile|attack|strikes?|sanctions?|ceasefire|tariffs?|border|conflict)\b/i],
  ['global-cues', /\b(wall street|nasdaq|dow|s&p|nikkei|hang seng|global markets?|asian markets?|us stocks?)\b/i],
];

/**
 * The claim when the AI cannot key the article (budget spent, AI down past CLAIM_WAIT_MS, reply rejected): a
 * per-article key that never matches another by key, and a kind guessed from the headline, so threads still form by
 * title similarity alone.
 */
export function fallbackClaim(a: Pick<ThreadArticle, 'id' | 'title'>): ClaimKey {
  const kind = KIND_RULES.find(([, re]) => re.test(a.title))?.[0] ?? 'other';
  return { key: `${FALLBACK_KEY_PREFIX}|${segment(a.id) || 'X'}|NONE`, kind, eventKind: null };
}

// ─── Eligibility, windows, events ─────────────────────────────────────────────────────────────────────────────

export function eligibleForThreading(a: Pick<ThreadArticle, 'importance' | 'sourceType'>): boolean {
  if (a.sourceType === 'regulator' || a.sourceType === 'exchange') return true;
  return a.importance !== null && a.importance >= THREAD_MIN_IMPORTANCE;
}

/** OPEN and, at `at`, before its event + settle (horizonEnd) — or, with none, within 21 days of its last story. */
export function threadOpenAt(t: Pick<NewsThreadRow, 'status' | 'horizonEnd' | 'lastSeen'>, at: Date): boolean {
  if (t.status !== 'OPEN') return false;
  if (t.horizonEnd) return at.getTime() <= t.horizonEnd.getTime();
  return at.getTime() - t.lastSeen.getTime() <= THREAD_WINDOW_MS;
}

/**
 * End of an event's settle window: CPI / NFP / EIA +2 h; everything else (MPC, FOMC, budget, results, …) the session
 * close (15:30 IST) of the next weekday after the event. Exchange holidays are not skipped here — that only makes the
 * joining window a day short around a holiday; grading uses the trading calendar (Task 6).
 */
export function settleEndOf(eventKind: string, startsAt: Date): Date {
  if (HOUR_SETTLE_KINDS.has(eventKind)) return new Date(startsAt.getTime() + 2 * 3_600_000);
  const ist = new Date(startsAt.getTime() + IST_OFFSET_MS);
  const day = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
  do day.setUTCDate(day.getUTCDate() + 1);
  while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
  return new Date(day.getTime() + SESSION_CLOSE_MIN * 60_000 - IST_OFFSET_MS);
}

/**
 * The event the claim is about: the earliest event of claim.eventKind whose settle window has not ended at `at` and
 * that starts within 90 days. Company events (results, board meetings, …) also need key = the claim's SUBJECT.
 */
export function pickEvent(c: ClaimKey, events: LinkableEvent[], at: Date): LinkableEvent | null {
  if (!c.eventKind) return null;
  const subject = c.key.split('|')[0];
  const t = at.getTime();
  const ok = events
    .filter((e) => e.kind === c.eventKind)
    .filter((e) => !COMPANY_EVENT_KINDS.has(e.kind) || segment(e.key) === subject)
    .filter((e) => settleEndOf(e.kind, e.startsAt).getTime() >= t && e.startsAt.getTime() - t <= EVENT_LOOKAHEAD_MS)
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  return ok[0] ?? null;
}

// ─── Assignment ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The thread the article joins, or null for a new thread. `claim.key` must already be canonical. Candidates out of
 * their window at the article's publish time, or not OPEN, are ignored. Same claim key → the most recently seen such
 * thread; else same kind with trigram title similarity ≥ 0.45 → the most similar (ties: most recently seen).
 */
export function assignThread(article: Pick<ThreadArticle, 'title' | 'publishedAt'>, claim: ClaimKey, candidates: NewsThreadRow[]): string | null {
  const open = candidates.filter((t) => threadOpenAt(t, article.publishedAt));
  const newest = (a: NewsThreadRow, b: NewsThreadRow) => b.lastSeen.getTime() - a.lastSeen.getTime();
  if (!isFallbackKey(claim.key)) {
    const same = open.filter((t) => t.claimKey === claim.key).sort(newest);
    if (same.length) return same[0].id;
  }
  const scored = open
    .filter((t) => t.kind === claim.kind)
    .map((t) => ({ t, s: trigramSimilarity(article.title, t.title) }))
    .filter((x) => x.s >= THREAD_TITLE_SIMILARITY)
    .sort((a, b) => b.s - a.s || newest(a.t, b.t));
  return scored[0]?.t.id ?? null;
}
