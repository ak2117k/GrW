import { BAR_MS, type Bar15 } from '../domain/plan.types';
import { replayDay, replayDayDetailed } from './plan-replay';

/** 2026-11-30 09:15 IST = 03:45Z. */
const T0 = Date.UTC(2026, 10, 30, 3, 45);
const mk = (rows: Array<[number, number, number, number]>, start = T0): Bar15[] =>
  rows.map(([open, high, low, close], i) => ({ ts: start + i * BAR_MS, open, high, low, close }));

/** One 6-bar swing of a premium range 40-44: touches 40, rallies to 44, falls back. */
const CYCLE: Array<[number, number, number, number]> = [
  [42.0, 42.6, 40.9, 41.0],
  [41.0, 41.3, 40.0, 40.3], // low edge
  [40.3, 41.8, 40.2, 41.6],
  [41.6, 43.2, 41.5, 43.0],
  [43.0, 44.0, 42.8, 43.7], // high edge
  [43.7, 43.9, 42.2, 42.4],
];
/** A full NSE analysis session (24 bars, 09:15..15:00 IST) of a LUPIN-option-like 40-44 range. */
const LUPIN_RANGE_DAY = mk([...CYCLE, ...CYCLE, ...CYCLE, ...CYCLE]);

/** NIFTY 25,750 -> 26,150: morning range 25750-25800, break up 11:30, retest 12:30, trend to 26150. */
const NIFTY_TREND_DAY = mk([
  [25770, 25790, 25755, 25780], // 09:15
  [25780, 25800, 25770, 25790], // 09:30 high edge
  [25790, 25792, 25760, 25765], // 09:45
  [25765, 25770, 25750, 25758], // 10:00 low edge
  [25758, 25785, 25755, 25782], // 10:15
  [25782, 25799, 25775, 25795], // 10:30 high edge
  [25795, 25796, 25765, 25768], // 10:45
  [25768, 25772, 25751, 25760], // 11:00 low edge
  [25760, 25790, 25758, 25788], // 11:15
  [25788, 25830, 25785, 25825], // 11:30 break up
  [25825, 25870, 25820, 25865], // 11:45
  [25865, 25900, 25855, 25895], // 12:00
  [25895, 25898, 25840, 25845], // 12:15
  [25845, 25850, 25795, 25812], // 12:30 retest of 25800 holds
  [25812, 25880, 25810, 25875], // 12:45
  [25875, 25950, 25870, 25945], // 13:00
  [25945, 25990, 25930, 25985], // 13:15
  [25985, 26000, 25950, 25960], // 13:30
  [25960, 26040, 25955, 26035], // 13:45
  [26035, 26090, 26025, 26080], // 14:00
  [26080, 26100, 26050, 26060], // 14:15
  [26060, 26140, 26055, 26135], // 14:30
  [26135, 26155, 26120, 26150], // 14:45
  [26150, 26160, 26130, 26150], // 15:00
]);

const LUPIN_IN = { underlying: 'LUPIN', bars: LUPIN_RANGE_DAY, lotQty: 425, riskRupees: 2000, maxReentries: 4, exchange: 'NSE' };

describe('replayDay', () => {
  it('synthetic LUPIN 40-44 range day => >= 3 RANGE round trips, each SL outside the range', () => {
    const d = replayDayDetailed(LUPIN_IN);
    const range = d.trades.filter((t) => t.setup === 'RANGE');
    expect(range.length).toBeGreaterThanOrEqual(3);
    for (const t of range) {
      expect(t.rangeLow).not.toBeNull();
      expect(t.rangeHigh).not.toBeNull();
      if (t.direction === 'LONG') expect(t.sl).toBeLessThan(t.rangeLow as number);
      else expect(t.sl).toBeGreaterThan(t.rangeHigh as number);
      expect(t.exitTs).toBeGreaterThanOrEqual(t.entryTs);
    }
    // round trips alternate sides on a clean range and take the far edge
    expect(range.some((t) => t.direction === 'LONG' && t.reason === 'TARGET')).toBe(true);
    expect(range.some((t) => t.direction === 'SHORT' && t.reason === 'TARGET')).toBe(true);
    expect(d.trades.filter((t) => t.setup === 'TREND_PULLBACK')).toHaveLength(0);
  });

  it('NIFTY 25,750 -> 26,150 trend day => no RANGE trade after the break and >= 1 TREND_PULLBACK entry', () => {
    const d = replayDayDetailed({ underlying: 'NIFTY', bars: NIFTY_TREND_DAY, lotQty: 65, riskRupees: 2000, maxReentries: 4, exchange: 'NSE', delta: 0.5 });
    expect(d.breaks).toHaveLength(1);
    const brk = d.breaks[0];
    expect(brk.direction).toBe('UP');
    expect(brk.ts).toBe(NIFTY_TREND_DAY[9].ts);
    expect(d.trades.filter((t) => t.setup === 'RANGE' && t.entryTs > brk.ts)).toHaveLength(0);
    const trend = d.trades.filter((t) => t.setup === 'TREND_PULLBACK');
    expect(trend.length).toBeGreaterThanOrEqual(1);
    expect(trend[0].direction).toBe('LONG');
    expect(trend[0].entryTs).toBe(NIFTY_TREND_DAY[13].ts);
    expect(trend[0].entry).toBe(25812);
    expect(trend[0].pnlUnderlyingN15).toBeGreaterThan(0);
  });

  it('1-minute bars => throws NOT_15M', () => {
    const oneMin: Bar15[] = LUPIN_RANGE_DAY.map((b, i) => ({ ...b, ts: T0 + i * 60_000 }));
    expect(() => replayDay({ ...LUPIN_IN, bars: oneMin })).toThrow('NOT_15M');
  });

  it('re-entries stop at maxReentries', () => {
    const all = replayDay(LUPIN_IN);
    expect(all.length).toBeGreaterThan(2);
    const capped = replayDay({ ...LUPIN_IN, maxReentries: 1 });
    expect(capped).toHaveLength(2);
    expect(capped.filter((t) => t.isReentry)).toHaveLength(1);
    expect(replayDay({ ...LUPIN_IN, maxReentries: 0 })).toHaveLength(1);
  });

  it('every trade carries charges from estimateCharges and net = gross - charges', () => {
    for (const t of replayDay(LUPIN_IN)) {
      expect(t.charges).toBeGreaterThan(0);
      expect(t.netRupees).toBeCloseTo(t.pnlRupees - t.charges, 2);
    }
  });

  it('CAP_INSIDE_NOISE: a re-entry whose Rs cap is inside 1 N15 is refused when the rule applies, flagged when it does not', () => {
    // lotQty 2500 => cap distance 2000 / 2500 = 0.8 premium points, N15 ~1.5 => inside the noise.
    const off = replayDayDetailed({ ...LUPIN_IN, lotQty: 2500, applyCapNoiseRule: false });
    expect(off.trades.length).toBeGreaterThan(1);
    expect(off.trades.every((t) => t.capInsideNoise)).toBe(true);
    expect(off.trades.some((t) => t.reason === 'CAP_STOP' || t.reason === 'TARGET')).toBe(true);
    const on = replayDayDetailed({ ...LUPIN_IN, lotQty: 2500, applyCapNoiseRule: true });
    expect(on.trades).toHaveLength(1); // only the first entry (the code rule covers RE_ENTER / ADD)
    expect(on.trades[0].isReentry).toBe(false);
    expect(on.refusedCapNoise).toBeGreaterThanOrEqual(1);
  });

  it('the hard Rs cap is a stop the structure cannot widen: loss per trade never exceeds riskRupees except on a gap', () => {
    const d = replayDayDetailed({ ...LUPIN_IN, lotQty: 2500, applyCapNoiseRule: false });
    for (const t of d.trades) if (t.reason !== 'SESSION_END') expect(t.pnlRupees).toBeGreaterThanOrEqual(-2000 - 1e-6);
  });

  it('REAL LUPIN-EQ 2026-11-30 (candles_1m rolled to 15m): code reads 2069.3-2106.5 at 12:30, SHORT stopped, break UP at the 13:45 close', () => {
    const real = mk([
      [2028, 2044.4, 2022.3, 2043.2], // 09:15
      [2042.9, 2069, 2039.6, 2064.3],
      [2065, 2082.2, 2063.8, 2078.8],
      [2078.1, 2079.2, 2069.3, 2075], // 10:00
      [2074.2, 2082, 2073.8, 2081.9],
      [2081.8, 2084.9, 2078.4, 2080.5],
      [2080.5, 2082, 2073.1, 2079.3],
      [2078.9, 2084.6, 2076.9, 2084], // 11:00
      [2084, 2093.4, 2083.6, 2090.3],
      [2090.2, 2098.2, 2089.3, 2096.8],
      [2097.7, 2106.5, 2094.2, 2104],
      [2104, 2112, 2094.2, 2097.3], // 12:00
      [2096.1, 2100.1, 2092, 2099],
      [2099.6, 2105, 2098.2, 2103.4],
      [2103, 2104.2, 2095.8, 2100],
      [2100, 2103, 2099, 2101.1], // 13:00
      [2101.1, 2103.1, 2100.3, 2100.8],
      [2101.7, 2106.7, 2100, 2104],
      [2104, 2113.8, 2103, 2111.9], // 13:45 breakout
      [2111.9, 2123.2, 2110.5, 2121.5],
      [2121.5, 2125, 2119.4, 2123.1],
      [2123.1, 2126.4, 2120, 2126],
      [2125.6, 2126.3, 2110.5, 2111.1],
      [2107.7, 2110.5, 2106.4, 2106.7], // 15:00
    ]);
    const d = replayDayDetailed({ underlying: 'LUPIN', bars: real, lotQty: 425, riskRupees: 2000, maxReentries: 4, exchange: 'NSE', delta: 0.5 });
    // Code reads the range at the 12:30 close as 2069.3-2106.5 (the 10:00 low cluster is the low edge; the owner's
    // 2092 low only becomes the edge from 13:15). A SHORT at the top fills at 12:45, so those levels stay frozen.
    expect(d.ranges[0]).toMatchObject({ ts: real[13].ts, range: { low: 2069.3, high: 2106.5 } });
    const short = d.trades[0];
    expect(short).toMatchObject({ setup: 'RANGE', direction: 'SHORT', entryTs: real[14].ts, entry: 2103.38, reason: 'SL', exitTs: real[18].ts });
    expect(short.sl).toBeGreaterThan(2106.5);
    // the 13:45 close breaks UP; range trading ends there
    expect(d.breaks).toEqual([expect.objectContaining({ ts: real[18].ts, direction: 'UP', level: 2106.5 })]);
    expect(d.trades.filter((t) => t.setup === 'RANGE' && t.entryTs > real[18].ts)).toHaveLength(0);
    // no pullback closes back above 2106.5 before the 15:00 cut-off (15:00 low 2106.4 closes 2106.7, after the cut-off)
    expect(d.trades.filter((t) => t.setup === 'TREND_PULLBACK')).toHaveLength(0);
  });

  it('no new entry in the venue last 30 min (NSE: from 15:00 IST)', () => {
    for (const t of replayDay(LUPIN_IN)) expect(t.entryTs).toBeLessThan(LUPIN_RANGE_DAY[23].ts);
  });
});
