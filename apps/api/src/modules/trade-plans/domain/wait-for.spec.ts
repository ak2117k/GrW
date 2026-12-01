import { BAR_MS, Bar15, WaitCondition, waitSinceTs } from './plan.types';
import { describeWait, evaluateWait, isNear, parseWaitCondition } from './wait-for';

/** Epoch ms of an IST wall-clock time. */
const ist = (ymd: string, hm: string): number => Date.parse(`${ymd}T${hm}:00+05:30`);
const D = '2026-11-30';
/** A 15m bar opening at IST hh:mm on D (non-flat by default). */
const bar = (hm: string, close: number, low = close - 10, high = close + 10, open = close - 5, ymd = D): Bar15 => ({
  ts: ist(ymd, hm),
  open,
  high,
  low,
  close,
});
const AFTER_ALL = ist(D, '23:00');
const NSE = { exchange: 'NSE', nowMs: AFTER_ALL };

describe('evaluateWait', () => {
  const retest: WaitCondition = { kind: 'RETEST_HOLD', side: 'ABOVE', level: 25909, withinBars: 4 };

  it('NIFTY 2026-11-30: close 25,930 at 12:45 then 13:00 low 25,905 close 25,925 → met at 13:00', () => {
    const bars = [bar('12:30', 25890), bar('12:45', 25930, 25900), bar('13:00', 25925, 25905)];
    const r = evaluateWait(retest, bars, ist(D, '12:30'), NSE);
    expect(r.met).toBe(true);
    expect(r.metBarTs).toBe(ist(D, '13:00'));
    expect(r.detail).toContain('25909');
  });

  it('close exactly 25909 is not above (CLOSE_ABOVE and RETEST break)', () => {
    const c: WaitCondition = { kind: 'CLOSE_ABOVE', level: 25909, closes: 1 };
    expect(evaluateWait(c, [bar('12:45', 25909)], 0, NSE).met).toBe(false);
    // a retest bar that closes exactly at the level does not hold
    const bars = [bar('12:45', 25930, 25915), bar('13:00', 25909, 25900)];
    expect(evaluateWait(retest, bars, 0, NSE).met).toBe(false);
  });

  it('CLOSE_ABOVE closes 2 with one close above then one below → not met; two in a row → met at the 2nd', () => {
    const c: WaitCondition = { kind: 'CLOSE_ABOVE', level: 25909, closes: 2 };
    expect(evaluateWait(c, [bar('12:45', 25930), bar('13:00', 25900)], 0, NSE).met).toBe(false);
    const r = evaluateWait(c, [bar('12:45', 25930), bar('13:00', 25900), bar('13:15', 25920), bar('13:30', 25940)], 0, NSE);
    expect(r).toMatchObject({ met: true, metBarTs: ist(D, '13:30') });
  });

  it('CLOSE_BELOW mirrors CLOSE_ABOVE', () => {
    const c: WaitCondition = { kind: 'CLOSE_BELOW', level: 25909, closes: 1 };
    expect(evaluateWait(c, [bar('12:45', 25909)], 0, NSE).met).toBe(false);
    expect(evaluateWait(c, [bar('12:45', 25908)], 0, NSE)).toMatchObject({ met: true, metBarTs: ist(D, '12:45') });
  });

  it('bars before sinceTs are ignored (the setter-read bar never counts again: callers pass waitSinceTs)', () => {
    const c: WaitCondition = { kind: 'CLOSE_ABOVE', level: 25909, closes: 1 };
    const bars = [bar('12:45', 25930), bar('13:00', 25900)];
    const since = waitSinceTs({ setBarTs: ist(D, '12:45') });
    expect(since).toBe(ist(D, '13:00'));
    expect(evaluateWait(c, bars, since, NSE).met).toBe(false);
    // the retest's break bar must also be at/after sinceTs
    const rb = [bar('12:45', 25930, 25915), bar('13:00', 25925, 25905)];
    expect(evaluateWait(retest, rb, ist(D, '13:00'), NSE).met).toBe(false);
  });

  it('RETEST that closes 25,890 → not met, and the next close above restarts the search', () => {
    const failed = [bar('12:45', 25930, 25915), bar('13:00', 25890, 25880)];
    expect(evaluateWait(retest, failed, 0, NSE).met).toBe(false);
    // 13:00 close ≤ level reset; 13:15 a new break; 13:30 holds → met at 13:30
    const restarted = [...failed, bar('13:15', 25920, 25895), bar('13:30', 25915, 25906)];
    expect(evaluateWait(retest, restarted, 0, NSE)).toMatchObject({ met: true, metBarTs: ist(D, '13:30') });
  });

  it('RETEST hold must come within withinBars of the break; a continuing run does not re-anchor', () => {
    const c: WaitCondition = { kind: 'RETEST_HOLD', side: 'ABOVE', level: 25909, withinBars: 2 };
    const bars = [
      bar('12:45', 25930, 25915), // break
      bar('13:00', 25940, 25925),
      bar('13:15', 25950, 25935),
      bar('13:30', 25925, 25905), // 3 bars after the break → too late
    ];
    expect(evaluateWait(c, bars, 0, NSE).met).toBe(false);
    expect(evaluateWait(c, bars.slice(0, 2).concat([bar('13:15', 25925, 25905)]), 0, NSE)).toMatchObject({
      met: true,
      metBarTs: ist(D, '13:15'),
    });
  });

  it('RETEST_HOLD BELOW mirrors ABOVE', () => {
    const c: WaitCondition = { kind: 'RETEST_HOLD', side: 'BELOW', level: 25909, withinBars: 4 };
    const bars = [bar('12:45', 25890, 25880, 25900), bar('13:00', 25895, 25885, 25912)];
    expect(evaluateWait(c, bars, 0, NSE)).toMatchObject({ met: true, metBarTs: ist(D, '13:00') });
  });

  it('CLOSE_IN_ZONE {1940,1948} met by close 1946 (edges inclusive), not by 1949', () => {
    const c: WaitCondition = { kind: 'CLOSE_IN_ZONE', low: 1940, high: 1948 };
    expect(evaluateWait(c, [bar('12:45', 1949)], 0, NSE).met).toBe(false);
    expect(evaluateWait(c, [bar('12:45', 1949), bar('13:00', 1946)], 0, NSE)).toMatchObject({ met: true, metBarTs: ist(D, '13:00') });
    expect(evaluateWait(c, [bar('12:45', 1948)], 0, NSE).met).toBe(true);
  });

  it('evaluateWait on 1-minute bars throws NOT_15M', () => {
    const c: WaitCondition = { kind: 'CLOSE_ABOVE', level: 25909, closes: 1 };
    const oneMin = [bar('12:45', 25930), { ...bar('12:45', 25935), ts: ist(D, '12:46') }];
    expect(() => evaluateWait(c, oneMin, 0, NSE)).toThrow('NOT_15M');
    const dup = [bar('12:45', 25930), bar('12:45', 25930)];
    expect(() => evaluateWait(c, dup, 0, NSE)).toThrow('NOT_15M');
  });

  describe('bars that are not real decisions never satisfy a condition', () => {
    const c: WaitCondition = { kind: 'CLOSE_ABOVE', level: 25909, closes: 1 };

    it('the forming bar (ts + 15m > now) does not count', () => {
      const bars = [bar('12:45', 25900), bar('13:00', 25930)];
      expect(evaluateWait(c, bars, 0, { exchange: 'NSE', nowMs: ist(D, '13:14') }).met).toBe(false);
      expect(evaluateWait(c, bars, 0, { exchange: 'NSE', nowMs: ist(D, '13:15') })).toMatchObject({ met: true, metBarTs: ist(D, '13:00') });
    });

    it('NSE closing-auction bar 15:15 (regime from 2026-08-03) does not count; from 2026-12-07 it does', () => {
      const auction = [bar('15:00', 25900), bar('15:15', 25930)];
      expect(evaluateWait(c, auction, 0, NSE).met).toBe(false);
      const dec7 = [bar('15:00', 25900, 25890, 25910, 25895, '2026-12-07'), bar('15:15', 25930, 25920, 25940, 25925, '2026-12-07')];
      expect(evaluateWait(c, dec7, 0, { exchange: 'NSE', nowMs: ist('2026-12-07', '23:00') }).met).toBe(true);
      // MCX has no auction cut: a 15:15 bar counts
      expect(evaluateWait(c, auction, 0, { exchange: 'MCX', nowMs: AFTER_ALL }).met).toBe(true);
    });

    const flatAt = (hm: string, px: number): Bar15 => ({ ts: ist(D, hm), open: px, high: px, low: px, close: px });

    it('a flat bar (O=H=L=C) never satisfies, but a flat close on the wrong side resets the run', () => {
      expect(evaluateWait(c, [bar('12:45', 25900), flatAt('13:00', 25930)], 0, NSE).met).toBe(false);
      const two: WaitCondition = { kind: 'CLOSE_ABOVE', level: 25909, closes: 2 };
      // flat beyond the level: no increment
      expect(evaluateWait(two, [bar('12:45', 25930), flatAt('13:00', 25930)], 0, NSE).met).toBe(false);
      // flat on the wrong side breaks the run
      const run = [bar('12:45', 25930), flatAt('13:00', 25800), bar('13:15', 25940)];
      expect(evaluateWait(two, run, 0, NSE).met).toBe(false);
    });

    it('RETEST: a flat bar closing <= level resets the search; a flat bar is never the break nor the hold', () => {
      const rt: WaitCondition = { kind: 'RETEST_HOLD', side: 'ABOVE', level: 25909, withinBars: 4 };
      // break 12:45, flat 13:00 at 25900 resets, so 13:15 is a new break, not a hold
      expect(evaluateWait(rt, [bar('12:45', 25930, 25915), flatAt('13:00', 25900), bar('13:15', 25925, 25905)], 0, NSE).met).toBe(false);
      // flat above the level is not a break: 13:00 becomes the break, not a hold
      expect(evaluateWait(rt, [flatAt('12:45', 25930), bar('13:00', 25925, 25905)], 0, NSE).met).toBe(false);
      // a flat bar exactly at the level closes <= level: reset, never a hold
      expect(evaluateWait(rt, [bar('12:45', 25930, 25915), flatAt('13:00', 25909)], 0, NSE).met).toBe(false);
    });

    it('RETEST: a flat bar counts toward withinBars elapsed bars', () => {
      const rt1: WaitCondition = { kind: 'RETEST_HOLD', side: 'ABOVE', level: 25909, withinBars: 1 };
      const bars = [bar('12:45', 25930, 25915), flatAt('13:00', 25930), bar('13:15', 25925, 25905)];
      expect(evaluateWait(rt1, bars, 0, NSE).met).toBe(false);
      const rt2: WaitCondition = { ...rt1, withinBars: 2 };
      expect(evaluateWait(rt2, bars, 0, NSE)).toMatchObject({ met: true, metBarTs: ist(D, '13:15') });
    });

    it('a broken bar (non-finite / high < low / open or close outside low-high) does not count', () => {
      const bad: Bar15 = { ts: ist(D, '13:00'), open: 25930, high: 25900, low: 25950, close: 25930 };
      expect(evaluateWait(c, [bad], 0, NSE).met).toBe(false);
      expect(evaluateWait(c, [{ ...bad, high: NaN, low: 25900 }], 0, NSE).met).toBe(false);
      expect(evaluateWait(c, [{ ts: ist(D, '13:00'), open: 25920, high: 25925, low: 25915, close: 25930 }], 0, NSE).met).toBe(false);
      expect(evaluateWait(c, [{ ts: ist(D, '13:00'), open: 25940, high: 25935, low: 25915, close: 25930 }], 0, NSE).met).toBe(false);
    });
  });

  it('unknown / null venue fails closed: UNKNOWN_VENUE', () => {
    const c: WaitCondition = { kind: 'CLOSE_ABOVE', level: 25909, closes: 1 };
    for (const exchange of [null, undefined, 'NYSE']) {
      expect(evaluateWait(c, [bar('12:45', 25930)], 0, { exchange, nowMs: AFTER_ALL })).toEqual({
        met: false,
        metBarTs: null,
        detail: 'UNKNOWN_VENUE',
      });
    }
  });

  describe('RETEST_HOLD with breakAtSetTs (the setter read a bar that already closed beyond the level)', () => {
    const rt: WaitCondition = { kind: 'RETEST_HOLD', side: 'ABOVE', level: 25909, withinBars: 4 };
    const since = waitSinceTs({ setBarTs: ist(D, '12:45') });
    const setBar = bar('12:45', 25914.55, 25900, 25920);
    const ctx = { exchange: 'NSE', nowMs: AFTER_ALL, breakAtSetTs: ist(D, '12:45') };

    it('owner NIFTY 2026-11-30: 12:45 close 25914.55, 13:00 low 25905 close 25930.8 → MET at 13:00', () => {
      const bars = [setBar, bar('13:00', 25930.8, 25905, 25940)];
      expect(evaluateWait(rt, bars, since, ctx)).toMatchObject({ met: true, metBarTs: ist(D, '13:00') });
      // without the anchor 13:00 is forced to be the break → not met
      expect(evaluateWait(rt, bars, since, NSE).met).toBe(false);
    });

    it('variant: 13:00 low 25912, 13:15 low 25930 → not met', () => {
      const bars = [setBar, bar('13:00', 25930.8, 25912, 25940), bar('13:15', 25940, 25930, 25950)];
      expect(evaluateWait(rt, bars, since, ctx).met).toBe(false);
    });

    it('the setter bar never counts as the met bar; the anchor is ignored unless its bar closed beyond', () => {
      // the setter bar touches & holds itself, but it is before sinceTs
      expect(evaluateWait(rt, [bar('12:45', 25914.55, 25905, 25920)], since, ctx).met).toBe(false);
      // setter bar closed BELOW the level → no anchor → 13:00 is the break, not a hold
      const below = [bar('12:45', 25900, 25890, 25910), bar('13:00', 25930.8, 25905, 25940)];
      expect(evaluateWait(rt, below, since, ctx).met).toBe(false);
      // anchor bar missing from bars → no anchor (fail closed)
      expect(evaluateWait(rt, [bar('13:00', 25930.8, 25905, 25940)], since, ctx).met).toBe(false);
    });
  });

  it('nothing after sinceTs → not met with a detail', () => {
    const r = evaluateWait(retest, [], 0, NSE);
    expect(r).toEqual({ met: false, metBarTs: null, detail: expect.any(String) });
  });
});

describe('isNear', () => {
  const c: WaitCondition = { kind: 'CLOSE_ABOVE', level: 25909, closes: 1 };
  it('CLOSE_ABOVE 25909, n15 60: 25880 → true; 25800 → false', () => {
    expect(isNear(c, 25880, 60)).toBe(true);
    expect(isNear(c, 25800, 60)).toBe(false);
  });
  it('already beyond the level is near; k is honoured; bad n15 → false', () => {
    expect(isNear(c, 26000, 60)).toBe(true);
    expect(isNear(c, 25800, 60, 2)).toBe(true);
    expect(isNear(c, 25880, 0)).toBe(false);
    expect(isNear(c, NaN, 60)).toBe(false);
  });
  it('RETEST_HOLD uses distance to the level; CLOSE_IN_ZONE distance to the zone', () => {
    const r: WaitCondition = { kind: 'RETEST_HOLD', side: 'ABOVE', level: 25909, withinBars: 4 };
    expect(isNear(r, 25930, 60)).toBe(true);
    expect(isNear(r, 26000, 60)).toBe(false);
    const z: WaitCondition = { kind: 'CLOSE_IN_ZONE', low: 1940, high: 1948 };
    expect(isNear(z, 1944, 4)).toBe(true);
    expect(isNear(z, 1950, 4)).toBe(true);
    expect(isNear(z, 1951, 4)).toBe(false);
  });
});

describe('parseWaitCondition', () => {
  it('accepts each kind and returns a clean copy', () => {
    expect(parseWaitCondition({ kind: 'CLOSE_ABOVE', level: 25909, closes: 2 })).toEqual({
      ok: true,
      c: { kind: 'CLOSE_ABOVE', level: 25909, closes: 2 },
    });
    expect(parseWaitCondition({ kind: 'RETEST_HOLD', side: 'BELOW', level: 25909, withinBars: 4 }).ok).toBe(true);
    expect(parseWaitCondition({ kind: 'CLOSE_IN_ZONE', low: 1940, high: 1948 }).ok).toBe(true);
  });
  it('level NaN → error', () => {
    const r = parseWaitCondition({ kind: 'CLOSE_ABOVE', level: NaN, closes: 1 });
    expect(r.ok).toBe(false);
  });
  it("timeframe:'1m' → error NO_TIMEFRAME_FIELD", () => {
    expect(parseWaitCondition({ kind: 'CLOSE_ABOVE', level: 25909, closes: 1, timeframe: '1m' })).toEqual({
      ok: false,
      error: 'NO_TIMEFRAME_FIELD',
    });
  });
  it('rejects bad shapes', () => {
    for (const x of [
      null,
      'CLOSE_ABOVE',
      { kind: 'BREAKOUT', level: 1 },
      { kind: 'CLOSE_ABOVE', level: 25909, closes: 3 },
      { kind: 'CLOSE_ABOVE', level: '25909', closes: 1 },
      { kind: 'CLOSE_ABOVE', level: -1, closes: 1 },
      { kind: 'RETEST_HOLD', side: 'UP', level: 25909, withinBars: 4 },
      { kind: 'RETEST_HOLD', side: 'ABOVE', level: 25909, withinBars: 0 },
      { kind: 'RETEST_HOLD', side: 'ABOVE', level: 25909, withinBars: 1.5 },
      { kind: 'CLOSE_IN_ZONE', low: 1948, high: 1940 },
      { kind: 'CLOSE_ABOVE', level: 25909, closes: 1, extra: 1 },
      { kind: 'toString', level: 25909 },
      { kind: 'constructor' },
    ]) {
      expect(parseWaitCondition(x).ok).toBe(false);
    }
  });
});

describe('describeWait', () => {
  it('reads as a sentence on closed 15m bars', () => {
    expect(describeWait({ kind: 'CLOSE_ABOVE', level: 25909, closes: 2 })).toBe('2 closed 15m bars close above 25909');
    expect(describeWait({ kind: 'CLOSE_BELOW', level: 25909, closes: 1 })).toBe('a closed 15m bar closes below 25909');
    expect(describeWait({ kind: 'RETEST_HOLD', side: 'ABOVE', level: 25909, withinBars: 4 })).toBe(
      'a 15m close above 25909, then within 4 bars a retest (low <= 25909) that closes above it',
    );
    expect(describeWait({ kind: 'CLOSE_IN_ZONE', low: 1940, high: 1948 })).toBe('a closed 15m bar closes inside 1940-1948');
  });
});

// keep BAR_MS referenced (spacing contract)
it('BAR_MS is 15 minutes', () => expect(BAR_MS).toBe(15 * 60_000));
