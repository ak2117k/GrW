import type { Bar1m } from '../../entry-engine/domain/entry-decision';
import { BAR_MS, type Bar15, type NewPlanDecision, type NewPlanEvent, type PlanBody, type PlanDecision, type PlanPatch, type PlanReply, type TradePlanRow } from '../domain/plan.types';
import type { PlanEventRow, TradePlanRepository } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import type { PlanActuator } from './plan-actuator.service';
import type { PlanAgentLlmService, PlanAgentResult } from './plan-agent-llm.service';
import { NOT_CONTINUATION, PLAN_AGENT_KIND, PlanLookService } from './plan-look.service';
import { PlanStore } from './plan-store.service';

const BAR = Date.UTC(2026, 11, 1, 7, 15); // 12:45 IST bar open
const NOW = new Date(BAR + BAR_MS + 20_000); // 13:00:20 IST
const SHADOW = parseTradePlansConfig({ TRADE_PLANS: 'shadow' });
const SHADOW_REENTRY = parseTradePlansConfig({ TRADE_PLANS: 'shadow', TRADE_PLAN_REENTRY: 'paper' });
const CONTRACT = { exchange: 'NFO', token: '45678', tradingsymbol: 'NIFTY02DEC2625900CE', lotSize: 75, tick: 0.05, kind: 'CE' as const, expiry: '2026-12-02' };

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'TREND_PULLBACK',
  underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
  contract: CONTRACT,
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

const seed = (over: Partial<TradePlanRow> = {}, b: Partial<PlanBody> = {}): TradePlanRow => ({
  id: 'p1',
  userId: 'u1',
  underlying: 'NIFTY',
  direction: 'LONG',
  setup: 'TREND_PULLBACK',
  status: 'IN_TRADE',
  ownerAgent: 'trade-agent',
  trackerId: 't1',
  createdBy: 'test',
  mode: 'shadow',
  body: body(b),
  currentSl: 25850,
  currentTargets: [26050],
  lotsOpen: 1,
  lotsMax: 2,
  reEntriesUsed: 0,
  version: 3,
  validUntil: new Date('2026-12-01T10:00:00.000Z'),
  lastLookAt: null,
  nextLookAt: null,
  createdAt: new Date(BAR - 20 * BAR_MS),
  updatedAt: new Date(BAR - BAR_MS),
  ...over,
});

/** 20 closed 15m bars ending with the 12:45 bar; closes +10 a bar up to 25930, range 20 (N15 ≈ 20). */
const BARS: Bar15[] = Array.from({ length: 20 }, (_, k) => {
  const c = 25740 + k * 10;
  return { ts: BAR - (19 - k) * BAR_MS, open: c - 5, high: c + 10, low: c - 10, close: c };
});

const clone = (p: TradePlanRow): TradePlanRow => JSON.parse(JSON.stringify(p), (k, v) => (['validUntil', 'createdAt', 'updatedAt'].includes(k) && v ? new Date(v) : v));

function fakeRepo(start: TradePlanRow, events: PlanEventRow[] = []) {
  let plan = clone(start);
  const decisions: NewPlanDecision[] = [];
  let n = 0;
  const write = (v: number, patch: PlanPatch) => {
    if (v !== plan.version) return null;
    plan = { ...plan, ...JSON.parse(JSON.stringify(patch)), version: v + 1 };
    return clone(plan);
  };
  const repo = {
    state: () => plan,
    decisions,
    eventLog: events,
    byId: jest.fn(async () => clone(plan)),
    update: jest.fn(async (_id: string, v: number, patch: PlanPatch) => write(v, patch)),
    updateWithEvents: jest.fn(async (_id: string, v: number, patch: PlanPatch, evs: NewPlanEvent[]) => {
      const out = write(v, patch);
      if (out) for (const e of evs) events.unshift({ ...e, id: `e${++n}` } as PlanEventRow);
      return out;
    }),
    appendEvent: jest.fn(async (e: NewPlanEvent) => {
      events.unshift({ ...e, id: `e${++n}` } as PlanEventRow);
      return `e${n}`;
    }),
    // the packet's slice: the newest 12 only (dedicated queries below read the whole ledger)
    events: jest.fn(async () => events.slice(0, 12)),
    lastExitAt: jest.fn(async () => {
      const e = events.filter((x) => x.kind === 'STATUS' && (x.payload as { to?: string }).to === 'WATCHING').sort((a, b) => b.at.getTime() - a.at.getTime())[0];
      return e ? e.at : null;
    }),
    lastActuation: jest.fn(async (_id: string, effect: string) => events.find((x) => x.kind === 'REPORT' && (x.payload as { actuation?: { effect?: string } }).actuation?.effect === effect) ?? null),
    continuationFiredSince: jest.fn(async (_id: string, since: Date) =>
      decisions.some((d) => d.action === 'RE_ENTER' && d.at.getTime() >= since.getTime() && (d.payload as { meta?: { source?: string } }).meta?.source === 'LEGACY_CONTINUATION'),
    ),
    factsOver: {} as Record<string, unknown>,
    facts: jest.fn(async (): Promise<Record<string, unknown>> => ({ reentriesToday: 0, reentryLossesToday: 0, ...repo.factsOver })),
    openLegs: jest.fn(async () => []),
    closed15mBars: jest.fn(async () => BARS),
    nearestFuture: jest.fn(async () => ({ exchange: 'NFO', token: 'F1', symbol: 'NIFTY29DEC26FUT' })),
    recordDecision: jest.fn(async (d: NewPlanDecision) => {
      decisions.push(d);
      return `d${decisions.length}`;
    }),
    heartbeat: jest.fn(async () => undefined),
    touchSchedule: jest.fn(async (_id: string, f: { lastLookAt?: Date; nextLookAt: Date | null }) => {
      plan = { ...plan, nextLookAt: f.nextLookAt, ...(f.lastLookAt !== undefined ? { lastLookAt: f.lastLookAt } : {}) };
      return true;
    }),
  };
  return repo;
}

const decision = (d: Record<string, unknown>): PlanDecision =>
  ({ reason: 'swing low at 25880 held', evidence: ['12:45 close 25930'], profitRisk: 2, barTs: BAR, ...d }) as PlanDecision;
const ok = (d: Record<string, unknown>, cancelWait: string | null = null, report = 'holding the trend'): PlanAgentResult => ({
  ok: true,
  reply: { decision: decision(d), report, cancelWait } as PlanReply,
  latencyMs: 7,
  model: 'm',
  promptVersion: 'trade-plan/3',
});

/** NSE session 1m bars (raw store) on `days` up to `until`, +0.5 a minute (the legacy rule's own input). */
function minuteBars(days: string[], until: Date, step: number, start = 25000): Bar1m[] {
  const out: Bar1m[] = [];
  let c = start;
  for (const d of days) {
    for (let m = 0; m < 375; m++) {
      const ts = new Date(`${d}T09:15:00+05:30`).getTime() + m * 60_000;
      if (ts >= until.getTime()) return out;
      c += step;
      out.push({ ts, open: c - step, high: Math.max(c, c - step) + 3, low: Math.min(c, c - step) - 3, close: c, volume: 0 });
    }
  }
  return out;
}

const BULL = { timeframes: { '15m': { available: true, verdict: 'BULLISH_CONFIRMED' }, '1h': { available: true, verdict: 'BULLISH_CONFIRMED' } } };

function make(o: {
  plan?: TradePlanRow;
  events?: PlanEventRow[];
  cfg?: TradePlansConfig;
  llm?: PlanAgentResult;
  reentry?: boolean | 'REFUSED';
  resting?: boolean | null;
  add?: boolean;
  indicators?: unknown;
  prisma?: unknown;
  ltps?: Map<string, number>;
  bars1m?: Bar1m[];
} = {}) {
  const repo = fakeRepo(o.plan ?? seed(), o.events ?? []);
  const cfg = o.cfg ?? SHADOW;
  const store = new PlanStore(repo as unknown as TradePlanRepository, cfg);
  const actuator = { act: jest.fn(async () => ({ status: 'RECORDED', detail: 'shadow: not armed' })) };
  const llm = { decide: jest.fn(async () => o.llm ?? ok({ action: 'HOLD' })) };
  const reentry = o.reentry ? { reenter: jest.fn(async () => (o.reentry === 'REFUSED' ? { status: 'REFUSED', detail: 'gate: LAST_30_MIN' } : { status: 'DONE', detail: 'paper leg' })) } : null;
  const add = o.add ? { add: jest.fn(async () => ({ status: 'DONE', detail: 'paper leg' })) } : null;
  const owner = { restingOn: jest.fn(async () => (o.resting === undefined ? false : o.resting)) };
  const market = {
    underlyingRef: jest.fn(async () => ({ exchange: 'NSE', token: '26000', symbol: 'NIFTY' })),
    ltps: jest.fn(async () => o.ltps ?? new Map([['NSE:26000', 25935]])),
    master: jest.fn(async () => null),
    isOpen: jest.fn(() => true),
    minutesToClose: jest.fn(() => 150),
  };
  const context = { marketRead: jest.fn(async () => ({ indicators: o.indicators ?? null, oiRead: null, news: null, events: null })) };
  const gateBlocks = { record: jest.fn(async () => undefined) };
  const alert = jest.fn(async () => true);
  const engineRepo = o.bars1m ? { hubBars: jest.fn(async () => o.bars1m!), tableBars: jest.fn(async () => [] as Bar1m[]) } : null;
  const svc = new PlanLookService(
    repo as unknown as TradePlanRepository,
    store,
    actuator as unknown as PlanActuator,
    llm as unknown as PlanAgentLlmService,
    cfg,
    reentry,
    add,
    owner,
    market,
    null,
    context,
    gateBlocks,
    (o.prisma ?? null) as never,
    engineRepo,
    alert,
  );
  return { svc, repo, store, actuator, llm, reentry, add, market, context, gateBlocks, alert };
}

describe('PlanLookService.look', () => {
  it('TRADE_PLANS off → SKIPPED with no I/O', async () => {
    const t = make({ cfg: parseTradePlansConfig({}) });
    expect((await t.svc.look('p1', 'BAR_CLOSE', NOW)).status).toBe('SKIPPED');
    expect(t.repo.byId).not.toHaveBeenCalled();
    expect(t.llm.decide).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled();
  });

  it('shadow MOVE_SL → decision applied, plan SL moved in the plan, actuator called (RECORDED), one Telegram', async () => {
    const t = make({ llm: ok({ action: 'MOVE_SL', underlyingSl: 25880 }) });
    const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(r.status).toBe('APPLIED');
    expect(t.repo.state().currentSl).toBe(25880);
    expect(t.repo.state().version).toBe(4);
    expect(t.actuator.act).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), { kind: 'ARM_SL', underlying: 25880 }, expect.objectContaining({ decisionId: 'd1' }));
    expect(t.repo.decisions).toHaveLength(1);
    expect(t.repo.decisions[0]).toEqual(expect.objectContaining({ action: 'MOVE_SL', applied: true, mode: 'shadow', barTs: BAR, underlyingPrice: 25935 }));
    expect(t.alert).toHaveBeenCalledTimes(1);
    expect(t.alert).toHaveBeenCalledWith(`plan:p1:${BAR}`, expect.stringMatching(/MOVE_SL[\s\S]*SL → 25880[\s\S]*profit:risk 2/));
    expect(t.repo.heartbeat).toHaveBeenCalledWith(PLAN_AGENT_KIND, 'p1', 'OK', null);
    // the packet the model saw: closed 15m bars, barTs = the last closed bar
    const packet = (t.llm.decide.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(packet.barTs).toBe(BAR);
    // the agent's report reached the plan (REPORT event)
    expect(t.repo.eventLog.some((e) => e.kind === 'REPORT' && (e.payload as { text?: string }).text === 'holding the trend')).toBe(true);
  });

  it('GOALPOST without cancelWait → decision applied false with GOALPOST_WITHOUT_REASON, plan version unchanged, no Telegram', async () => {
    const wait = { id: 'w1', condition: { kind: 'CLOSE_ABOVE' as const, level: 25950, closes: 1 as const }, then: 'LOOK' as const, setAt: 'x', setBarTs: BAR - BAR_MS, expiresAt: '2026-12-01T09:00:00.000Z', reason: 'r' };
    const t = make({
      plan: seed({}, { waitFor: wait }),
      llm: ok({ action: 'WAIT_FOR', condition: { kind: 'CLOSE_ABOVE', level: 25990, closes: 1 }, then: 'LOOK', expiresInBars: 4 }),
    });
    const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(r.status).toBe('INVALID');
    expect(t.repo.decisions[0]).toEqual(expect.objectContaining({ applied: false, applyNote: expect.stringContaining('GOALPOST_WITHOUT_REASON') }));
    expect(t.repo.state().version).toBe(3);
    expect(t.alert).not.toHaveBeenCalled();
    expect(t.gateBlocks.record).not.toHaveBeenCalled();
  });

  it("WAIT_FOR → one gate_block row source 'plan.wait'", async () => {
    const t = make({ llm: ok({ action: 'WAIT_FOR', condition: { kind: 'CLOSE_ABOVE', level: 25990, closes: 1 }, then: 'LOOK', expiresInBars: 4 }) });
    const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(r.status).toBe('APPLIED');
    expect(t.gateBlocks.record).toHaveBeenCalledTimes(1);
    expect(t.gateBlocks.record).toHaveBeenCalledWith({ source: 'plan.wait', refId: 'd1', underlying: 'NIFTY', direction: 'LONG', at: NOW, refPrice: 25935 });
  });

  it("STAND_ASIDE → one gate_block row source 'plan.stand_aside'", async () => {
    // STAND_ASIDE is for a plan out of the market (IN_TRADE → WRONG_STATUS in the store)
    const t = make({ plan: seed({ status: 'WATCHING', lotsOpen: 0 }), llm: ok({ action: 'STAND_ASIDE', until: null, untilMin: 30 }) });
    await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(t.gateBlocks.record).toHaveBeenCalledWith(expect.objectContaining({ source: 'plan.stand_aside', refId: 'd1' }));
  });

  describe('re-entry (owner re-scope 2026-12-01: the legacy continuation rule is the trigger)', () => {
    // exited at 12:05 IST; the bar closed at the exit (11:45) closed 25890; now 25930 = +2 N15
    const exited = (): PlanEventRow[] => [{ id: 'x1', planId: 'p1', at: new Date(BAR - 40 * 60_000), actor: 'code', kind: 'STATUS', payload: { from: 'IN_TRADE', to: 'WATCHING' }, barTs: null, version: 2 }];
    const watching = () => seed({ status: 'WATCHING', lotsOpen: 0 });
    const UP = minuteBars(['2026-11-26', '2026-11-27', '2026-12-01'], NOW, 0.5);
    const NEXT = new Date(NOW.getTime() + BAR_MS);

    it('TRADE_PLAN_REENTRY off → a non-applied REENTRY_OFF row, no apply, no Telegram, no port call', async () => {
      const t = make({ cfg: SHADOW, plan: watching(), events: exited(), reentry: true, indicators: BULL, bars1m: UP });
      const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
      expect(r.status).toBe('INVALID');
      expect(t.repo.decisions[0]).toEqual(expect.objectContaining({ action: 'RE_ENTER', applied: false, applyNote: expect.stringContaining('REENTRY_OFF') }));
      expect(t.repo.state()).toEqual(expect.objectContaining({ status: 'WATCHING', version: 3 }));
      expect(t.reentry!.reenter).not.toHaveBeenCalled();
      expect(t.alert).not.toHaveBeenCalled();
      expect(t.llm.decide).not.toHaveBeenCalled();
    });

    it('PLAN_REENTRY unwired → REENTRY_OFF row, no apply', async () => {
      const t = make({ cfg: SHADOW_REENTRY, plan: watching(), events: exited(), indicators: BULL, bars1m: UP });
      await t.svc.look('p1', 'BAR_CLOSE', NOW);
      expect(t.repo.decisions[0].applyNote).toContain('REENTRY_OFF');
      expect(t.repo.state().status).toBe('WATCHING');
    });

    it('the port refuses → the next bar does not re-fire (one code fire per exit); the model looks instead', async () => {
      const t = make({ cfg: SHADOW_REENTRY, plan: watching(), events: exited(), reentry: 'REFUSED', indicators: BULL, bars1m: UP });
      await t.svc.look('p1', 'BAR_CLOSE', NOW);
      expect(t.reentry!.reenter).toHaveBeenCalledTimes(1);
      // Task 22 puts a refused re-entry back to WATCHING
      Object.assign(t.repo.state(), { status: 'WATCHING' });
      await t.svc.look('p1', 'BAR_CLOSE', NEXT);
      expect(t.reentry!.reenter).toHaveBeenCalledTimes(1);
      expect(t.llm.decide).toHaveBeenCalledTimes(1);
    });

    it('losing re-entries today >= 3 → RE_ENTRY_LOSS_STOP row, no apply; re-entries today >= 6 → RE_ENTRY_DAY_CAP', async () => {
      const a = make({ cfg: SHADOW_REENTRY, plan: watching(), events: exited(), reentry: true, indicators: BULL, bars1m: UP });
      a.repo.factsOver = { reentryLossesToday: 3 };
      await a.svc.look('p1', 'BAR_CLOSE', NOW);
      expect(a.repo.decisions[0]).toEqual(expect.objectContaining({ applied: false, applyNote: expect.stringContaining('RE_ENTRY_LOSS_STOP') }));
      expect(a.reentry!.reenter).not.toHaveBeenCalled();
      expect(a.repo.state().status).toBe('WATCHING');
      const b = make({ cfg: SHADOW_REENTRY, plan: watching(), events: exited(), reentry: true, indicators: BULL, bars1m: UP });
      b.repo.factsOver = { reentriesToday: 6 };
      await b.svc.look('p1', 'BAR_CLOSE', NOW);
      expect(b.repo.decisions[0].applyNote).toContain('RE_ENTRY_DAY_CAP');
      expect(b.alert).not.toHaveBeenCalled();
    });

    it('30 REPORT events after the exit → the continuation still sees the exit (dedicated query)', async () => {
      const ev = exited();
      for (let k = 0; k < 30; k++) ev.unshift({ id: `r${k}`, planId: 'p1', at: new Date(BAR - 30 * 60_000 + k * 1000), actor: 'trade-agent', kind: 'REPORT', payload: { text: `r${k}` }, barTs: null, version: 3 });
      const t = make({ cfg: SHADOW_REENTRY, plan: watching(), events: ev, reentry: true, indicators: BULL, bars1m: UP });
      const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
      expect(r.status).toBe('APPLIED');
      expect(t.reentry!.reenter).toHaveBeenCalledWith('p1', NOW, 'WAIT_MET');
    });

    it('continuation SAME SIGNAL → code RE_ENTER, PLAN_REENTRY.reenter called, no model call', async () => {
      // legacy rule's input: 1m raw store, uptrend through 12:59 IST (exit 12:05 IST)
      const t = make({ cfg: SHADOW_REENTRY, plan: watching(), events: exited(), reentry: true, indicators: BULL, bars1m: UP });
      const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
      expect(r.status).toBe('APPLIED');
      expect(t.llm.decide).not.toHaveBeenCalled();
      expect(t.reentry!.reenter).toHaveBeenCalledWith('p1', NOW, 'WAIT_MET');
      expect(t.repo.state().status).toBe('ENTRY_PENDING');
      expect(t.repo.decisions[0]).toEqual(expect.objectContaining({ action: 'RE_ENTER', applied: true }));
      const meta = (t.repo.decisions[0].payload as { meta: { source: string; mtfTrend: { lean: string }; continuation: { trend: { lean: string } } } }).meta;
      expect(meta.source).toBe('LEGACY_CONTINUATION');
      expect(meta.continuation.trend.lean).toBe('BULLISH'); // the legacy trendReading gated it
      expect(meta.mtfTrend.lean).toBe('BULLISH'); // recorded for grading only
      expect(t.alert).toHaveBeenCalledTimes(1);
    });

    it('agent RE_ENTER without a continuation SIGNAL → NOT_CONTINUATION, PLAN_REENTRY not called', async () => {
      // the 15m read is bullish but the legacy rule's own reading is flat: no trigger (the 15m read never gates)
      const t = make({ plan: watching(), events: exited(), reentry: true, indicators: BULL, bars1m: minuteBars(['2026-11-26', '2026-11-27', '2026-12-01'], NOW, 0), llm: ok({ action: 'RE_ENTER' }) });
      const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
      expect(r.status).toBe('INVALID');
      expect(r.detail).toContain(NOT_CONTINUATION);
      expect(t.reentry!.reenter).not.toHaveBeenCalled();
      expect(t.repo.state().status).toBe('WATCHING');
    });

    it('agent WAIT_FOR then RE_ENTER (a pullback entry) → NOT_CONTINUATION', async () => {
      const t = make({ plan: watching(), events: exited(), indicators: null, llm: ok({ action: 'WAIT_FOR', condition: { kind: 'RETEST_HOLD', side: 'ABOVE', level: 25900, withinBars: 3 }, then: 'RE_ENTER', expiresInBars: 4 }) });
      expect((await t.svc.look('p1', 'BAR_CLOSE', NOW)).detail).toContain(NOT_CONTINUATION);
    });
  });

  it('ADD with no PLAN_ADD → recorded ADD_PATH_OFF, pending ADD cleared; CAP_INSIDE_NOISE only a warning', async () => {
    const t = make({ plan: seed({ currentSl: 25905 }), llm: ok({ action: 'ADD', lots: 1 }) });
    const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(r.status).toBe('APPLIED');
    expect(r.detail).toContain('ADD_PATH_OFF');
    expect(t.repo.decisions[0].applied).toBe(true);
    expect((t.repo.decisions[0].payload as { meta: { warnings: string[] } }).meta.warnings).toEqual(['CAP_INSIDE_NOISE']);
    expect((t.repo.state().body as PlanBody & { pendingAdd?: unknown }).pendingAdd ?? null).toBeNull();
  });

  it('LLM failure → NO_LOOK row and heartbeat last_error set', async () => {
    const t = make({
      llm: { ok: false, kind: 'NO_LOOK', cause: 'TIMEOUT', reason: 'no plan decision within 120 s', latencyMs: 120000, model: 'm', promptVersion: 'trade-plan/3' },
    });
    const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(r.status).toBe('NO_LOOK');
    expect(t.repo.decisions[0]).toEqual(expect.objectContaining({ action: 'NO_LOOK', applied: false, barTs: BAR }));
    expect(t.repo.heartbeat).toHaveBeenCalledWith(PLAN_AGENT_KIND, 'p1', 'NO_LOOK', expect.stringContaining('TIMEOUT'));
    expect(t.repo.state().version).toBe(3);
    expect(t.actuator.act).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled();
  });

  it('a thrown error inside the look (closed15mBars rejects) → a NO_LOOK row', async () => {
    const t = make();
    t.repo.closed15mBars.mockRejectedValueOnce(new Error('db down'));
    const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(r.status).toBe('NO_LOOK');
    expect(t.repo.decisions[0]).toEqual(expect.objectContaining({ action: 'NO_LOOK', applied: false, applyNote: expect.stringContaining('db down') }));
    expect(t.repo.heartbeat).toHaveBeenCalledWith(PLAN_AGENT_KIND, 'p1', 'NO_LOOK', expect.stringContaining('INTERNAL'));
  });

  it('second look on the same bar → no second Telegram', async () => {
    const t = make({ llm: ok({ action: 'MOVE_SL', underlyingSl: 25880 }) });
    await t.svc.look('p1', 'BAR_CLOSE', NOW);
    t.llm.decide.mockResolvedValueOnce(ok({ action: 'MOVE_SL', underlyingSl: 25890 }));
    await t.svc.look('p1', 'LEVEL_TOUCH', new Date(NOW.getTime() + 60_000));
    expect(t.repo.decisions).toHaveLength(2);
    expect(t.alert).toHaveBeenCalledTimes(1);
  });

  it('HOLD → no Telegram', async () => {
    const t = make();
    expect((await t.svc.look('p1', 'BAR_CLOSE', NOW)).status).toBe('APPLIED');
    expect(t.alert).not.toHaveBeenCalled();
  });

  it('a null underlyingRef is resolved and stored first', async () => {
    const t = make({ plan: seed({}, { underlyingRef: null }) });
    await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(t.market.underlyingRef).toHaveBeenCalledWith('NIFTY', NOW);
    expect(t.repo.updateWithEvents).toHaveBeenCalledWith('p1', 3, expect.objectContaining({ body: expect.objectContaining({ underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' } }) }), expect.any(Array));
    expect(t.repo.state().body.underlyingRef).toEqual({ exchange: 'NSE', token: '26000', symbol: 'NIFTY' });
  });

  it('NIFTY at 15:20 IST: underlyingNow is the near-future price', async () => {
    const at = new Date('2026-12-01T15:20:20+05:30');
    const t = make({ ltps: new Map([['NFO:F1', 26040]]) });
    await t.svc.look('p1', 'BAR_CLOSE', at);
    expect(t.repo.nearestFuture).toHaveBeenCalledWith('NIFTY', expect.any(Date));
    expect(t.repo.decisions[0].underlyingPrice).toBe(26040);
  });

  it('live plan whose stop is not armed at currentSl → ARM_SL retried before deciding; a refusal is reported to the plan', async () => {
    const prisma = { sentinelExitTrigger: { findFirst: jest.fn(async () => ({ op: 'BELOW', price: 25800 })) }, sentinelVerdict: { findFirst: jest.fn(async () => null) }, tradeAlarm: { findMany: jest.fn(async () => []) }, tradePlanDecision: { update: jest.fn(async () => ({})) } };
    const t = make({ cfg: parseTradePlansConfig({ TRADE_PLANS: 'on' }), plan: seed({ mode: 'live' }), prisma });
    t.actuator.act.mockResolvedValueOnce({ status: 'REFUSED', detail: 'OWNER_RESTING_ORDER: blocked' });
    await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(t.actuator.act).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), { kind: 'ARM_SL', underlying: 25850 }, expect.anything());
    expect(t.repo.eventLog.some((e) => e.kind === 'REPORT' && (e.payload as { actuation?: { effect: string; retry: boolean } }).actuation?.effect === 'ARM_SL')).toBe(true);
    expect(t.repo.decisions[0].applyNote).toContain('retry ARM_SL 25850: REFUSED');
  });

  it('live plan with an owner order resting → the ARM_SL retry is skipped with a note', async () => {
    const prisma = { sentinelExitTrigger: { findFirst: jest.fn(async () => null) }, sentinelVerdict: { findFirst: jest.fn(async () => null) }, tradeAlarm: { findMany: jest.fn(async () => []) }, tradePlanDecision: { update: jest.fn(async () => ({})) } };
    const t = make({ cfg: parseTradePlansConfig({ TRADE_PLANS: 'on' }), plan: seed({ mode: 'live' }), prisma, resting: true });
    await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(t.actuator.act).not.toHaveBeenCalled();
    expect(t.repo.decisions[0].applyNote).toContain('retry ARM_SL 25850: skipped — owner order resting');
  });

  describe('a FAILED live EXIT is retried while the tracker is still OPEN, whatever the plan status (review r2)', () => {
    const failed = (): PlanEventRow => ({ id: 'a1', planId: 'p1', at: new Date(BAR - BAR_MS), actor: 'code', kind: 'REPORT', payload: { actuation: { effect: 'EXIT', status: 'FAILED', detail: 'x', decisionId: 'd0', retry: true } }, barTs: null, version: 3 });
    const prismaWith = (status: string | null) => ({
      sentinelExitTrigger: { findFirst: jest.fn(async () => ({ op: 'BELOW', price: 25860 })) },
      sentinelVerdict: { findFirst: jest.fn(async () => null) },
      tradeAlarm: { findMany: jest.fn(async () => []) },
      tradePlanDecision: { update: jest.fn(async () => ({})) },
      tradeTracker: { findUnique: jest.fn(async () => (status ? { status } : null)) },
    });
    const on = parseTradePlansConfig({ TRADE_PLANS: 'on' });
    const watchingLive = () => seed({ mode: 'live', status: 'WATCHING', lotsOpen: 0 });

    it('plan WATCHING + FAILED exit + tracker OPEN → retried', async () => {
      const prisma = prismaWith('OPEN');
      const t = make({ cfg: on, plan: watchingLive(), events: [failed()], prisma });
      await t.svc.look('p1', 'BAR_CLOSE', NOW);
      expect(prisma.tradeTracker.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 't1' } }));
      expect(t.actuator.act).toHaveBeenCalledWith(expect.anything(), { kind: 'EXIT' }, expect.anything());
      expect(t.repo.decisions[0].applyNote).toContain('retry EXIT');
    });

    it('tracker CLOSED (or unreadable) → no retry', async () => {
      for (const status of ['CLOSED', null]) {
        const t = make({ cfg: on, plan: watchingLive(), events: [failed()], prisma: prismaWith(status) });
        await t.svc.look('p1', 'BAR_CLOSE', NOW);
        expect(t.actuator.act).not.toHaveBeenCalled();
      }
    });

    it('once an EXIT retry lands (DONE) the next look does not retry again', async () => {
      const prisma = prismaWith('OPEN');
      const t = make({ cfg: on, plan: watchingLive(), events: [failed()], prisma });
      t.actuator.act.mockResolvedValueOnce({ status: 'DONE', detail: 'SUPREME_EXIT alarm a1' });
      await t.svc.look('p1', 'BAR_CLOSE', NOW);
      await t.svc.look('p1', 'BAR_CLOSE', new Date(NOW.getTime() + BAR_MS));
      expect(t.actuator.act).toHaveBeenCalledTimes(1);
    });
  });

  it('live plan whose ARMED trigger is at/tighter than currentSl → no retry', async () => {
    const prisma = { sentinelExitTrigger: { findFirst: jest.fn(async () => ({ op: 'BELOW', price: 25860 })) }, sentinelVerdict: { findFirst: jest.fn(async () => null) }, tradeAlarm: { findMany: jest.fn(async () => []) }, tradePlanDecision: { update: jest.fn(async () => ({})) } };
    const t = make({ cfg: parseTradePlansConfig({ TRADE_PLANS: 'on' }), plan: seed({ mode: 'live' }), prisma });
    await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(t.actuator.act).not.toHaveBeenCalled();
    expect(t.alert).not.toHaveBeenCalled(); // live plan under on: no owner suggestion
  });
});

describe('PlanLookService — final fix 2 (B5, INVALID alarm, resolveRef event)', () => {
  const exited = (): PlanEventRow[] => [{ id: 'x1', planId: 'p1', at: new Date(BAR - 40 * 60_000), actor: 'code', kind: 'STATUS', payload: { from: 'IN_TRADE', to: 'WATCHING' }, barTs: null, version: 2 }];
  const watching = () => seed({ status: 'WATCHING', lotsOpen: 0 });
  const UP = minuteBars(['2026-11-26', '2026-11-27', '2026-12-01'], NOW, 0.5);

  it('B5: a committed EXIT is actuated even when recording its decision row fails (synthetic decision id)', async () => {
    const t = make({ llm: ok({ action: 'EXIT' }) });
    t.repo.recordDecision.mockRejectedValueOnce(new Error('db down'));
    const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(t.repo.state().status).not.toBe('IN_TRADE');
    expect(t.actuator.act).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), { kind: 'EXIT' }, expect.objectContaining({ decisionId: expect.stringMatching(/^unrecorded:p1:/) }));
    expect(r.status).toBe('APPLIED');
  });

  it('B5: a committed MOVE_SL is armed even when recording its decision row fails', async () => {
    const t = make({ llm: ok({ action: 'MOVE_SL', underlyingSl: 25880 }) });
    t.repo.recordDecision.mockRejectedValueOnce(new Error('db down'));
    await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(t.repo.state().currentSl).toBe(25880);
    expect(t.actuator.act).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }), { kind: 'ARM_SL', underlying: 25880 }, expect.any(Object));
  });

  it('B5: the continuation path still re-enters when its decision row fails to record', async () => {
    const t = make({ cfg: SHADOW_REENTRY, plan: watching(), events: exited(), reentry: true, indicators: BULL, bars1m: UP });
    t.repo.recordDecision.mockRejectedValueOnce(new Error('db down'));
    const r = await t.svc.look('p1', 'BAR_CLOSE', NOW);
    expect(r.status).toBe('APPLIED');
    expect(t.reentry!.reenter).toHaveBeenCalledWith('p1', NOW, 'WAIT_MET');
  });

  it('persistent INVALID looks stamp lastLookAt (the agent is alive: no silent alarm) and raise ONE separate INVALID alarm per streak', async () => {
    const wait = { id: 'w1', condition: { kind: 'CLOSE_ABOVE' as const, level: 25950, closes: 1 as const }, then: 'LOOK' as const, setAt: 'x', setBarTs: BAR - BAR_MS, expiresAt: '2026-12-01T09:00:00.000Z', reason: 'r' };
    const t = make({
      plan: seed({}, { waitFor: wait }),
      llm: ok({ action: 'WAIT_FOR', condition: { kind: 'CLOSE_ABOVE', level: 25990, closes: 1 }, then: 'LOOK', expiresInBars: 4 }),
    });
    for (let i = 0; i < 4; i++) expect((await t.svc.look('p1', 'BAR_CLOSE', new Date(NOW.getTime() + i * BAR_MS))).status).toBe('INVALID');
    expect(t.repo.state().lastLookAt).toEqual(new Date(NOW.getTime() + 3 * BAR_MS));
    expect(t.repo.state().version).toBe(3); // bookkeeping only, no version bump
    const invalid = (t.alert.mock.calls as unknown as Array<[string, string]>).filter(([k]) => k === 'plan-invalid:p1');
    expect(invalid).toHaveLength(1);
    expect(invalid[0][1]).toMatch(/INVALID/);
  });

  it('resolveRef stores the resolved line with a STATUS event (not an exit: no `to`)', async () => {
    const t = make({ plan: seed({}, { underlyingRef: null }) });
    await t.svc.look('p1', 'BAR_CLOSE', NOW);
    const ev = t.repo.eventLog.find((e) => e.kind === 'STATUS' && (e.payload as { cause?: string }).cause === 'UNDERLYING_REF');
    expect(ev).toBeDefined();
    expect(ev!.payload).toEqual(expect.objectContaining({ underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' } }));
    expect(ev!.payload).not.toHaveProperty('to');
    expect(t.repo.state().body.underlyingRef).toEqual({ exchange: 'NSE', token: '26000', symbol: 'NIFTY' });
  });
});
