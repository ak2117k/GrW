import { calibration, outcomeOf, primaryPerView, CALIBRATION_BUCKETS } from './calibration';

const g = (probability: number, directionHit: boolean | null) => ({ probability, directionHit });

describe('calibration', () => {
  it('empty → brier null, no buckets', () => {
    expect(calibration([])).toEqual({ brier: null, n: 0, buckets: [] });
  });

  it('in-band (directionHit null) counts as a miss', () => {
    expect(outcomeOf(g(0.7, null))).toBe(0);
    expect(outcomeOf(g(0.7, true))).toBe(1);
    expect(outcomeOf(g(0.7, false))).toBe(0);
  });

  it('brier = mean squared error of probability vs outcome', () => {
    const r = calibration([g(0.8, true), g(0.6, false), g(0.7, null)]);
    // (0.2² + 0.6² + 0.7²) / 3 = (0.04 + 0.36 + 0.49) / 3
    expect(r.brier).toBeCloseTo(0.89 / 3, 10);
    expect(r.n).toBe(3);
  });

  it('buckets are 10-point wide, lo inclusive, the top one includes 1.0; only non-empty ones are returned', () => {
    const r = calibration([g(0.5, true), g(0.59, false), g(0.6, true), g(0.95, true), g(1, false)]);
    expect(r.buckets.map(({ meanP: _m, ...b }) => b)).toEqual([
      { lo: 0.5, hi: 0.6, n: 2, hitRate: 0.5 },
      { lo: 0.6, hi: 0.7, n: 1, hitRate: 1 },
      { lo: 0.9, hi: 1, n: 2, hitRate: 0.5 },
    ]);
  });

  it('M4: each bucket carries the mean stated probability of its views', () => {
    const r = calibration([g(0.6, true), g(0.68, false)]);
    expect(r.buckets[0].meanP).toBeCloseTo(0.64, 10);
  });

  it('I6: one outcome per view — the primary underlying is the one with the largest |p − 0.5|', () => {
    const rows = [
      { viewId: 'v1', underlying: 'NIFTY', probability: 0.6, directionHit: false },
      { viewId: 'v1', underlying: 'BANKNIFTY', probability: 0.8, directionHit: true },
      { viewId: 'v2', underlying: 'NIFTY', probability: 0.7, directionHit: null },
    ];
    const per = primaryPerView(rows);
    expect(per.map((x) => [x.viewId, x.underlying])).toEqual([
      ['v1', 'BANKNIFTY'],
      ['v2', 'NIFTY'],
    ]);
    expect(calibration(per).n).toBe(2);
  });

  it('a probability out of [0,1] or not a number is clamped / skipped', () => {
    const r = calibration([g(1.4, true), g(Number.NaN, true), g(-0.2, false)]);
    expect(r.n).toBe(2);
    expect(r.buckets.map((b) => [b.lo, b.n])).toEqual([
      [0, 1],
      [0.9, 1],
    ]);
  });

  it('exposes ten fixed buckets', () => {
    expect(CALIBRATION_BUCKETS).toHaveLength(10);
    expect(CALIBRATION_BUCKETS[0]).toEqual({ lo: 0, hi: 0.1 });
    expect(CALIBRATION_BUCKETS[9]).toEqual({ lo: 0.9, hi: 1 });
  });
});
