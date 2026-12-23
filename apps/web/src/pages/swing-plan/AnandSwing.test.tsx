import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { AnandSwingOverview, AnandSwingTrade } from '../../services/swingPlan';
import { AnandSwingView } from './AnandSwing';

const trade: AnandSwingTrade = { id: 'a', symbol: 'ABC', buyDay: '20261223', buy: 100, price: 105, days: 3, state: 'HOLDING', stop: 80, buyBackAt: null, boughtBack: false, keptIn: 0, closedDay: null, profit: 4700 };
const html = (d: Partial<AnandSwingOverview>) => renderToStaticMarkup(<MemoryRouter><AnandSwingView data={{ on: true, scans: [], trades: [], ...d }} /></MemoryRouter>);

describe('AnandSwingView', () => {
  it('says what each trade is doing', () => {
    const text = html({
      trades: [trade, { ...trade, id: 'b', state: 'WAITING', stop: null, buyBackAt: 115, keptIn: 9700 }, { ...trade, id: 'c', state: 'CLOSED', stop: null, closedDay: '20270104', profit: -20300 }],
    });
    for (const part of ['Stop ₹80.00', 'Buys back at ₹115.00', '₹9,700', 'Closed 4 Jan 2027', '−₹20,300', '3/180']) expect(text).toContain(part);
  });
  it('shows why a signal was not bought, and stocks that could not be checked', () => {
    const text = html({ scans: [{ day: '20261223', checked: 60, unread: 2, picks: [{ symbol: 'TBZ', price: 165, result: 'LOW_CAP', macdRules: false }] }] });
    for (const part of ['TBZ', '₹1,500 crore', 'Fail', '2 could not be checked']) expect(text).toContain(part);
  });
  it('works switched off and empty', () => expect(html({ on: false })).toContain('switched off'));
});
