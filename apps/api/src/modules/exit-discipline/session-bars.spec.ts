import { BANKNIFTY_23NOV_1M, ist } from '../market-hub/testing/banknifty-2026-11-23-preopen';
import { n15FromBars } from './cut-loss-yardstick';
import {
  analysisSession,
  analysisSessionOnlyBars,
  inVenueSession,
  istMinuteOf,
  NSE_ANALYSIS_SESSION,
  NSE_AUCTION_REGIME,
  NSE_SESSION,
  rollToAnalysisBuckets,
  rollToSessionBuckets,
  sessionBucketStart,
  sessionOnlyBars,
  venueSession,
} from './session-bars';

const hhmm = (ts: number) => { const m = istMinuteOf(ts); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };

describe('venueSession — the one source of truth', () => {
  it('NSE/NFO/BSE/BFO 09:15–15:30, MCX 09:00–23:55, unknown = null (storage / coverage / charts: unchanged)', () => {
    for (const ex of ['NSE', 'nfo', 'BSE', 'BFO']) expect(venueSession(ex)).toEqual({ fromMin: 555, toMin: 930 });
    expect(venueSession('NSE')).toBe(NSE_SESSION);
    expect(venueSession('MCX')).toEqual({ fromMin: 540, toMin: 1435 });
    expect(venueSession('CDS')).toBeNull();
    expect(venueSession(null)).toBeNull();
  });

  it("purpose 'analysis' (N15 / ATR / trend) is dated: NSE/NFO/BSE/BFO end 15:15 on 2026-08-03..12-06, else 15:30", () => {
    const d = ist('2026-12-01 10:00');
    for (const ex of ['NSE', 'nfo', 'BSE', 'BFO']) expect(analysisSession(ex, d)).toEqual({ fromMin: 555, toMin: 915 });
    expect(analysisSession('NSE', d)).toBe(NSE_ANALYSIS_SESSION);
    expect(analysisSession('NSE', ist('2026-12-07 10:00'))).toBe(NSE_SESSION);
    expect(analysisSession('NSE', ist('2026-08-01 10:00'))).toBe(NSE_SESSION);
    expect(analysisSession('NSE', ist('2026-08-03 10:00'))).toBe(NSE_ANALYSIS_SESSION);
    expect(analysisSession('MCX', d)).toEqual({ fromMin: 540, toMin: 1435 });
    expect(analysisSession('CDS', d)).toBeNull();
    expect(NSE_AUCTION_REGIME).toEqual([{ from: '2026-08-03', analysisToMin: 915 }, { from: '2026-12-07', analysisToMin: 930 }]);
  });

  it('a bar must START inside the window', () => {
    expect(inVenueSession(ist('2026-11-23 09:14'), 'NSE')).toBe(false);
    expect(inVenueSession(ist('2026-11-23 09:15'), 'NSE')).toBe(true);
    expect(inVenueSession(ist('2026-11-23 15:29'), 'NSE')).toBe(true);
    expect(inVenueSession(ist('2026-11-23 15:30'), 'NSE')).toBe(false);
    expect(inVenueSession(ist('2026-11-23 15:14'), 'NSE', 'analysis')).toBe(true);
    expect(inVenueSession(ist('2026-11-23 15:15'), 'NSE', 'analysis')).toBe(false);
    expect(inVenueSession(ist('2026-11-23 09:00'), 'MCX')).toBe(true);
    expect(inVenueSession(ist('2026-11-23 03:00'), 'CDS')).toBe(true);
  });
});

/**
 * NSE closing auction (since 2026-08-03): F&O-eligible stocks stop continuous trading at 15:15, so the NIFTY index
 * prints 15 frozen bars 15:15–15:29 (prod 2026-11-30: flat 25971.55, then the auction close 26150.55). Those bars
 * never traded and must not enter N15 / ATR / trend math.
 */
describe('closing auction 15:15–15:29 — dropped from NSE/BSE/NFO/BFO ANALYSIS bars only', () => {
  const DAY = '2026-11-30';
  const at = (min: number) => ist(`${DAY} ${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`);
  /** Deterministic moving 1m NIFTY bars 09:15–15:14 (continuous session). */
  const live = Array.from({ length: 360 }, (_, i) => {
    const mid = 25900 + 40 * Math.sin(i / 17) + 0.1 * i;
    const open = mid - 1.5 * Math.cos(i / 5);
    const close = mid + 1.5 * Math.cos(i / 5);
    return { ts: at(555 + i), open, high: Math.max(open, close) + 3, low: Math.min(open, close) - 3, close };
  });
  const lastClose = live[live.length - 1].close;
  const frozen = Array.from({ length: 15 }, (_, i) => ({ ts: at(915 + i), open: lastClose, high: lastClose, low: lastClose, close: lastClose }));
  const now = at(16 * 60);

  it('a NIFTY series with 15 flat bars 15:15–15:29 gives the same N15 as without them', () => {
    // n15FromBars reads the analysis window itself, whether fed the full-session rollup or the analysis one.
    const without = n15FromBars(rollToSessionBuckets(live, 'NSE', 15), 'NSE', now);
    expect(without).not.toBeNull();
    expect(n15FromBars(rollToSessionBuckets([...live, ...frozen], 'NSE', 15), 'NSE', now)).toEqual(without);
    expect(n15FromBars(rollToAnalysisBuckets([...live, ...frozen], 'NSE', 15), 'NSE', now)).toEqual(without);
  });

  it('the analysis rollup has no 15:15 bucket on NSE, BSE, NFO or BFO; the default rollup still does', () => {
    for (const ex of ['NSE', 'BSE', 'NFO', 'BFO']) {
      expect(rollToAnalysisBuckets([...live, ...frozen], ex, 15).map((b) => hhmm(b.ts)).pop()).toBe('15:00');
      expect(analysisSessionOnlyBars(frozen, ex)).toEqual([]);
      expect(rollToSessionBuckets([...live, ...frozen], ex, 15).map((b) => hhmm(b.ts)).pop()).toBe('15:15');
      expect(sessionOnlyBars(frozen, ex)).toHaveLength(15);
    }
    expect(sessionBucketStart(at(915), 'NSE', 15, 'analysis')).toBeNull();
    expect(sessionBucketStart(at(915), 'NSE', 15)).toBe(at(915));
  });

  it('MCX bars 15:15–15:29 are kept', () => {
    expect(analysisSessionOnlyBars(frozen, 'MCX')).toHaveLength(15);
    expect(rollToAnalysisBuckets(frozen, 'MCX', 15).map((b) => hhmm(b.ts))).toEqual(['15:15']);
    expect(inVenueSession(at(915), 'MCX', 'analysis')).toBe(true);
  });
});

/**
 * Dated regime (NSE circulars of 2026-11-06, reported by secondary sources; circular text not seen): from 2026-12-07
 * continuous trading runs to 15:30 and the auction moves to 15:30–15:40, so 15:15–15:29 are real bars again.
 */
describe('closing-auction regime is dated (NSE_AUCTION_REGIME)', () => {
  const series = (day: string) => Array.from({ length: 30 }, (_, i) => {
    const m = 15 * 60 + i; // 15:00..15:29
    return { ts: ist(`${day} ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`), open: 100, high: 101 + (i % 3), low: 99, close: 100 + (i % 2) };
  });
  const tail = (day: string) => analysisSessionOnlyBars(series(day), 'NSE').map((b) => hhmm(b.ts));

  it('a 2026-12-01 series drops 15:15–15:29', () => {
    expect(tail('2026-12-01').pop()).toBe('15:14');
    expect(rollToAnalysisBuckets(series('2026-12-01'), 'NFO', 15).map((b) => hhmm(b.ts))).toEqual(['15:00']);
  });

  it('a 2026-12-08 series keeps 15:15–15:29', () => {
    expect(tail('2026-12-08')).toHaveLength(30);
    expect(tail('2026-12-08').pop()).toBe('15:29');
    expect(rollToAnalysisBuckets(series('2026-12-08'), 'BFO', 15).map((b) => hhmm(b.ts))).toEqual(['15:00', '15:15']);
    expect(inVenueSession(ist('2026-12-08 15:20'), 'NSE', 'analysis')).toBe(true);
  });

  it('a 2026-08-01 series keeps 15:15–15:29 (before the auction)', () => {
    expect(tail('2026-08-01')).toHaveLength(30);
    expect(sessionBucketStart(ist('2026-08-01 15:20'), 'NSE', 15, 'analysis')).toBe(ist('2026-08-01 15:15'));
  });

});

describe('rollToSessionBuckets — 23-Nov BANKNIFTY pre-open', () => {
  it('drops 08:50–09:14 before bucketing; NSE 15m buckets start 09:15', () => {
    const b = rollToSessionBuckets(BANKNIFTY_23NOV_1M, 'NSE', 15);
    expect(b.map((x) => hhmm(x.ts))).toEqual(['09:15']);
    expect(b[0]).toMatchObject({ open: 65003.7, high: 65182.45, low: 63662.1, close: 63696.55 });
  });

  it('an unfiltered epoch rollup has the junk 09:00 bucket (the bug)', () => {
    const w = 15 * 60_000;
    const keys = [...new Set(BANKNIFTY_23NOV_1M.map((x) => Math.floor(x.ts / w) * w))].map(hhmm);
    expect(keys).toEqual(['08:45', '09:00', '09:15']);
  });

  it('5m buckets are session-aligned too', () => {
    expect(rollToSessionBuckets(BANKNIFTY_23NOV_1M, 'NSE', 5).map((x) => hhmm(x.ts))).toEqual(['09:15', '09:20', '09:25']);
  });

  it('MCX is unchanged: buckets from 09:00', () => {
    const mcx = [ist('2026-11-23 08:59'), ist('2026-11-23 09:00'), ist('2026-11-23 09:14'), ist('2026-11-23 09:15'), ist('2026-11-23 23:30')]
      .map((ts) => ({ ts, open: 100, high: 101, low: 99, close: 100 }));
    expect(rollToSessionBuckets(mcx, 'MCX', 15).map((x) => hhmm(x.ts))).toEqual(['09:00', '09:15', '23:30']);
    expect(sessionBucketStart(ist('2026-11-23 09:07'), 'MCX', 15)).toBe(ist('2026-11-23 09:00'));
    expect(sessionBucketStart(ist('2026-11-23 09:07'), 'NSE', 15)).toBeNull();
    expect(sessionBucketStart(ist('2026-11-23 09:29'), 'NSE', 15)).toBe(ist('2026-11-23 09:15'));
  });
});

describe('sessionOnlyBars — already-bucketed bars', () => {
  it('off-session flat bars (02:00, pre-open, post-close) are ignored; order kept', () => {
    const at = (t: string) => ({ ts: ist(`2026-11-20 ${t}`) });
    const bars = ['02:00', '08:45', '09:00', '09:15', '09:30', '15:15', '15:30', '15:45', '18:00'].map(at);
    expect(sessionOnlyBars(bars, 'NSE', 15).map((b) => hhmm(b.ts))).toEqual(['09:15', '09:30', '15:15']);
    expect(analysisSessionOnlyBars(bars, 'NSE', 15).map((b) => hhmm(b.ts))).toEqual(['09:15', '09:30']);
    expect(sessionOnlyBars(bars, 'MCX', 15).map((b) => hhmm(b.ts))).toEqual(['09:00', '09:15', '09:30', '15:15', '15:30', '15:45', '18:00']);
    expect(sessionOnlyBars(bars, 'CDS', 15)).toHaveLength(bars.length);
  });

  it('a bucket off the session grid (an epoch-aligned 1h 09:00–10:00 on NSE) is dropped', () => {
    const bars = ['09:00', '09:15', '10:15'].map((t) => ({ ts: ist(`2026-11-20 ${t}`) }));
    expect(sessionOnlyBars(bars, 'NSE', 60).map((b) => hhmm(b.ts))).toEqual(['09:15', '10:15']);
    expect(sessionOnlyBars([{ ts: ist('2026-11-20 09:20') }], 'NSE', 15)).toEqual([]);
  });
});
