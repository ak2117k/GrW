import type { SwingPlanRealTrade } from '@prisma/client';
import { FakeBroker } from './testing/fake-broker';
import { FakeLiveRepo } from './testing/fake-live';
import { SwingLiveCheckService } from './swing-live-check.service';
import { SwingStopService } from './swing-stop.service';

const at = (day: string, time: string) => new Date(`${day}T${time}+05:30`);
const trade = (over: Partial<SwingPlanRealTrade> = {}) => ({ id: 'sig1', version: 'v', symbol: 'ABC', tradingsymbol: 'ABC-EQ', token: '11', tick: 0.05, buyDay: '20261218', qty: 48, buy: 415.4, sold: 0, soldValue: 0, stopId: null, stopPrice: 332.3, stopOk: false, killSale: false, fallFactor: 1, exitDay: null, reason: null, ...over }) as SwingPlanRealTrade;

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
  const state = { ltp: 410, allowed: true };
  const deps = { send: async (_k: string, t: string) => { sent.push(t); return true; }, entryAllowed: async () => state.allowed };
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

describe('when shares are missing', () => {
  /** Looks at these times of the day. */
  const look = async (t: Awaited<ReturnType<typeof setup>>, ...times: string[]) => { for (const x of times) { t.go(x); await t.service.watch(); } };
  const gone = async (have = 0) => {
    const t = await setup();
    t.broker.held = new Map([['ABC', have]]);
    await t.service.check();
    return t;
  };
  it('asks the owner after three looks over 40 minutes, once, and changes nothing by itself', async () => {
    const t = await gone();
    await look(t, '09:20:00', '09:40:00');
    expect(t.offers).toEqual([]);
    await look(t, '09:45:00', '09:50:00');
    expect(t.offers).toEqual([{ text: expect.stringMatching(/48 ABC[\s\S]*Did you sell/), buttons: ['sw:a:sig1:sold', 'sw:a:sig1:held'] }]);
    expect(t.t.exitDay).toBeNull();
    expect(t.broker.active()).toHaveLength(1);
  });
  it('starts again every day: missing at 15:40 and at 9:05 proves nothing', async () => {
    const t = await setup('15:40:00');
    t.broker.held = new Map();
    await t.service.check();
    t.go('09:05:00', '2026-12-22');
    await t.service.check();
    expect(t.offers).toEqual([]);
  });
  it('is not fooled by a short gap in Angel One’s answer', async () => {
    const t = await gone();
    t.broker.held = new Map([['ABC', 48]]);
    await look(t, '09:20:00');
    t.broker.held = new Map();
    t.go('09:50:00');
    await t.service.check();
    expect(t.offers).toEqual([]);
  });
  it('decides nothing while Angel One does not answer', async () => {
    const t = await setup();
    t.broker.held = null;
    await t.service.check();
    await look(t, '09:30:00', '09:50:00', '10:00:00');
    expect(t.offers).toEqual([]);
  });
  it('"I sold them" closes the trade and cancels the stop', async () => {
    const t = await gone();
    expect((await t.service.answer('sig1', 'sold')).text).toMatch(/SOLD 48 ABC[\s\S]*outside the plan/);
    expect(t.t).toMatchObject({ sold: 48, soldValue: 48 * 410, exitDay: '20261221', reason: 'OWNER' });
    expect(t.broker.active()).toEqual([]);
  });
  it('keeps the rest of the trade when only some were sold', async () => {
    const t = await gone(28);
    await t.service.answer('sig1', 'sold');
    expect(t.t).toMatchObject({ sold: 20, exitDay: null });
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 28 })]);
  });
  it('asks the owner to cancel a stop that will not go away', async () => {
    const t = await gone();
    t.broker.cancels = false;
    expect((await t.service.answer('sig1', 'sold')).text).toMatch(/cancel the stop[\s\S]*yourself/i);
  });
  it('changes nothing when the shares are back, or Angel One does not answer', async () => {
    const t = await gone();
    t.broker.held = null;
    expect((await t.service.answer('sig1', 'sold')).buttons).toBeDefined();
    t.broker.held = new Map([['ABC', 48]]);
    await t.service.answer('sig1', 'sold');
    expect(t.t.sold).toBe(0);
  });
  it('"I still hold them" changes nothing', async () => {
    const t = await gone();
    await t.service.answer('sig1', 'held');
    expect(t.t.sold).toBe(0);
    expect(t.broker.active()).toHaveLength(1);
  });
});

describe('a buy from an earlier day that nobody saw end', () => {
  const lost = async () => {
    const t = await setup();
    t.repo.trades.length = 0;
    t.broker.rules.length = 0;
    t.repo.orders[0] = { id: 'b', signalId: 'sig1', symbol: 'ABC', tradingsymbol: 'ABC-EQ', token: '11', tick: 0.05, side: 'BUY', status: 'PLACED', qty: 48, limitPrice: 415.05, day: '20261218' } as never;
    return t;
  };
  it('asks the owner every day until it is answered', async () => {
    const t = await lost();
    await t.service.check();
    await t.service.check();
    t.go('09:05:00', '2026-12-22');
    await t.service.check();
    expect(t.offers).toEqual(Array(2).fill({ text: expect.stringMatching(/URGENT[\s\S]*48 ABC/), buttons: ['sw:a:sig1:got', 'sw:a:sig1:none'] }));
  });
  it('also asks between the checks, after a restart', async () => {
    const t = await lost();
    t.go('11:00:00');
    await t.service.watch();
    expect(t.offers).toHaveLength(1);
  });
  it('"I have them" opens the trade with its stop, for no more shares than are there', async () => {
    const t = await lost();
    t.broker.held = new Map([['ABC', 30]]);
    expect((await t.service.answer('sig1', 'got')).text).toContain('Stop set');
    expect(t.repo.trades[0]).toMatchObject({ qty: 30, buy: 415.05, buyDay: '20261218', stopPrice: 332 });
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 30 })]);
  });
  it('"I have them" waits when Angel One shows none', async () => {
    const t = await lost();
    t.broker.held = new Map();
    expect((await t.service.answer('sig1', 'got')).buttons).toBeDefined();
    expect(t.repo.trades).toEqual([]);
  });
  it('"Not bought" closes the order', async () => {
    const t = await lost();
    await t.service.answer('sig1', 'none');
    expect(t.repo.orders[0].status).toBe('CANCELLED');
    expect((await t.service.answer('sig1', 'got')).text).toContain('out of date');
    expect(t.repo.trades).toEqual([]);
  });
});

describe('a split, bonus or new name', () => {
  const halved = async () => {
    const t = await setup();
    t.repo.factor = 0.5;
    await t.service.check();
    return t;
  };
  it('asks first: a real crash looks the same, and must not move the stop down', async () => {
    const t = await halved();
    await t.service.check();
    expect(t.offers).toEqual([{ text: expect.stringMatching(/ABC[\s\S]*split or bonus/), buttons: ['sw:a:sig1:split', 'sw:a:sig1:fell'] }]);
    expect(t.t).toMatchObject({ qty: 48, buy: 415.4, stopPrice: 332.3 });
    expect(t.broker.active()).toHaveLength(1);
  });
  it('"split": halves the stop price at once, and doubles the shares when they arrive', async () => {
    const t = await halved();
    t.state.ltp = 205;
    await t.service.answer('sig1', 'split');
    expect(t.t).toMatchObject({ qty: 48, buy: 207.7, stopPrice: 166.15 });
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 48, trigger: 166.15 })]);
    t.broker.held = new Map([['ABC', 96]]);
    await t.service.check();
    await t.service.check();
    expect(t.t).toMatchObject({ qty: 96, buy: 207.7 });
    expect(t.broker.active()).toEqual([expect.objectContaining({ qty: 96 })]);
    expect(t.offers).toHaveLength(1);
  });
  it('"a real fall": keeps the stop and never asks about it again, but sees a later split', async () => {
    const t = await halved();
    await t.service.answer('sig1', 'fell');
    t.go('09:05:00', '2026-12-22');
    await t.service.check();
    expect(t.t).toMatchObject({ buy: 415.4, stopPrice: 332.3 });
    expect(t.offers).toHaveLength(1);
    t.repo.factor = 0.25;
    await t.service.answer('sig1', 'split');
    expect(t.t.buy).toBeCloseTo(207.7);
  });
  it('replaces the stop when the stock moves to another series', async () => {
    const t = await setup();
    t.broker.series = 'BE';
    await t.service.check();
    expect(t.t).toMatchObject({ tradingsymbol: 'ABC-BE', token: '12' });
    expect(t.broker.active()).toEqual([expect.objectContaining({ tradingsymbol: 'ABC-BE', token: '12' })]);
    expect(t.sent).toEqual([expect.stringContaining('ABC-BE')]);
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

it('asks about a sale from an earlier day that nobody saw end', async () => {
  const t = await setup();
  t.broker.rules.length = 0;
  t.t.stopId = null;
  t.repo.orders.push({ id: 's', signalId: 'sig1', side: 'SELL', via: 'DAY_120', status: 'UNCERTAIN', day: '20261218', limitPrice: 400 } as never);
  await t.service.check();
  expect(t.offers).toEqual([{ text: expect.stringMatching(/URGENT[\s\S]*48 ABC/), buttons: ['sw:a:sig1:used', 'sw:a:sig1:unused'] }]);
  expect(t.broker.active()).toEqual([]);
  await t.service.answer('sig1', 'used');
  expect(t.t).toMatchObject({ soldValue: 48 * 400, reason: 'DAY_120' });
});

describe('every 5 minutes', () => {
  it('says nothing while all is well', async () => {
    const t = await setup('11:00:00');
    t.broker.shares = () => { throw new Error('not needed'); };
    await t.service.watch();
    expect([t.sent, t.offers]).toEqual([[], []]);
  });
  it('finds a stop that is gone, or whose sale was made and the price came back', async () => {
    const t = await setup('11:00:00');
    t.broker.rules[0].state = 'GONE';
    await t.service.watch();
    expect(t.broker.active()).toHaveLength(1);
    t.broker.fire({ status: 'complete', filledshares: 48, averageprice: 331 });
    await t.service.watch();
    expect(t.t).toMatchObject({ exitDay: '20261221', reason: 'STOP' });
  });
  it('looks until after the close, so a restart at 15:40 misses nothing', async () => {
    const t = await setup('15:50:00');
    const watch = jest.spyOn(t.service, 'watch').mockResolvedValue();
    await t.service.watchJob();
    expect(watch).toHaveBeenCalledTimes(1);
  });
  it('tries the kill switch’s sale again while the switch is on', async () => {
    const t = await setup('11:00:00');
    Object.assign(t.t, { killSale: true });
    t.state.allowed = false;
    await t.service.watch();
    expect(t.orders.sell).toHaveBeenCalledWith('sig1', 'KILL_SWITCH');
    t.orders.sell.mockClear();
    t.state.allowed = true;
    await t.service.watch();
    expect(t.orders.sell).not.toHaveBeenCalled();
    expect(t.t.killSale).toBe(false);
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
    t.go('15:45:00'); // too late to sell today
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
