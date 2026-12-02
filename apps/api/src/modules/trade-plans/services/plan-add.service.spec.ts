import { BAR_MS, type NewPlanEvent, type PlanBody, type PlanGateFacts, type PlanPatch, type TradePlanRow } from '../domain/plan.types';
import type { PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { PlanAddService } from './plan-add.service';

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
  prisma: { signalOrder: { findMany: jest.Mock }; tradePlanLeg: { findMany: jest.Mock } };
  executor: { place: jest.Mock };
  owner: { restingOn: jest.Mock };
}

function rig(
  o: { cfg?: TradePlansConfig; plan?: Partial<TradePlanRow>; legs?: PlanLegRow[]; spot?: number; ltp?: number | null; resting?: boolean | null; orders?: unknown[]; place?: jest.Mock } = {},
): Rig {
  const state = { plan: planRow(o.plan) };
  const events: NewPlanEvent[] = [];
  const legs = o.legs ?? [leg()];
  const repo = {
    byId: jest.fn(async () => ({ ...state.plan })),
    facts: jest.fn(async () => factsOf(state.plan)),
    openLegs: jest.fn(async () => legs),
    addLeg: jest.fn(async () => 'leg-add'),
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
  const prisma = { signalOrder: { findMany: jest.fn(async () => o.orders ?? []) }, tradePlanLeg: { findMany: jest.fn(async () => []) } };
  const executor = { place: o.place ?? jest.fn(async () => ({ kind: 'PLACED', orderRowId: 'o1', brokerOrderId: 'b1' })) };
  const spot = o.spot ?? 25900;
  const market = {
    master: jest.fn(async () => []),
    underlyingRef: jest.fn(async () => ({ exchange: 'NSE', token: '26000', symbol: 'NIFTY' })),
    ltps: jest.fn(async () => new Map([['NSE:26000', spot]])),
  };
  const quotes = { ltp: jest.fn(async () => (o.ltp === undefined ? 140 : o.ltp)) };
  const owner = { restingOn: jest.fn(async () => (o.resting === undefined ? false : o.resting)) };
  const svc = new PlanAddService(repo as never, store as never, prisma as never, o.cfg ?? PAPER, executor as never, quotes as never, market as never, owner as never, null, ENV);
  return { svc, state, events, repo, store, prisma, executor, owner };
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
});
