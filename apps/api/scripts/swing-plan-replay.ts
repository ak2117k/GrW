/**
 * SWING PLAN REPLAY (docs/superpowers/plans/2026-12-17-swing-plan.md, Task 1). Offline: reads files, writes nothing.
 * Feeds NSE's daily files to the app's own rules one day at a time and compares the result, signal by signal and trade
 * by trade, with the approved backtest.
 *
 *   npx tsx scripts/swing-plan-replay.ts --data ../../../GrW/research/anand-swing --from 20241216 --to 20261214
 *
 * <data>/days/YYYYMMDD.csv: symbol,series,prev,open,high,low,close,avg,volume. <data>/replay-inputs: symbolchange.csv,
 * fund7.json (yearly profits), mcap/YYYYMM.json (issued shares), want.json and rep5.json (the approved results).
 */
import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { stepTrade } from '../src/modules/swing-plan/domain/exits';
import { passesRules } from '../src/modules/swing-plan/domain/rules';
import { appendBar, emptySeries, splitFactor } from '../src/modules/swing-plan/domain/series';
import { marketStrength, MIN_STRENGTH } from '../src/modules/swing-plan/domain/strength';
import type { Series } from '../src/modules/swing-plan/domain/types';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
};
const DATA = arg('data', '../../research/anand-swing');
const FROM = arg('from', '20241216');
const TO = arg('to', '20261214');
const CHARGES = 0.003;
const PER_TRADE = 1_00_000;
const input = (f: string) => join(DATA, 'replay-inputs', f);
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));

type Row = { sym: string; d: string; o: number; h: number; l: number; c: number; avg: number; v: number };

// ---- days: NSE repeats the previous file on a holiday ----
let lastHash = '';
const days = readdirSync(join(DATA, 'days')).filter((f) => f.endsWith('.csv')).sort().filter((f) => {
  const hash = createHash('md5').update(readFileSync(join(DATA, 'days', f))).digest('hex');
  const copy = hash === lastHash;
  lastHash = hash;
  return !copy;
}).map((f) => f.slice(0, 8));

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

function rowsOf(d: string): Row[] {
  const seen = new Set<string>();
  const out: Row[] = [];
  for (const line of readFileSync(join(DATA, 'days', `${d}.csv`), 'utf8').split('\n')) {
    if (!line) continue;
    const [raw, , , o, h, l, c, avg, v] = line.split(',');
    const sym = nameNow(raw, d);
    if (seen.has(sym)) continue;
    seen.add(sym);
    out.push({ sym, d, o: +o, h: +h, l: +l, c: +c, avg: +avg, v: +v });
  }
  return out;
}

// ---- issued shares: one figure a month, true from that stock's first trade in the month ----
const shareMonths = readdirSync(input('mcap')).map((f) => f.slice(0, 6)).sort();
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
    const prev = lastClose.get(r.sym);
    const q = prev === undefined ? null : splitFactor(prev, r.o);
    if (q !== null) splits.set(r.sym, [...(splits.get(r.sym) ?? []), [d, q]]);
    lastClose.set(r.sym, r.c);
    for (const m of shareMonths) if (d >= `${m}01` && !firstIn.has(`${m} ${r.sym}`)) firstIn.set(`${m} ${r.sym}`, d);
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
function profitOn(sym: string, d: string): number | null {
  let name: string | undefined = sym;
  for (let hop = 0; name && !profits[name] && hop < 4; hop++) name = oldName.get(name);
  const p = name ? profits[name] : undefined;
  for (const list of [p?.C, p?.S]) {
    const usable = (list ?? []).filter((y) => y[1] !== null).map((y) => [usableFrom(y[0]), y[1]] as [string, number]).filter(([on]) => on <= d).sort();
    if (usable.length) return usable[usable.length - 1][1];
  }
  return null;
}

// ---- the run ----
interface Trade { sym: string; sig: string; buy: number; day: number; out?: string; why: string; gain: number }
interface Pending { sig: string; at: number; close: number }

function run(openCheck: boolean) {
  const all = new Map<string, Series>();
  const open = new Map<string, Trade>();
  const pending = new Map<string, Pending>();
  const trades: Trade[] = [];
  const signals = new Set<string>();
  let weak = 0;
  let strength = { above: 0, total: 0, ratio: 0 };
  days.forEach((d, i) => {
    const today: Series[] = [];
    for (const r of rowsOf(d)) {
      let s = all.get(r.sym);
      if (!s) all.set(r.sym, (s = emptySeries(r.sym)));
      const { sym: _sym, ...bar } = r;
      const q = appendBar(s, bar) ?? 1;
      today.push(s);
      const held = open.get(r.sym);
      if (held) {
        held.buy *= q;
        close(held, r, false);
      }
      const p = pending.get(r.sym);
      pending.delete(r.sym);
      if (!p || i - p.at > 5) continue;
      signals.add(`${p.sig} ${r.sym}`);
      if (p.close < 0) { weak++; continue; }
      if (held || (openCheck && r.o / (p.close * q) - 1 < -0.02)) continue;
      const t: Trade = { sym: r.sym, sig: p.sig, buy: r.o, day: 0, why: 'OPEN', gain: 0 };
      trades.push(t);
      open.set(r.sym, t);
      close(t, r, true);
    }
    if (d < FROM) return;
    strength = marketStrength(all.values(), d);
    if (d > TO) return;
    for (const s of today) {
      s.shares = sharesOn(s.symbol, d);
      if (!passesRules(s, profitOn(s.symbol, d)).pass) continue;
      pending.set(s.symbol, { sig: d, at: i, close: strength.ratio > MIN_STRENGTH ? s.days[s.days.length - 1].c : -1 });
    }
  });
  return { signals, weak, trades, open: open.size, strength };

  function close(t: Trade, r: Row, isBuyDay: boolean) {
    const step = stepTrade(t, r, isBuyDay);
    t.day = step.day;
    t.gain = (step.exit?.price ?? r.c) / t.buy - 1;
    if (!step.exit) return;
    t.why = step.exit.reason;
    t.out = r.d;
    open.delete(t.sym);
  }
}

const a = run(false);
const net = a.trades.reduce((sum, t) => sum + (t.gain - CHARGES) * PER_TRADE, 0);
const wins = a.trades.filter((t) => t.gain > CHARGES).length;
console.log(`signals ${a.signals.size} | weak market ${a.weak} | trades ${a.trades.length} | open ${a.open} | win ${((100 * wins) / a.trades.length).toFixed(1)}% | profit ${Math.round(net)}`);
console.log(`strength ${days[days.length - 1]}: ${a.strength.above} / ${a.strength.total}`);
const b = run(true);
console.log(`with the 2% opening check: trades ${b.trades.length} | profit ${Math.round(b.trades.reduce((sum, t) => sum + (t.gain - CHARGES) * PER_TRADE, 0))}`);

// ---- signal by signal, trade by trade ----
const diff = (name: string, mine: Set<string>, want: Set<string>) => {
  const extra = [...mine].filter((x) => !want.has(x));
  const missing = [...want].filter((x) => !mine.has(x));
  console.log(`${name}: ${extra.length} extra, ${missing.length} missing`, extra.slice(0, 20), missing.slice(0, 20));
  return extra.length + missing.length;
};
const wantSignals = (json(input('want.json')).out.current as [string, string][]).filter(([d]) => d >= FROM && d <= TO).map(([d, s]) => `${d} ${s}`);
const wantTrades = (json(input('rep5.json')).ck as any[]).filter((r) => Array.isArray(r[7]))
  .map((r) => `${r[0]} ${r[1]} ${r[7][2] === 'open' ? 'OPEN' : r[7][0]} ${(r[7][4] * 100).toFixed(2)}`);
const bad = diff('signals', a.signals, new Set(wantSignals))
  + diff('trades', new Set(a.trades.map((t) => `${t.sig} ${t.sym} ${t.out ?? 'OPEN'} ${(t.gain * 100).toFixed(2)}`)), new Set(wantTrades));
process.exitCode = bad ? 1 : 0;
