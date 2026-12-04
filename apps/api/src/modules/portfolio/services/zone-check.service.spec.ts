import { zonePnlOf } from './zone-check.service';

const t = { entryPrice: 100, exitPrice: 90, pnl: -650, status: 'CLOSED' };
it('scales the trade result to the zone exit price', () => expect(zonePnlOf(t, 104)).toBe(260));
it('works for a short too', () => expect(zonePnlOf({ ...t, pnl: 650 }, 95)).toBe(325));
it('is the actual result when the rule never exited, and unknown while open', () => {
  expect(zonePnlOf(t, null)).toBe(-650);
  expect(zonePnlOf({ ...t, status: 'OPEN' }, 104)).toBeNull();
  expect(zonePnlOf({ ...t, exitPrice: 100, pnl: 0 }, 104)).toBeNull();
});
