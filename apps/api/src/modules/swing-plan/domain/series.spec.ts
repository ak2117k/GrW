import { appendBar, emptySeries, splitFactor } from './series';

const bar = (d: string, c: number, over: object = {}) => ({ d, o: c, h: c, l: c, c, avg: c, v: 1000, ...over });

describe('splitFactor', () => {
  it('reads a half-price open as a 1:2 split', () => expect(splitFactor(100, 51)).toBeCloseTo(0.5));
  it('treats a 15% fall as a normal move', () => expect(splitFactor(100, 85)).toBeNull());
  it('uses the real gap when no standard ratio fits', () => expect(splitFactor(100, 70)).toBeCloseTo(0.7));
  it('reads a tenfold open as a share consolidation', () => expect(splitFactor(10, 100)).toBeCloseTo(10));
});

describe('appendBar', () => {
  it('builds the unfinished week and month from daily bars', () => {
    const s = emptySeries('ABC');
    appendBar(s, bar('20261130', 10, { h: 12, l: 9 })); // Monday
    appendBar(s, bar('20261201', 11, { h: 11, l: 8 })); // Tuesday, new month
    appendBar(s, bar('20261207', 13)); // next Monday
    expect(s.weeks).toEqual([
      { key: '20261130', h: 12, l: 8, c: 11 },
      { key: '20261207', h: 13, l: 13, c: 13 },
    ]);
    expect(s.months).toEqual([{ key: '202611', c: 10 }, { key: '202612', c: 13 }]);
    expect(s.bars).toBe(3);
  });

  it('restates history after a split and keeps the traded volume', () => {
    const s = { ...emptySeries('ABC'), shares: 100 };
    appendBar(s, bar('20261201', 100));
    expect(appendBar(s, bar('20261202', 50))).toBeCloseTo(0.5);
    expect(s.days[0]).toMatchObject({ c: 50, v: 2000, rawV: 1000 });
    expect(s.months[0].c).toBe(50);
    expect(s.weeks[0].h).toBe(50);
    expect(s.shares).toBe(200);
  });

  it('keeps only the last 400 days but counts them all', () => {
    const s = emptySeries('ABC');
    for (let i = 0; i < 401; i++) appendBar(s, bar(new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10).replace(/-/g, ''), 10));
    expect(s.days).toHaveLength(400);
    expect(s.bars).toBe(401);
  });

  it('ignores a day that is already stored', () => {
    const s = emptySeries('ABC');
    appendBar(s, bar('20261201', 100));
    appendBar(s, bar('20261201', 100));
    expect(s.bars).toBe(1);
  });
});
