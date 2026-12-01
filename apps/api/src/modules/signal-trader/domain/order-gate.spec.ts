import { evaluateOrderGate, OrderGateInput, OrderGateLimits } from './order-gate';
import type { PlanGateFacts } from '../../trade-plans/domain/plan.types';

const LIMITS: OrderGateLimits = {
  maxLots: 2,
  reentriesPerPlan: 4,
  reentriesPerDay: 6,
  reentryLossStop: 3,
  noEntryLastMin: 30,
  fnoStockCutoffIst: '15:10',
};

/** IST clock time on 2026-12-01 → Date. */
const ist = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 11, 1, h, m) - 330 * 60_000);
};

const facts = (over: Partial<PlanGateFacts> = {}): PlanGateFacts => ({
  planId: 'p1',
  status: 'IN_TRADE',
  direction: 'LONG',
  mode: 'live',
  lotsOpen: 1,
  lotsMax: 2,
  reEntriesUsed: 3,
  reentriesToday: 2,
  reentryLossesToday: 0,
  currentSlUnderlying: 25_860,
  avgEntryUnderlying: 25_850,
  worstCaseRupeesAfter: 1_700,
  firstLotRiskRupees: 1_800,
  ownerRestingOrder: false,
  ...over,
});

const input = (over: Partial<OrderGateInput> = {}): OrderGateInput => ({
  source: 'plan',
  intent: 'REENTRY',
  exchange: 'NFO',
  underlying: 'NIFTY',
  at: ist('14:00'),
  minutesToClose: 90,
  riskRupees: 1_800,
  riskCap: 2_000,
  lots: 1,
  guard: { blocked: false, reasons: [] },
  plan: facts(),
  ...over,
});

const addInput = (planOver: Partial<PlanGateFacts> = {}, over: Partial<OrderGateInput> = {}) =>
  input({ intent: 'ADD', plan: facts(planOver), ...over });

const limitOf = (r: ReturnType<typeof evaluateOrderGate>) => (r.ok ? 'OK' : r.limit);

describe('evaluateOrderGate', () => {
  it('plan REENTRY at 14:00 NSE index, guard ok, risk 1,800/2,000, 3 used → ok', () => {
    expect(evaluateOrderGate(input(), LIMITS)).toEqual({ ok: true });
  });

  describe('venue time', () => {
    it('minutesToClose null → UNKNOWN_INPUT', () => {
      expect(limitOf(evaluateOrderGate(input({ minutesToClose: null }), LIMITS))).toBe('UNKNOWN_INPUT');
    });
    it('minutesToClose 0 → VENUE_CLOSED; negative too', () => {
      expect(limitOf(evaluateOrderGate(input({ minutesToClose: 0 }), LIMITS))).toBe('VENUE_CLOSED');
      expect(limitOf(evaluateOrderGate(input({ minutesToClose: -5 }), LIMITS))).toBe('VENUE_CLOSED');
    });
    it('minutesToClose 30 → LAST_30_MIN; 31 → passes', () => {
      expect(limitOf(evaluateOrderGate(input({ minutesToClose: 30 }), LIMITS))).toBe('LAST_30_MIN');
      expect(limitOf(evaluateOrderGate(input({ minutesToClose: 31 }), LIMITS))).toBe('OK');
    });
    it('last-30 applies to every source and intent (signal ENTRY)', () => {
      const r = evaluateOrderGate(input({ source: 'signal', intent: 'ENTRY', plan: null, minutesToClose: 10 }), LIMITS);
      expect(limitOf(r)).toBe('LAST_30_MIN');
    });
    it('a looser noEntryLastMin in the limits cannot widen the 30-minute window', () => {
      expect(limitOf(evaluateOrderGate(input({ minutesToClose: 25 }), { ...LIMITS, noEntryLastMin: 10 }))).toBe('LAST_30_MIN');
    });
  });

  describe('F&O stock cutoff', () => {
    it('LUPIN NFO at 15:10 IST → FNO_STOCK_CUTOFF; NIFTY NFO at 15:10 → passes the cutoff', () => {
      const at = ist('15:10');
      expect(limitOf(evaluateOrderGate(input({ underlying: 'LUPIN', at }), LIMITS))).toBe('FNO_STOCK_CUTOFF');
      expect(limitOf(evaluateOrderGate(input({ underlying: 'NIFTY', at }), LIMITS))).toBe('OK');
    });
    it('LUPIN NFO at 15:09 IST passes; BFO stock at 15:10 blocks; MCX is not an F&O stock', () => {
      expect(limitOf(evaluateOrderGate(input({ underlying: 'LUPIN', at: ist('15:09') }), LIMITS))).toBe('OK');
      expect(limitOf(evaluateOrderGate(input({ exchange: 'BFO', underlying: 'RELIANCE', at: ist('15:10') }), LIMITS))).toBe(
        'FNO_STOCK_CUTOFF',
      );
      expect(limitOf(evaluateOrderGate(input({ exchange: 'MCX', underlying: 'CRUDEOIL', at: ist('15:10') }), LIMITS))).toBe('OK');
    });
    it('underlying null on NFO is not proven an index → blocked at the cutoff', () => {
      expect(limitOf(evaluateOrderGate(input({ underlying: null, at: ist('15:10') }), LIMITS))).toBe('FNO_STOCK_CUTOFF');
    });
    it('a later cutoff in the limits cannot loosen 15:10', () => {
      const r = evaluateOrderGate(input({ underlying: 'LUPIN', at: ist('15:12') }), { ...LIMITS, fnoStockCutoffIst: '15:20' });
      expect(limitOf(r)).toBe('FNO_STOCK_CUTOFF');
    });
    it('a malformed cutoff blocks (fail closed)', () => {
      const r = evaluateOrderGate(input({ underlying: 'LUPIN', at: ist('11:00') }), { ...LIMITS, fnoStockCutoffIst: 'bad' });
      expect(limitOf(r)).toBe('UNKNOWN_INPUT');
    });
  });

  describe('desk guard', () => {
    it("source plan, guard null → DAY_GUARD 'DESK_GUARD_UNAVAILABLE'", () => {
      const r = evaluateOrderGate(input({ guard: null }), LIMITS);
      expect(r).toEqual({ ok: false, limit: 'DAY_GUARD', detail: 'DESK_GUARD_UNAVAILABLE' });
    });
    it('guard blocked → DAY_GUARD with its reasons', () => {
      const r = evaluateOrderGate(input({ guard: { blocked: true, reasons: ['DAY_LOSS', 'LOSERS'] } }), LIMITS);
      expect(r).toEqual({ ok: false, limit: 'DAY_GUARD', detail: 'DAY_LOSS,LOSERS' });
    });
    it("source signal, guard 'NOT_REQUIRED' → ok (today's behaviour)", () => {
      const r = evaluateOrderGate(input({ source: 'signal', intent: 'ENTRY', plan: null, guard: 'NOT_REQUIRED' }), LIMITS);
      expect(r).toEqual({ ok: true });
    });
    it("source plan cannot skip the guard with 'NOT_REQUIRED'", () => {
      const r = evaluateOrderGate(input({ guard: 'NOT_REQUIRED' }), LIMITS);
      expect(r).toEqual({ ok: false, limit: 'DAY_GUARD', detail: 'DESK_GUARD_UNAVAILABLE' });
    });
  });

  describe('risk per order', () => {
    it('risk 2,001 / cap 2,000 → RISK_PER_ORDER; 2,000 passes', () => {
      expect(limitOf(evaluateOrderGate(input({ riskRupees: 2_001 }), LIMITS))).toBe('RISK_PER_ORDER');
      expect(limitOf(evaluateOrderGate(input({ riskRupees: 2_000 }), LIMITS))).toBe('OK');
    });
    it('risk null → RISK_PER_ORDER', () => {
      expect(limitOf(evaluateOrderGate(input({ riskRupees: null }), LIMITS))).toBe('RISK_PER_ORDER');
    });
    it('a plan order cannot use a cap above ₹2,000', () => {
      expect(limitOf(evaluateOrderGate(input({ riskRupees: 2_500, riskCap: 5_000 }), LIMITS))).toBe('RISK_PER_ORDER');
    });
  });

  describe('plan facts', () => {
    it('source plan with no facts → PLAN_MISSING', () => {
      expect(limitOf(evaluateOrderGate(input({ plan: null }), LIMITS))).toBe('PLAN_MISSING');
    });
    it('terminal plan → PLAN_MISSING', () => {
      expect(limitOf(evaluateOrderGate(input({ plan: facts({ status: 'DONE' }) }), LIMITS))).toBe('PLAN_MISSING');
      expect(limitOf(evaluateOrderGate(input({ plan: facts({ status: 'CANCELLED' }) }), LIMITS))).toBe('PLAN_MISSING');
    });
  });

  describe('re-entry', () => {
    it('reEntriesUsed 4 → REENTRY_PER_PLAN', () => {
      expect(limitOf(evaluateOrderGate(input({ plan: facts({ reEntriesUsed: 4 }) }), LIMITS))).toBe('REENTRY_PER_PLAN');
    });
    it('reentriesToday 6 → REENTRY_PER_DAY', () => {
      expect(limitOf(evaluateOrderGate(input({ plan: facts({ reentriesToday: 6 }) }), LIMITS))).toBe('REENTRY_PER_DAY');
    });
    it('reentryLossesToday 3 → REENTRY_LOSS_STOP', () => {
      expect(limitOf(evaluateOrderGate(input({ plan: facts({ reentryLossesToday: 3 }) }), LIMITS))).toBe('REENTRY_LOSS_STOP');
    });
    it('reentriesToday null → UNKNOWN_INPUT; reentryLossesToday null → UNKNOWN_INPUT', () => {
      expect(limitOf(evaluateOrderGate(input({ plan: facts({ reentriesToday: null }) }), LIMITS))).toBe('UNKNOWN_INPUT');
      expect(limitOf(evaluateOrderGate(input({ plan: facts({ reentryLossesToday: null }) }), LIMITS))).toBe('UNKNOWN_INPUT');
    });
    it('looser re-entry limits cannot widen 4 / 6 / 3', () => {
      const loose = { ...LIMITS, reentriesPerPlan: 9, reentriesPerDay: 20, reentryLossStop: 10 };
      expect(limitOf(evaluateOrderGate(input({ plan: facts({ reEntriesUsed: 4 }) }), loose))).toBe('REENTRY_PER_PLAN');
      expect(limitOf(evaluateOrderGate(input({ plan: facts({ reentriesToday: 6 }) }), loose))).toBe('REENTRY_PER_DAY');
      expect(limitOf(evaluateOrderGate(input({ plan: facts({ reentryLossesToday: 3 }) }), loose))).toBe('REENTRY_LOSS_STOP');
    });
    it('ENTRY intent does not read re-entry counts', () => {
      expect(limitOf(evaluateOrderGate(input({ intent: 'ENTRY', plan: facts({ reentriesToday: null }) }), LIMITS))).toBe('OK');
    });
  });

  describe('add', () => {
    it('a valid ADD passes', () => {
      expect(evaluateOrderGate(addInput(), LIMITS)).toEqual({ ok: true });
    });
    it('ADD with ownerRestingOrder null → OWNER_RESTING_ORDER; true too', () => {
      expect(limitOf(evaluateOrderGate(addInput({ ownerRestingOrder: null }), LIMITS))).toBe('OWNER_RESTING_ORDER');
      expect(limitOf(evaluateOrderGate(addInput({ ownerRestingOrder: true }), LIMITS))).toBe('OWNER_RESTING_ORDER');
    });
    it('ADD with lotsOpen 2 → ADD_LOTS_MAX (owner cap 2)', () => {
      expect(limitOf(evaluateOrderGate(addInput({ lotsOpen: 2, lotsMax: 5 }), LIMITS))).toBe('ADD_LOTS_MAX');
    });
    it('ADD beyond the plan lotsMax (below the owner cap) → ADD_LOTS_MAX', () => {
      expect(limitOf(evaluateOrderGate(addInput({ lotsOpen: 1, lotsMax: 1 }), LIMITS))).toBe('ADD_LOTS_MAX');
    });
    it('a looser maxLots in the limits cannot widen the owner cap of 2', () => {
      expect(limitOf(evaluateOrderGate(addInput({ lotsOpen: 2, lotsMax: 5 }), { ...LIMITS, maxLots: 5 }))).toBe('ADD_LOTS_MAX');
    });
    it('ADD LONG with sl 25,840 < avgEntry 25,850 → ADD_SL_NOT_AT_ENTRY; sl 25,850 → passes', () => {
      expect(limitOf(evaluateOrderGate(addInput({ currentSlUnderlying: 25_840 }), LIMITS))).toBe('ADD_SL_NOT_AT_ENTRY');
      expect(limitOf(evaluateOrderGate(addInput({ currentSlUnderlying: 25_850 }), LIMITS))).toBe('OK');
    });
    it('ADD SHORT with sl above avgEntry → ADD_SL_NOT_AT_ENTRY; at or below passes', () => {
      const short = { direction: 'SHORT' as const, avgEntryUnderlying: 25_850 };
      expect(limitOf(evaluateOrderGate(addInput({ ...short, currentSlUnderlying: 25_860 }), LIMITS))).toBe('ADD_SL_NOT_AT_ENTRY');
      expect(limitOf(evaluateOrderGate(addInput({ ...short, currentSlUnderlying: 25_850 }), LIMITS))).toBe('OK');
      expect(limitOf(evaluateOrderGate(addInput({ ...short, currentSlUnderlying: 25_800 }), LIMITS))).toBe('OK');
    });
    it('ADD with sl or avgEntry null → ADD_SL_NOT_AT_ENTRY', () => {
      expect(limitOf(evaluateOrderGate(addInput({ currentSlUnderlying: null }), LIMITS))).toBe('ADD_SL_NOT_AT_ENTRY');
      expect(limitOf(evaluateOrderGate(addInput({ avgEntryUnderlying: null }), LIMITS))).toBe('ADD_SL_NOT_AT_ENTRY');
    });
    it('ADD with worstCaseAfter 1,900 > firstLotRisk 1,800 → ADD_WORST_CASE; equal passes', () => {
      expect(limitOf(evaluateOrderGate(addInput({ worstCaseRupeesAfter: 1_900 }), LIMITS))).toBe('ADD_WORST_CASE');
      expect(limitOf(evaluateOrderGate(addInput({ worstCaseRupeesAfter: 1_800 }), LIMITS))).toBe('OK');
    });
    it('ADD with worst case or first-lot risk null → ADD_WORST_CASE', () => {
      expect(limitOf(evaluateOrderGate(addInput({ worstCaseRupeesAfter: null }), LIMITS))).toBe('ADD_WORST_CASE');
      expect(limitOf(evaluateOrderGate(addInput({ firstLotRiskRupees: null }), LIMITS))).toBe('ADD_WORST_CASE');
    });
  });

  describe('fail closed on malformed numbers', () => {
    it('NaN riskRupees → RISK_PER_ORDER; NaN minutesToClose → UNKNOWN_INPUT; lots < 1 → UNKNOWN_INPUT', () => {
      expect(limitOf(evaluateOrderGate(input({ riskRupees: Number.NaN }), LIMITS))).toBe('RISK_PER_ORDER');
      expect(limitOf(evaluateOrderGate(input({ minutesToClose: Number.NaN }), LIMITS))).toBe('UNKNOWN_INPUT');
      expect(limitOf(evaluateOrderGate(input({ lots: 0 }), LIMITS))).toBe('UNKNOWN_INPUT');
    });
  });

  describe('review round 1', () => {
    it('plan REENTRY lots 3 → ADD_LOTS_MAX; lots 1.5 → UNKNOWN_INPUT', () => {
      expect(limitOf(evaluateOrderGate(input({ lots: 3 }), LIMITS))).toBe('ADD_LOTS_MAX');
      expect(limitOf(evaluateOrderGate(input({ lots: 1.5 }), LIMITS))).toBe('UNKNOWN_INPUT');
    });
    it('plan ENTRY lots 3 → ADD_LOTS_MAX; lots 2 passes', () => {
      expect(limitOf(evaluateOrderGate(input({ intent: 'ENTRY', lots: 3 }), LIMITS))).toBe('ADD_LOTS_MAX');
      expect(limitOf(evaluateOrderGate(input({ intent: 'ENTRY', lots: 2, plan: facts({ lotsOpen: 0 }) }), LIMITS))).toBe('OK');
    });
    it('plan REENTRY lotsOpen 1 + lots 2 > 2 → ADD_LOTS_MAX', () => {
      expect(limitOf(evaluateOrderGate(input({ lots: 2, plan: facts({ lotsOpen: 1 }) }), LIMITS))).toBe('ADD_LOTS_MAX');
    });
    it('riskRupees 0 or negative → RISK_PER_ORDER', () => {
      expect(limitOf(evaluateOrderGate(input({ riskRupees: 0 }), LIMITS))).toBe('RISK_PER_ORDER');
      expect(limitOf(evaluateOrderGate(input({ riskRupees: -100 }), LIMITS))).toBe('RISK_PER_ORDER');
    });
    it.each([
      ['lotsOpen', -1],
      ['lotsMax', -1],
      ['reEntriesUsed', -1],
      ['reentriesToday', -1],
      ['reentryLossesToday', -1],
      ['lotsOpen', null],
      ['lotsOpen', Number.NaN],
      ['lotsMax', null],
      ['lotsMax', Number.NaN],
      ['reEntriesUsed', null],
      ['reEntriesUsed', Number.NaN],
    ])('plan REENTRY with %s = %p → UNKNOWN_INPUT', (k, v) => {
      const r = evaluateOrderGate(input({ plan: facts({ [k]: v } as Partial<PlanGateFacts>) }), LIMITS);
      expect(limitOf(r)).toBe('UNKNOWN_INPUT');
    });
    it.each([
      ['worstCaseRupeesAfter', -1],
      ['firstLotRiskRupees', -1],
      ['firstLotRiskRupees', 0],
    ])('plan ADD with %s = %p → UNKNOWN_INPUT', (k, v) => {
      const r = evaluateOrderGate(addInput({ [k]: v } as Partial<PlanGateFacts>), LIMITS);
      expect(limitOf(r)).toBe('UNKNOWN_INPUT');
    });
    it('plan ADD with lotsOpen null → UNKNOWN_INPUT', () => {
      expect(limitOf(evaluateOrderGate(addInput({ lotsOpen: null as unknown as number }), LIMITS))).toBe('UNKNOWN_INPUT');
    });
    it('an unknown source string → UNKNOWN_INPUT', () => {
      const r = evaluateOrderGate(input({ source: 'ai' as OrderGateInput['source'], guard: 'NOT_REQUIRED' }), LIMITS);
      expect(limitOf(r)).toBe('UNKNOWN_INPUT');
    });
    it('guard.reasons not an array does not throw', () => {
      const guard = { blocked: true, reasons: 'DAY_LOSS' as unknown as string[] };
      expect(evaluateOrderGate(input({ guard }), LIMITS)).toEqual({ ok: false, limit: 'DAY_GUARD', detail: 'DESK_GUARD_BLOCKED' });
    });
  });

  it('order: venue time is checked before the guard and risk', () => {
    const r = evaluateOrderGate(input({ minutesToClose: 10, guard: null, riskRupees: null, plan: null }), LIMITS);
    expect(limitOf(r)).toBe('LAST_30_MIN');
  });
});
