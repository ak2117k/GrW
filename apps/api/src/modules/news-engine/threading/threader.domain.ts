/**
 * Story threading rules (news engine Task 2; spec §1 "Story threads", plan Global Constraints). Pure functions, no I/O.
 *
 * An article joins a thread when (1) its claim key equals the thread's, else (2) its title is trigram-similar
 * (pg_trgm similarity ≥ 0.45) to the thread's title and the kinds match — in both cases only while the thread is
 * open: up to its linked event + settle window (domain/settle.ts), else 21 days after its last story. Otherwise it
 * starts a new thread.
 *
 * Claim key = SUBJECT|EVENT|STANCE (e.g. RBI|RBI_MPC-20261204|HIKE). When the claim is linked to a market_events row:
 *  - a POLICY-RATE claim (topic repo / policy rate / MPC / FOMC) has its EVENT replaced by the event (kind + IST
 *    date): SUBJECT|EVENTREF|STANCE — so "DEC-MPC" / "DECEMBER-POLICY" worded on different days land together;
 *  - any other topic keeps it: SUBJECT|EVENTREF|TOPIC|STANCE (an RBI inflation-forecast raise or a CRR step linked to
 *    the same MPC is NOT the repo-hike claim).
 * STANCE folds only when it is one synonym token or `<n>BPS-<token>` (RAISE, 50BPS-HIKE → HIKE); a compound with a
 * negation or HOLD/PAUSE (NO-HIKE, HIKE-UNLIKELY, HAWKISH-HOLD) is kept as-is. SUBJECT aliases fold (RESERVE-BANK → RBI).
 */
import type { SessionClock } from '../../market-hub/session-clock';
import type { NewsKind, NewsSourceType, NewsThreadRow } from '../domain/news-engine.types';
import { settleEndOf } from '../domain/settle';

// ─── Constants ────────────────────────────────────────────────────────────────────────────────────────────────

/** Articles enter threading only with news_ai_reads.importance ≥ this — every source type, regulators included. */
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
  EASE: 'CUT',
  EASING: 'CUT',
  HOLD: 'HOLD',
  PAUSE: 'HOLD',
  UNCHANGED: 'HOLD',
  STEADY: 'HOLD',
};

const SUBJECT_ALIASES: Record<string, string> = {
  'RESERVE-BANK': 'RBI',
  'RESERVE-BANK-OF-INDIA': 'RBI',
  'THE-RBI': 'RBI',
  'FEDERAL-RESERVE': 'FED',
  'US-FED': 'FED',
  'US-FEDERAL-RESERVE': 'FED',
};

/** A topic about the policy rate itself. */
const POLICY_TOPICS = new Set(['POLICY-RATE', 'POLICY-RATES', 'RATE', 'RATES', 'INTEREST-RATE', 'INTEREST-RATES', 'MONETARY-POLICY', 'POLICY', 'FED-FUNDS', 'FED-FUNDS-RATE']);
const POLICY_TOKENS = new Set(['REPO', 'MPC', 'FOMC']);
const EVENT_REF_RE = /^[A-Z_]+-\d{8}$/;
/** `<n>[-<n>][-]BPS-<rest>`; segment() turns '.' into '-', so 0.25 arrives as 0-25. */
const BPS_PREFIX_RE = /^\d+(?:[.-]\d+)*-?BPS-([A-Z][A-Z-]*)$/;
const NEGATION_TOKENS = new Set(['NO', 'NOT', 'UNLIKELY', 'LESS', 'RULED', 'OUT', 'PAUSE', 'HOLD', 'NEVER', 'WONT', 'DOUBT', 'DOUBTFUL', 'DELAY', 'DELAYED', 'AGAINST', 'NONE']);
const NEUTRAL_QUALIFIERS = new Set(['LIKELY', 'EXPECTED', 'RATE', 'RATES', 'SEEN', 'BETS', 'ODDS', 'FEARS', 'MORE', 'FURTHER', 'POSSIBLE', 'LIKELIHOOD', 'CALL', 'CALLS']);
/** Kinds settled on the MCX calendar. */
const MCX_EVENT_KINDS = new Set(['opec', 'eia_petroleum', 'eia_natgas']);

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

/** The claim of one article. key = SUBJECT|EVENT|STANCE (or SUBJECT|EVENTREF|TOPIC|STANCE once canonical). */
export interface ClaimKey {
  key: string;
  kind: NewsKind;
  /** The market_events kind the claim is about, or null. */
  eventKind: string | null;
  /** What about the subject (POLICY-RATE, INFLATION-FORECAST, CRR, …); absent = the EVENT label is the topic. */
  topic?: string | null;
}

/** A market_events row threading can link to. */
export interface LinkableEvent {
  id: string;
  kind: string;
  key: string;
  startsAt: Date;
  /** A row dated by day only (company results): settles at the close of the session after that day. Absent = timed. */
  allDay?: boolean;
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

export const segment = (s: string): string =>
  String(s ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, SEGMENT_MAX);

/** 3 or 4 '|'-separated segments, upper-cased with safe characters; null for any other shape or an empty segment. */
export function normalizeClaimKey(raw: string): string | null {
  const parts = String(raw ?? '').split('|');
  if (parts.length !== 3 && parts.length !== 4) return null;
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

/**
 * Folds a stance to HIKE / CUT / HOLD only when it says exactly that: one synonym token, after an optional bps
 * prefix (50BPS-, 50-BPS-, 25-50-BPS-, 0.25-BPS-), with only neutral qualifiers around it (LIKELY-HIKE,
 * HIKE-EXPECTED, RATE-HIKE). A negation or HOLD/PAUSE token in a compound (NO-HIKE, HIKE-UNLIKELY, HAWKISH-HOLD),
 * two directions, or any other word keeps the stance as-is.
 */
export function canonicalStance(stance: string): string {
  const single = STANCE_SYNONYMS[stance];
  if (single) return single;
  const bps = BPS_PREFIX_RE.exec(stance);
  const body = bps ? bps[1] : stance;
  const tokens = body.split('-').filter(Boolean);
  if (tokens.length === 1) return STANCE_SYNONYMS[tokens[0]] ?? stance;
  if (tokens.some((t) => NEGATION_TOKENS.has(t))) return stance;
  const directions = tokens.filter((t) => STANCE_SYNONYMS[t]);
  if (directions.length !== 1) return stance;
  if (!tokens.every((t) => STANCE_SYNONYMS[t] || NEUTRAL_QUALIFIERS.has(t))) return stance;
  return STANCE_SYNONYMS[directions[0]];
}

export function canonicalSubject(subject: string): string {
  return SUBJECT_ALIASES[subject] ?? subject;
}

/** A topic about the policy rate itself (repo / policy rate / MPC / FOMC). */
export function isPolicyRateTopic(topic: string): boolean {
  const t = segment(topic);
  return POLICY_TOPICS.has(t) || t.split('-').some((tok) => POLICY_TOKENS.has(tok));
}

/**
 * The canonical key. Subject aliases and stance synonyms fold. With a linked event: a policy-rate topic →
 * SUBJECT|EVENTREF|STANCE, any other topic → SUBJECT|EVENTREF|TOPIC|STANCE. The topic is `topic`, else the key's own
 * TOPIC segment, else its EVENT label; a key already carrying an EVENTREF in 3 segments is a policy-rate key.
 */
export function canonicalClaimKey(raw: string, event: Pick<LinkableEvent, 'kind' | 'startsAt'> | null, topic?: string | null): string | null {
  const k = normalizeClaimKey(raw);
  if (!k || isFallbackKey(k)) return k;
  const segs = k.split('|');
  const subject = canonicalSubject(segs[0]);
  const stance = canonicalStance(segs[segs.length - 1]);
  const ev = segs[1];
  const ownTopic = segs.length === 4 ? segs[2] : EVENT_REF_RE.test(ev) ? 'POLICY-RATE' : ev;
  const t = topic && segment(topic) ? segment(topic) : ownTopic;
  const evSeg = event ? eventRef(event) : ev;
  // Without an event the topic is kept only when one was stated (the key's own 4th part or `topic`).
  const stated = segs.length === 4 || !!(topic && segment(topic));
  if (isPolicyRateTopic(t) || (!event && !stated)) return [subject, evSeg, stance].join('|');
  return [subject, evSeg, t, stance].join('|');
}

/** The calendar a claim's event settles on: MCX for commodity events / commodity-supply news, else NSE. */
export function settleExchangeFor(eventKind: string | null, kind: NewsKind): 'NSE' | 'MCX' {
  return (eventKind && MCX_EVENT_KINDS.has(eventKind)) || kind === 'commodity-supply' ? 'MCX' : 'NSE';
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

/** importance ≥ 40 (owner ruling 2026-11-29: regulator/exchange sources need it too). */
export function eligibleForThreading(a: Pick<ThreadArticle, 'importance'>): boolean {
  return a.importance !== null && a.importance >= THREAD_MIN_IMPORTANCE;
}

/** OPEN and, at `at`, before its event + settle (horizonEnd) — or, with none, within 21 days of its last story. */
export function threadOpenAt(t: Pick<NewsThreadRow, 'status' | 'horizonEnd' | 'lastSeen'>, at: Date): boolean {
  if (t.status !== 'OPEN') return false;
  if (t.horizonEnd) return at.getTime() <= t.horizonEnd.getTime();
  return at.getTime() - t.lastSeen.getTime() <= THREAD_WINDOW_MS;
}

/**
 * The event the claim is about: the earliest event of claim.eventKind that starts AFTER the article was published and
 * within 90 days. A post-event report — published at/after an event of that kind and before its settle end — links to
 * nothing (never to the meeting it reports on, never to the next one). Company events (results, board meetings, …)
 * also need key = the claim's SUBJECT. `events` should include the recent past (a week back) for that check.
 */
export function pickEvent(c: ClaimKey, events: LinkableEvent[], at: Date, clock?: SessionClock): LinkableEvent | null {
  if (!c.eventKind) return null;
  const subject = canonicalSubject(c.key.split('|')[0]);
  const t = at.getTime();
  const mine = events.filter((e) => e.kind === c.eventKind).filter((e) => !COMPANY_EVENT_KINDS.has(e.kind) || segment(e.key) === subject);
  const ex = settleExchangeFor(c.eventKind, c.kind);
  if (mine.some((e) => e.startsAt.getTime() <= t && settleEndOf(e.kind, e.startsAt, clock, ex, e.allDay === true).getTime() >= t)) return null;
  const ok = mine.filter((e) => e.startsAt.getTime() > t && e.startsAt.getTime() - t <= EVENT_LOOKAHEAD_MS).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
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
