/**
 * The research files behind the swing plan, read for scripts/swing-plan-replay.ts and scripts/swing-plan-seed.ts.
 * <data>/days/YYYYMMDD.csv: symbol,series,prev,open,high,low,close,avg,volume. <data>/replay-inputs: symbolchange.csv,
 * fund7.json (yearly profits), mcap/YYYYMM.json (issued shares).
 */
import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import type { EodRow } from '../../src/modules/swing-plan/domain/plan.types';
import { splitFactor } from '../../src/modules/swing-plan/domain/series';

export function loadResearch(DATA: string) {
  const input = (f: string) => join(DATA, 'replay-inputs', f);
  const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));

  // ---- days: NSE repeats the previous file on a holiday ----
  let lastHash = '';
  const days = readdirSync(join(DATA, 'days'))
    .filter((f) => f.endsWith('.csv'))
    .sort()
    .filter((f) => {
      const hash = createHash('md5')
        .update(readFileSync(join(DATA, 'days', f)))
        .digest('hex');
      const copy = hash === lastHash;
      lastHash = hash;
      return !copy;
    })
    .map((f) => f.slice(0, 8));

  // ---- symbol changes: old name -> [effective day, new name] ----
  const MONTHS = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');
  const renames = new Map<string, [string, string][]>();
  const oldName = new Map<string, string>();
  for (const line of readFileSync(input('symbolchange.csv'), 'latin1').split(/\r?\n/).slice(1)) {
    const p = line.split(',');
    if (p.length < 4) continue;
    const [from, to, on] = p.slice(-3).map((x) => x.trim());
    oldName.set(to, from);
    const m = on.match(/^(\d+)-(\w+)-(\d{4})$/);
    if (!m) continue;
    const day = m[3] + String(MONTHS.indexOf(m[2].toUpperCase()) + 1).padStart(2, '0') + m[1].padStart(2, '0');
    if (day >= days[0]) renames.set(from, [...(renames.get(from) ?? []), [day, to] as [string, string]].sort());
  }
  function nameNow(sym: string, day: string): string {
    for (let hop = 0; hop < 6; hop++) {
      const next = renames.get(sym)?.find(([on]) => on > day);
      if (!next) break;
      [day, sym] = next;
    }
    return sym;
  }

  function rowsOf(d: string): EodRow[] {
    const seen = new Set<string>();
    const out: EodRow[] = [];
    for (const line of readFileSync(join(DATA, 'days', `${d}.csv`), 'utf8').split('\n')) {
      if (!line) continue;
      const [raw, , , o, h, l, c, avg, v] = line.split(',');
      const sym = nameNow(raw, d);
      if (seen.has(sym)) continue;
      seen.add(sym);
      out.push({ symbol: sym, o: +o, h: +h, l: +l, c: +c, avg: +avg, v: +v });
    }
    return out;
  }

  // ---- issued shares: one figure a month, true from that stock's first trade in the month ----
  const shareMonths = readdirSync(input('mcap'))
    .map((f) => f.slice(0, 6))
    .sort();
  const shares: Record<string, Record<string, number>> = {};
  for (const m of shareMonths) {
    shares[m] = json(join(input('mcap'), `${m}.json`));
    for (const sym of Object.keys(shares[m])) shares[m][nameNow(sym, `${m}01`)] ??= shares[m][sym];
  }
  const splits = new Map<string, [string, number][]>();
  const firstIn = new Map<string, string>(); // "month sym" -> first traded day in or after that month
  const lastClose = new Map<string, number>();
  for (const d of days) {
    for (const r of rowsOf(d)) {
      const prev = lastClose.get(r.symbol);
      const q = prev === undefined ? null : splitFactor(prev, r.o);
      if (q !== null) splits.set(r.symbol, [...(splits.get(r.symbol) ?? []), [d, q]]);
      lastClose.set(r.symbol, r.c);
      for (const m of shareMonths) if (d >= `${m}01` && !firstIn.has(`${m} ${r.symbol}`)) firstIn.set(`${m} ${r.symbol}`, d);
    }
  }
  function sharesOn(sym: string, d: string): number | null {
    const m = shares[d.slice(0, 6)] ? d.slice(0, 6) : shareMonths[0];
    const n = shares[m][sym];
    if (!n) return null;
    const base = firstIn.get(`${m} ${sym}`) ?? days[days.length - 1];
    let out = n;
    for (const [on, q] of splits.get(sym) ?? []) {
      if (on > base && on <= d) out /= q;
      if (on > d && on <= base) out *= q;
    }
    return out;
  }

  // ---- yearly profit: usable 61 days after the year ends; consolidated first, then standalone ----
  type Year = [string, number | null, number | null];
  const profits: Record<string, { C?: Year[]; S?: Year[] }> = json(input('fund7.json'));
  const usableFrom = (year: string) => {
    const [m, y] = year.split(' ');
    return new Date(Date.UTC(+y, MONTHS.indexOf(m.toUpperCase()) + 1, 0) + 61 * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  };
  /** The `keep` latest profit years usable on `d`, oldest first: consolidated figures, or standalone when there are none. */
  function profitYears(sym: string, d: string, keep = 2): [string, number][] {
    let name: string | undefined = sym;
    for (let hop = 0; name && !profits[name] && hop < 4; hop++) name = oldName.get(name);
    const p = name ? profits[name] : undefined;
    for (const list of [p?.C, p?.S]) {
      const usable = (list ?? [])
        .filter((y) => y[1] !== null)
        .map((y) => [usableFrom(y[0]), y[1]] as [string, number])
        .filter(([on]) => on <= d)
        .sort();
      if (usable.length) return usable.slice(-keep);
    }
    return [];
  }
  const profitOn = (sym: string, d: string): number | null => profitYears(sym, d).pop()?.[1] ?? null;

  return { days, rowsOf, sharesOn, profitOn, profitYears };
}
