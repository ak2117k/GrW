import { stitchFutures } from './stitch-futures';

const bar = (d: string, c: number) => ({ d, h: c + 1, l: c - 1, c });

describe('stitchFutures: one daily series on the running contract\'s price scale', () => {
  // As recorded on prod: the two months never share a session, only the flat last-traded price just after midnight.
  const dec = { expiry: '20261218', bars: [bar('20261216', 100), bar('20261217', 102), bar('20261218', 104)], overnight: { '20261218': 102, '20261219': 104 } };
  const jan = { expiry: '20270119', bars: [bar('20261221', 111), bar('20261222', 112)], overnight: { '20261219': 110 } };

  it('shifts the expired contract by the gap between their last traded prices on the changeover night', () => {
    expect(stitchFutures([dec, jan], '20261223')).toEqual([bar('20261216', 106), bar('20261217', 108), bar('20261218', 110), bar('20261221', 111), bar('20261222', 112)]);
  });
  it('shifts through two changeovers', () => {
    const nov = { expiry: '20261119', bars: [bar('20261119', 90)], overnight: { '20261120': 90 } };
    const s = stitchFutures([nov, { ...dec, overnight: { ...dec.overnight, '20261120': 95 } }, jan], '20261223');
    expect(s[0]).toEqual(bar('20261119', 101));
  });
  it('uses the nearest contract that has not expired, not a later one', () => {
    expect(stitchFutures([jan, dec], '20261218').map((b) => b.d)).toEqual(['20261216', '20261217']);
  });
  it('no shared night → the older contract is left out, never joined at a wrong price', () => {
    expect(stitchFutures([{ ...dec, overnight: {} }, jan], '20261223').map((b) => b.d)).toEqual(['20261221', '20261222']);
  });
  it('a day both recorded is taken once, from the newer contract', () => {
    const both = { ...jan, bars: [bar('20261218', 110.5), ...jan.bars] };
    expect(stitchFutures([dec, both], '20261223').filter((b) => b.d === '20261218')).toEqual([bar('20261218', 110.5)]);
  });
  it('today is not a closed day; on the first day of a new month the old one still gives history', () => {
    expect(stitchFutures([dec, jan], '20261221').map((b) => b.d)).toEqual(['20261216', '20261217', '20261218']);
  });
  it('nothing live → empty', () => {
    expect(stitchFutures([dec], '20261223')).toEqual([]);
  });
});
