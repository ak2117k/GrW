import type { DayBar } from '../domain/types';
import { allRules, cleanRule, otherStocks, ruleError, simulate, summarise, tryAll } from './backtest';
import { type ExitRule, OWNER_RULE } from './trade';

const D = Array.from({ length: 40 }, (_, i) => `2026${String(1 + Math.floor(i / 28)).padStart(2, '0')}${String(1 + (i % 28)).padStart(2, '0')}`);
const bars = (closes: number[]): DayBar[] => closes.map((c, i) => ({ d: D[i], o: c, h: c * 1.001, l: c * 0.999, c, avg: c, v: 1e6, rawV: 1e6 }));
const rule: ExitRule = { stop: 0.1, target: 0.2, maxDays: 30, lock: null, trail: null, buyBack: null };

describe('simulate', () => {
  it('buys at the signal close, never acts on that day, and sells by the rule', () => {
    const { trades } = simulate([{ day: D[1], symbol: 'A' }], new Map([['A', bars([50, 100, 110, 125, 60])]]), rule);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ first: 100, phase: 'DONE', legs: [{ why: 'TARGET', sellDay: D[3] }] });
  });
  it('does not buy a stock it still holds, and counts signals without a price', () => {
    const r = simulate([{ day: D[0], symbol: 'A' }, { day: D[1], symbol: 'A' }, { day: D[0], symbol: 'GONE' }], new Map([['A', bars([100, 101, 102])]]), rule);
    expect(r.trades).toHaveLength(1);
    expect(r.noPrice).toBe(1);
  });
  it('does not buy a stock locked at the upper limit', () => {
    const b = bars([100, 105]);
    b[0] = { ...b[0], h: 100, l: 100 };
    expect(simulate([{ day: D[0], symbol: 'A' }], new Map([['A', b]]), rule).trades).toHaveLength(0);
  });
});

it('summarise shows luck, halves and the money needed', () => {
  const prices = new Map([['A', bars([100, 130])], ['B', bars([100, 85])], ['C', bars([100, 101])]]);
  const s = summarise(simulate(['A', 'B', 'C'].map((symbol) => ({ day: D[0], symbol })), prices, rule));
  expect(s).toMatchObject({ trades: 3, won: 2, open: 1, mostOpen: 3, noPrice: 0 });
  expect(s.withoutBest2).toBeLessThan(0);
  expect(s.total).toBeGreaterThan(s.withoutBest2);
  expect(summarise({ trades: [], noPrice: 0 })).toMatchObject({ trades: 0, total: 0, average: 0 });
});

it('tries every exit once, all of them valid, and puts the steadiest first', async () => {
  expect(new Set(allRules().map((r) => JSON.stringify(r))).size).toBe(allRules().length);
  expect(allRules().map(ruleError).filter(Boolean)).toEqual([]);
  const { tried, best } = await tryAll([{ day: D[0], symbol: 'A' }], new Map([['A', bars([100, 104, 111, 112, 125])]]));
  expect(tried).toHaveLength(allRules().length);
  expect(Math.min(best[0].result.older, best[0].result.newer)).toBeGreaterThanOrEqual(Math.min(best[1].result.older, best[1].result.newer));
});

it('ranks by the weaker half, not by the total', async () => {
  // A: a huge late winner. B: a steady early one. An exit that earns only from A must not come first for its total.
  const up = (from: number, by: number) => Array.from({ length: 40 }, (_, i) => from * (1 + by * i));
  const { best } = await tryAll([{ day: D[0], symbol: 'LOSS' }, { day: D[1], symbol: 'WIN' }], new Map([['LOSS', bars([100, 112, 111, ...up(100, -0.004).slice(3)])], ['WIN', bars(up(100, 0.05))]]));
  const weak = best.map((t) => Math.min(t.result.older, t.result.newer));
  expect(weak).toEqual([...weak].sort((a, b) => b - a));
  expect(best[0].result.total).toBeLessThan(Math.max(...best.map((t) => t.result.total)));
});

it('compares with other stocks, never the signal itself', () => {
  const others = new Map([['A', bars([100, 200])], ['B', bars([100, 101])], ['C', bars([100, 101])]]);
  expect(otherStocks([{ day: D[0], symbol: 'A' }], others, rule)).toEqual({ average: 700, trades: 2 });
  expect(otherStocks([{ day: D[0], symbol: 'A' }], new Map(), rule)).toEqual({ average: 0, trades: 0 });
});

it.each([
  [{ stop: 0 }], [{ stop: 0.5 }], [{ target: 0 }], [{ maxDays: 1.5 }], [{ maxDays: 400 }], [{ lock: { at: 0.1, to: 0.2 } }], [{ trail: { from: 0.1, by: 0.9 } }],
  [{ buyBack: { at: 0.15, stop: 0.07 } }], [{ stop: '0.1' }],
])('refuses the rule %j', (bad) => expect(ruleError({ ...rule, ...bad })).toBeTruthy());
it('accepts good rules and drops unknown fields', () => {
  expect(ruleError(OWNER_RULE)).toBeNull();
  expect(ruleError(null)).toBeTruthy();
  expect(cleanRule({ ...rule, evil: 1 } as ExitRule)).toEqual(rule);
});
