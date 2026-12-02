import { EventEmitter2 } from '@nestjs/event-emitter';
import type { NewPlan, NewPlanEvent, NewPlanLeg, PlanBody, PlanPatch, TradePlanRow } from '../domain/plan.types';
import { TradePlanRepository } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig } from '../trade-plans.config';
import { PLAN_NUDGE_EVENT } from '../trade-plans.tokens';
import { PlanAdoptionService } from './plan-adoption.service';
import { PlanHandoffService } from './plan-handoff.service';
import { PlanStore } from './plan-store.service';

const NOW = new Date('2026-12-01T05:00:00.000Z'); // 10:30 IST, NSE open
const shadow = parseTradePlansConfig({ TRADE_PLANS: 'shadow' });
const off = parseTradePlansConfig({});

class FakeRepo {
  plans = new Map<string, TradePlanRow>();
  events: NewPlanEvent[] = [];
  legs: Array<NewPlanLeg & { id: string; closedAt: Date | null }> = [];
  n = 0;
  calls = 0;
  createCalls = 0;
  /** Simulates a concurrent creator: createForTracker reports `created: false` with this plan. */
  raceWinner: TradePlanRow | null = null;

  private live(trackerId: string) {
    return [...this.plans.values()].find((p) => p.trackerId === trackerId && p.status !== 'DONE' && p.status !== 'CANCELLED') ?? null;
  }
  async byId(id: string) {
    this.calls++;
    const p = this.plans.get(id);
    return p ? { ...p, body: JSON.parse(JSON.stringify(p.body)) } : null;
  }
  async activeForTracker(trackerId: string) {
    this.calls++;
    return this.live(trackerId);
  }
  async active(userId: string) {
    this.calls++;
    return [...this.plans.values()].filter((p) => p.userId === userId && p.status !== 'DONE' && p.status !== 'CANCELLED');
  }
  async nonTerminal() {
    this.calls++;
    return [...this.plans.values()].filter((p) => p.status !== 'DONE' && p.status !== 'CANCELLED');
  }
  async createForTracker(p: NewPlan & { trackerId: string }) {
    this.calls++;
    this.createCalls++;
    if (this.raceWinner) return { row: this.raceWinner, created: false };
    const existing = this.live(p.trackerId);
    if (existing) return { row: existing, created: false };
    const row: TradePlanRow = { ...p, id: `plan${++this.n}`, version: 1, createdAt: NOW, updatedAt: NOW };
    this.plans.set(row.id, row);
    return { row, created: true };
  }
  async updateWithEvents(id: string, v: number, patch: PlanPatch, evs: NewPlanEvent[]) {
    this.calls++;
    const p = this.plans.get(id);
    if (!p || p.version !== v) return null;
    const next = { ...p, ...patch, version: v + 1 } as TradePlanRow;
    this.plans.set(id, next);
    this.events.push(...evs);
    return next;
  }
  async appendEvent(e: NewPlanEvent) {
    this.calls++;
    this.events.push(e);
    return `e${this.events.length}`;
  }
  async openLegs(planId: string) {
    this.calls++;
    return this.legs.filter((l) => l.planId === planId && l.closedAt === null && ['ENTRY', 'ADD', 'REENTRY'].includes(l.kind));
  }
  async closeLeg(id: string, f: { closedAt: Date; exitPrice: number; pnl: number; charges: number }) {
    this.calls++;
    Object.assign(this.legs.find((l) => l.id === id)!, f);
  }
  async addLeg(l: NewPlanLeg) {
    this.calls++;
    const id = `leg${this.legs.length + 1}`;
    this.legs.push({ ...l, id, closedAt: null });
    return id;
  }
}

type Tracker = { id: string; userId: string; symbol: string; exchange: string; token: string; kind: string; qty: number; entryPrice: number; entryTime: Date; status: string; exitPrice: number | null; lastLtp: number | null };
type Order = Record<string, unknown>;

function world() {
  const trackers: Tracker[] = [];
  const orders: Order[] = [];
  const exits: Array<{ trackerId: string; status: string; mode: string; createdAt: Date; reason?: string | null; brokerOrderId?: string | null; verdictId?: string | null }> = [];
  const instruments: Array<Record<string, unknown>> = [];
  const theses: Array<Record<string, unknown>> = [];
  const repo = new FakeRepo();
  const reads: string[] = [];
  const prisma = {
    tradeTracker: {
      findMany: jest.fn(async () => {
        reads.push('tradeTracker');
        return trackers.map((t) => ({ ...t }));
      }),
    },
    signalOrder: {
      findMany: jest.fn(async () => {
        reads.push('signalOrder');
        return orders.map((o) => ({ ...o }));
      }),
    },
    tradePlanLeg: {
      findMany: jest.fn(async (args: { where: { signalOrderId: string | { in: string[] } } }) => {
        reads.push('tradePlanLeg');
        const w = args.where.signalOrderId;
        const ids = typeof w === 'string' ? [w] : w.in;
        return repo.legs.filter((l) => l.signalOrderId !== null && ids.includes(l.signalOrderId)).map((l) => ({ ...l }));
      }),
      findFirst: jest.fn(async (args: { where: { signalOrderId: string } }) => {
        const l = repo.legs.find((x) => x.signalOrderId === args.where.signalOrderId);
        return l ? { ...l } : null;
      }),
      create: jest.fn(async (args: { data: NewPlanLeg & { id: string } }) => {
        repo.legs.push({ ...args.data, closedAt: null });
        return args.data;
      }),
      update: jest.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const l = repo.legs.find((x) => x.id === args.where.id)!;
        Object.assign(l, args.data);
        return l;
      }),
    },
    $executeRaw: jest.fn(async () => 1),
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    aiExitExecution: {
      findMany: jest.fn(async () => {
        reads.push('aiExitExecution');
        return exits.map((e) => ({ ...e }));
      }),
    },
    sentinelThesis: {
      findUnique: jest.fn(async (a: { where: { trackerId: string } }) => theses.find((t) => t.trackerId === a.where.trackerId) ?? null),
    },
    tradeBrief: { findUnique: jest.fn(async () => null) },
    instrument: {
      findMany: jest.fn(async () => instruments.map((i) => ({ ...i }))),
    },
  };
  let book: unknown = { status: true, data: [] };
  const sessions = {
    withOwnerSession: jest.fn(async (_u: string, fn: (s: unknown) => Promise<unknown>) => fn({ getPositionsEnvelope: async () => book })),
  };
  const listeners: Array<(u: string, c: { opened: number; closed: number }) => void> = [];
  const trackerSvc = { onOpenSetChanged: jest.fn((fn: (u: string, c: { opened: number; closed: number }) => void) => (listeners.push(fn), () => undefined)) };
  const events = new EventEmitter2();
  const nudges: unknown[] = [];
  events.on(PLAN_NUDGE_EVENT, (n) => nudges.push(n));

  const build = (cfg = shadow) => {
    const store = new PlanStore(repo as unknown as TradePlanRepository, cfg, events);
    const handoff = new PlanHandoffService(repo as unknown as TradePlanRepository, store, prisma as never, cfg);
    return new PlanAdoptionService(repo as unknown as TradePlanRepository, store, prisma as never, cfg, handoff, trackerSvc as never, sessions as never, events);
  };
  const handoffOf = (cfg = shadow) =>
    new PlanHandoffService(repo as unknown as TradePlanRepository, new PlanStore(repo as unknown as TradePlanRepository, cfg, events), prisma as never, cfg);
  return {
    trackers, orders, exits, instruments, theses, repo, prisma, sessions, trackerSvc, listeners, nudges, reads, build, handoffOf,
    setBook: (b: unknown) => {
      book = b;
    },
  };
}

const tracker = (over: Partial<Tracker> = {}): Tracker => ({
  id: 'tr1',
  userId: 'u1',
  symbol: 'NIFTY02DEC2526000CE',
  exchange: 'NFO',
  token: '43210',
  kind: 'POSITION',
  qty: 75,
  entryPrice: 120,
  entryTime: new Date(NOW.getTime() - 30 * 60_000),
  status: 'OPEN',
  exitPrice: null,
  lastLtp: 125,
  ...over,
});

const inst = (token: string, symbol: string, over: Record<string, unknown> = {}) => ({
  id: `i${token}`,
  symbol,
  name: 'NIFTY',
  exchange: 'NFO',
  token,
  lotSize: 75,
  tickSize: 0.05,
  expiry: new Date('2026-12-02T00:00:00.000Z'),
  strike: 26000,
  optionType: 'CE',
  isActive: true,
  createdAt: new Date('2026-11-01T00:00:00.000Z'),
  updatedAt: new Date('2026-11-01T00:00:00.000Z'),
  ...over,
});

const pos = (token: string, netqty: number, ltp = 125, exchange = 'NFO') => ({ symboltoken: token, exchange, netqty: String(netqty), ltp: String(ltp), tradingsymbol: 'X' });

const planBody = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'DEFAULT',
  underlyingRef: null,
  contract: { exchange: 'NFO', token: '43210', tradingsymbol: 'NIFTY02DEC2526000CE', lotSize: 75, tick: 0.05, kind: 'CE', expiry: null },
  entry: null,
  sl: { underlying: null, premium: 100, rule: 'x' },
  targets: { underlying: [], premium: [], rule: 'x' },
  trail: { rule: 'NONE' },
  add: { allowed: false, minProfitRisk: 1, maxLots: 2 },
  book: { rule: 'x' },
  reentry: { max: 4 },
  waitFor: null,
  standAside: null,
  range: null,
  expiresAt: '2026-12-01T10:00:00.000Z',
  source: 'DEFAULT_SIGNAL',
  ...over,
});

const seedPlan = (repo: FakeRepo, over: Partial<TradePlanRow> = {}): TradePlanRow => {
  const p: TradePlanRow = {
    id: 'p1',
    userId: 'u1',
    underlying: 'NIFTY',
    direction: 'LONG',
    setup: 'DEFAULT',
    status: 'IN_TRADE',
    ownerAgent: 'trade-agent',
    trackerId: 'tr1',
    createdBy: 'code:default-signal',
    mode: 'shadow',
    body: planBody(),
    currentSl: null,
    currentTargets: [],
    lotsOpen: 1,
    lotsMax: 2,
    reEntriesUsed: 0,
    version: 2,
    validUntil: new Date('2026-12-01T10:00:00.000Z'),
    lastLookAt: null,
    nextLookAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
  repo.plans.set(p.id, p);
  return p;
};

describe('PlanAdoptionService.sweep', () => {
  it("owner's manual tracker appears → DEFAULT_THESIS plan with an OWNER ENTRY leg", async () => {
    const w = world();
    w.trackers.push(tracker());
    w.instruments.push(inst('43210', 'NIFTY02DEC2526000CE'));
    w.theses.push({ trackerId: 'tr1', direction: 'LONG', invalidation: 25800, targetPrice: 26100, reason: 'owner breakout' });
    w.setBook({ status: true, data: [pos('43210', 75)] });
    const r = await w.build().sweep('u1', NOW);
    expect(r).toEqual({ created: 1, ownerEvents: 0 });
    const plans = [...w.repo.plans.values()];
    expect(plans).toEqual([
      expect.objectContaining({ trackerId: 'tr1', status: 'IN_TRADE', setup: 'DEFAULT', createdBy: 'code:default-thesis', underlying: 'NIFTY', lotsOpen: 1, currentSl: null }),
    ]);
    expect(plans[0].body.sl.rule).toContain('owner breakout');
    expect(w.repo.legs).toEqual([
      expect.objectContaining({ planId: plans[0].id, kind: 'ENTRY', mode: 'OWNER', signalOrderId: null, trackerId: 'tr1', qty: 75, lots: 1, decidedBy: 'owner' }),
    ]);
    expect(w.repo.events).toEqual([expect.objectContaining({ kind: 'PLAN_SET', actor: 'code' })]);
  });

  it('second sweep → no duplicate (createForTracker created false)', async () => {
    const w = world();
    w.trackers.push(tracker());
    w.instruments.push(inst('43210', 'NIFTY02DEC2526000CE'));
    w.setBook({ status: true, data: [pos('43210', 75)] });
    const svc = w.build();
    await svc.sweep('u1', NOW);
    expect(await svc.sweep('u1', NOW)).toEqual({ created: 0, ownerEvents: 0 });
    expect(w.repo.plans.size).toBe(1);
    expect(w.repo.legs).toHaveLength(1);
  });

  it('a concurrent creator wins (createForTracker created false) → no leg, nothing counted', async () => {
    const w = world();
    w.trackers.push(tracker());
    w.instruments.push(inst('43210', 'NIFTY02DEC2526000CE'));
    w.setBook({ status: true, data: [pos('43210', 75)] });
    w.repo.raceWinner = { ...seedPlan(new FakeRepo(), { id: 'pW' }) };
    const r = await w.build().sweep('u1', NOW);
    expect(w.repo.createCalls).toBe(1);
    expect(r.created).toBe(0);
    expect(w.repo.legs).toHaveLength(0);
  });

  it('owner adds 75 qty → OWNER ADD leg, lotsOpen 2', async () => {
    const w = world();
    w.trackers.push(tracker());
    seedPlan(w.repo);
    w.setBook({ status: true, data: [pos('43210', 150, 130)] });
    const r = await w.build().sweep('u1', NOW);
    expect(r).toEqual({ created: 0, ownerEvents: 1 });
    expect(w.repo.plans.get('p1')!.lotsOpen).toBe(2);
    expect(w.repo.legs).toEqual([expect.objectContaining({ planId: 'p1', kind: 'ADD', mode: 'OWNER', qty: 75, lots: 1, price: 130, decidedBy: 'owner' })]);
    expect(w.nudges).toEqual([{ planId: 'p1', reason: 'OWNER' }]);
    // The ledger now follows the broker: the next sweep sees nothing new.
    expect(await w.build().sweep('u1', NOW)).toEqual({ created: 0, ownerEvents: 0 });
  });

  it("owner closes the position → plan WATCHING, STATUS event actor 'owner', nudge emitted", async () => {
    const w = world();
    w.trackers.push(tracker({ status: 'CLOSED', exitPrice: 131 }));
    seedPlan(w.repo);
    w.setBook({ status: true, data: [] });
    const r = await w.build().sweep('u1', NOW);
    expect(r).toEqual({ created: 0, ownerEvents: 1 });
    const p = w.repo.plans.get('p1')!;
    expect(p.status).toBe('WATCHING');
    expect(p.lotsOpen).toBe(0);
    expect(w.repo.events).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'STATUS', actor: 'owner', payload: expect.objectContaining({ to: 'WATCHING', cause: 'OWNER_EXIT', price: 131 }) })]));
    expect(w.repo.legs).toEqual([expect.objectContaining({ kind: 'EXIT', mode: 'OWNER', price: 131, lots: 1 })]);
    expect(w.nudges).toEqual([{ planId: 'p1', reason: 'OWNER' }]);
    // WATCHING is not re-processed: a second sweep writes nothing.
    const before = w.repo.events.length;
    await w.build().sweep('u1', NOW);
    expect(w.repo.events.length).toBe(before);
  });

  it('broker flat with an app exit in flight → APP_EXIT (actor code), no owner leg, no nudge', async () => {
    const w = world();
    w.trackers.push(tracker());
    w.exits.push({ trackerId: 'tr1', status: 'PLACED', mode: 'live', createdAt: new Date(NOW.getTime() - 60_000) });
    seedPlan(w.repo);
    w.setBook({ status: true, data: [] });
    await w.build().sweep('u1', NOW);
    expect(w.repo.plans.get('p1')!.status).toBe('WATCHING');
    expect(w.repo.events).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'STATUS', actor: 'code', payload: expect.objectContaining({ cause: 'APP_EXIT' }) })]));
    expect(w.repo.legs).toHaveLength(0);
    expect(w.nudges).toHaveLength(0);
  });

  it("final-fix item 8: the owner's Exit button (ManualExitService, verdictId 'man_…') is an OWNER_EXIT, not an APP_EXIT", async () => {
    const w = world();
    w.trackers.push(tracker());
    w.exits.push({ trackerId: 'tr1', status: 'FILLED', mode: 'live', verdictId: 'man_abc123', createdAt: new Date(NOW.getTime() - 60_000) });
    seedPlan(w.repo);
    w.setBook({ status: true, data: [] });
    await w.build().sweep('u1', NOW);
    expect(w.repo.plans.get('p1')!.status).toBe('WATCHING');
    expect(w.repo.events).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'STATUS', actor: 'owner', payload: expect.objectContaining({ cause: 'OWNER_EXIT' }) })]));
    expect(w.repo.events).not.toEqual(expect.arrayContaining([expect.objectContaining({ payload: expect.objectContaining({ cause: 'APP_EXIT' }) })]));
    // verdictId is selected so the classification can see it
    const sel = (w.prisma.aiExitExecution.findMany.mock.calls[0] as unknown as [{ select: Record<string, unknown> }])[0].select;
    expect(sel).toMatchObject({ verdictId: true });
  });

  it('final-fix item 8: an AI / sentinel exit (verdictId not man_) stays APP_EXIT', async () => {
    const w = world();
    w.trackers.push(tracker());
    w.exits.push({ trackerId: 'tr1', status: 'FILLED', mode: 'live', verdictId: 'v_7f00', createdAt: new Date(NOW.getTime() - 60_000) });
    seedPlan(w.repo);
    w.setBook({ status: true, data: [] });
    await w.build().sweep('u1', NOW);
    expect(w.repo.events).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'STATUS', actor: 'code', payload: expect.objectContaining({ cause: 'APP_EXIT' }) })]));
  });

  it('failed positions read ({} — SmartAPI never rejects) is UNKNOWN, never "owner exited"', async () => {
    const w = world();
    w.trackers.push(tracker());
    seedPlan(w.repo);
    w.setBook({});
    const r = await w.build().sweep('u1', NOW);
    expect(r).toEqual({ created: 0, ownerEvents: 0 });
    expect(w.repo.plans.get('p1')).toEqual(expect.objectContaining({ status: 'IN_TRADE', lotsOpen: 1, version: 2 }));
    expect(w.repo.events).toHaveLength(0);
  });

  it('a thrown positions read is UNKNOWN too', async () => {
    const w = world();
    w.trackers.push(tracker());
    seedPlan(w.repo);
    w.sessions.withOwnerSession.mockRejectedValueOnce(new Error('no feed session'));
    expect(await w.build().sweep('u1', NOW)).toEqual({ created: 0, ownerEvents: 0 });
    expect(w.repo.plans.get('p1')!.status).toBe('IN_TRADE');
  });

  it('broker flat while the app order is still in flight → nothing (fill lag)', async () => {
    const w = world();
    w.trackers.push(tracker());
    w.orders.push({ id: 'so1', userId: 'u1', exchange: 'NFO', token: '43210', status: 'PLACED', planIntent: null, createdAt: new Date(NOW.getTime() - 60_000), updatedAt: NOW, filledAt: null, trackerId: null });
    seedPlan(w.repo);
    w.setBook({ status: true, data: [] });
    expect(await w.build().sweep('u1', NOW)).toEqual({ created: 0, ownerEvents: 0 });
  });

  it('9 open trackers with maxLivePlans 8 → 9 plans', async () => {
    const w = world();
    const data: unknown[] = [];
    for (let i = 1; i <= 9; i++) {
      const token = String(50000 + i);
      w.trackers.push(tracker({ id: `t${i}`, token, symbol: `NIFTY02DEC25${26000 + i * 50}CE` }));
      w.instruments.push(inst(token, `NIFTY02DEC25${26000 + i * 50}CE`));
      data.push(pos(token, 75));
    }
    w.setBook({ status: true, data });
    const r = await w.build(parseTradePlansConfig({ TRADE_PLANS: 'shadow', TRADE_PLAN_MAX_LIVE: '8' })).sweep('u1', NOW);
    expect(r.created).toBe(9);
    expect(w.repo.plans.size).toBe(9);
  });

  it('a tracker with the app order still in flight is left to the hand-off (no plan yet)', async () => {
    const w = world();
    w.trackers.push(tracker());
    w.instruments.push(inst('43210', 'NIFTY02DEC2526000CE'));
    w.orders.push({ id: 'so1', userId: 'u1', exchange: 'NFO', token: '43210', status: 'FILLED', planIntent: null, createdAt: new Date(NOW.getTime() - 60_000), updatedAt: NOW, filledAt: new Date(NOW.getTime() - 30_000), trackerId: null });
    w.setBook({ status: true, data: [pos('43210', 75)] });
    expect(await w.build().sweep('u1', NOW)).toEqual({ created: 0, ownerEvents: 0 });
    expect(w.repo.plans.size).toBe(0);
  });

  it('an app fill the hand-off never booked (past the grace) → DEFAULT plan with the LIVE ENTRY leg of that order', async () => {
    const w = world();
    w.trackers.push(tracker());
    w.instruments.push(inst('43210', 'NIFTY02DEC2526000CE'));
    w.orders.push({
      id: 'so1', userId: 'u1', exchange: 'NFO', token: '43210', tradingsymbol: 'NIFTY02DEC2526000CE', side: 'BUY', qty: 75, lots: 1, sl: 100, targets: [140],
      limitPrice: 120, fillPrice: 119.5, fillQty: 75, status: 'FILLED', planId: null, planIntent: null, source: 'signal',
      createdAt: new Date(NOW.getTime() - 20 * 60_000), updatedAt: new Date(NOW.getTime() - 19 * 60_000), filledAt: new Date(NOW.getTime() - 19 * 60_000), trackerId: 'tr1',
    });
    w.setBook({ status: true, data: [pos('43210', 75)] });
    const r = await w.build().sweep('u1', NOW);
    expect(r.created).toBe(1);
    const plans = [...w.repo.plans.values()];
    expect(plans).toEqual([expect.objectContaining({ trackerId: 'tr1', createdBy: 'code:default-signal' })]);
    expect(w.repo.legs).toEqual([expect.objectContaining({ kind: 'ENTRY', mode: 'LIVE', signalOrderId: 'so1', price: 119.5 })]);
  });

  it('owner opens by hand on a WATCHING plan\'s contract → that plan takes the position (no new plan)', async () => {
    const w = world();
    w.trackers.push(tracker({ id: 'tr2' }));
    w.instruments.push(inst('43210', 'NIFTY02DEC2526000CE'));
    seedPlan(w.repo, { status: 'WATCHING', trackerId: 'tr1', lotsOpen: 0, reEntriesUsed: 1 });
    w.setBook({ status: true, data: [pos('43210', 75)] });
    const r = await w.build().sweep('u1', NOW);
    expect(r).toEqual({ created: 0, ownerEvents: 1 });
    expect(w.repo.plans.size).toBe(1);
    expect(w.repo.plans.get('p1')).toEqual(expect.objectContaining({ status: 'IN_TRADE', trackerId: 'tr2', lotsOpen: 1, reEntriesUsed: 1 }));
    expect(w.repo.legs).toEqual([expect.objectContaining({ kind: 'REENTRY', mode: 'OWNER', trackerId: 'tr2' })]);
    expect(w.nudges).toEqual([{ planId: 'p1', reason: 'OWNER' }]);
  });

  it('TRADE_PLANS off → sweep returns zeros and reads nothing; init subscribes to nothing', async () => {
    const w = world();
    w.trackers.push(tracker());
    seedPlan(w.repo);
    const svc = w.build(off);
    svc.onModuleInit();
    expect(await svc.sweep('u1', NOW)).toEqual({ created: 0, ownerEvents: 0 });
    expect(w.reads).toEqual([]);
    expect(w.repo.calls).toBe(0);
    expect(w.sessions.withOwnerSession).not.toHaveBeenCalled();
    expect(w.trackerSvc.onOpenSetChanged).not.toHaveBeenCalled();
    svc.onModuleDestroy();
  });

  it('nothing open and no plan in trade → no broker read', async () => {
    const w = world();
    expect(await w.build().sweep('u1', NOW)).toEqual({ created: 0, ownerEvents: 0 });
    expect(w.sessions.withOwnerSession).not.toHaveBeenCalled();
  });

  it('shadow: init subscribes to onOpenSetChanged and an open-set change runs a sweep', async () => {
    const w = world();
    w.trackers.push(tracker());
    w.instruments.push(inst('43210', 'NIFTY02DEC2526000CE'));
    w.setBook({ status: true, data: [pos('43210', 75)] });
    const svc = w.build();
    svc.onModuleInit();
    expect(w.listeners).toHaveLength(1);
    w.listeners[0]('u1', { opened: 1, closed: 0 });
    await new Promise((r) => setTimeout(r, 20));
    expect(w.repo.plans.size).toBe(1);
    svc.onModuleDestroy();
  });

  it('an app exit made before this position opened is not its exit → broker flat = OWNER_EXIT', async () => {
    const w = world();
    w.trackers.push(tracker());
    w.exits.push({ trackerId: 'tr1', status: 'FILLED', mode: 'live', createdAt: new Date(NOW.getTime() - 3 * 3_600_000) });
    seedPlan(w.repo);
    w.repo.legs.push(leg({ at: new Date(NOW.getTime() - 30 * 60_000) }));
    w.setBook({ status: true, data: [] });
    await w.build().sweep('u1', NOW);
    expect(w.repo.events).toEqual(expect.arrayContaining([expect.objectContaining({ actor: 'owner', payload: expect.objectContaining({ cause: 'OWNER_EXIT' }) })]));
  });

  it('a FAILED exit whose order may have reached the broker (ORDER_UNCERTAIN) counts as the app exit', async () => {
    const w = world();
    w.trackers.push(tracker());
    w.exits.push({ trackerId: 'tr1', status: 'FAILED', mode: 'live', createdAt: new Date(NOW.getTime() - 60_000), reason: 'ORDER_UNCERTAIN', brokerOrderId: null });
    seedPlan(w.repo);
    w.setBook({ status: true, data: [] });
    await w.build().sweep('u1', NOW);
    expect(w.repo.events).toEqual(expect.arrayContaining([expect.objectContaining({ actor: 'code', payload: expect.objectContaining({ cause: 'APP_EXIT' }) })]));
  });

  it('the position is gone (owner exit): an open PAPER ADD leg on the plan is closed at the broker exit price too (Task 30)', async () => {
    const w = world();
    w.trackers.push(tracker({ status: 'CLOSED', exitPrice: 131 }));
    seedPlan(w.repo);
    w.repo.legs.push(leg({ id: 'live', underlyingPrice: 25900 }));
    w.repo.legs.push(leg({ id: 'paper-add', kind: 'ADD', mode: 'PAPER', price: 140, signalOrderId: null, underlyingPrice: 25950 }));
    w.setBook({ status: true, data: [] });
    await w.build().sweep('u1', NOW);
    const paper = w.repo.legs.find((l) => l.id === 'paper-add')!;
    expect(paper).toEqual(expect.objectContaining({ closedAt: NOW, exitPrice: 131 }));
    expect((paper as unknown as { pnl: number }).pnl).toBeCloseTo((131 - 140) * 75, 2);
    expect(w.repo.legs.find((l) => l.id === 'live')).toEqual(expect.objectContaining({ closedAt: NOW, exitPrice: 131 }));
  });

  it('owner exit closes the open legs; after an app re-entry facts().avgEntryUnderlying reflects only the new leg', async () => {
    const w = world();
    w.trackers.push(tracker({ status: 'CLOSED', exitPrice: 131 }));
    seedPlan(w.repo);
    w.repo.legs.push(leg({ id: 'old', underlyingPrice: 25900 }));
    w.setBook({ status: true, data: [] });
    await w.build().sweep('u1', NOW);
    const old = w.repo.legs.find((l) => l.id === 'old')!;
    expect(old).toEqual(expect.objectContaining({ closedAt: NOW, exitPrice: 131 }));
    expect((old as unknown as { pnl: number }).pnl).toBeCloseTo((131 - 120) * 75, 2);
    expect((old as unknown as { charges: number }).charges).toBeGreaterThan(0);
    await w.handoffOf().onEntryFill({
      userId: 'u1', trackerId: 'tr2', orderRowId: 'so9', planId: 'p1', intent: 'REENTRY', source: 'plan', price: 125, qty: 75, lots: 1,
      at: new Date(NOW.getTime() + 60_000), contract: planBody().contract!, side: 'BUY', sl: 100, targets: [], underlying: 'NIFTY', underlyingPrice: 26000,
    });
    const facts = await factsRepo(w).facts('p1', 'u1', new Date(NOW.getTime() + 120_000));
    expect(facts?.avgEntryUnderlying).toBe(26000);
    expect(facts?.status).toBe('IN_TRADE');
  });

  it('a live re-entry closed at a loss (app exit) counts in reentryLossesToday', async () => {
    const w = world();
    w.trackers.push(tracker({ status: 'CLOSED', exitPrice: 100 }));
    w.exits.push({ trackerId: 'tr1', status: 'FILLED', mode: 'live', createdAt: new Date(NOW.getTime() - 60_000) });
    seedPlan(w.repo, { reEntriesUsed: 1 });
    w.repo.legs.push(leg({ id: 're', kind: 'REENTRY', signalOrderId: 'so9', price: 120 }));
    w.setBook({ status: true, data: [] });
    await w.build().sweep('u1', NOW);
    expect((w.repo.legs.find((l) => l.id === 're') as unknown as { pnl: number }).pnl).toBeLessThan(0);
    const facts = await factsRepo(w).facts('p1', 'u1', NOW);
    expect(facts?.reentryLossesToday).toBe(1);
  });

  it('owner reduces 2 lots → 1: the oldest leg is closed FIFO for the reduced qty (split when larger)', async () => {
    const w = world();
    w.trackers.push(tracker({ qty: 150 }));
    seedPlan(w.repo, { lotsOpen: 2 });
    w.repo.legs.push(leg({ id: 'big', qty: 150, lots: 2 }));
    w.setBook({ status: true, data: [pos('43210', 75, 140)] });
    await w.build().sweep('u1', NOW);
    expect(w.repo.plans.get('p1')!.lotsOpen).toBe(1);
    expect(w.repo.legs.find((l) => l.id === 'big')).toEqual(expect.objectContaining({ qty: 75, lots: 1, closedAt: null }));
    const closed = w.repo.legs.filter((l) => l.closedAt !== null && ['ENTRY', 'ADD', 'REENTRY'].includes(l.kind));
    expect(closed).toEqual([expect.objectContaining({ qty: 75, lots: 1, exitPrice: 140, signalOrderId: null })]);
  });
});

/** A leg on plan p1 (LIVE ENTRY, 75 @ 120). */
function leg(over: Partial<NewPlanLeg & { id: string; closedAt: Date | null }> = {}): NewPlanLeg & { id: string; closedAt: Date | null } {
  return {
    id: 'l1', planId: 'p1', kind: 'ENTRY', mode: 'LIVE', signalOrderId: 'so0', trackerId: 'tr1', exchange: 'NFO', token: '43210',
    tradingsymbol: 'NIFTY02DEC2526000CE', lots: 1, qty: 75, price: 120, underlyingPrice: 25900, at: new Date(NOW.getTime() - 30 * 60_000),
    decidedBy: 'code', closedAt: null, ...over,
  };
}

type Where = Record<string, unknown>;
function matches(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return (cond as Where[]).some((w) => matches(row, w));
    const v = row[k];
    if (cond === null) return v === null || v === undefined;
    if (cond instanceof Date || typeof cond !== 'object') return v === cond;
    const c = cond as Record<string, unknown>;
    if ('in' in c) return (c.in as unknown[]).includes(v);
    if ('notIn' in c) return !(c.notIn as unknown[]).includes(v);
    if ('gte' in c) return v instanceof Date && v.getTime() >= (c.gte as Date).getTime();
    if ('not' in c) return v !== c.not;
    return true;
  });
}

/** The REAL TradePlanRepository.facts over the fake world's rows. */
function factsRepo(w: ReturnType<typeof world>): TradePlanRepository {
  const prisma = {
    tradePlan: {
      findUnique: async (a: { where: { id: string } }) => w.repo.plans.get(a.where.id) ?? null,
      findMany: async (a: { where: Where }) => [...w.repo.plans.values()].filter((p) => matches(p as unknown as Record<string, unknown>, a.where)),
    },
    tradePlanLeg: { findMany: async (a: { where: Where }) => w.repo.legs.filter((l) => matches(l as unknown as Record<string, unknown>, a.where)) },
    signalOrder: { findMany: async () => [] },
  };
  return new TradePlanRepository(prisma as never);
}
