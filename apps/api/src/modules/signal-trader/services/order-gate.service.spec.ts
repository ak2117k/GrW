import { Logger } from '@nestjs/common';
import { parseTradePlansConfig } from '../../trade-plans/trade-plans.config';
import type { PlanGateFacts } from '../../trade-plans/domain/plan.types';
import type { EntryPlan } from '../domain/gate';
import { OrderGateService, orderGateMode, orderRiskRupees, orderSourceOf, underlyingDirection } from './order-gate.service';
import type { PlaceInput } from './signal-executor.service';

// 2026-12-01 is a Tuesday. IST = UTC+5:30.
const AT_1100 = new Date('2026-12-01T05:30:00Z');
const AT_1510 = new Date('2026-12-01T09:40:00Z'); // NFO: 20 min to the 15:30 close

const plan: EntryPlan = {
  exchange: 'NFO', token: '111', tradingsymbol: 'NIFTY28OCT2625000CE', lotSize: 75, tickSize: 0.05, side: 'BUY', ltp: 101,
  bandLow: 100, bandHigh: 103, limitPrice: 101.5, sl: 90, slSource: 'signal', targets: [120, 140], lots: 2, qty: 150, riskRupees: 1725,
};
const base: PlaceInput = {
  decisionId: 'dec_1', ownerUserId: 'owner', plan, product: 'INTRADAY', qtyUnit: 'units', channel: 'Chan', signalSummary: 'x', fillWaitSec: 10,
  underlying: 'NIFTY', underlyingPrice: 25900,
};
const facts: PlanGateFacts = {
  planId: 'p1', status: 'WATCHING', direction: 'LONG', mode: 'live', lotsOpen: 0, lotsMax: 2, reEntriesUsed: 0,
  reentriesToday: 0, reentryLossesToday: 0, currentSlUnderlying: 25800, avgEntryUnderlying: null,
  worstCaseRupeesAfter: null, firstLotRiskRupees: null, ownerRestingOrder: null,
};
const allow = { blocked: false, reasons: [], path: {} as never, pausedUntil: null, pauseScope: null };

function make(o: { mode?: string; add?: string; reentry?: string; facts?: PlanGateFacts | null | Error; book?: unknown[] | null | Error; noBlocks?: boolean; recordThrows?: boolean } = {}) {
  const cfg = parseTradePlansConfig({ TRADE_PLANS: o.mode ?? 'on', TRADE_PLAN_ADD: o.add ?? 'on', TRADE_PLAN_REENTRY: o.reentry ?? 'on' });
  const reader = {
    facts: jest.fn(async () => {
      if (o.facts instanceof Error) throw o.facts;
      return o.facts === undefined ? facts : o.facts;
    }),
  };
  const blocks = { record: jest.fn(async () => { if (o.recordThrows) throw new Error('db down'); }) };
  const session = {
    getOrderBookEnvelope: jest.fn(async () => {
      if (o.book instanceof Error) throw o.book;
      return o.book === null ? {} : { status: true, data: o.book ?? [] };
    }),
  };
  const sessions = { withOwnerSession: jest.fn(async (_u: string, fn: (s: any) => any) => fn(session)) };
  const svc = new OrderGateService(cfg, reader, o.noBlocks ? undefined : (blocks as never), sessions as never);
  return { svc, reader, blocks, sessions };
}

describe('order-gate helpers', () => {
  it('source comes from the call path; plan identity always means a plan order', () => {
    expect(orderSourceOf({})).toBe('signal');
    expect(orderSourceOf({ source: 'reentry' })).toBe('reentry');
    expect(orderSourceOf({ source: 'manager' })).toBe('manager');
    expect(orderSourceOf({ source: 'plan' })).toBe('plan');
    expect(orderSourceOf({ source: 'signal', planId: 'p1' })).toBe('plan');
    expect(orderSourceOf({ source: 'manager', intent: 'ADD' })).toBe('plan');
    expect(orderSourceOf({ source: 'signal', planId: null })).toBe('signal');
    // default-deny: an unknown label is a plan order (always enforced)
    expect(orderSourceOf({ source: 'Signal' as never })).toBe('plan');
    expect(orderSourceOf({ source: '' as never })).toBe('plan');
  });

  it('ORDER_GATE: unset / junk = off; observe and enforce only when explicit', () => {
    expect(orderGateMode({})).toBe('off');
    expect(orderGateMode({ ORDER_GATE: 'junk' })).toBe('off');
    expect(orderGateMode({ ORDER_GATE: ' Observe ' })).toBe('observe');
    expect(orderGateMode({ ORDER_GATE: ' Enforce ' })).toBe('enforce');
  });

  it('direction is on the underlying; risk is SL distance × qty', () => {
    expect(underlyingDirection('NIFTY28OCT2625000CE', 'BUY')).toBe('LONG');
    expect(underlyingDirection('NIFTY28OCT2625000PE', 'BUY')).toBe('SHORT');
    expect(underlyingDirection('NIFTY28OCT2625000PE', 'SELL')).toBe('LONG');
    expect(underlyingDirection('NIFTY28OCT26FUT', 'SELL')).toBe('SHORT');
    expect(orderRiskRupees(plan, {})).toBe(1725);
    expect(orderRiskRupees({ ...plan, qty: 0 }, {})).toBeNull();
  });
});

describe('OrderGateService.check', () => {
  const OLD = process.env.ORDER_GATE;
  beforeEach(() => {
    process.env.ORDER_GATE = 'observe';
  });
  afterEach(() => {
    if (OLD === undefined) delete process.env.ORDER_GATE;
    else process.env.ORDER_GATE = OLD;
  });

  it('ORDER_GATE unset: a would-block legacy order is not evaluated — ok, no row, no warn, no read', async () => {
    delete process.env.ORDER_GATE;
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const t = make();
    expect(await t.svc.check(base, 'NOT_REQUIRED', AT_1510, 'o1')).toEqual({ ok: true });
    await Promise.resolve();
    expect(t.blocks.record).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(t.reader.facts).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('legacy signal in the last 30 min, ORDER_GATE=observe → would-block verdict, NOT enforced, one observe row', async () => {
    const t = make();
    const v = await t.svc.check(base, 'NOT_REQUIRED', AT_1510, 'o1');
    expect(v).toMatchObject({ ok: false, limit: 'LAST_30_MIN', enforced: false });
    await Promise.resolve();
    expect(t.blocks.record).toHaveBeenCalledTimes(1);
    expect(t.blocks.record).toHaveBeenCalledWith({ source: 'order-gate.observe', refId: 'o1', underlying: 'NIFTY', direction: 'LONG', at: AT_1510, refPrice: 25900 });
    expect(t.reader.facts).not.toHaveBeenCalled();
  });

  it('legacy source with ORDER_GATE=enforce → enforced, source order-gate', async () => {
    process.env.ORDER_GATE = 'enforce';
    const t = make();
    const v = await t.svc.check({ ...base, source: 'manager' }, 'NOT_REQUIRED', AT_1510, 'o1');
    expect(v).toMatchObject({ ok: false, limit: 'LAST_30_MIN', enforced: true });
    expect(t.blocks.record).toHaveBeenCalledWith(expect.objectContaining({ source: 'order-gate' }));
  });

  it('legacy order inside every limit → ok, nothing recorded', async () => {
    const t = make();
    expect(await t.svc.check(base, 'NOT_REQUIRED', AT_1100, 'o1')).toEqual({ ok: true });
    expect(t.blocks.record).not.toHaveBeenCalled();
  });

  it('plan order is always enforced, even with ORDER_GATE unset', async () => {
    delete process.env.ORDER_GATE;
    const t = make({ facts: { ...facts, reEntriesUsed: 4 } });
    const v = await t.svc.check({ ...base, source: 'plan', planId: 'p1', intent: 'REENTRY' }, allow, AT_1100, 'o1');
    expect(v).toMatchObject({ ok: false, limit: 'REENTRY_PER_PLAN', enforced: true });
    expect(t.reader.facts).toHaveBeenCalledWith('p1', 'owner', AT_1100, 'o1');
    expect(t.blocks.record).toHaveBeenCalledWith(expect.objectContaining({ source: 'order-gate', refId: 'o1' }));
  });

  it('plan order: guard null (unavailable) → DAY_GUARD DESK_GUARD_UNAVAILABLE', async () => {
    const t = make();
    expect(await t.svc.check({ ...base, source: 'plan', planId: 'p1' }, null, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'DAY_GUARD', detail: 'DESK_GUARD_UNAVAILABLE', enforced: true });
  });

  it('plan order with TRADE_PLANS off / no planId / unreadable facts → PLAN_MISSING (fail closed)', async () => {
    const off = make({ mode: '' });
    expect(await off.svc.check({ ...base, source: 'plan', planId: 'p1' }, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'PLAN_MISSING' });
    expect(off.reader.facts).not.toHaveBeenCalled();
    const noId = make();
    expect(await noId.svc.check({ ...base, source: 'plan' }, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'PLAN_MISSING' });
    const throws = make({ facts: new Error('db down') });
    expect(await throws.svc.check({ ...base, planId: 'p1' }, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'PLAN_MISSING', enforced: true });
    const gone = make({ facts: null });
    expect(await gone.svc.check({ ...base, planId: 'p1' }, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'PLAN_MISSING' });
    const unwired = new OrderGateService(undefined, undefined, undefined, undefined);
    expect(await unwired.check({ ...base, planId: 'p1' }, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'PLAN_MISSING', enforced: true });
  });

  describe('plan mode + stage flag (final-fix item 1)', () => {
    const one = { ...plan, lots: 1, qty: 75 };
    it('REENTRY with TRADE_PLAN_REENTRY off / paper → PLAN_STAGE_OFF, facts never read', async () => {
      for (const reentry of ['', 'paper']) {
        const t = make({ reentry });
        const v = await t.svc.check({ ...base, plan: one, planId: 'p1', intent: 'REENTRY' }, allow, AT_1100, 'o1');
        expect(v).toMatchObject({ ok: false, limit: 'PLAN_STAGE_OFF', enforced: true });
        expect(t.reader.facts).not.toHaveBeenCalled();
      }
    });

    it('ADD with TRADE_PLAN_ADD off / paper → PLAN_STAGE_OFF (the REENTRY flag does not open an ADD)', async () => {
      for (const add of ['', 'paper']) {
        const t = make({ add, reentry: 'on' });
        const v = await t.svc.check({ ...base, plan: one, planId: 'p1', intent: 'ADD' }, allow, AT_1100, 'o1');
        expect(v).toMatchObject({ ok: false, limit: 'PLAN_STAGE_OFF' });
        expect(t.reader.facts).not.toHaveBeenCalled();
      }
    });

    it('ENTRY needs TRADE_PLANS=on only (stage flags off → still ok)', async () => {
      const t = make({ add: '', reentry: '' });
      expect(await t.svc.check({ ...base, source: 'plan', planId: 'p1', intent: 'ENTRY' }, allow, AT_1100, 'o1')).toEqual({ ok: true });
    });

    it('a paper / shadow plan never sends a live order → PLAN_NOT_LIVE', async () => {
      for (const mode of ['paper', 'shadow'] as const) {
        const t = make({ facts: { ...facts, mode } });
        expect(await t.svc.check({ ...base, source: 'plan', planId: 'p1', intent: 'ENTRY' }, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'PLAN_NOT_LIVE', enforced: true });
        const r = make({ facts: { ...facts, mode } });
        expect(await r.svc.check({ ...base, plan: one, planId: 'p1', intent: 'REENTRY' }, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'PLAN_NOT_LIVE' });
      }
    });
  });

  it('plan ENTRY inside every limit → ok', async () => {
    const t = make();
    expect(await t.svc.check({ ...base, source: 'plan', planId: 'p1', intent: 'ENTRY' }, allow, AT_1100, 'o1')).toEqual({ ok: true });
  });

  it('plan order risk over ₹2,000 → RISK_PER_ORDER', async () => {
    const t = make();
    const big = { ...plan, sl: 80 }; // 21.5 × 150 = 3,225
    expect(await t.svc.check({ ...base, plan: big, planId: 'p1', intent: 'ENTRY' }, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'RISK_PER_ORDER' });
  });

  it('REENTRY: the reader is asked to exclude the claimed row by id; its count is used as-is', async () => {
    const one = { ...plan, lots: 1, qty: 75 };
    const at5 = make({ facts: { ...facts, reentriesToday: 5 } });
    expect(await at5.svc.check({ ...base, plan: one, planId: 'p1', intent: 'REENTRY' }, allow, AT_1100, 'o1')).toEqual({ ok: true });
    expect(at5.reader.facts).toHaveBeenCalledWith('p1', 'owner', AT_1100, 'o1');
    const at6 = make({ facts: { ...facts, reentriesToday: 6 } });
    expect(await at6.svc.check({ ...base, plan: one, planId: 'p1', intent: 'REENTRY' }, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'REENTRY_PER_DAY' });
  });

  describe('ADD', () => {
    const one = { ...plan, lots: 1, qty: 75 };
    const inTrade = { ...facts, status: 'IN_TRADE' as const, lotsOpen: 1, currentSlUnderlying: 25900, avgEntryUnderlying: 25850 };
    const add = { ...base, plan: one, planId: 'p1', intent: 'ADD' as const };

    it('book clean, SL above entry, 1 lot → ok (worst case = this lot, first-lot risk = one lot)', async () => {
      const t = make({ facts: inTrade, book: [{ exchange: 'NFO', symboltoken: '999', status: 'open' }] });
      expect(await t.svc.check(add, allow, AT_1100, 'o1')).toEqual({ ok: true });
      expect(t.sessions.withOwnerSession).toHaveBeenCalledWith('owner', expect.any(Function));
    });

    it('owner resting order on the contract → OWNER_RESTING_ORDER', async () => {
      const t = make({ facts: inTrade, book: [{ exchange: 'NFO', symboltoken: '111', status: 'open' }] });
      expect(await t.svc.check(add, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'OWNER_RESTING_ORDER', detail: 'owner has a resting order' });
    });

    it('order book unreadable (unanswered or throws) → blocked, resting order unknown', async () => {
      for (const book of [null, new Error('timeout')]) {
        const t = make({ facts: inTrade, book });
        expect(await t.svc.check(add, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'OWNER_RESTING_ORDER', detail: 'resting order unknown' });
      }
      const noSessions = new OrderGateService(parseTradePlansConfig({ TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'on' }), { facts: async () => inTrade }, undefined, undefined);
      expect(await noSessions.check(add, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'OWNER_RESTING_ORDER' });
    });

    it('SL below entry → ADD_SL_NOT_AT_ENTRY', async () => {
      const t = make({ facts: { ...inTrade, currentSlUnderlying: 25800 } });
      expect(await t.svc.check(add, allow, AT_1100, 'o1')).toMatchObject({ ok: false, limit: 'ADD_SL_NOT_AT_ENTRY' });
    });

    it('legacy order never reads the owner book', async () => {
      const t = make();
      await t.svc.check(base, 'NOT_REQUIRED', AT_1100, 'o1');
      expect(t.sessions.withOwnerSession).not.toHaveBeenCalled();
    });
  });

  describe('recording', () => {
    it('unknown underlying price → no row, verdict unchanged', async () => {
      const t = make();
      const v = await t.svc.check({ ...base, underlyingPrice: null }, 'NOT_REQUIRED', AT_1510, 'o1');
      expect(v).toMatchObject({ ok: false, limit: 'LAST_30_MIN' });
      expect(t.blocks.record).not.toHaveBeenCalled();
      const u = make();
      await u.svc.check({ ...base, underlying: null }, 'NOT_REQUIRED', AT_1510, 'o1');
      expect(u.blocks.record).not.toHaveBeenCalled();
    });

    it('a record failure never changes the verdict', async () => {
      const t = make({ recordThrows: true, facts: { ...facts, reEntriesUsed: 4 } });
      await expect(t.svc.check({ ...base, planId: 'p1', intent: 'REENTRY' }, allow, AT_1100, 'o1')).resolves.toMatchObject({ ok: false, limit: 'REENTRY_PER_PLAN', enforced: true });
    });

    it('no gate-block repository wired → verdict still returned', async () => {
      const t = make({ noBlocks: true });
      expect(await t.svc.check(base, 'NOT_REQUIRED', AT_1510, 'o1')).toMatchObject({ ok: false, limit: 'LAST_30_MIN' });
    });

    it('plan direction comes from the plan facts', async () => {
      const t = make({ facts: { ...facts, direction: 'SHORT', reEntriesUsed: 4 } });
      await t.svc.check({ ...base, planId: 'p1', intent: 'REENTRY' }, allow, AT_1100, 'o1');
      expect(t.blocks.record).toHaveBeenCalledWith(expect.objectContaining({ direction: 'SHORT' }));
    });
  });
});
