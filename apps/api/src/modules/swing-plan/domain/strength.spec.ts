import { marketStrength } from './strength';
import { appendBar, emptySeries } from './series';

function stock(symbol: string, n: number, last: number, v = 1e6) {
  const s = emptySeries(symbol);
  for (let i = 0; i < n; i++) {
    const c = i === n - 1 ? last : 100;
    appendBar(s, { d: new Date(Date.UTC(2026, 11, 15 - (n - 1 - i))).toISOString().slice(0, 10).replace(/-/g, ''), o: c, h: c, l: c, c, avg: c, v });
  }
  return s;
}

describe('marketStrength', () => {
  it('counts stocks above their 50-day average', () =>
    expect(marketStrength([stock('A', 61, 110), stock('B', 61, 110), stock('C', 61, 90)], '20261215')).toEqual({ above: 2, total: 3, ratio: 2 / 3 }));
  it('leaves out 60-day-old stocks, small turnover and stocks that did not trade', () => {
    const stale = stock('S', 70, 110);
    stale.days.pop();
    expect(marketStrength([stock('A', 60, 110), stock('B', 61, 110, 1e5), stale], '20261215')).toEqual({ above: 0, total: 0, ratio: 0 });
  });
});
