import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { SwingPlanRealTrade } from '../../services/swingPlan';
import { RealTradesTable } from './SwingPlanReal';

const trade: SwingPlanRealTrade = { id: 'a', symbol: 'ABC', buyDay: '20261218', qty: 48, sold: 0, buy: 415.4, paperBuy: 410, stop: 332.3, stopSet: true, price: 430, percent: 3.2, paperPercent: 4.6, profit: 641, exitDay: null, reason: null };
const html = (trades: SwingPlanRealTrade[]) => renderToStaticMarkup(<MemoryRouter><RealTradesTable trades={trades} /></MemoryRouter>);

describe('RealTradesTable', () => {
  it('shows the real and paper result side by side, with the difference in buy price', () => {
    const text = html([trade]);
    for (const part of ['ABC', '₹415.40', '₹410.00', '+1.3%', '+3.2%', '+4.6%', '+₹641', '₹332.30']) expect(text).toContain(part);
  });
  it('shouts when there is no stop, but not for a closed trade', () => {
    expect(html([{ ...trade, stopSet: false }])).toContain('NO STOP');
    expect(html([{ ...trade, stopSet: false, exitDay: '20270601', reason: 'DAY_120' }])).not.toContain('NO STOP');
  });
  it('works without a paper twin, and with no trades', () => {
    expect(html([{ ...trade, paperBuy: null, paperPercent: null }])).toContain('—');
    expect(html([])).toContain('No real trades yet');
  });
});
