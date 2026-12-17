/**
 * SWING PLAN REPLAY (docs/superpowers/plans/2026-12-17-swing-plan.md, Task 1). Offline: reads files, writes nothing.
 * Runs NSE's daily files through the evening job's own code (domain/process-day.ts), one day at a time, and compares the
 * result, signal by signal and trade by trade, with the approved backtest (want.json and rep5.json).
 *
 *   npx tsx scripts/swing-plan-replay.ts --data ../../../GrW/research/anand-swing --from 20241216 --to 20261214
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { processDay } from '../src/modules/swing-plan/domain/process-day';
import { appendBar, emptySeries } from '../src/modules/swing-plan/domain/series';
import { MemoryStore } from '../src/modules/swing-plan/testing/memory-store';
import { loadResearch } from './lib/swing-plan-data';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
};
const DATA = arg('data', '../../research/anand-swing');
const FROM = arg('from', '20241216');
const TO = arg('to', '20261214');
const CHARGES = 0.003;
const PER_TRADE = 1_00_000;
const json = (f: string) => JSON.parse(readFileSync(join(DATA, 'replay-inputs', f), 'utf8'));
const { days, rowsOf, sharesOn, profitOn } = loadResearch(DATA);

async function run(openCheck: boolean) {
  const store = new MemoryStore();
  for (const day of days) {
    const rows = rowsOf(day);
    if (day < FROM) {
      for (const { symbol, ...bar } of rows) {
        if (!store.series.has(symbol)) store.series.set(symbol, emptySeries(symbol));
        appendBar(store.series.get(symbol)!, { d: day, ...bar });
      }
      continue;
    }
    const known = <T>(of: (symbol: string, day: string) => T | null) =>
      new Map(rows.map((r) => [r.symbol, of(r.symbol, day)] as const).filter((x): x is [string, T & {}] => x[1] !== null));
    store.profit = known(profitOn);
    await processDay(store, { day, rows, renames: [], shares: known(sharesOn), openCheck });
  }
  // The backtest lists signals to TO, and only those that found a price within 5 days.
  const signals = store.signals.filter((s) => s.day <= TO && s.result !== 'PROFIT_UNKNOWN' && s.result !== 'NOT_TRADED');
  const trades = store.trades.map((t) => ({ ...t, sig: t.signalId.slice(0, 8), gain: (t.exitPrice ?? t.lastClose) / t.buy - 1 }));
  const net = Math.round(trades.reduce((sum, t) => sum + (t.gain - CHARGES) * PER_TRADE, 0));
  return { signals, trades, net, last: store.days[store.days.length - 1] };
}

async function main() {
  const a = await run(false);
  const weak = a.signals.filter((s) => s.result === 'WEAK_MARKET').length;
  const wins = a.trades.filter((t) => t.gain > CHARGES).length;
  console.log(`signals ${a.signals.length} | weak market ${weak} | trades ${a.trades.length} | open ${a.trades.filter((t) => !t.exitDay).length} | win ${((100 * wins) / a.trades.length).toFixed(1)}% | profit ${a.net}`);
  console.log(`strength ${a.last.day}: ${a.last.above} / ${a.last.total}`);
  const b = await run(true);
  console.log(`with the 2% opening check: trades ${b.trades.length} | profit ${b.net}`);

  const wantSignals = (json('want.json').out.current as [string, string][]).filter(([d]) => d >= FROM && d <= TO).map(([d, s]) => `${d} ${s}`);
  const wantTrades = (json('rep5.json').ck as any[]).filter((r) => Array.isArray(r[7]))
    .map((r) => `${r[0]} ${r[1]} ${r[7][2] === 'open' ? 'OPEN' : r[7][0]} ${(r[7][4] * 100).toFixed(2)}`);
  const bad = diff('signals', a.signals.map((s) => `${s.day} ${s.symbol}`), wantSignals)
    + diff('trades', a.trades.map((t) => `${t.sig} ${t.symbol} ${t.exitDay ?? 'OPEN'} ${(t.gain * 100).toFixed(2)}`), wantTrades);
  process.exitCode = bad ? 1 : 0;
}

function diff(name: string, mine: string[], want: string[]): number {
  const extra = mine.filter((x) => !want.includes(x));
  const missing = want.filter((x) => !mine.includes(x));
  console.log(`${name}: ${extra.length} extra, ${missing.length} missing`, extra.slice(0, 20), missing.slice(0, 20));
  return extra.length + missing.length;
}

void main();
