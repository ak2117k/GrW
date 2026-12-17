import { FakeLiveRepo } from './testing/fake-live';
import { LiveSettingsService } from './live-settings.service';
import { type Placement, SwingBroker } from './swing-broker';
import { SwingOrderService } from './swing-order.service';

const at = (time: string) => new Date(`2026-12-18T${time}+05:30`); // Friday; the signal is from Thursday

function setup(opts: { env?: Record<string, string | undefined>; time?: string; allowed?: boolean; verdict?: string; ltp?: number; series?: string; cash?: number | null; answer?: Placement } = {}) {
  const repo = new FakeLiveRepo();
  const clock = { at: at(opts.time ?? '09:16:10'), now: () => new Date(clock.at), sleep: async (ms: number) => { clock.at = new Date(clock.at.getTime() + ms); } };
  repo.now = clock.now;
  const sent: string[] = [];
  const state = { allowed: opts.allowed ?? true, book: [] as unknown[] | null, answer: opts.answer ?? ({ status: 'PLACED', orderId: 'A1' } as Placement) };
  const broker = {
    freeCash: jest.fn(async () => (opts.cash === undefined ? 5_00_000 : opts.cash)),
    instrument: jest.fn(async () => ({ token: '11', tradingsymbol: `ABC-${opts.series ?? 'EQ'}`, tick: 0.05 })),
    place: jest.fn(async (_o: unknown, _tag: string, lastCheck: () => Promise<string | null>): Promise<Placement> => {
      const no = await lastCheck();
      return no ? { status: 'NOT_SENT', message: no } : state.answer;
    }),
    orders: jest.fn(async () => state.book),
    cancel: jest.fn(async () => undefined),
    placeAndFind: SwingBroker.prototype.placeAndFind,
  };
  const stops = { ensureStop: jest.fn(async (id: string) => { Object.assign(repo.trades.find((x) => x.id === id)!, { stopId: 'G1', stopOk: true }); return 'ACTIVE'; }) };
  const env = { SWING_PLAN: 'paper', SWING_PLAN_LIVE_ALLOWED: 'true', LIVE_TRADING_ENABLED: 'true', ...opts.env };
  const opens = { check: jest.fn(async () => [{ id: 'sig1', symbol: 'ABC', close: 412.5, open: 415, ltp: opts.ltp ?? 413, verdict: opts.verdict ?? 'BUY' }]) };
  const make = () => new SwingOrderService(repo as never, new LiveSettingsService(repo as never, env), opens as never, broker as unknown as SwingBroker, stops as never, {} as never, env, { send: async (_k, t) => { sent.push(t); return true; }, entryAllowed: async () => state.allowed }, clock);
  return { repo, clock, broker, stops, opens, state, sent, make, service: make() };
}
const row = (tag: string, over: Record<string, unknown> = {}) => ({ orderid: 'A1', ordertag: tag, status: 'complete', averageprice: '415.40', filledshares: '48', ...over });

describe('SwingOrderService.buy', () => {
  it('saves the order first, then sends one limit buy at up to 0.5% above the price', async () => {
    const t = setup();
    t.broker.place.mockImplementation(async (o, tag) => {
      expect(t.repo.orders).toHaveLength(1);
      expect(o).toEqual({ tradingsymbol: 'ABC-EQ', token: '11', side: 'BUY', qty: 48, limitPrice: 415.05 });
      expect(tag.length).toBeLessThanOrEqual(20);
      return { status: 'PLACED', orderId: 'A1' };
    });
    expect(await t.service.buy('sig1', 'BUTTON')).toMatchObject({ result: 'PLACED' });
    expect(t.repo.orders[0]).toMatchObject({ key: expect.stringContaining('20261217:ABC'), via: 'BUTTON', qty: 48, settings: { perTrade: 20000 } });
  });

  it('never sends twice: double tap, or a tap after a restart', async () => {
    const t = setup();
    const both = await Promise.all([t.service.buy('sig1', 'BUTTON'), t.service.buy('sig1', 'BUTTON')]);
    expect(both.map((r) => r.result).sort()).toEqual(['DUPLICATE', 'PLACED']);
    expect((await t.make().buy('sig1', 'AUTO')).result).not.toBe('PLACED');
    expect(t.broker.place).toHaveBeenCalledTimes(1);
  });

  it('does not count two buys against the same free limit', async () => {
    const t = setup();
    t.repo.saved = { mode: 'BUTTON', paused: false, perTrade: 20000, maxTotal: 500000, maxPerDay: 1, keepFree: 0, dailyLoss: 10000 };
    t.repo.signals.push({ ...t.repo.signals[0], id: 'sig2', symbol: 'XYZ' });
    const both = await Promise.all([t.service.buy('sig1', 'BUTTON'), t.service.buy('sig2', 'BUTTON')]);
    expect(both.map((r) => r.result)).toEqual(['PLACED', 'BLOCKED']);
  });

  it.each<[string, Parameters<typeof setup>[0], ((t: ReturnType<typeof setup>) => void) | undefined]>([
    ['the server lock is on', { env: { SWING_PLAN_LIVE_ALLOWED: undefined } }, undefined],
    ['live trading is off for the whole app', { env: { LIVE_TRADING_ENABLED: 'false' } }, undefined],
    ['the plan is off', { env: { SWING_PLAN: 'off' } }, undefined],
    ['real buying is Off', {}, (t) => { t.repo.saved = null; }],
    ['buying is paused', {}, (t) => { Object.assign(t.repo.saved!, { paused: true }); }],
    ['the settings cannot be read', {}, (t) => { t.repo.saved = new Error('db down'); }],
    ['the kill switch is on', { allowed: false }, undefined],
    ['the market has not opened', { time: '09:14:59' }, undefined],
    ['it is 15:00', { time: '15:00:00' }, undefined],
    ['the stock opened too low', { verdict: 'SKIP' }, undefined],
    ['the opening price is unknown', { verdict: 'UNKNOWN' }, undefined],
    ['the stock is in series BE', { series: 'BE' }, undefined],
    ['the free cash is unknown', { cash: null }, undefined],
    ['the cash is needed for other trading', { cash: 1_10_000 }, undefined],
    ['one share costs more than the money per trade', { ltp: 20001 }, undefined],
    ['the owner tapped Skip', {}, (t) => { t.repo.signals[0].choice = 'SKIP'; }],
    ['the signal is finished', {}, (t) => { t.repo.signals[0].settled = true; }],
    ['the signal was not a buy', {}, (t) => { t.repo.signals[0].result = 'WEAK_MARKET'; }],
    ['the stock is already held for real', {}, (t) => { t.repo.trades.push({ id: 'old', symbol: 'ABC', qty: 1, buy: 1, sold: 0, exitDay: null } as never); }],
    ['a bought stock has no stop', {}, (t) => { t.repo.trades.push({ id: 'old', symbol: 'XYZ', qty: 1, buy: 1, sold: 0, stopId: null, exitDay: null } as never); }],
    ['a stop could not be confirmed', {}, (t) => { t.repo.trades.push({ id: 'old', symbol: 'XYZ', qty: 1, buy: 1, sold: 0, stopId: 'G1', stopOk: false, exitDay: null } as never); }],
    ['nobody knows whether an older buy went through', {}, (t) => { t.repo.orders.push({ id: 'x', key: 'old', symbol: 'XYZ', side: 'BUY', status: 'PLACED', day: '20261217', qty: 1, limitPrice: 1, createdAt: at('09:00:00') } as never); }],
    ['a stop is unclear', {}, (t) => { t.repo.trades.push({ id: 'old', symbol: 'XYZ', qty: 1, buy: 1, sold: 0, stopId: '?', exitDay: null } as never); }],
    ['an older order on the stock is unclear', {}, (t) => { t.repo.orders.push({ id: 'x', key: 'old', symbol: 'ABC', side: 'BUY', status: 'UNCERTAIN', day: '20261210', qty: 1, limitPrice: 1, createdAt: at('09:00:00') } as never); }],
  ])('sends nothing when %s', async (_n, opts, change) => {
    const t = setup(opts);
    change?.(t);
    expect(await t.service.buy('sig1', 'BUTTON')).toMatchObject({ result: 'BLOCKED', text: expect.stringMatching(/\w/) });
    expect(t.broker.place).not.toHaveBeenCalled();
    expect(t.repo.orders.filter((o) => o.signalId === 'sig1')).toEqual([]);
  });

  it('sends nothing on a holiday', async () => {
    const t = setup();
    t.clock.at = new Date('2026-12-25T10:00:00+05:30');
    expect((await t.service.buy('sig1', 'BUTTON')).result).toBe('BLOCKED');
  });
  it('buys automatically only when set to Automatic', async () => {
    const t = setup();
    expect((await t.service.buy('sig1', 'AUTO')).result).toBe('BLOCKED');
    t.repo.saved = { ...(t.repo.saved as object), mode: 'AUTO' } as never;
    expect((await t.service.buy('sig1', 'AUTO')).result).toBe('PLACED');
  });
  it('uses a setting changed since the evening', async () => {
    const t = setup();
    Object.assign(t.repo.saved!, { perTrade: 5000 });
    await t.service.buy('sig1', 'BUTTON');
    expect(t.repo.orders[0].qty).toBe(12);
  });
  it('stops when the kill switch comes on between the check and the sending', async () => {
    const t = setup();
    t.broker.freeCash.mockImplementation(async () => 5_00_000);
    const claim = t.repo.claim.bind(t.repo);
    t.repo.claim = async (o) => { t.state.allowed = false; return claim(o); };
    expect((await t.service.buy('sig1', 'BUTTON')).result).toBe('BLOCKED');
    expect(t.repo.orders[0].status).toBe('FAILED');
  });
  it.each<[string, (t: ReturnType<typeof setup>) => void]>([
    ['Skip', (t) => { t.repo.signals[0].choice = 'SKIP'; }],
    ['Pause', (t) => { Object.assign(t.repo.saved!, { paused: true }); }],
    ['Off', (t) => { Object.assign(t.repo.saved!, { mode: 'OFF' }); }],
  ])('stops when the owner chooses %s between the check and the sending', async (_n, change) => {
    const t = setup();
    const claim = t.repo.claim.bind(t.repo);
    t.repo.claim = async (o) => { change(t); return claim(o); };
    expect((await t.service.buy('sig1', 'BUTTON')).result).toBe('BLOCKED');
    expect(t.repo.orders[0].status).toBe('FAILED');
  });
  it('says why Angel One refused', async () => {
    const t = setup({ answer: { status: 'REJECTED', message: 'RMS: blocked' } });
    expect(await t.service.buy('sig1', 'BUTTON')).toMatchObject({ result: 'REJECTED', text: expect.stringContaining('RMS: blocked') });
    expect(t.repo.orders[0].status).toBe('REJECTED');
  });

  describe('when the answer is unclear', () => {
    const unclear = { answer: { status: 'UNCERTAIN', message: '{}' } as Placement };
    it('finds the order by its tag', async () => {
      const t = setup(unclear);
      t.broker.orders.mockImplementation(async () => [row(t.repo.orders[0].tag, { status: 'open', filledshares: '0' })]);
      expect((await t.service.buy('sig1', 'BUTTON')).result).toBe('PLACED');
      expect(t.repo.orders[0].brokerOrderId).toBe('A1');
    });
    it.each([['the order book is empty', []], ['the order book does not answer', null]])('never sends again when %s, and tells the owner to check', async (_n, book) => {
      const t = setup(unclear);
      t.state.book = book;
      const r = await t.service.buy('sig1', 'BUTTON');
      expect(r).toMatchObject({ result: 'UNCERTAIN', text: expect.stringContaining('Check the Angel One app') });
      expect(t.repo.orders[0].status).toBe('UNCERTAIN');
      expect(t.broker.place).toHaveBeenCalledTimes(1);
    });
  });
});

describe('SwingOrderService.follow', () => {
  async function placed(over: Parameters<typeof setup>[0] = {}) {
    const t = setup(over);
    t.state.book = null; // Angel One gives no order book until the test says so
    await t.service.buy('sig1', 'BUTTON');
    await t.service.follow();
    t.sent.length = 0;
    t.broker.cancel.mockClear();
    t.repo.orders[0].createdAt = t.clock.now();
    return t;
  }
  it('opens the real trade with its stop when the order is filled, once', async () => {
    const t = await placed();
    t.state.book = [row(t.repo.orders[0].tag)];
    await t.service.follow();
    await t.service.follow();
    expect(t.repo.trades).toEqual([expect.objectContaining({ id: 'sig1', qty: 48, buy: 415.4, stopPrice: 332.3, buyDay: '20261218' })]);
    expect(t.stops.ensureStop).toHaveBeenCalledWith('sig1');
    expect(t.sent).toEqual([expect.stringContaining('BOUGHT 48 ABC at Rs 415.40. Stop set at Rs 332.30.')]);
  });
  it('cancels the rest after 2 minutes and keeps the shares already bought', async () => {
    const t = await placed();
    const { tag } = t.repo.orders[0];
    t.state.book = [row(tag, { status: 'open', filledshares: '20' })];
    t.broker.cancel.mockImplementation(async () => {
      expect(t.clock.now().getTime() - t.repo.orders[0].createdAt.getTime()).toBeGreaterThanOrEqual(120_000);
      t.state.book = [row(tag, { status: 'cancelled', filledshares: '20' })];
    });
    await t.service.follow();
    expect(t.broker.cancel).toHaveBeenCalledWith('A1');
    expect(t.repo.orders[0]).toMatchObject({ status: 'PARTIAL', fillQty: 20 });
    expect(t.repo.trades[0].qty).toBe(20);
  });
  it.each([['rejected', 'REJECTED'], ['cancelled', 'CANCELLED']])('opens no trade when the order is %s without a fill', async (status, saved) => {
    const t = await placed();
    t.state.book = [row(t.repo.orders[0].tag, { status, filledshares: '0', text: 'why' })];
    await t.service.follow();
    expect(t.repo.orders[0].status).toBe(saved);
    expect(t.repo.trades).toEqual([]);
    expect(t.sent).toHaveLength(1);
  });
  it('picks up an order left behind by a restart, without sending it again', async () => {
    const t = await placed();
    Object.assign(t.repo.orders[0], { status: 'CLAIMED', brokerOrderId: null });
    t.broker.place.mockClear();
    t.state.book = [row(t.repo.orders[0].tag)];
    await t.make().follow();
    expect(t.repo.trades).toHaveLength(1);
    expect(t.broker.place).not.toHaveBeenCalled();
  });
  it('gives up on an order that is still not in the order book after the market closes', async () => {
    const t = await placed();
    Object.assign(t.repo.orders[0], { status: 'UNCERTAIN', brokerOrderId: null });
    t.state.book = [];
    await t.service.follow();
    expect(t.repo.orders[0].status).toBe('UNCERTAIN');
    t.clock.at = at('15:40:00');
    await t.service.follow();
    expect(t.repo.orders[0].status).toBe('CANCELLED');
  });
  it('never decides about an order from an earlier day: today’s order book cannot show it', async () => {
    const t = await placed();
    t.clock.at = new Date('2026-12-21T15:40:00+05:30');
    t.state.book = [];
    await t.service.follow();
    expect(t.repo.orders[0].status).toBe('PLACED');
  });
});
