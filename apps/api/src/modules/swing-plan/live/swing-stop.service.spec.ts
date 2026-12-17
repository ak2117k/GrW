import type { SwingPlanRealTrade } from '@prisma/client';
import { FakeBroker } from './testing/fake-broker';
import { FakeLiveRepo } from './testing/fake-live';
import { hasStop, SwingStopService } from './swing-stop.service';

const at = (day: string, time: string) => new Date(`${day}T${time}+05:30`);
/** 48 ABC bought at 415.40 on Friday 18 December. */
const trade = (over: Partial<SwingPlanRealTrade> = {}) => ({ id: 'sig1', version: 'v', symbol: 'ABC', tradingsymbol: 'ABC-EQ', token: '11', tick: 0.05, buyDay: '20261218', qty: 48, buy: 415.4, sold: 0, soldValue: 0, stopId: null, stopPrice: 332.3, stopOk: false, killSale: false, fallFactor: 1, exitDay: null, reason: null, ...over }) as SwingPlanRealTrade;

function setup(over: Partial<SwingPlanRealTrade> = {}, time = '10:00:00', day = '2026-12-18') {
  const repo = new FakeLiveRepo();
  repo.trades.push(trade(over));
  const broker = new FakeBroker();
  broker.held = new Map([['ABC', 48]]);
  const clock = { at: at(day, time), now: () => new Date(clock.at), sleep: async (ms: number) => { clock.at = new Date(clock.at.getTime() + ms); } };
  repo.now = clock.now;
  const sent: string[] = [];
  const price = { ltp: 410 };
  const prices = { quotes: async () => new Map([['ABC', { open: 415, ltp: price.ltp, prevClose: 412, volume: 1 }]]) };
  const service = new SwingStopService(repo as never, broker as never, prices as never, { send: async (_k, t) => { sent.push(t); return true; }, entryAllowed: async () => true }, clock);
  return { repo, broker, clock, sent, price, service, t: repo.trades[0] };
}

describe('SwingStopService.ensureStop', () => {
  it('sets a long stop for exactly the shares bought, at the stop price, with a limit 2% lower', async () => {
    const t = setup();
    expect(await t.service.ensureStop('sig1')).toBe('ACTIVE');
    expect(t.broker.rules).toEqual([{ id: 'G1', tradingsymbol: 'ABC-EQ', token: '11', qty: 48, trigger: 332.3, limit: 325.65, state: 'ACTIVE' }]);
    expect(t.t.stopId).toBe('G1');
    expect(t.sent).toEqual([]);
  });
  it('keeps the stop it has, however often it is asked', async () => {
    const t = setup();
    await Promise.all([t.service.ensureStop('sig1'), t.service.ensureStop('sig1')]);
    await t.service.ensureStop('sig1');
    expect(t.broker.rules).toHaveLength(1);
  });
  it('replaces a stop that is gone, or is for the wrong number of shares', async () => {
    const t = setup();
    await t.service.ensureStop('sig1');
    t.broker.rules[0].state = 'GONE';
    await t.service.ensureStop('sig1');
    t.t.sold = 8;
    expect(await t.service.ensureStop('sig1')).toBe('ACTIVE');
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 40 })]);
  });
  it('makes no second stop when the app was restarted while the first one was being made', async () => {
    const t = setup();
    const create = t.broker.createStop.bind(t.broker);
    t.broker.createStop = async (s) => { await create(s); throw new Error('the process died'); };
    await expect(t.service.ensureStop('sig1')).rejects.toThrow('died');
    t.broker.createStop = create;
    expect(await t.service.ensureStop('sig1')).toBe('ACTIVE');
    expect(t.broker.rules).toHaveLength(1);
  });
  it('leaves no stop behind when the trade closes while the stop is being made', async () => {
    const t = setup();
    const create = t.broker.createStop.bind(t.broker);
    t.broker.createStop = async (s) => { const r = await create(s); t.t.exitDay = '20261218'; return r; };
    await t.service.ensureStop('sig1');
    expect(t.broker.active()).toEqual([]);
  });
  it('makes no stop for shares whose sale is booked at the same moment', async () => {
    const t = setup();
    t.repo.unsettled = async () => { Object.assign(t.t, { sold: 48, exitDay: '20261218' }); return []; };
    await t.service.ensureStop('sig1');
    expect(t.broker.rules).toEqual([]);
  });
  it('counts as a stop only while it is confirmed', async () => {
    const t = setup();
    await t.service.ensureStop('sig1');
    expect(hasStop(t.t)).toBe(true);
    t.broker.silent = true;
    await t.service.ensureStop('sig1');
    expect(hasStop(t.t)).toBe(false);
    t.broker.silent = false;
    await t.service.ensureStop('sig1');
    expect(hasStop(t.t)).toBe(true);
  });
  it('warns when a sale has had no clear answer for 3 minutes', async () => {
    const t = setup();
    t.repo.orders.push({ id: 'o', signalId: 'sig1', side: 'SELL', via: 'OWNER', status: 'CLAIMED', brokerOrderId: null, day: '20261218', createdAt: t.clock.now() } as never);
    await t.service.ensureStop('sig1');
    expect(t.sent).toEqual([]);
    t.clock.at = at('2026-12-18', '10:03:00');
    expect(await t.service.ensureStop('sig1')).toBe('MISSING');
    expect(t.sent[0]).toMatch(/URGENT[\s\S]*sale/);
  });
  it('does not add a second stop when Angel One does not answer about the first', async () => {
    const t = setup();
    await t.service.ensureStop('sig1');
    t.broker.silent = true;
    expect(await t.service.ensureStop('sig1')).toBe('MISSING');
    expect(t.broker.rules).toHaveLength(1);
    expect(t.sent[0]).toContain('could not be checked');
  });

  describe('when the answer to a new stop is unclear', () => {
    it('finds the stop in the list', async () => {
      const t = setup();
      t.broker.stops = 'UNCLEAR';
      expect(await t.service.ensureStop('sig1')).toBe('ACTIVE');
      expect(t.t.stopId).toBe('G1');
    });
    it('never sends again while the list cannot be read', async () => {
      const t = setup();
      t.broker.stops = 'UNCLEAR';
      t.broker.silent = true;
      expect(await t.service.ensureStop('sig1')).toBe('MISSING');
      expect(await t.service.ensureStop('sig1')).toBe('MISSING');
      expect(t.broker.rules).toHaveLength(1);
      t.broker.silent = false;
      expect(await t.service.ensureStop('sig1')).toBe('ACTIVE');
      expect(t.broker.rules).toHaveLength(1);
    });
    it('sends again once the list shows it was never made', async () => {
      const t = setup();
      t.broker.stops = 'UNCLEAR_LOST';
      expect(await t.service.ensureStop('sig1')).toBe('MISSING');
      t.broker.stops = 'OK';
      expect(await t.service.ensureStop('sig1')).toBe('ACTIVE');
      expect(t.broker.rules).toHaveLength(1);
    });
  });

  describe('when the long stop is refused', () => {
    it('uses a one-day stop order', async () => {
      const t = setup();
      t.broker.stops = 'REFUSE';
      expect(await t.service.ensureStop('sig1')).toBe('ACTIVE');
      expect(t.broker.sent).toEqual([expect.objectContaining({ side: 'SELL', qty: 48, trigger: 332.3, limitPrice: 325.65 })]);
      expect(await t.service.ensureStop('sig1')).toBe('ACTIVE');
      expect(t.broker.sent).toHaveLength(1);
    });
    it('asks the owner when nobody saw how a one-day stop ended', async () => {
      const t = setup();
      t.broker.stops = 'REFUSE';
      await t.service.ensureStop('sig1');
      t.clock.at = at('2026-12-21', '09:05:00');
      t.broker.stops = 'OK';
      t.broker.book = [];
      expect(await t.service.ensureStop('sig1')).toBe('ASK');
      expect(t.broker.active()).toEqual([]);
      expect(await t.service.settleAsked('sig1', false)).toContain('Stop set at Rs 332.30');
      expect(t.repo.orders[0].status).toBe('CANCELLED');
      expect(t.broker.active()).toHaveLength(1);
    });
    it('sends an urgent message when the one-day stop is refused too, and keeps trying', async () => {
      const t = setup();
      t.broker.stops = 'REFUSE';
      t.broker.orderAnswer = 'REFUSE';
      expect(await t.service.ensureStop('sig1')).toBe('MISSING');
      expect(t.sent).toEqual([expect.stringMatching(/URGENT[\s\S]*ABC[\s\S]*no stop[\s\S]*not allowed today/)]);
      t.broker.stops = 'OK';
      expect(await t.service.ensureStop('sig1')).toBe('ACTIVE');
    });
    it('does not add a second stop while a one-day stop is unclear', async () => {
      const t = setup();
      t.broker.stops = 'REFUSE';
      t.broker.orderAnswer = 'UNCLEAR';
      expect(await t.service.ensureStop('sig1')).toBe('MISSING');
      t.broker.stops = 'OK';
      expect(await t.service.ensureStop('sig1')).toBe('MISSING');
      expect(t.broker.rules).toEqual([]);
      expect(t.broker.sent).toHaveLength(1);
    });
    it('sends no one-day stop while the market is closed', async () => {
      const t = setup({}, '09:05:00');
      t.broker.stops = 'REFUSE';
      expect(await t.service.ensureStop('sig1')).toBe('MISSING');
      expect(t.broker.sent).toEqual([]);
    });
  });

  it('sets no stop above the price: it would sell at once', async () => {
    const t = setup();
    t.price.ltp = 330;
    expect(await t.service.ensureStop('sig1')).toBe('MISSING');
    expect(t.broker.rules).toEqual([]);
    expect(t.sent[0]).toContain('already below');
  });
  it('leaves a trade alone while it is being sold, or is closed', async () => {
    const t = setup();
    t.repo.orders.push({ id: 'o', signalId: 'sig1', side: 'SELL', via: 'DAY_120', status: 'PLACED', brokerOrderId: 'A1', day: '20261218' } as never);
    await t.service.ensureStop('sig1');
    t.repo.orders.length = 0;
    t.t.exitDay = '20261218';
    await t.service.ensureStop('sig1');
    expect(t.broker.rules).toEqual([]);
    expect(t.sent).toEqual([]);
  });

  describe('when the stop has been used', () => {
    const fired = async (row: object | null, time?: string) => {
      const t = setup();
      await t.service.ensureStop('sig1');
      t.broker.rules[0].state = 'FIRED';
      if (time) t.clock.at = at('2026-12-21', time);
      if (row) t.broker.book.push({ orderid: 'X1', ordertag: '', symboltoken: '11', transactiontype: 'SELL', quantity: 48, ...row });
      return { ...t, result: await t.service.ensureStop('sig1') };
    };
    it('closes the trade at the price it was sold', async () => {
      const t = await fired({ status: 'complete', filledshares: 48, averageprice: 331 });
      expect(t.t).toMatchObject({ sold: 48, soldValue: 48 * 331, exitDay: '20261218', reason: 'STOP' });
      expect(t.sent).toEqual([expect.stringMatching(/SOLD 48 ABC at Rs 331.00[\s\S]*-Rs 4,051/)]);
      await t.service.ensureStop('sig1');
      expect(t.t.sold).toBe(48);
    });
    it('waits while the sale is still open at the exchange', async () => {
      const t = await fired({ status: 'open', filledshares: 10 });
      expect(t.t.sold).toBe(0);
      expect(t.broker.rules).toHaveLength(1);
    });
    it('keeps what was sold and protects the rest when the sale ended early', async () => {
      const t = await fired({ status: 'cancelled', filledshares: 20, averageprice: 331 });
      expect(t.t).toMatchObject({ sold: 20, exitDay: null });
      expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 28 })]);
    });
    it('says why when Angel One refused the sale', async () => {
      const t = await fired({ status: 'rejected', filledshares: 0, text: 'TPIN needed' });
      expect(t.sent[0]).toContain('TPIN needed');
      expect(t.t.sold).toBe(0);
    });
    it('does not mistake the owner’s own sale for it', async () => {
      const t = await fired({ status: 'complete', filledshares: 5, quantity: 5, averageprice: 331 });
      expect(t.t.sold).toBe(0);
    });
    it('asks the owner when its sale is not found: the shares in the account may be his own', async () => {
      const t = await fired(null, '09:05:00');
      expect(t.result).toBe('MISSING'); // the order book may be late
      t.clock.at = at('2026-12-21', '09:20:00');
      expect(await t.service.ensureStop('sig1')).toBe('ASK');
      expect(t.broker.active()).toEqual([]);
    });
    it('does not take an order at another price for the stop’s sale', async () => {
      const t = await fired({ status: 'complete', filledshares: 48, averageprice: 350, price: 350 });
      expect(t.t.sold).toBe(0);
    });
    it('takes the live sale, not one that ended earlier the same day', async () => {
      const t = setup();
      await t.service.ensureStop('sig1');
      t.broker.book.push({ orderid: 'X0', status: 'cancelled', symboltoken: '11', transactiontype: 'SELL', quantity: 48, filledshares: 0 });
      t.broker.fire();
      await t.service.ensureStop('sig1');
      expect(t.broker.rules).toHaveLength(1);
    });
    describe('the owner’s answer', () => {
      it('sold: closes the trade', async () => {
        const t = await fired(null, '09:05:00');
        expect(await t.service.settleAsked('sig1', true)).toContain('SOLD 48 ABC');
        expect(t.t).toMatchObject({ sold: 48, soldValue: 48 * 332.3, exitDay: '20261221', reason: 'STOP' });
      });
      it('still held: sets a new stop', async () => {
        const t = await fired(null, '09:05:00');
        await t.service.settleAsked('sig1', false);
        expect(t.broker.active()).toHaveLength(1);
      });
      it('changes nothing when the question is out of date', async () => {
        const t = setup();
        await t.service.ensureStop('sig1');
        expect(await t.service.settleAsked('sig1', true)).toContain('out of date');
        expect(t.t.sold).toBe(0);
      });
    });
  });
});

describe('SwingStopService.removeStop', () => {
  it('says yes only when Angel One shows the stop is gone', async () => {
    const t = setup();
    await t.service.ensureStop('sig1');
    t.broker.cancels = false;
    expect(await t.service.removeStop('sig1')).toBe(false);
    expect(t.t.stopId).toBe('G1');
    t.broker.cancels = true;
    expect(await t.service.removeStop('sig1')).toBe(true);
    expect(t.t.stopId).toBeNull();
  });
  it('says no when the stop has been used and its sale is not found', async () => {
    const t = setup();
    await t.service.ensureStop('sig1');
    t.broker.rules[0].state = 'FIRED';
    expect(await t.service.removeStop('sig1')).toBe(false);
  });
  it('cancels the waiting sale of a used stop, and keeps what it sold', async () => {
    const t = setup();
    await t.service.ensureStop('sig1');
    t.broker.fire({ filledshares: 20, averageprice: 326 });
    expect(await t.service.removeStop('sig1')).toBe(true);
    expect(t.broker.book[0].status).toBe('cancelled');
    expect(t.t).toMatchObject({ sold: 20, soldValue: 20 * 326, stopId: null, exitDay: null });
  });
  it('cancels a one-day stop', async () => {
    const t = setup();
    t.broker.stops = 'REFUSE';
    await t.service.ensureStop('sig1');
    expect(await t.service.removeStop('sig1')).toBe(true);
    expect(t.repo.orders[0].status).toBe('CANCELLED');
  });
  it('says no when a one-day stop has sold some shares', async () => {
    const t = setup();
    t.broker.stops = 'REFUSE';
    await t.service.ensureStop('sig1');
    t.broker.fill('SELL', { filledshares: 5 });
    expect(await t.service.removeStop('sig1')).toBe(false);
  });
  it('finds and cancels a stop whose making was unclear', async () => {
    const t = setup();
    t.broker.stops = 'UNCLEAR';
    t.broker.silent = true;
    await t.service.ensureStop('sig1');
    expect(await t.service.removeStop('sig1')).toBe(false);
    t.broker.silent = false;
    expect(await t.service.removeStop('sig1')).toBe(true);
    expect(t.broker.active()).toEqual([]);
  });
});
