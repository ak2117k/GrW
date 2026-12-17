import { appendBar, emptySeries } from './series';
import { brokeOut, passesRules } from './rules';
import type { Series } from './types';

/** Long, almost flat base, then three sharp weeks: every rule passes on the last day. */
function goodSeries(last: object = {}, shares: number | null = 5e8): Series {
  const s = emptySeries('GOOD');
  s.shares = shares;
  let c = 100;
  let n = 0;
  for (let t = Date.UTC(2023, 0, 2); n < 900; t += 864e5) {
    const at = new Date(t);
    if (at.getUTCDay() % 6 === 0) continue;
    n++;
    c *= n > 885 ? 1.02 : 1.00005;
    const d = at.toISOString().slice(0, 10).replace(/-/g, '');
    const base = { d, o: c, h: c * 1.005, l: c * 0.995, c, avg: c, v: n === 900 ? 900000 : 300000 };
    appendBar(s, n === 900 ? { ...base, ...last } : base);
  }
  return s;
}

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
