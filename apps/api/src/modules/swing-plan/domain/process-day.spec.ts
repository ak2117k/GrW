import { goodSeries } from '../testing/good-series';
import { MemoryStore } from '../testing/memory-store';
import type { EodRow, Rename } from './plan.types';
import { processDay } from './process-day';

const SIGNAL_DAY = '20260612'; // day 900 of goodSeries
const NEXT = ['20260615', '20260616', '20260617', '20260618', '20260619'];

/** GOOD is one bar short of its signal. X1-X3 only set the market strength (no share count, so they never signal). */
function ready(strong = true) {
  const store = new MemoryStore();
  const good = goodSeries();
  const bar = good.days.pop()!;
  good.bars--;
  const before = good.days[good.days.length - 1];
  good.weeks[good.weeks.length - 1].c = before.c;
  good.months[good.months.length - 1].c = before.c;
  store.series.set('GOOD', good);
  const extras = ['X1', 'X2', 'X3'];
  for (const symbol of extras) store.series.set(symbol, { ...structuredClone(good), symbol, shares: null });
  store.profit.set('GOOD', 50);
  const { d: _d, rawV: _rawV, ...today } = bar;
  const rows: EodRow[] = [{ ...today, symbol: 'GOOD' }, ...extras.map((symbol) => ({ ...today, symbol, c: strong ? today.c : today.c * 0.6 }))];
  return { store, rows, close: bar.c };
}
const flat = (symbol: string, o: number, over: Partial<EodRow> = {}): EodRow => ({ symbol, o, h: o, l: o, c: o, avg: o, v: 1000, ...over });
const day = (store: MemoryStore, d: string, rows: EodRow[], renames: Rename[] = []) => processDay(store, { day: d, rows, renames, shares: null });

async function bought(open = 1) {
  const r = ready();
  await day(r.store, SIGNAL_DAY, r.rows);
  await day(r.store, NEXT[0], [flat('GOOD', r.close * open)]);
  return r;
}

describe('processDay', () => {
  it('signals BUY in a strong market and buys at the next open', async () => {
    const { store, rows, close } = ready();
    await day(store, SIGNAL_DAY, rows);
    expect(store.days).toEqual([{ day: SIGNAL_DAY, above: 4, total: 4, signals: 1 }]);
    expect(store.signals).toMatchObject([{ symbol: 'GOOD', result: 'BUY', settled: false }]);
    expect(store.trades).toEqual([]);
    await day(store, NEXT[0], [flat('GOOD', close * 1.01)]);
    expect(store.trades).toMatchObject([{ symbol: 'GOOD', buyDay: NEXT[0], buy: close * 1.01, held: 1, exitDay: null }]);
    expect(store.signals[0].settled).toBe(true);
  });

  it('does not buy in a weak market', async () => {
    const { store, rows, close } = ready(false);
    await day(store, SIGNAL_DAY, rows);
    await day(store, NEXT[0], [flat('GOOD', close)]);
    expect(store.signals[0].result).toBe('WEAK_MARKET');
    expect(store.trades).toEqual([]);
  });

  it('lists a stock whose profit is not known, without buying it', async () => {
    const { store, rows } = ready();
    store.profit.clear();
    await day(store, SIGNAL_DAY, rows);
    expect(store.signals[0].result).toBe('PROFIT_UNKNOWN');
  });

  it.each([[0.979, 'WEAK_OPEN', 0], [0.98, 'BUY', 1]])('an open at %s of the signal close gives %s', async (k, result, trades) => {
    const { store } = await bought(k);
    expect(store.signals[0].result).toBe(result);
    expect(store.trades).toHaveLength(trades);
  });

  it('cancels a buy after 5 trading days without a price, and not earlier', async () => {
    const { store, rows } = ready();
    await day(store, SIGNAL_DAY, rows);
    for (const d of NEXT.slice(0, 4)) await day(store, d, [flat('X1', 100)]);
    expect(store.signals[0].result).toBe('BUY');
    await day(store, NEXT[4], [flat('X1', 100)]);
    expect(store.signals[0]).toMatchObject({ result: 'NOT_TRADED', settled: true });
  });

  it('ignores a new signal while the stock is held', async () => {
    const { store, rows, close } = ready();
    await store.addTrade({ signalId: 'old', symbol: 'GOOD', buyDay: '20260601', buy: close, held: 5, lastClose: close, exitDay: null, exitPrice: null, reason: null, split: false });
    await day(store, SIGNAL_DAY, rows);
    expect(store.signals[0].result).toBe('ALREADY_HOLDING');
  });

  it('sells at the stop and records the price', async () => {
    const { store, close } = await bought();
    await day(store, NEXT[1], [flat('GOOD', close * 0.95, { l: close * 0.79 })]);
    expect(store.trades[0]).toMatchObject({ exitDay: NEXT[1], reason: 'STOP' });
    expect(store.trades[0].exitPrice).toBeCloseTo(close * 0.8);
  });

  it('halves the buy price on a 1:2 split and keeps the trade open', async () => {
    const { store, close } = await bought();
    await day(store, NEXT[1], [flat('GOOD', close / 2)]);
    expect(store.trades[0]).toMatchObject({ exitDay: null, split: true });
    expect(store.trades[0].buy).toBeCloseTo(close / 2);
  });

  it('follows a changed stock name', async () => {
    const { store, close } = await bought();
    await day(store, NEXT[1], [flat('NEWNAME', close)], [{ from: 'GOOD', to: 'NEWNAME', on: NEXT[1] }]);
    expect(store.trades[0]).toMatchObject({ symbol: 'NEWNAME', held: 2 });
    expect(store.series.has('GOOD')).toBe(false);
  });

  it('does not rename a stock that still trades under its old name', async () => {
    const { store, close } = await bought();
    await day(store, NEXT[1], [flat('GOOD', close)], [{ from: 'GOOD', to: 'NEWNAME', on: NEXT[4] }]);
    expect(store.series.has('GOOD')).toBe(true);
  });

  it('starts a history for a newly listed stock', async () => {
    const { store } = await bought();
    await day(store, NEXT[1], [flat('IPO', 100)]);
    expect(store.series.get('IPO')?.bars).toBe(1);
  });

  it('refuses a day that is not after the last processed one', async () => {
    const { store, rows } = ready();
    await day(store, SIGNAL_DAY, rows);
    await expect(day(store, SIGNAL_DAY, rows)).rejects.toThrow('already processed');
    expect(store.signals).toHaveLength(1);
  });

  it('uses new share counts from the day they arrive', async () => {
    const { store, rows } = ready();
    await processDay(store, { day: SIGNAL_DAY, rows, renames: [], shares: new Map([['GOOD', 1e7]]) });
    expect(store.signals).toEqual([]); // market cap now far below 2,000 crore
    expect(store.series.get('GOOD')?.shares).toBe(1e7);
  });
});
