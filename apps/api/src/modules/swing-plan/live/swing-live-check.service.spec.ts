import type { SwingPlanRealTrade } from '@prisma/client';
import { FakeBroker } from './testing/fake-broker';
import { FakeLiveRepo } from './testing/fake-live';
import { SwingLiveCheckService } from './swing-live-check.service';
import { SwingStopService } from './swing-stop.service';

const at = (day: string, time: string) => new Date(`${day}T${time}+05:30`);
const trade = (over: Partial<SwingPlanRealTrade> = {}) => ({ id: 'sig1', version: 'v', symbol: 'ABC', tradingsymbol: 'ABC-EQ', token: '11', tick: 0.05, buyDay: '20261218', qty: 48, buy: 415.4, sold: 0, soldValue: 0, stopId: null, stopPrice: 332.3, exitDay: null, reason: null, ...over }) as SwingPlanRealTrade;

/** Monday 21 December, 09:05. The plan holds 48 ABC bought on Friday, with a stop. */
async function setup(time = '09:05:00') {
  const repo = new FakeLiveRepo();
  repo.trades.push(trade());
  repo.orders.push({ id: 'b', signalId: 'sig1', side: 'BUY', status: 'FILLED', fillPrice: 415.4, fillQty: 48, day: '20261218' } as never);
  const broker = new FakeBroker();
  broker.held = new Map([['ABC', 48]]);
  const clock = { at: at('2026-12-21', time), now: () => new Date(clock.at), sleep: async () => undefined };
  const sent: string[] = [];
  const offers: { text: string; buttons: string[] }[] = [];
  const state = { ltp: 410 };
  const deps = { send: async (_k: string, t: string) => { sent.push(t); return true; }, entryAllowed: async () => true };
  const prices = { quotes: async () => new Map(state.ltp ? [['ABC', { open: 415, ltp: state.ltp, prevClose: 412, volume: 1 }]] : []) };
  const telegram = { sendMessage: async (text: string, b?: { data: string }[][]) => offers.push({ text, buttons: (b ?? []).flat().map((x) => x.data) }) };
  const stops = new SwingStopService(repo as never, broker as never, prices as never, deps, clock);
  const orders = { sell: jest.fn(async () => ({ result: 'PLACED', text: 'sent' })) };
  const service = new SwingLiveCheckService(repo as never, broker as never, stops, orders as never, prices as never, telegram as never, deps, clock);
  await stops.ensureStop('sig1');
  return { repo, broker, clock, sent, offers, state, orders, service, t: repo.trades[0], go: (time: string, day = '2026-12-21') => { clock.at = at(day, time); } };
}

describe('the 09:05 and 15:40 check', () => {
  it('says nothing when the shares and the stop are right', async () => {
    const t = await setup();
    await t.service.check();
    expect(t.sent).toEqual([]);
    expect(t.broker.rules).toHaveLength(1);
  });
  it('finds a missing stop and sets it again', async () => {
    const t = await setup();
    t.broker.rules[0].state = 'GONE';
    await t.service.check();
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 48 })]);
  });
  it('asks Angel One nothing on a holiday, or without real trades', async () => {
    const t = await setup();
    t.broker.rules[0].state = 'GONE';
    t.go('09:05:00', '2026-12-25');
    await t.service.check();
    expect(t.broker.active()).toEqual([]);
    t.repo.trades.length = 0;
    t.broker.shares = () => { throw new Error('not needed'); };
    t.go('09:05:00');
    await t.service.check();
  });
  it('goes on to the next trade when one fails', async () => {
    const t = await setup();
    t.repo.trades.unshift(trade({ id: 'bad' }));
    const facts = t.repo.splitFacts.bind(t.repo);
    t.repo.splitFacts = async (x) => { if (x.id === 'bad') throw new Error('broken'); return facts(x); };
    t.broker.rules[0].state = 'GONE';
    await t.service.check();
    expect(t.broker.active()).toHaveLength(1);
    expect(t.sent[0]).toContain('could not be checked');
  });
});

describe('when the owner sells by hand', () => {
  it('closes the trade and cancels the stop after the shares have been gone for 40 minutes', async () => {
    const t = await setup();
    t.broker.held = new Map();
    await t.service.check();
    t.go('09:40:00');
    await t.service.watch();
    expect(t.t.exitDay).toBeNull();
    expect(t.broker.active()).toHaveLength(1);
    t.go('09:45:00');
    await t.service.watch();
    expect(t.t).toMatchObject({ sold: 48, soldValue: 48 * 410, exitDay: '20261221', reason: 'OWNER' });
    expect(t.broker.active()).toEqual([]);
    expect(t.sent).toEqual([expect.stringMatching(/SOLD 48 ABC[\s\S]*outside the plan/)]);
  });
  it('is not fooled by a short gap in Angel One’s answer', async () => {
    const t = await setup();
    t.broker.held = new Map();
    await t.service.check();
    t.broker.held = new Map([['ABC', 48]]);
    t.go('09:20:00');
    await t.service.watch();
    t.broker.held = new Map();
    t.go('15:40:00');
    await t.service.check();
    expect(t.t.exitDay).toBeNull();
  });
  it('decides nothing while Angel One does not answer', async () => {
    const t = await setup();
    t.broker.held = null;
    await t.service.check();
    t.go('15:40:00');
    await t.service.check();
    expect(t.t.exitDay).toBeNull();
  });
  it('keeps the rest of the trade when only some were sold', async () => {
    const t = await setup();
    t.broker.held = new Map([['ABC', 28]]);
    await t.service.check();
    t.go('09:50:00');
    await t.service.watch();
    expect(t.t).toMatchObject({ sold: 20, exitDay: null });
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 28 })]);
  });
  it('asks the owner to cancel a stop that will not go away', async () => {
    const t = await setup();
    t.broker.held = new Map();
    await t.service.check();
    t.broker.cancels = false;
    t.go('09:50:00');
    await t.service.watch();
    expect(t.t.exitDay).toBe('20261221');
    expect(t.sent.join()).toMatch(/cancel the stop[\s\S]*yourself/i);
  });
});

describe('a split, bonus or new name', () => {
  it('halves the stop price at once, and doubles the shares when they arrive', async () => {
    const t = await setup();
    t.repo.factor = 0.5;
    t.state.ltp = 205;
    await t.service.check();
    expect(t.t).toMatchObject({ qty: 48, buy: 207.7, stopPrice: 166.15 });
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 48, trigger: 166.15 })]);
    t.broker.held = new Map([['ABC', 96]]);
    await t.service.check();
    await t.service.check();
    expect(t.t).toMatchObject({ qty: 96, buy: 207.7 });
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 96 })]);
    expect(t.sent).toHaveLength(2);
  });
  it('follows a new name', async () => {
    const t = await setup();
    t.repo.signals[0].symbol = 'NEWABC';
    t.broker.held = new Map([['NEWABC', 48]]);
    await t.service.check();
    expect(t.t).toMatchObject({ symbol: 'NEWABC', tradingsymbol: 'NEWABC-EQ' });
    expect(t.broker.active()).toEqual([expect.objectContaining({ tradingsymbol: 'NEWABC-EQ' })]);
  });
});

it('forgets an unclear sale from an earlier day and sets the stop again', async () => {
  const t = await setup();
  t.broker.rules.length = 0;
  t.t.stopId = null;
  t.repo.orders.push({ id: 's', signalId: 'sig1', side: 'SELL', via: 'DAY_120', status: 'UNCERTAIN', day: '20261218' } as never);
  await t.service.check();
  expect(t.repo.orders[1].status).toBe('CANCELLED');
  expect(t.broker.active()).toHaveLength(1);
});

describe('every 5 minutes', () => {
  it('asks for nothing but prices while all is well', async () => {
    const t = await setup('11:00:00');
    t.broker.shares = () => { throw new Error('not needed'); };
    t.broker.stopState = () => { throw new Error('not needed'); };
    await t.service.watch();
    expect(t.sent).toEqual([]);
  });
  it('tries again to set a missing stop', async () => {
    const t = await setup('11:00:00');
    t.broker.rules[0].state = 'GONE';
    t.t.stopId = null;
    await t.service.watch();
    expect(t.broker.active()).toHaveLength(1);
  });
  it('records the sale when the stop was used', async () => {
    const t = await setup('11:00:00');
    t.state.ltp = 331;
    t.broker.rules[0].state = 'FIRED';
    t.broker.book.push({ orderid: 'X', status: 'complete', symboltoken: '11', transactiontype: 'SELL', quantity: 48, filledshares: 48, averageprice: 331 });
    await t.service.watch();
    expect(t.t).toMatchObject({ exitDay: '20261221', reason: 'STOP' });
    expect(t.offers).toEqual([]);
  });
  it('offers Sell now, once a day, when the price stays below the stop and the shares are still held', async () => {
    const t = await setup('11:00:00');
    t.state.ltp = 320;
    await t.service.watch();
    expect(t.offers).toEqual([]);
    t.go('11:05:00');
    await t.service.watch();
    t.go('11:10:00');
    await t.service.watch();
    expect(t.offers).toEqual([{ text: expect.stringMatching(/ABC[\s\S]*320.00[\s\S]*below the stop/), buttons: ['sw:n:sig1'] }]);
  });
});

describe('day 120', () => {
  it('sells on day 120, and not on day 119', async () => {
    const t = await setup('15:15:00');
    t.repo.processedAfter = 117; // today is day 119
    await t.service.day120();
    expect(t.orders.sell).not.toHaveBeenCalled();
    t.repo.processedAfter = 118;
    await t.service.day120();
    expect(t.orders.sell).toHaveBeenCalledWith('sig1', 'DAY_120');
  });
  it('tries again the next day, and says why it could not sell', async () => {
    const t = await setup('15:15:00');
    t.repo.processedAfter = 119;
    t.orders.sell.mockResolvedValue({ result: 'BLOCKED', text: 'Not sold: why.' });
    await t.service.day120();
    expect(t.orders.sell).toHaveBeenCalledTimes(1);
    expect(t.sent[0]).toContain('Not sold: why.');
  });
});

it('runs at 9:05, 15:40, 15:15 and every 5 minutes', () => {
  const p = SwingLiveCheckService.prototype;
  const times = [p.morningJob, p.eveningJob, p.day120Job, p.watchJob].map((job) => Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', job));
  expect(times.map((x) => x?.cronTime)).toEqual(['5 9 * * 1-5', '40 15 * * 1-5', '15 15 * * 1-5', '*/5 9-15 * * 1-5']);
  expect(new Set(times.map((x) => x?.timeZone))).toEqual(new Set(['Asia/Kolkata']));
});
