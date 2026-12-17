import { appendBar, emptySeries } from '../domain/series';
import type { Series } from '../domain/types';

/** 900 weekdays from 2 Jan 2023: an almost flat base, then three sharp weeks. Every price rule passes on the last day. */
export function goodSeries(last: object = {}, shares: number | null = 5e8): Series {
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
