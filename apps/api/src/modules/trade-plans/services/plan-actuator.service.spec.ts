import { BAR_MS, type PlanBody, type TradePlanRow } from '../domain/plan.types';
import type { PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig } from '../trade-plans.config';
import { PLAN_SL_PROMPT_VERSION, PLAN_SL_TAG, PlanActuator } from './plan-actuator.service';

jest.mock('../../../common/utils/ops-alert', () => ({ sendOpsAlert: jest.fn(async () => true) }));

const BAR = Date.UTC(2026, 11, 1, 7, 15);
const NOW = new Date(BAR + BAR_MS + 20_000);
const CTX = { now: NOW, reason: 'broke the swing low', decisionId: 'd1' };

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'TREND_PULLBACK',
  underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
  contract: { exchange: 'NFO', token: '45678', tradingsymbol: 'NIFTY02DEC2525900CE', lotSize: 75, tick: 0.05, kind: 'CE', expiry: '2026-12-02' },
  entry: { low: 25880, high: 25900 },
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
  source: 'DEFAULT_SIGNAL',
  ...over,
});

const plan = (over: Partial<TradePlanRow> = {}): TradePlanRow => ({
  id: 'p1',
  userId: 'u1',
  underlying: 'NIFTY',
  direction: 'LONG',
  setup: 'TREND_PULLBACK',
  status: 'IN_TRADE',
  ownerAgent: 'trade-agent',
  trackerId: 't1',
  createdBy: 'test',
  mode: 'live',
  body: body(),
  currentSl: 25850,
  currentTargets: [26050],
  lotsOpen: 1,
  lotsMax: 2,
  reEntriesUsed: 0,
  version: 4,
  validUntil: new Date('2026-12-01T10:00:00.000Z'),
  lastLookAt: null,
  nextLookAt: null,
  createdAt: new Date(BAR - 10 * BAR_MS),
  updatedAt: new Date(BAR - BAR_MS),
  ...over,
});

const leg = (over: Partial<PlanLegRow> = {}): PlanLegRow => ({
  id: 'l1',
  planId: 'p1',
  kind: 'REENTRY',
  mode: 'PAPER',
  signalOrderId: null,
  trackerId: null,
  exchange: 'NFO',
  token: '45678',
  tradingsymbol: 'NIFTY02DEC2525900CE',
  lots: 1,
  qty: 75,
  price: 120,
  underlyingPrice: 25880,
  at: new Date(BAR - 2 * BAR_MS),
  decidedBy: 'trade-agent',
  closedAt: null,
  exitPrice: null,
  pnl: null,
  charges: null,
  createdAt: new Date(BAR - 2 * BAR_MS),
  ...over,
});

interface Opts {
  env?: Record<string, string>;
  legs?: PlanLegRow[];
  resting?: boolean | null | 'throw';
  noOwnerPort?: boolean;
  ltp?: number | null;
  authorityLive?: boolean;
  raise?: jest.Mock;
  noAlarms?: boolean;
  orders?: Array<{ id: string; status: string; lots: number | null; qty: number; planIntent: string | null }>;
  boundLegOrderIds?: string[];
  reentryPort?: { reenter: jest.Mock } | null;
  addPort?: { add: jest.Mock } | null;
}

function make(o: Opts = {}) {
  const cfg = parseTradePlansConfig(o.env ?? { TRADE_PLANS: 'on' });
  const repo = {
    openLegs: jest.fn(async () => (o.legs ?? []).map((l) => ({ ...l }))),
    closeLeg: jest.fn(async () => undefined),
  };
  const prisma = {
    sentinelVerdict: { create: jest.fn(async () => ({ id: 'v1' })) },
    signalOrder: { findMany: jest.fn(async () => o.orders ?? []) },
    tradePlanLeg: { findMany: jest.fn(async () => (o.boundLegOrderIds ?? []).map((id) => ({ signalOrderId: id }))) },
  };
  const raise = o.raise ?? jest.fn(async () => ({ id: 'a1' }));
  const alarms = o.noAlarms ? null : { raise };
  const authority = { isLive: () => o.authorityLive ?? true };
  const quotes = { ltp: jest.fn(async () => (o.ltp === undefined ? 132 : o.ltp)) };
  const owner = o.noOwnerPort
    ? null
    : {
        restingOn: jest.fn(async () => {
          if (o.resting === 'throw') throw new Error('book read failed');
          return o.resting === undefined ? false : o.resting;
        }),
      };
  const store = { resolvePendingAdd: jest.fn(async () => ({ ok: true })) };
  const reentry = o.reentryPort === undefined ? { reenter: jest.fn(async () => ({ status: 'DONE', detail: 'paper leg' })) } : o.reentryPort;
  const add = o.addPort === undefined ? { add: jest.fn(async () => ({ status: 'DONE', detail: 'paper leg' })) } : o.addPort;
  const a = new PlanActuator(
    repo as never,
    prisma as never,
    cfg,
    alarms as never,
    authority,
    quotes,
    owner as never,
    store as never,
    reentry as never,
    add as never,
  );
  return { a, repo, prisma, raise, quotes, owner, store, reentry, add };
}

describe('PlanActuator — flags off / shadow', () => {
  it('env unset (TRADE_PLANS off) → RECORDED and no I/O of any kind', async () => {
    const m = make({ env: {} });
    for (const e of [{ kind: 'ARM_SL', underlying: 25850 }, { kind: 'EXIT' }, { kind: 'BOOK', lots: 'ALL' }, { kind: 'ADD' }, { kind: 'REENTER' }] as const) {
      const r = await m.a.act(plan(), e, CTX);
      expect(r.status).toBe('RECORDED');
    }
    expect(m.repo.openLegs).not.toHaveBeenCalled();
    expect(m.prisma.sentinelVerdict.create).not.toHaveBeenCalled();
    expect(m.raise).not.toHaveBeenCalled();
    expect(m.owner!.restingOn).not.toHaveBeenCalled();
    expect(m.quotes.ltp).not.toHaveBeenCalled();
    expect(m.reentry!.reenter).not.toHaveBeenCalled();
    expect(m.add!.add).not.toHaveBeenCalled();
    expect(m.store.resolvePendingAdd).not.toHaveBeenCalled();
  });

  it('no config wired → treated as off (RECORDED, nothing real)', async () => {
    const a = new PlanActuator({ openLegs: jest.fn(), closeLeg: jest.fn() } as never, { sentinelVerdict: { create: jest.fn() } } as never);
    await expect(a.act(plan(), { kind: 'EXIT' }, CTX)).resolves.toMatchObject({ status: 'RECORDED' });
  });

  it('TRADE_PLANS=shadow MOVE_SL → RECORDED, no prisma write, no alarm, no broker read', async () => {
    const m = make({ env: { TRADE_PLANS: 'shadow' } });
    const r = await m.a.act(plan(), { kind: 'ARM_SL', underlying: 25850 }, CTX);
    expect(r.status).toBe('RECORDED');
    expect(m.prisma.sentinelVerdict.create).not.toHaveBeenCalled();
    expect(m.raise).not.toHaveBeenCalled();
    expect(m.owner!.restingOn).not.toHaveBeenCalled();
  });

  it('TRADE_PLANS=shadow EXIT on a live plan → RECORDED, no alarm (legacy keeps acting)', async () => {
    const m = make({ env: { TRADE_PLANS: 'shadow' } });
    const r = await m.a.act(plan(), { kind: 'EXIT' }, CTX);
    expect(r.status).toBe('RECORDED');
    expect(m.raise).not.toHaveBeenCalled();
    expect(m.repo.closeLeg).not.toHaveBeenCalled();
  });

  it('plan.mode shadow under TRADE_PLANS=on → ARM_SL / EXIT RECORDED, nothing real', async () => {
    const m = make();
    expect((await m.a.act(plan({ mode: 'shadow' }), { kind: 'ARM_SL', underlying: 25850 }, CTX)).status).toBe('RECORDED');
    expect((await m.a.act(plan({ mode: 'shadow' }), { kind: 'EXIT' }, CTX)).status).toBe('RECORDED');
    expect(m.prisma.sentinelVerdict.create).not.toHaveBeenCalled();
    expect(m.raise).not.toHaveBeenCalled();
  });

  it('NONE → RECORDED, no I/O', async () => {
    const m = make();
    expect((await m.a.act(plan(), { kind: 'NONE' }, CTX)).status).toBe('RECORDED');
    expect(m.repo.openLegs).not.toHaveBeenCalled();
  });
});

describe('PlanActuator — live ARM_SL (broker SL through the trigger watch)', () => {
  it('on + live LONG ARM_SL 25,850 → one sentinelVerdict with exitTrigger {UNDERLYING, BELOW, 25850}', async () => {
    const m = make({ ltp: 25871.5 });
    const r = await m.a.act(plan(), { kind: 'ARM_SL', underlying: 25850 }, CTX);
    expect(r.status).toBe('DONE');
    expect(m.owner!.restingOn).toHaveBeenCalledWith('u1', 'NFO', '45678');
    expect(m.prisma.sentinelVerdict.create).toHaveBeenCalledTimes(1);
    const data = (m.prisma.sentinelVerdict.create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
    expect(data).toMatchObject({
      userId: 'u1',
      trackerId: 't1',
      symbol: 'NIFTY02DEC2525900CE',
      verdict: 'HOLD',
      promptVersion: 'trade-plan-v1',
      triggeredBy: ['PLAN_SL'],
    });
    expect(PLAN_SL_PROMPT_VERSION).toBe('trade-plan-v1');
    expect(PLAN_SL_TAG).toBe('PLAN_SL');
    expect(data.exitTrigger).toMatchObject({
      v: 1,
      instrument: 'UNDERLYING',
      op: 'BELOW',
      price: 25850,
      watch: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
    });
    expect(m.raise).not.toHaveBeenCalled();
  });

  it('SHORT plan → op ABOVE', async () => {
    const m = make();
    await m.a.act(plan({ direction: 'SHORT' }), { kind: 'ARM_SL', underlying: 26100 }, CTX);
    const data = (m.prisma.sentinelVerdict.create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
    expect(data.exitTrigger).toMatchObject({ instrument: 'UNDERLYING', op: 'ABOVE', price: 26100 });
  });

  it('owner resting order → REFUSED OWNER_RESTING_ORDER, no verdict', async () => {
    const m = make({ resting: true });
    const r = await m.a.act(plan(), { kind: 'ARM_SL', underlying: 25850 }, CTX);
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('OWNER_RESTING_ORDER');
    expect(m.prisma.sentinelVerdict.create).not.toHaveBeenCalled();
  });

  it('restingOn null (book unreadable) → REFUSED OWNER_RESTING_ORDER', async () => {
    const m = make({ resting: null });
    const r = await m.a.act(plan(), { kind: 'ARM_SL', underlying: 25850 }, CTX);
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('OWNER_RESTING_ORDER');
    expect(m.prisma.sentinelVerdict.create).not.toHaveBeenCalled();
  });

  it('restingOn throws / port not wired / no contract → REFUSED OWNER_RESTING_ORDER (fail closed)', async () => {
    for (const m of [make({ resting: 'throw' }), make({ noOwnerPort: true })]) {
      const r = await m.a.act(plan(), { kind: 'ARM_SL', underlying: 25850 }, CTX);
      expect(r).toMatchObject({ status: 'REFUSED' });
      expect(r.detail).toContain('OWNER_RESTING_ORDER');
      expect(m.prisma.sentinelVerdict.create).not.toHaveBeenCalled();
    }
    const m = make();
    const r = await m.a.act(plan({ body: body({ contract: null }) }), { kind: 'ARM_SL', underlying: 25850 }, CTX);
    expect(r.detail).toContain('OWNER_RESTING_ORDER');
    expect(m.prisma.sentinelVerdict.create).not.toHaveBeenCalled();
  });

  it('no tracker / no underlying ref / bad level → no verdict', async () => {
    const m = make();
    expect((await m.a.act(plan({ trackerId: null }), { kind: 'ARM_SL', underlying: 25850 }, CTX)).status).toBe('REFUSED');
    expect((await m.a.act(plan({ body: body({ underlyingRef: null }) }), { kind: 'ARM_SL', underlying: 25850 }, CTX)).status).toBe('FAILED');
    expect((await m.a.act(plan(), { kind: 'ARM_SL', underlying: Number.NaN }, CTX)).status).toBe('REFUSED');
    expect(m.prisma.sentinelVerdict.create).not.toHaveBeenCalled();
  });

  it('verdict write fails → FAILED (never throws)', async () => {
    const m = make();
    m.prisma.sentinelVerdict.create.mockRejectedValueOnce(new Error('db down'));
    await expect(m.a.act(plan(), { kind: 'ARM_SL', underlying: 25850 }, CTX)).resolves.toMatchObject({ status: 'FAILED' });
  });

  it('paper plan ARM_SL → RECORDED (the plan keeps the SL; no verdict, no broker read)', async () => {
    const m = make();
    expect((await m.a.act(plan({ mode: 'paper' }), { kind: 'ARM_SL', underlying: 25850 }, CTX)).status).toBe('RECORDED');
    expect(m.prisma.sentinelVerdict.create).not.toHaveBeenCalled();
    expect(m.owner!.restingOn).not.toHaveBeenCalled();
  });
});

describe('PlanActuator — live EXIT / BOOK through the exit authority', () => {
  it('EXIT → raise called once with rule SUPREME_EXIT; the owner book is not consulted', async () => {
    const m = make({ resting: true });
    const r = await m.a.act(plan(), { kind: 'EXIT' }, CTX);
    expect(r.status).toBe('DONE');
    expect(m.raise).toHaveBeenCalledTimes(1);
    expect(m.raise.mock.calls[0][0]).toMatchObject({
      userId: 'u1',
      trackerId: 't1',
      symbol: 'NIFTY02DEC2525900CE',
      rule: 'SUPREME_EXIT',
      urgency: 'normal',
      reason: 'PLAN p1: broke the swing low',
      wouldHave: 'PLAN EXIT',
      sourceRef: 'd1',
    });
    expect(m.owner!.restingOn).not.toHaveBeenCalled();
    expect(m.prisma.sentinelVerdict.create).not.toHaveBeenCalled();
  });

  it("BOOK 'ALL' live → one SUPREME_EXIT alarm", async () => {
    const m = make();
    expect((await m.a.act(plan({ lotsOpen: 0 }), { kind: 'BOOK', lots: 'ALL' }, CTX)).status).toBe('DONE');
    expect(m.raise).toHaveBeenCalledTimes(1);
  });

  it('BOOK 1 of 2 live → REFUSED PARTIAL_BOOK_LIVE_UNSUPPORTED, no alarm', async () => {
    const m = make({ legs: [leg({ id: 'a', mode: 'LIVE', kind: 'ENTRY' }), leg({ id: 'b', mode: 'LIVE', kind: 'ADD' })] });
    const r = await m.a.act(plan({ lotsOpen: 2 }), { kind: 'BOOK', lots: 1 }, CTX);
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('PARTIAL_BOOK_LIVE_UNSUPPORTED');
    expect(m.raise).not.toHaveBeenCalled();
    expect(m.repo.closeLeg).not.toHaveBeenCalled();
  });

  it('raise deduped (null) while the authority is live → DONE (an open alarm already covers it)', async () => {
    const m = make({ raise: jest.fn(async () => null) });
    const r = await m.a.act(plan(), { kind: 'EXIT' }, CTX);
    expect(r.status).toBe('DONE');
    expect(r.detail).toMatch(/already/i);
  });

  it('authority not live / alarms not wired / raise throws → FAILED, never a raw exit order', async () => {
    const off = make({ authorityLive: false });
    expect((await off.a.act(plan(), { kind: 'EXIT' }, CTX)).status).toBe('FAILED');
    expect(off.raise).not.toHaveBeenCalled();
    const none = make({ noAlarms: true });
    expect((await none.a.act(plan(), { kind: 'EXIT' }, CTX)).status).toBe('FAILED');
    const boom = make({ raise: jest.fn().mockRejectedValue(new Error('db down')) });
    expect((await boom.a.act(plan(), { kind: 'EXIT' }, CTX)).status).toBe('FAILED');
  });

  it('live EXIT without a tracker → REFUSED NO_TRACKER', async () => {
    const m = make();
    const r = await m.a.act(plan({ trackerId: null }), { kind: 'EXIT' }, CTX);
    expect(r.status).toBe('REFUSED');
    expect(m.raise).not.toHaveBeenCalled();
  });
});

describe('PlanActuator — paper legs', () => {
  it('paper EXIT closes the 1 open PAPER leg at LTP 132 (entry 120, qty 75) → pnl 900, charges > 0', async () => {
    const m = make({ legs: [leg()], ltp: 132 });
    const r = await m.a.act(plan({ mode: 'paper', lotsOpen: 0 }), { kind: 'EXIT' }, CTX);
    expect(r.status).toBe('DONE');
    expect(m.quotes.ltp).toHaveBeenCalledWith('u1', '45678', 'NFO');
    expect(m.repo.closeLeg).toHaveBeenCalledTimes(1);
    const [id, f] = m.repo.closeLeg.mock.calls[0] as unknown as [string, { closedAt: Date; exitPrice: number; pnl: number; charges: number }];
    expect(id).toBe('l1');
    expect(f.exitPrice).toBe(132);
    expect(f.pnl).toBe(900);
    expect(f.charges).toBeGreaterThan(0);
    expect(f.closedAt).toEqual(NOW);
    expect(m.raise).not.toHaveBeenCalled();
  });

  it('paper legs close under TRADE_PLANS=shadow too (paper re-entries need their exits)', async () => {
    const m = make({ env: { TRADE_PLANS: 'shadow', TRADE_PLAN_REENTRY: 'paper' }, legs: [leg()], ltp: 110 });
    const r = await m.a.act(plan({ mode: 'paper', lotsOpen: 0 }), { kind: 'EXIT' }, CTX);
    expect(r.status).toBe('DONE');
    const f = (m.repo.closeLeg.mock.calls[0] as unknown as [string, { pnl: number }])[1];
    expect(f.pnl).toBe(-750);
    expect(m.raise).not.toHaveBeenCalled();
  });

  it('paper BOOK 1 closes the oldest 1-lot leg only', async () => {
    const m = make({ legs: [leg({ id: 'old', at: new Date(BAR - 3 * BAR_MS) }), leg({ id: 'new', kind: 'ADD', at: new Date(BAR - BAR_MS), price: 125 })], ltp: 130 });
    const r = await m.a.act(plan({ mode: 'paper', lotsOpen: 1 }), { kind: 'BOOK', lots: 1 }, CTX);
    expect(r.status).toBe('DONE');
    expect(m.repo.closeLeg).toHaveBeenCalledTimes(1);
    expect((m.repo.closeLeg.mock.calls[0] as unknown as [string])[0]).toBe('old');
  });

  it('a paper leg is never split: BOOK 1 against a 2-lot leg closes nothing → REFUSED', async () => {
    const m = make({ legs: [leg({ lots: 2, qty: 150 })] });
    const r = await m.a.act(plan({ mode: 'paper', lotsOpen: 1 }), { kind: 'BOOK', lots: 1 }, CTX);
    expect(r.status).toBe('REFUSED');
    expect(m.repo.closeLeg).not.toHaveBeenCalled();
  });

  it('SHORT future paper leg: pnl = (entry − exit) × qty', async () => {
    const fut = body({ contract: { exchange: 'NFO', token: '1', tradingsymbol: 'NIFTY30DEC25FUT', lotSize: 75, tick: 0.05, kind: 'FUT', expiry: '2026-12-30' } });
    const m = make({ legs: [leg({ token: '1', tradingsymbol: 'NIFTY30DEC25FUT', price: 25900 })], ltp: 25880 });
    await m.a.act(plan({ mode: 'paper', direction: 'SHORT', body: fut }), { kind: 'EXIT' }, CTX);
    expect((m.repo.closeLeg.mock.calls[0] as unknown as [string, { pnl: number }])[1].pnl).toBe(1500);
  });

  it('no LTP → FAILED, the leg stays open', async () => {
    const m = make({ legs: [leg()], ltp: null });
    const r = await m.a.act(plan({ mode: 'paper' }), { kind: 'EXIT' }, CTX);
    expect(r.status).toBe('FAILED');
    expect(m.repo.closeLeg).not.toHaveBeenCalled();
  });

  it('live plan EXIT also closes its PAPER legs and raises the alarm for the live position', async () => {
    const m = make({ legs: [leg(), leg({ id: 'live', mode: 'LIVE', kind: 'ENTRY' })] });
    const r = await m.a.act(plan(), { kind: 'EXIT' }, CTX);
    expect(r.status).toBe('DONE');
    expect(m.repo.closeLeg).toHaveBeenCalledTimes(1);
    expect((m.repo.closeLeg.mock.calls[0] as unknown as [string])[0]).toBe('l1');
    expect(m.raise).toHaveBeenCalledTimes(1);
  });
});

describe('PlanActuator — ADD / RE_ENTER path', () => {
  it('ADD with TRADE_PLAN_ADD off → REFUSED ADD_OFF and the pending ADD is cleared (REJECTED)', async () => {
    const m = make();
    const r = await m.a.act(plan(), { kind: 'ADD' }, CTX);
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('ADD_OFF');
    expect(m.add!.add).not.toHaveBeenCalled();
    expect(m.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', NOW, 'code', expect.stringContaining('ADD_OFF'));
  });

  it('ADD paper → delegated to PLAN_ADD (no broker read)', async () => {
    const m = make({ env: { TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'paper' } });
    const r = await m.a.act(plan(), { kind: 'ADD' }, CTX);
    expect(r.status).toBe('DONE');
    expect(m.add!.add).toHaveBeenCalledWith('p1', NOW, 'AGENT');
    expect(m.owner!.restingOn).not.toHaveBeenCalled();
    expect(m.store.resolvePendingAdd).not.toHaveBeenCalled();
  });

  it('ADD counts in-flight orders and open legs, not only plan.lotsOpen → REFUSED LOTS_MAX', async () => {
    // plan.lotsOpen says 1, but an ADD order is still in flight: 1 + 1 + 1 > 2.
    const m = make({
      env: { TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'paper' },
      legs: [leg({ mode: 'LIVE', kind: 'ENTRY' })],
      orders: [{ id: 'o1', status: 'PLACED', lots: 1, qty: 75, planIntent: 'ADD' }],
    });
    const r = await m.a.act(plan({ lotsOpen: 1 }), { kind: 'ADD' }, CTX);
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('LOTS_MAX');
    expect(m.add!.add).not.toHaveBeenCalled();
    expect(m.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', NOW, 'code', expect.stringContaining('LOTS_MAX'));
  });

  it('a filled plan order whose leg is not bound yet still counts', async () => {
    const m = make({
      env: { TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'paper' },
      legs: [],
      orders: [{ id: 'o1', status: 'FILLED', lots: 2, qty: 150, planIntent: 'ENTRY' }],
    });
    const r = await m.a.act(plan({ lotsOpen: 0 }), { kind: 'ADD' }, CTX);
    expect(r.detail).toContain('LOTS_MAX');
    const bound = make({
      env: { TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'paper' },
      legs: [leg({ mode: 'LIVE', kind: 'ENTRY', signalOrderId: 'o1' })],
      orders: [{ id: 'o1', status: 'FILLED', lots: 1, qty: 75, planIntent: 'ENTRY' }],
      boundLegOrderIds: ['o1'],
    });
    expect((await bound.a.act(plan({ lotsOpen: 1 }), { kind: 'ADD' }, CTX)).status).toBe('DONE');
  });

  it('an unreadable order count → REFUSED (fail closed)', async () => {
    const m = make({ env: { TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'paper' } });
    m.prisma.signalOrder.findMany.mockRejectedValueOnce(new Error('db down'));
    const r = await m.a.act(plan(), { kind: 'ADD' }, CTX);
    expect(r.status).toBe('REFUSED');
    expect(m.add!.add).not.toHaveBeenCalled();
  });

  it('PLAN_ADD refuses → the pending ADD is cleared; no PLAN_ADD wired → ADD_PATH_OFF + cleared', async () => {
    const refusing = make({ env: { TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'paper' }, addPort: { add: jest.fn(async () => ({ status: 'BLOCKED', detail: 'ADD_SL_NOT_AT_ENTRY' })) } });
    expect((await refusing.a.act(plan(), { kind: 'ADD' }, CTX)).status).toBe('REFUSED');
    expect(refusing.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', NOW, 'code', expect.stringContaining('ADD_SL_NOT_AT_ENTRY'));
    const unwired = make({ env: { TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'paper' }, addPort: null });
    const r = await unwired.a.act(plan(), { kind: 'ADD' }, CTX);
    expect(r.detail).toContain('ADD_PATH_OFF');
    expect(unwired.store.resolvePendingAdd).toHaveBeenCalledWith('p1', 'REJECTED', NOW, 'code', expect.stringContaining('ADD_PATH_OFF'));
  });

  it('ADD live (on/on): owner resting order or unknown → REFUSED OWNER_RESTING_ORDER, pending cleared', async () => {
    for (const resting of [true, null] as const) {
      const m = make({ env: { TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'on' }, resting });
      const r = await m.a.act(plan(), { kind: 'ADD' }, CTX);
      expect(r.detail).toContain('OWNER_RESTING_ORDER');
      expect(m.add!.add).not.toHaveBeenCalled();
      expect(m.store.resolvePendingAdd).toHaveBeenCalled();
    }
  });

  it('RE_ENTER with TRADE_PLAN_REENTRY off → REFUSED REENTRY_OFF', async () => {
    const m = make();
    const r = await m.a.act(plan({ status: 'ENTRY_PENDING', lotsOpen: 0 }), { kind: 'REENTER' }, CTX);
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('REENTRY_OFF');
    expect(m.reentry!.reenter).not.toHaveBeenCalled();
  });

  it('RE_ENTER paper (shadow + paper) → delegated to PLAN_REENTRY with cause AGENT', async () => {
    const m = make({ env: { TRADE_PLANS: 'shadow', TRADE_PLAN_REENTRY: 'paper' } });
    const r = await m.a.act(plan({ status: 'ENTRY_PENDING', lotsOpen: 0, mode: 'shadow' }), { kind: 'REENTER' }, CTX);
    expect(r.status).toBe('DONE');
    expect(m.reentry!.reenter).toHaveBeenCalledWith('p1', NOW, 'AGENT');
  });

  it('RE_ENTER with an order still in flight or an open leg → REFUSED IN_FLIGHT', async () => {
    const m = make({ env: { TRADE_PLANS: 'on', TRADE_PLAN_REENTRY: 'paper' }, orders: [{ id: 'o9', status: 'UNCERTAIN', lots: 1, qty: 75, planIntent: 'REENTRY' }] });
    const r = await m.a.act(plan({ status: 'ENTRY_PENDING', lotsOpen: 0 }), { kind: 'REENTER' }, CTX);
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('IN_FLIGHT');
    const n = make({ env: { TRADE_PLANS: 'on', TRADE_PLAN_REENTRY: 'paper' }, legs: [leg()] });
    expect((await n.a.act(plan({ status: 'ENTRY_PENDING', lotsOpen: 0 }), { kind: 'REENTER' }, CTX)).detail).toContain('IN_FLIGHT');
    expect(m.reentry!.reenter).not.toHaveBeenCalled();
    expect(n.reentry!.reenter).not.toHaveBeenCalled();
  });

  it('RE_ENTER live (on/on): owner resting order unknown → REFUSED OWNER_RESTING_ORDER', async () => {
    const m = make({ env: { TRADE_PLANS: 'on', TRADE_PLAN_REENTRY: 'on' }, resting: null });
    const r = await m.a.act(plan({ status: 'ENTRY_PENDING', lotsOpen: 0 }), { kind: 'REENTER' }, CTX);
    expect(r.detail).toContain('OWNER_RESTING_ORDER');
    expect(m.reentry!.reenter).not.toHaveBeenCalled();
  });
});
