import type { Bar15, NewPlanEvent, NewPlanLeg, PlanBody, PlanPatch, TradePlanRow, WaitFor } from '../domain/plan.types';
import { BAR_MS } from '../domain/plan.types';
import type { PlanEventRow, TradePlanRepository } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { PLAN_AGENT_KIND } from './plan-look.service';
import { PLAN_SCHEDULER_KIND, PLAN_SCHEDULER_SUBJECT, PlanRecoveryService, SILENT_AFTER_MS } from './plan-recovery.service';
import { PlanStore } from './plan-store.service';

/** IST wall clock on 2026-12-02 (a Wednesday) → instant. */
const ist = (hm: string, ymd = '2026-12-02') => new Date(`${ymd}T${hm}:00+05:30`);
const off = parseTradePlansConfig({});
const shadow = parseTradePlansConfig({ TRADE_PLANS: 'shadow' });
const on = parseTradePlansConfig({ TRADE_PLANS: 'on' });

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
    expiresAt: ist('15:30').toISOString(),
    source: 'CODE',
    ...over,
  };
}

function plan(over: Partial<TradePlanRow> = {}): TradePlanRow {
  return {
    id: 'p1',
    userId: 'u1',
    underlying: 'NIFTY',
    direction: 'LONG',
    setup: 'DEFAULT',
    status: 'WATCHING',
    ownerAgent: 'trade-agent:p1',
    trackerId: null,
    createdBy: 'test',
    mode: 'shadow',
    body: body(),
    currentSl: 25800,
    currentTargets: [26100],
    lotsOpen: 0,
    lotsMax: 1,
    reEntriesUsed: 0,
    version: 3,
    validUntil: ist('15:30'),
    lastLookAt: null,
    nextLookAt: null,
    createdAt: ist('09:20'),
    updatedAt: ist('09:20'),
    ...over,
  };
}

type Leg = NewPlanLeg & { id: string; closedAt: Date | null; exitPrice?: number; pnl?: number; charges?: number };

class FakeRepo {
  plans = new Map<string, TradePlanRow>();
  evs: Array<NewPlanEvent & { id: string }> = [];
  legs: Leg[] = [];
  bars: Bar15[] = [];
  beats: Array<{ kind: string; subjectId: string; status: string; error?: string | null }> = [];
  instances = new Map<string, { kind: string; subjectId: string; status: string; heartbeatAt: Date; lastError: string | null }>();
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
  async updateWithEvents(id: string, v: number, patch: PlanPatch, evs: NewPlanEvent[]) {
    this.calls++;
    const p = this.plans.get(id);
    if (!p || p.version !== v) return null;
    const next = { ...p, ...patch, version: v + 1 } as TradePlanRow;
    this.plans.set(id, next);
    for (const e of evs) this.evs.push({ ...e, id: `e${this.evs.length + 1}` });
    return clone(next);
  }
  async appendEvent(e: NewPlanEvent) {
    this.calls++;
    const id = `e${this.evs.length + 1}`;
    this.evs.push({ ...e, id });
    return id;
  }
  /** Newest first (as the real repository). */
  async events(planId: string, _n: number) {
    this.calls++;
    return this.evs.filter((e) => e.planId === planId).slice().reverse().map((e) => ({ ...e }));
  }
  async lastActuation(planId: string, effect: string): Promise<PlanEventRow | null> {
    this.calls++;
    const rows = this.evs
      .filter((e) => e.planId === planId && e.kind === 'REPORT' && (e.payload as { actuation?: { effect?: string } }).actuation?.effect === effect)
      .sort((a, b) => b.at.getTime() - a.at.getTime());
    return rows[0] ? (rows[0] as unknown as PlanEventRow) : null;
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
  async closed15mBars(_x: string, _t: string, _from: Date, now: Date) {
    this.calls++;
    return this.bars.filter((b) => b.ts + BAR_MS <= now.getTime());
  }
  async heartbeat(kind: string, subjectId: string, status: string, error?: string | null) {
    this.calls++;
    this.beats.push({ kind, subjectId, status, error });
    const k = `${kind}|${subjectId}`;
    const prev = this.instances.get(k);
    this.instances.set(k, { kind, subjectId, status, heartbeatAt: this.clock, lastError: error === undefined ? prev?.lastError ?? null : error });
  }
  async instance(kind: string, subjectId: string) {
    this.calls++;
    return this.instances.get(`${kind}|${subjectId}`) ?? null;
  }
  /** The heartbeat writer's clock (the real repo stamps new Date()). */
  clock = new Date(0);
}
const clone = (p: TradePlanRow): TradePlanRow => ({ ...p, body: JSON.parse(JSON.stringify(p.body)) });

function world(cfg: TradePlansConfig = shadow) {
  const repo = new FakeRepo();
  const trackers = new Map<string, Record<string, unknown>>();
  const orders: Array<Record<string, unknown>> = [];
  const exits: Array<Record<string, unknown>> = [];
  const reads: string[] = [];
  const prisma = {
    tradeTracker: {
      findUnique: jest.fn(async (a: { where: { id: string } }) => {
        reads.push('tradeTracker');
        return trackers.get(a.where.id) ?? null;
      }),
    },
    signalOrder: {
      findFirst: jest.fn(async (a: { where: { planId: string } }) => {
        reads.push('signalOrder');
        const rows = orders.filter((o) => o.planId === a.where.planId).sort((x, y) => (y.createdAt as Date).getTime() - (x.createdAt as Date).getTime());
        return rows[0] ?? null;
      }),
    },
    aiExitExecution: {
      findMany: jest.fn(async (a: { where: { trackerId: string } }) => {
        reads.push('aiExitExecution');
        return exits.filter((e) => e.trackerId === a.where.trackerId);
      }),
    },
    tradePlanEvent: {
      findMany: jest.fn(async () => {
        reads.push('tradePlanEvent');
        return repo.evs
          .filter((e) => e.kind === 'REPORT' && (e.payload as { actuation?: { effect?: string } }).actuation?.effect === 'EXIT')
          .map((e) => ({ planId: e.planId }));
      }),
    },
  };
  const looks = { look: jest.fn(async () => ({ status: 'APPLIED' as const, detail: 'ok' })) };
  const actuator = { act: jest.fn(async () => ({ status: 'DONE' as const, detail: 'asked the trade agent to exit' })) };
  const alerts: Array<{ key: string; text: string }> = [];
  const alert = jest.fn(async (key: string, text: string) => {
    alerts.push({ key, text });
    return true;
  });
  const build = (c: TradePlansConfig = cfg) => {
    const store = new PlanStore(repo as unknown as TradePlanRepository, c);
    return new PlanRecoveryService(repo as unknown as TradePlanRepository, store, c, prisma as never, looks, actuator, alert);
  };
  return { repo, trackers, orders, exits, reads, prisma, looks, actuator, alerts, alert, build };
}

const bar = (hm: string, close: number, over: Partial<Bar15> = {}): Bar15 => {
  const ts = ist(hm).getTime();
  return { ts, open: close - 5, high: close + 10, low: close - 10, close, ...over };
};

function wait(over: Partial<WaitFor> = {}): WaitFor {
  return {
    id: 'w:p1:a',
    condition: { kind: 'CLOSE_ABOVE', level: 25900, closes: 1 },
    then: 'RE_ENTER',
    setAt: ist('12:46').toISOString(),
    setBarTs: ist('12:30').getTime(),
    expiresAt: ist('15:00').toISOString(),
    reason: 'break of 25900',
    ...over,
  };
}

describe('PlanRecoveryService.recover', () => {
  it('deploy recovery re-arms a WATCHING plan: nextLookAt = next 15m close, agent RUNNING', async () => {
    const w = world();
    w.repo.add(plan());
    const now = new Date(ist('13:46').getTime() + 10_000);
    const r = await w.build().recover(now);
    expect(r.rearmed).toBe(1);
    expect(w.repo.plans.get('p1')!.nextLookAt).toEqual(ist('14:00'));
    expect(w.repo.beats).toContainEqual(expect.objectContaining({ kind: PLAN_AGENT_KIND, subjectId: 'p1', status: 'RUNNING' }));
    expect(w.looks.look).not.toHaveBeenCalled();
  });

  it('wait met at 13:00 while down, last closed bar 13:30 → WAIT_MET_STALE + look, reenter never asked', async () => {
    const w = world();
    w.repo.add(plan({ body: body({ waitFor: wait() }) }));
    w.repo.bars = [bar('12:30', 25850), bar('12:45', 25860), bar('13:00', 25950), bar('13:15', 25960), bar('13:30', 25940)];
    const now = ist('13:46');
    const r = await w.build().recover(now);
    expect(r.stale).toBe(1);
    const ev = w.repo.evs.find((e) => e.kind === 'WAIT_MET_STALE');
    expect(ev).toBeDefined();
    expect(ev!.payload).toEqual(expect.objectContaining({ waitId: 'w:p1:a', then: 'RE_ENTER', metBarTs: ist('13:00').getTime(), lastClosedBarTs: ist('13:30').getTime() }));
    // The wait is consumed in the same write: no later pass can act on it at the stale price.
    expect(w.repo.plans.get('p1')!.body.waitFor).toBeNull();
    expect(w.repo.plans.get('p1')!.status).toBe('WATCHING');
    expect(w.looks.look).toHaveBeenCalledWith('p1', 'WAIT_MET_STALE', now);
    expect(w.actuator.act).not.toHaveBeenCalled();
    expect(w.repo.evs.some((e) => e.kind === 'WAIT_MET')).toBe(false);
  });

  it('a wait met on the bar that closed seconds ago is left to the scheduler pass (fresh price)', async () => {
    const w = world();
    w.repo.add(plan({ body: body({ waitFor: wait() }) }));
    w.repo.bars = [bar('12:45', 25860), bar('13:00', 25950)];
    const now = new Date(ist('13:15').getTime() + 10_000); // the 13:00 bar closed 10 s ago; the cron fires at +20 s
    const r = await w.build().recover(now);
    expect(r.stale).toBe(0);
    expect(w.repo.plans.get('p1')!.body.waitFor?.id).toBe('w:p1:a');
    expect(w.looks.look).not.toHaveBeenCalled();
  });

  it('a wait met on the last closed bar whose scheduler pass was missed is stale too', async () => {
    const w = world();
    w.repo.add(plan({ body: body({ waitFor: wait() }) }));
    w.repo.bars = [bar('12:45', 25860), bar('13:00', 25950)];
    const now = ist('13:20'); // 13:00 bar closed 13:15; its 13:15:20 pass happened while the app was down
    const r = await w.build().recover(now);
    expect(r.stale).toBe(1);
    expect(w.looks.look).toHaveBeenCalledWith('p1', 'WAIT_MET_STALE', now);
  });

  it('a wait the scheduler already acted on (WAIT_MET event for its id) is not touched', async () => {
    const w = world();
    w.repo.add(plan({ body: body({ waitFor: wait() }) }));
    w.repo.evs.push({ id: 'e0', planId: 'p1', at: ist('13:15'), actor: 'code', kind: 'WAIT_MET', payload: { waitId: 'w:p1:a' }, barTs: ist('13:00').getTime(), version: 3 });
    w.repo.bars = [bar('12:45', 25860), bar('13:00', 25950), bar('13:15', 25960), bar('13:30', 25940)];
    const r = await w.build().recover(ist('13:46'));
    expect(r.stale).toBe(0);
    expect(w.repo.evs.some((e) => e.kind === 'WAIT_MET_STALE')).toBe(false);
  });

  it('a wait not met stays armed', async () => {
    const w = world();
    w.repo.add(plan({ body: body({ waitFor: wait() }) }));
    w.repo.bars = [bar('12:45', 25860), bar('13:00', 25870), bar('13:15', 25880)];
    const r = await w.build().recover(ist('13:46'));
    expect(r.stale).toBe(0);
    expect(w.repo.plans.get('p1')!.body.waitFor?.id).toBe('w:p1:a');
  });

  it('IN_TRADE plan whose tracker closed during downtime with no app exit → WATCHING (owner exit), legs closed', async () => {
    const w = world();
    w.repo.add(plan({ status: 'IN_TRADE', trackerId: 'tr1', lotsOpen: 1, mode: 'live' }));
    w.repo.legs.push({
      id: 'leg1', planId: 'p1', kind: 'ENTRY', mode: 'LIVE', signalOrderId: 'o1', trackerId: 'tr1', exchange: 'NFO', token: '43210',
      tradingsymbol: 'NIFTY02DEC2526000CE', lots: 1, qty: 75, price: 120, underlyingPrice: 25900, at: ist('10:00'), decidedBy: 'code', closedAt: null,
    });
    w.trackers.set('tr1', { id: 'tr1', status: 'CLOSED', exitPrice: 140, lastLtp: 139, entryPrice: 120, entryTime: ist('10:00'), qty: 75, exchange: 'NFO', token: '43210', symbol: 'NIFTY02DEC2526000CE' });
    const now = ist('13:46');
    const r = await w.build().recover(now);
    expect(r.reconciled).toBe(1);
    const p = w.repo.plans.get('p1')!;
    expect(p.status).toBe('WATCHING');
    expect(p.lotsOpen).toBe(0);
    expect(w.repo.evs.find((e) => e.kind === 'STATUS')!.payload).toEqual(expect.objectContaining({ from: 'IN_TRADE', to: 'WATCHING', cause: 'OWNER_EXIT', price: 140 }));
    expect(w.repo.legs.find((l) => l.id === 'leg1')).toEqual(expect.objectContaining({ exitPrice: 140, pnl: 1500 }));
    expect(w.repo.legs.find((l) => l.kind === 'EXIT')).toEqual(expect.objectContaining({ mode: 'OWNER', decidedBy: 'owner', qty: 75, price: 140 }));
  });

  it('IN_TRADE plan whose tracker was closed by the app exit → APP_EXIT, no owner leg', async () => {
    const w = world();
    w.repo.add(plan({ status: 'IN_TRADE', trackerId: 'tr1', lotsOpen: 1, mode: 'live' }));
    w.trackers.set('tr1', { id: 'tr1', status: 'CLOSED', exitPrice: 110, lastLtp: 110, entryPrice: 120, entryTime: ist('10:00'), qty: 75, exchange: 'NFO', token: '43210', symbol: 'X' });
    w.exits.push({ trackerId: 'tr1', status: 'FILLED', mode: 'live', reason: null, brokerOrderId: 'b1', createdAt: ist('12:00') });
    await w.build().recover(ist('13:46'));
    expect(w.repo.plans.get('p1')!.status).toBe('WATCHING');
    expect(w.repo.evs.find((e) => e.kind === 'STATUS')!.payload).toEqual(expect.objectContaining({ cause: 'APP_EXIT' }));
    expect(w.repo.legs.some((l) => l.kind === 'EXIT')).toBe(false);
  });

  it('IN_TRADE with an OPEN or unreadable tracker is not reconciled', async () => {
    const w = world();
    w.repo.add(plan({ status: 'IN_TRADE', trackerId: 'tr1', lotsOpen: 1 }));
    w.repo.add(plan({ id: 'p2', status: 'IN_TRADE', trackerId: 'tr-missing', lotsOpen: 1 }));
    w.trackers.set('tr1', { id: 'tr1', status: 'OPEN', exitPrice: null, lastLtp: 130, entryPrice: 120, entryTime: ist('10:00'), qty: 75 });
    const r = await w.build().recover(ist('13:46'));
    expect(r.reconciled).toBe(0);
    expect(w.repo.plans.get('p1')!.status).toBe('IN_TRADE');
    expect(w.repo.plans.get('p2')!.status).toBe('IN_TRADE');
  });

  it('ENTRY_PENDING with a REJECTED order → WATCHING; the event is not an exit (lastExitAt unchanged)', async () => {
    const w = world();
    w.repo.add(plan({ status: 'ENTRY_PENDING' }));
    w.orders.push({ id: 'o9', planId: 'p1', planIntent: 'REENTRY', status: 'REJECTED', fillQty: null, createdAt: ist('13:05') });
    const r = await w.build().recover(ist('13:46'));
    expect(r.reconciled).toBe(1);
    expect(w.repo.plans.get('p1')!.status).toBe('WATCHING');
    const ev = w.repo.evs.find((e) => e.kind === 'STATUS')!;
    expect(ev.payload).toEqual(expect.objectContaining({ from: 'ENTRY_PENDING', status: 'WATCHING', cause: 'ENTRY_ORDER_REJECTED', orderId: 'o9' }));
    expect(ev.payload).not.toHaveProperty('to');
  });

  it('ENTRY_PENDING with a working (PLACED) order stays pending', async () => {
    const w = world();
    w.repo.add(plan({ status: 'ENTRY_PENDING' }));
    w.orders.push({ id: 'o9', planId: 'p1', planIntent: 'REENTRY', status: 'PLACED', fillQty: null, createdAt: ist('13:05') });
    const r = await w.build().recover(ist('13:46'));
    expect(r.reconciled).toBe(0);
    expect(w.repo.plans.get('p1')!.status).toBe('ENTRY_PENDING');
  });

  it('STOOD_ASIDE released on untilAt alone (time-only stand-aside) → WATCHING + look', async () => {
    const w = world();
    w.repo.add(plan({ status: 'STOOD_ASIDE', body: body({ standAside: { until: null, untilAt: ist('13:30').toISOString(), reason: 'event risk' } }) }));
    const now = ist('13:46');
    const r = await w.build().recover(now);
    expect(r.reconciled).toBe(1);
    const p = w.repo.plans.get('p1')!;
    expect(p.status).toBe('WATCHING');
    expect(p.body.standAside).toBeNull();
    expect(w.repo.evs.find((e) => e.kind === 'STATUS')!.payload).toEqual(expect.objectContaining({ from: 'STOOD_ASIDE', status: 'WATCHING', cause: 'STAND_ASIDE_TIME' }));
    expect(w.looks.look).toHaveBeenCalledWith('p1', 'RECOVERY', now);
  });

  it('STOOD_ASIDE released when its condition was met on a downtime bar', async () => {
    const w = world();
    w.repo.add(plan({ status: 'STOOD_ASIDE', body: body({ standAside: { until: { kind: 'CLOSE_BELOW', level: 25800, closes: 1 }, untilAt: null, reason: 'too high' } }) }));
    w.repo.evs.push({ id: 'e0', planId: 'p1', at: ist('12:46'), actor: 'trade-agent', kind: 'STAND_ASIDE', payload: {}, barTs: ist('12:30').getTime(), version: 2 });
    w.repo.bars = [bar('12:30', 25790), bar('12:45', 25850), bar('13:00', 25790)];
    await w.build().recover(ist('13:46'));
    expect(w.repo.plans.get('p1')!.status).toBe('WATCHING');
    expect(w.repo.evs.find((e) => e.kind === 'STATUS')!.payload).toEqual(expect.objectContaining({ cause: 'STAND_ASIDE_CONDITION' }));
  });

  it('STOOD_ASIDE with a future untilAt and an unmet condition stays', async () => {
    const w = world();
    w.repo.add(plan({ status: 'STOOD_ASIDE', body: body({ standAside: { until: null, untilAt: ist('14:30').toISOString(), reason: 'x' } }) }));
    const r = await w.build().recover(ist('13:46'));
    expect(r.reconciled).toBe(0);
    expect(w.repo.plans.get('p1')!.status).toBe('STOOD_ASIDE');
  });

  it('exit retry survives restart: a DONE plan whose newest EXIT actuation FAILED while its tracker is OPEN is handed over again', async () => {
    const w = world(on);
    w.repo.add(plan({ status: 'DONE', trackerId: 'tr1', mode: 'live' }));
    w.repo.evs.push({
      id: 'e0', planId: 'p1', at: ist('13:10'), actor: 'code', kind: 'REPORT',
      payload: { text: 'EXIT FAILED', actuation: { effect: 'EXIT', status: 'FAILED', detail: 'EXIT_AUTHORITY_OFF', decisionId: 'd7', retry: true } }, barTs: null, version: 4,
    });
    w.trackers.set('tr1', { id: 'tr1', status: 'OPEN', exitPrice: null, lastLtp: 100, entryPrice: 120, entryTime: ist('10:00'), qty: 75 });
    const now = ist('13:46');
    await w.build().recover(now);
    expect(w.actuator.act).toHaveBeenCalledTimes(1);
    expect(w.actuator.act).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), { kind: 'EXIT' }, expect.objectContaining({ now, decisionId: 'd7' }));
    const done = w.repo.evs.filter((e) => e.kind === 'REPORT').at(-1)!;
    expect(done.payload).toEqual(expect.objectContaining({ actuation: expect.objectContaining({ effect: 'EXIT', status: 'DONE', retry: false }) }));
    // The newest actuation is now DONE: a second sweep does nothing.
    await w.build().recover(now);
    expect(w.actuator.act).toHaveBeenCalledTimes(1);
  });

  it('a WATCHING plan with a FAILED exit also gets the retry; a CLOSED tracker or shadow mode does not', async () => {
    const w = world(on);
    w.repo.add(plan({ status: 'WATCHING', trackerId: 'tr1', mode: 'live' }));
    w.repo.add(plan({ id: 'p2', status: 'DONE', trackerId: 'tr2', mode: 'live' }));
    for (const id of ['p1', 'p2']) {
      w.repo.evs.push({
        id: `x${id}`, planId: id, at: ist('13:10'), actor: 'code', kind: 'REPORT',
        payload: { actuation: { effect: 'EXIT', status: 'FAILED', detail: 'x', decisionId: null, retry: true } }, barTs: null, version: 4,
      });
    }
    w.trackers.set('tr1', { id: 'tr1', status: 'OPEN' });
    w.trackers.set('tr2', { id: 'tr2', status: 'CLOSED' });
    await w.build().recover(ist('13:46'));
    expect(w.actuator.act).toHaveBeenCalledTimes(1);
    expect(w.actuator.act).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), { kind: 'EXIT' }, expect.anything());

    const s = world(shadow);
    s.repo.add(plan({ status: 'DONE', trackerId: 'tr1', mode: 'live' }));
    s.repo.evs.push({ id: 'x', planId: 'p1', at: ist('13:10'), actor: 'code', kind: 'REPORT', payload: { actuation: { effect: 'EXIT', status: 'FAILED', retry: true } }, barTs: null, version: 4 });
    s.trackers.set('tr1', { id: 'tr1', status: 'OPEN' });
    await s.build().recover(ist('13:46'));
    expect(s.actuator.act).not.toHaveBeenCalled();
  });

  it('a FAILED exit is not retried onto a NEWER position (an entry leg opened after the failure)', async () => {
    const w = world(on);
    w.repo.add(plan({ status: 'IN_TRADE', trackerId: 'tr1', mode: 'live', lotsOpen: 1 }));
    w.repo.evs.push({ id: 'x', planId: 'p1', at: ist('11:00'), actor: 'code', kind: 'REPORT', payload: { actuation: { effect: 'EXIT', status: 'FAILED', retry: true } }, barTs: null, version: 4 });
    w.repo.legs.push({ id: 'leg1', planId: 'p1', kind: 'REENTRY', mode: 'LIVE', signalOrderId: 'o2', trackerId: 'tr1', exchange: 'NFO', token: '1', tradingsymbol: 'X', lots: 1, qty: 75, price: 100, underlyingPrice: 25900, at: ist('12:00'), decidedBy: 'code', closedAt: null });
    w.trackers.set('tr1', { id: 'tr1', status: 'OPEN' });
    await w.build().recover(ist('13:46'));
    expect(w.actuator.act).not.toHaveBeenCalled();
  });

  it('TRADE_PLANS off → zeros and no reads at all', async () => {
    const w = world(off);
    w.repo.add(plan({ body: body({ waitFor: wait() }) }));
    const r = await w.build().recover(ist('13:46'));
    expect(r).toEqual({ rearmed: 0, reconciled: 0, stale: 0 });
    expect(w.repo.calls).toBe(0);
    expect(w.reads).toEqual([]);
    expect(await w.build().silentCheck(ist('13:46'))).toBe(0);
    expect(w.repo.calls).toBe(0);
    expect(w.alert).not.toHaveBeenCalled();
  });

  it('TRADE_PLANS unset / no config wired → boot hook starts nothing and reads nothing', async () => {
    const w = world(off);
    w.repo.add(plan());
    const svc = new PlanRecoveryService(w.repo as unknown as TradePlanRepository, new PlanStore(w.repo as unknown as TradePlanRepository), undefined, w.prisma as never);
    const spy = jest.spyOn(global, 'setInterval');
    svc.onApplicationBootstrap();
    await new Promise((r) => setImmediate(r));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(await svc.recover(ist('13:46'))).toEqual({ rearmed: 0, reconciled: 0, stale: 0 });
    expect(w.repo.calls).toBe(0);
    expect(w.reads).toEqual([]);
    svc.onModuleDestroy();
  });
});

describe('PlanRecoveryService.silentCheck', () => {
  /** A scheduler that ran a minute ago (isolates the per-plan alarm). */
  const schedulerFresh = (w: ReturnType<typeof world>, at: Date) =>
    w.repo.instances.set(`${PLAN_SCHEDULER_KIND}|${PLAN_SCHEDULER_SUBJECT}`, { kind: PLAN_SCHEDULER_KIND, subjectId: PLAN_SCHEDULER_SUBJECT, status: 'OK', heartbeatAt: new Date(at.getTime() - 60_000), lastError: null });

  it('plan last look 31 min ago in NSE hours → one alert (deduped per streak), agent FAILED, STATUS event', async () => {
    const w = world();
    const now = ist('13:46');
    w.repo.add(plan({ lastLookAt: new Date(now.getTime() - 31 * 60_000) }));
    w.repo.instances.set(`${PLAN_SCHEDULER_KIND}|${PLAN_SCHEDULER_SUBJECT}`, { kind: PLAN_SCHEDULER_KIND, subjectId: PLAN_SCHEDULER_SUBJECT, status: 'OK', heartbeatAt: new Date(now.getTime() - 60_000), lastError: null });
    w.repo.clock = now;
    const svc = w.build();
    expect(await svc.silentCheck(now)).toBe(1);
    expect(await svc.silentCheck(new Date(now.getTime() + 5 * 60_000))).toBe(0);
    // A new process (deploy) does not re-alert the same streak: the FAILED marker is in the DB.
    expect(await w.build().silentCheck(new Date(now.getTime() + 10 * 60_000))).toBe(0);
    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0].key).toBe('plan-silent:p1');
    expect(w.repo.beats).toContainEqual(expect.objectContaining({ kind: PLAN_AGENT_KIND, subjectId: 'p1', status: 'FAILED' }));
    const ev = w.repo.evs.find((e) => e.kind === 'STATUS')!;
    expect(ev.payload).toEqual(expect.objectContaining({ cause: 'SILENT_AGENT', status: 'WATCHING' }));
    expect(ev.payload).not.toHaveProperty('to');
  });

  it('a new streak (the plan looked again, then went quiet) alerts again', async () => {
    const w = world();
    const t0 = ist('11:00');
    w.repo.add(plan({ lastLookAt: new Date(t0.getTime() - 31 * 60_000) }));
    schedulerFresh(w, ist('11:50'));
    w.repo.clock = t0;
    const svc = w.build();
    expect(await svc.silentCheck(t0)).toBe(1);
    const p = w.repo.plans.get('p1')!;
    w.repo.plans.set('p1', { ...p, lastLookAt: ist('11:15') });
    const t1 = ist('11:50');
    w.repo.clock = t1;
    expect(await svc.silentCheck(t1)).toBe(1);
    expect(w.alerts).toHaveLength(2);
  });

  it('20 min since the last look → none', async () => {
    const w = world();
    const now = ist('13:46');
    w.repo.add(plan({ lastLookAt: new Date(now.getTime() - 20 * 60_000) }));
    schedulerFresh(w, now);
    expect(SILENT_AFTER_MS).toBe(2 * BAR_MS);
    expect(await w.build().silentCheck(now)).toBe(0);
    expect(w.alerts).toHaveLength(0);
  });

  it('after the venue closed → none (and no DB read once every venue is shut)', async () => {
    const w = world();
    const now = ist('15:50');
    w.repo.add(plan({ lastLookAt: ist('14:00') }));
    expect(await w.build().silentCheck(now)).toBe(0);
    expect(w.alerts).toHaveLength(0);
    const calls = w.repo.calls;
    expect(await w.build().silentCheck(ist('23:45'))).toBe(0);
    expect(w.repo.calls).toBe(calls);
    expect(w.alerts).toHaveLength(0);
  });

  it('an NSE plan at 20:00 IST is not silent; an MCX plan is checked', async () => {
    const w = world();
    const now = ist('20:00');
    w.repo.add(plan({ lastLookAt: ist('15:00') }));
    w.repo.add(plan({ id: 'p2', underlying: 'CRUDEOIL', lastLookAt: ist('19:00'), body: body({ underlyingRef: { exchange: 'MCX', token: '9', symbol: 'CRUDEOIL' }, contract: null }) }));
    w.repo.instances.set(`${PLAN_SCHEDULER_KIND}|${PLAN_SCHEDULER_SUBJECT}`, { kind: PLAN_SCHEDULER_KIND, subjectId: PLAN_SCHEDULER_SUBJECT, status: 'OK', heartbeatAt: ist('19:59'), lastError: null });
    expect(await w.build().silentCheck(now)).toBe(1);
    expect(w.alerts.map((a) => a.key)).toEqual(['plan-silent:p2']);
  });

  it('the venue opened 10 min ago: yesterday\'s last look is not silence yet', async () => {
    const w = world();
    const now = ist('09:25');
    w.repo.add(plan({ lastLookAt: ist('15:20', '2026-12-01') }));
    expect(await w.build().silentCheck(now)).toBe(0);
  });

  it('scheduler heartbeat 36 min old during MCX hours → plan-scheduler-silent alert', async () => {
    const w = world();
    const now = ist('20:00');
    w.repo.add(plan({ id: 'p2', underlying: 'CRUDEOIL', lastLookAt: ist('19:50'), body: body({ underlyingRef: { exchange: 'MCX', token: '9', symbol: 'CRUDEOIL' }, contract: null }) }));
    w.repo.instances.set(`${PLAN_SCHEDULER_KIND}|${PLAN_SCHEDULER_SUBJECT}`, { kind: PLAN_SCHEDULER_KIND, subjectId: PLAN_SCHEDULER_SUBJECT, status: 'OK', heartbeatAt: new Date(now.getTime() - 36 * 60_000), lastError: null });
    await w.build().silentCheck(now);
    expect(w.alerts.map((a) => a.key)).toEqual(['plan-scheduler-silent']);
  });

  it('scheduler heartbeat 30 min old → no scheduler alert', async () => {
    const w = world();
    const now = ist('20:00');
    w.repo.add(plan({ id: 'p2', underlying: 'CRUDEOIL', lastLookAt: ist('19:50'), body: body({ underlyingRef: { exchange: 'MCX', token: '9', symbol: 'CRUDEOIL' }, contract: null }) }));
    w.repo.instances.set(`${PLAN_SCHEDULER_KIND}|${PLAN_SCHEDULER_SUBJECT}`, { kind: PLAN_SCHEDULER_KIND, subjectId: PLAN_SCHEDULER_SUBJECT, status: 'OK', heartbeatAt: new Date(now.getTime() - 30 * 60_000), lastError: null });
    await w.build().silentCheck(now);
    expect(w.alerts).toHaveLength(0);
  });
});
