import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';
import type { StoredMarketEvent } from '../../news-events/types';
import type { NewsThreadRow } from '../domain/news-engine.types';

/**
 * Event link of a news thread (news engine Task 5, spec §3): the `market_events` row a thread is about, and the
 * horizon it holds until — event + settle window — instead of expiring in hours. Pure; the thread agent loads the
 * events and stores `eventId` / `horizonEnd` on the thread.
 *
 * Settle windows (plan Global Constraints, verbatim): rbi_mpc / fomc / budget +1 trading day; cpi / nfp / eia +2 h;
 * results +1 trading day. "+1 trading day" = the same IST clock time on the next NSE trading day (weekends and NSE
 * holidays skipped); an all-day row (company results dated by day) settles at 15:30 IST on the next trading day, so
 * the session that reacts is inside the window. Kinds with no window here (opec, us_election, board_meeting, expiry)
 * are not linked.
 */

export type SettleWindow = { tradingDays: number } | { hours: number };

export const SETTLE_WINDOWS: Readonly<Record<string, SettleWindow>> = Object.freeze({
  rbi_mpc: { tradingDays: 1 },
  fomc: { tradingDays: 1 },
  budget: { tradingDays: 1 },
  us_cpi: { hours: 2 },
  india_cpi: { hours: 2 },
  us_nfp: { hours: 2 },
  eia_petroleum: { hours: 2 },
  eia_natgas: { hours: 2 },
  results: { tradingDays: 1 },
});

/** An unlinked thread's window: first seen + 21 days. */
export const THREAD_WINDOW_DAYS = 21;
/** How far ahead of now an event may be to be linked (MPC / FOMC are ~6–8 weeks apart). */
export const LINK_LOOKAHEAD_DAYS = 70;

const IST_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const CLOSE_MIN = 15 * 60 + 30;

const istYmd = (t: number): string => new Date(t + IST_MS).toISOString().slice(0, 10);

/** True when `ymd` (IST date) is an NSE trading day: not Sat/Sun, not an NSE holiday (MARKET_HOLIDAYS). */
export function isTradingDayIst(ymd: string): boolean {
  const dow = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const year = Number(ymd.slice(0, 4));
  return !(MARKET_HOLIDAYS[year] ?? []).some((h) => h.date === ymd && h.exchanges.includes('NSE'));
}

/** The same IST clock time as `at`, `n` NSE trading days later (a weekend/holiday event counts from its next day). */
export function addTradingDays(at: Date, n: number): Date {
  let t = at.getTime();
  let left = n;
  while (left > 0) {
    t += DAY_MS;
    if (isTradingDayIst(istYmd(t))) left--;
  }
  return new Date(t);
}

/** Event + its settle window, or null when the kind has no window (not linkable). */
export function settleEndOf(event: Pick<StoredMarketEvent, 'kind' | 'startsAt' | 'allDay'>): Date | null {
  const w = SETTLE_WINDOWS[event.kind];
  if (!w) return null;
  if ('hours' in w) return new Date(event.startsAt.getTime() + w.hours * HOUR_MS);
  if (event.allDay) {
    const ymd = istYmd(event.startsAt.getTime());
    const close = new Date(Date.parse(`${ymd}T00:00:00Z`) - IST_MS + CLOSE_MIN * 60_000);
    return addTradingDays(close, w.tradingDays);
  }
  return addTradingDays(event.startsAt, w.tradingDays);
}

const MONTHS: readonly RegExp[] = [
  /\bJAN(UARY)?\b/, /\bFEB(RUARY)?\b/, /\bMAR(CH)?\b/, /\bAPR(IL)?\b/, /\bMAY\b/, /\bJUNE?\b/,
  /\bJULY?\b/, /\bAUG(UST)?\b/, /\bSEPT?(EMBER)?\b/, /\bOCT(OBER)?\b/, /\bNOV(EMBER)?\b/, /\bDEC(EMBER)?\b/,
];

/** Claim-key segments SUBJECT|EVENT|STANCE (missing ones are ''). */
function segments(claimKey: string): { subject: string; event: string; stance: string } {
  const [subject = '', event = '', stance = ''] = String(claimKey ?? '').toUpperCase().split('|');
  return { subject: subject.trim(), event: event.trim(), stance: stance.trim() };
}

const isUs = (s: string): boolean => /\b(US|USA|UNITED STATES|AMERICA|FED)\b/.test(s);
const isNatgas = (s: string): boolean => /NAT(URAL)?[- ]?GAS/.test(s);

/** Strong event tokens → market_events kind. `ctx` = subject text deciding US vs India / petroleum vs natgas. */
function kindFromTokens(text: string, ctx: string): string | null {
  if (/\bMPC\b|MONETARY[- ]POLICY|RBI[- ]POLICY|\bREPO\b/.test(text)) return 'rbi_mpc';
  if (/\bFOMC\b|\bFED\b/.test(text)) return 'fomc';
  if (/\bBUDGET\b/.test(text)) return 'budget';
  if (/\bNFP\b|PAYROLL/.test(text)) return 'us_nfp';
  if (/\bCPI\b/.test(text)) return isUs(ctx) ? 'us_cpi' : 'india_cpi';
  if (/\bEIA\b|INVENTOR(Y|IES)/.test(text)) return isNatgas(ctx) ? 'eia_natgas' : 'eia_petroleum';
  if (/RESULT|EARNING|\bQ[1-4]\b/.test(text)) return 'results';
  return null;
}

/**
 * The `market_events` kind a thread is about, from its claim key EVENT segment, then the title; a rates thread about
 * an RBI / Fed rate move maps to its policy meeting. null = not about a scheduled event.
 */
export function eventKindOf(thread: Pick<NewsThreadRow, 'claimKey' | 'kind' | 'title'>): string | null {
  const { subject, event, stance } = segments(thread.claimKey);
  const title = String(thread.title ?? '').toUpperCase();
  const ctx = `${subject} ${title}`;
  const fromKey = kindFromTokens(event, ctx);
  if (fromKey) return fromKey;
  const fromTitle = kindFromTokens(title, ctx);
  if (fromTitle) return fromTitle;
  if (thread.kind === 'rates' && /\b(HIKE|CUT|REPO|RATE|RATES|POLICY|PAUSE|HOLD)\b/.test(`${event} ${stance} ${title}`)) {
    if (/\bRBI\b/.test(ctx)) return 'rbi_mpc';
    if (/\bFED\b|FEDERAL RESERVE|\bFOMC\b/.test(ctx)) return 'fomc';
  }
  return null;
}

/** A month named in the EVENT segment ("DEC-MPC" → 11), else null. */
function monthHint(claimKey: string): number | null {
  const { event } = segments(claimKey);
  const text = event.replace(/[-_]/g, ' ');
  const i = MONTHS.findIndex((m) => m.test(text));
  return i >= 0 ? i : null;
}

const alnum = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9&]/g, '');

export interface EventLink {
  eventId: string;
  /** Event + settle window: the view holds until here and is never graded before it. */
  horizonEnd: Date;
  eventKind: string;
  startsAt: Date;
  title: string;
}

export interface LinkOptions {
  /** The claim extractor's eventKind (wins over inference). */
  eventKind?: string | null;
  /** Reference time (default: the thread's last_seen). Events already past their settle end are skipped. */
  now?: Date;
}

/**
 * The scheduled event the thread is about: the earliest `market_events` row of the thread's event kind whose settle
 * end is still ahead of `now`, starting within {@link LINK_LOOKAHEAD_DAYS}, in the claim key's month when it names
 * one ("DEC-MPC"), and for results the subject company's row. null when the thread is about no scheduled event or
 * none matches.
 */
export function linkEvent(thread: Pick<NewsThreadRow, 'claimKey' | 'kind' | 'title' | 'lastSeen'>, events: readonly StoredMarketEvent[], opts: LinkOptions = {}): EventLink | null {
  const kind = (opts.eventKind && opts.eventKind.trim()) || eventKindOf(thread);
  if (!kind || !SETTLE_WINDOWS[kind]) return null;
  const ref = (opts.now ?? thread.lastSeen).getTime();
  const month = monthHint(thread.claimKey);
  const subject = alnum(segments(thread.claimKey).subject);
  const candidates = events
    .filter((e) => e.kind === kind)
    .filter((e) => e.startsAt.getTime() <= ref + LINK_LOOKAHEAD_DAYS * DAY_MS)
    .filter((e) => month === null || new Date(e.startsAt.getTime() + IST_MS).getUTCMonth() === month)
    .filter((e) => kind !== 'results' || (subject !== '' && alnum(e.key) === subject))
    .map((e) => ({ e, end: settleEndOf(e) }))
    .filter((x): x is { e: StoredMarketEvent; end: Date } => x.end !== null && x.end.getTime() > ref)
    .sort((a, b) => a.e.startsAt.getTime() - b.e.startsAt.getTime());
  const best = candidates[0];
  return best ? { eventId: best.e.id, horizonEnd: best.end, eventKind: kind, startsAt: best.e.startsAt, title: best.e.title } : null;
}

/** The thread's window: linked event + settle, else first seen + 21 days. A view's horizonEnd never goes past it. */
export function threadWindowEnd(thread: Pick<NewsThreadRow, 'firstSeen'>, link: Pick<EventLink, 'horizonEnd'> | null): Date {
  return link ? link.horizonEnd : new Date(thread.firstSeen.getTime() + THREAD_WINDOW_DAYS * DAY_MS);
}
