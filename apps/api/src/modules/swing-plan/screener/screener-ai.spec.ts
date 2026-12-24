import { type Tried } from './backtest';
import { type AdviceInput, adviceTurn, readAdvice } from './screener-ai';
import { OWNER_RULE } from './trade';

const result = { trades: 30, won: 20, open: 2, total: 50_000, average: 1667, worst: -20_300, withoutBest2: 9000, older: 1500, newer: 1800, mostOpen: 9, noPrice: 0 };
const options: Tried[] = [{ id: 7, rule: OWNER_RULE, result }];
const good = { ruleId: 7, confidence: 95, why: 'w', verdict: 'v', differences: 'd', risks: 'r', suggestions: [{ change: 'c', why: 'x' }, { change: '' }, null] };
const now = new Date('2026-12-24T00:00:00Z');

it('takes only a tested exit, with the app\'s own numbers', () => {
  expect(readAdvice({ ...good, rule: { stop: 0.9 } }, options, now)).toMatchObject({ ruleId: 7, rule: OWNER_RULE, confidence: 70, suggestions: [{ change: 'c', why: 'x' }] });
});
it.each([[{ ...good, ruleId: 8 }], [{ ...good, ruleId: '7' }], [{ ...good, why: ' ' }], [null], ['text']])('refuses %j', (raw) => expect(() => readAdvice(raw, options, now)).toThrow());

it('gives the AI the whole picture', () => {
  const input: AdviceInput = {
    name: 'MY SCAN', rules: ['close > 5'], unchecked: ['roe > 10'], from: '20260501', to: '20261223', market: [{ day: '20261223', above: 30, total: 100 }], options, typical: 12_345,
    others: { average: 900, trades: 200 }, chartink: result, app: null, onlyChartink: [{ day: '20260601', symbol: 'LATE', why: 'results not out' }], onlyApp: [], disagree: [],
    paper: { closed: 3, won: 1, open: 2, total: -500 },
  };
  const text = adviceTurn(input);
  for (const part of ['MY SCAN', 'close > 5', 'roe > 10', '30%', 'id 7', 'stop 20%', '12345', 'average 900', 'LATE', '3 closed, 1 won', 'could not be made']) expect(text).toContain(part);
});
