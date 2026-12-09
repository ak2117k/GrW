import type { MultiTimeframeView, Verdict } from '../../trade-sentinel/services/multi-timeframe';
import type { ZoneView } from '../../trade-sentinel/zones/zone-watch.service';
import { positionChart } from './position-chart';

const read = (tf: string, verdict: Verdict, atr14 = 100) => ({ available: true, tf, bars: 100, close: 0, ema20: 0, ema80: 0, atr14, trend: 'UP', macdHist: 0, histSlope: 'FLAT', macdAgrees: true, location: 'ABOVE_BOTH', testing: null, verdict });

function mtf(v: Partial<Record<'15m' | '30m' | '1h' | '1d', Verdict | null>>, dailyAtr14: number | null = 900): MultiTimeframeView {
  const tfs: any = {};
  for (const tf of ['15m', '30m', '1h', '1d'] as const) {
    const x = v[tf];
    tfs[tf] = x ? read(tf, x) : { available: false, tf, reason: 'no bars' };
  }
  return { timeframes: tfs, alignment: {} as any, levels: { prevDayHigh: null, prevDayLow: null, todayHigh: null, todayLow: null, dailyAtr14 } };
}

const zone = (o: Partial<ZoneView> = {}): ZoneView => ({
  state: 'HOLDS',
  behind: { lo: 84500, hi: 84600, score: 6, sources: ['price', 'OI'] },
  ahead: null,
  lastClose15m: 84950,
  oiChange: null,
  volumeX: null,
  oiAt: null,
  howToUse: '',
  ...o,
});

const allBull = { '15m': 'BULLISH_CONFIRMED', '30m': 'BULLISH_CONFIRMED', '1h': 'BULLISH_CONFIRMED', '1d': 'MIXED' } as const;

describe('positionChart', () => {
  it('SENSEX 8 Dec 10:21 shape: zone holds, nothing ahead, 15m/30m/1h bullish → trail, do not book', () => {
    const c = positionChart(zone(), mtf(allBull), true)!;
    expect(c.trailNotBook).toBe(true);
    expect(c.zoneBehind).toEqual({ low: 84500, high: 84600, score: 6, sources: ['price', 'OI'] });
    expect(c.trend).toEqual({ '15m': 'BULLISH_CONFIRMED', '30m': 'BULLISH_CONFIRMED', '1h': 'BULLISH_CONFIRMED', '1d': 'MIXED' });
    expect(c.note).toMatch(/do not book/);
  });

  it('a zone ahead within half a daily ATR → normal rules', () => {
    const c = positionChart(zone({ ahead: { lo: 85300, hi: 85400, score: 5, sources: ['price'] } }), mtf(allBull, 900), true)!;
    expect(c.trailNotBook).toBe(false); // room 350 ≤ 450
    expect(c.note).toMatch(/zone ahead/);
  });

  it('a far zone ahead still trails', () => {
    expect(positionChart(zone({ ahead: { lo: 85500, hi: 85600, score: 5, sources: ['price'] } }), mtf(allBull, 900), true)!.trailNotBook).toBe(true);
  });

  it('a zone ahead with no ATR known → normal rules', () => {
    expect(positionChart(zone({ ahead: { lo: 85500, hi: 85600, score: 5, sources: ['price'] } }), mtf({ ...allBull, '1d': null }, null), true)!.trailNotBook).toBe(false);
  });

  it.each(['TURNED', 'BROKEN_UNCONFIRMED'] as const)('zone behind %s → normal rules', (state) => {
    expect(positionChart(zone({ state }), mtf(allBull), true)!.trailNotBook).toBe(false);
  });

  it('one of 15m/30m/1h not confirmed in the trade direction → normal rules', () => {
    const c = positionChart(zone(), mtf({ ...allBull, '30m': 'BULLISH_WEAKENING' }), true)!;
    expect(c.trailNotBook).toBe(false);
    expect(c.note).toMatch(/30m BULLISH_WEAKENING/);
  });

  it('an unavailable timeframe → normal rules, shown as UNAVAILABLE', () => {
    const c = positionChart(zone(), mtf({ ...allBull, '1h': null }), true)!;
    expect(c.trailNotBook).toBe(false);
    expect(c.trend['1h']).toBe('UNAVAILABLE');
  });

  it('a bearish position (long PE) reads bearish, room measured below', () => {
    const bear = { '15m': 'BEARISH_CONFIRMED', '30m': 'BEARISH_CONFIRMED', '1h': 'BEARISH_CONFIRMED' } as const;
    expect(positionChart(zone({ ahead: { lo: 84400, hi: 84800, score: 5, sources: ['price'] } }), mtf(bear, 900), false)!.trailNotBook).toBe(false); // room 150
    expect(positionChart(zone({ ahead: { lo: 84000, hi: 84400, score: 5, sources: ['price'] } }), mtf(bear, 900), false)!.trailNotBook).toBe(true); // room 550
    expect(positionChart(zone(), mtf(allBull), false)!.trailNotBook).toBe(false);
  });

  it('no zone read yet → trend shown, normal rules', () => {
    const c = positionChart(null, mtf(allBull), true)!;
    expect(c.zoneState).toBe('UNKNOWN');
    expect(c.trailNotBook).toBe(false);
  });

  it('replay, SENSEX 84700CE 8 Dec 10:22 (prod packet): trail, do not book', () => {
    const z = zone({ state: 'HOLDS', behind: { lo: 84439.14, hi: 84551.74, score: 12, sources: ['price', 'OI'] }, ahead: null, lastClose15m: 84751.07 });
    // The last closed 15m bar at 10:22 was 10:00-10:15 (prod candles_1m): low 84648.03, high 84751.07.
    const c = positionChart(z, mtf({ '15m': 'BULLISH_CONFIRMED', '30m': 'BULLISH_CONFIRMED', '1h': 'BULLISH_CONFIRMED', '1d': null }, 1122.06), true, { low: 84648.03, high: 84751.07 })!;
    expect(c.trailNotBook).toBe(true);
    expect(c.trailStop).toBe(84648.03);
    expect(c.note).toMatch(/trail the stop to the last closed 15m bar's low \(84648.03\)/);
    expect(c.trend['1d']).toBe('UNAVAILABLE');
  });

  it('trailStop (owner 9 Dec): the last closed 15m low for a long, high for a bearish trade; null when not trailing or no bar', () => {
    const bear = { '15m': 'BEARISH_CONFIRMED', '30m': 'BEARISH_CONFIRMED', '1h': 'BEARISH_CONFIRMED' } as const;
    expect(positionChart(zone(), mtf(allBull), true, { low: 84900, high: 85000 })!.trailStop).toBe(84900);
    expect(positionChart(zone(), mtf(bear), false, { low: 84900, high: 85000 })!.trailStop).toBe(85000);
    expect(positionChart(zone(), mtf(allBull), true)!.trailStop).toBeNull();
    expect(positionChart(zone({ state: 'TURNED' }), mtf(allBull), true, { low: 84900, high: 85000 })!.trailStop).toBeNull();
  });

  it('nothing known → null', () => {
    expect(positionChart(null, null, true)).toBeNull();
  });
});
