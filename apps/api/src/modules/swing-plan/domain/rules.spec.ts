import { brokeOut, passesRules } from './rules';
import { goodSeries } from '../testing/good-series';

describe('passesRules', () => {
  it('passes a strong breakout with profit above 30 crore', () => expect(passesRules(goodSeries(), 31)).toEqual({ pass: true, profitUnknown: false }));
  it('fails at exactly 30 crore', () => expect(passesRules(goodSeries(), 30)).toEqual({ pass: false, profitUnknown: false }));
  it('says when only the profit is missing', () => expect(passesRules(goodSeries(), null)).toEqual({ pass: false, profitUnknown: true }));
  it('does not report missing profit when another rule fails', () => expect(passesRules(goodSeries({ v: 200000 }), null)).toEqual({ pass: false, profitUnknown: false }));
  it.each([
    ['volume is not above 2 lakh or its average', { v: 200000 }],
    ['the average price is 14 or less', { avg: 14 }],
    ['the close is below the previous close', { c: 100 }],
  ])('fails when %s', (_n, last) => expect(passesRules(goodSeries(last), 31).pass).toBe(false));
  it('fails when market cap is 2,000 crore or less', () => expect(passesRules(goodSeries({}, 1e7), 31).pass).toBe(false));
  it('fails when the share count is unknown', () => expect(passesRules(goodSeries({}, null), 31).pass).toBe(false));
});

describe('brokeOut', () => {
  const flat = (n: number, c: number) => new Array<number>(n).fill(c);
  it("ignores the sixth-last close, like Chartink's \"6 days ago max(120, close)\"", () => expect(brokeOut([...flat(125, 100), 110, ...flat(5, 106)])).toBe(true));
  it('compares with the 120 closes before that', () => expect(brokeOut([...flat(124, 100), 101, 100, ...flat(5, 106)])).toBe(false));
});
