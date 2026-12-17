import type { SwingPlanRealTrade } from '@prisma/client';
import { FakeBroker } from './testing/fake-broker';
import { FakeLiveRepo } from './testing/fake-live';
import { LiveSettingsService } from './live-settings.service';
import { SwingOrderService } from './swing-order.service';
import { SwingStopService } from './swing-stop.service';

const at = (time: string, day = '2026-12-18') => new Date(`${day}T${time}+05:30`);
const trade = (over: Partial<SwingPlanRealTrade> = {}) => ({ id: 'sig1', version: 'v', symbol: 'ABC', tradingsymbol: 'ABC-EQ', token: '11', tick: 0.05, buyDay: '20261201', qty: 48, buy: 415.4, sold: 0, soldValue: 0, stopId: null, stopPrice: 332.3, stopOk: false, killSale: false, fallFactor: 1, exitDay: null, reason: null, ...over }) as SwingPlanRealTrade;

/** The real order and stop services over an Angel One account in memory. The plan has 48 ABC with a stop. */
async function setup(time = '15:15:00') {
  const repo = new FakeLiveRepo();
  repo.trades.push(trade());
  const broker = new FakeBroker();
  broker.held = new Map([['ABC', 148]]); // 100 of them are the owner's own
  const clock = { at: at(time), now: () => new Date(clock.at), sleep: async (ms: number) => { clock.at = new Date(clock.at.getTime() + ms); } };
  repo.now = clock.now;
  const sent: string[] = [];
  const state = { allowed: true, ltp: 500 };
  const deps = { send: async (_k: string, t: string) => { sent.push(t); return true; }, entryAllowed: async () => state.allowed };
  const prices = { quotes: async () => new Map(state.ltp ? [['ABC', { open: 500, ltp: state.ltp, prevClose: 500, volume: 9 }]] : []) };
  const env = { SWING_PLAN: 'paper' }; // selling does not need the buy lock to be open
  const stops = new SwingStopService(repo as never, broker as never, prices as never, deps, clock);
  const restarted = () => new SwingOrderService(repo as never, new LiveSettingsService(repo as never, env), {} as never, broker as never, stops, prices as never, env, deps, clock);
  const orders = restarted();
  await stops.ensureStop('sig1');
  const sells = () => broker.sent.filter((o) => o.side === 'SELL');
  /** Lets the order book be read once, then stops the waiting loop. */
  const fill = (over: object) => { const place = broker.place.bind(broker); broker.place = async (...a) => { const r = await place(...a); broker.fill('SELL', over as never); return r; }; };
  return { repo, broker, clock, sent, state, stops, orders, restarted, sells, fill, t: repo.trades[0] };
}

describe('SwingOrderService.sell', () => {
  it('cancels the stop, then sells only the shares the plan bought, 1% below the price at worst', async () => {
    const t = await setup();
    t.fill({ status: 'complete', filledshares: 48, averageprice: 499 });
    const place = t.broker.place;
    t.broker.place = async (...a) => { expect(t.broker.active()).toEqual([]); return place(...a); };
    expect(await t.orders.sell('sig1', 'DAY_120')).toMatchObject({ result: 'PLACED' });
    await t.orders.follow();
    expect(t.sells()).toEqual([expect.objectContaining({ qty: 48, limitPrice: 495 })]);
    expect(t.t).toMatchObject({ sold: 48, exitDay: '20261218', reason: 'DAY_120', stopId: null });
    expect(t.sent).toEqual([expect.stringMatching(/SOLD 48 ABC at Rs 499.00 \(day 120\)[\s\S]*\+Rs 4,013/)]);
  });
  it('never sells more than the shares that are left', async () => {
    const t = await setup();
    t.t.sold = 8;
    await t.orders.sell('sig1', 'OWNER');
    expect(t.sells()[0].qty).toBe(40);
  });
  it('sells fewer when the account holds fewer', async () => {
    const t = await setup();
    t.broker.held = new Map([['ABC', 30]]);
    await t.orders.sell('sig1', 'OWNER');
    expect(t.sells()[0].qty).toBe(30);
  });
  it.each<[string, string, (t: Awaited<ReturnType<typeof setup>>) => void]>([
    ['the stop cannot be cancelled', '15:15:00', (t) => { t.broker.cancels = false; }],
    ['the stop has been used and its sale is not found', '15:15:00', (t) => { t.broker.rules[0].state = 'FIRED'; }],
    ['the market is closed', '15:30:00', () => undefined],
    ['there is no price', '15:15:00', (t) => { t.state.ltp = 0; }],
    ['the trade is closed', '15:15:00', (t) => { t.t.exitDay = '20261217'; }],
    ['the account has no such shares', '15:15:00', (t) => { t.broker.held = new Map(); }],
  ])('sends nothing when %s', async (_n, time, change) => {
    const t = await setup(time);
    change(t);
    expect((await t.orders.sell('sig1', 'DAY_120')).result).toBe('BLOCKED');
    expect(t.sells()).toEqual([]);
  });
  describe('when the price fell past the stop and its sale is waiting', () => {
    it('cancels that sale and sells the rest at today’s price', async () => {
      const t = await setup('11:00:00');
      t.state.ltp = 300;
      t.broker.fire({ filledshares: 20, averageprice: 326 });
      expect((await t.orders.sell('sig1', 'OWNER')).result).toBe('PLACED');
      expect(t.broker.book[0].status).toBe('cancelled');
      expect(t.sells()).toEqual([expect.objectContaining({ qty: 28, limitPrice: 297 })]);
    });
    it('sends nothing when the stop sold everything after all', async () => {
      const t = await setup('11:00:00');
      t.broker.fire({ status: 'complete', filledshares: 48, averageprice: 326 });
      expect((await t.orders.sell('sig1', 'OWNER')).result).toBe('BLOCKED');
      expect(t.sells()).toEqual([]);
      expect(t.t).toMatchObject({ sold: 48, reason: 'STOP' });
    });
    it('the kill switch sells it too', async () => {
      const t = await setup('11:00:00');
      t.broker.fire();
      expect(await t.orders.sellAll()).toEqual({ attempted: 1, sent: 1 });
    });
  });
  it('gives up a sale that never reached Angel One after 3 minutes, and sets the stop again', async () => {
    const t = await setup('11:00:00');
    const place = t.broker.place;
    t.broker.place = async () => { throw new Error('the process died'); };
    await expect(t.orders.sell('sig1', 'OWNER')).rejects.toThrow('died');
    t.broker.place = place;
    expect(t.broker.active()).toEqual([]);
    await t.orders.follow();
    expect(t.repo.orders.map((o) => o.status)).toEqual(['CANCELLED']);
    expect(t.broker.active()).toHaveLength(1);
    expect(t.sent[0]).toMatch(/was not sold[\s\S]*Stop set/);
  });
  it('sends one order when asked twice', async () => {
    const t = await setup();
    const both = await Promise.all([t.orders.sell('sig1', 'OWNER'), t.orders.sell('sig1', 'KILL_SWITCH')]);
    expect(both.map((r) => r.result).sort()).toEqual(['BLOCKED', 'PLACED']);
    expect(t.sells()).toHaveLength(1);
  });
  it('puts the stop back when Angel One refuses the sale', async () => {
    const t = await setup();
    t.broker.orderAnswer = 'REFUSE';
    expect(await t.orders.sell('sig1', 'OWNER')).toMatchObject({ result: 'REJECTED', text: expect.stringContaining('RMS: blocked') });
    expect(t.broker.active()).toHaveLength(1);
  });
  it('puts no stop back while an unclear sale may exist', async () => {
    const t = await setup();
    t.broker.orderAnswer = 'UNCLEAR';
    expect((await t.orders.sell('sig1', 'OWNER')).result).toBe('UNCERTAIN');
    await t.stops.ensureStop('sig1');
    expect(t.broker.active()).toEqual([]);
  });

  it('day 120: waits until 15:25, then cancels and puts the stop back', async () => {
    const t = await setup();
    await t.orders.sell('sig1', 'DAY_120');
    await t.orders.follow();
    t.clock.at = at('15:24:30');
    await t.orders.follow();
    expect(t.t.sold).toBe(0);
    t.clock.at = at('15:25:00');
    await t.orders.follow();
    expect(t.repo.orders.find((o) => o.side === 'SELL')!.status).toBe('CANCELLED');
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 48 })]);
    expect(t.sent[0]).toMatch(/not sold[\s\S]*Stop set at Rs 332.30/);
  });
  it('can try again after a sale that failed', async () => {
    const t = await setup('11:00:00');
    await t.orders.sell('sig1', 'OWNER');
    await t.orders.follow();
    expect((await t.orders.sell('sig1', 'OWNER')).result).toBe('PLACED');
  });
  it('keeps a part sale and protects the rest', async () => {
    const t = await setup('11:00:00');
    t.fill({ status: 'cancelled', filledshares: 20, averageprice: 499 });
    await t.orders.sell('sig1', 'OWNER');
    await t.orders.follow();
    expect(t.t).toMatchObject({ sold: 20, exitDay: null });
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 28 })]);
  });
  it('records a sale by a one-day stop, and never cancels that stop for being slow', async () => {
    const t = await setup('11:00:00');
    await t.stops.removeStop('sig1');
    t.broker.stops = 'REFUSE';
    await t.stops.ensureStop('sig1');
    t.clock.at = at('12:00:00');
    await t.orders.follow();
    expect(t.broker.book[0].status).toBe('open');
    t.broker.fill('SELL', { status: 'complete', filledshares: 48, averageprice: 331 });
    await t.orders.follow();
    expect(t.t).toMatchObject({ sold: 48, reason: 'STOP' });
  });
  it('is quiet when a one-day stop ends with the day', async () => {
    const t = await setup('11:00:00');
    await t.stops.removeStop('sig1');
    t.broker.stops = 'REFUSE';
    await t.stops.ensureStop('sig1');
    t.broker.fill('SELL', { status: 'cancelled' });
    t.broker.stops = 'OK';
    await t.orders.follow();
    expect(t.sent).toEqual([]);
    expect(t.broker.active()).toHaveLength(1);
  });
});

describe('SwingOrderService.sellAll (kill switch)', () => {
  it('cancels unfilled buys and sells the plan’s shares', async () => {
    const t = await setup('11:00:00');
    t.state.allowed = false;
    t.broker.book.push({ orderid: 'B1', ordertag: 'swsig2', status: 'open', transactiontype: 'BUY', filledshares: 0 });
    t.repo.orders.push({ id: 'b', key: 'b', signalId: 'sig2', symbol: 'XYZ', side: 'BUY', via: 'BUTTON', status: 'PLACED', brokerOrderId: 'B1', tag: 'swsig2', day: '20261218', qty: 10, tick: 0.05, limitPrice: 100, createdAt: t.clock.now() } as never);
    expect(await t.orders.sellAll()).toEqual({ attempted: 1, sent: 1 });
    expect(t.broker.book.find((r) => r.orderid === 'B1')!.status).toBe('cancelled');
    expect(t.sells()).toEqual([expect.objectContaining({ qty: 48 })]);
    expect(t.repo.orders.find((o) => o.side === 'SELL')!.via).toBe('KILL_SWITCH');
  });
  it('also sells a buy that was filled while it was being cancelled', async () => {
    const t = await setup('11:00:00');
    t.repo.trades.length = 0;
    t.state.allowed = false;
    t.broker.book.push({ orderid: 'B1', ordertag: 'swsig1', status: 'complete', transactiontype: 'BUY', filledshares: 48, averageprice: 415.4 });
    t.repo.orders.push({ id: 'b', key: 'b', signalId: 'sig1', symbol: 'ABC', tradingsymbol: 'ABC-EQ', token: '11', side: 'BUY', via: 'BUTTON', status: 'PLACED', brokerOrderId: 'B1', tag: 'swsig1', day: '20261218', qty: 48, tick: 0.05, limitPrice: 416, createdAt: t.clock.now() } as never);
    await t.orders.sellAll();
    await t.orders.follow();
    await new Promise((r) => setTimeout(r, 20));
    expect(t.sells()).toEqual([expect.objectContaining({ qty: 48 })]);
  });
  it('remembers a trade it could not sell, so the sale is tried again', async () => {
    const t = await setup('11:00:00');
    t.state.ltp = 0;
    await t.orders.sellAll();
    expect(t.t.killSale).toBe(true);
  });
  it('goes on to the next trade when one fails', async () => {
    const t = await setup('11:00:00');
    t.repo.trades.unshift(trade({ id: 'bad' }));
    const read = t.repo.trade.bind(t.repo);
    t.repo.trade = async (id) => { if (id === 'bad') throw new Error('db'); return read(id); };
    expect(await t.orders.sellAll()).toEqual({ attempted: 2, sent: 1 });
  });
  it('sells a buy that fills after a restart, long after the switch was used', async () => {
    const t = await setup('11:00:00');
    t.repo.trades.length = 0;
    t.broker.cancels = false;
    t.broker.book.push({ orderid: 'B1', ordertag: 'swsig1', status: 'open', transactiontype: 'BUY', filledshares: 0 });
    t.repo.orders.push({ id: 'b', key: 'b', signalId: 'sig1', symbol: 'ABC', tradingsymbol: 'ABC-EQ', token: '11', side: 'BUY', via: 'BUTTON', status: 'PLACED', brokerOrderId: 'B1', tag: 'swsig1', day: '20261218', qty: 48, tick: 0.05, limitPrice: 416, createdAt: t.clock.now() } as never);
    await t.orders.sellAll();
    await t.orders.follow();
    t.clock.at = at('12:00:00');
    t.broker.fill('BUY', { status: 'complete', filledshares: 48, averageprice: 415.4 });
    await t.restarted().follow();
    expect(t.sells()).toEqual([expect.objectContaining({ qty: 48 })]);
    expect(t.repo.trades[0].killSale).toBe(true);
  });
  it('says how many could not be sent', async () => {
    const t = await setup('11:00:00');
    t.state.ltp = 0;
    expect(await t.orders.sellAll()).toEqual({ attempted: 1, sent: 0 });
    expect(t.broker.active()).toHaveLength(1);
  });
});
