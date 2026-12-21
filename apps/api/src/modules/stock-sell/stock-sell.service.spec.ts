import { soldToday, StockSellService } from './stock-sell.service';

const NOW = new Date('2026-12-21T08:00:00Z'); // Monday 13:30 IST
const held = { id: 'tracker-12345678', userId: 'me', symbol: 'GNA-EQ', token: '1', exchange: 'NSE', kind: 'HOLDING', status: 'OPEN', qty: 10, lastLtp: 486, updatedAt: NOW };

function setup(o: { tracker?: object; now?: Date; shares?: Map<string, number> | null; orders?: object[] | null; placed?: object; after?: object } = {}) {
  let sentTag = '';
  const place = jest.fn(async (_order: unknown, tag: string) => { sentTag = tag; return o.placed ?? { status: 'PLACED', orderId: 'O1' }; });
  const broker = {
    shares: jest.fn(async () => (o.shares === undefined ? new Map([['GNA', 10]]) : o.shares)),
    orders: jest.fn(async () => (sentTag ? [{ ordertag: sentTag, orderid: 'O1', status: 'complete', ...o.after }] : o.orders === undefined ? [] : o.orders)),
    placeAndFind: place,
  };
  const prisma = { tradeTracker: { findUnique: async () => ({ ...held, ...o.tracker }) }, instrument: { findFirst: async () => ({ tickSize: 5 }) } };
  const send = jest.fn(async () => true);
  const deps = { clock: { now: () => o.now ?? NOW, sleep: async () => undefined }, send, owner: () => 'me' };
  return { service: new StockSellService(prisma as never, broker as never, deps), place, send };
}

describe('StockSellService', () => {
  it('sells with a limit just under the last price and tells the owner', async () => {
    const { service, place, send } = setup();
    const r = await service.sell('me', held.id, 1);
    expect(r).toMatchObject({ status: 'SOLD', qty: 1, limitPrice: 483.55, orderId: 'O1' });
    expect(place.mock.calls[0][0]).toEqual({ tradingsymbol: 'GNA-EQ', token: '1', side: 'SELL', qty: 1, limitPrice: 483.55 });
    expect(place.mock.calls[0][1].length).toBeLessThanOrEqual(20);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('shows the refusal Angel One gives after accepting', async () => {
    const r = await setup({ after: { status: 'rejected', text: 'TPIN needed' } }).service.sell('me', held.id, 1);
    expect(r).toMatchObject({ status: 'REJECTED', message: 'TPIN needed' });
  });

  it('reports an order that is still waiting', async () => {
    expect((await setup({ after: { status: 'open' } }).service.sell('me', held.id, 1)).status).toBe('WAITING');
  });

  it('never sends a second order after an unclear answer', async () => {
    const { service, place } = setup({ placed: { status: 'UNCERTAIN', message: '{}' } });
    expect((await service.sell('me', held.id, 1)).status).toBe('UNCERTAIN');
    await expect(service.sell('me', held.id, 1)).rejects.toThrow('no clear answer');
    expect(place).toHaveBeenCalledTimes(1);
  });

  it('sends one order for two clicks at once', async () => {
    const { service, place } = setup();
    const r = await Promise.allSettled([service.sell('me', held.id, 10), service.sell('me', held.id, 10)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(place).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another user', {}, 'other', 1],
    ['a missing quantity', {}, 'me', undefined],
    ['part of a share', {}, 'me', 1.5],
    ['more than held', {}, 'me', 11],
    ["someone else's holding", { tracker: { userId: 'x' } }, 'me', 1],
    ['a position', { tracker: { kind: 'POSITION' } }, 'me', 1],
    ['an option', { tracker: { exchange: 'NFO' } }, 'me', 1],
    ['a sold holding', { tracker: { status: 'CLOSED' } }, 'me', 1],
    ['an old price', { tracker: { updatedAt: new Date(NOW.getTime() - 180_000) } }, 'me', 1],
    ['a closed market', { now: new Date('2026-12-21T10:30:00Z') }, 'me', 1],
    ['unread holdings', { shares: null }, 'me', 1],
    ['an unread order book', { orders: null }, 'me', 1],
    ['shares already in a sell order', { orders: [{ tradingsymbol: 'GNA-EQ', exchange: 'NSE', transactiontype: 'SELL', status: 'open', quantity: '10' }] }, 'me', 1],
  ])('refuses %s', async (_name, o, user, qty) => {
    const { service, place } = setup(o as never);
    await expect(service.sell(user, held.id, qty)).rejects.toThrow();
    expect(place).not.toHaveBeenCalled();
  });

  it('counts live sells in full and dead ones by what was filled', () => {
    const row = { tradingsymbol: 'GNA-EQ', exchange: 'NSE', transactiontype: 'SELL', quantity: '5' };
    expect(soldToday([{ ...row, status: 'open' }, { ...row, status: 'cancelled', filledshares: '2' }, { ...row, status: 'rejected' }, { ...row, transactiontype: 'BUY', status: 'complete' }, { ...row, tradingsymbol: 'ABC-EQ', status: 'open' }], 'GNA-EQ')).toBe(7);
  });
});
