import type { DayBar, Series } from './types';

export const KEEP_DAYS = 400;

const SPLIT_RATIOS = [1 / 2, 1 / 3, 2 / 3, 1 / 4, 3 / 4, 1 / 5, 2 / 5, 4 / 5, 1 / 6, 5 / 6, 1 / 10, 1 / 2.5, 10 / 11, 1 / 20];

/**
 * The price factor of a split or bonus between two days, or null for a normal move. NSE's previous close is not
 * adjusted, so it is read from the overnight gap: price bands stop a normal open at -20%, so a deeper gap is a
 * corporate action. Small bonuses (4:5, 5:6, 10:11) look like a normal fall and are left alone.
 */
export function splitFactor(prevClose: number, open: number): number | null {
  const gap = open / prevClose;
  if (gap > 1.9) return gap;
  if (!(gap < 0.79)) return null;
  const off = (ratio: number) => Math.abs(gap / ratio - 1);
  const nearest = SPLIT_RATIOS.reduce((a, b) => (off(b) < off(a) ? b : a));
  return off(nearest) < 0.05 ? nearest : gap;
}

export function emptySeries(symbol: string): Series {
  return { symbol, days: [], weeks: [], months: [], bars: 0, shares: null };
}

/** Monday of the bar's week, YYYYMMDD. */
export function weekKey(d: string): string {
  const at = new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)));
  at.setUTCDate(at.getUTCDate() - ((at.getUTCDay() + 6) % 7));
  return at.toISOString().slice(0, 10).replace(/-/g, '');
}

/** Adds one day (as published by NSE) to the series in place. Returns the split factor when one was applied. */
export function appendBar(s: Series, raw: Omit<DayBar, 'rawV'>): number | null {
  const prev = s.days[s.days.length - 1];
  if (prev && raw.d <= prev.d) return null;
  const q = prev ? splitFactor(prev.c, raw.o) : null;
  if (q !== null) restate(s, q);

  s.days.push({ ...raw, rawV: raw.v });
  if (s.days.length > KEEP_DAYS) s.days.shift();
  s.bars++;

  const wk = weekKey(raw.d);
  const week = s.weeks[s.weeks.length - 1];
  if (week?.key === wk) {
    week.h = Math.max(week.h, raw.h);
    week.l = Math.min(week.l, raw.l);
    week.c = raw.c;
  } else s.weeks.push({ key: wk, h: raw.h, l: raw.l, c: raw.c });

  const mk = raw.d.slice(0, 6);
  const month = s.months[s.months.length - 1];
  if (month?.key === mk) month.c = raw.c;
  else s.months.push({ key: mk, c: raw.c });
  return q;
}

function restate(s: Series, q: number): void {
  for (const b of s.days) {
    b.o *= q; b.h *= q; b.l *= q; b.c *= q; b.avg *= q; b.v /= q;
  }
  for (const w of s.weeks) {
    w.h *= q; w.l *= q; w.c *= q;
  }
  for (const m of s.months) m.c *= q;
  if (s.shares !== null) s.shares /= q;
}
