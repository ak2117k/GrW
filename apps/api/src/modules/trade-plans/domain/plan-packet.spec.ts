import {
  buildPlanPacket,
  capDistanceUnderlying,
  chooseUnderlyingNow,
  legacyContinuation,
  indexReadsFuture,
  keepTimeframesAtLeast15m,
  lastExitAt,
  timeframeMinutes,
  trendLeanFrom,
} from './plan-packet';
import { BAR_MS, type Bar15, type PlanBody, type TradePlanRow } from './plan.types';
import { sessionStartOf } from '../../entry-engine/domain/engine-inputs';
import { trendReading, type Bar1m } from '../../entry-engine/domain/entry-decision';
import { decideReentry, noise15, noiseSessionOf, REENTRY_UNIVERSE, underlyingAt } from '../../reentry-watch/domain/reentry-rules';

/** IST wall time on 2026-12-01 (or another date) → Date. */
const ist = (hm: string, ymd = '2026-12-01') => new Date(`${ymd}T${hm}:00+05:30`);

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'TREND_PULLBACK',
  underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
  contract: null,
  entry: null,
  sl: { underlying: 25850, premium: null, rule: 'swing' },
  targets: { underlying: [26050], premium: [], rule: 'r' },
  trail: { rule: 'SWING_15M' },
  add: { allowed: false, minProfitRisk: 1.5, maxLots: 2 },
  book: { rule: 'b' },
  reentry: { max: 4 },
  waitFor: null,
  standAside: null,
  range: null,
  expiresAt: '2026-12-01T10:00:00.000Z',
  source: 'DEFAULT_SIGNAL',
  ...over,
});

const plan = (over: Partial<TradePlanRow> = {}, b: Partial<PlanBody> = {}): TradePlanRow => ({
  id: 'p1',
  userId: 'u1',
  underlying: 'NIFTY',
  direction: 'LONG',
  setup: 'TREND_PULLBACK',
  status: 'IN_TRADE',
  ownerAgent: 'trade-agent',
  trackerId: 't1',
  createdBy: 'code:default-signal',
  mode: 'shadow',
  body: body(b),
  currentSl: 25850,
  currentTargets: [26050],
  lotsOpen: 1,
  lotsMax: 2,
  reEntriesUsed: 0,
  version: 3,
  validUntil: new Date('2026-12-01T10:00:00Z'),
  lastLookAt: null,
  nextLookAt: null,
  createdAt: new Date('2026-12-01T04:00:00Z'),
  updatedAt: new Date('2026-12-01T04:00:00Z'),
  ...over,
});

const barsFrom = (start: Date, closes: number[]): Bar15[] =>
  closes.map((c, k) => ({ ts: start.getTime() + k * BAR_MS, open: c - 2, high: c + 10, low: c - 10, close: c }));

const read = (indicators: unknown) => ({ indicators, oiRead: null, news: null, events: null });

describe('plan packet', () => {
  it('indicators with 3m/5m/15m/1h → packet has 15m and 1h only', () => {
    const indicators = { timeframes: { '3m': { a: 1 }, '5m': { a: 2 }, '1m': { a: 0 }, '15m': { a: 3 }, '1h': { a: 4 } }, alignment: { summary: 's' } };
    const pk = buildPlanPacket({
      plan: plan(),
      events: [],
      legs: [],
      bars: barsFrom(ist('09:15'), [25900, 25910]),
      n15: 40,
      underlyingNow: 25912,
      read: read(indicators),
      legacy: null,
      ownerRestingOrder: false,
      minutesToClose: 200,
      nowIst: '2026-12-01 09:46',
    });
    const tfs = ((pk.market as Record<string, unknown>).indicators as { timeframes: Record<string, unknown> }).timeframes;
    expect(Object.keys(tfs).sort()).toEqual(['15m', '1h']);
    expect(((pk.market as Record<string, unknown>).indicators as Record<string, unknown>).alignment).toEqual({ summary: 's' });
  });

  it('keeps 1d/1w, drops unreadable keys, passes null through', () => {
    expect(keepTimeframesAtLeast15m({ timeframes: { '1d': 1, '30m': 2, weird: 3, '10m': 4 } })).toEqual({ timeframes: { '1d': 1, '30m': 2 } });
    expect(keepTimeframesAtLeast15m(null)).toBeNull();
    expect(timeframeMinutes('1mo')).toBe(43_200);
  });

  it('last 40 closed bars oldest first, barTs = the last bar, waitFor in words, last 12 events oldest first', () => {
    const closes = Array.from({ length: 50 }, (_, k) => 25800 + k);
    const bars = barsFrom(ist('09:15', '2026-11-28'), closes);
    const w = { id: 'w1', condition: { kind: 'CLOSE_ABOVE' as const, level: 25950, closes: 1 as const }, then: 'LOOK' as const, setAt: 'x', setBarTs: 1, expiresAt: 'y', reason: 'r' };
    const events = Array.from({ length: 15 }, (_, k) => ({ n: 15 - k })); // newest first
    const pk = buildPlanPacket({
      plan: plan({}, { waitFor: w }),
      events,
      legs: [],
      bars,
      n15: 40,
      underlyingNow: 1,
      read: read(null),
      legacy: { verdict: 'HOLD' },
      ownerRestingOrder: null,
      minutesToClose: null,
      nowIst: 'n',
    });
    const b = pk.bars15m as Array<{ ts: number }>;
    expect(b).toHaveLength(40);
    expect(b[0].ts).toBe(bars[10].ts);
    expect(pk.barTs).toBe(bars[49].ts);
    const bodyOut = (pk.plan as { body: { waitFor: { text: string } } }).body;
    expect(bodyOut.waitFor.text).toMatch(/closes above 25950, then LOOK/);
    // newest 12 (n = 15..4), shown oldest first
    expect((pk.events as Array<{ n: number }>).map((e) => e.n)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(pk.legacy).toEqual({ verdict: 'HOLD' });
  });
});

describe('underlying price now (closing-auction freeze, dated regime)', () => {
  it('NIFTY at 15:20 IST uses the near-future price as underlyingNow', () => {
    const now = ist('15:20');
    expect(indexReadsFuture('NIFTY', now)).toBe(true);
    expect(chooseUnderlyingNow({ underlying: 'NIFTY', now, lineLtp: 25971.55, futureLtp: 26040, lastClose: 25960 })).toEqual({ price: 26040, source: 'INDEX_FUTURE' });
    // no future price: the frozen index print is never used
    expect(chooseUnderlyingNow({ underlying: 'NIFTY', now, lineLtp: 25971.55, futureLtp: null, lastClose: 25960 })).toEqual({ price: 25960, source: 'LAST_CLOSE' });
  });

  it('before 15:15, for a stock, and from 2026-12-07 the line is used', () => {
    expect(indexReadsFuture('NIFTY', ist('15:14'))).toBe(false);
    expect(indexReadsFuture('NIFTY', ist('15:30'))).toBe(false);
    expect(indexReadsFuture('LUPIN', ist('15:20'))).toBe(false);
    expect(indexReadsFuture('NIFTY', ist('15:20', '2026-12-07'))).toBe(false);
    expect(chooseUnderlyingNow({ underlying: 'NIFTY', now: ist('14:00'), lineLtp: 25971, futureLtp: 26040, lastClose: 25960 })).toEqual({ price: 25971, source: 'LINE_LTP' });
  });
});

describe('cap distance', () => {
  it('capRupees / (qty × |delta| × vf); unknown → null', () => {
    expect(capDistanceUnderlying(2000, 75, -0.5)).toBe(53.33);
    expect(capDistanceUnderlying(2000, 75, null)).toBeNull();
    expect(capDistanceUnderlying(2000, null, 0.5)).toBeNull();
  });
});

/**
 * NSE session 1m bars (09:15–15:29 IST) on the given days up to `until`, price walking `step` a minute (continuous
 * across days), ±3 wiggle, no volume (index line → TWAP).
 */
function minuteBars(days: string[], until: Date, step: number, start = 25000): Bar1m[] {
  const out: Bar1m[] = [];
  let c = start;
  for (const d of days) {
    for (let m = 0; m < 375; m++) {
      const ts = new Date(`${d}T09:15:00+05:30`).getTime() + m * 60_000;
      if (ts >= until.getTime()) return out;
      c += step;
      out.push({ ts, open: c - step, high: Math.max(c, c - step) + 3, low: Math.min(c, c - step) - 3, close: c, volume: 0 });
    }
  }
  return out;
}

describe('legacy continuation rule (owner re-scope 2026-12-01 a; ruling 2026-12-02: the legacy reading verbatim)', () => {
  const DAYS = ['2026-11-26', '2026-11-27', '2026-12-01'];
  const now = new Date('2026-12-01T13:00:20+05:30');
  const exitAt = new Date('2026-12-01T11:00:00+05:30');
  const watching = (over: Partial<TradePlanRow> = {}) => plan({ status: 'WATCHING', lotsOpen: 0, ...over });
  const base = { optionExchange: 'NFO', exitAt, sessionOpen: true, minutesToClose: 150, reentriesPerPlan: 4, now };

  /** What ReentryWatchService.contextOf + watch feed decideReentry for the same bars (paper caps, no OI read). */
  function legacyWatch(bars: Bar1m[], original: 'BULLISH' | 'BEARISH') {
    const trend = trendReading(bars, now, sessionStartOf('NFO', now));
    return decideReentry(original, {
      at: now, exitAt, lastReentryExitAt: null, inUniverse: REENTRY_UNIVERSE.includes('NIFTY'), sessionOpen: true, minutesToClose: 150,
      ref: underlyingAt(bars, exitAt), price: trend.price, noise: noise15(bars, now, noiseSessionOf('NFO')), trend,
      oi: null, reentriesForOriginal: 0, reentriesToday: 0, openOnUnderlying: 0,
    });
  }

  it('the plan and the legacy watch give the same verdict on the same inputs (up, down, flat)', () => {
    const cases: Array<{ bars: Bar1m[]; dir: 'LONG' | 'SHORT' }> = [
      { bars: minuteBars(DAYS, now, 0.5), dir: 'LONG' },
      { bars: minuteBars(DAYS, now, -0.5, 26000), dir: 'SHORT' },
      { bars: minuteBars(DAYS, now, 0.5), dir: 'SHORT' },
      { bars: minuteBars(DAYS, now, 0), dir: 'LONG' },
    ];
    const seen = new Set<string>();
    for (const c of cases) {
      const mine = legacyContinuation({ ...base, plan: watching({ direction: c.dir }), bars1m: c.bars });
      const theirs = legacyWatch(c.bars, c.dir === 'LONG' ? 'BULLISH' : 'BEARISH');
      expect({ action: mine.verdict.action, direction: mine.verdict.direction, category: mine.verdict.category, move: mine.verdict.move }).toEqual({
        action: theirs.action, direction: theirs.direction, category: theirs.category, move: theirs.move,
      });
      seen.add(mine.verdict.category);
    }
    // the cases really cover a SAME signal and a non-signal
    expect(seen.has('signal-same')).toBe(true);
    expect([...seen].some((k) => !k.startsWith('signal'))).toBe(true);
  });

  it('LONG plan in an uptrend after the exit → SAME SIGNAL trigger; OPPOSITE is never a plan trigger', () => {
    const up = legacyContinuation({ ...base, plan: watching(), bars1m: minuteBars(DAYS, now, 0.5) });
    expect(up.verdict.action).toBe('SIGNAL');
    expect(up.verdict.direction).toBe('SAME');
    expect(up.trigger).toBe(true);
    expect(up.trend.lean).toBe('BULLISH');
    const against = legacyContinuation({ ...base, plan: watching({ direction: 'SHORT' }), bars1m: minuteBars(DAYS, now, 0.5) });
    expect(against.trigger).toBe(false);
  });

  it('no exit yet, re-entries used up, or the last 30 minutes → no trigger', () => {
    const bars = minuteBars(DAYS, now, 0.5);
    expect(legacyContinuation({ ...base, plan: watching(), bars1m: bars, exitAt: null }).verdict.category).toBe('no-exit');
    expect(legacyContinuation({ ...base, plan: watching({ reEntriesUsed: 4 }), bars1m: bars }).trigger).toBe(false);
    expect(legacyContinuation({ ...base, plan: watching(), bars1m: bars, minutesToClose: 20 }).trigger).toBe(false);
  });

  it('the ≥15m lean (grading only) and the last exit from STATUS → WATCHING events', () => {
    expect(trendLeanFrom({ timeframes: { '15m': { available: true, verdict: 'BULLISH_CONFIRMED' }, '1h': { available: true, verdict: 'MIXED' } } }).lean).toBe('BULLISH');
    expect(trendLeanFrom({ timeframes: { '15m': { available: true, verdict: 'BULLISH_CONFIRMED' }, '1h': { available: true, verdict: 'BEARISH_WEAKENING' } } }).lean).toBe('NEUTRAL');
    expect(trendLeanFrom(null).lean).toBe('NO_DATA');
    const ev = [
      { kind: 'STATUS', at: ist('10:20'), payload: { to: 'WATCHING' } },
      { kind: 'STATUS', at: ist('09:20'), payload: { to: 'IN_TRADE' } },
    ];
    expect(lastExitAt(ev)).toEqual(ist('10:20'));
    expect(lastExitAt([])).toBeNull();
  });
});
