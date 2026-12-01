import { BAR_MS, type Bar15 } from './plan.types';
import { detectRange, n15Of, profitRisk, rangeBreak, rangeLevels, swings, trailStop } from './structure';

/** 2026-11-30 09:15 IST = 03:45Z. */
const T0 = Date.UTC(2026, 10, 30, 3, 45);
const mk = (rows: Array<[number, number, number, number]>, start = T0): Bar15[] =>
  rows.map(([open, high, low, close], i) => ({ ts: start + i * BAR_MS, open, high, low, close }));

/** LUPIN-like underlying: low 1940 touched 3x (1941, 1940, 1941), high 1985 touched 2x (1985, 1984); n15 8 => tol 2. */
const LUPIN_LIKE: Array<[number, number, number, number]> = [
  [1955, 1962, 1950, 1958],
  [1958, 1964, 1941, 1945], // low touch 1
  [1945, 1960, 1944, 1958],
  [1958, 1975, 1955, 1970],
  [1970, 1985, 1966, 1978], // high touch 1
  [1978, 1980, 1960, 1962],
  [1962, 1965, 1940, 1948], // low touch 2
  [1948, 1968, 1946, 1965],
  [1965, 1984, 1962, 1975], // high touch 2
  [1975, 1978, 1955, 1958],
  [1958, 1960, 1941, 1952], // low touch 3
  [1952, 1966, 1949, 1962],
];

describe('n15Of (reuses exit-discipline n15FromBars)', () => {
  it('is the mean true range of the last 14 bars (same IST day uses the previous close)', () => {
    const bars = mk(Array.from({ length: 16 }, () => [100, 104, 96, 100] as [number, number, number, number]));
    expect(n15Of(bars)).toBe(8);
  });
  it('fewer than 5 bars => null', () => {
    expect(n15Of(mk([[1, 2, 0.5, 1]]))).toBeNull();
  });
  it('a period other than 14 is refused loudly (no second ATR implementation)', () => {
    expect(() => n15Of(mk(LUPIN_LIKE), 20)).toThrow(RangeError);
  });
});

describe('swings', () => {
  it('marks confirmed k=2 fractal highs and lows; the last k bars cannot be swings', () => {
    const s = swings(mk(LUPIN_LIKE));
    expect(s).toEqual(
      expect.arrayContaining([
        { ts: T0 + 4 * BAR_MS, kind: 'HIGH', price: 1985 },
        { ts: T0 + 6 * BAR_MS, kind: 'LOW', price: 1940 },
        { ts: T0 + 8 * BAR_MS, kind: 'HIGH', price: 1984 },
      ]),
    );
    expect(s.every((x) => x.ts <= T0 + 9 * BAR_MS)).toBe(true);
    expect(s.map((x) => x.ts)).toEqual([...s.map((x) => x.ts)].sort((a, b) => a - b));
  });
});

describe('detectRange', () => {
  it('LUPIN-like series => low 1940, high 1985, touchesLow 3, touchesHigh 2', () => {
    expect(detectRange(mk(LUPIN_LIKE), 8)).toEqual({ low: 1940, high: 1985, touchesLow: 3, touchesHigh: 2 });
  });

  it('only one touch at the high => null', () => {
    // low 1940 touched twice, then one rally to 1985 that CLOSES up there (no inside-closing outlier) => no range
    const rows: Array<[number, number, number, number]> = [
      [1955, 1960, 1941, 1950],
      [1950, 1962, 1948, 1958],
      [1958, 1960, 1940, 1945],
      [1945, 1960, 1944, 1958],
      [1958, 1970, 1956, 1968],
      [1968, 1985, 1966, 1983],
    ];
    expect(detectRange(mk(rows), 8)).toBeNull();
  });

  it('adjacent bars resting on an edge are ONE touch (price must leave by 0.5 N15 between touches)', () => {
    const rows: Array<[number, number, number, number]> = [
      [1960, 1965, 1955, 1962],
      [1962, 1985, 1960, 1980], // high touch
      [1980, 1984, 1975, 1978], // still at the high: same touch
      [1978, 1983, 1976, 1977], // same touch
      [1977, 1979, 1940, 1945], // low touch
      [1945, 1960, 1941, 1958],
      [1958, 1962, 1940, 1950], // low touch 2 (price left by >= 4 in between)
      [1950, 1965, 1948, 1960],
    ];
    expect(detectRange(mk(rows), 8)).toBeNull(); // the high is one cluster
  });

  it('one outlier wick beyond an edge with its close back inside: the edge is the cluster, not the wick', () => {
    const rows = LUPIN_LIKE.map((r) => [...r] as [number, number, number, number]);
    rows[5] = [1978, 1999, 1960, 1962]; // wick to 1999, close 1962 inside
    expect(detectRange(mk(rows), 8)).toEqual({ low: 1940, high: 1985, touchesLow: 3, touchesHigh: 2 });
  });

  it('an outlier whose close stays beyond the edge is a break, not a range', () => {
    const rows = LUPIN_LIKE.map((r) => [...r] as [number, number, number, number]);
    rows[11] = [1952, 2005, 1949, 2000]; // last bar closes far above 1985
    expect(detectRange(mk(rows), 8)).toBeNull();
  });

  it('width below 1.5 N15 => null', () => {
    // same shape, n15 40 => needs width >= 60; the range is 45 wide
    expect(detectRange(mk(LUPIN_LIKE), 40)).toBeNull();
  });

  it('finds the range after a trend-in (earlier, higher bars do not spoil it)', () => {
    const trendIn: Array<[number, number, number, number]> = [
      [2060, 2065, 2040, 2045],
      [2045, 2050, 2020, 2025],
      [2025, 2030, 2000, 2004],
      [2004, 2008, 1975, 1980],
      [1980, 1978, 1958, 1960],
    ];
    const bars = mk([...trendIn, ...LUPIN_LIKE]);
    expect(detectRange(bars, 8)).toEqual({ low: 1940, high: 1985, touchesLow: 3, touchesHigh: 2 });
  });

  it('synthetic: premium-shaped range ~38-44.5 (shape of the owner LUPIN 2140CE note) => found', () => {
    // 12:00 IST = 06:30Z. Lows ~38 (x2), mid swings ~39.6 / 41, highs 44.25 and 44.5. n15 ~2 premium points.
    const after12 = Date.UTC(2026, 10, 30, 6, 30);
    const bars = mk(
      [
        [41.0, 41.8, 39.6, 40.1],
        [40.1, 40.5, 38.0, 38.6], // low touch
        [38.6, 41.0, 38.5, 40.8],
        [40.8, 43.0, 40.5, 42.9],
        [42.9, 44.25, 42.6, 43.5], // high touch
        [43.5, 43.8, 41.0, 41.2],
        [41.2, 41.5, 39.6, 40.0],
        [40.0, 40.2, 38.2, 38.9], // low touch
        [38.9, 42.0, 38.8, 41.8],
        [41.8, 44.5, 41.5, 43.9], // high touch
        [43.9, 44.0, 42.0, 42.4],
        [42.4, 42.8, 40.9, 41.3],
      ],
      after12,
    );
    const n15 = 2;
    expect(detectRange(bars, n15)).toEqual({ low: 38, high: 44.5, touchesLow: 2, touchesHigh: 2 });
  });

  it('REAL LUPIN-EQ (NSE) 15m 2026-11-30: range ~2092-2105 found through 13:30, broken UP at 13:45', () => {
    const ist1045 = Date.UTC(2026, 10, 30, 5, 15); // 10:45 IST
    const real = mk(
      [
        [2080.5, 2082, 2073.1, 2079.3], // 10:45 context
        [2078.9, 2084.6, 2076.9, 2084], // 11:00
        [2084, 2093.4, 2083.6, 2090.3], // 11:15
        [2090.2, 2098.2, 2089.3, 2096.8], // 11:30
        [2097.7, 2106.5, 2094.2, 2104], // 11:45
        [2104, 2112, 2094.2, 2097.3], // 12:00 (2112 = single outlier wick, close back inside)
        [2096.1, 2100.1, 2092, 2099], // 12:15
        [2099.6, 2105, 2098.2, 2103.4], // 12:30
        [2103, 2104.2, 2095.8, 2100], // 12:45
        [2100, 2103, 2099, 2101.1], // 13:00
        [2101.1, 2103.1, 2100.3, 2100.8], // 13:15
        [2101.7, 2106.7, 2100, 2104], // 13:30
        [2104, 2113.8, 2103, 2111.9], // 13:45 breakout
      ],
      ist1045,
    );
    const through1330 = real.slice(0, 12);
    const n15 = n15Of(through1330) as number;
    expect(n15).toBeCloseTo(8.52, 2);
    const range = detectRange(through1330, n15);
    expect(range).toEqual({ low: 2092, high: 2106.7, touchesLow: 2, touchesHigh: 2 });
    expect(Math.abs(range!.high - 2105)).toBeLessThanOrEqual(2);
    expect(rangeBreak(range!, real[12], n15)).toBe('UP');
    for (const b of through1330.slice(5)) expect(rangeBreak(range!, b, n15)).toBeNull(); // nothing broke it before
  });

  it('bad n15 => null', () => {
    expect(detectRange(mk(LUPIN_LIKE), 0)).toBeNull();
    expect(detectRange(mk(LUPIN_LIKE), Number.NaN)).toBeNull();
  });
});

describe('rangeBreak', () => {
  const range = { low: 1940, high: 1985, touchesLow: 3, touchesHigh: 2 };
  const bar = (close: number): Bar15 => ({ ts: T0, open: close, high: close + 1, low: close - 1, close });
  it('close 1988 with n15 8 => UP; close 1986 => null', () => {
    expect(rangeBreak(range, bar(1988), 8)).toBe('UP');
    expect(rangeBreak(range, bar(1986), 8)).toBeNull();
  });
  it('exactly 0.25 N15 beyond counts; DOWN mirrors', () => {
    expect(rangeBreak(range, bar(1987), 8)).toBe('UP');
    expect(rangeBreak(range, bar(1938), 8)).toBe('DOWN');
    expect(rangeBreak(range, bar(1939), 8)).toBeNull();
  });
});

describe('trailStop', () => {
  // swing low 1950 at bar 2, then a higher swing low 1960 at bar 6, then a lower swing low 1955 at bar 10.
  const rows: Array<[number, number, number, number]> = [
    [1965, 1970, 1958, 1962],
    [1962, 1964, 1954, 1956],
    [1956, 1960, 1950, 1958], // swing low 1950
    [1958, 1968, 1956, 1966],
    [1966, 1975, 1962, 1972],
    [1972, 1974, 1963, 1965],
    [1965, 1970, 1960, 1968], // swing low 1960
    [1968, 1980, 1966, 1978],
    [1978, 1985, 1974, 1982],
  ];
  const lowerAfter: Array<[number, number, number, number]> = [
    [1982, 1983, 1962, 1964],
    [1964, 1966, 1955, 1958], // swing low 1955 (lower)
    [1958, 1970, 1957, 1968],
    [1968, 1975, 1964, 1972],
  ];

  it('LONG moves to swingLow - 0.8 after a new higher swing low', () => {
    expect(trailStop('LONG', mk(rows.slice(0, 6)), 1940, 8)).toBe(1949.2);
    expect(trailStop('LONG', mk(rows), 1949.2, 8)).toBe(1959.2);
  });

  it('a lower swing low never lowers it', () => {
    expect(trailStop('LONG', mk([...rows, ...lowerAfter]), 1959.2, 8)).toBe(1959.2);
  });

  it('no confirmed swing => currentSl unchanged (null stays null)', () => {
    expect(trailStop('LONG', mk(rows.slice(0, 3)), 1940, 8)).toBe(1940);
    expect(trailStop('LONG', mk(rows.slice(0, 3)), null, 8)).toBeNull();
  });

  it('never sets a LONG stop at/above the last close (that is an exit, not a trail)', () => {
    const fell = mk([...rows, [1982, 1983, 1958, 1959]]);
    expect(trailStop('LONG', fell, 1949.2, 8)).toBe(1949.2);
  });

  it('SHORT mirrors: swingHigh + 0.1 N15, never raised', () => {
    const mirror = (r: Array<[number, number, number, number]>) =>
      r.map(([o, h, l, c]) => [4000 - o, 4000 - l, 4000 - h, 4000 - c] as [number, number, number, number]);
    // mirrored swing highs: 2050 then 2040 (lower = in a SHORT's favour) then 2045 (higher)
    expect(trailStop('SHORT', mk(mirror(rows)), 2060, 8)).toBe(2040.8);
    expect(trailStop('SHORT', mk(mirror([...rows, ...lowerAfter])), 2040.8, 8)).toBe(2040.8);
  });
});

describe('rangeLevels', () => {
  const range = { low: 1940, high: 1985, touchesLow: 3, touchesHigh: 2 };
  it('LONG => entry [1940, 1942], sl 1936, target 1984.2', () => {
    expect(rangeLevels(range, 'LONG', 8)).toEqual({ entryLow: 1940, entryHigh: 1942, sl: 1936, target: 1984.2 });
  });
  it('SHORT mirrors => entry [1983, 1985], sl 1989, target 1940.8', () => {
    expect(rangeLevels(range, 'SHORT', 8)).toEqual({ entryLow: 1983, entryHigh: 1985, sl: 1989, target: 1940.8 });
  });
  it('non-finite or <= 0 n15 => null', () => {
    expect(rangeLevels(range, 'LONG', 0)).toBeNull();
    expect(rangeLevels(range, 'SHORT', -1)).toBeNull();
    expect(rangeLevels(range, 'LONG', Number.NaN)).toBeNull();
    expect(rangeLevels(range, 'LONG', Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('profitRisk', () => {
  it("profitRisk('LONG', 100, 95, 110) === 2", () => {
    expect(profitRisk('LONG', 100, 95, 110)).toBe(2);
  });
  it('SHORT mirrors', () => {
    expect(profitRisk('SHORT', 100, 104, 90)).toBe(2.5);
  });
  it('sl on the wrong side => null', () => {
    expect(profitRisk('LONG', 100, 101, 110)).toBeNull();
    expect(profitRisk('LONG', 100, 100, 110)).toBeNull();
    expect(profitRisk('SHORT', 100, 99, 90)).toBeNull();
  });
  it('target not beyond entry => null; non-finite => null', () => {
    expect(profitRisk('LONG', 100, 95, 100)).toBeNull();
    expect(profitRisk('LONG', 100, 95, Number.NaN)).toBeNull();
  });
});
