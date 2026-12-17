import { stepTrade } from './exits';
import type { EodRow, Rename, SignalResult, SwingDay, SwingStore, SwingTrade } from './plan.types';
import { passesRules } from './rules';
import { appendBar, emptySeries } from './series';
import { marketStrength, MIN_STRENGTH } from './strength';
import type { Series } from './types';

/** Skip the buy when the stock opens more than this far below the signal day's close. */
export const MAX_OPEN_DROP = 0.02;
/** A buy waits this many trading days for a price, then it is cancelled. */
const MAX_WAIT_DAYS = 5;

export interface DayInput {
  day: string;
  rows: EodRow[];
  /** Symbol changes effective on or before `day`. */
  renames: Rename[];
  /** New issued-share counts, when this is the month's first trading day. */
  shares: Map<string, number> | null;
  /** The 2% opening check. Only the replay turns it off, to match the original backtest. */
  openCheck?: boolean;
  /** False while the kill switch is on: waiting buys are cancelled, sales go on. */
  buying?: boolean;
}

/** One evening: yesterday's buys, stops and day-120 sales, then today's market strength and new signals. */
export async function processDay(store: SwingStore, input: DayInput): Promise<SwingDay> {
  const { day } = input;
  const last = await store.lastDay();
  if (last !== null && day <= last) throw new Error(`swing-plan: ${day} is already processed (last day ${last})`);

  const rows = new Map(input.rows.map((r) => [r.symbol, r]));
  for (const r of input.renames) if (!rows.has(r.from) && rows.has(r.to)) await store.rename(r.from, r.to);

  const held = new Map((await store.openTrades()).map((t) => [t.symbol, t]));
  const waiting = new Map((await store.waitingSignals()).map((s) => [s.symbol, s]));
  const profits = await store.profits(day);
  const passed: { symbol: string; close: number; profitUnknown: boolean }[] = [];
  const unseen = new Set(rows.keys());
  let above = 0;
  let total = 0;

  const handle = async (batch: Series[]) => {
    const traded: Series[] = [];
    for (const s of batch) {
      unseen.delete(s.symbol);
      const row = rows.get(s.symbol);
      if (!row) continue;
      const { symbol, ...bar } = row;
      const factor = appendBar(s, { d: day, ...bar }) ?? 1;
      s.shares = input.shares?.get(symbol) ?? s.shares;
      traded.push(s);
      await trade(symbol, row, factor);
      const rules = passesRules(s, profits.get(symbol) ?? null);
      if (rules.pass || rules.profitUnknown) passed.push({ symbol, close: row.c, profitUnknown: rules.profitUnknown });
    }
    const strength = marketStrength(traded, day);
    above += strength.above;
    total += strength.total;
    await store.saveSeries(traded);
  };

  const trade = async (symbol: string, row: EodRow, factor: number) => {
    const open = held.get(symbol);
    if (open) {
      if (factor !== 1) Object.assign(open, { buy: open.buy * factor, split: true });
      await store.saveTrade(stepped(open, row, false));
      if (open.exitDay) held.delete(symbol);
    }
    const signal = waiting.get(symbol);
    if (!signal) return;
    waiting.delete(symbol);
    if (input.buying === false) return store.saveSignal({ ...signal, settled: true, result: 'NOT_TRADED' });
    const weakOpen = input.openCheck !== false && row.o / (signal.close * factor) - 1 < -MAX_OPEN_DROP - 1e-9;
    await store.saveSignal({ ...signal, settled: true, result: weakOpen ? 'WEAK_OPEN' : 'BUY' });
    if (weakOpen) return;
    const bought = stepped({ id: '', signalId: signal.id, symbol, buyDay: day, buy: row.o, held: 0, lastClose: row.c, exitDay: null, exitPrice: null, reason: null, split: false }, row, true);
    const { id: _id, ...fresh } = bought;
    await store.addTrade(fresh);
    if (!bought.exitDay) held.set(symbol, bought);
  };

  const stepped = (t: SwingTrade, row: EodRow, isBuyDay: boolean): SwingTrade => {
    const step = stepTrade({ buy: t.buy, day: t.held }, row, isBuyDay);
    return Object.assign(t, { held: step.day, lastClose: row.c }, step.exit && { exitDay: day, exitPrice: step.exit.price, reason: step.exit.reason });
  };

  for await (const batch of store.seriesBatches()) await handle(batch);
  if (unseen.size) await handle([...unseen].map(emptySeries));

  // Stocks still waiting had no price today.
  for (const s of waiting.values()) {
    if ((await store.daysAfter(s.day)) + 1 >= MAX_WAIT_DAYS) await store.saveSignal({ ...s, settled: true, result: 'NOT_TRADED' });
  }

  const strong = total > 0 && above / total > MIN_STRENGTH;
  for (const p of passed.sort((a, b) => (a.symbol < b.symbol ? -1 : 1))) {
    const result: SignalResult = p.profitUnknown ? 'PROFIT_UNKNOWN' : !strong ? 'WEAK_MARKET' : held.has(p.symbol) ? 'ALREADY_HOLDING' : 'BUY';
    await store.addSignal({ day, symbol: p.symbol, close: p.close, result, settled: result !== 'BUY' });
  }
  const summary = { day, above, total, signals: passed.length };
  await store.addDay(summary);
  return summary;
}
