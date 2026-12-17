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
