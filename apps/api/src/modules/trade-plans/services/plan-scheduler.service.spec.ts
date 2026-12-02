import type { Bar15, NewPlan, NewPlanEvent, NewPlanLeg, PlanBody, PlanPatch, TradePlanRow, WaitFor } from '../domain/plan.types';
import { BAR_MS } from '../domain/plan.types';
import type { TradePlanRepository } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { PLAN_SCHEDULER_KIND, PLAN_SCHEDULER_SUBJECT } from './plan-recovery.service';
import { PLAN_BAR_CRON, PlanSchedulerService } from './plan-scheduler.service';
import { PlanRecoveryService } from './plan-recovery.service';
import { PlanStore } from './plan-store.service';

/** IST wall clock on 2026-12-02 (a Wednesday) → instant. */
const ist = (hms: string) => new Date(`2026-12-02T${hms.length === 5 ? `${hms}:00` : hms}+05:30`);
const ms = (hm: string) => ist(hm).getTime();
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v), (k, val) => (typeof val === 'string' && /^\d{4}-\d\d-\d\dT.*Z$/.test(val) && k !== 'expiresAt' && k !== 'setAt' && k !== 'untilAt' ? new Date(val) : val)) as T;

const off = parseTradePlansConfig({});
const shadow = parseTradePlansConfig({ TRADE_PLANS: 'shadow', TRADE_PLAN_REENTRY: 'paper' });

function body(over: Partial<PlanBody> = {}): PlanBody {
  return {
    setup: 'DEFAULT',
    underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
    contract: { exchange: 'NFO', token: '43210', tradingsymbol: 'NIFTY02DEC2526000CE', lotSize: 75, tick: 0.05, kind: 'CE', expiry: null },
    entry: null,
    sl: { underlying: 25800, premium: null, rule: 'swing' },
    targets: { underlying: [26100], premium: [], rule: 'range' },
    trail: { rule: 'NONE' },
    add: { allowed: false, minProfitRisk: 2, maxLots: 2 },
    book: { rule: 'none' },
    reentry: { max: 2 },
    waitFor: null,
    standAside: null,
    range: null,
    expiresAt: ist('23:55').toISOString(),
    source: 'CODE',
    ...over,
  };
}

let seq = 0;
function plan(over: Partial<TradePlanRow> = {}, b: Partial<PlanBody> = {}): TradePlanRow {
  seq++;
  return {
    id: `p${seq}`,
    userId: 'u1',
    underlying: 'NIFTY',
    direction: 'LONG',
    setup: 'DEFAULT',
    status: 'WATCHING',
    ownerAgent: `trade-agent:p${seq}`,
    trackerId: null,
    createdBy: 'test',
    mode: 'shadow',
    body: body(b),
    currentSl: 25800,
    currentTargets: [26100],
    lotsOpen: 0,
    lotsMax: 1,
    reEntriesUsed: 0,
    version: 3,
    validUntil: ist('23:55'),
    lastLookAt: null,
    nextLookAt: null,
    createdAt: ist('09:20'),
    updatedAt: ist('09:20'),
    ...over,
  };
}

/** A 15m bar opening at IST `hm`; default a quiet ±5 bar (TR 10 → N15 10). */
const bar = (hm: string, close: number, high = close + 5, low = close - 5, open = close): Bar15 => ({ ts: ms(hm), open, high, low, close });
/** Quiet NSE bars 09:15 … `lastHm` at 26000. */
function quiet(lastHm: string, from = '09:15'): Bar15[] {
  const out: Bar15[] = [];
  for (let t = ms(from); t <= ms(lastHm); t += BAR_MS) out.push({ ts: t, open: 26000, high: 26005, low: 25995, close: 26000 });
  return out;
}
const withBars = (base: Bar15[], ...over: Bar15[]) => {
  const m = new Map(base.map((b) => [b.ts, b]));
  for (const b of over) m.set(b.ts, b);
  return [...m.values()].sort((a, b) => a.ts - b.ts);
};

type Leg = NewPlanLeg & { id: string; closedAt: Date | null; exitPrice?: number; pnl?: number; charges?: number };

class FakeRepo {
  plans = new Map<string, TradePlanRow>();
  evs: Array<NewPlanEvent & { id: string }> = [];
  legs: Leg[] = [];
  bars = new Map<string, Bar15[]>();
  beats: Array<{ kind: string; subjectId: string; status: string }> = [];
  barReads: string[] = [];
  calls = 0;

  add(p: TradePlanRow) {
    this.plans.set(p.id, p);
    return p;
  }
  async nonTerminal() {
    this.calls++;
    return [...this.plans.values()].filter((p) => p.status !== 'DONE' && p.status !== 'CANCELLED').map((p) => clone(p));
  }
  async byId(id: string) {
    this.calls++;
    const p = this.plans.get(id);
    return p ? clone(p) : null;
  }
  async update(id: string, v: number, patch: PlanPatch) {
    this.calls++;
    const p = this.plans.get(id);
    if (!p || p.version !== v) return null;
    const next = { ...p, ...patch, version: v + 1 } as TradePlanRow;
    this.plans.set(id, next);
    return clone(next);
  }
  touches = 0;
  async touchSchedule(id: string, f: { lastLookAt?: Date; nextLookAt: Date | null }) {
    this.calls++;
    this.touches++;
    const p = this.plans.get(id);
    if (!p || p.status === 'DONE' || p.status === 'CANCELLED') return false;
    this.plans.set(id, { ...p, nextLookAt: f.nextLookAt, ...(f.lastLookAt !== undefined ? { lastLookAt: f.lastLookAt } : {}) });
    return true;
  }
  async updateWithEvents(id: string, v: number, patch: PlanPatch, evs: NewPlanEvent[]) {
    this.calls++;
    const p = this.plans.get(id);
    if (!p || p.version !== v) return null;
    const next = { ...p, ...patch, version: v + 1 } as TradePlanRow;
    this.plans.set(id, next);
    for (const e of evs) this.evs.push({ ...e, id: `e${this.evs.length + 1}` });
    return clone(next);
  }
  async createWithEvent(p: NewPlan, ev: Omit<NewPlanEvent, 'planId' | 'version'>) {
    this.calls++;
    seq++;
    const row = { ...p, id: `p${seq}`, version: 1, createdAt: ev.at, updatedAt: ev.at } as TradePlanRow;
    this.plans.set(row.id, row);
    this.evs.push({ ...ev, planId: row.id, version: 1, id: `e${this.evs.length + 1}` });
    return clone(row);
  }
  async appendEvent(e: NewPlanEvent) {
    this.calls++;
    const id = `e${this.evs.length + 1}`;
    this.evs.push({ ...e, id });
    return id;
  }
  async events(planId: string, n: number) {
    this.calls++;
    return this.evs.filter((e) => e.planId === planId).slice().reverse().slice(0, n).map((e) => ({ ...e }));
  }
  async lastEventOfKind(planId: string, kind: string) {
    this.calls++;
    const e = this.evs.filter((x) => x.planId === planId && x.kind === kind).pop();
    return e ? { ...e } : null;
  }
  async instance(_kind: string, _subjectId: string) {
    this.calls++;
    return null;
  }
  async openLegs(planId: string) {
    this.calls++;
    return this.legs.filter((l) => l.planId === planId && l.closedAt === null && ['ENTRY', 'ADD', 'REENTRY'].includes(l.kind));
  }
  async closeLeg(id: string, f: { closedAt: Date; exitPrice: number; pnl: number; charges: number }) {
    this.calls++;
    Object.assign(this.legs.find((l) => l.id === id)!, f);
  }
  async closed15mBars(x: string, t: string, _from: Date, now: Date) {
    this.calls++;
    this.barReads.push(`${x}:${t}`);
    return (this.bars.get(`${x}:${t}`) ?? []).filter((b) => b.ts + BAR_MS <= now.getTime());
  }
  async heartbeat(kind: string, subjectId: string, status: string) {
    this.calls++;
    this.beats.push({ kind, subjectId, status });
  }
}

type Order = { planId: string; id: string; status: string; fillQty: number | null; createdAt: Date };
function setup(cfg: TradePlansConfig = shadow, opts: { add?: boolean; orders?: Order[] } = {}) {
  const repo = new FakeRepo();
  const clock = { t: 1_000_000 };
  const orders = opts.orders ?? [];
  const prisma = {
    signalOrder: {
      findFirst: jest.fn(async (a: { where: { planId: string } }) => orders.filter((o) => o.planId === a.where.planId).sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())[0] ?? null),
    },
  };
  const store = new PlanStore(repo as unknown as TradePlanRepository, cfg);
  const looks = { look: jest.fn(async (_id: string, _why: string, _now: Date) => ({ status: 'APPLIED' as const, detail: 'HOLD' })) };
  const actuator = { act: jest.fn(async () => ({ status: 'DONE' as const, detail: 'ok' })) };
  const reentry = { reenter: jest.fn(async () => ({ status: 'DONE', detail: 'paper leg' })) };
  const add = opts.add ? { add: jest.fn(async () => ({ status: 'DONE', detail: 'added' })) } : null;
  const svc = new PlanSchedulerService(
    repo as unknown as TradePlanRepository,
    store,
    cfg,
    looks as never,
    actuator as never,
    reentry,
    add,
    null,
    prisma as never,
    () => clock.t,
  );
  return { repo, store, looks, actuator, reentry, add, svc, clock, prisma };
}

const NIFTY = 'NSE:26000';
/** RETEST_HOLD above 26010 set on the 09:45 bar: break 10:00, hold on the 10:45 bar. */
function retestBars(): Bar15[] {
  return withBars(
    quiet('10:45'),
    bar('10:00', 26020, 26025, 26015),
    bar('10:15', 26030, 26035, 26025),
    bar('10:30', 26025, 26030, 26020),
    bar('10:45', 26018, 26022, 26008, 26020),
  );
}
const retestWait = (then: WaitFor['then']): WaitFor => ({
  id: `w-${then}`,
  condition: { kind: 'RETEST_HOLD', side: 'ABOVE', level: 26010, withinBars: 4 },
  then,
  setAt: ist('09:46').toISOString(),
  setBarTs: ms('09:45'),
  expiresAt: ist('14:00').toISOString(),
  reason: 'break and retest',
});

describe('PlanSchedulerService', () => {
  it('exports the bar cron (20 s after each 15m close)', () => {
    expect(PLAN_BAR_CRON).toBe('20 0,15,30,45 * * * *');
  });

  it('TRADE_PLANS off → pass returns zeros and reads nothing', async () => {
    const { repo, svc, looks } = setup(off);
    repo.add(plan({ status: 'IN_TRADE' }));
    await expect(svc.pass(ist('11:00:20'))).resolves.toEqual({ evaluated: 0, looks: 0, acted: 0 });
    expect(repo.calls).toBe(0);
    expect(looks.look).not.toHaveBeenCalled();
  });

  it('RETEST_HOLD met with then RE_ENTER → reenter called once with WAIT_MET, look not called; WAIT_MET event carries then', async () => {
    const { repo, svc, looks, reentry } = setup();
    repo.bars.set(NIFTY, retestBars());
    const p = repo.add(plan({}, { waitFor: retestWait('RE_ENTER') }));
    const r = await svc.pass(ist('11:00:20'));
    expect(reentry.reenter).toHaveBeenCalledTimes(1);
    expect(reentry.reenter).toHaveBeenCalledWith(p.id, ist('11:00:20'), 'WAIT_MET');
    expect(looks.look).not.toHaveBeenCalled();
    const met = repo.evs.filter((e) => e.kind === 'WAIT_MET');
    expect(met).toHaveLength(1);
    expect(met[0].payload).toMatchObject({ waitId: 'w-RE_ENTER', then: 'RE_ENTER', metBarTs: ms('10:45') });
    expect(typeof met[0].payload.then).toBe('string');
    expect(repo.plans.get(p.id)!.body.waitFor).toBeNull();
    expect(r.acted).toBe(1);
  });

  it('same pass repeated → no second reenter', async () => {
    const { repo, svc, reentry } = setup();
    repo.bars.set(NIFTY, retestBars());
    repo.add(plan({}, { waitFor: retestWait('RE_ENTER') }));
    await svc.pass(ist('11:00:20'));
    await svc.pass(ist('11:00:20'));
    expect(reentry.reenter).toHaveBeenCalledTimes(1);
    expect(repo.evs.filter((e) => e.kind === 'WAIT_MET')).toHaveLength(1);
  });

  it('missed pass: wait met on an OLDER bar than the latest closed bar → WAIT_MET_STALE (then stored) + look, never an order', async () => {
    const { repo, svc, looks, reentry } = setup();
    repo.bars.set(NIFTY, withBars(retestBars(), bar('11:00', 26030, 26035, 26025)));
    const p = repo.add(plan({}, { waitFor: retestWait('RE_ENTER') }));
    await svc.pass(ist('11:15:20'));
    expect(reentry.reenter).not.toHaveBeenCalled();
    const stale = repo.evs.filter((e) => e.kind === 'WAIT_MET_STALE');
    expect(stale).toHaveLength(1);
    expect(stale[0].payload).toMatchObject({ waitId: 'w-RE_ENTER', then: 'RE_ENTER', metBarTs: ms('10:45'), lastClosedBarTs: ms('11:00') });
    expect(repo.plans.get(p.id)!.body.waitFor).toBeNull();
    expect(looks.look).toHaveBeenCalledTimes(1);
    expect(looks.look).toHaveBeenCalledWith(p.id, 'WAIT_MET_STALE', ist('11:15:20'));
  });

  it('late pass: met on the latest bar but > 60 s after its close → stale, no order', async () => {
    const { repo, svc, looks, reentry } = setup();
    repo.bars.set(NIFTY, retestBars());
    repo.add(plan({}, { waitFor: retestWait('RE_ENTER') }));
    await svc.pass(ist('11:01:30'));
    expect(reentry.reenter).not.toHaveBeenCalled();
    expect(repo.evs.filter((e) => e.kind === 'WAIT_MET_STALE')).toHaveLength(1);
    expect(looks.look).toHaveBeenCalledWith(expect.any(String), 'WAIT_MET_STALE', expect.any(Date));
  });

  it('IN_TRADE wait met with then EXIT → plan exits through the store and the actuator, no look for the wait', async () => {
    const { repo, svc, actuator, looks } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:45', 25980, 25992, 25975, 25990)));
    const w: WaitFor = { ...retestWait('EXIT'), condition: { kind: 'CLOSE_BELOW', level: 25985, closes: 1 } };
    const p = repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1 }, { waitFor: w }));
    await svc.pass(ist('11:00:20'));
    expect(actuator.act).toHaveBeenCalledTimes(1);
    expect((actuator.act.mock.calls[0] as unknown[])[1]).toEqual({ kind: 'EXIT' });
    expect(repo.plans.get(p.id)!.status).toBe('WATCHING');
    expect(repo.evs.find((e) => e.kind === 'WAIT_MET')!.payload.then).toBe('EXIT');
    // after the exit it is WATCHING with no level near: no look this pass
    expect(looks.look).not.toHaveBeenCalled();
  });

  it('WATCHING plan 3 N15 from every level → no look', async () => {
    const { repo, svc, looks } = setup();
    repo.bars.set(NIFTY, quiet('10:45'));
    const w: WaitFor = { ...retestWait('LOOK'), condition: { kind: 'CLOSE_ABOVE', level: 26030, closes: 1 } };
    repo.add(plan({}, { waitFor: w, entry: { low: 26030, high: 26040 }, range: { low: 25970, high: 26030, touchesLow: 2, touchesHigh: 2 } }));
    const r = await svc.pass(ist('11:00:20'));
    expect(looks.look).not.toHaveBeenCalled();
    expect(r).toEqual({ evaluated: 1, looks: 0, acted: 0 });
  });

  it('IN_TRADE → exactly one look per pass', async () => {
    const { repo, svc, looks } = setup();
    repo.bars.set(NIFTY, quiet('10:45'));
    const p = repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1 }));
    const r = await svc.pass(ist('11:00:20'));
    expect(looks.look).toHaveBeenCalledTimes(1);
    expect(looks.look).toHaveBeenCalledWith(p.id, 'BAR_CLOSE', ist('11:00:20'));
    expect(r.looks).toBe(1);
  });

  it('each pass sweeps a stale pending ADD (no ADD order since the ask, older than 1 bar + fill wait → released)', async () => {
    const { repo, svc, prisma } = setup();
    (prisma.signalOrder as Record<string, jest.Mock>).findMany = jest.fn(async () => []);
    (prisma as Record<string, unknown>).tradePlanLeg = { findMany: jest.fn(async () => []) };
    repo.bars.set(NIFTY, quiet('10:45'));
    const asked = ist('10:00:00').getTime();
    const p = repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1 }, { pendingAdd: { barTs: asked, version: 1 } } as Partial<PlanBody>));
    await svc.pass(ist('11:00:20'));
    expect((repo.plans.get(p.id)!.body as PlanBody & { pendingAdd?: unknown }).pendingAdd ?? null).toBeNull();
    expect(repo.evs.some((e) => e.planId === p.id && e.payload.cause === 'ADD_REJECTED' && /ADD_NO_ORDER/.test(String(e.payload.detail)))).toBe(true);
  });

  it('STOOD_ASIDE until met → WATCHING (STATUS {status}, never {to}) and one look', async () => {
    const { repo, svc, looks } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:45', 26020, 26025, 26015)));
    const sa = { until: { kind: 'CLOSE_ABOVE' as const, level: 26010, closes: 1 as const }, untilAt: null, reason: 'chop' };
    const p = repo.add(plan({ status: 'STOOD_ASIDE' }, { standAside: sa }));
    repo.evs.push({ id: 'e0', planId: p.id, at: ist('10:16'), actor: 'trade-agent', kind: 'STAND_ASIDE', payload: sa, barTs: ms('10:00'), version: 2 });
    await svc.pass(ist('11:00:20'));
    const row = repo.plans.get(p.id)!;
    expect(row.status).toBe('WATCHING');
    expect(row.body.standAside).toBeNull();
    const st = repo.evs.filter((e) => e.kind === 'STATUS');
    expect(st).toHaveLength(1);
    expect(st[0].payload).toMatchObject({ from: 'STOOD_ASIDE', status: 'WATCHING' });
    expect(st[0].payload).not.toHaveProperty('to');
    expect(looks.look).toHaveBeenCalledTimes(1);
  });

  it('STOOD_ASIDE with untilAt passed → WATCHING and one look', async () => {
    const { repo, svc, looks } = setup();
    repo.bars.set(NIFTY, quiet('10:45'));
    const p = repo.add(plan({ status: 'STOOD_ASIDE' }, { standAside: { until: null, untilAt: ist('10:50').toISOString(), reason: 'news' } }));
    await svc.pass(ist('11:00:20'));
    expect(repo.plans.get(p.id)!.status).toBe('WATCHING');
    expect(repo.evs.find((e) => e.kind === 'STATUS')!.payload).not.toHaveProperty('to');
    expect(looks.look).toHaveBeenCalledTimes(1);
  });

  it('RANGE WATCHING plan, close 0.3 N15 above high → plan DONE and one TREND_PULLBACK LONG WATCHING plan', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:30'), bar('10:45', 26003, 26006, 25996, 26000)));
    const p = repo.add(plan({ setup: 'RANGE', direction: 'SHORT' }, { setup: 'RANGE', range: { low: 25980, high: 26000, touchesLow: 2, touchesHigh: 2 } }));
    const r = await svc.pass(ist('11:00:20'));
    expect(repo.plans.get(p.id)!.status).toBe('DONE');
    const fresh = [...repo.plans.values()].filter((x) => x.id !== p.id);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ setup: 'TREND_PULLBACK', direction: 'LONG', status: 'WATCHING', userId: 'u1', underlying: 'NIFTY' });
    expect(fresh[0].body.setup).toBe('TREND_PULLBACK');
    expect(fresh[0].body.range).toBeNull();
    expect(r.acted).toBeGreaterThanOrEqual(1);
  });

  it('PAPER leg LONG, bar low below SL → leg closed at the contract bar close', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:45', 25995, 26005, 25985, 26000)));
    repo.bars.set('NFO:43210', [{ ts: ms('10:45'), open: 100, high: 101, low: 78, close: 80 }]);
    const p = repo.add(plan({ status: 'IN_TRADE', mode: 'paper', lotsOpen: 1, currentSl: 25990 }));
    repo.legs.push({ id: 'L1', planId: p.id, kind: 'REENTRY', mode: 'PAPER', signalOrderId: null, trackerId: null, exchange: 'NFO', token: '43210', tradingsymbol: 'NIFTY02DEC2526000CE', lots: 1, qty: 75, price: 100, underlyingPrice: 26010, at: ist('10:20'), decidedBy: 'code', closedAt: null });
    await svc.pass(ist('11:00:20'));
    const leg = repo.legs[0];
    expect(leg.closedAt).toEqual(ist('11:00:20'));
    expect(leg.exitPrice).toBe(80);
    expect(leg.pnl).toBe(-1500);
    expect(repo.plans.get(p.id)!.status).toBe('WATCHING');
    expect(repo.plans.get(p.id)!.lotsOpen).toBe(0);
  });

  it('20 due plans, maxLivePlans 8 → 8 looks, IN_TRADE first', async () => {
    const { repo, svc, looks } = setup();
    repo.bars.set(NIFTY, quiet('10:45'));
    const near: WaitFor = { ...retestWait('LOOK'), condition: { kind: 'CLOSE_ABOVE', level: 26003, closes: 1 } };
    for (let i = 0; i < 15; i++) repo.add(plan({}, { waitFor: { ...near, id: `w${i}` } }));
    const inTrade = Array.from({ length: 5 }, () => repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1 })).id);
    const r = await svc.pass(ist('11:00:20'));
    expect(looks.look).toHaveBeenCalledTimes(8);
    const ids = looks.look.mock.calls.map((c) => c[0]);
    for (const id of inTrade) expect(ids).toContain(id);
    expect(r).toMatchObject({ evaluated: 20, looks: 8 });
  });

  it('MCX plan evaluated at 22:00 IST, NSE plan skipped', async () => {
    const { repo, svc, looks } = setup();
    repo.bars.set('MCX:111', quiet('21:45', '20:00'));
    repo.bars.set(NIFTY, quiet('15:00'));
    const nse = repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1 }));
    const mcx = repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1, underlying: 'CRUDEOIL' }, { underlyingRef: { exchange: 'MCX', token: '111', symbol: 'CRUDEOIL' } }));
    const r = await svc.pass(ist('22:00:20'));
    expect(r.evaluated).toBe(1);
    expect(looks.look).toHaveBeenCalledTimes(1);
    expect(looks.look.mock.calls[0][0]).toBe(mcx.id);
    expect(repo.barReads.some((k) => k.startsWith('NSE'))).toBe(false);
    expect(repo.plans.get(nse.id)!.lastLookAt).toBeNull();
  });

  it('stamps lastLookAt on WATCHING / STOOD_ASIDE, nextLookAt on every evaluated plan (no version bump) and heartbeats plan-scheduler/main', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, quiet('10:45'));
    const a = repo.add(plan({ status: 'STOOD_ASIDE' }, { standAside: { until: null, untilAt: ist('14:00').toISOString(), reason: 'x' } }));
    const b = repo.add(plan({ status: 'ENTRY_PENDING' }));
    const c = repo.add(plan({ status: 'WATCHING' }));
    await svc.pass(ist('11:00:20'));
    for (const p of [a, c]) expect(repo.plans.get(p.id)!.lastLookAt).toEqual(ist('11:00:20'));
    // ENTRY_PENDING: code is not watching anything for it — only nextLookAt, so the silent alarm still sees it.
    expect(repo.plans.get(b.id)!.lastLookAt).toBeNull();
    for (const p of [a, b, c]) {
      expect(repo.plans.get(p.id)!.nextLookAt).toEqual(ist('11:15'));
      expect(repo.plans.get(p.id)!.version).toBe(3); // no version bump: a look in flight never loses its write
    }
    expect(repo.beats).toContainEqual({ kind: PLAN_SCHEDULER_KIND, subjectId: PLAN_SCHEDULER_SUBJECT, status: 'RUNNING' });
  });

  it('heartbeats even with no plan', async () => {
    const { repo, svc } = setup();
    await svc.pass(ist('11:00:20'));
    expect(repo.beats).toHaveLength(1);
  });

  it('expired WATCHING plan → DONE; expired ENTRY_PENDING kept (an order may be in flight)', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, quiet('10:45'));
    const w = repo.add(plan({ validUntil: ist('10:30') }));
    const e = repo.add(plan({ status: 'ENTRY_PENDING', validUntil: ist('10:30') }));
    await svc.pass(ist('11:00:20'));
    expect(repo.plans.get(w.id)!.status).toBe('DONE');
    expect(repo.plans.get(e.id)!.status).toBe('ENTRY_PENDING');
  });

  it('an expired, unmet wait is cancelled', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, quiet('10:45'));
    const w: WaitFor = { ...retestWait('LOOK'), condition: { kind: 'CLOSE_ABOVE', level: 26500, closes: 1 }, expiresAt: ist('10:45').toISOString() };
    const p = repo.add(plan({}, { waitFor: w }));
    await svc.pass(ist('11:00:20'));
    expect(repo.plans.get(p.id)!.body.waitFor).toBeNull();
    expect(repo.evs.find((e) => e.kind === 'WAIT_CANCELLED')!.payload).toMatchObject({ waitId: w.id, reason: 'EXPIRED' });
  });

  it('wait then LOOK met → one look, no order', async () => {
    const { repo, svc, looks, reentry, actuator } = setup();
    repo.bars.set(NIFTY, retestBars());
    repo.add(plan({}, { waitFor: retestWait('LOOK') }));
    await svc.pass(ist('11:00:20'));
    expect(looks.look).toHaveBeenCalledTimes(1);
    expect(reentry.reenter).not.toHaveBeenCalled();
    expect(actuator.act).not.toHaveBeenCalled();
    expect(repo.evs.find((e) => e.kind === 'WAIT_MET')!.payload.then).toBe('LOOK');
  });

  it('wait then ADD met without PLAN_ADD wired → reported ADD_PATH_OFF, no order', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, retestBars());
    const p = repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1 }, { waitFor: retestWait('ADD') }));
    await svc.pass(ist('11:00:20'));
    const rep = repo.evs.filter((e) => e.planId === p.id && e.kind === 'REPORT');
    expect(rep.some((e) => String(e.payload.text).includes('ADD_PATH_OFF') || String(e.payload.text).includes('ADD_OFF'))).toBe(true);
    expect(repo.plans.get(p.id)!.lotsOpen).toBe(1);
  });

  it('nudges are debounced 20 s per plan', async () => {
    jest.useFakeTimers();
    try {
      const { svc, looks } = setup();
      svc.onNudge({ planId: 'pX', reason: 'INSTRUCTION' });
      svc.onNudge({ planId: 'pX', reason: 'REPORT' });
      jest.advanceTimersByTime(19_000);
      expect(looks.look).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1_500);
      await Promise.resolve();
      expect(looks.look).toHaveBeenCalledTimes(1);
      expect(looks.look.mock.calls[0][0]).toBe('pX');
      svc.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('nudges are ignored when TRADE_PLANS is off', () => {
    jest.useFakeTimers();
    try {
      const { svc, looks } = setup(off);
      svc.onNudge({ planId: 'pX', reason: 'INSTRUCTION' });
      jest.advanceTimersByTime(30_000);
      expect(looks.look).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('IN_TRADE plan whose look fails is not stamped (lastLookAt stays; nextLookAt set)', async () => {
    const { repo, svc, looks } = setup();
    repo.bars.set(NIFTY, quiet('10:45'));
    looks.look.mockResolvedValueOnce({ status: 'NO_LOOK' as never, detail: 'LLM down' });
    const p = repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1, lastLookAt: ist('10:30:25') }));
    await svc.pass(ist('11:00:20'));
    expect(looks.look).toHaveBeenCalledTimes(1);
    expect(repo.plans.get(p.id)!.lastLookAt).toEqual(ist('10:30:25'));
    expect(repo.plans.get(p.id)!.nextLookAt).toEqual(ist('11:15'));
  });

  it('freshness is judged at decision time: the first reenter takes 45 s, so the second plan wait is WAIT_MET_STALE', async () => {
    const { repo, svc, reentry, clock, looks } = setup();
    repo.bars.set(NIFTY, retestBars());
    const a = repo.add(plan({}, { waitFor: retestWait('RE_ENTER') }));
    const b = repo.add(plan({}, { waitFor: { ...retestWait('RE_ENTER'), id: 'w-second' } }));
    reentry.reenter.mockImplementation(async () => {
      clock.t += 45_000;
      return { status: 'DONE', detail: 'slow' };
    });
    await svc.pass(ist('11:00:20'));
    expect(reentry.reenter).toHaveBeenCalledTimes(1);
    expect(reentry.reenter).toHaveBeenCalledWith(a.id, ist('11:00:20'), 'WAIT_MET');
    const stale = repo.evs.filter((e) => e.kind === 'WAIT_MET_STALE');
    expect(stale.map((e) => e.planId)).toEqual([b.id]);
    expect(stale[0].payload.then).toBe('RE_ENTER');
    expect(looks.look).toHaveBeenCalledWith(b.id, 'WAIT_MET_STALE', expect.any(Date));
  });

  it('ENTRY_PENDING whose entry order died over a bar ago → WATCHING ({status}, never {to}); no order → left alone', async () => {
    const p = plan({ status: 'ENTRY_PENDING' });
    const w = setup(shadow, { orders: [{ planId: p.id, id: 'o9', status: 'REJECTED', fillQty: 0, createdAt: ist('10:00') }] });
    w.repo.bars.set(NIFTY, quiet('10:45'));
    w.repo.add(p);
    const q = w.repo.add(plan({ status: 'ENTRY_PENDING' }));
    await w.svc.pass(ist('11:00:20'));
    expect(w.repo.plans.get(p.id)!.status).toBe('WATCHING');
    const ev = w.repo.evs.find((e) => e.kind === 'STATUS')!;
    expect(ev.payload).toMatchObject({ from: 'ENTRY_PENDING', status: 'WATCHING', cause: 'ENTRY_ORDER_REJECTED', orderId: 'o9' });
    expect(ev.payload).not.toHaveProperty('to');
    expect(w.repo.plans.get(q.id)!.status).toBe('ENTRY_PENDING');
  });

  it('ENTRY_PENDING with a dead order younger than one bar stays; dead + expired → WATCHING then DONE', async () => {
    const young: Order = { planId: 'pY', id: 'o1', status: 'FAILED', fillQty: null, createdAt: ist('10:55') };
    const old: Order = { planId: 'pO', id: 'o2', status: 'CANCELLED', fillQty: null, createdAt: ist('10:00') };
    const { repo, svc } = setup(shadow, { orders: [young, old] });
    repo.bars.set(NIFTY, quiet('10:45'));
    repo.add({ ...plan({ status: 'ENTRY_PENDING' }), id: 'pY' });
    repo.add({ ...plan({ status: 'ENTRY_PENDING', validUntil: ist('10:30') }), id: 'pO' });
    await svc.pass(ist('11:00:20'));
    expect(repo.plans.get('pY')!.status).toBe('ENTRY_PENDING');
    expect(repo.plans.get('pO')!.status).toBe('DONE');
  });

  it('met EXIT wait: WAIT_MET and the exit land in ONE write', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:45', 25980, 25992, 25975, 25990)));
    const w: WaitFor = { ...retestWait('EXIT'), condition: { kind: 'CLOSE_BELOW', level: 25985, closes: 1 } };
    const p = repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1 }, { waitFor: w }));
    await svc.pass(ist('11:00:20'));
    const mine = repo.evs.filter((e) => e.planId === p.id && (e.kind === 'WAIT_MET' || e.kind === 'STATUS'));
    expect(mine.map((e) => e.kind)).toEqual(['WAIT_MET', 'STATUS']);
    expect(mine[0].version).toBe(3);
    expect(mine[1].version).toBe(3);
    expect(repo.plans.get(p.id)!.version).toBe(4);
    expect(repo.evs.filter((e) => e.kind === 'WAIT_CANCELLED')).toHaveLength(0);
  });

  it('met EXIT wait that the store refuses (plan not IN_TRADE) → consume-only WAIT_MET + a rank-0 look, no actuator', async () => {
    const { repo, svc, actuator, looks } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:45', 25980, 25992, 25975, 25990)));
    const w: WaitFor = { ...retestWait('EXIT'), condition: { kind: 'CLOSE_BELOW', level: 25985, closes: 1 } };
    const p = repo.add(plan({ status: 'ENTRY_PENDING' }, { waitFor: w }));
    await svc.pass(ist('11:00:20'));
    expect(actuator.act).not.toHaveBeenCalled();
    expect(repo.evs.filter((e) => e.kind === 'WAIT_MET')).toHaveLength(1);
    expect(repo.plans.get(p.id)!.body.waitFor).toBeNull();
    expect(looks.look).toHaveBeenCalledWith(p.id, 'BAR_CLOSE', expect.any(Date));
  });

  it('met ADD wait with PLAN_ADD wired → WAIT_MET + pending ADD in one write, then add(WAIT_MET)', async () => {
    const cfg = parseTradePlansConfig({ TRADE_PLANS: 'shadow', TRADE_PLAN_ADD: 'paper' });
    const { repo, svc, add } = setup(cfg, { add: true });
    repo.bars.set(NIFTY, retestBars());
    const p = repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1 }, { waitFor: retestWait('ADD') }));
    await svc.pass(ist('11:00:20'));
    expect(add!.add).toHaveBeenCalledWith(p.id, ist('11:00:20'), 'WAIT_MET');
    const met = repo.evs.find((e) => e.kind === 'WAIT_MET')!;
    expect(met.payload.then).toBe('ADD');
    expect(met.version).toBe(3);
  });

  it('WAIT_MET_STALE looks are exempt from the per-user cap', async () => {
    const { repo, svc, looks } = setup(parseTradePlansConfig({ TRADE_PLANS: 'shadow', TRADE_PLAN_MAX_LIVE: '1' }));
    repo.bars.set(NIFTY, withBars(retestBars(), bar('11:00', 26030, 26035, 26025)));
    repo.add(plan({ status: 'IN_TRADE', lotsOpen: 1 }));
    const s = repo.add(plan({}, { waitFor: retestWait('RE_ENTER') }));
    await svc.pass(ist('11:15:20'));
    expect(looks.look).toHaveBeenCalledTimes(2);
    expect(looks.look).toHaveBeenCalledWith(s.id, 'WAIT_MET_STALE', expect.any(Date));
  });

  it('range-break pullback plan carries no contract and a neutral trail / book', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:30'), bar('10:45', 26003, 26006, 25996, 26000)));
    const p = repo.add(plan({ setup: 'RANGE' }, { setup: 'RANGE', trail: { rule: 'SWING_15M' }, book: { rule: 'at edge' }, range: { low: 25980, high: 26000, touchesLow: 2, touchesHigh: 2 } }));
    await svc.pass(ist('11:00:20'));
    const fresh = [...repo.plans.values()].find((x) => x.id !== p.id)!;
    expect(fresh.body.contract).toBeNull();
    expect(fresh.body.trail).toEqual({ rule: 'NONE' });
    expect(fresh.body.book).toEqual({ rule: 'none' });
  });

  it('paper SL: a skipped (missed-pass) bar that crossed the SL closes the leg at that bar contract close', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:15', 25995, 26005, 25985, 26000)));
    repo.bars.set('NFO:43210', [{ ts: ms('10:15'), open: 100, high: 101, low: 85, close: 90 }, { ts: ms('10:45'), open: 95, high: 96, low: 94, close: 95 }]);
    const p = repo.add(plan({ status: 'IN_TRADE', mode: 'paper', lotsOpen: 1, currentSl: 25990 }));
    repo.legs.push({ id: 'L1', planId: p.id, kind: 'REENTRY', mode: 'PAPER', signalOrderId: null, trackerId: null, exchange: 'NFO', token: '43210', tradingsymbol: 'NIFTY02DEC2526000CE', lots: 1, qty: 75, price: 100, underlyingPrice: 26010, at: ist('10:05'), decidedBy: 'code', closedAt: null });
    await svc.pass(ist('11:00:20'));
    expect(repo.legs[0].exitPrice).toBe(90);
    expect(repo.plans.get(p.id)!.status).toBe('WATCHING');
  });

  it('paper SL: a bar that crossed only a LATER (tighter) SL does not close the leg', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:15', 25995, 26005, 25985, 26000)));
    repo.bars.set('NFO:43210', [{ ts: ms('10:15'), open: 100, high: 101, low: 85, close: 90 }]);
    const p = repo.add(plan({ status: 'IN_TRADE', mode: 'paper', lotsOpen: 1, currentSl: 25990 }));
    repo.legs.push({ id: 'L1', planId: p.id, kind: 'REENTRY', mode: 'PAPER', signalOrderId: null, trackerId: null, exchange: 'NFO', token: '43210', tradingsymbol: 'NIFTY02DEC2526000CE', lots: 1, qty: 75, price: 100, underlyingPrice: 26010, at: ist('10:05'), decidedBy: 'code', closedAt: null });
    repo.evs.push({ id: 'eS', planId: p.id, at: ist('10:45:25'), actor: 'trade-agent', kind: 'SL_MOVED', payload: { from: 25970, to: 25990 }, barTs: ms('10:30'), version: 2 });
    await svc.pass(ist('11:00:20'));
    expect(repo.legs[0].closedAt).toBeNull();
  });
  it('B3: RETEST_HOLD whose break is the setter bar (breakAtSetTs = setBarTs) is met on an immediate retest-and-hold on the next bar', async () => {
    const { repo, svc, reentry } = setup();
    // set on the 10:30 bar, which already closed above 26010; 10:45 retests 26008 and closes 26018 above
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:30', 26020, 26025, 26012), bar('10:45', 26018, 26022, 26008, 26020)));
    const w: WaitFor = { ...retestWait('RE_ENTER'), setAt: ist('10:45:30').toISOString(), setBarTs: ms('10:30') };
    const p = repo.add(plan({}, { waitFor: w }));
    await svc.pass(ist('11:00:20'));
    expect(reentry.reenter).toHaveBeenCalledWith(p.id, ist('11:00:20'), 'WAIT_MET');
    expect(repo.evs.find((e) => e.kind === 'WAIT_MET')!.payload).toMatchObject({ metBarTs: ms('10:45') });
  });

  it('B6: a WATCHING / STOOD_ASIDE plan whose bars were not read is NOT stamped lastLookAt (nextLookAt only)', async () => {
    const { repo, svc } = setup();
    // underlyingRef set but no bars stored for it
    const a = repo.add(plan({ status: 'WATCHING' }));
    const b = repo.add(plan({ status: 'STOOD_ASIDE' }, { standAside: { until: null, untilAt: ist('14:00').toISOString(), reason: 'x' } }));
    await svc.pass(ist('11:00:20'));
    for (const p of [a, b]) {
      expect(repo.plans.get(p.id)!.lastLookAt).toBeNull();
      expect(repo.plans.get(p.id)!.nextLookAt).toEqual(ist('11:15'));
    }
  });

  it('B6: a null-underlyingRef plan asks its rank-1 look at most once per 60 min (not every pass)', async () => {
    const { repo, svc, looks } = setup();
    const p = repo.add(plan({ status: 'WATCHING' }, { underlyingRef: null }));
    await svc.pass(ist('11:00:20'));
    await svc.pass(ist('11:15:20'));
    await svc.pass(ist('11:45:20'));
    expect(looks.look).toHaveBeenCalledTimes(1);
    await svc.pass(ist('12:00:20'));
    expect(looks.look).toHaveBeenCalledTimes(2);
    expect(looks.look).toHaveBeenLastCalledWith(p.id, 'BAR_CLOSE', ist('12:00:20'));
  });

  it('B6: a plan with underlyingRef null gets a rank-1 look request (its look resolves the ref) and no code stamp', async () => {
    const { repo, svc, looks } = setup();
    const p = repo.add(plan({ status: 'WATCHING' }, { underlyingRef: null }));
    await svc.pass(ist('11:00:20'));
    expect(looks.look).toHaveBeenCalledWith(p.id, 'BAR_CLOSE', ist('11:00:20'));
    expect(repo.plans.get(p.id)!.lastLookAt).toBeNull();
  });

  it('B6: the inert case now alarms — a WATCHING plan with no bars and failing looks is reported silent by the recovery check', async () => {
    const { repo, svc, store, looks } = setup();
    looks.look.mockImplementation(async () => ({ status: 'NO_LOOK' as never, detail: 'NO_CLOSED_BAR' }));
    const p = repo.add(plan({ status: 'WATCHING' }));
    await svc.pass(ist('11:00:20'));
    const alert = jest.fn(async () => true);
    const rec = new PlanRecoveryService(repo as unknown as TradePlanRepository, store, shadow, null, null, null, alert);
    expect(await rec.silentCheck(ist('11:05'))).toBe(1);
    expect(alert).toHaveBeenCalledWith(`plan-silent:${p.id}`, expect.any(String));
  });

  it('paper SL scans only from the leg fill time: the bar the fill landed inside (it opened before the fill) never closes the leg', async () => {
    const { repo, svc } = setup();
    // the 10:15 bar dips to 25985 (< SL 25990) but the leg filled at 10:20, inside that bar
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:15', 25995, 26005, 25985, 26000)));
    repo.bars.set('NFO:43210', [{ ts: ms('10:15'), open: 100, high: 101, low: 85, close: 90 }]);
    const p = repo.add(plan({ status: 'IN_TRADE', mode: 'paper', lotsOpen: 1, currentSl: 25990 }));
    repo.legs.push({ id: 'L1', planId: p.id, kind: 'REENTRY', mode: 'PAPER', signalOrderId: null, trackerId: null, exchange: 'NFO', token: '43210', tradingsymbol: 'NIFTY02DEC2526000CE', lots: 1, qty: 75, price: 100, underlyingPrice: 26010, at: ist('10:20'), decidedBy: 'code', closedAt: null });
    await svc.pass(ist('11:00:20'));
    expect(repo.legs[0].closedAt).toBeNull();
    expect(repo.plans.get(p.id)!.status).toBe('IN_TRADE');
  });

  it('paper SL exit whose store apply fails lands an APP_EXIT owner fact (never IN_TRADE with every leg closed)', async () => {
    const { repo, svc, store } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:45', 25995, 26005, 25985, 26000)));
    repo.bars.set('NFO:43210', [{ ts: ms('10:45'), open: 100, high: 101, low: 78, close: 80 }]);
    const p = repo.add(plan({ status: 'IN_TRADE', mode: 'paper', lotsOpen: 1, currentSl: 25990 }));
    repo.legs.push({ id: 'L1', planId: p.id, kind: 'REENTRY', mode: 'PAPER', signalOrderId: null, trackerId: null, exchange: 'NFO', token: '43210', tradingsymbol: 'NIFTY02DEC2526000CE', lots: 1, qty: 75, price: 100, underlyingPrice: 26010, at: ist('10:20'), decidedBy: 'code', closedAt: null });
    jest.spyOn(store, 'apply').mockResolvedValue({ ok: false, reason: 'WRITE_FAILED' });
    await svc.pass(ist('11:00:20'));
    expect(repo.legs[0].closedAt).toEqual(ist('11:00:20'));
    const row = repo.plans.get(p.id)!;
    expect(row.status).not.toBe('IN_TRADE');
    expect(row.lotsOpen).toBe(0);
    expect(repo.evs.some((e) => e.planId === p.id && e.kind === 'STATUS' && e.payload.cause === 'APP_EXIT' && e.payload.price === 80)).toBe(true);
  });

  it('stand-aside release reads the last STAND_ASIDE by a dedicated query (not the 50-event window)', async () => {
    const { repo, svc } = setup();
    repo.bars.set(NIFTY, withBars(quiet('10:45'), bar('10:45', 26020, 26025, 26015)));
    const sa = { until: { kind: 'CLOSE_ABOVE' as const, level: 26010, closes: 1 as const }, untilAt: null, reason: 'chop' };
    const p = repo.add(plan({ status: 'STOOD_ASIDE' }, { standAside: sa }));
    repo.evs.push({ id: 'e0', planId: p.id, at: ist('10:16'), actor: 'trade-agent', kind: 'STAND_ASIDE', payload: sa, barTs: ms('10:00'), version: 2 });
    for (let i = 0; i < 60; i++) repo.evs.push({ id: `r${i}`, planId: p.id, at: ist('10:30'), actor: 'code', kind: 'REPORT', payload: { text: `r${i}` }, barTs: null, version: 2 });
    await svc.pass(ist('11:00:20'));
    expect(repo.plans.get(p.id)!.status).toBe('WATCHING');
  });
});

describe('PlanSchedulerService — the CLAIMED-orphan sweep gets the owner order-book reader', () => {
  it('sweepPendingAdds receives orderBook = ownerOrderBookReader(sessions) (reads through the borrowed session)', async () => {
    const addSvc = jest.requireActual('./plan-add.service') as typeof import('./plan-add.service');
    const spy = jest.spyOn(addSvc, 'sweepPendingAdds').mockResolvedValue(undefined as never);
    try {
      const repo = new FakeRepo();
      const store = new PlanStore(repo as unknown as TradePlanRepository, shadow);
      const book = [{ orderid: 'b1' }];
      const sessions = { withOwnerSession: jest.fn(async (_u: string, f: (s: { getOrderBookEnvelope: () => Promise<unknown> }) => Promise<unknown>) => f({ getOrderBookEnvelope: async () => ({ status: true, data: book }) })) };
      const svc = new PlanSchedulerService(repo as unknown as TradePlanRepository, store, shadow, null, null, null, null, null, {} as never, () => 1, sessions as never);
      await svc.pass(ist('11:00:20'));
      expect(spy).toHaveBeenCalledTimes(1);
      const deps = spy.mock.calls[0][0] as { orderBook?: (u: string) => Promise<unknown> };
      expect(typeof deps.orderBook).toBe('function');
      await deps.orderBook!('u1');
      expect(sessions.withOwnerSession).toHaveBeenCalledWith('u1', expect.any(Function));
    } finally {
      spy.mockRestore();
    }
  });
});
