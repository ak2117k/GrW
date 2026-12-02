import { EventEmitter2 } from '@nestjs/event-emitter';
import type { NewPlan, NewPlanEvent, NewPlanLeg, PlanBody, PlanPatch, TradePlanRow } from '../domain/plan.types';
import type { TradePlanRepository } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig } from '../trade-plans.config';
import type { PlanEntryFill } from '../trade-plans.tokens';
import { PlanHandoffService } from './plan-handoff.service';
import { PlanStore } from './plan-store.service';

const NOW = new Date('2026-12-01T05:00:00.000Z'); // 10:30 IST
const shadow = parseTradePlansConfig({ TRADE_PLANS: 'shadow' });
const off = parseTradePlansConfig({});

/** In-memory plan repository: the version lock and the one-live-plan-per-tracker index behave like the real one. */
class FakeRepo {
  plans = new Map<string, TradePlanRow>();
  events: NewPlanEvent[] = [];
  legs: Array<NewPlanLeg & { id: string; closedAt: Date | null }> = [];
  n = 0;
  writes = 0;

  private live(trackerId: string) {
    return [...this.plans.values()].find((p) => p.trackerId === trackerId && p.status !== 'DONE' && p.status !== 'CANCELLED') ?? null;
  }
  async byId(id: string) {
    const p = this.plans.get(id);
    return p ? { ...p, body: JSON.parse(JSON.stringify(p.body)) } : null;
  }
  async activeForTracker(trackerId: string) {
    return this.live(trackerId);
  }
  async active(userId: string) {
    return [...this.plans.values()].filter((p) => p.userId === userId && p.status !== 'DONE' && p.status !== 'CANCELLED');
  }
  async createForTracker(p: NewPlan & { trackerId: string }) {
    const existing = this.live(p.trackerId);
    if (existing) return { row: existing, created: false };
    this.writes++;
    const row: TradePlanRow = { ...p, id: `plan${++this.n}`, version: 1, createdAt: NOW, updatedAt: NOW };
    this.plans.set(row.id, row);
    return { row, created: true };
  }
  async updateWithEvents(id: string, v: number, patch: PlanPatch, evs: NewPlanEvent[]) {
    const p = this.plans.get(id);
    if (!p || p.version !== v) return null;
    if (patch.trackerId && patch.trackerId !== p.trackerId && this.live(patch.trackerId)) throw new Error('P2002');
    this.writes++;
    const next = { ...p, ...patch, version: v + 1 } as TradePlanRow;
    this.plans.set(id, next);
    this.events.push(...evs);
    return next;
  }
  async appendEvent(e: NewPlanEvent) {
    this.writes++;
    this.events.push(e);
    return `e${this.events.length}`;
  }
  async openLegs(planId: string) {
    return this.legs.filter((l) => l.planId === planId && l.closedAt === null && ['ENTRY', 'ADD', 'REENTRY'].includes(l.kind));
  }
  async addLeg(l: NewPlanLeg) {
    this.writes++;
    const id = `leg${this.legs.length + 1}`;
    this.legs.push({ ...l, id, closedAt: null });
    return id;
  }
}

/** Prisma stand-in: the booking transaction's lock is a no-op here (in-process serialisation is what is proven). */
function fakePrisma(repo: FakeRepo) {
  const tick = () => new Promise<void>((r) => setImmediate(r));
  const tx = {
    $executeRaw: jest.fn(async (..._a: unknown[]) => {
      await tick();
      return 1;
    }),
    tradePlanLeg: {
      findFirst: jest.fn(async (args: { where: { signalOrderId: string } }) => {
        await tick();
        const l = repo.legs.find((x) => x.signalOrderId === args.where.signalOrderId);
        return l ? { ...l } : null;
      }),
      create: jest.fn(async (args: { data: NewPlanLeg & { id: string } }) => {
        await tick();
        repo.writes++;
        if (args.data.signalOrderId && repo.legs.some((x) => x.signalOrderId === args.data.signalOrderId)) throw new Error('P2002 trade_plan_legs_signal_order_key');
        repo.legs.push({ ...args.data, closedAt: null });
        return args.data;
      }),
      update: jest.fn(async (args: { where: { id: string }; data: { qty: number; lots: number } }) => {
        repo.writes++;
        const l = repo.legs.find((x) => x.id === args.where.id)!;
        Object.assign(l, args.data);
        return l;
      }),
    },
  };
  return {
    tx,
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    tradePlanLeg: tx.tradePlanLeg,
  };
}

const contract = { exchange: 'NFO', token: '43210', tradingsymbol: 'NIFTY02DEC2526000CE', lotSize: 75, tick: 0.05, kind: 'CE' as const, expiry: null };

const fill = (over: Partial<PlanEntryFill> = {}): PlanEntryFill => ({
  userId: 'u1',
  trackerId: 'tr1',
  orderRowId: 'so1',
  planId: null,
  intent: 'ENTRY',
  source: 'signal',
  price: 120,
  qty: 75,
  lots: 1,
  at: NOW,
  contract,
  side: 'BUY',
  sl: 100,
  targets: [140, 160],
  underlying: 'NIFTY',
  underlyingPrice: 25950,
  ...over,
});

function make(cfg = shadow) {
  const repo = new FakeRepo();
  const prisma = fakePrisma(repo);
  const events = new EventEmitter2();
  const store = new PlanStore(repo as unknown as TradePlanRepository, cfg, events);
  const svc = new PlanHandoffService(repo as unknown as TradePlanRepository, store, prisma as never, cfg);
  return { repo, prisma, svc, store };
}

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'TREND_PULLBACK',
  underlyingRef: null,
  contract: { ...contract },
  entry: null,
  sl: { underlying: 25850, premium: null, rule: 'swing low' },
  targets: { underlying: [26050], premium: [], rule: 'range high' },
  trail: { rule: 'NONE' },
  add: { allowed: true, minProfitRisk: 1, maxLots: 2 },
  book: { rule: 'at target' },
  reentry: { max: 4 },
  waitFor: null,
  standAside: null,
  range: null,
  expiresAt: '2026-12-01T10:00:00.000Z',
  source: 'SUPREME',
  ...over,
});

const seedPlan = (repo: FakeRepo, over: Partial<TradePlanRow> = {}): TradePlanRow => {
  const p: TradePlanRow = {
    id: 'p1',
    userId: 'u1',
    underlying: 'NIFTY',
    direction: 'LONG',
    setup: 'TREND_PULLBACK',
    status: 'WATCHING',
    ownerAgent: 'trade-agent',
    trackerId: 'trOld',
    createdBy: 'supreme',
    mode: 'live',
    body: body(),
    currentSl: 25850,
    currentTargets: [26050],
    lotsOpen: 0,
    lotsMax: 2,
    reEntriesUsed: 1,
    version: 5,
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

describe('PlanHandoffService.onEntryFill', () => {
  it('signal fill, no planId → one IN_TRADE DEFAULT plan + LIVE ENTRY leg', async () => {
    const { repo, svc } = make();
    await svc.onEntryFill(fill());
    const plans = [...repo.plans.values()];
    expect(plans).toHaveLength(1);
    expect(plans[0]).toEqual(
      expect.objectContaining({ status: 'IN_TRADE', setup: 'DEFAULT', trackerId: 'tr1', lotsOpen: 1, createdBy: 'code:default-signal', mode: 'shadow' }),
    );
    expect(plans[0].body.sl.premium).toBe(100);
    expect(repo.legs).toEqual([
      expect.objectContaining({ planId: plans[0].id, kind: 'ENTRY', mode: 'LIVE', signalOrderId: 'so1', trackerId: 'tr1', qty: 75, lots: 1, price: 120, underlyingPrice: 25950 }),
    ]);
    expect(repo.events).toEqual([expect.objectContaining({ planId: plans[0].id, kind: 'PLAN_SET', actor: 'code' })]);
  });

  it('fill with planId and intent REENTRY → REENTRY leg on that plan, reEntriesUsed 1 → 2, status IN_TRADE', async () => {
    const { repo, svc } = make();
    seedPlan(repo);
    await svc.onEntryFill(fill({ planId: 'p1', intent: 'REENTRY', source: 'plan', trackerId: 'tr2', orderRowId: 'so9' }));
    const p = repo.plans.get('p1')!;
    expect(p).toEqual(expect.objectContaining({ status: 'IN_TRADE', reEntriesUsed: 2, trackerId: 'tr2', lotsOpen: 1, version: 6 }));
    expect(repo.legs).toEqual([expect.objectContaining({ planId: 'p1', kind: 'REENTRY', mode: 'LIVE', signalOrderId: 'so9', trackerId: 'tr2' })]);
    expect(repo.events.map((e) => e.kind)).toEqual(['STATUS', 'LEG']);
    expect(repo.events[0].payload).toEqual(expect.objectContaining({ from: 'WATCHING', to: 'IN_TRADE', cause: 'REENTRY_FILL' }));
    expect(repo.plans.size).toBe(1);
  });

  it('intent ADD → ADD leg, lotsOpen + lots, the plan SL kept, pending ADD cleared', async () => {
    const { repo, svc } = make();
    seedPlan(repo, { status: 'IN_TRADE', trackerId: 'tr1', lotsOpen: 1, body: { ...body(), pendingAdd: { barTs: 1, version: 4 } } as PlanBody });
    await svc.onEntryFill(fill({ planId: 'p1', intent: 'ADD', source: 'plan', orderRowId: 'soAdd' }));
    const p = repo.plans.get('p1')!;
    expect(p.lotsOpen).toBe(2);
    expect(p.currentSl).toBe(25850);
    expect((p.body as PlanBody & { pendingAdd?: unknown }).pendingAdd ?? null).toBeNull();
    expect(repo.legs).toEqual([expect.objectContaining({ kind: 'ADD', mode: 'LIVE', signalOrderId: 'soAdd' })]);
  });

  it('PARTIAL then FILLED for the same order → one leg grown to the filled qty, counters bumped once', async () => {
    const { repo, svc } = make();
    seedPlan(repo);
    await svc.onEntryFill(fill({ planId: 'p1', intent: 'REENTRY', trackerId: 'tr2', orderRowId: 'so9', qty: 75, lots: 1 }));
    await svc.onEntryFill(fill({ planId: 'p1', intent: 'REENTRY', trackerId: 'tr2', orderRowId: 'so9', qty: 150, lots: 2 }));
    await svc.onEntryFill(fill({ planId: 'p1', intent: 'REENTRY', trackerId: 'tr2', orderRowId: 'so9', qty: 150, lots: 2 }));
    const p = repo.plans.get('p1')!;
    expect(p.reEntriesUsed).toBe(2);
    expect(p.lotsOpen).toBe(2);
    expect(repo.legs).toEqual([expect.objectContaining({ signalOrderId: 'so9', qty: 150, lots: 2, kind: 'REENTRY' })]);
  });

  it('two concurrent hand-offs of the same fill → exactly one leg (serialised per order row, under the advisory lock)', async () => {
    const { repo, prisma, svc } = make();
    await Promise.all([svc.onEntryFill(fill()), svc.onEntryFill(fill())]);
    expect(repo.legs).toHaveLength(1);
    expect(repo.plans.size).toBe(1);
    expect(prisma.tx.$executeRaw).toHaveBeenCalledTimes(2);
    const [strings, key] = prisma.tx.$executeRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(strings.join('?')).toContain('pg_advisory_xact_lock(hashtext(');
    expect(key).toBe('plan-leg:so1');
  });

  it('the same signal fill twice → one plan, one leg', async () => {
    const { repo, svc } = make();
    await svc.onEntryFill(fill());
    await svc.onEntryFill(fill());
    expect(repo.plans.size).toBe(1);
    expect(repo.legs).toHaveLength(1);
  });

  it('a tracker the adoption sweep already planned → no second plan and no double-booked leg', async () => {
    const { repo, svc } = make();
    seedPlan(repo, { id: 'pA', status: 'IN_TRADE', trackerId: 'tr1', lotsOpen: 1, createdBy: 'code:default-thesis' });
    repo.legs.push({ id: 'legA', planId: 'pA', kind: 'ENTRY', mode: 'LIVE', signalOrderId: 'so1', trackerId: 'tr1', exchange: 'NFO', token: '43210', tradingsymbol: 'X', lots: 1, qty: 75, price: 120, underlyingPrice: null, at: NOW, decidedBy: 'code', closedAt: null });
    await svc.onEntryFill(fill());
    expect(repo.plans.size).toBe(1);
    expect(repo.legs).toHaveLength(1);
  });

  it('plan gone (terminal) on a REENTRY fill → the trade still gets a DEFAULT plan', async () => {
    const { repo, svc } = make();
    seedPlan(repo, { status: 'DONE' });
    await svc.onEntryFill(fill({ planId: 'p1', intent: 'REENTRY', trackerId: 'tr2', orderRowId: 'so9' }));
    const live = [...repo.plans.values()].filter((p) => p.status === 'IN_TRADE');
    expect(live).toEqual([expect.objectContaining({ trackerId: 'tr2', setup: 'DEFAULT' })]);
  });

  it('TRADE_PLANS off → nothing written, nothing read', async () => {
    const { repo, prisma, svc } = make(off);
    seedPlan(repo);
    await svc.onEntryFill(fill());
    await svc.onEntryFill(fill({ planId: 'p1', intent: 'REENTRY' }));
    expect(repo.writes).toBe(0);
    expect(repo.legs).toHaveLength(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.tradePlanLeg.findFirst).not.toHaveBeenCalled();
  });

  it('no config injected → off (env-less defaults), nothing written', async () => {
    const repo = new FakeRepo();
    const prisma = fakePrisma(repo);
    const store = new PlanStore(repo as unknown as TradePlanRepository);
    const svc = new PlanHandoffService(repo as unknown as TradePlanRepository, store, prisma as never);
    await svc.onEntryFill(fill());
    expect(repo.writes).toBe(0);
  });
});
