/**
 * VENUE SESSION FILTER FOR BARS (2026-11-24). Pure, no I/O, no clock. The one source of truth for "which
 * minutes of an IST day are the venue's trading session" when bars are READ from candles_1m.
 *
 * Prod 2026-11-23: candles_1m holds NSE index bars outside the session — flat copies from ~02:00, the PRE-OPEN
 * auction 09:00–09:08 (BANKNIFTY's 09:00 bar O 64635 H 64912 L 63796 C 64861: a 1,100-pt range that never traded,
 * 09:02 indicative print 65,489), flat bars 09:09–09:14 and flat post-close bars 15:30 → evening. Rolled to 15m
 * without a filter they make a junk 09:00 bucket that is the newest CLOSED bar until 09:30, plus dozens of flat
 * buckets a day that dilute EMAs / ATR.
 *
 * Windows ([fromMin, toMin), IST minutes after midnight; a bar or bucket must START inside):
 *   NSE / NFO / BSE / BFO  09:15–15:30 (purpose 'analysis': 09:15–15:15 on 2026-08-03..12-06 — NSE_AUCTION_REGIME)
 *   MCX*                 09:00–23:55 (the late close; bars after the real close are rare)
 *   anything else          null = no filter (callers keep every bar, today's behaviour)
 * An index option is NFO/BFO but its UNDERLYING line is NSE/BSE: same window either way.
 *
 * 15-minute (or any N-minute) buckets are aligned to the session OPEN (NSE 09:15, 09:30, …; MCX 09:00, 09:15, …),
 * so a bucket never mixes pre-open and session minutes. Epoch-aligned 5m/15m buckets (date_bin from 1970 or from
 * 09:15) coincide with these for both venues; a bucket whose start is NOT on the session grid is dropped.
 */

export interface SessionMinutes {
  fromMin: number;
  toMin: number;
}

const MIN = 60_000;
const DAY = 86_400_000;
const IST_MS = 330 * MIN;

export const NSE_SESSION: SessionMinutes = Object.freeze({ fromMin: 9 * 60 + 15, toMin: 15 * 60 + 30 });
/**
 * The NSE/BSE/NFO/BFO ANALYSIS window — OPT-IN, for N15 / ATR / trend math only — while the 15:15 closing auction
 * applies (see NSE_AUCTION_REGIME). The auction stops continuous trading in F&O-eligible stocks at 15:15, so index
 * and F&O-stock prints freeze 15:15–15:29 (prod 2026-11-30: NIFTY flat 25971.55 for 15 bars, then the auction close
 * 26150.55). Those bars never traded, so analysis drops them. Storage, coverage, charts and day closes keep the
 * full session (venueSession / the default purpose). One window for every NSE/BSE venue so an option and its
 * underlying share one grid.
 */
export const NSE_ANALYSIS_SESSION: SessionMinutes = Object.freeze({ fromMin: 9 * 60 + 15, toMin: 15 * 60 + 15 });
export const MCX_SESSION: SessionMinutes = Object.freeze({ fromMin: 9 * 60, toMin: 23 * 60 + 55 });

/**
 * When the NSE closing-auction cut applies, by IST trading day (an entry holds from `from` until the next one;
 * before the first entry the analysis window = the normal session, 15:30):
 *   2026-08-03  CAS 15:15–15:35 for F&O stocks (continuous trading stops 15:15) → analysis ends 15:15
 *   2026-12-07  CAS moves to 15:30–15:40, continuous trading to 15:30            → analysis ends 15:30
 * The 2026-12-07 entry rests on secondary sources (Kotak Neo, IndiaIPO and others) citing NSE circulars of
 * 2026-11-06; the circular text itself was not seen.
 */
export const NSE_AUCTION_REGIME: ReadonlyArray<Readonly<{ from: string; analysisToMin: number }>> = Object.freeze([
  Object.freeze({ from: '2026-08-03', analysisToMin: 15 * 60 + 15 }),
  Object.freeze({ from: '2026-12-07', analysisToMin: 15 * 60 + 30 }),
]);

/** 'session' (default) = the full venue session; 'analysis' = N15 / ATR / trend bars (dated auction cut, NSE family). */
export type SessionPurpose = 'session' | 'analysis';

/** The venue's full session minutes (IST); null for a venue with no known session (keep every bar). */
export function venueSession(exchange: string | null | undefined): SessionMinutes | null {
  const ex = String(exchange ?? '').trim().toUpperCase();
  if (ex === 'NSE' || ex === 'NFO' || ex === 'BSE' || ex === 'BFO') return NSE_SESSION;
  if (ex.startsWith('MCX')) return MCX_SESSION;
  return null;
}

/** IST minute of the day of an epoch-ms timestamp. */
export const istMinuteOf = (ts: number): number => Math.floor((((ts + IST_MS) % DAY) + DAY) % DAY / MIN);
/** IST day number (days since 1970-01-01 IST). */
export const istDayOf = (ts: number): number => Math.floor((ts + IST_MS) / DAY);
/** IST calendar date YYYY-MM-DD of an epoch-ms timestamp. */
const istYmdOf = (ts: number): string => new Date(ts + IST_MS).toISOString().slice(0, 10);

/** The NSE-family analysis close (IST minutes) on the IST day of `ts`, by NSE_AUCTION_REGIME. */
export function nseAnalysisToMin(ts: number): number {
  const ymd = istYmdOf(ts);
  let to = NSE_SESSION.toMin;
  for (const r of NSE_AUCTION_REGIME) if (ymd >= r.from) to = r.analysisToMin;
  return to;
}

/**
 * The venue's session minutes on the IST day of `ts` for `purpose`. 'session' = venueSession. 'analysis' = the same,
 * except NSE/BSE/NFO/BFO end at the dated auction cut (NSE_ANALYSIS_SESSION while it applies). null = unknown venue.
 */
export function venueSessionAt(exchange: string | null | undefined, ts: number, purpose: SessionPurpose = 'session'): SessionMinutes | null {
  const s = venueSession(exchange);
  if (!s || purpose === 'session' || s !== NSE_SESSION) return s;
  const to = nseAnalysisToMin(ts);
  if (to === NSE_SESSION.toMin) return NSE_SESSION;
  if (to === NSE_ANALYSIS_SESSION.toMin) return NSE_ANALYSIS_SESSION;
  return { fromMin: NSE_SESSION.fromMin, toMin: to };
}

/** The ANALYSIS window (N15 / ATR / trend) on the IST day of `ts`: NSE family dated, MCX unchanged, unknown null. */
export const analysisSession = (exchange: string | null | undefined, ts: number): SessionMinutes | null => venueSessionAt(exchange, ts, 'analysis');

/** The bar (or bucket) STARTING at `ts` is inside the venue's session; true for an unknown venue. */
export function inVenueSession(ts: number, exchange: string | null | undefined, purpose: SessionPurpose = 'session'): boolean {
  const s = venueSessionAt(exchange, ts, purpose);
  if (!s) return true;
  const m = istMinuteOf(ts);
  return m >= s.fromMin && m < s.toMin;
}

/**
 * Only the bars that START inside the venue's session. With `stepMin` > 1 (already-bucketed bars) a bucket must
 * also start on the session grid (open + k × step), else it mixes off-session minutes and is dropped. Order kept.
 */
export function sessionOnlyBars<B extends { ts: number }>(bars: readonly B[], exchange: string | null | undefined, stepMin = 1, purpose: SessionPurpose = 'session'): B[] {
  if (!venueSession(exchange)) return [...bars];
  const step = Math.max(1, Math.floor(stepMin));
  return bars.filter((b) => {
    if (!Number.isFinite(b.ts)) return false;
    const s = venueSessionAt(exchange, b.ts, purpose) as SessionMinutes; // known venue ⇒ never null
    const m = istMinuteOf(b.ts);
    return m >= s.fromMin && m < s.toMin && (m - s.fromMin) % step === 0;
  });
}

/** {@link sessionOnlyBars} on the ANALYSIS window (closing-auction bars 15:15–15:29 dropped on NSE/BSE/NFO/BFO). */
export const analysisSessionOnlyBars = <B extends { ts: number }>(bars: readonly B[], exchange: string | null | undefined, stepMin = 1): B[] =>
  sessionOnlyBars(bars, exchange, stepMin, 'analysis');

/** The start (epoch ms) of the session-aligned `stepMin` bucket holding the minute `ts`; null when off-session. */
export function sessionBucketStart(ts: number, exchange: string | null | undefined, stepMin: number, purpose: SessionPurpose = 'session'): number | null {
  const s = venueSessionAt(exchange, ts, purpose);
  const w = stepMin * MIN;
  if (!s) return Math.floor(ts / w) * w;
  const m = istMinuteOf(ts);
  if (m < s.fromMin || m >= s.toMin) return null;
  const dayStart = istDayOf(ts) * DAY - IST_MS; // IST midnight, epoch ms
  return dayStart + (s.fromMin + Math.floor((m - s.fromMin) / stepMin) * stepMin) * MIN;
}

export interface OhlcBar {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number | null;
}

/**
 * 1-minute bars rolled into session-aligned `stepMin` buckets (bucket start ts, ascending), off-session minutes
 * dropped BEFORE bucketing. Bars with a non-positive low or high < low are skipped. The forming bucket is kept;
 * callers filter "closed" (ts + step <= now) themselves.
 */
export function rollToSessionBuckets(bars: readonly OhlcBar[], exchange: string | null | undefined, stepMin: number, purpose: SessionPurpose = 'session'): OhlcBar[] {
  const by = new Map<number, OhlcBar>();
  for (const b of [...bars].sort((x, y) => x.ts - y.ts)) {
    if (![b.ts, b.open, b.high, b.low, b.close].every(Number.isFinite) || !(b.low > 0) || b.high < b.low) continue;
    const k = sessionBucketStart(b.ts, exchange, stepMin, purpose);
    if (k === null) continue;
    const p = by.get(k);
    const vol = b.volume == null ? null : Number(b.volume);
    if (!p) by.set(k, { ts: k, open: b.open, high: b.high, low: b.low, close: b.close, volume: vol });
    else by.set(k, { ...p, high: Math.max(p.high, b.high), low: Math.min(p.low, b.low), close: b.close, volume: p.volume == null && vol == null ? null : (p.volume ?? 0) + (vol ?? 0) });
  }
  return [...by.values()].sort((a, b) => a.ts - b.ts);
}

/** {@link rollToSessionBuckets} on the ANALYSIS window (closing-auction minutes 15:15–15:29 dropped on NSE family). */
export const rollToAnalysisBuckets = (bars: readonly OhlcBar[], exchange: string | null | undefined, stepMin: number): OhlcBar[] =>
  rollToSessionBuckets(bars, exchange, stepMin, 'analysis');
