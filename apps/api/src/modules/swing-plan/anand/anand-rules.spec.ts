import { goodSeries } from '../testing/good-series';
import { macdRulesPass, pricesPass, type ProfitYear, profitPasses } from './anand-rules';

const years = (...crore: number[]): ProfitYear[] => crore.map((c, i) => ({ usableFrom: `${2026 - i}0531`, crore: c }));
const DAY = '20261223';

describe('profitPasses', () => {
  it('needs 2.2x, 3.2x and 4.2x growth and more than 100 crore', () => {
    expect(profitPasses(years(500, 200, 150, 100), DAY)).toBe(true);
    expect(profitPasses(years(500, 230, 150, 100), DAY)).toBe(false);
    expect(profitPasses(years(500, 200, 160, 100), DAY)).toBe(false);
    expect(profitPasses(years(500, 200, 150, 120), DAY)).toBe(false);
    expect(profitPasses(years(100, 10, 10, 10), DAY)).toBe(false);
  });
  it('passes a company that came out of losses', () => expect(profitPasses(years(101, -50, -80, -10), DAY)).toBe(true));
  it('rejects a new listing with fewer than four years', () => expect(profitPasses(years(500, 100, 50), DAY)).toBe(false));
  it('rejects a missing last year but allows an older gap', () => {
    const y = (n: number, crore: number) => ({ usableFrom: `${n}0531`, crore });
    expect(profitPasses([y(2026, 500), y(2024, 100), y(2023, 50), y(2022, 20)], DAY)).toBe(false);
    expect(profitPasses([y(2026, 158), y(2025, 34), y(2024, 17), y(2017, -805)], DAY)).toBe(true);
  });
  it('never uses a year before it was published', () => expect(profitPasses([...years(100, 90, 80, 70), { usableFrom: '20270531', crore: 9000 }], DAY)).toBe(false));
  it('stops trusting figures once the next results are long due', () => {
    expect(profitPasses(years(500, 200, 150, 100), '20270701')).toBe(true);
    expect(profitPasses(years(500, 200, 150, 100), '20270901')).toBe(false);
  });
});

describe('pricesPass', () => {
  it('passes the good stock and notes the 23 Dec rules', () => {
    expect(pricesPass(goodSeries())).toBe('PASS');
    expect(typeof macdRulesPass(goodSeries())).toBe('boolean');
  });
  it('names a stock whose only fault is a small market cap', () => expect(pricesPass(goodSeries({}, 1e8))).toBe('LOW_CAP'));
  it('refuses unknown shares, low volume, a falling day and a short history', () => {
    expect(pricesPass(goodSeries({}, null))).toBe('NO');
    expect(pricesPass(goodSeries({ v: 150000 }))).toBe('NO');
    expect(pricesPass(goodSeries({ c: 100 }))).toBe('NO');
    const young = goodSeries();
    young.days = young.days.slice(-60);
    expect(pricesPass(young)).toBe('NO');
  });
});
