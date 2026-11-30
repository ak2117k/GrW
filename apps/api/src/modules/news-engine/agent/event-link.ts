import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';
import type { StoredMarketEvent } from '../../news-events/types';
import type { NewsKind, NewsThreadRow } from '../domain/news-engine.types';
import { settleEndOf as sharedSettleEnd } from '../domain/settle';
import { settleExchangeFor } from '../threading/threader.domain';

/**
 * Event link of a news thread (news engine Task 5, spec §3): the `market_events` row a thread is about, and the
 * horizon it holds until — event + settle window — instead of expiring in hours. Pure; the thread agent loads the
 * events and stores `eventId` / `horizonEnd` on the thread.
 *
 * Settle windows come from the ONE shared rule (domain/settle.ts, used by threading, this agent and grading):
 * cpi / nfp / eia +2 h unless that lands outside an open session (→ next session close); everything else the close
 * of the next trading session after the event. Same calendar and allDay rule as the threader (final fix M1): MCX for
 * commodity events or a commodity-supply thread, else NSE (settleExchangeFor); an all-day row (results, stamped IST
 * midnight) settles at the close of the session after its day.
 *
 * The link is STICKY: once a thread has an eventId (the threader links it from the claim's eventKind, or this agent
 * did) it is kept; after its settle end the thread's window is over — it is never re-linked to the next meeting.
 */

/** Event kinds a thread may be linked to (plan Global Constraints settle-window kinds). */
export const LINKABLE_EVENT_KINDS: ReadonlySet<string> = new Set([
  'rbi_mpc',
  'fomc',
  'budget',
  'us_cpi',
  'india_cpi',
  'us_nfp',
  'eia_petroleum',
  'eia_natgas',
  'results',
]);

/** An unlinked thread's window: 21 days after its last story (same rule as the threader's closeStale). */
export const THREAD_WINDOW_DAYS = 21;
/** How far ahead of now an event may be to be linked (same as the threader's EVENT_LOOKAHEAD_MS). */
export const LINK_LOOKAHEAD_DAYS = 90;

const IST_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;

const istYmd = (t: number): string => new Date(t + IST_MS).toISOString().slice(0, 10);

/** True when `ymd` (IST date) is an NSE trading day: not Sat/Sun, not an NSE holiday (MARKET_HOLIDAYS). */
export function isTradingDayIst(ymd: string): boolean {
  const dow = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const year = Number(ymd.slice(0, 4));
  return !(MARKET_HOLIDAYS[year] ?? []).some((h) => h.date === ymd && h.exchanges.includes('NSE'));
}

/**
 * Event + its settle window (shared rule), or null when the kind is not linkable. `threadKind` picks the calendar as
 * the threader does (settleExchangeFor: MCX for commodity events / commodity-supply threads, else NSE); the row's
 * `allDay` is honoured.
 */
export function settleEndOf(event: Pick<StoredMarketEvent, 'kind' | 'startsAt'> & Partial<Pick<StoredMarketEvent, 'allDay'>>, threadKind: NewsKind | null = null): Date | null {
  if (!LINKABLE_EVENT_KINDS.has(event.kind)) return null;
  return sharedSettleEnd(event.kind, event.startsAt, undefined, settleExchangeFor(event.kind, threadKind ?? 'other'), event.allDay === true);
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

/** The threader's canonical EVENT segment `<KIND>-<YYYY-MM-DD>` (eventRef), e.g. RBI_MPC-2026-12-04. */
function canonicalEvent(claimKey: string): { kind: string; ymd: string } | null {
  const m = /^([A-Z_]+)-(\d{4}-\d{2}-\d{2})$/.exec(segments(claimKey).event);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  return LINKABLE_EVENT_KINDS.has(kind) ? { kind, ymd: m[2] } : null;
}

const isUs = (s: string): boolean => /\b(US|USA|UNITED STATES|AMERICA|FED)\b/.test(s);
const isNatgas = (s: string): boolean => /NAT(URAL)?[- ]?GAS/.test(s);

/** Strong event tokens → market_events kind. `ctx` = subject text deciding US vs India / petroleum vs natgas. */
function kindFromTokens(text: string, ctx: string): string | null {
  if (/\bMPC\b|MONETARY[- ]POLICY|RBI[- ]POLICY/.test(text)) return 'rbi_mpc';
  if (/\bFOMC\b|\bFED\b/.test(text)) return 'fomc';
  if (/\bBUDGET\b/.test(text)) return 'budget';
  if (/\bNFP\b|PAYROLL/.test(text)) return 'us_nfp';
  if (/\bCPI\b/.test(text)) return isUs(ctx) ? 'us_cpi' : 'india_cpi';
  if (/\bEIA\b|INVENTOR(Y|IES)/.test(text)) return isNatgas(ctx) ? 'eia_natgas' : 'eia_petroleum';
  if (/RESULT|EARNING|\bQ[1-4]\b/.test(text)) return 'results';
  return null;
}

/**
 * The `market_events` kind a thread is about: the threader's canonical EVENT segment, else strong tokens in the
 * EVENT segment, then the title; a `rates` thread about an RBI / Fed rate decision (hike / cut / rate / policy —
 * "repo" alone is not enough) maps to its policy meeting. null = not about a scheduled event.
 */
export function eventKindOf(thread: Pick<NewsThreadRow, 'claimKey' | 'kind' | 'title'>): string | null {
  const canon = canonicalEvent(thread.claimKey);
  if (canon) return canon.kind;
  const { subject, event, stance } = segments(thread.claimKey);
  const title = String(thread.title ?? '').toUpperCase();
  const ctx = `${subject} ${title}`;
  const fromKey = kindFromTokens(event, ctx);
  if (fromKey) return fromKey;
  const fromTitle = kindFromTokens(title, ctx);
  if (fromTitle) return fromTitle;
  if (thread.kind === 'rates' && /\b(HIKE|HIKES|CUT|CUTS|RATE|RATES|POLICY|PAUSE)\b/.test(`${event} ${stance} ${title}`)) {
    if (/\bRBI\b/.test(ctx)) return 'rbi_mpc';
    if (/\bFED\b|FEDERAL RESERVE|\bFOMC\b/.test(ctx)) return 'fomc';
  }
  return null;
}

/** A month named in the EVENT segment ("DEC-MPC" → 11), else null. */
function monthHint(claimKey: string): number | null {
  const text = segments(claimKey).event.replace(/[-_]/g, ' ');
  const i = MONTHS.findIndex((m) => m.test(text));
  return i >= 0 ? i : null;
}

const alnum = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9&]/g, '');

export interface EventLink {
  eventId: string;
  /** Event + settle window: the view holds until here and is never graded before it. */
  horizonEnd: Date;
  eventKind: string;
  /** null only for a sticky link whose event row is no longer in the loaded range. */
  startsAt: Date | null;
  title: string;
}

export interface LinkOptions {
  /** The claim extractor's eventKind (wins over inference). */
  eventKind?: string | null;
  /** Reference time (default: the thread's last_seen). Events already past their settle end are skipped. */
  now?: Date;
}

type LinkThread = Pick<NewsThreadRow, 'claimKey' | 'kind' | 'title' | 'lastSeen'> & Partial<Pick<NewsThreadRow, 'eventId' | 'horizonEnd'>>;

/**
 * The thread's event link.
 *  - Sticky: a thread with an eventId keeps it (horizonEnd = the stored one, else the event's settle end), even
 *    after it settles — the window is then over, never re-linked.
 *  - Otherwise the earliest linkable event of the thread's event kind (the claim's eventKind when given) whose settle
 *    end is ahead of `now`, starting within {@link LINK_LOOKAHEAD_DAYS}; on the canonical key's date, or in the month
 *    the key names ("DEC-MPC"); results only for the subject company.
 */
export function linkEvent(thread: LinkThread, events: readonly StoredMarketEvent[], opts: LinkOptions = {}): EventLink | null {
  if (thread.eventId) {
    const e = events.find((x) => x.id === thread.eventId) ?? null;
    const horizonEnd = thread.horizonEnd ?? (e ? settleEndOf(e, thread.kind) ?? sharedSettleEnd(e.kind, e.startsAt, undefined, settleExchangeFor(e.kind, thread.kind), e.allDay === true) : null);
    if (horizonEnd) return { eventId: thread.eventId, horizonEnd, eventKind: e?.kind ?? 'linked', startsAt: e?.startsAt ?? null, title: e?.title ?? 'linked event' };
  }
  const canon = canonicalEvent(thread.claimKey);
  const kind = (opts.eventKind && opts.eventKind.trim().toLowerCase()) || eventKindOf(thread);
  if (!kind || !LINKABLE_EVENT_KINDS.has(kind)) return null;
  const ref = (opts.now ?? thread.lastSeen).getTime();
  const month = monthHint(thread.claimKey);
  const subject = alnum(segments(thread.claimKey).subject);
  const candidates = events
    .filter((e) => e.kind === kind)
    .filter((e) => e.startsAt.getTime() <= ref + LINK_LOOKAHEAD_DAYS * DAY_MS)
    .filter((e) => !(canon && canon.kind === kind) || istYmd(e.startsAt.getTime()) === canon.ymd)
    .filter((e) => month === null || new Date(e.startsAt.getTime() + IST_MS).getUTCMonth() === month)
    .filter((e) => kind !== 'results' || (subject !== '' && alnum(e.key) === subject))
    .map((e) => ({ e, end: settleEndOf(e, thread.kind) }))
    .filter((x): x is { e: StoredMarketEvent; end: Date } => x.end !== null && x.end.getTime() > ref)
    .sort((a, b) => a.e.startsAt.getTime() - b.e.startsAt.getTime());
  const best = candidates[0];
  return best ? { eventId: best.e.id, horizonEnd: best.end, eventKind: kind, startsAt: best.e.startsAt, title: best.e.title } : null;
}

/**
 * The thread's window: linked event + settle (sticky), else the stored horizonEnd, else 21 days after the last story
 * — the same rule as the threader's closeStale, so both close a thread at the same moment.
 */
export function threadWindowEnd(thread: Pick<NewsThreadRow, 'lastSeen'> & Partial<Pick<NewsThreadRow, 'horizonEnd'>>, link: Pick<EventLink, 'horizonEnd'> | null): Date {
  if (link) return link.horizonEnd;
  if (thread.horizonEnd) return thread.horizonEnd;
  return new Date(thread.lastSeen.getTime() + THREAD_WINDOW_DAYS * DAY_MS);
}
