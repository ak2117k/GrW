import type { DayBar } from '../domain/types';
import { type ExitRule, finished, onSignal, openTrade, OWNER_RULE, profit, step, type SwingTrade } from './trade';

export interface Signal { day: string; symbol: string }
export type Prices = Map<string, DayBar[]>;

export interface Summary {
  trades: number;
  won: number;
  open: number;
  /** Rupees after charges, at Rs 1 lakh a trade. Open trades count at their last price. */
  total: number;
  average: number;
  worst: number;
  /** Total without the two best trades: shows whether one lucky stock made it. */
  withoutBest2: number;
  /** Average per trade in the older and the newer half of the signals. */
  older: number;
  newer: number;
  /** Most trades open at once: the money this needs, in lakhs. */
  mostOpen: number;
  /** Signals left out because the app has no price for that stock and day. */
  noPrice: number;
}

/** Buys at the signal day's close and follows each trade day by day with the same code the live paper trades use. */
export function simulate(signals: Signal[], prices: Prices, rule: ExitRule): { trades: SwingTrade[]; noPrice: number } {
  const trades: SwingTrade[] = [];
  let noPrice = 0;
  const bySymbol = new Map<string, Set<string>>();
  for (const s of signals) bySymbol.set(s.symbol, (bySymbol.get(s.symbol) ?? new Set()).add(s.day));
  for (const [symbol, days] of bySymbol) {
    const bars = prices.get(symbol) ?? [];
    const have = new Set(bars.map((b) => b.d));
    noPrice += [...days].filter((d) => !have.has(d)).length;
    const mine: SwingTrade[] = [];
    let live: SwingTrade[] = [];
    for (const b of bars) {
      if (!live.length && !days.has(b.d)) continue;
      const locked = b.h === b.l;
      for (const t of live) step(t, { d: b.d, o: b.o, h: b.h, l: b.l, c: b.c, eod: true, locked: locked && b.c < t.last });
      live = live.filter((t) => !finished(t));
      // Locked at the upper limit all day: nobody was selling, so it could not have been bought.
      if (!days.has(b.d) || locked) continue;
      const { verdict, endWait } = onSignal(mine, symbol, b.d, 0, Infinity);
      if (verdict !== 'BUY') continue;
      for (const t of endWait) t.phase = 'DONE';
      const t = openTrade(symbol, b.d, b.c, rule);
      mine.push(t);
      live.push(t);
    }
    trades.push(...mine);
  }
  return { trades: trades.sort((a, b) => (a.signalDay < b.signalDay ? -1 : 1)), noPrice };
}

const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

export function summarise({ trades, noPrice }: { trades: SwingTrade[]; noPrice: number }): Summary {
  const gains = trades.map(profit);
  const total = gains.reduce((a, b) => a + b, 0);
  const best = [...gains].sort((a, b) => b - a).slice(0, 2).reduce((a, b) => a + b, 0);
  const half = Math.ceil(gains.length / 2);
  const moves = trades.flatMap((t) => [[t.signalDay, 1], ...(finished(t) ? [[t.lastDay, -1]] : [])] as [string, number][]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  let now = 0;
  let mostOpen = 0;
  for (const [, m] of moves) mostOpen = Math.max(mostOpen, (now += m));
  const r = Math.round;
  return {
    trades: trades.length, won: gains.filter((g) => g > 0).length, open: trades.filter((t) => !finished(t)).length,
    total: r(total), average: r(mean(gains)), worst: r(Math.min(0, ...gains)), withoutBest2: r(total - best),
    older: r(mean(gains.slice(0, half))), newer: r(mean(gains.slice(half))), mostOpen, noPrice,
  };
}

/** Every exit the app tries. The AI may only pick one of these. */
export function allRules(): ExitRule[] {
  const rules: ExitRule[] = [];
  const plain = { lock: null, trail: null, buyBack: null };
  for (const stop of [0.05, 0.08, 0.1, 0.12, 0.15, 0.2]) {
    for (const target of [0.1, 0.15, 0.2, 0.3, 0.5, 1]) for (const maxDays of [20, 60, 120]) rules.push({ ...plain, stop, target, maxDays });
  }
  for (const stop of [0.08, 0.12, 0.2]) {
    for (const maxDays of [60, 120, 180]) {
      for (const lock of [{ at: 0.1, to: 0.01 }, { at: 0.1, to: 0.1 }]) rules.push({ ...plain, stop, target: null, maxDays, lock });
      for (const trail of [{ from: 0.15, by: 0.1 }, { from: 0.2, by: 0.15 }, { from: 0.3, by: 0.25 }, { from: 0.3, by: 0.3 }]) rules.push({ ...plain, stop, target: null, maxDays, trail });
    }
  }
  return [...rules, OWNER_RULE];
}

export interface Tried { id: number; rule: ExitRule; result: Summary }

/** Below this many trades a result says too little to rank. */
export const MIN_TRADES = 20;
/** The weaker half counts, so one lucky stretch can't win. */
const steady = (t: Tried) => Math.min(t.result.older, t.result.newer);

/** Tries every rule, letting other work run in between. `best`: steadiest first. */
export async function tryAll(signals: Signal[], prices: Prices): Promise<{ tried: Tried[]; best: Tried[]; typical: number }> {
  const tried: Tried[] = [];
  for (const [id, rule] of allRules().entries()) {
    tried.push({ id, rule, result: summarise(simulate(signals, prices, rule)) });
    await new Promise((r) => setImmediate(r));
  }
  const best = [...tried].sort((a, b) => steady(b) - steady(a));
  const totals = tried.map((t) => t.result.total).sort((a, b) => a - b);
  return { tried, best, typical: totals[Math.floor(totals.length / 2)] ?? 0 };
}

/** The same rule on other stocks bought on the same days: what the market alone would have given, per trade. */
export function otherStocks(signals: Signal[], others: Prices, rule: ExitRule, each = 8): { average: number; trades: number } {
  const names = [...others.keys()].sort();
  const gains: number[] = [];
  // At most 400 signals, evenly spread: enough for an average.
  const every = Math.max(1, Math.ceil(signals.length / 400));
  signals.filter((_, i) => i % every === 0).forEach((s, i) => {
    for (let k = 0, n = (i * 7919) % Math.max(1, names.length), got = 0; k < names.length && got < each; k++, n = (n + 31) % names.length) {
      if (names[n] === s.symbol) continue;
      const t = simulate([{ day: s.day, symbol: names[n] }], others, rule).trades[0];
      if (!t) continue;
      gains.push(profit(t));
      got++;
    }
  });
  return { average: Math.round(mean(gains)), trades: gains.length };
}

const share = (x: unknown, min: number, max: number) => typeof x === 'number' && x >= min && x <= max;

/** What is wrong with a rule typed on the page, or null. */
export function ruleError(x: unknown): string | null {
  const r = x as ExitRule;
  if (!r || typeof r !== 'object') return 'No exit rule was given';
  if (!share(r.stop, 0.02, 0.3)) return 'The stop must be between 2% and 30%';
  if (r.target !== null && !share(r.target, 0.02, 5)) return 'The target must be between 2% and 500%, or empty';
  if (!Number.isInteger(r.maxDays) || r.maxDays < 1 || r.maxDays > 250) return 'The longest time must be between 1 and 250 trading days';
  if (r.lock !== null && !(share(r.lock?.at, 0.02, 5) && share(r.lock.to, 0, r.lock.at))) return 'The locked profit must not be above the gain that locks it';
  if (r.trail !== null && !(share(r.trail?.from, 0, 5) && share(r.trail.by, 0.02, 0.5))) return 'The trailing stop must be between 2% and 50%';
  if (r.buyBack !== null && !(r.lock && share(r.buyBack?.at, r.lock.to, 5) && share(r.buyBack.stop, 0.02, 0.3))) return 'Buying back needs a locked profit, and a level above it';
  return null;
}
/** Only the known fields, so nothing else is ever saved. */
export const cleanRule = (r: ExitRule): ExitRule => ({
  stop: r.stop, target: r.target, maxDays: r.maxDays, lock: r.lock && { at: r.lock.at, to: r.lock.to },
  trail: r.trail && { from: r.trail.from, by: r.trail.by }, buyBack: r.buyBack && { at: r.buyBack.at, stop: r.buyBack.stop },
});

const pct = (x: number) => `${+(x * 100).toFixed(1)}%`;
export function ruleText(r: ExitRule): string {
  return [
    `stop ${pct(r.stop)}`, r.target === null ? 'no target' : `target ${pct(r.target)}`,
    r.lock && `at +${pct(r.lock.at)} the stop moves to ${r.lock.to ? `+${pct(r.lock.to)}` : 'the buy price'}`,
    r.trail && `from +${pct(r.trail.from)} the stop trails ${pct(r.trail.by)} below the high`,
    r.buyBack && `after a locked sale the profit stays in and it buys back at +${pct(r.buyBack.at)}`,
    `at most ${r.maxDays} trading days`,
  ].filter(Boolean).join(', ');
}
