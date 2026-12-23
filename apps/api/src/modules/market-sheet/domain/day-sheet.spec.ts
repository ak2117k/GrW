import { buildDaySheet, clueSheet, roomAt, type SheetBar } from './day-sheet';

/** 60 quiet days between 98 and 102, then edits. */
const flat = (n = 60): SheetBar[] => Array.from({ length: n }, (_, i) => ({ d: String(20260100 + i), h: 102, l: 98, c: 100 }));
const rising = (n = 80): SheetBar[] => Array.from({ length: n }, (_, i) => ({ d: String(20260100 + i), h: 101 + i, l: 99 + i, c: 100 + i }));

describe('buildDaySheet', () => {
  it('is null below 21 days, never a guess', () => {
    expect(buildDaySheet(flat(20))).toBeNull();
    expect(buildDaySheet(flat(21))).not.toBeNull();
  });

  it('carries the last day, its close and a 14-day ATR', () => {
    expect(buildDaySheet(flat())).toMatchObject({ asOf: '20260159', close: 100, atr14: 4 });
  });

  it('names the trend: up, down, or sideways', () => {
    expect(buildDaySheet(rising())?.trend).toBe('UP');
    expect(buildDaySheet(rising().map((b) => ({ ...b, h: 300 - b.l, l: 300 - b.h, c: 300 - b.c })))?.trend).toBe('DOWN');
    expect(buildDaySheet(flat())?.trend).toBe('SIDEWAYS');
  });

  it('marks a turning point: a spike high that price fell away from', () => {
    const b = flat();
    b[30] = { ...b[30], h: 115 };
    expect(buildDaySheet(b)?.levels).toContainEqual(expect.objectContaining({ price: 115, why: 'turned here 1 time(s)' }));
  });

  it('merges lines closer than a quarter ATR into one', () => {
    const s = buildDaySheet(flat())!;
    for (let i = 1; i < s.levels.length; i++) expect(s.levels[i].price - s.levels[i - 1].price).toBeGreaterThanOrEqual(s.atr14 / 4);
  });

  it('a bad bar (zero or upside-down) is dropped, not used', () => {
    const b = flat();
    b[59] = { d: '20260159', h: 0, l: 0, c: 0 };
    expect(buildDaySheet(b)?.asOf).toBe('20260158');
  });
});

describe('roomAt', () => {
  const s = { asOf: 'x', close: 100, atr14: 4, trend: 'UP' as const, levels: [90, 98, 104, 112].map((price) => ({ price, why: 'w' })) };
  it('gives the nearest support and resistance and the distance in ATRs', () => {
    expect(roomAt(s, 100)).toEqual({ support: 98, resistance: 104, toSupportAtr: 0.5, toResistanceAtr: 1 });
  });
  it('is null on the side with no line (new high)', () => {
    expect(roomAt(s, 120)).toEqual({ support: 112, resistance: null, toSupportAtr: 2, toResistanceAtr: null });
  });
});

describe('clueSheet: what the Telegram message itself says', () => {
  const sig = { instrumentKind: 'CE', side: 'BUY', entryLow: 40, entryHigh: 42, sl: 30, targets: [60, 80] };
  it('lists what is given and the reward per rupee of risk from the middle of the entry', () => {
    expect(clueSheet(sig)).toEqual({ on: 'OPTION_PREMIUM', entry: 41, sl: 30, targets: [60, 80], rewardRisk: 1.73, missing: [] });
  });
  it('names the missing piece', () => {
    expect(clueSheet({ ...sig, sl: null })).toMatchObject({ sl: null, rewardRisk: null, missing: ['sl'] });
    expect(clueSheet({ ...sig, targets: [] }).missing).toEqual(['target']);
  });
  it('a stop or target on the wrong side of the entry is not a clue', () => {
    expect(clueSheet({ ...sig, sl: 50, targets: [35] })).toMatchObject({ sl: null, targets: [], missing: ['sl', 'target'] });
  });
  it('a share or future is on the price itself; a SELL reads the other way round', () => {
    expect(clueSheet({ instrumentKind: 'FUT', side: 'SELL', entryLow: 100, entryHigh: 100, sl: 105, targets: [90] })).toEqual({
      on: 'PRICE', entry: 100, sl: 105, targets: [90], rewardRisk: 2, missing: [],
    });
  });
});
