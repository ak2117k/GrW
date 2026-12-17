import { SwingBroker } from './swing-broker';

const order = { tradingsymbol: 'ABC-EQ', token: '11', side: 'BUY' as const, qty: 48, limitPrice: 415.05 };
function setup(session: Record<string, unknown>, opts: { noSession?: boolean; instrument?: object | null; found?: object | null } = {}) {
  const provider = {
    withOwnerSession: jest.fn(async (_u: string, fn: (s: unknown) => Promise<unknown>, o?: { allowEphemeralLogin?: boolean }) => {
      expect(o?.allowEphemeralLogin).not.toBe(true);
      if (opts.noSession) throw new Error('no session');
      return fn(session);
    }),
  };
  const adapter = { resolveSymbolToken: async () => (opts.found === undefined ? { token: '11', tradingSymbol: 'ABC-EQ' } : opts.found) };
  const prisma = { instrument: { findFirst: async () => (opts.instrument === undefined ? { tickSize: 5 } : opts.instrument) } };
  return new SwingBroker(provider as never, adapter as never, prisma as never, { HUB_OWNER_USER_ID: 'owner' });
}
const yes = async () => null;

describe('SwingBroker', () => {
  it('sends a delivery limit order with the tag', async () => {
    const place = jest.fn(async () => ({ status: 'PLACED', orderId: 'A1', message: '' }));
    expect(await setup({ placeOrderClassified: place }).place(order, 'tag1', yes)).toMatchObject({ status: 'PLACED', orderId: 'A1' });
    expect(place).toHaveBeenCalledWith({ symbol: 'ABC-EQ', token: '11', exchange: 'NSE', side: 'BUY', orderType: 'LIMIT', positionType: 'DELIVERY', quantity: 48, price: 415.05 }, 'tag1');
  });
  it('does not send when the last check says no', async () => {
    const place = jest.fn();
    expect(await setup({ placeOrderClassified: place }).place(order, 't', async () => 'kill switch')).toEqual({ status: 'NOT_SENT', message: 'kill switch' });
    expect(place).not.toHaveBeenCalled();
  });
  it('knows a fault before sending from one after it', async () => {
    expect((await setup({}, { noSession: true }).place(order, 't', yes)).status).toBe('NOT_SENT');
    expect((await setup({ placeOrderClassified: async () => { throw new Error('cut off'); } }).place(order, 't', yes)).status).toBe('UNCERTAIN');
  });
  it.each<[unknown, number | null]>([[{ net: '250000.50' }, 250000.5], [{ net: '' }, null], [{ net: null }, null], [{}, null], [null, null], [{ net: 'x' }, null]])('reads free cash from %o', async (data, cash) =>
    expect(await setup({ getFunds: async () => data }).freeCash()).toBe(cash));
  it('gives null for cash and orders when Angel One cannot be reached', async () => {
    expect(await setup({}, { noSession: true }).freeCash()).toBeNull();
    expect(await setup({}, { noSession: true }).orders()).toBeNull();
    expect(await setup({ getOrderBookEnvelope: async () => ({}) }).orders()).toBeNull();
    expect(await setup({ getOrderBookEnvelope: async () => ({ status: true, data: null }) }).orders()).toEqual([]);
  });
  it('reads the price step in rupees', async () => expect(await setup({}).instrument('ABC')).toEqual({ token: '11', tradingsymbol: 'ABC-EQ', tick: 0.05 }));
  it('gives no instrument when the stock or its price step is unknown', async () => {
    expect(await setup({}, { found: null }).instrument('ABC')).toBeNull();
    expect(await setup({}, { instrument: null }).instrument('ABC')).toBeNull();
  });
});

describe('SwingBroker stops', () => {
  it('sends a one-day stop order when asked for one', async () => {
    const place = jest.fn(async () => ({ status: 'PLACED', orderId: 'A1', message: '' }));
    await setup({ placeOrderClassified: place }).place({ ...order, side: 'SELL', limitPrice: 325.65, trigger: 332.3 }, 't', yes);
    expect(place).toHaveBeenCalledWith(expect.objectContaining({ side: 'SELL', orderType: 'STOPLOSS', variety: 'STOPLOSS', price: 325.65, triggerPrice: 332.3 }), 't');
  });
  it('tells a refused long stop from one that may exist', async () => {
    const stop = { tradingsymbol: 'ABC-EQ', token: '11', qty: 48, trigger: 332.3, limit: 325.65 };
    expect((await setup({}, { noSession: true }).createStop(stop)).status).toBe('NOT_SENT');
    expect((await setup({ createGtt: async () => { throw new Error('cut off'); } }).createStop(stop)).status).toBe('UNCERTAIN');
    expect(await setup({ createGtt: async () => ({ status: 'PLACED', orderId: '7' }) }).createStop(stop)).toMatchObject({ status: 'PLACED', orderId: '7' });
  });
  it.each<[unknown, string]>([
    [{ status: true, data: { status: 'NEW', qty: '48' } }, 'ACTIVE'],
    [{ status: true, data: { status: 'ACTIVE', qty: 48 } }, 'ACTIVE'],
    [{ status: true, data: { status: 'CANCELLED' } }, 'GONE'],
    [{ status: true, data: { status: 'EXPIRED' } }, 'GONE'],
    [{ status: true, data: { status: 'SENTTOEXCHANGE' } }, 'FIRED'],
    [{ status: true, data: { status: 'SOMETHING ELSE' } }, 'UNKNOWN'],
    [{ status: true, data: null }, 'UNKNOWN'],
    [{ status: false, message: 'x' }, 'UNKNOWN'],
    [{}, 'UNKNOWN'],
  ])('reads the stop %j as %s', async (answer, state) => expect((await setup({ getGttEnvelope: async () => answer }).stopState('7')).state).toBe(state));
  it('finds a stop on every page of the list, by stock, side, count and price', async () => {
    const rule = { id: 9, symboltoken: '11', transactiontype: 'SELL', qty: 48, triggerprice: '332.30' };
    const other = { ...rule, id: 1, qty: 47 };
    const pages = [Array(10).fill(other), [other, rule]];
    const list = jest.fn(async (p: number) => ({ status: true, data: pages[p - 1] ?? [] }));
    expect(await setup({ listGttEnvelope: list }).findStop('11', 48, 332.3)).toBe('9');
    expect(await setup({ listGttEnvelope: list }).findStop('11', 50, 332.3)).toBeNull();
    expect(await setup({ listGttEnvelope: async () => ({}) }).findStop('11', 48, 332.3)).toBeUndefined();
  });
  it('counts shares from holdings, undelivered ones and today’s buys, or says it does not know', async () => {
    const holdings = { status: true, data: { holdings: [{ tradingsymbol: 'ABC-EQ', exchange: 'NSE', quantity: 10, realisedquantity: 10, t1quantity: 48 }, { tradingsymbol: 'XYZ', exchange: 'BSE', quantity: 5 }] } };
    const positions = { status: true, data: [{ tradingsymbol: 'XYZ-BE', exchange: 'NSE', netqty: '7' }, { tradingsymbol: 'ABC-EQ', exchange: 'NSE', netqty: '-3' }, { tradingsymbol: 'XYZ', exchange: 'NFO', netqty: '75' }] };
    const read = (h: unknown, p: unknown) => setup({ getHoldingsEnvelope: async () => h, getPositionsEnvelope: async () => p }).shares();
    expect(await read(holdings, positions)).toEqual(new Map([['ABC', 58], ['XYZ', 12]]));
    expect(await read({}, positions)).toBeNull();
    expect(await read(holdings, {})).toBeNull();
  });
});
