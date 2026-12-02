import { EventEmitter2 } from '@nestjs/event-emitter';
import { validatePlanDecision } from '../domain/plan-agent-validate';
import { BAR_MS, type NewPlan, type NewPlanEvent, type PlanBody, type PlanDecision, type PlanPatch, type PlanReply, type TradePlanRow } from '../domain/plan.types';
import type { TradePlanRepository } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig } from '../trade-plans.config';
import { PLAN_NUDGE_EVENT } from '../trade-plans.tokens';
import { PLAN_DESK_WAKE_EVENT, PlanStore } from './plan-store.service';

const BAR = Date.UTC(2026, 11, 1, 7, 15);
const NOW = new Date(BAR + BAR_MS + 20_000);
const cfg = parseTradePlansConfig({ TRADE_PLANS: 'shadow' });

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'TREND_PULLBACK',
  underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
  contract: null,
  entry: { low: 25880, high: 25900 },
  sl: { underlying: 25850, premium: null, rule: 'swing low' },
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

const seed = (over: Partial<TradePlanRow> = {}): TradePlanRow => ({
  id: 'p1',
  userId: 'u1',
  underlying: 'NIFTY',
  direction: 'LONG',
  setup: 'TREND_PULLBACK',
  status: 'IN_TRADE',
  ownerAgent: 'trade-agent',
  trackerId: 't1',
  createdBy: 'test',
  mode: 'paper',
  body: body(),
  currentSl: 25850,
  currentTargets: [26050],
  lotsOpen: 1,
  lotsMax: 2,
  reEntriesUsed: 0,
  version: 3,
  validUntil: new Date('2026-12-01T10:00:00.000Z'),
  lastLookAt: null,
  nextLookAt: null,
  createdAt: new Date(BAR - 10 * BAR_MS),
  updatedAt: new Date(BAR - BAR_MS),
  ...over,
});

const clone = (p: TradePlanRow): TradePlanRow => ({ ...p, body: JSON.parse(JSON.stringify(p.body)), currentTargets: [...p.currentTargets] });
const tick = () => new Promise<void>((r) => setImmediate(r));

/** In-memory repo with the real optimistic-lock contract: update() → null when the version moved. Reads/writes yield. */
class FakeRepo {
  rows = new Map<string, TradePlanRow>();
  events: NewPlanEvent[] = [];
  updates = 0;
  conflicts = 0;
  async byId(id: string) {
    await tick();
    const r = this.rows.get(id);
    return r ? clone(r) : null;
  }
  async update(id: string, expected: number, patch: PlanPatch) {
    await tick();
    const r = this.rows.get(id);
    if (!r || r.version !== expected) {
      this.conflicts++;
      return null;
    }
    const next = { ...clone(r), ...patch, version: r.version + 1 } as TradePlanRow;
    this.rows.set(id, next);
    this.updates++;
    return clone(next);
  }
  failEvents = false;
  /** Atomic like the real one: a failing event leaves the row untouched. */
  async updateWithEvents(id: string, expected: number, patch: PlanPatch, evs: NewPlanEvent[]) {
    await tick();
    const r = this.rows.get(id);
    if (!r || r.version !== expected) {
      this.conflicts++;
      return null;
    }
    if (this.failEvents) throw new Error('event insert failed');
    const next = { ...clone(r), ...patch, version: r.version + 1 } as TradePlanRow;
    this.rows.set(id, next);
    this.updates++;
    this.events.push(...evs);
    return clone(next);
  }
  async createWithEvent(p: NewPlan, ev: Omit<NewPlanEvent, 'planId' | 'version'>) {
    const row = await this.create(p);
    this.events.push({ ...ev, planId: row.id, version: row.version });
    return row;
  }
  async create(p: NewPlan) {
    const row = { ...p, id: 'p-new', version: 1, createdAt: NOW, updatedAt: NOW } as TradePlanRow;
    this.rows.set(row.id, row);
    return clone(row);
  }
  async appendEvent(e: NewPlanEvent) {
    this.events.push(e);
    return `e${this.events.length}`;
  }
}

const base = { reason: 'r', evidence: ['15m close 25,930'], profitRisk: 1.5, barTs: BAR };
const reply = (d: Record<string, unknown>, cancelWait: string | null = null): PlanReply => ({ decision: { ...base, ...d } as PlanDecision, report: '', cancelWait });

function make(rows: TradePlanRow[] = [seed()], emitter?: EventEmitter2) {
  const repo = new FakeRepo();
  for (const r of rows) repo.rows.set(r.id, clone(r));
  const store = new PlanStore(repo as unknown as TradePlanRepository, cfg, emitter);
  return { repo, store };
}

/** The look's own check: validatePlanDecision against the plan version it is applied to (last close 25,930). */
const lookRevalidate = (r: PlanReply) => (p: TradePlanRow) =>
  validatePlanDecision(r, { plan: p, barTs: BAR, lastClose: 25930, n15: 40, ownerRestingOrder: false, avgEntryUnderlying: 25890, capDistanceUnderlying: 60 });

describe('PlanStore.apply', () => {
  it('applies a decision under the version lock and writes its events against the version read', async () => {
    const { repo, store } = make();
    const res = await store.apply('p1', reply({ action: 'MOVE_SL', underlyingSl: 25870 }), { actor: 'trade-agent', now: NOW, barTs: BAR });
    expect(res).toMatchObject({ ok: true, effects: [{ kind: 'ARM_SL', underlying: 25870 }] });
    expect(res.ok && res.plan.version).toBe(4);
    expect(res.ok && res.plan.currentSl).toBe(25870);
    expect(repo.events).toEqual([expect.objectContaining({ kind: 'SL_MOVED', actor: 'trade-agent', version: 3, barTs: BAR })]);
  });

  it('concurrent Supreme refine (MOVE_TARGET via apply) and agent MOVE_SL on version 3 → both land, final version 5, no event lost', async () => {
    const { repo, store } = make();
    const supremeReply = reply({ action: 'MOVE_TARGET', underlyingTargets: [26080] });
    const agentReply = reply({ action: 'MOVE_SL', underlyingSl: 25870 });
    const agentRevalidate = jest.fn(lookRevalidate(agentReply));
    const [a, b] = await Promise.all([
      store.apply('p1', supremeReply, { actor: 'supreme', now: NOW, barTs: BAR }),
      store.apply('p1', agentReply, { actor: 'trade-agent', now: NOW, barTs: BAR, revalidate: agentRevalidate }),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(repo.conflicts).toBe(1);
    const final = repo.rows.get('p1') as TradePlanRow;
    expect(final.version).toBe(5);
    expect(final.currentTargets).toEqual([26080]); // the Supreme's write survived
    expect(final.currentSl).toBe(25870); // and so did the agent's
    expect(repo.events.map((e) => e.kind).sort()).toEqual(['SL_MOVED', 'TARGET_MOVED']);
    // the loser re-validated on the NEW version (4), not blindly retried
    expect(agentRevalidate).toHaveBeenCalledTimes(2);
    expect(agentRevalidate.mock.calls[1][0].version).toBe(4);
    expect(repo.events.find((e) => e.kind === 'SL_MOVED')?.version).toBe(4);
  });

  it('loser whose SL became a loosen on the new version → INVALID NEVER_LOOSEN, the winner kept', async () => {
    const { repo, store } = make();
    const [sup, agent] = await Promise.all([
      store.apply('p1', reply({ action: 'MOVE_SL', underlyingSl: 25890 }), { actor: 'supreme', now: NOW, barTs: BAR }),
      store.apply('p1', reply({ action: 'MOVE_SL', underlyingSl: 25870 }), { actor: 'trade-agent', now: NOW, barTs: BAR }),
    ]);
    expect(sup.ok).toBe(true);
    expect(agent).toEqual({ ok: false, reason: 'INVALID', problems: ['NEVER_LOOSEN'] });
    expect(repo.rows.get('p1')?.currentSl).toBe(25890);
    expect(repo.rows.get('p1')?.version).toBe(4);
  });

  it('revalidate on the new version returns problems → INVALID, plan unchanged', async () => {
    const { repo, store } = make();
    // another writer moves the plan to WATCHING between the read and the write
    const origUpdate = repo.updateWithEvents.bind(repo);
    let first = true;
    repo.updateWithEvents = async (id, v, patch, evs) => {
      if (first) {
        first = false;
        const r = repo.rows.get(id) as TradePlanRow;
        repo.rows.set(id, { ...r, status: 'WATCHING', lotsOpen: 0, version: r.version + 1 });
      }
      return origUpdate(id, v, patch, evs);
    };
    const r = reply({ action: 'MOVE_TARGET', underlyingTargets: [26080] });
    const res = await store.apply('p1', r, { actor: 'trade-agent', now: NOW, barTs: BAR, revalidate: lookRevalidate(r) });
    expect(res).toEqual({ ok: false, reason: 'INVALID', problems: ['WRONG_STATUS'] });
    const after = repo.rows.get('p1') as TradePlanRow;
    expect(after.version).toBe(4);
    expect(after.currentTargets).toEqual([26050]);
    expect(repo.events).toEqual([]);
  });

  it('revalidate problems on the first read → INVALID, nothing written', async () => {
    const { repo, store } = make();
    const res = await store.apply('p1', reply({ action: 'MOVE_SL', underlyingSl: 25870 }), { actor: 'trade-agent', now: NOW, barTs: BAR, revalidate: () => ['STALE_BAR'] });
    expect(res).toEqual({ ok: false, reason: 'INVALID', problems: ['STALE_BAR'] });
    expect(repo.updates).toBe(0);
  });

  it('two writers ADD on the same version → exactly one ADD effect; the loser is refused ADD_PENDING', async () => {
    const { repo, store } = make();
    const r = reply({ action: 'ADD', lots: 1 });
    const res = await Promise.all([
      store.apply('p1', r, { actor: 'trade-agent', now: NOW, barTs: BAR }),
      store.apply('p1', r, { actor: 'supreme', now: NOW, barTs: BAR }),
    ]);
    const effects = res.flatMap((x) => (x.ok ? x.effects : []));
    expect(effects.filter((e) => e.kind === 'ADD')).toHaveLength(1);
    expect(res.filter((x) => !x.ok)).toEqual([{ ok: false, reason: 'INVALID', problems: ['ADD_PENDING'] }]);
    // the fill (or reject) clears it, and a later ADD may go again
    expect((await store.resolvePendingAdd('p1', 'FILLED', NOW)).ok).toBe(true);
    expect((repo.rows.get('p1')?.body as unknown as { pendingAdd: unknown }).pendingAdd).toBeNull();
  });

  it('a failed write (event insert) → WRITE_FAILED, plan unchanged, no effects returned', async () => {
    const { repo, store } = make();
    repo.failEvents = true;
    const res = await store.apply('p1', reply({ action: 'MOVE_SL', underlyingSl: 25870 }), { actor: 'trade-agent', now: NOW, barTs: BAR });
    expect(res).toEqual({ ok: false, reason: 'WRITE_FAILED', problems: ['event insert failed'] });
    expect(repo.rows.get('p1')).toMatchObject({ version: 3, currentSl: 25850 });
    expect(repo.events).toEqual([]);
  });

  it('a second conflict → VERSION_CONFLICT, nothing of ours written', async () => {
    const { repo, store } = make();
    repo.updateWithEvents = async (id) => {
      const r = repo.rows.get(id) as TradePlanRow;
      repo.rows.set(id, { ...r, version: r.version + 1 }); // someone always wins first
      return null;
    };
    const res = await store.apply('p1', reply({ action: 'HOLD' }), { actor: 'trade-agent', now: NOW, barTs: BAR });
    expect(res).toEqual({ ok: false, reason: 'VERSION_CONFLICT' });
    expect(repo.events).toEqual([]);
  });

  it('apply on a DONE plan → TERMINAL', async () => {
    const { repo, store } = make([seed({ status: 'DONE' })]);
    expect(await store.apply('p1', reply({ action: 'HOLD' }), { actor: 'trade-agent', now: NOW, barTs: BAR })).toEqual({ ok: false, reason: 'TERMINAL' });
    expect(repo.updates).toBe(0);
  });

  it('plan gone → NOT_FOUND; plan gone after a conflict → NOT_FOUND', async () => {
    const { store } = make([]);
    expect(await store.apply('p1', reply({ action: 'HOLD' }), { actor: 'trade-agent', now: NOW, barTs: BAR })).toEqual({ ok: false, reason: 'NOT_FOUND' });
    const two = make();
    two.repo.updateWithEvents = async (id) => {
      two.repo.rows.delete(id);
      return null;
    };
    expect(await two.store.apply('p1', reply({ action: 'HOLD' }), { actor: 'trade-agent', now: NOW, barTs: BAR })).toEqual({ ok: false, reason: 'NOT_FOUND' });
  });

  it('plan went terminal between read and write → TERMINAL', async () => {
    const { repo, store } = make();
    repo.updateWithEvents = async (id) => {
      const r = repo.rows.get(id) as TradePlanRow;
      repo.rows.set(id, { ...r, status: 'CANCELLED', version: r.version + 1 });
      return null;
    };
    expect(await store.apply('p1', reply({ action: 'HOLD' }), { actor: 'trade-agent', now: NOW, barTs: BAR })).toEqual({ ok: false, reason: 'TERMINAL' });
  });
});

describe('PlanStore.applyOwner', () => {
  it('owner exit always lands: re-reads on a conflict and re-applies to the new version', async () => {
    const { repo, store } = make();
    const origUpdate = repo.updateWithEvents.bind(repo);
    let first = true;
    repo.updateWithEvents = async (id, v, patch, evs) => {
      if (first) {
        first = false;
        const r = repo.rows.get(id) as TradePlanRow;
        repo.rows.set(id, { ...r, currentSl: 25870, version: r.version + 1 });
      }
      return origUpdate(id, v, patch, evs);
    };
    const res = await store.applyOwner('p1', { kind: 'OWNER_EXIT', price: 120 }, NOW);
    expect(res.ok).toBe(true);
    const after = repo.rows.get('p1') as TradePlanRow;
    expect(after).toMatchObject({ status: 'WATCHING', lotsOpen: 0, currentSl: 25870, version: 5 });
    expect(repo.events).toEqual([expect.objectContaining({ kind: 'STATUS', actor: 'owner', version: 4 })]);
  });
});

describe('PlanStore.create / instruct / report', () => {
  it('create writes the plan and a PLAN_SET event', async () => {
    const { repo, store } = make([]);
    const { id: _id, version: _v, createdAt: _c, updatedAt: _u, ...np } = seed({ status: 'WATCHING' });
    const row = await store.create(np, 'supreme', 'supreme:run-7');
    expect(row.createdBy).toBe('supreme:run-7');
    expect(repo.events).toEqual([expect.objectContaining({ planId: row.id, kind: 'PLAN_SET', actor: 'supreme', version: 1, barTs: null })]);
  });

  it('instruct writes an INSTRUCTION (actor supreme) and nudges the plan look', async () => {
    const em = new EventEmitter2();
    const nudges: unknown[] = [];
    em.on(PLAN_NUDGE_EVENT, (e) => nudges.push(e));
    const { repo, store } = make([seed()], em);
    const id = await store.instruct('p1', { text: 'trail under the 13:00 swing low' }, NOW);
    expect(id).toBeTruthy();
    expect(repo.events).toEqual([expect.objectContaining({ kind: 'INSTRUCTION', actor: 'supreme', version: 3, payload: { text: 'trail under the 13:00 swing low' } })]);
    expect(nudges).toEqual([{ planId: 'p1', reason: 'INSTRUCTION' }]);
  });

  it("report emits 'desk.wake' with reason 'plan_report' and 'trade-plan.nudge'", async () => {
    const em = new EventEmitter2();
    const seen: Array<[string, unknown]> = [];
    em.on(PLAN_DESK_WAKE_EVENT, (e) => seen.push([PLAN_DESK_WAKE_EVENT, e]));
    em.on(PLAN_NUDGE_EVENT, (e) => seen.push([PLAN_NUDGE_EVENT, e]));
    const { repo, store } = make([seed()], em);
    await store.report('p1', 'FII heavy selling on NIFTY: 0.7 down', 'code', NOW, { source: 'news', viewId: 'v1' });
    expect(PLAN_DESK_WAKE_EVENT).toBe('desk.wake');
    expect(seen).toEqual([
      ['trade-plan.nudge', { planId: 'p1', reason: 'REPORT' }],
      ['desk.wake', { reason: 'plan_report' }],
    ]);
    expect(repo.events).toEqual([
      expect.objectContaining({ kind: 'REPORT', actor: 'code', payload: { text: 'FII heavy selling on NIFTY: 0.7 down', source: 'news', viewId: 'v1' } }),
    ]);
  });

  it("the plan's own agent (actor = plan.ownerAgent) reporting wakes the desk but does not nudge its own plan (no look loop)", async () => {
    const em = new EventEmitter2();
    const seen: string[] = [];
    em.on(PLAN_DESK_WAKE_EVENT, () => seen.push('wake'));
    em.on(PLAN_NUDGE_EVENT, () => seen.push('nudge'));
    const { store } = make([seed(), seed({ id: 'p2', ownerAgent: 'trade-agent:t9' }), seed({ id: 'p3', ownerAgent: 'supreme' })], em);
    await store.report('p1', 'held the 25,900 retest', 'trade-agent', NOW);
    await store.report('p2', 'held', 'trade-agent', NOW);
    expect(seen).toEqual(['wake', 'wake']);
    seen.length = 0;
    await store.report('p3', 'agent note on a supreme-owned plan', 'trade-agent', NOW);
    expect(seen).toEqual(['nudge', 'wake']);
  });

  it('instruct / report on a missing or terminal plan write nothing and emit nothing', async () => {
    const em = new EventEmitter2();
    const emit = jest.spyOn(em, 'emit');
    const { repo, store } = make([seed({ status: 'DONE' })], em);
    expect(await store.instruct('p1', { text: 'x' }, NOW)).toBeNull();
    expect(await store.report('p1', 'x', 'code', NOW)).toBeNull();
    expect(await store.report('nope', 'x', 'code', NOW)).toBeNull();
    expect(repo.events).toEqual([]);
    expect(emit).not.toHaveBeenCalled();
  });

  it('works without an EventEmitter2', async () => {
    const { repo, store } = make([seed()]);
    await store.report('p1', 'x', 'code', NOW);
    expect(repo.events).toHaveLength(1);
  });
});

describe('PlanStore.apply consumeWait', () => {
  it('EXIT with consumeWait → WAIT_MET and the exit in ONE write; wait cleared', async () => {
    const w = { id: 'w1', condition: { kind: 'CLOSE_BELOW' as const, level: 25860, closes: 1 as const }, then: 'EXIT' as const, setAt: '', setBarTs: BAR - BAR_MS, expiresAt: '2026-12-01T09:00:00.000Z', reason: 'r' };
    const { repo, store } = make([seed({ body: body({ waitFor: w }) })]);
    const res = await store.apply('p1', reply({ action: 'EXIT' }), { actor: 'code', now: NOW, barTs: BAR, consumeWait: { waitId: 'w1', payload: { waitId: 'w1', then: 'EXIT' } } });
    expect(res.ok).toBe(true);
    expect(repo.updates).toBe(1);
    expect(repo.events.map((e) => e.kind)).toEqual(['WAIT_MET', 'STATUS']);
    expect(repo.rows.get('p1')!.body.waitFor).toBeNull();
  });
});
