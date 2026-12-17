import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { SwingPlanOverview } from '../../services/swingPlan';
import { SwingPlanView } from './SwingPlanPage';

const open = { id: 'a', symbol: 'ABC', buyDay: '20261201', buy: 415, stop: 332, price: 441.2, held: 12, profit: 6013, exitDay: null, reason: null, split: false };
const closed = { ...open, id: 'b', symbol: 'PQR', exitDay: '20261216', reason: 'STOP' as const, profit: -20300 };
const data: SwingPlanOverview = {
  on: true,
  last: { day: '20261216', above: 593, total: 1319, processedAt: '2026-12-16T13:05:00Z' },
  killSwitch: false,
  strong: false,
  stale: false,
  today: [{ id: 's', day: '20261216', symbol: 'STYLEBAAZA', close: 719, result: 'WEAK_MARKET' }],
  skipped: [{ id: 'k', day: '20261215', symbol: 'RKFORGE', close: 913.7, result: 'WEAK_MARKET' }],
  trades: [open, closed],
};
const html = (over: Partial<SwingPlanOverview> = {}, tab?: 'today' | 'open' | 'closed' | 'skipped') =>
  renderToStaticMarkup(<MemoryRouter><SwingPlanView data={{ ...data, ...over }} initialTab={tab} /></MemoryRouter>);

describe('SwingPlanView', () => {
  it('shows the market strength and the decision', () => {
    expect(html()).toContain('45%');
    expect(html()).toContain('DON&#x27;T BUY');
    expect(html({ strong: true })).toContain('BUY allowed');
  });
  it('adds up profit and the money needed for open trades', () => {
    expect(html()).toContain('−₹14,287');
    expect(html()).toContain('₹1,00,000');
  });
  it('shows each tab', () => {
    expect(html({}, 'today')).toContain('STYLEBAAZA');
    expect(html({}, 'open')).toContain('12/120');
    expect(html({}, 'closed')).toContain('PQR');
    expect(html({}, 'skipped')).toContain('RKFORGE');
  });
  it('warns when the data is old', () => {
    expect(html()).not.toContain('The data is old');
    expect(html({ stale: true })).toContain('The data is old');
  });
  it('says it is too early to judge until 30 trades have closed', () => {
    expect(html()).toContain('Too early to judge');
    expect(html({ trades: Array.from({ length: 30 }, (_, i) => ({ ...closed, id: String(i) })) })).not.toContain('Too early to judge');
  });
  it('says do not buy while the kill switch is on', () => {
    const text = html({ killSwitch: true, strong: true, today: [{ ...data.today[0], result: 'BUY' }] });
    expect(text).toContain('The kill switch is on');
    expect(text).not.toMatch(/BUY allowed|Buy at/);
  });
  it('has a Settings tab', () => expect(html()).toContain('>Settings<'));
  it('says so when the plan is off', () => expect(html({ on: false })).toContain('switched off'));
});
