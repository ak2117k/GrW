import { PLAN_VIEWS_CAP } from '../../desk-manager/domain/packet-blocks';
import { BAR_MS, type DispatchPlanInput, type NewPlan, type NewPlanEvent, type PlanBody, type PlanPatch, type TradePlanRow } from '../domain/plan.types';
import type { PlanEventRow, TradePlanRepository } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { PlanStore } from './plan-store.service';
import { PLAN_BLOCK_REPORTS, PLAN_BLOCK_VIEWS, PLAN_REPORT_TEXT, PlanDeskProvider, SUPREME_CREATED_BY } from './plan-desk.provider';

const NOW = new Date(Date.UTC(2026, 11, 1, 7, 20, 30)); // 12:50:30 IST
const BAR = Math.floor(NOW.getTime() / BAR_MS) * BAR_MS - BAR_MS; // last closed 15m bar open
const CTX = { userId: 'u1', runId: 'r1', decisionId: 'd1', now: NOW };

/** In-memory stand-in for the parts of TradePlanRepository the store and provider use. */
class FakeRepo {
  plans = new Map<string, TradePlanRow>();
  ledger: Array<PlanEventRow> = [];
  calls: string[] = [];
  private seq = 0;

  private live = (p: TradePlanRow) => p.status !== 'DONE' && p.status !== 'CANCELLED';
  private ev(e: NewPlanEvent): PlanEventRow {
    return { id: `e${++this.seq}`, ...e };
  }

  async byId(id: string) {
    this.calls.push('byId');
    const p = this.plans.get(id);
    return p ? structuredClone(p) : null;
  }
  async active(userId: string) {
    this.calls.push('active');
    return [...this.plans.values()].filter((p) => p.userId === userId && this.live(p)).map((p) => structuredClone(p));
  }
  async activeForTracker(trackerId: string) {
    this.calls.push('activeForTracker');
    const p = [...this.plans.values()].find((x) => x.trackerId === trackerId && this.live(x));
    return p ? structuredClone(p) : null;
  }
  async activeOnUnderlying(userId: string, underlying: string) {
    this.calls.push('activeOnUnderlying');
    return [...this.plans.values()].filter((p) => p.userId === userId && p.underlying === underlying.trim().toUpperCase() && this.live(p));
  }
  async createWithEvent(p: NewPlan, e: Omit<NewPlanEvent, 'planId' | 'version'>) {
    this.calls.push('createWithEvent');
    const id = `p${++this.seq}`;
    const row: TradePlanRow = { ...structuredClone(p), id, version: 1, createdAt: NOW, updatedAt: NOW };
    this.plans.set(id, row);
    this.ledger.push(this.ev({ ...e, planId: id, version: 1 }));
    return structuredClone(row);
  }
  async appendEvent(e: NewPlanEvent) {
    this.calls.push('appendEvent');
    const r = this.ev(e);
    this.ledger.push(r);
    return r.id;
  }
  async updateWithEvents(id: string, v: number, patch: PlanPatch, evs: NewPlanEvent[]) {
    this.calls.push('updateWithEvents');
    const p = this.plans.get(id);
    if (!p || p.version !== v) return null;
    const next = { ...p, ...structuredClone(patch), version: v + 1 } as TradePlanRow;
    this.plans.set(id, next);
    for (const e of evs) this.ledger.push(this.ev(e));
    return structuredClone(next);
  }
  async events(planId: string, limit: number) {
    this.calls.push('events');
    return this.ledger
      .filter((e) => e.planId === planId)
      .sort((a, b) => b.at.getTime() - a.at.getTime() || b.version - a.version)
      .slice(0, limit);
  }
  async reportsSince(userId: string, since: Date, limit: number) {
    this.calls.push('reportsSince');
    return this.ledger
      .filter((e) => e.kind === 'REPORT' && this.plans.get(e.planId)?.userId === userId && e.at.getTime() >= since.getTime())
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, limit);
  }
}
const makeRepo = () => new FakeRepo();

const asRepo = (r: FakeRepo) => r as unknown as TradePlanRepository;

function setup(env: Record<string, string> = { TRADE_PLANS: 'shadow' }, actuator?: { act: jest.Mock }) {
  const cfg: TradePlansConfig = parseTradePlansConfig(env);
  const repo = makeRepo();
  const r = asRepo(repo);
  const store = new PlanStore(r, cfg);
  const provider = new PlanDeskProvider(r, store, cfg, actuator as never);
  return { cfg, repo, provider };
}

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'DEFAULT',
  underlyingRef: null,
  contract: null,
  entry: null,
  sl: { underlying: 25850, premium: null, rule: 'swing low' },
  targets: { underlying: [26050], premium: [], rule: 'r' },
  trail: { rule: 'NONE' },
  add: { allowed: false, minProfitRisk: 1, maxLots: 2 },
  book: { rule: 'b' },
  reentry: { max: 4 },
  waitFor: null,
  standAside: null,
  range: null,
  expiresAt: '2026-12-01T10:00:00.000Z',
  source: 'DEFAULT_SIGNAL',
  ...over,
});

let seq = 0;
function seed(repo: FakeRepo, over: Partial<TradePlanRow> = {}): TradePlanRow {
  const id = over.id ?? `s${++seq}`;
  const row: TradePlanRow = {
    id,
    userId: 'u1',
    underlying: 'NIFTY',
    direction: 'LONG',
    setup: 'DEFAULT',
    status: 'IN_TRADE',
    ownerAgent: 'trade-agent',
    trackerId: null,
    createdBy: 'test',
    mode: 'shadow',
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
    createdAt: new Date(NOW.getTime() - 60 * 60_000 + seq * 1000),
    updatedAt: NOW,
    ...over,
  };
  repo.plans.set(id, row);
  return row;
}

const lupin = (over: Partial<DispatchPlanInput> = {}): DispatchPlanInput => ({
  underlying: 'LUPIN',
  direction: 'LONG',
  setup: 'RANGE',
  entry: { low: 2070, high: 2075 },
  stop: { underlying: 2062 },
  targets: { underlying: [2104] },
  waitFor: { kind: 'CLOSE_IN_ZONE', low: 2070, high: 2075 },
  standAsideIf: { kind: 'CLOSE_BELOW', level: 2060, closes: 1 },
  maxReentries: 2,
  validMin: 120,
  note: 'range low 2069-2075 held twice',
  reason: 'owner range read',
  ...over,
});

describe('PlanDeskProvider', () => {
  it('declares the caps the desk packet expects', () => {
    expect(PLAN_BLOCK_VIEWS).toBe(PLAN_VIEWS_CAP);
    expect(PLAN_BLOCK_REPORTS).toBe(20);
    expect(PLAN_REPORT_TEXT).toBe(300);
  });

  describe('enabled()', () => {
    it('is false with every flag unset, true under shadow and on; never touches the DB', () => {
      for (const [env, want] of [[{}, false], [{ TRADE_PLANS: 'off' }, false], [{ TRADE_PLANS: 'shadow' }, true], [{ TRADE_PLANS: 'on' }, true]] as const) {
        const { provider, repo } = setup(env as Record<string, string>);
        expect(provider.enabled()).toBe(want);
        expect(repo.calls).toEqual([]);
      }
    });

    it('defaults to off when no config is wired (the app behaves as before)', () => {
      const repo = makeRepo();
      const r = asRepo(repo);
      const p = new PlanDeskProvider(r, new PlanStore(r));
      expect(p.enabled()).toBe(false);
    });
  });

  describe('dispatch — create', () => {
    it('dispatch LUPIN RANGE LONG → WATCHING plan with waitFor CLOSE_IN_ZONE (then LOOK: context, not an entry trigger), PLAN_SET + INSTRUCTION events, returns planId', async () => {
      const { provider, repo } = setup({ TRADE_PLANS: 'shadow' });
      const r = await provider.dispatch(lupin(), CTX);
      expect(r.status).toBe('DONE');
      expect(r.planId).toBeDefined();
      const plan = repo.plans.get(r.planId as string) as TradePlanRow;
      expect(plan.status).toBe('WATCHING');
      expect(plan.underlying).toBe('LUPIN');
      expect(plan.direction).toBe('LONG');
      expect(plan.setup).toBe('RANGE');
      expect(plan.trackerId).toBeNull();
      expect(plan.createdBy).toBe(`${SUPREME_CREATED_BY}d1`);
      expect(plan.mode).toBe('shadow');
      expect(plan.currentSl).toBe(2062);
      expect(plan.currentTargets).toEqual([2104]);
      expect(plan.lotsOpen).toBe(0);
      expect(plan.body.source).toBe('SUPREME');
      expect(plan.body.reentry.max).toBe(2);
      expect(plan.validUntil.getTime()).toBe(NOW.getTime() + 120 * 60_000);
      expect(plan.body.expiresAt).toBe(new Date(NOW.getTime() + 120 * 60_000).toISOString());
      // Owner re-scope 2026-12-01 (a): RANGE / TREND_PULLBACK never trigger an entry — the Supreme's condition is a LOOK.
      expect(plan.body.waitFor?.condition).toEqual({ kind: 'CLOSE_IN_ZONE', low: 2070, high: 2075 });
      expect(plan.body.waitFor?.then).toBe('LOOK');
      expect(plan.body.waitFor?.setBarTs).toBe(BAR);
      expect((plan.body as unknown as Record<string, unknown>).entryTrigger).toBe('LEGACY_CONTINUATION');
      const kinds = repo.ledger.filter((e) => e.planId === plan.id).map((e) => e.kind);
      expect(kinds).toEqual(['PLAN_SET', 'INSTRUCTION']);
      const instr = repo.ledger.find((e) => e.kind === 'INSTRUCTION');
      expect(instr?.actor).toBe('supreme');
      expect(instr?.payload).toMatchObject({ decisionId: 'd1', runId: 'r1', note: 'range low 2069-2075 held twice', setup: 'RANGE' });
    });

    it('a dispatch with no waitFor creates a WATCHING plan with no wait (the legacy continuation rule is the trigger)', async () => {
      const { provider, repo } = setup();
      const r = await provider.dispatch(lupin({ waitFor: null, setup: 'TREND_PULLBACK' }), CTX);
      expect(r.status).toBe('DONE');
      expect(repo.plans.get(r.planId as string)?.body.waitFor).toBeNull();
    });

    it('mode follows the flags: on + reentry on → live; on + reentry paper → paper', async () => {
      const live = setup({ TRADE_PLANS: 'on', TRADE_PLAN_REENTRY: 'on' });
      const a = await live.provider.dispatch(lupin(), CTX);
      expect(live.repo.plans.get(a.planId as string)?.mode).toBe('live');
      const paper = setup({ TRADE_PLANS: 'on', TRADE_PLAN_REENTRY: 'paper' });
      const b = await paper.provider.dispatch(lupin(), CTX);
      expect(paper.repo.plans.get(b.planId as string)?.mode).toBe('paper');
    });

    it('maxReentries never above the per-plan cap', async () => {
      const { provider, repo } = setup({ TRADE_PLANS: 'shadow', TRADE_PLAN_REENTRIES_PER_PLAN: '2' });
      const r = await provider.dispatch(lupin({ maxReentries: 4 }), CTX);
      expect(repo.plans.get(r.planId as string)?.body.reentry.max).toBe(2);
    });

    it('9th WATCHING dispatch → REFUSED PLAN_CAP', async () => {
      const { provider, repo } = setup();
      for (let i = 0; i < 8; i++) {
        const r = await provider.dispatch(lupin(), { ...CTX, decisionId: `d${i}` });
        expect(r.status).toBe('DONE');
      }
      const before = repo.plans.size;
      const r = await provider.dispatch(lupin(), { ...CTX, decisionId: 'd9' });
      expect(r.status).toBe('REFUSED');
      expect(r.detail).toContain('PLAN_CAP');
      expect(repo.plans.size).toBe(before);
    });

    it('tracker-holding plans do not count against PLAN_CAP', async () => {
      const s = setup();
      for (let i = 0; i < 8; i++) seed(s.repo, { trackerId: `t${i}` });
      const r = await s.provider.dispatch(lupin(), CTX);
      expect(r.status).toBe('DONE');
    });

    it('the same decision dispatched twice returns the first plan, no second plan', async () => {
      const { provider, repo } = setup();
      const a = await provider.dispatch(lupin(), CTX);
      const b = await provider.dispatch(lupin(), CTX);
      expect(b.status).toBe('DONE');
      expect(b.planId).toBe(a.planId);
      expect(repo.plans.size).toBe(1);
    });

    it('null planId / trackerId are treated as absent (create)', async () => {
      const { provider, repo } = setup();
      const r = await provider.dispatch(lupin({ planId: null as unknown as string, trackerId: null as unknown as string }), CTX);
      expect(r.status).toBe('DONE');
      expect(repo.plans.size).toBe(1);
    });

    it('refuses a malformed wait condition and a stop on the wrong side of the entry; nothing written', async () => {
      const { provider, repo } = setup();
      const a = await provider.dispatch(lupin({ waitFor: { kind: 'CLOSE_ABOVE', level: 2070, closes: 3 } as never }), CTX);
      expect(a.status).toBe('REFUSED');
      expect(a.detail).toContain('waitFor');
      const b = await provider.dispatch(lupin({ stop: { underlying: 2080 } }), CTX);
      expect(b.status).toBe('REFUSED');
      expect(repo.plans.size).toBe(0);
    });

    it('plans off → REFUSED with no I/O', async () => {
      const { provider, repo } = setup({});
      const r = await provider.dispatch(lupin(), CTX);
      expect(r.status).toBe('REFUSED');
      expect(await provider.block('u1', NOW)).toEqual({ plans: [], reports: [] });
      expect(await provider.ownsTracker('t1')).toBe(false);
      expect(await provider.ownsReentry({ userId: 'u1', underlying: 'NIFTY', trackerId: 't1' })).toBe(false);
      expect(repo.calls).toEqual([]);
    });
  });

  describe('dispatch — refine', () => {
    it('dispatch with planId lowering a LONG SL → REFUSED (never loosen), nothing written', async () => {
      const { provider, repo } = setup();
      const p = seed(repo, { underlying: 'LUPIN', currentSl: 2062, currentTargets: [2104], trackerId: 't1' });
      const before = repo.ledger.length;
      const r = await provider.dispatch(lupin({ planId: p.id, stop: { underlying: 2055 } }), CTX);
      expect(r.status).toBe('REFUSED');
      expect(r.detail).toContain('NEVER_LOOSEN');
      expect(repo.plans.get(p.id)?.currentSl).toBe(2062);
      expect(repo.plans.get(p.id)?.version).toBe(3);
      expect(repo.ledger.length).toBe(before);
    });

    it('raising a LONG SL by planId → SL_MOVED by supreme + INSTRUCTION, same plan id', async () => {
      const { provider, repo } = setup();
      const p = seed(repo, { underlying: 'LUPIN', currentSl: 2062, currentTargets: [2104], trackerId: 't1' });
      const r = await provider.dispatch(lupin({ planId: p.id, stop: { underlying: 2066 }, waitFor: null }), CTX);
      expect(r).toMatchObject({ status: 'DONE', planId: p.id });
      expect(repo.plans.get(p.id)?.currentSl).toBe(2066);
      const evs = repo.ledger.filter((e) => e.planId === p.id);
      expect(evs.map((e) => e.kind)).toEqual(['SL_MOVED', 'INSTRUCTION']);
      expect(evs.every((e) => e.actor === 'supreme')).toBe(true);
    });

    it('by trackerId: refines the plan holding the tracker (targets moved)', async () => {
      const { provider, repo } = setup();
      const p = seed(repo, { underlying: 'LUPIN', currentSl: 2062, currentTargets: [2104], trackerId: 't7' });
      const r = await provider.dispatch(lupin({ trackerId: 't7', targets: { underlying: [2110] }, waitFor: null }), CTX);
      expect(r).toMatchObject({ status: 'DONE', planId: p.id });
      expect(repo.plans.get(p.id)?.currentTargets).toEqual([2110]);
      expect(repo.plans.size).toBe(1);
    });

    it('a tracker no plan holds is never taken: REFUSED, no plan created', async () => {
      const { provider, repo } = setup();
      const r = await provider.dispatch(lupin({ trackerId: 't-owner', waitFor: null }), CTX);
      expect(r.status).toBe('REFUSED');
      expect(r.detail).toContain('NO_PLAN_FOR_TRACKER');
      expect(repo.plans.size).toBe(0);
    });

    it('planId of another user, another underlying, or a different tracker → REFUSED', async () => {
      const { provider, repo } = setup();
      const other = seed(repo, { userId: 'u2', underlying: 'LUPIN' });
      expect((await provider.dispatch(lupin({ planId: other.id }), CTX)).detail).toContain('PLAN_NOT_FOUND');
      const nifty = seed(repo, { underlying: 'NIFTY' });
      expect((await provider.dispatch(lupin({ planId: nifty.id }), CTX)).detail).toContain('UNDERLYING_MISMATCH');
      const held = seed(repo, { underlying: 'LUPIN', trackerId: 't1' });
      expect((await provider.dispatch(lupin({ planId: held.id, trackerId: 't2' }), CTX)).detail).toContain('TRACKER_MISMATCH');
      const short = seed(repo, { underlying: 'LUPIN', direction: 'SHORT', currentSl: 2110 });
      expect((await provider.dispatch(lupin({ planId: short.id }), CTX)).detail).toContain('DIRECTION_MISMATCH');
    });

    it('an IN_TRADE plan with no numeric SL: the SL goes to the agent in the INSTRUCTION, not written by the desk', async () => {
      const { provider, repo } = setup();
      const p = seed(repo, { underlying: 'LUPIN', currentSl: null, trackerId: 't1' });
      const r = await provider.dispatch(lupin({ planId: p.id, waitFor: null, targets: { underlying: [26050] } }), CTX);
      expect(r.status).toBe('DONE');
      expect(r.detail).toContain('NO_CURRENT_SL');
      expect(repo.plans.get(p.id)?.currentSl).toBeNull();
      const instr = repo.ledger.find((e) => e.planId === p.id && e.kind === 'INSTRUCTION');
      expect(instr?.payload).toMatchObject({ stop: { underlying: 2062 } });
    });
  });

  describe('dispatch - refine fixes (review r1)', () => {
    it('refine MOVE_SL on a live IN_TRADE plan -> actuator.act called with ARM_SL; status in the detail', async () => {
      const act = jest.fn().mockResolvedValue({ status: 'DONE', detail: 'armed' });
      const { provider, repo } = setup({ TRADE_PLANS: 'on' }, { act });
      const p = seed(repo, { underlying: 'LUPIN', mode: 'live', currentSl: 2062, currentTargets: [2104], trackerId: 't1' });
      const r = await provider.dispatch(lupin({ planId: p.id, stop: { underlying: 2066 }, waitFor: null }), CTX);
      expect(r.status).toBe('DONE');
      expect(act).toHaveBeenCalledTimes(1);
      const [plan, effect, actx] = act.mock.calls[0];
      expect(plan.id).toBe(p.id);
      expect(plan.currentSl).toBe(2066);
      expect(effect).toEqual({ kind: 'ARM_SL', underlying: 2066 });
      expect(actx).toMatchObject({ now: NOW, decisionId: 'd1' });
      expect(r.detail).toContain('ARM_SL DONE');
    });

    it('an owner resting order refusal is reported in the detail', async () => {
      const act = jest.fn().mockResolvedValue({ status: 'REFUSED', detail: 'OWNER_RESTING_ORDER' });
      const { provider, repo } = setup({ TRADE_PLANS: 'on' }, { act });
      const p = seed(repo, { underlying: 'LUPIN', mode: 'live', currentSl: 2062, currentTargets: [2104], trackerId: 't1' });
      const r = await provider.dispatch(lupin({ planId: p.id, stop: { underlying: 2066 }, waitFor: null }), CTX);
      expect(r.detail).toContain('ARM_SL REFUSED');
      expect(r.detail).toContain('OWNER_RESTING_ORDER');
    });

    it('IN_TRADE plan with an EXIT wait + refine with waitFor -> EXIT wait kept, condition only in the INSTRUCTION', async () => {
      const { provider, repo } = setup();
      const exitWait = { id: 'wx', condition: { kind: 'CLOSE_BELOW' as const, level: 2065, closes: 1 as const }, then: 'EXIT' as const, setAt: NOW.toISOString(), setBarTs: BAR, expiresAt: '2026-12-01T09:00:00.000Z', reason: 'r' };
      const p = seed(repo, { underlying: 'LUPIN', currentSl: 2062, currentTargets: [2104], trackerId: 't1', body: body({ waitFor: exitWait }) });
      const r = await provider.dispatch(lupin({ planId: p.id }), CTX);
      expect(r.status).toBe('DONE');
      expect(repo.plans.get(p.id)?.body.waitFor).toEqual(exitWait);
      const instr = repo.ledger.find((e) => e.planId === p.id && e.kind === 'INSTRUCTION');
      expect(instr?.payload).toMatchObject({ waitFor: { kind: 'CLOSE_IN_ZONE', low: 2070, high: 2075 } });
      expect(repo.ledger.some((e) => e.planId === p.id && (e.kind === 'WAIT_FOR' || e.kind === 'WAIT_CANCELLED'))).toBe(false);
    });

    it('a LOOK wait is replaced by the refine', async () => {
      const { provider, repo } = setup();
      const look = { id: 'wl', condition: { kind: 'CLOSE_ABOVE' as const, level: 2100, closes: 1 as const }, then: 'LOOK' as const, setAt: NOW.toISOString(), setBarTs: BAR, expiresAt: '2026-12-01T09:00:00.000Z', reason: 'r' };
      const p = seed(repo, { underlying: 'LUPIN', currentSl: 2062, currentTargets: [2104], trackerId: 't1', body: body({ waitFor: look }) });
      await provider.dispatch(lupin({ planId: p.id }), CTX);
      expect(repo.plans.get(p.id)?.body.waitFor?.condition).toEqual({ kind: 'CLOSE_IN_ZONE', low: 2070, high: 2075 });
    });

    it('a WATCHING plan: level edits go via INSTRUCTION only (no WRONG_STATUS refusal)', async () => {
      const { provider, repo } = setup();
      const p = seed(repo, { underlying: 'LUPIN', status: 'WATCHING', currentSl: 2062, currentTargets: [2104] });
      const r = await provider.dispatch(lupin({ planId: p.id, stop: { underlying: 2066 }, targets: { underlying: [2110] }, waitFor: null }), CTX);
      expect(r.status).toBe('DONE');
      expect(r.detail).toContain('INSTRUCTION');
      expect(repo.plans.get(p.id)?.currentSl).toBe(2062);
      expect(repo.plans.get(p.id)?.currentTargets).toEqual([2104]);
      expect(repo.ledger.filter((e) => e.planId === p.id).map((e) => e.kind)).toEqual(['INSTRUCTION']);
    });
  });

  describe('block()', () => {
    it('block lists IN_TRADE first and shows the WAIT_FOR text', async () => {
      const { provider, repo } = setup();
      seed(repo, { id: 'w1', status: 'WATCHING', underlying: 'LUPIN', body: body({ waitFor: { id: 'w', condition: { kind: 'CLOSE_ABOVE', level: 2106.5, closes: 1 }, then: 'LOOK', setAt: NOW.toISOString(), setBarTs: BAR, expiresAt: '2026-12-01T09:00:00.000Z', reason: 'r' } }) });
      seed(repo, { id: 'sa', status: 'STOOD_ASIDE', body: body({ standAside: { until: null, untilAt: '2026-12-01T08:00:00.000Z', reason: 'chop' } }) });
      seed(repo, { id: 'it', status: 'IN_TRADE', trackerId: 't1' });
      seed(repo, { id: 'done', status: 'DONE' });
      const b = await provider.block('u1', NOW);
      expect(b.plans.map((p) => p.id)).toEqual(['it', 'w1', 'sa']);
      expect(b.plans[1].waitFor).toContain('a closed 15m bar closes above 2106.5');
      expect(b.plans[1].waitFor).toContain('LOOK');
      expect(b.plans[2].standAside).toContain('chop');
      expect(b.plans[0].trackerId).toBe('t1');
    });

    it('caps views at 12, never dropping a tracker-holding plan; non-tracker plans at most maxLivePlans', async () => {
      const { provider, repo } = setup();
      for (let i = 0; i < 10; i++) seed(repo, { id: `it${i}`, status: 'IN_TRADE', trackerId: `t${i}` });
      for (let i = 0; i < 10; i++) seed(repo, { id: `w${i}`, status: 'WATCHING' });
      const b = await provider.block('u1', NOW);
      expect(b.plans.length).toBe(12);
      expect(b.plans.filter((p) => p.trackerId).length).toBe(10);

      const s = setup();
      for (let i = 0; i < 14; i++) seed(s.repo, { id: `t${i}`, status: 'IN_TRADE', trackerId: `t${i}` });
      expect((await s.provider.block('u1', NOW)).plans.length).toBe(14);

      const w = setup();
      for (let i = 0; i < 11; i++) seed(w.repo, { id: `w${i}`, status: 'WATCHING' });
      expect((await w.provider.block('u1', NOW)).plans.length).toBe(8);
    });

    it('lastDecision from the newest decision event', async () => {
      const { provider, repo } = setup();
      seed(repo, { id: 'it', status: 'IN_TRADE', trackerId: 't1' });
      repo.ledger.push({ id: 'x1', planId: 'it', at: new Date(NOW.getTime() - 60_000), actor: 'trade-agent', kind: 'SL_MOVED', payload: { from: 1, to: 2, reason: 'swing' }, barTs: BAR, version: 2 });
      repo.ledger.push({ id: 'x2', planId: 'it', at: new Date(NOW.getTime() - 30_000), actor: 'supreme', kind: 'INSTRUCTION', payload: { note: 'n' }, barTs: null, version: 3 });
      const b = await provider.block('u1', NOW);
      expect(b.plans[0].lastDecision).toEqual({ action: 'MOVE_SL', reason: 'swing', at: new Date(NOW.getTime() - 60_000).toISOString() });
    });

    it('reports = REPORT events of the last 3 h, newest 20, text cut to 300', async () => {
      const { provider, repo } = setup();
      seed(repo, { id: 'it', status: 'IN_TRADE', trackerId: 't1' });
      for (let i = 0; i < 25; i++) {
        repo.ledger.push({ id: `r${i}`, planId: 'it', at: new Date(NOW.getTime() - i * 60_000), actor: 'trade-agent', kind: 'REPORT', payload: { text: 'x'.repeat(400) }, barTs: null, version: 3 });
      }
      repo.ledger.push({ id: 'old', planId: 'it', at: new Date(NOW.getTime() - 3 * 3600_000 - 1), actor: 'trade-agent', kind: 'REPORT', payload: { text: 'old' }, barTs: null, version: 3 });
      const b = await provider.block('u1', NOW);
      expect(b.reports.length).toBe(20);
      expect(b.reports[0]).toMatchObject({ planId: 'it', actor: 'trade-agent', at: NOW.toISOString() });
      expect(b.reports[0].text.length).toBe(300);
      expect(b.reports.some((r) => r.text === 'old')).toBe(false);
    });

    it('record-only news events (payload.delivery = record) never reach the block; delivered news reports and scheduler reports do', async () => {
      const { provider, repo } = setup();
      seed(repo, { id: 'it', status: 'IN_TRADE', trackerId: 't1' });
      const news = (id: string, delivery: string, minsAgo: number) =>
        repo.ledger.push({ id, planId: 'it', at: new Date(NOW.getTime() - minsAgo * 60_000), actor: 'code', kind: 'REPORT', payload: { text: `${delivery} ${id}`, source: 'news', delivery }, barTs: null, version: 3 });
      // 25 newer record-only events must not crowd the delivered ones out of the newest 20.
      for (let i = 0; i < 25; i++) news(`rec${i}`, 'record', i);
      news('rep', 'report', 30);
      news('thr', 'throttled', 31);
      repo.ledger.push({ id: 'sch', planId: 'it', at: new Date(NOW.getTime() - 32 * 60_000), actor: 'code', kind: 'REPORT', payload: { text: 'scheduler note', source: 'plan-scheduler' }, barTs: null, version: 3 });
      const b = await provider.block('u1', NOW);
      expect(b.reports.some((r) => r.text.startsWith('record'))).toBe(false);
      expect(b.reports.map((r) => r.text)).toEqual(['report rep', 'throttled thr', 'scheduler note']);
    });
  });

  describe('ownership', () => {
    it('ownsTracker false under shadow (no I/O), true under on', async () => {
      const sh = setup({ TRADE_PLANS: 'shadow' });
      seed(sh.repo, { trackerId: 't1' });
      expect(await sh.provider.ownsTracker('t1')).toBe(false);
      expect(sh.repo.calls).toEqual([]);

      const on = setup({ TRADE_PLANS: 'on' });
      seed(on.repo, { trackerId: 't1', mode: 'live' });
      expect(await on.provider.ownsTracker('t1')).toBe(true);
      expect(await on.provider.ownsTracker('t2')).toBe(false);
      seed(on.repo, { trackerId: 't3', status: 'DONE', mode: 'live' });
      expect(await on.provider.ownsTracker('t3')).toBe(false);
    });

    it('C1: under TRADE_PLANS=on only a LIVE-mode plan owns its tracker (a shadow / paper plan places no real exit: the desk keeps it)', async () => {
      const on = setup({ TRADE_PLANS: 'on' });
      seed(on.repo, { trackerId: 'tp', mode: 'paper' });
      seed(on.repo, { trackerId: 'ts', mode: 'shadow' });
      expect(await on.provider.ownsTracker('tp')).toBe(false);
      expect(await on.provider.ownsTracker('ts')).toBe(false);
    });

    it('ownsReentry false under TRADE_PLAN_REENTRY=paper (the legacy watch keeps acting), no I/O', async () => {
      const { provider, repo } = setup({ TRADE_PLANS: 'on', TRADE_PLAN_REENTRY: 'paper' });
      seed(repo, { underlying: 'NIFTY', trackerId: 't1' });
      expect(await provider.ownsReentry({ userId: 'u1', underlying: 'NIFTY', trackerId: null })).toBe(false);
      expect(repo.calls).toEqual([]);
    });

    describe('ownsReentry under TRADE_PLAN_REENTRY=on', () => {
      const ON = { TRADE_PLANS: 'on', TRADE_PLAN_REENTRY: 'on' };
      const watching = (over: Partial<TradePlanRow> = {}): Partial<TradePlanRow> => ({ underlying: 'NIFTY', status: 'WATCHING', mode: 'live', direction: 'LONG', ...over });
      const exit = (over: Record<string, unknown> = {}) =>
        ({ userId: 'u1', underlying: 'NIFTY', trackerId: null, direction: 'LONG', ...over }) as { userId: string; underlying: string; trackerId: string | null; direction?: 'LONG' | 'SHORT' };

      it('owns: a live WATCHING plan on the underlying in the continuation direction, re-entries left', async () => {
        const { provider, repo } = setup(ON);
        seed(repo, watching());
        expect(await provider.ownsReentry(exit({ underlying: 'nifty' }))).toBe(true);
      });

      it('owns: an MCX mini exit on a live WATCHING plan of its parent', async () => {
        const { provider, repo } = setup(ON);
        seed(repo, watching({ underlying: 'CRUDEOIL' }));
        expect(await provider.ownsReentry(exit({ underlying: 'CRUDEOILM' }))).toBe(true);
      });

      it('owns: the tracker own live plan of the same user', async () => {
        const { provider, repo } = setup(ON);
        seed(repo, { underlying: 'NIFTY', status: 'IN_TRADE', mode: 'live', trackerId: 't1' });
        expect(await provider.ownsReentry(exit({ trackerId: 't1' }))).toBe(true);
      });

      it('excludes a paper plan', async () => {
        const { provider, repo } = setup(ON);
        seed(repo, watching({ mode: 'paper' }));
        seed(repo, { underlying: 'NIFTY', status: 'IN_TRADE', mode: 'paper', trackerId: 't1' });
        expect(await provider.ownsReentry(exit({ trackerId: 't1' }))).toBe(false);
      });

      it('excludes the opposite direction (and an unknown exit direction)', async () => {
        const { provider, repo } = setup(ON);
        seed(repo, watching({ direction: 'SHORT', currentSl: 26100 }));
        expect(await provider.ownsReentry(exit())).toBe(false);
        seed(repo, watching());
        expect(await provider.ownsReentry(exit({ direction: undefined }))).toBe(false);
      });

      it('excludes an IN_TRADE plan on another tracker', async () => {
        const { provider, repo } = setup(ON);
        seed(repo, { underlying: 'NIFTY', status: 'IN_TRADE', mode: 'live', trackerId: 't9' });
        expect(await provider.ownsReentry(exit({ trackerId: 't1' }))).toBe(false);
      });

      it('excludes maxReentries 0 and re-entries used up', async () => {
        const { provider, repo } = setup(ON);
        seed(repo, watching({ body: body({ reentry: { max: 0 } }) }));
        seed(repo, watching({ reEntriesUsed: 4 }));
        seed(repo, { underlying: 'NIFTY', status: 'IN_TRADE', mode: 'live', trackerId: 't1', reEntriesUsed: 4 });
        expect(await provider.ownsReentry(exit({ trackerId: 't1' }))).toBe(false);
      });

      it('excludes another user plan (by underlying and by tracker)', async () => {
        const { provider, repo } = setup(ON);
        seed(repo, watching({ userId: 'u2' }));
        seed(repo, { underlying: 'NIFTY', status: 'IN_TRADE', mode: 'live', trackerId: 't1', userId: 'u2' });
        expect(await provider.ownsReentry(exit({ trackerId: 't1' }))).toBe(false);
      });
    });
  });
});
