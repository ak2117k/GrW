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
    const rows = LUPIN_LIKE.map((r) => [...r] as [number, number, number, number]);
    rows[8] = [1965, 1970, 1962, 1965]; // second high touch removed
    rows[9] = [1965, 1962, 1955, 1958];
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

  it('owner example: LUPIN 2140CE 2026-11-30 after 12:00 ranged ~38-44.5 => found (reconstructed bars)', () => {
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
