import { BAR_MS, type NewPlanEvent, type PlanBody, type PlanGateFacts, type PlanPatch, type TradePlanRow } from '../domain/plan.types';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { PlanReentryService } from './plan-reentry.service';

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
const PAPER = parseTradePlansConfig({ TRADE_PLANS: 'shadow', TRADE_PLAN_REENTRY: 'paper' });
const LIVE = parseTradePlansConfig({ TRADE_PLANS: 'on', TRADE_PLAN_REENTRY: 'on' });
const OFF = parseTradePlansConfig({});

const opt = (name: string, strike: number, kind: 'CE' | 'PE', token: string, expiry = '08DEC2026', lot = '75', type = 'OPTIDX') => ({
  exch_seg: 'NFO',
  name,
  instrumenttype: type,
  symbol: `${name}${expiry.slice(0, 5)}${expiry.slice(7)}${strike}${kind}`,
  token,
  expiry,
  strike: String(strike * 100),
  lotsize: lot,
  tick_size: '5',
});
const MASTER = [
  opt('NIFTY', 25800, 'CE', '500'),
  opt('NIFTY', 25900, 'CE', '501'),
  opt('NIFTY', 26000, 'CE', '502'),
  opt('NIFTY', 25900, 'CE', '401', '01DEC2026'), // expires today
  opt('LUPIN', 2000, 'CE', '701', '29DEC2026', '425', 'OPTSTK'),
  opt('LUPIN', 2050, 'CE', '702', '29DEC2026', '425', 'OPTSTK'),
  opt('LUPIN', 2100, 'CE', '703', '29DEC2026', '425', 'OPTSTK'),
];

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'DEFAULT',
  underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
  contract: { exchange: 'NFO', token: '501', tradingsymbol: 'NIFTY08DEC2625900CE', lotSize: 75, tick: 0.05, kind: 'CE', expiry: '2026-12-08' },
  entry: null,
  sl: { underlying: 25860, premium: null, rule: 'swing low' },
  targets: { underlying: [26050], premium: [], rule: 'range high' },
  trail: { rule: 'NONE' },
  add: { allowed: false, minProfitRisk: 1.5, maxLots: 2 },
  book: { rule: 'at target' },
  reentry: { max: 4 },
  waitFor: null,
  standAside: null,
  range: null,
  expiresAt: '2026-12-01T10:00:00.000Z',
  source: 'DEFAULT_SIGNAL',
  ...over,
});

const planRow = (over: Partial<TradePlanRow> = {}): TradePlanRow => ({
  id: 'p1',
  userId: OWNER,
  underlying: 'NIFTY',
  direction: 'LONG',
  setup: 'DEFAULT',
  status: 'ENTRY_PENDING',
  ownerAgent: 'trade-agent',
  trackerId: 't0',
  createdBy: 'test',
  mode: 'paper',
  body: body(),
  currentSl: 25860,
  currentTargets: [26050],
  lotsOpen: 0,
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

const factsOf = (p: TradePlanRow, over: Partial<PlanGateFacts> = {}): PlanGateFacts => ({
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
  avgEntryUnderlying: null,
  worstCaseRupeesAfter: null,
  firstLotRiskRupees: null,
  ownerRestingOrder: null,
  ...over,
});

interface Rig {
  svc: PlanReentryService;
  state: { plan: TradePlanRow };
  events: NewPlanEvent[];
  repo: Record<string, jest.Mock>;
  store: { apply: jest.Mock };
  prisma: { signalOrder: { findMany: jest.Mock }; tradePlanLeg: { findMany: jest.Mock } };
  executor: { place: jest.Mock };
  owner: { restingOn: jest.Mock };
  quotes: { ltp: jest.Mock };
}

function rig(o: { cfg?: TradePlansConfig; plan?: Partial<TradePlanRow>; facts?: Partial<PlanGateFacts>; spot?: Record<string, number>; ltp?: Record<string, number>; resting?: boolean | null } = {}): Rig {
  const state = { plan: planRow(o.plan) };
  const events: NewPlanEvent[] = [];
  const repo = {
    byId: jest.fn(async () => ({ ...state.plan })),
    facts: jest.fn(async () => factsOf(state.plan, o.facts)),
    openLegs: jest.fn(async () => []),
    addLeg: jest.fn(async () => 'leg-1'),
    appendEvent: jest.fn(async (e: NewPlanEvent) => {
      events.push(e);
      return 'ev';
    }),
    updateWithEvents: jest.fn(async (id: string, v: number, patch: PlanPatch, evs: NewPlanEvent[]) => {
      if (v !== state.plan.version) return null;
      state.plan = { ...state.plan, ...patch, version: v + 1 } as TradePlanRow;
      events.push(...evs);
      return { ...state.plan };
    }),
  };
  const store = { apply: jest.fn(async () => ({ ok: true, plan: state.plan, effects: [] })) };
  const prisma = { signalOrder: { findMany: jest.fn(async () => []) }, tradePlanLeg: { findMany: jest.fn(async () => []) } };
  const executor = { place: jest.fn(async () => ({ kind: 'PLACED', orderRowId: 'o1', brokerOrderId: 'b1' })) };
  const spot = o.spot ?? { 'NSE:26000': 25900, 'NSE:10440': 2050 };
  const market = {
    master: jest.fn(async () => MASTER),
    underlyingRef: jest.fn(async (u: string) => (u === 'LUPIN' ? { exchange: 'NSE', token: '10440', symbol: 'LUPIN-EQ' } : { exchange: 'NSE', token: '26000', symbol: 'NIFTY' })),
    ltps: jest.fn(async (refs: Array<{ exchange: string; token: string }>) => {
      const m = new Map<string, number>();
      for (const r of refs) {
        const k = `${r.exchange.toUpperCase()}:${r.token}`;
        if (spot[k] !== undefined) m.set(k, spot[k]);
      }
      return m;
    }),
    isOpen: jest.fn(() => true),
    minutesToClose: jest.fn(() => 270),
  };
  const prices = o.ltp ?? { '501': 118, '500': 160, '502': 80, '702': 40 };
  const quotes = { ltp: jest.fn(async (_u: string, token: string) => prices[token] ?? null) };
  const owner = { restingOn: jest.fn(async () => (o.resting === undefined ? false : o.resting)) };
  const svc = new PlanReentryService(
    repo as never,
    store as never,
    prisma as never,
    o.cfg ?? PAPER,
    executor as never,
    quotes as never,
    market as never,
    owner as never,
    null,
    null,
    null,
    ENV,
  );
  return { svc, state, events, repo, store, prisma, executor, owner, quotes };
}

const statusEvents = (r: Rig) => r.events.filter((e) => e.kind === 'STATUS');

describe('PlanReentryService.reenter', () => {
  it('reentry off → REFUSED REENTRY_OFF, no read, no leg, no state change', async () => {
    const r = rig({ cfg: OFF });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('REFUSED');
    expect(out.detail).toMatch(/^REENTRY_OFF/);
    expect(r.repo.byId).not.toHaveBeenCalled();
    expect(r.repo.addLeg).not.toHaveBeenCalled();
    expect(r.repo.updateWithEvents).not.toHaveBeenCalled();
    expect(r.repo.appendEvent).not.toHaveBeenCalled();
    expect(r.executor.place).not.toHaveBeenCalled();
  });

  it('paper → PAPER REENTRY leg at LTP 118, reEntriesUsed 0 → 1, status IN_TRADE, no broker', async () => {
    const r = rig();
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('DONE');
    expect(r.repo.addLeg).toHaveBeenCalledTimes(1);
    expect(r.repo.addLeg).toHaveBeenCalledWith(
      expect.objectContaining({ planId: 'p1', kind: 'REENTRY', mode: 'PAPER', price: 118, lots: 1, qty: 75, token: '501', underlyingPrice: 25900, signalOrderId: null, decidedBy: 'code' }),
    );
    expect(r.state.plan).toMatchObject({ status: 'IN_TRADE', reEntriesUsed: 1, lotsOpen: 1 });
    expect(r.executor.place).not.toHaveBeenCalled();
    expect(statusEvents(r)[0].payload).toMatchObject({ from: 'ENTRY_PENDING', to: 'IN_TRADE' });
  });

  it('paper on a live-mode plan under TRADE_PLAN_REENTRY=paper → still paper (no broker)', async () => {
    const r = rig({ cfg: parseTradePlansConfig({ TRADE_PLANS: 'on', TRADE_PLAN_REENTRY: 'paper' }), plan: { mode: 'live' } });
    const out = await r.svc.reenter('p1', NOW, 'AGENT');
    expect(out.status).toBe('DONE');
    expect(r.executor.place).not.toHaveBeenCalled();
    expect(r.repo.addLeg).toHaveBeenCalledWith(expect.objectContaining({ mode: 'PAPER', decidedBy: 'trade-agent' }));
  });

  it('paper with reentriesToday 6 → no leg, back to WATCHING with STATUS REENTRY_PER_DAY', async () => {
    const r = rig({ facts: { reentriesToday: 6 } });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('REFUSED');
    expect(out.detail).toMatch(/REENTRY_PER_DAY/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
    expect(r.state.plan.status).toBe('WATCHING');
    expect(statusEvents(r)[0].payload).toMatchObject({ from: 'ENTRY_PENDING', to: 'WATCHING', limit: 'REENTRY_PER_DAY' });
  });

  it('re-entries per plan used up → REENTRY_PER_PLAN, no leg', async () => {
    const r = rig({ plan: { reEntriesUsed: 4 } });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.detail).toMatch(/REENTRY_PER_PLAN/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
  });

  it('3 losing re-entries today → REENTRY_LOSS_STOP, no leg', async () => {
    const r = rig({ facts: { reentryLossesToday: 3 } });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.detail).toMatch(/REENTRY_LOSS_STOP/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
  });

  it('a plan order still in flight → REFUSED IN_FLIGHT, plan left ENTRY_PENDING (the order may fill)', async () => {
    const r = rig();
    r.prisma.signalOrder.findMany.mockResolvedValue([{ id: 'o9', status: 'PLACED', lots: 1, qty: 75, planIntent: 'REENTRY' }]);
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.detail).toMatch(/IN_FLIGHT/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
    expect(r.state.plan.status).toBe('ENTRY_PENDING');
  });

  it('not WATCHING / ENTRY_PENDING → REFUSED WRONG_STATUS, nothing written', async () => {
    const r = rig({ plan: { status: 'IN_TRADE', lotsOpen: 1 } });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.detail).toMatch(/WRONG_STATUS/);
    expect(r.repo.updateWithEvents).not.toHaveBeenCalled();
    expect(r.repo.addLeg).not.toHaveBeenCalled();
  });

  it('null SL → STAND_ASIDE NO_SL through PlanStore, no leg', async () => {
    const r = rig({ plan: { currentSl: null } });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('STAND_ASIDE');
    expect(out.detail).toMatch(/^NO_SL/);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
    expect(r.store.apply).toHaveBeenCalledWith('p1', expect.objectContaining({ decision: expect.objectContaining({ action: 'STAND_ASIDE' }) }), expect.objectContaining({ actor: 'code' }));
  });

  it('live: 1-lot risk ~2,400 > 2,000 → STAND_ASIDE RISK_OVER_CAP, place not called (no lot shrink)', async () => {
    // |25900 − 25838| × 0.5 × 75 = 2,325 + spread 1.18 × 75 = 2,413.5
    const r = rig({ cfg: LIVE, plan: { mode: 'live', currentSl: 25838 } });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('STAND_ASIDE');
    expect(out.detail).toMatch(/^RISK_OVER_CAP/);
    expect(r.executor.place).not.toHaveBeenCalled();
    expect(r.repo.addLeg).not.toHaveBeenCalled();
    expect(r.store.apply).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ decision: expect.objectContaining({ action: 'STAND_ASIDE', reason: expect.stringMatching(/^RISK_OVER_CAP/) }) }),
      expect.anything(),
    );
    // Reverted from ENTRY_PENDING first (STAND_ASIDE is refused on an ENTRY_PENDING plan).
    expect(statusEvents(r)[0].payload).toMatchObject({ from: 'ENTRY_PENDING', to: 'WATCHING', limit: 'RISK_OVER_CAP' });
  });

  it("live: place called with source 'plan', intent 'REENTRY', decisionId 'plan-reentry:p1:<barTs>', 1 lot LIMIT; plan ENTRY_PENDING", async () => {
    const r = rig({ cfg: LIVE, plan: { mode: 'live', status: 'WATCHING' } });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('DONE');
    expect(r.executor.place).toHaveBeenCalledTimes(1);
    const arg = r.executor.place.mock.calls[0][0];
    expect(arg).toMatchObject({
      source: 'plan',
      intent: 'REENTRY',
      planId: 'p1',
      decisionId: `plan-reentry:p1:${BAR_TS}`,
      ownerUserId: OWNER,
      underlying: 'NIFTY',
      underlyingPrice: 25900,
      qtyUnit: 'units',
    });
    expect(arg.plan).toMatchObject({ exchange: 'NFO', token: '501', side: 'BUY', lots: 1, qty: 75, ltp: 118 });
    expect(arg.plan.limitPrice).toBeGreaterThan(0);
    expect(arg.plan.sl).toBeLessThan(arg.plan.limitPrice);
    // The order's own premium risk stays inside the ₹2,000 cap.
    expect((arg.plan.limitPrice - arg.plan.sl) * arg.plan.qty).toBeLessThanOrEqual(2000);
    expect(r.repo.addLeg).not.toHaveBeenCalled(); // the leg binds on the fill (hand-off)
    expect(r.state.plan.status).toBe('ENTRY_PENDING');
    expect(r.owner.restingOn).toHaveBeenCalledWith(OWNER, 'NFO', '501');
  });

  it('same bar twice → place returns DUPLICATE, same decision id, no second leg', async () => {
    const r = rig({ cfg: LIVE, plan: { mode: 'live' } });
    r.executor.place.mockResolvedValueOnce({ kind: 'PLACED', orderRowId: 'o1', brokerOrderId: 'b1' }).mockResolvedValueOnce({ kind: 'DUPLICATE' });
    await r.svc.reenter('p1', NOW, 'WAIT_MET');
    const second = await r.svc.reenter('p1', new Date(NOW.getTime() + 60_000), 'WAIT_MET');
    expect(second.status).toBe('DUPLICATE');
    expect(r.executor.place).toHaveBeenCalledTimes(2);
    expect(r.executor.place.mock.calls[1][0].decisionId).toBe(r.executor.place.mock.calls[0][0].decisionId);
    expect(r.repo.addLeg).not.toHaveBeenCalled();
  });

  it('DUPLICATE while the bar order is in flight → plan stays ENTRY_PENDING', async () => {
    const r = rig({ cfg: LIVE, plan: { mode: 'live' } });
    r.executor.place.mockResolvedValue({ kind: 'DUPLICATE' });
    // Nothing in flight at the pre-check; the other process's order is visible by the time place answers.
    r.prisma.signalOrder.findMany.mockResolvedValueOnce([]).mockResolvedValue([{ id: 'o1', status: 'PLACED', lots: 1, qty: 75, planIntent: 'REENTRY' }]);
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('DUPLICATE');
    expect(r.state.plan.status).toBe('ENTRY_PENDING');
  });

  it('gate BLOCKED → back to WATCHING with the limit in the STATUS event', async () => {
    const r = rig({ cfg: LIVE, plan: { mode: 'live' } });
    r.executor.place.mockResolvedValue({ kind: 'BLOCKED', orderRowId: 'o1', reason: 'ORDER_GATE REENTRY_LOSS_STOP: 3 losing re-entries ≥ 3' });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('BLOCKED');
    expect(r.state.plan.status).toBe('WATCHING');
    expect(statusEvents(r).pop()?.payload).toMatchObject({ from: 'ENTRY_PENDING', to: 'WATCHING', limit: 'REENTRY_LOSS_STOP' });
  });

  it('broker REJECTED → back to WATCHING (never ENTRY_PENDING with no order)', async () => {
    const r = rig({ cfg: LIVE, plan: { mode: 'live' } });
    r.executor.place.mockResolvedValue({ kind: 'REJECTED', orderRowId: 'o1', reason: 'RMS: margin' });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('REJECTED');
    expect(r.state.plan.status).toBe('WATCHING');
  });

  it('live: owner order book unreadable on the contract → REFUSED OWNER_RESTING_ORDER, place not called', async () => {
    const r = rig({ cfg: LIVE, plan: { mode: 'live' }, resting: null });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.detail).toMatch(/OWNER_RESTING_ORDER/);
    expect(r.executor.place).not.toHaveBeenCalled();
    expect(r.state.plan.status).toBe('WATCHING');
  });

  it('plan contract expiring today → a fresh liquid-ATM contract; the owner check covers THAT contract', async () => {
    const r = rig({
      cfg: LIVE,
      plan: {
        mode: 'live',
        body: body({ contract: { exchange: 'NFO', token: '401', tradingsymbol: 'NIFTY01DEC2625900CE', lotSize: 75, tick: 0.05, kind: 'CE', expiry: '2026-12-01' } }),
      },
    });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('DONE');
    expect(r.owner.restingOn).toHaveBeenCalledWith(OWNER, 'NFO', '501');
    expect(r.executor.place.mock.calls[0][0].plan).toMatchObject({ token: '501', tradingsymbol: 'NIFTY08DEC2625900CE' });
    expect(r.state.plan.body.contract).toMatchObject({ token: '501' });
  });

  it('LUPIN stock option accepted (no underlying universe): fresh ATM 2050CE, PAPER leg', async () => {
    const r = rig({ plan: { underlying: 'LUPIN', currentSl: 2044, body: body({ contract: null, underlyingRef: null }) } });
    const out = await r.svc.reenter('p1', NOW, 'WAIT_MET');
    expect(out.status).toBe('DONE');
    expect(r.repo.addLeg).toHaveBeenCalledWith(expect.objectContaining({ kind: 'REENTRY', mode: 'PAPER', token: '702', tradingsymbol: 'LUPIN29DEC262050CE', price: 40, qty: 425 }));
    expect(r.state.plan).toMatchObject({ status: 'IN_TRADE', reEntriesUsed: 1 });
  });
});
