import { BAR_MS, type NewPlanEvent, type PlanBody, type PlanGateFacts, type PlanPatch, type TradePlanRow } from '../domain/plan.types';
import type { PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { PlanAddService, sweepClaimOrphans, sweepPendingAdds } from './plan-add.service';

jest.mock('../../../common/utils/ops-alert', () => ({ sendOpsAlert: jest.fn(async () => true) }));

// 2026-12-01 11:00 IST (a Tuesday; NSE open, 270 min to the close).
const NOW = new Date('2026-12-01T05:30:00.000Z');
const BAR_TS = Math.floor(NOW.getTime() / BAR_MS) * BAR_MS - BAR_MS;
const OWNER = 'u1';
const ENV = {
  SENTINEL_TRIGGERS_ENABLED: 'true',
  AI_AUTO_EXIT_ENABLED: 'true',
  AI_AUTO_EXIT_MODE: 'live',
  AI_AUTO_EXIT_USER_IDS: OWNER,
  AI_AUTO_EXIT_QTY_UNITS: 'NFO:units,BFO:units,MCX:lots',
};
const PAPER = parseTradePlansConfig({ TRADE_PLANS: 'shadow', TRADE_PLAN_ADD: 'paper' });
const LIVE = parseTradePlansConfig({ TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'on' });
const ADD_OFF = parseTradePlansConfig({ TRADE_PLANS: 'shadow' });
const ALL_OFF = parseTradePlansConfig({});

const CONTRACT = { exchange: 'NFO', token: '501', tradingsymbol: 'NIFTY08DEC2625900CE', lotSize: 75, tick: 0.05, kind: 'CE' as const, expiry: '2026-12-08' };

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'RANGE',
  underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
  contract: CONTRACT,
  entry: null,
  // The plan's original stop: 50 pts under the first lot's 25,850 entry.
  sl: { underlying: 25800, premium: null, rule: 'swing low' },
  targets: { underlying: [26050], premium: [], rule: 'range high' },
  trail: { rule: 'SWING_15M' },
  add: { allowed: true, minProfitRisk: 1.5, maxLots: 2 },
  book: { rule: 'at target' },
  reentry: { max: 4 },
  waitFor: null,
  standAside: null,
  range: null,
  expiresAt: '2026-12-01T10:00:00.000Z',
  source: 'SUPREME',
  ...over,
});

const planRow = (over: Partial<TradePlanRow> = {}): TradePlanRow => ({
  id: 'p1',
  userId: OWNER,
  underlying: 'NIFTY',
  direction: 'LONG',
  setup: 'RANGE',
  status: 'IN_TRADE',
  ownerAgent: 'trade-agent',
  trackerId: 't1',
  createdBy: 'test',
  mode: 'paper',
  body: { ...body(), pendingAdd: { barTs: BAR_TS, version: 2 } } as PlanBody,
  currentSl: 25860,
  currentTargets: [26050],
  lotsOpen: 1,
  lotsMax: 2,
  reEntriesUsed: 0,
  version: 3,
  validUntil: new Date('2026-12-01T10:00:00.000Z'),
  lastLookAt: null,
  nextLookAt: null,
  createdAt: new Date(NOW.getTime() - 3_600_000),
  updatedAt: new Date(NOW.getTime() - 60_000),
  ...over,
});

const leg = (over: Partial<PlanLegRow> = {}): PlanLegRow => ({
  id: 'leg-0',
  planId: 'p1',
  kind: 'ENTRY',
  mode: 'PAPER',
  signalOrderId: null,
  trackerId: null,
  exchange: 'NFO',
  token: '501',
  tradingsymbol: CONTRACT.tradingsymbol,
  lots: 1,
  qty: 75,
  price: 110,
  underlyingPrice: 25850,
  at: new Date(NOW.getTime() - 1_800_000),
  decidedBy: 'code',
  closedAt: null,
  exitPrice: null,
  pnl: null,
  charges: null,
  createdAt: new Date(NOW.getTime() - 1_800_000),
  ...over,
});

const factsOf = (p: TradePlanRow): PlanGateFacts => ({
  planId: p.id,
  status: p.status,
  direction: p.direction,
  mode: p.mode,
  lotsOpen: p.lotsOpen,
  lotsMax: p.lotsMax,
  reEntriesUsed: p.reEntriesUsed,
  reentriesToday: 0,
  reentryLossesToday: 0,
  currentSlUnderlying: p.currentSl,
  avgEntryUnderlying: 25850,
  worstCaseRupeesAfter: null,
  firstLotRiskRupees: null,
  ownerRestingOrder: null,
});

interface Rig {
  svc: PlanAddService;
  state: { plan: TradePlanRow };
  events: NewPlanEvent[];
  repo: Record<string, jest.Mock>;
  store: { resolvePendingAdd: jest.Mock };
  prisma: { signalOrder: { findMany: jest.Mock; findUnique: jest.Mock }; tradePlanLeg: { findMany: jest.Mock }; sentinelExitTrigger: { findFirst: jest.Mock } };
  executor: { place: jest.Mock };
  owner: { restingOn: jest.Mock };
  sessions: { withOwnerSession: jest.Mock };
  market: { master: jest.Mock };
}

function rig(
  o: {
    cfg?: TradePlansConfig;
    plan?: Partial<TradePlanRow>;
    legs?: PlanLegRow[];
    spot?: number;
    ltp?: number | null;
    resting?: boolean | null;
    orders?: unknown[];
    place?: jest.Mock;
    /** The first lot's entry order row (findUnique). */
    entryOrder?: Record<string, unknown> | null;
    /** Broker positions rows; null = unanswered. Default: the plan's 1 lot (+75) on NFO:501. */
    positions?: Array<Record<string, unknown>> | null;
    master?: unknown[];
    bound?: Array<{ signalOrderId: string }>;
    /** The newest ARMED UNDERLYING trigger of the tracker; default a LONG stop BELOW at the plan's SL. Error = unreadable. */
    armed?: { op: string; price: number } | null | Error;
    /** DESK_OPTION_DELTA: default a provider answering 0.5; null = unbound. */
    delta?: number | null;
  } = {},
): Rig {
  const state = { plan: planRow(o.plan) };
  const events: NewPlanEvent[] = [];
  const legs = o.legs ?? [leg()];
  const repo = {
    byId: jest.fn(async () => ({ ...state.plan })),
    facts: jest.fn(async () => factsOf(state.plan)),
    openLegs: jest.fn(async () => legs),
    addLeg: jest.fn(async () => 'leg-add'),
    closeLeg: jest.fn(async () => undefined),
    appendEvent: jest.fn(async (e: NewPlanEvent) => {
      events.push(e);
      return 'ev';
    }),
    updateWithEvents: jest.fn(async (_id: string, v: number, patch: PlanPatch, evs: NewPlanEvent[]) => {
      if (v !== state.plan.version) return null;
      state.plan = { ...state.plan, ...patch, version: v + 1 } as TradePlanRow;
      events.push(...evs);
      return { ...state.plan };
    }),
  };
  const store = {
    resolvePendingAdd: jest.fn(async () => {
      state.plan = { ...state.plan, body: { ...state.plan.body, pendingAdd: null } as PlanBody, version: state.plan.version + 1 };
      return { ok: true, plan: state.plan, effects: [] };
    }),
  };
  const prisma = {
    signalOrder: { findMany: jest.fn(async () => o.orders ?? []), findUnique: jest.fn(async () => (o.entryOrder === undefined ? null : o.entryOrder)) },
    tradePlanLeg: { findMany: jest.fn(async () => o.bound ?? []) },
    sentinelExitTrigger: {
      findFirst: jest.fn(async () => {
        if (o.armed instanceof Error) throw o.armed;
        return o.armed === undefined ? { op: 'BELOW', price: state.plan.currentSl } : o.armed;
      }),
    },
  };
  const deltas = o.delta === null ? null : { delta: jest.fn(async () => o.delta ?? 0.5) };
  const executor = { place: o.place ?? jest.fn(async () => ({ kind: 'PLACED', orderRowId: 'o1', brokerOrderId: 'b1' })) };
  const spot = o.spot ?? 25900;
  const positions = o.positions === undefined ? [{ exchange: 'NFO', symboltoken: '501', netqty: '75' }] : o.positions;
  const session = { getPositionsEnvelope: jest.fn(async () => (positions === null ? {} : { status: true, data: positions })) };
  const sessions = { withOwnerSession: jest.fn(async (_u: string, fn: (s: unknown) => Promise<unknown>) => fn(session)) };
  const market = {
    master: jest.fn(async () => o.master ?? []),
    underlyingRef: jest.fn(async () => ({ exchange: 'NSE', token: '26000', symbol: 'NIFTY' })),
    ltps: jest.fn(async () => new Map([['NSE:26000', spot]])),
  };
  const quotes = { ltp: jest.fn(async () => (o.ltp === undefined ? 140 : o.ltp)) };
  const owner = { restingOn: jest.fn(async () => (o.resting === undefined ? false : o.resting)) };
  const svc = new PlanAddService(repo as never, store as never, prisma as never, o.cfg ?? PAPER, executor as never, quotes as never, market as never, owner as never, deltas as never, ENV, sessions as never);
  return { svc, state, events, repo, store, prisma, executor, owner, sessions, market };
}

const pendingOf = (p: TradePlanRow) => (p.body as PlanBody & { pendingAdd?: unknown }).pendingAdd ?? null;

describe('PlanAddService.add', () => {
  it('add off → REFUSED ADD_OFF, no leg, no order, no state change but the pending ADD cleared', async () => {
    const r = rig({ cfg: ADD_OFF });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.status).toBe('REFUSED');
    expect(out.detail).toMatch(/^ADD_OFF/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
    expect(r.repo.updateWithEvents).not.toHaveBeenCalled();
    expect(r.executor.place).not.toHaveBeenCalled();
    expect(r.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', NOW, 'code', expect.stringMatching(/ADD_OFF/));
  });

  it('TRADE_PLANS off (all flags unset) → REFUSED ADD_OFF with no read and no write at all', async () => {
    const r = rig({ cfg: ALL_OFF });
    const out = await r.svc.add('p1', NOW, 'WAIT_MET');
    expect(out).toMatchObject({ status: 'REFUSED' });
    expect(out.detail).toMatch(/^ADD_OFF/);
    for (const m of Object.values(r.repo)) expect(m).not.toHaveBeenCalled();
    expect(r.store.resolvePendingAdd).not.toHaveBeenCalled();
    expect(r.prisma.signalOrder.findMany).not.toHaveBeenCalled();
    expect(r.owner.restingOn).not.toHaveBeenCalled();
  });

  it('LONG plan SL 25,840 below avg entry 25,850 → gate ADD_SL_NOT_AT_ENTRY, no leg, pending ADD cleared', async () => {
    const r = rig({ plan: { currentSl: 25840 } });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.status).toBe('REFUSED');
    expect(out.detail).toMatch(/^ADD_SL_NOT_AT_ENTRY/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
    expect(r.executor.place).not.toHaveBeenCalled();
    expect(r.state.plan.lotsOpen).toBe(1);
    expect(r.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', NOW, 'code', expect.stringMatching(/ADD_SL_NOT_AT_ENTRY/));
  });

  it('SL moved to 25,860 (≥ entry), lotsOpen 1 → paper ADD leg at the LTP, lotsOpen 2, pending ADD resolved', async () => {
    const r = rig();
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.status).toBe('DONE');
    expect(r.repo.addLeg).toHaveBeenCalledTimes(1);
    expect(r.repo.addLeg).toHaveBeenCalledWith(
      expect.objectContaining({ planId: 'p1', kind: 'ADD', mode: 'PAPER', token: '501', exchange: 'NFO', lots: 1, qty: 75, price: 140, underlyingPrice: 25900, signalOrderId: null }),
    );
    expect(r.state.plan.lotsOpen).toBe(2);
    expect(pendingOf(r.state.plan)).toBeNull();
    // The plan's SL / targets are untouched by an ADD.
    expect(r.state.plan.currentSl).toBe(25860);
    expect(r.state.plan.currentTargets).toEqual([26050]);
    expect(r.executor.place).not.toHaveBeenCalled();
    expect(r.events.some((e) => e.kind === 'LEG' && e.payload.kind === 'ADD' && e.payload.mode === 'PAPER')).toBe(true);
  });

  it('a live plan under TRADE_PLAN_ADD=paper still gets only a PAPER leg', async () => {
    const r = rig({ cfg: parseTradePlansConfig({ TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'paper' }), plan: { mode: 'live' } });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.status).toBe('DONE');
    expect(r.executor.place).not.toHaveBeenCalled();
    expect(r.repo.addLeg).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ADD', mode: 'PAPER' }));
    // lotsOpen stays the broker's 1 lot (the adoption sweep sets ledger = broker); the PAPER leg holds the paper lot.
    expect(r.state.plan.lotsOpen).toBe(1);
    expect(pendingOf(r.state.plan)).toBeNull();
  });

  it('a shadow plan (real position, TRADE_PLANS=shadow) gets the PAPER leg; lotsOpen stays the broker’s, a 2nd add is refused', async () => {
    const r = rig({ plan: { mode: 'shadow' } });
    expect((await r.svc.add('p1', NOW, 'AGENT')).status).toBe('DONE');
    expect(r.state.plan.lotsOpen).toBe(1);
    // The paper ADD leg is now open: committed lots = 2.
    r.repo.openLegs.mockResolvedValue([leg(), leg({ id: 'leg-add', kind: 'ADD', price: 140, underlyingPrice: 25900 })]);
    const again = await r.svc.add('p1', NOW, 'AGENT');
    expect(again.detail).toMatch(/^ADD_LOTS_MAX/);
    expect(r.repo.addLeg).toHaveBeenCalledTimes(1);
  });

  it('lotsOpen 2 → ADD_LOTS_MAX', async () => {
    const r = rig({ plan: { lotsOpen: 2 }, legs: [leg(), leg({ id: 'leg-1', kind: 'ADD', underlyingPrice: 25870 })] });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.status).toBe('REFUSED');
    expect(out.detail).toMatch(/^ADD_LOTS_MAX/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
    expect(r.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', NOW, 'code', expect.any(String));
  });

  it('an in-flight plan order counts: 1 open + 1 working → ADD_LOTS_MAX', async () => {
    const r = rig({ orders: [{ id: 'o9', status: 'PLACED', lots: 1, qty: 75, planIntent: 'ADD' }] });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.detail).toMatch(/^ADD_LOTS_MAX/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
  });

  it('owner resting order → OWNER_RESTING_ORDER; an unreadable book (unknown) refuses the same way', async () => {
    for (const resting of [true, null]) {
      const r = rig({ resting });
      const out = await r.svc.add('p1', NOW, 'AGENT');
      expect(out.status).toBe('REFUSED');
      expect(out.detail).toMatch(/^OWNER_RESTING_ORDER/);
      expect(r.owner.restingOn).toHaveBeenCalledWith(OWNER, 'NFO', '501');
      expect(r.repo.addLeg).not.toHaveBeenCalled();
      expect(r.executor.place).not.toHaveBeenCalled();
    }
  });

  it('add.allowed false → ADD_NOT_ALLOWED; plan not IN_TRADE → WRONG_STATUS', async () => {
    const r = rig({ plan: { body: body({ add: { allowed: false, minProfitRisk: 1.5, maxLots: 2 } }) } });
    expect((await r.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^ADD_NOT_ALLOWED/);
    const w = rig({ plan: { status: 'WATCHING', lotsOpen: 0 }, legs: [] });
    expect((await w.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^WRONG_STATUS/);
    expect(w.repo.addLeg).not.toHaveBeenCalled();
  });

  it('profit:risk below body.add.minProfitRisk → ADD_PROFIT_RISK_LOW (no target ahead → unknown, refused)', async () => {
    // 25,900 → target 25,950 = 50 vs SL 25,860 = 40 → 1.25 < 1.5
    const low = rig({ plan: { currentTargets: [25950] } });
    expect((await low.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^ADD_PROFIT_RISK_LOW/);
    const none = rig({ plan: { currentTargets: [] } });
    expect((await none.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^ADD_PROFIT_RISK/);
    expect(none.repo.addLeg).not.toHaveBeenCalled();
  });

  it("no add in the venue's last 30 minutes → LAST_30_MIN", async () => {
    const late = new Date('2026-12-01T09:45:00.000Z'); // 15:15 IST
    const r = rig();
    const out = await r.svc.add('p1', late, 'AGENT');
    expect(out.detail).toMatch(/^LAST_30_MIN/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
  });

  it('the worst case after the add above the first lot’s original risk → ADD_WORST_CASE', async () => {
    // First lot 25,850 with an original SL 25,830 (20 pts); new lot 25,900 → SL 25,860 = 40 pts (₹1,500 ≤ the ₹2,000
    // order cap, but above the first lot's ₹750).
    const r = rig({ plan: { body: { ...body({ sl: { underlying: 25830, premium: null, rule: 'tight' } }), pendingAdd: { barTs: BAR_TS, version: 2 } } as PlanBody } });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.detail).toMatch(/^ADD_WORST_CASE/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
  });

  it('same contract only: an open leg on another strike → CONTRACT_MISMATCH', async () => {
    const r = rig({ legs: [leg({ token: '502', tradingsymbol: 'NIFTY08DEC2626000CE' })] });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.detail).toMatch(/^CONTRACT_MISMATCH/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
  });

  it("live: place called with intent 'ADD', source 'plan' and the plan's own contract; no paper leg", async () => {
    const r = rig({ cfg: LIVE, plan: { mode: 'live' } });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.status).toBe('DONE');
    expect(r.executor.place).toHaveBeenCalledTimes(1);
    const arg = r.executor.place.mock.calls[0][0];
    expect(arg).toMatchObject({
      source: 'plan',
      intent: 'ADD',
      planId: 'p1',
      decisionId: `plan-add:p1:${BAR_TS}`,
      ownerUserId: OWNER,
      underlying: 'NIFTY',
      underlyingPrice: 25900,
      plan: expect.objectContaining({ exchange: 'NFO', token: '501', tradingsymbol: CONTRACT.tradingsymbol, lots: 1, qty: 75, side: 'BUY' }),
    });
    expect(arg.plan.riskRupees).toBeLessThanOrEqual(2000);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
    // The fill (hand-off) adds the lot and resolves the pending ADD, not the placement.
    expect(r.state.plan.lotsOpen).toBe(1);
    expect(r.store.resolvePendingAdd).not.toHaveBeenCalled();
  });

  it('live REJECTED / BLOCKED → pending ADD cleared (REJECTED); the rejection hook clears it for a later book rejection', async () => {
    const rej = rig({ cfg: LIVE, plan: { mode: 'live' }, place: jest.fn(async () => ({ kind: 'REJECTED', orderRowId: 'o1', reason: 'RMS margin' })) });
    const a = await rej.svc.add('p1', NOW, 'AGENT');
    expect(a.status).toBe('REJECTED');
    expect(rej.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', NOW, 'code', expect.stringMatching(/RMS margin/));
    const blk = rig({ cfg: LIVE, plan: { mode: 'live' }, place: jest.fn(async () => ({ kind: 'BLOCKED', orderRowId: null, reason: 'ORDER_GATE ADD_LOTS_MAX: x' })) });
    expect((await blk.svc.add('p1', NOW, 'AGENT')).status).toBe('BLOCKED');
    expect(blk.store.resolvePendingAdd).toHaveBeenCalled();
    const ok = rig({ cfg: LIVE, plan: { mode: 'live' } });
    await ok.svc.add('p1', NOW, 'AGENT');
    const hook = ok.executor.place.mock.calls[0][0].onRejected as (reason: string) => Promise<unknown>;
    expect(typeof hook).toBe('function');
    await hook('rejected later');
    expect(ok.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', expect.any(Date), 'code', expect.stringMatching(/rejected later/));
  });

  it('live executor throws → UNCERTAIN (the order may exist): pending ADD kept locked', async () => {
    const r = rig({ cfg: LIVE, plan: { mode: 'live' }, place: jest.fn(async () => { throw new Error('socket hang up'); }) });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.status).toBe('UNCERTAIN');
    expect(r.store.resolvePendingAdd).not.toHaveBeenCalled();
  });

  it('a paper plan under TRADE_PLAN_ADD=on never places a real order', async () => {
    const r = rig({ cfg: LIVE, plan: { mode: 'paper' } });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.status).toBe('DONE');
    expect(r.executor.place).not.toHaveBeenCalled();
    expect(r.repo.addLeg).toHaveBeenCalledWith(expect.objectContaining({ mode: 'PAPER' }));
  });

  // ---- review round 1 ----

  const withBody = (over: Partial<PlanBody>) => ({ body: { ...body(over), pendingAdd: { barTs: BAR_TS, version: 2 } } as PlanBody });

  it('null original SL and a leg with no entry order → ADD_WORST_CASE_UNKNOWN (no tautological cap)', async () => {
    const r = rig({ plan: withBody({ sl: { underlying: null, premium: null, rule: 'none' } }) });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.detail).toMatch(/^ADD_WORST_CASE_UNKNOWN/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
  });

  it('the first lot’s REAL risk comes from its entry order; new-lot risk above it → ADD_WORST_CASE; unreadable order → UNKNOWN', async () => {
    // Entry order: fill 110, premium SL 105, 75 units, 1 lot → ₹375 < the new lot's ~₹1,605.
    const small = rig({ legs: [leg({ signalOrderId: 'o-entry', mode: 'LIVE' })], entryOrder: { limitPrice: 110, fillPrice: 110, sl: 105, qty: 75, lots: 1, exchange: 'NFO', tradingsymbol: CONTRACT.tradingsymbol } });
    const a = await small.svc.add('p1', NOW, 'AGENT');
    expect(a.detail).toMatch(/^ADD_WORST_CASE:/);
    expect(a.detail).toMatch(/₹375/);
    expect(small.prisma.signalOrder.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'o-entry' } }));
    const missing = rig({ legs: [leg({ signalOrderId: 'o-entry', mode: 'LIVE' })], entryOrder: null });
    expect((await missing.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^ADD_WORST_CASE_UNKNOWN/);
    // A wide entry order (fill 110, SL 80 → ₹2,250) allows the add even with no original SL in the plan.
    const wide = rig({ plan: withBody({ sl: { underlying: null, premium: null, rule: 'none' } }), legs: [leg({ signalOrderId: 'o-entry', mode: 'LIVE' })], entryOrder: { limitPrice: 110, fillPrice: 110, sl: 80, qty: 75, lots: 1, exchange: 'NFO', tradingsymbol: CONTRACT.tradingsymbol } });
    expect((await wide.svc.add('p1', NOW, 'AGENT')).status).toBe('DONE');
  });

  it('risk-free in PREMIUM terms too: LTP decayed so the price at the SL is below the premium entry → ADD_PREMIUM_NOT_AT_ENTRY', async () => {
    // 125 − 0.5 × (25,900 − 25,860) = 105 < entry 110, although the underlying SL 25,860 ≥ entry 25,850.
    const r = rig({ ltp: 125 });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.detail).toMatch(/^ADD_PREMIUM_NOT_AT_ENTRY/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
  });

  it('direction ↔ contract kind: a SHORT plan on a CE → CONTRACT_DIRECTION', async () => {
    const r = rig({ plan: { direction: 'SHORT', currentSl: 25950, currentTargets: [25700] } });
    expect((await r.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^CONTRACT_DIRECTION/);
  });

  it('never on an option expiring today; expiry unknown → EXPIRY_UNKNOWN; the master’s expiry is used when the plan has none', async () => {
    const today = rig({ plan: withBody({ contract: { ...CONTRACT, expiry: '2026-12-01' } }) });
    expect((await today.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^EXPIRY_DAY/);
    const unknown = rig({ plan: withBody({ contract: { ...CONTRACT, expiry: null } }) });
    expect((await unknown.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^EXPIRY_UNKNOWN/);
    const fromMaster = rig({ plan: withBody({ contract: { ...CONTRACT, expiry: null } }), master: [{ exch_seg: 'NFO', token: '501', expiry: '08DEC2026', lotsize: '75' }] });
    expect((await fromMaster.svc.add('p1', NOW, 'AGENT')).status).toBe('DONE');
  });

  it('a PARTIAL with a fill counts as filled (unbound), never as in flight', async () => {
    const r = rig({ orders: [{ id: 'o9', status: 'PARTIAL', lots: 1, qty: 75, planIntent: 'ADD', filledAt: NOW, fillQty: 30 }] });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.detail).toMatch(/^ADD_LOTS_MAX/);
    expect(out.detail).toMatch(/in flight 0, filled unbound 1/);
  });

  it('paper: the leg is written FIRST; a lost plan write closes it flat and refuses PLAN_MOVED', async () => {
    const ok = rig();
    await ok.svc.add('p1', NOW, 'AGENT');
    expect(ok.repo.addLeg.mock.invocationCallOrder[0]).toBeLessThan(ok.repo.updateWithEvents.mock.invocationCallOrder[0]);
    const moved = rig();
    moved.repo.updateWithEvents.mockResolvedValue(null);
    const out = await moved.svc.add('p1', NOW, 'AGENT');
    expect(out.detail).toMatch(/^PLAN_MOVED/);
    expect(moved.repo.closeLeg).toHaveBeenCalledWith('leg-add', expect.objectContaining({ exitPrice: 140, pnl: 0, charges: 0 }));
  });

  it('live: the broker net position must equal the held lots × lot size; unreadable → OWNER_POSITION_UNKNOWN', async () => {
    const unread = rig({ cfg: LIVE, plan: { mode: 'live' }, positions: null });
    expect((await unread.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^OWNER_POSITION_UNKNOWN/);
    expect(unread.executor.place).not.toHaveBeenCalled();
    const extra = rig({ cfg: LIVE, plan: { mode: 'live' }, positions: [{ exchange: 'NFO', symboltoken: '501', netqty: '150' }] });
    expect((await extra.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^OWNER_POSITION_MISMATCH/);
    expect(extra.executor.place).not.toHaveBeenCalled();
    // Paper never reads the broker positions.
    const paper = rig();
    await paper.svc.add('p1', NOW, 'AGENT');
    expect(paper.sessions.withOwnerSession).not.toHaveBeenCalled();
  });

  it('live: a CANCELLED / unresolved order with no fill releases the pending ADD through onUnfilled', async () => {
    const r = rig({ cfg: LIVE, plan: { mode: 'live' } });
    await r.svc.add('p1', NOW, 'AGENT');
    const hook = r.executor.place.mock.calls[0][0].onUnfilled as (reason: string) => Promise<unknown>;
    expect(typeof hook).toBe('function');
    expect(r.store.resolvePendingAdd).not.toHaveBeenCalled();
    await hook('unfilled after 60 s — cancelled');
    expect(r.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', expect.any(Date), 'code', expect.stringMatching(/unfilled.*cancelled/));
  });

  // ---- final fix wave ----

  it('item 3: a live ADD needs the SL ARMED — an ARMED UNDERLYING trigger at or tighter than currentSl; else SL_NOT_ARMED', async () => {
    // none armed / unreadable / looser than the plan's SL / the wrong side → refused, nothing sent
    for (const armed of [null, new Error('db down'), { op: 'BELOW', price: 25850 }, { op: 'ABOVE', price: 25860 }]) {
      const r = rig({ cfg: LIVE, plan: { mode: 'live' }, armed });
      const out = await r.svc.add('p1', NOW, 'AGENT');
      expect(out.detail).toMatch(/^SL_NOT_ARMED/);
      expect(r.executor.place).not.toHaveBeenCalled();
      expect(r.store.resolvePendingAdd).toHaveBeenCalled();
    }
    // at the SL / tighter → placed; the read is the tracker's newest ARMED UNDERLYING trigger
    for (const price of [25860, 25870]) {
      const r = rig({ cfg: LIVE, plan: { mode: 'live' }, armed: { op: 'BELOW', price } });
      expect((await r.svc.add('p1', NOW, 'AGENT')).status).toBe('DONE');
      expect(r.prisma.sentinelExitTrigger.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { trackerId: 't1', status: 'ARMED', instrument: 'UNDERLYING' }, orderBy: { createdAt: 'desc' } }),
      );
    }
    // no tracker → refused
    const noTracker = rig({ cfg: LIVE, plan: { mode: 'live', trackerId: null } });
    expect((await noTracker.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^SL_NOT_ARMED/);
    // SHORT: ABOVE at/below the SL counts
    const FUT = { exchange: 'NFO', token: '700', tradingsymbol: 'LUPIN29DEC26FUT', lotSize: 10, tick: 0.05, kind: 'FUT' as const, expiry: '2026-12-29' };
    const short = (armed: { op: string; price: number }) =>
      rig({
        cfg: LIVE,
        plan: { mode: 'live', direction: 'SHORT', underlying: 'LUPIN', currentSl: 2040, currentTargets: [1800], ...withBody({ contract: FUT, sl: { underlying: 2110, premium: null, rule: 'swing high' } }) },
        legs: [leg({ token: '700', tradingsymbol: FUT.tradingsymbol, qty: 10, price: 2060, underlyingPrice: 2050, signalOrderId: 'o-entry', mode: 'LIVE' })],
        entryOrder: { limitPrice: 2060, fillPrice: 2060, sl: 2140, qty: 10, lots: 1, exchange: 'NFO', tradingsymbol: FUT.tradingsymbol },
        spot: 1990,
        ltp: 2000,
        positions: [{ exchange: 'NFO', symboltoken: '700', netqty: '-10' }],
        armed,
      });
    expect((await short({ op: 'ABOVE', price: 2040 }).svc.add('p1', NOW, 'AGENT')).status).toBe('DONE');
    expect((await short({ op: 'ABOVE', price: 2050 }).svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^SL_NOT_ARMED/);
  });

  it('item 3: a PAPER add never reads the armed trigger (unaffected)', async () => {
    const r = rig({ armed: null });
    expect((await r.svc.add('p1', NOW, 'AGENT')).status).toBe('DONE');
    expect(r.prisma.sentinelExitTrigger.findFirst).not.toHaveBeenCalled();
  });

  it('item 4: delta unknown (DESK_OPTION_DELTA unbound) → delta 1.0 for the ₹ risk and the premium-SL check (conservative)', async () => {
    // LTP 140: 0.5 delta → 140 − 20 = 120 ≥ entry 110 (passes); delta 1 → 140 − 40 = 100 < 110.
    expect((await rig({ delta: 0.5 }).svc.add('p1', NOW, 'AGENT')).status).toBe('DONE');
    const unbound = rig({ delta: null });
    expect((await unbound.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^ADD_PREMIUM_NOT_AT_ENTRY/);
    expect(unbound.repo.addLeg).not.toHaveBeenCalled();
    // LTP 200 clears the premium check; the 1-lot risk at delta 1 is 40 pts × 75 = ₹3,000 > the ₹2,000 cap.
    const risky = rig({ delta: null, ltp: 200 });
    expect((await risky.svc.add('p1', NOW, 'AGENT')).detail).toMatch(/^RISK_PER_ORDER/);
    expect((await rig({ delta: 0.5, ltp: 200 }).svc.add('p1', NOW, 'AGENT')).status).toBe('DONE');
  });

  it('item 9: placeLive re-checks the REAL order risk + open-lots loss against the first lot → ADD_WORST_CASE, nothing sent', async () => {
    type Live = { placeLive: (x: unknown, n: Date) => Promise<{ status: string; detail: string }> };
    const r = rig({ cfg: LIVE, plan: { mode: 'live' } });
    const ready = {
      plan: { ...r.state.plan },
      contract: { ...CONTRACT },
      premium: 140,
      spot: 25900,
      sl: 25860,
      risk: 1500,
      risk2: { openLotsLossRupees: -375 },
      first: 900,
      held: 1,
      pr: 2,
      barTs: BAR_TS,
      cause: 'AGENT',
    };
    const out = await (r.svc as unknown as Live).placeLive(ready, NOW);
    expect(out.status).toBe('REFUSED');
    expect(out.detail).toMatch(/^ADD_WORST_CASE: order risk ₹[\d.]+ \+ open lots ₹0 = ₹[\d.]+ > the first lot's risk ₹900/);
    expect(r.executor.place).not.toHaveBeenCalled();
    expect(r.sessions.withOwnerSession).not.toHaveBeenCalled();
    expect(r.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', NOW, 'code', expect.stringMatching(/^ADD_WORST_CASE/));
    // An open-lots LOSS at the SL is added on top: a ₹600 order alone fits ₹900, + ₹375 open loss does not.
    const r2 = rig({ cfg: LIVE, plan: { mode: 'live' } });
    const out2 = await (r2.svc as unknown as Live).placeLive({ ...ready, risk: 600, risk2: { openLotsLossRupees: 375 } }, NOW);
    expect(out2.detail).toMatch(/^ADD_WORST_CASE/);
    expect(r2.executor.place).not.toHaveBeenCalled();
    // The same order with no open loss fits → it goes on to the broker checks and is placed.
    const r3 = rig({ cfg: LIVE, plan: { mode: 'live' } });
    expect((await (r3.svc as unknown as Live).placeLive({ ...ready, risk: 600, risk2: { openLotsLossRupees: -375 } }, NOW)).status).toBe('DONE');
  });

  it('live SHORT future: a SELL ADD on the plan’s own future, sized against the entry order’s real risk', async () => {
    const FUT = { exchange: 'NFO', token: '700', tradingsymbol: 'LUPIN29DEC26FUT', lotSize: 10, tick: 0.05, kind: 'FUT' as const, expiry: '2026-12-29' };
    const r = rig({
      cfg: LIVE,
      plan: { mode: 'live', direction: 'SHORT', underlying: 'LUPIN', currentSl: 2040, currentTargets: [1800], ...withBody({ contract: FUT, sl: { underlying: 2110, premium: null, rule: 'swing high' } }) },
      legs: [leg({ token: '700', tradingsymbol: FUT.tradingsymbol, qty: 10, price: 2060, underlyingPrice: 2050, signalOrderId: 'o-entry', mode: 'LIVE' })],
      entryOrder: { limitPrice: 2060, fillPrice: 2060, sl: 2140, qty: 10, lots: 1, exchange: 'NFO', tradingsymbol: FUT.tradingsymbol },
      spot: 1990,
      ltp: 2000,
      positions: [{ exchange: 'NFO', symboltoken: '700', netqty: '-10' }],
      armed: { op: 'ABOVE', price: 2040 },
    });
    const out = await r.svc.add('p1', NOW, 'AGENT');
    expect(out.status).toBe('DONE');
    const arg = r.executor.place.mock.calls[0][0];
    expect(arg).toMatchObject({ intent: 'ADD', source: 'plan', plan: expect.objectContaining({ side: 'SELL', token: '700', lots: 1, qty: 10 }) });
    expect(arg.plan.sl).toBeGreaterThan(arg.plan.limitPrice);
    expect(arg.plan.riskRupees).toBeLessThanOrEqual(800);
  });
});

describe('sweepPendingAdds', () => {
  const B = BAR_TS;
  const pendingPlan = (over: Partial<TradePlanRow> = {}) => planRow({ body: { ...body(), pendingAdd: { barTs: B, version: 2 } } as PlanBody, ...over });
  const deps = (orders: unknown[], bound: unknown[] = []) => ({
    store: { resolvePendingAdd: jest.fn(async () => ({ ok: true })) },
    prisma: { signalOrder: { findMany: jest.fn(async () => orders) }, tradePlanLeg: { findMany: jest.fn(async () => bound) } },
    fillWaitSec: 60,
    alert: jest.fn(async () => true),
    alerted: new Set<string>(),
  });
  const OLD = new Date(B + 2 * BAR_MS + 61_000);
  const YOUNG = new Date(B + BAR_MS + 30_000);

  it('no ADD order and older than 1 bar + fill wait → REJECTED ADD_NO_ORDER; a young ask is left', async () => {
    const d = deps([]);
    expect(await sweepPendingAdds(d as never, [pendingPlan()], OLD)).toMatchObject({ released: 1 });
    expect(d.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', OLD, 'code', expect.stringMatching(/^ADD_NO_ORDER/));
    const y = deps([]);
    expect(await sweepPendingAdds(y as never, [pendingPlan()], YOUNG)).toMatchObject({ released: 0, kept: 1 });
    expect(y.store.resolvePendingAdd).not.toHaveBeenCalled();
  });

  it('REJECTED / CANCELLED / FAILED with no fill → REJECTED ADD_ORDER_DEAD', async () => {
    const d = deps([{ id: 'o1', status: 'CANCELLED', fillQty: null, filledAt: null }, { id: 'o2', status: 'REJECTED', fillQty: 0, filledAt: null }]);
    await sweepPendingAdds(d as never, [pendingPlan()], YOUNG);
    expect(d.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', YOUNG, 'code', expect.stringMatching(/^ADD_ORDER_DEAD/));
  });

  it('FILLED / PARTIAL-with-fill and bound → FILLED; filled but unbound → left for the hand-off', async () => {
    const d = deps([{ id: 'o1', status: 'PARTIAL', fillQty: 30, filledAt: NOW }], [{ signalOrderId: 'o1' }]);
    expect(await sweepPendingAdds(d as never, [pendingPlan()], YOUNG)).toMatchObject({ filled: 1 });
    expect(d.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'FILLED', YOUNG, 'code', expect.any(String));
    const u = deps([{ id: 'o1', status: 'FILLED', fillQty: 75, filledAt: NOW }], []);
    expect(await sweepPendingAdds(u as never, [pendingPlan()], OLD)).toMatchObject({ kept: 1 });
    expect(u.store.resolvePendingAdd).not.toHaveBeenCalled();
  });

  it('CLAIMED / PLACED → left; UNCERTAIN → kept locked with ONE ops alert across passes', async () => {
    const w = deps([{ id: 'o1', status: 'PLACED', fillQty: null, filledAt: null }]);
    await sweepPendingAdds(w as never, [pendingPlan()], OLD);
    expect(w.store.resolvePendingAdd).not.toHaveBeenCalled();
    const d = deps([{ id: 'o7', status: 'UNCERTAIN', fillQty: null, filledAt: null }]);
    await sweepPendingAdds(d as never, [pendingPlan()], OLD);
    await sweepPendingAdds(d as never, [pendingPlan()], OLD);
    expect(d.store.resolvePendingAdd).not.toHaveBeenCalled();
    expect(d.alert).toHaveBeenCalledTimes(1);
    expect(d.alert).toHaveBeenCalledWith('plan-add-uncertain:o7', expect.stringMatching(/UNCERTAIN/));
  });

  it('the session ended with no order → REJECTED ADD_SESSION_END (even before the age rule)', async () => {
    // Asked on the 15:15 IST bar (close 15:30); 15:31 IST: NSE closed, only 1 min old.
    const bar = new Date('2026-12-01T09:45:00.000Z').getTime();
    const d = deps([]);
    const p = planRow({ body: { ...body(), pendingAdd: { barTs: bar, version: 2 } } as PlanBody });
    await sweepPendingAdds(d as never, [p], new Date('2026-12-01T10:01:00.000Z'));
    expect(d.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', expect.any(Date), 'code', expect.stringMatching(/^ADD_SESSION_END/));
  });

  it('plans without a pending ADD, or not IN_TRADE, are not read', async () => {
    const d = deps([]);
    await sweepPendingAdds(d as never, [planRow({ body: body() }), pendingPlan({ status: 'WATCHING' })], OLD);
    expect(d.prisma.signalOrder.findMany).not.toHaveBeenCalled();
  });
});

describe('sweepClaimOrphans (final-fix item 7)', () => {
  const T = new Date('2026-12-01T06:00:00.000Z');
  const old = new Date(T.getTime() - 11 * 60_000);
  const row = (over: Record<string, unknown> = {}) => ({ id: 'o1', userId: OWNER, orderTag: 'sgabc', planId: 'p1', status: 'CLAIMED', createdAt: old, ...over });
  const deps = (rows: unknown[], book: unknown[] | null | Error | undefined) => ({
    prisma: {
      signalOrder: {
        findMany: jest.fn(async () => rows),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
    },
    orderBook:
      book === undefined
        ? undefined
        : jest.fn(async () => {
            if (book instanceof Error) throw book;
            return book;
          }),
    logged: new Set<string>(),
    log: jest.fn(),
  });

  it('a plan CLAIMED row older than 10 min whose ordertag is not in the broker book → FAILED CLAIM_ORPHAN (guarded on CLAIMED)', async () => {
    const d = deps([row()], [{ ordertag: 'other', orderid: '9', status: 'complete' }]);
    expect(await sweepClaimOrphans(d as never, T)).toEqual({ failed: 1, kept: 0 });
    const q = (d.prisma.signalOrder.findMany.mock.calls as unknown as Array<[{ where: Record<string, unknown> }]>)[0][0];
    expect(q.where).toEqual({ planId: { not: null }, status: 'CLAIMED', createdAt: { lt: new Date(T.getTime() - 10 * 60_000) } });
    expect(d.prisma.signalOrder.updateMany).toHaveBeenCalledWith({
      where: { id: 'o1', status: 'CLAIMED' },
      data: { status: 'FAILED', statusReason: expect.stringMatching(/^CLAIM_ORPHAN/) },
    });
    expect(d.orderBook).toHaveBeenCalledWith(OWNER);
  });

  it('the ordertag IS in the book → left (the order exists: the executor / resume settles it)', async () => {
    const d = deps([row()], [{ ordertag: 'sgabc', orderid: '9', status: 'open' }]);
    expect(await sweepClaimOrphans(d as never, T)).toEqual({ failed: 0, kept: 1 });
    expect(d.prisma.signalOrder.updateMany).not.toHaveBeenCalled();
  });

  it('a young CLAIMED row (JS re-check of the age) is never touched', async () => {
    const d = deps([row({ createdAt: new Date(T.getTime() - 5 * 60_000) })], []);
    expect(await sweepClaimOrphans(d as never, T)).toEqual({ failed: 0, kept: 1 });
    expect(d.prisma.signalOrder.updateMany).not.toHaveBeenCalled();
  });

  it('unreadable book (null / throws / no reader) → left, logged ONCE across passes', async () => {
    for (const book of [null, new Error('timeout')]) {
      const d = deps([row()], book);
      await sweepClaimOrphans(d as never, T);
      await sweepClaimOrphans(d as never, T);
      expect(d.prisma.signalOrder.updateMany).not.toHaveBeenCalled();
      expect(d.log).toHaveBeenCalledTimes(1);
      expect(d.log.mock.calls[0][0]).toMatch(/order book unreadable/);
    }
    const none = deps([row()], undefined);
    await sweepClaimOrphans(none as never, T);
    await sweepClaimOrphans(none as never, T);
    expect(none.prisma.signalOrder.findMany).not.toHaveBeenCalled();
    expect(none.log).toHaveBeenCalledTimes(1);
  });

  it('sweepPendingAdds runs the orphan sweep first when a book reader is wired: the freed ADD is then released', async () => {
    const B = BAR_TS;
    const plan = planRow({ body: { ...body(), pendingAdd: { barTs: B, version: 2 } } as PlanBody });
    const later = new Date(B + 2 * BAR_MS + 61_000);
    const orders = [{ id: 'o1', userId: OWNER, orderTag: 'sgabc', planId: 'p1', status: 'CLAIMED', createdAt: new Date(later.getTime() - 11 * 60_000), fillQty: null, filledAt: null }];
    const d = {
      store: { resolvePendingAdd: jest.fn(async () => ({ ok: true })) },
      prisma: {
        signalOrder: {
          findMany: jest.fn(async (a: { where: { status?: unknown } }) => (a.where.status === 'CLAIMED' ? orders : orders.map((o) => ({ ...o })))),
          updateMany: jest.fn(async () => {
            orders[0].status = 'FAILED';
            return { count: 1 };
          }),
        },
        tradePlanLeg: { findMany: jest.fn(async () => []) },
      },
      fillWaitSec: 60,
      orderBook: jest.fn(async () => []),
      logged: new Set<string>(),
    };
    await sweepPendingAdds(d as never, [plan], later);
    expect(d.prisma.signalOrder.updateMany).toHaveBeenCalledTimes(1);
    expect(d.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', later, 'code', expect.stringMatching(/^ADD_ORDER_DEAD/));
  });
});
