jest.mock('../../../common/utils/ops-alert', () => ({ sendOpsAlert: jest.fn().mockResolvedValue(true) }));

import { setCoreKillSwitchReader } from '../../trade-core/risk-wall/kill-gate';
import { parseStoredTrigger } from '../../sentinel-executor/domain/stored-trigger';
import type { EntryPlan } from '../domain/gate';
import { SignalExecutorService, type PlaceInput } from './signal-executor.service';
import { Logger } from '@nestjs/common';
import { OrderGateService } from './order-gate.service';
import { SignalTraderRepository } from '../repositories/signal-trader.repository';
import { parseTradePlansConfig } from '../../trade-plans/trade-plans.config';
import type { PlanGateFacts } from '../../trade-plans/domain/plan.types';

const plan: EntryPlan = {
  exchange: 'NFO', token: '111', tradingsymbol: 'NIFTY28OCT2625000CE', lotSize: 75, tickSize: 0.05, side: 'BUY', ltp: 101,
  bandLow: 100, bandHigh: 103, limitPrice: 101.5, sl: 90, slSource: 'signal', targets: [120, 140], lots: 2, qty: 150, riskRupees: 1725,
};
const input: PlaceInput = { decisionId: 'dec_1', ownerUserId: 'owner', plan, product: 'INTRADAY', qtyUnit: 'units', channel: 'Chan', signalSummary: 'BUY NIFTY 25000 CE', fillWaitSec: 10 };

function make(opts: { placement?: any; book?: unknown[][]; guard?: { check: jest.Mock }; gate?: unknown; handoff?: { onEntryFill: jest.Mock } } = {}) {
  const orders = new Map<string, Record<string, any>>();
  const repo = {
    claimOrder: jest.fn(async (o: Record<string, any>) => {
      if ([...orders.values()].some((x) => x.decisionId === o.decisionId)) return null;
      const id = `o${orders.size + 1}`;
      orders.set(id, { ...o, status: 'CLAIMED' });
      return id;
    }),
    updateOrder: jest.fn(async (id: string, d: Record<string, any>) => Object.assign(orders.get(id)!, d)),
    findOpenTracker: jest.fn(async () => null as any),
    writeThesis: jest.fn(async () => undefined),
    recordSlVerdict: jest.fn(async () => 'v_sl'),
  };
  const books = [...(opts.book ?? [])];
  const session = {
    placeOrderClassified: jest.fn(async () => opts.placement ?? { status: 'PLACED', orderId: 'B1', message: 'ok' }),
    getOrderBookEnvelope: jest.fn(async () => ({ status: true, data: books.length > 1 ? books.shift() : books[0] ?? [] })),
    cancelOrderClassified: jest.fn(async () => ({ status: 'ACCEPTED', message: 'ok' })),
  };
  const sessions = { withOwnerSession: jest.fn(async (_u: string, fn: (s: any) => any) => fn(session)) };
  const trackers = { backfill: jest.fn(async () => ({ opened: 1, closed: 0, skipped: false })) };
  const svc = new SignalExecutorService(repo as never, sessions as never, trackers as never, async () => undefined, opts.guard as never, opts.gate as never, opts.handoff as never);
  return { svc, repo, session, sessions, trackers, orders };
}

describe('SignalExecutorService', () => {
  let killOn = false;
  const OLD = process.env.LIVE_TRADING_ENABLED;
  beforeEach(() => {
    killOn = false;
    process.env.LIVE_TRADING_ENABLED = 'true';
    setCoreKillSwitchReader({ isOn: async () => killOn, isOnForPlatform: async () => killOn, invalidate: () => undefined });
  });
  afterAll(() => {
    process.env.LIVE_TRADING_ENABLED = OLD;
    setCoreKillSwitchReader(null);
  });

  it('claims before sending and sends ONE LIMIT order with the decision ordertag', async () => {
    const t = make({ book: [[{ orderid: 'B1', ordertag: 'sgdec1', status: 'complete', averageprice: '101.4', filledshares: '150' }]] });
    t.svc.followUp = jest.fn(async () => undefined);
    const r = await t.svc.place(input);
    expect(r).toMatchObject({ kind: 'PLACED', brokerOrderId: 'B1' });
    expect(t.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    const [order, tag] = t.session.placeOrderClassified.mock.calls[0] as any[];
    expect(order).toMatchObject({ orderType: 'LIMIT', price: 101.5, quantity: 150, side: 'BUY' });
    expect(order.orderType).not.toBe('MARKET');
    expect(tag).toBe('sgdec1');
    expect(t.repo.claimOrder.mock.invocationCallOrder[0]).toBeLessThan(t.session.placeOrderClassified.mock.invocationCallOrder[0]);
  });

  it('the same decision never sends twice', async () => {
    const t = make();
    t.svc.followUp = jest.fn(async () => undefined);
    await t.svc.place(input);
    const again = await t.svc.place(input);
    expect(again).toEqual({ kind: 'DUPLICATE' });
    expect(t.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('kill switch engaged at the last moment → nothing sent', async () => {
    killOn = true;
    const t = make();
    const r = await t.svc.place(input);
    expect(r).toMatchObject({ kind: 'BLOCKED' });
    expect(t.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('a non-definitive answer is resolved from the order book by OUR tag, never re-sent', async () => {
    const t = make({ placement: { status: 'UNCERTAIN', orderId: '', message: 'no definitive broker answer: {}' }, book: [[{ orderid: 'B9', ordertag: 'sgdec1', status: 'open' }]] });
    t.svc.followUp = jest.fn(async () => undefined);
    expect(await t.svc.place(input)).toMatchObject({ kind: 'PLACED', brokerOrderId: 'B9' });
    const t2 = make({ placement: { status: 'UNCERTAIN', orderId: '', message: '{}' }, book: [[]] });
    expect(await t2.svc.place(input)).toMatchObject({ kind: 'UNCERTAIN' });
    expect(t2.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect([...t2.orders.values()][0].status).toBe('UNCERTAIN');
  });

  it('fill → tracker via reconcile, USER thesis with the signal SL/targets, SL exit trigger proposed', async () => {
    const t = make({ book: [[{ orderid: 'B1', ordertag: 'sgdec1', status: 'complete', averageprice: '101.4', filledshares: '150' }]] });
    t.repo.findOpenTracker.mockResolvedValueOnce(null).mockResolvedValue({ id: 'tr1', symbol: 'NIFTY28OCT2625000CE' });
    const real = t.svc.followUp.bind(t.svc);
    let running: Promise<void> | undefined;
    t.svc.followUp = jest.fn((...a: Parameters<typeof real>) => (running = real(...a)));
    await t.svc.place(input);
    await running;
    expect(t.trackers.backfill).toHaveBeenCalledWith('owner', { positionsOnly: true });
    expect(t.repo.writeThesis).toHaveBeenCalledWith(expect.objectContaining({ trackerId: 'tr1', direction: 'LONG', invalidation: 90, targetPrice: 120, levelPrice: 101.4 }));
    const v = (t.repo.recordSlVerdict.mock.calls[0] as any[])[0];
    expect(parseStoredTrigger(v.exitTrigger)).toEqual({ kind: 'trigger', trigger: { instrument: 'PREMIUM', op: 'BELOW', price: 90, watch: null } });
    expect(t.orders.get('o1')).toMatchObject({ status: 'FILLED', fillPrice: 101.4, trackerId: 'tr1', slVerdictId: 'v_sl' });
  });

  it('an unfilled LIMIT is cancelled after the wait (a resting entry would block exits)', async () => {
    const t = make({ book: [[{ orderid: 'B1', ordertag: 'sgdec1', status: 'open' }]] });
    t.svc.followUp = jest.fn(async () => undefined);
    await t.svc.place({ ...input, fillWaitSec: 0 });
    const real = SignalExecutorService.prototype.followUp.bind(t.svc);
    const books = [[{ orderid: 'B1', status: 'open' }], [{ orderid: 'B1', status: 'cancelled', filledshares: '0' }]];
    t.session.getOrderBookEnvelope.mockImplementation(async () => ({ status: true, data: books.length > 1 ? books.shift() : books[0] }));
    await real('o1', 'B1', 'sgdec1', { ...input, fillWaitSec: 0 });
    expect(t.session.cancelOrderClassified).toHaveBeenCalledWith('NORMAL', 'B1');
    expect(t.orders.get('o1')?.status).toBe('CANCELLED');
    expect(t.repo.recordSlVerdict).not.toHaveBeenCalled();
  });
  it('a CANCELLED order with no fill reaches onUnfilled (never onRejected); a REJECTED one never reaches onUnfilled', async () => {
    const t = make({ book: [[{ orderid: 'B1', ordertag: 'sgdec1', status: 'open' }]] });
    t.svc.followUp = jest.fn(async () => undefined);
    await t.svc.place({ ...input, fillWaitSec: 0 });
    const real = SignalExecutorService.prototype.followUp.bind(t.svc);
    const books = [[{ orderid: 'B1', status: 'open' }], [{ orderid: 'B1', status: 'cancelled', filledshares: '0' }]];
    t.session.getOrderBookEnvelope.mockImplementation(async () => ({ status: true, data: books.length > 1 ? books.shift() : books[0] }));
    const onUnfilled = jest.fn(async () => undefined);
    const onRejected = jest.fn(async () => undefined);
    await real('o1', 'B1', 'sgdec1', { ...input, fillWaitSec: 0, onUnfilled, onRejected });
    expect(onUnfilled).toHaveBeenCalledTimes(1);
    expect(onUnfilled).toHaveBeenCalledWith(expect.stringMatching(/cancelled/));
    expect(onRejected).not.toHaveBeenCalled();

    const t2 = make({ book: [[{ orderid: 'B1', ordertag: 'sgdec1', status: 'rejected', text: 'Insufficient Funds', filledshares: '0' }]] });
    t2.svc.followUp = jest.fn(async () => undefined);
    await t2.svc.place(input);
    const unfilled2 = jest.fn(async () => undefined);
    await SignalExecutorService.prototype.followUp.bind(t2.svc)('o1', 'B1', 'sgdec1', { ...input, onUnfilled: unfilled2 });
    expect(unfilled2).not.toHaveBeenCalled();
  });
  it('a definitive REJECTED (at placement or later in the book) reaches onRejected with the broker reason', async () => {
    const onRejected = jest.fn(async () => undefined);
    const t = make({ placement: { status: 'REJECTED', orderId: '', message: 'RMS:Margin Exceeds,Required:15377, Available:900' } });
    expect(await t.svc.place({ ...input, onRejected })).toMatchObject({ kind: 'REJECTED' });
    expect(onRejected).toHaveBeenCalledWith('RMS:Margin Exceeds,Required:15377, Available:900');

    const later = jest.fn(async () => { throw new Error('hook failure is logged, not propagated'); });
    const t2 = make({ book: [[{ orderid: 'B1', ordertag: 'sgdec1', status: 'rejected', text: 'Insufficient Funds', filledshares: '0' }]] });
    t2.svc.followUp = jest.fn(async () => undefined);
    await t2.svc.place(input);
    const real = SignalExecutorService.prototype.followUp.bind(t2.svc);
    await real('o1', 'B1', 'sgdec1', { ...input, onRejected: later });
    expect(later).toHaveBeenCalledWith('Insufficient Funds');
    expect(t2.orders.get('o1')?.status).toBe('REJECTED');
  });

  describe('desk guard', () => {
    const blocked = { blocked: true, reasons: ['3 losers in a row ≥ 3'], path: {}, pausedUntil: null, pauseScope: null };

    it('guard blocked → BLOCKED with DESK_GUARD reason and no broker call', async () => {
      const guard = { check: jest.fn(async () => blocked) };
      const t = make({ guard });
      const r = await t.svc.place({ ...input, source: 'manager', underlying: 'NIFTY' });
      expect(r).toEqual({ kind: 'BLOCKED', orderRowId: 'o1', reason: 'DESK_GUARD: 3 losers in a row ≥ 3' });
      expect(guard.check).toHaveBeenCalledWith('owner', 'manager', 'NIFTY', expect.any(Date));
      expect(t.sessions.withOwnerSession).not.toHaveBeenCalled();
      expect(t.session.placeOrderClassified).not.toHaveBeenCalled();
      expect(t.orders.get('o1')).toMatchObject({ status: 'FAILED', statusReason: 'BLOCKED: DESK_GUARD: 3 losers in a row ≥ 3', source: 'manager' });
      expect(t.repo.claimOrder.mock.invocationCallOrder[0]).toBeLessThan(guard.check.mock.invocationCallOrder[0]);
    });

    it('a guard that throws fails closed', async () => {
      const guard = { check: jest.fn(async () => { throw new Error('db down'); }) };
      const t = make({ guard });
      const r = await t.svc.place(input);
      expect(r).toMatchObject({ kind: 'BLOCKED', reason: 'DESK_GUARD: DESK_GUARD_UNAVAILABLE: db down' });
      expect(guard.check).toHaveBeenCalledWith('owner', 'signal', null, expect.any(Date));
      expect(t.session.placeOrderClassified).not.toHaveBeenCalled();
    });

    it('guard allows → sends as before', async () => {
      const guard = { check: jest.fn(async () => ({ ...blocked, blocked: false, reasons: [] })) };
      const t = make({ guard });
      t.svc.followUp = jest.fn(async () => undefined);
      expect(await t.svc.place(input)).toMatchObject({ kind: 'PLACED' });
      expect(t.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    });

    it('no guard provider → unchanged', async () => {
      const t = make();
      t.svc.followUp = jest.fn(async () => undefined);
      expect(await t.svc.place(input)).toMatchObject({ kind: 'PLACED', brokerOrderId: 'B1' });
      expect(t.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    });
  });

  describe('order gate (M1 Task 11)', () => {
    // 2026-12-01 is a Tuesday; IST = UTC+5:30.
    const AT_1100 = new Date('2026-12-01T05:30:00Z');
    const AT_1510 = new Date('2026-12-01T09:40:00Z'); // NFO: 20 min to close
    const AT_1512 = new Date('2026-12-01T09:42:00Z');
    const allow = { check: jest.fn(async () => ({ blocked: false, reasons: [], path: {}, pausedUntil: null, pauseScope: null })) };
    const facts: PlanGateFacts = {
      planId: 'p1', status: 'WATCHING', direction: 'LONG', mode: 'live', lotsOpen: 0, lotsMax: 2, reEntriesUsed: 0,
      reentriesToday: 0, reentryLossesToday: 0, currentSlUnderlying: 25800, avgEntryUnderlying: null,
      worstCaseRupeesAfter: null, firstLotRiskRupees: null, ownerRestingOrder: null,
    };
    const planInput: PlaceInput = { ...input, source: 'plan', planId: 'p1', intent: 'REENTRY', underlying: 'NIFTY', underlyingPrice: 25900 };
    const OLD_GATE = process.env.ORDER_GATE;

    function gateWith(o: { facts?: PlanGateFacts; tradePlans?: string } = {}) {
      const blocks = { record: jest.fn(async () => undefined) };
      const reader = { facts: jest.fn(async () => o.facts ?? facts) };
      const gate = new OrderGateService(parseTradePlansConfig({ TRADE_PLANS: o.tradePlans ?? 'on', TRADE_PLAN_ADD: 'on', TRADE_PLAN_REENTRY: 'on' }), reader, blocks as never, undefined);
      return { gate, blocks, reader };
    }
    const at = (d: Date) =>
      jest.useFakeTimers({ now: d, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });

    beforeEach(() => {
      delete process.env.ORDER_GATE;
      allow.check.mockClear();
    });
    afterEach(() => {
      jest.useRealTimers();
      if (OLD_GATE === undefined) delete process.env.ORDER_GATE;
      else process.env.ORDER_GATE = OLD_GATE;
    });

    it('plan REENTRY with reEntriesUsed 4 → BLOCKED ORDER_GATE REENTRY_PER_PLAN, nothing sent, one order-gate row', async () => {
      at(AT_1100);
      const g = gateWith({ facts: { ...facts, reEntriesUsed: 4 } });
      const t = make({ guard: allow, gate: g.gate });
      const r = await t.svc.place(planInput);
      expect(r).toMatchObject({ kind: 'BLOCKED', orderRowId: 'o1' });
      expect((r as { reason: string }).reason).toMatch(/^ORDER_GATE REENTRY_PER_PLAN: /);
      expect(t.session.placeOrderClassified).not.toHaveBeenCalled();
      expect(t.sessions.withOwnerSession).not.toHaveBeenCalled();
      expect(t.orders.get('o1')?.status).toBe('FAILED');
      expect(t.orders.get('o1')?.statusReason).toMatch(/^BLOCKED: ORDER_GATE REENTRY_PER_PLAN: /);
      expect(g.blocks.record).toHaveBeenCalledTimes(1);
      expect(g.blocks.record).toHaveBeenCalledWith({ source: 'order-gate', refId: 'o1', underlying: 'NIFTY', direction: 'LONG', at: AT_1100, refPrice: 25900 });
      expect(allow.check).toHaveBeenCalledWith('owner', 'plan', 'NIFTY', expect.any(Date));
    });

    it('claimOrder receives planId p1, planIntent REENTRY and source plan', async () => {
      at(AT_1100);
      const t = make({ guard: allow, gate: gateWith().gate });
      t.svc.followUp = jest.fn(async () => undefined);
      expect(await t.svc.place(planInput)).toMatchObject({ kind: 'PLACED' });
      expect(t.repo.claimOrder).toHaveBeenCalledWith(expect.objectContaining({ planId: 'p1', planIntent: 'REENTRY', source: 'plan' }));
    });

    it('a planId with a legacy source label is still a plan order (enforced)', async () => {
      at(AT_1100);
      const g = gateWith({ facts: { ...facts, reEntriesUsed: 4 } });
      const t = make({ guard: allow, gate: g.gate });
      const r = await t.svc.place({ ...planInput, source: 'signal' });
      expect(r).toMatchObject({ kind: 'BLOCKED' });
      expect(t.repo.claimOrder).toHaveBeenCalledWith(expect.objectContaining({ source: 'plan', planId: 'p1' }));
    });

    it('source plan with no DESK_GUARD provider → BLOCKED DESK_GUARD_UNAVAILABLE', async () => {
      at(AT_1100);
      const g = gateWith();
      const t = make({ gate: g.gate });
      const r = await t.svc.place({ ...planInput, intent: 'ENTRY' });
      expect(r).toMatchObject({ kind: 'BLOCKED' });
      expect((r as { reason: string }).reason).toBe('ORDER_GATE DAY_GUARD: DESK_GUARD_UNAVAILABLE');
      expect(t.session.placeOrderClassified).not.toHaveBeenCalled();
      expect(g.blocks.record).toHaveBeenCalledWith(expect.objectContaining({ source: 'order-gate' }));
    });

    it('source plan with no order gate wired → BLOCKED (fail closed), nothing sent', async () => {
      at(AT_1100);
      const t = make({ guard: allow });
      const r = await t.svc.place(planInput);
      expect(r).toMatchObject({ kind: 'BLOCKED' });
      expect((r as { reason: string }).reason).toMatch(/^ORDER_GATE UNKNOWN_INPUT/);
      expect(t.session.placeOrderClassified).not.toHaveBeenCalled();
    });

    it('a gate that throws: plan order blocked; legacy order sent as before', async () => {
      at(AT_1100);
      const boom = { check: jest.fn(async () => { throw new Error('bug'); }) };
      const p = make({ guard: allow, gate: boom });
      expect(await p.svc.place(planInput)).toMatchObject({ kind: 'BLOCKED' });
      expect(p.session.placeOrderClassified).not.toHaveBeenCalled();
      const l = make({ gate: boom });
      l.svc.followUp = jest.fn(async () => undefined);
      expect(await l.svc.place(input)).toMatchObject({ kind: 'PLACED' });
    });

    it('flags all unset: a would-block legacy order at 15:10 → sent, no row, no warn (gate off)', async () => {
      at(AT_1510);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const g = gateWith({ tradePlans: '' });
      const t = make({ gate: g.gate });
      t.svc.followUp = jest.fn(async () => undefined);
      expect(await t.svc.place({ ...input, underlying: 'NIFTY', underlyingPrice: 25900 })).toMatchObject({ kind: 'PLACED', brokerOrderId: 'B1' });
      await Promise.resolve();
      expect(t.session.placeOrderClassified).toHaveBeenCalledTimes(1);
      expect(g.blocks.record).not.toHaveBeenCalled();
      expect(g.reader.facts).not.toHaveBeenCalled();
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('order-gate'))).toEqual([]);
      warn.mockRestore();
    });

    it('source signal at minutesToClose 20, ORDER_GATE=observe → order sent, one order-gate.observe row', async () => {
      at(AT_1510);
      process.env.ORDER_GATE = 'observe';
      const g = gateWith();
      const t = make({ gate: g.gate });
      t.svc.followUp = jest.fn(async () => undefined);
      const r = await t.svc.place({ ...input, underlying: 'NIFTY', underlyingPrice: 25900 });
      expect(r).toMatchObject({ kind: 'PLACED', brokerOrderId: 'B1' });
      expect(t.session.placeOrderClassified).toHaveBeenCalledTimes(1);
      expect(g.blocks.record).toHaveBeenCalledTimes(1);
      expect(g.blocks.record).toHaveBeenCalledWith(expect.objectContaining({ source: 'order-gate.observe', refId: 'o1', underlying: 'NIFTY' }));
    });

    it('ORDER_GATE=enforce, source manager, LUPIN NFO at 15:12 → BLOCKED (last 30 min precedes the 15:10 stock cutoff)', async () => {
      at(AT_1512);
      process.env.ORDER_GATE = 'enforce';
      const lupin = { ...plan, tradingsymbol: 'LUPIN30DEC262100CE', token: '222' };
      const g = gateWith();
      const t = make({ guard: allow, gate: g.gate });
      const r = await t.svc.place({ ...input, plan: lupin, source: 'manager', underlying: 'LUPIN', underlyingPrice: 2100 });
      expect(r).toMatchObject({ kind: 'BLOCKED' });
      // The gate checks LAST_30_MIN before FNO_STOCK_CUTOFF; with NFO closing 15:30, 15:12 is 18 min to close.
      expect((r as { reason: string }).reason).toMatch(/^ORDER_GATE LAST_30_MIN: /);
      expect(t.session.placeOrderClassified).not.toHaveBeenCalled();
      expect(g.blocks.record).toHaveBeenCalledWith(expect.objectContaining({ source: 'order-gate', underlying: 'LUPIN' }));
    });

    it('same manager order with ORDER_GATE=observe → sent as before (recorded only)', async () => {
      at(AT_1512);
      process.env.ORDER_GATE = 'observe';
      const lupin = { ...plan, tradingsymbol: 'LUPIN30DEC262100CE', token: '222' };
      const g = gateWith();
      const t = make({ guard: allow, gate: g.gate });
      t.svc.followUp = jest.fn(async () => undefined);
      expect(await t.svc.place({ ...input, plan: lupin, source: 'manager', underlying: 'LUPIN', underlyingPrice: 2100 })).toMatchObject({ kind: 'PLACED' });
      expect(g.blocks.record).toHaveBeenCalledWith(expect.objectContaining({ source: 'order-gate.observe' }));
    });

    it('TRADE_PLANS unset: a legacy order is claimed, guarded and sent exactly as before', async () => {
      at(AT_1100);
      const g = gateWith({ tradePlans: '' });
      const t = make({ guard: allow, gate: g.gate });
      t.svc.followUp = jest.fn(async () => undefined);
      expect(await t.svc.place(input)).toMatchObject({ kind: 'PLACED', brokerOrderId: 'B1' });
      const claim = (t.repo.claimOrder.mock.calls[0] as any[])[0];
      expect(Object.keys(claim)).not.toEqual(expect.arrayContaining(['planId']));
      expect(claim).not.toHaveProperty('planIntent');
      expect(claim).not.toHaveProperty('source');
      expect(allow.check).toHaveBeenCalledWith('owner', 'signal', null, expect.any(Date));
      expect(g.reader.facts).not.toHaveBeenCalled();
      expect(g.blocks.record).not.toHaveBeenCalled();
      expect(t.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    });

    it('TRADE_PLANS unset: a plan order is refused (PLAN_MISSING), nothing sent', async () => {
      at(AT_1100);
      const t = make({ guard: allow, gate: gateWith({ tradePlans: '' }).gate });
      const r = await t.svc.place(planInput);
      expect((r as { reason: string }).reason).toMatch(/^ORDER_GATE PLAN_MISSING: /);
      expect(t.session.placeOrderClassified).not.toHaveBeenCalled();
    });
  });

  describe('hand-off (M1 Task 11)', () => {
    const tracker = { id: 'tr1', symbol: 'NIFTY28OCT2625000CE' };
    const seeded = (o: Parameters<typeof make>[0] = {}) => {
      const t = make(o);
      t.orders.set('o1', { decisionId: 'dec_1', status: 'FILLED' });
      t.repo.findOpenTracker.mockResolvedValue(tracker);
      return t;
    };

    it('intent ADD fill → no thesis, no SL verdict; onEntryFill with intent ADD', async () => {
      const handoff = { onEntryFill: jest.fn(async () => undefined) };
      const t = seeded({ handoff });
      const at = new Date('2026-12-01T05:30:00Z');
      const one = { ...plan, lots: 1, qty: 75 };
      const msg = await t.svc.handOff('o1', 101.4, at, { ...input, plan: one, source: 'plan', planId: 'p1', intent: 'ADD', underlying: 'NIFTY', underlyingPrice: 25910 }, 75);
      expect(t.repo.writeThesis).not.toHaveBeenCalled();
      expect(t.repo.recordSlVerdict).not.toHaveBeenCalled();
      expect(msg).toMatch(/ADD/);
      expect(handoff.onEntryFill).toHaveBeenCalledWith({
        userId: 'owner', trackerId: 'tr1', orderRowId: 'o1', planId: 'p1', intent: 'ADD', source: 'plan', price: 101.4, qty: 75, lots: 1, at,
        contract: { exchange: 'NFO', token: '111', tradingsymbol: 'NIFTY28OCT2625000CE', lotSize: 75, tick: 0.05, kind: 'CE', expiry: null },
        side: 'BUY', sl: 90, targets: [120, 140], underlying: 'NIFTY', underlyingPrice: 25910,
      });
    });

    it('intent absent fill → thesis + SL verdict as before, then onEntryFill with intent ENTRY', async () => {
      const handoff = { onEntryFill: jest.fn(async () => undefined) };
      const t = seeded({ handoff });
      const msg = await t.svc.handOff('o1', 101.4, new Date(), input);
      expect(msg).toBe('thesis set; SL trigger proposed (verdict v_sl) — armed by the price-trigger watch');
      expect(t.repo.writeThesis).toHaveBeenCalledTimes(1);
      expect(t.repo.recordSlVerdict).toHaveBeenCalledTimes(1);
      expect(handoff.onEntryFill).toHaveBeenCalledWith(expect.objectContaining({ intent: 'ENTRY', planId: null, source: 'signal', trackerId: 'tr1', qty: 150, lots: 2, underlying: null, underlyingPrice: null }));
      expect(t.repo.recordSlVerdict.mock.invocationCallOrder[0]).toBeLessThan(handoff.onEntryFill.mock.invocationCallOrder[0]);
    });

    it('onEntryFill throws → handOff still returns the thesis message', async () => {
      const handoff = { onEntryFill: jest.fn(async () => { throw new Error('plan store down'); }) };
      const t = seeded({ handoff });
      await expect(t.svc.handOff('o1', 101.4, new Date(), input)).resolves.toMatch(/^thesis set; SL trigger proposed /);
    });

    it('a slow onEntryFill is bounded at 2 s: handOff returns the thesis message', async () => {
      const handoff = { onEntryFill: jest.fn(() => new Promise<void>(() => undefined)) };
      const t = seeded({ handoff });
      const started = Date.now();
      await expect(t.svc.handOff('o1', 101.4, new Date(), input)).resolves.toMatch(/^thesis set; SL trigger proposed /);
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(1_900);
      expect(took).toBeLessThan(4_000);
    }, 10_000);

    it('no PLAN_HANDOFF provider → hand-off exactly as before', async () => {
      const t = seeded();
      await expect(t.svc.handOff('o1', 101.4, new Date(), input)).resolves.toBe('thesis set; SL trigger proposed (verdict v_sl) — armed by the price-trigger watch');
    });

    it('a resumed plan order keeps its plan identity (an ADD fill after restart never overwrites the SL)', async () => {
      const handoff = { onEntryFill: jest.fn(async () => undefined) };
      const t = make({ handoff });
      const spy = jest.fn(async () => undefined);
      t.svc.followUp = spy as never;
      await t.svc.resume([{ id: 'o9', brokerOrderId: 'B9', orderTag: 'sgx', userId: 'owner', exchange: 'NFO', token: '111', tradingsymbol: 'NIFTY28OCT2625000CE', side: 'BUY', qty: 75, lots: 1, limitPrice: 101.5, sl: 90, targets: [120], planId: 'p1', planIntent: 'ADD', source: 'plan' }], 10);
      expect(spy).toHaveBeenCalledWith('o9', 'B9', 'sgx', expect.objectContaining({ planId: 'p1', intent: 'ADD', source: 'plan' }));
    });
  });
});

describe('SignalTraderRepository.claimOrder — plan orders (M1 Task 11)', () => {
  const claim = {
    decisionId: 'plan-reentry:p1:1', userId: 'u1', exchange: 'NFO', token: '123', tradingsymbol: 'NIFTY09NOV2624400CE', qty: 75, lots: 1,
    side: 'BUY', productType: 'CARRYFORWARD', limitPrice: 150, sl: 112.5, targets: [225], orderTag: 'sgabc',
  };
  function fake(rows: unknown[] = [{ id: 'x' }]) {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const prisma = {
      signalOrder: { create: jest.fn(async () => ({ id: 'so1' })) },
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        calls.push({ sql: strings.join('?'), values });
        return rows;
      }),
    };
    return { prisma, calls };
  }

  it('one atomic INSERT carrying source plan, plan_id and plan_intent; duplicate ⇒ null', async () => {
    const { prisma, calls } = fake();
    const id = await new SignalTraderRepository(prisma as never).claimOrder({ ...claim, source: 'plan', planId: 'p1', planIntent: 'REENTRY' });
    expect(typeof id).toBe('string');
    expect(prisma.signalOrder.create).not.toHaveBeenCalled();
    expect(calls[0].sql).toContain('"plan_id", "plan_intent"');
    expect(calls[0].sql).toContain('ON CONFLICT ("decision_id") DO NOTHING');
    expect(calls[0].sql).toContain("'CLAIMED', 'plan',");
    expect(calls[0].values).toEqual(expect.arrayContaining(['plan-reentry:p1:1', 'p1', 'REENTRY']));
    expect(await new SignalTraderRepository(fake([]).prisma as never).claimOrder({ ...claim, source: 'plan', planId: 'p1', planIntent: 'REENTRY' })).toBeNull();
  });

  it('a plan claim without a planId or with an unknown intent throws and writes nothing', async () => {
    for (const bad of [{ planId: null, planIntent: 'ENTRY' }, { planId: 'p1', planIntent: 'BOOK' }, { planId: '  ', planIntent: 'ADD' }]) {
      const { prisma } = fake();
      await expect(new SignalTraderRepository(prisma as never).claimOrder({ ...claim, source: 'plan', ...bad } as never)).rejects.toThrow(/plan/);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.signalOrder.create).not.toHaveBeenCalled();
    }
  });

  it('legacy claims unchanged: no plan fields → the typed create as before', async () => {
    const { prisma } = fake();
    await new SignalTraderRepository(prisma as never).claimOrder(claim);
    expect(prisma.signalOrder.create).toHaveBeenCalledWith({ data: { ...claim, orderType: 'LIMIT', status: 'CLAIMED' }, select: { id: true } });
  });
});
