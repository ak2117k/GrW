import { parseDeskManagerConfig } from '../desk-manager.config';
import type { ActionResult, DeskPacket, ManagerDecision } from '../domain/desk.types';
import { PLAN_DESK_WAKE_EVENT, PLAN_REPORT_WAKE_REASON } from '../../trade-plans/services/plan-store.service';
import { DESK_WAKE_EVENT, DeskWakeListener, type DeskWakeEvent } from './desk-wake.listener';
import { ManagerRunnerService } from './manager-runner.service';

const T0 = new Date('2026-11-26T04:30:00.000Z'); // 10:00 IST
const min = (n: number) => new Date(T0.getTime() + n * 60_000);
const sec = (n: number) => new Date(T0.getTime() + n * 1000);

const blk = <T>(value: T) => ({ status: 'present' as const, value, source: 'test' });
const PACKET = {
  at: T0.toISOString(),
  mode: 'shadow',
  positions: blk([
    { trackerId: 't1', symbol: 'BSE25NOV2850CE', exchange: 'BFO', underlying: 'BSE', qty: 75, entry: 40, ltp: 45, pnl: 375, ageMin: 20, origin: 'manager', held: false, sentinel: null, managerStop: 2820, managerTargets: [2900] },
  ]),
  instruments: blk({ BSE: { underlying: 'BSE', ltp: 2860 }, NIFTY: { underlying: 'NIFTY', ltp: 24000 } }),
} as unknown as DeskPacket;

const ev = { reason: 'r', evidence: ['ltp 2860'] };
const OPEN = { action: 'OPEN', underlying: 'NIFTY', side: 'BUY_CE', strikePolicy: 'ATM', expiryPolicy: 'NEAREST', entry: { type: 'NOW', low: null, high: null, triggerAbove: null, triggerBelow: null, validMin: 10 }, stop: { underlying: 23950 }, targets: { underlying: [24100] }, proposalRef: null, confidence: 'medium', ...ev };
const EXIT = { action: 'EXIT', trackerId: 't1', ...ev };
const TIGHTEN = { action: 'TIGHTEN', trackerId: 't1', underlyingStop: 2840, ...ev };
const PAUSE = { action: 'PAUSE_ENTRIES', scope: 'all', minutes: 30, ...ev };
const NO_ACTION = { action: 'NO_ACTION', ...ev };
const reply = (...decisions: unknown[]) => JSON.stringify({ summary: 'ok', decisions });

function make(o: { env?: Record<string, string>; busy?: boolean; text?: string; venueOpen?: boolean; calls?: number; planDesk?: { enabled: () => boolean }; packet?: DeskPacket; events?: unknown } = {}) {
  const cfg = parseDeskManagerConfig({ DESK_MANAGER: 'shadow', HUB_OWNER_USER_ID: 'owner', ...o.env });
  const builder = { build: jest.fn(async () => o.packet ?? PACKET), busy: jest.fn(async () => o.busy ?? false) };
  const actions = { execute: jest.fn(async (_d: ManagerDecision): Promise<ActionResult> => ({ status: 'RECORDED', detail: 'ok' })) };
  const llm = { decide: jest.fn(async (..._a: unknown[]) => ({ text: o.text ?? reply(NO_ACTION), ms: 5, model: 'm' })) };
  let n = 0;
  const repo = {
    createRun: jest.fn(async () => `run${++n}`),
    finishRun: jest.fn(async () => undefined),
    insertDecision: jest.fn(async (w: { decision: ManagerDecision }) => `dec-${w.decision.action}-${++n}`),
    setDecisionResult: jest.fn(async () => undefined),
    countAiCallsSince: jest.fn(async () => o.calls ?? 0),
  };
  const svc = new ManagerRunnerService(cfg, builder, actions, llm as never, repo as never, o.planDesk, o.events as never);
  const alerts: string[] = [];
  const texts: string[] = [];
  svc.venueOpen = () => o.venueOpen ?? true;
  svc.alert = async (key: string, text: string) => {
    alerts.push(key);
    texts.push(text);
  };
  return { svc, cfg, builder, actions, llm, repo, alerts, texts };
}
const silent = (keys: string[]) => keys.filter((k) => k.startsWith('desk-manager-silent'));
const failedAlerts = (keys: string[]) => keys.filter((k) => k.startsWith('desk-manager-run-failed'));

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe('ManagerRunnerService', () => {
  it('cadence 3 min when busy, 10 when idle', async () => {
    const idle = make({ busy: false });
    await idle.svc.tick(T0);
    await idle.svc.tick(min(3));
    await idle.svc.tick(min(9));
    expect(idle.llm.decide).toHaveBeenCalledTimes(1);
    await idle.svc.tick(min(10));
    expect(idle.llm.decide).toHaveBeenCalledTimes(2);

    const busy = make({ busy: true });
    await busy.svc.tick(T0);
    await busy.svc.tick(min(2));
    expect(busy.llm.decide).toHaveBeenCalledTimes(1);
    await busy.svc.tick(min(3));
    expect(busy.llm.decide).toHaveBeenCalledTimes(2);
  });

  it('wake debounces 20 s into one run', async () => {
    const { svc, llm, repo } = make();
    await svc.tick(T0);
    svc.wake('tracker_opened', sec(60));
    svc.wake('reading_call', sec(65));
    svc.wake('tracker_opened', sec(70));
    await svc.tick(sec(75));
    expect(llm.decide).toHaveBeenCalledTimes(1);
    await svc.tick(sec(80));
    expect(llm.decide).toHaveBeenCalledTimes(2);
    expect((repo.createRun.mock.calls[1] as unknown as [{ wakeReasons: string[] }])[0].wakeReasons.sort()).toEqual(['reading_call', 'tracker_opened']);
    await svc.tick(sec(110));
    expect(llm.decide).toHaveBeenCalledTimes(2);
  });

  it('the debounce timer fires the run by itself', async () => {
    const { svc, llm } = make();
    await svc.tick(T0);
    svc.wake('sentinel_exit', sec(60));
    await jest.advanceTimersByTimeAsync(20_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(llm.decide).toHaveBeenCalledTimes(2);
  });

  it('events: seen only after a run that finished; in the packet only when shown', async () => {
    const one = { id: 'e1', at: T0, kind: 'news_high', key: 'c1', what: { headline: 'x' } };
    const events = { shown: false, open: jest.fn(() => [one]), seenBy: jest.fn() };
    const m = make({ events });
    m.llm.decide.mockRejectedValueOnce(new Error('down'));
    await m.svc.runOnce(['news_high'], T0);
    expect(events.seenBy).not.toHaveBeenCalled();
    await m.svc.runOnce(['news_high'], min(3));
    expect(events.seenBy).toHaveBeenCalledWith('run2', ['e1'], expect.any(Date));
    expect(m.llm.decide.mock.calls[1][1]).not.toHaveProperty('events');
    events.shown = true;
    await m.svc.runOnce(['news_high'], min(6));
    expect(m.llm.decide.mock.calls[2][1]).toMatchObject({ events: { status: 'present', value: [{ at: T0.toISOString(), kind: 'news_high', key: 'c1', what: { headline: 'x' } }] } });
  });

  it('single-flight', async () => {
    const m = make();
    let release!: (v: { text: string; ms: number; model: string }) => void;
    m.llm.decide.mockImplementationOnce(() => new Promise((r) => (release = r)));
    const first = m.svc.runOnce(['manual'], T0);
    await jest.advanceTimersByTimeAsync(0);
    expect(await m.svc.runOnce(['manual'], T0)).toBeNull();
    await m.svc.tick(min(30));
    expect(m.llm.decide).toHaveBeenCalledTimes(1);
    release({ text: reply(NO_ACTION), ms: 1, model: 'm' });
    expect(await first).toEqual({ runId: 'run1', decisions: 1 });
  });

  it('a run over 150 s is abandoned: recorded, nothing acted on', async () => {
    const m = make();
    let release!: (v: { text: string; ms: number; model: string }) => void;
    m.llm.decide.mockImplementationOnce(() => new Promise((r) => (release = r)));
    const run = m.svc.runOnce(['manual'], T0);
    await jest.advanceTimersByTimeAsync(150_000);
    expect(await run).toEqual({ runId: 'run1', decisions: 0 });
    expect(m.repo.finishRun).toHaveBeenCalledWith('run1', expect.objectContaining({ error: expect.stringMatching(/abandoned/) }));
    release({ text: reply(EXIT), ms: 1, model: 'm' });
    await jest.advanceTimersByTimeAsync(0);
    expect(m.actions.execute).not.toHaveBeenCalled();
    expect(m.repo.insertDecision).not.toHaveBeenCalled();
    expect(m.svc.lastCompletedAt()).toBeNull();
  });

  it('call cap stops runs and alerts once', async () => {
    const m = make({ env: { DESK_MANAGER_MAX_CALLS: '2' }, calls: 1 });
    await m.svc.tick(T0);
    expect(m.llm.decide).toHaveBeenCalledTimes(1);
    expect(m.svc.opensBlocked()).toBe(true); // 2 of 2 used: no more opening
    await m.svc.tick(min(10));
    await m.svc.tick(min(20));
    await m.svc.tick(min(40));
    expect(m.llm.decide).toHaveBeenCalledTimes(1);
    expect(m.alerts.filter((k) => k === 'desk-manager-call-cap')).toHaveLength(1);
    expect(m.alerts).not.toContain('desk-manager-silent');
    expect(m.svc.opensBlocked()).toBe(true);
    expect(m.repo.countAiCallsSince).toHaveBeenCalledWith('owner', new Date('2026-11-25T18:30:00.000Z'));
  });

  it('health blocks opens after silence (idle 10 + 5 min) and a completed run clears it', async () => {
    const m = make();
    m.llm.decide.mockRejectedValue(new Error('vertex 529'));
    await m.svc.tick(T0);
    await m.svc.tick(min(10));
    await m.svc.tick(min(14));
    expect(m.svc.opensBlocked()).toBe(false);
    expect(silent(m.alerts)).toEqual([]);
    await m.svc.tick(min(15));
    expect(m.svc.opensBlocked()).toBe(true);
    expect(silent(m.alerts)).toHaveLength(1);
    expect(m.repo.finishRun).toHaveBeenCalledWith('run1', expect.objectContaining({ error: 'ai: vertex 529' }));
    m.llm.decide.mockResolvedValue({ text: reply(NO_ACTION), ms: 1, model: 'm' });
    await m.svc.tick(min(20));
    expect(m.svc.opensBlocked()).toBe(false);
    expect(m.svc.lastCompletedAt()).toEqual(min(20));
  });

  it('silence counts from when the venue opened, not from yesterday', async () => {
    const m = make();
    let open = false;
    m.svc.venueOpen = () => open;
    await m.svc.tick(T0);
    open = true;
    m.llm.decide.mockRejectedValue(new Error('down'));
    await m.svc.tick(min(600));
    expect(silent(m.alerts)).toEqual([]);
  });

  it('missed-run alert: once per gap (> 15 min without a completed run while a venue is open), again for a new gap', async () => {
    const m = make();
    m.llm.decide.mockRejectedValue(new Error('vertex 529'));
    for (let t = 0; t <= 60; t += 1) await m.svc.tick(min(t));
    expect(silent(m.alerts)).toHaveLength(1);
    m.llm.decide.mockResolvedValue({ text: reply(NO_ACTION), ms: 1, model: 'm' });
    await m.svc.tick(min(70));
    expect(m.svc.lastCompletedAt()).toEqual(min(70));
    m.llm.decide.mockRejectedValue(new Error('down again'));
    for (let t = 71; t <= 84; t += 1) await m.svc.tick(min(t));
    expect(silent(m.alerts)).toHaveLength(1);
    for (let t = 85; t <= 120; t += 1) await m.svc.tick(min(t));
    expect(silent(m.alerts)).toHaveLength(2);
    expect(new Set(silent(m.alerts)).size).toBe(2); // distinct keys: the ops-alert cooldown never swallows a new gap
  });

  it('final review item 11: the missed-run alert says "no desk run for N min" and never claims OPENs are blocked', async () => {
    const m = make();
    m.llm.decide.mockRejectedValue(new Error('vertex 529'));
    for (let t = 0; t <= 20; t += 1) await m.svc.tick(min(t));
    const i = m.alerts.findIndex((k) => k.startsWith('desk-manager-silent'));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(m.texts[i]).toMatch(/no desk run for \d+ min/);
    expect(m.texts[i]).not.toMatch(/blocked/i);
  });

  it('failed-run alert: any run error alerts, at most once per 30 min', async () => {
    const m = make();
    m.llm.decide.mockRejectedValue(new Error('vertex 529'));
    await m.svc.tick(T0);
    expect(failedAlerts(m.alerts)).toHaveLength(1);
    expect(m.texts.find((t) => t.includes('vertex 529'))).toBeDefined();
    await m.svc.tick(min(10));
    await m.svc.tick(min(20));
    expect(failedAlerts(m.alerts)).toHaveLength(1);
    await m.svc.tick(min(30));
    expect(failedAlerts(m.alerts)).toHaveLength(2);
    m.builder.build.mockRejectedValueOnce(new Error('db timeout'));
    await m.svc.tick(min(40));
    expect(failedAlerts(m.alerts)).toHaveLength(2);
    await m.svc.tick(min(60));
    expect(failedAlerts(m.alerts)).toHaveLength(3);
  });

  it('a malformed reply is a failed run too', async () => {
    const m = make({ text: 'not json' });
    await m.svc.runOnce(['cadence'], T0);
    expect(failedAlerts(m.alerts)).toHaveLength(1);
  });

  it('exits executed before opens; invalid decisions stored INVALID and never executed', async () => {
    const badOpen = { ...OPEN, underlying: 'BSE', stop: { underlying: 2900 } }; // stop above entry for a CE
    const m = make({ text: reply(OPEN, NO_ACTION, PAUSE, badOpen, TIGHTEN, EXIT) });
    const out = await m.svc.runOnce(['cadence'], T0);
    expect(out).toEqual({ runId: 'run1', decisions: 6 });
    expect(m.actions.execute.mock.calls.map((c) => c[0].action)).toEqual(['TIGHTEN', 'EXIT', 'PAUSE_ENTRIES', 'OPEN', 'NO_ACTION']);
    const problems = m.repo.insertDecision.mock.calls.map((c) => (c[0] as unknown as { problems: string[] }).problems);
    expect(problems[3].join()).toMatch(/wrong side/);
    expect(problems.filter((p) => p.length > 0)).toHaveLength(1);
    expect(m.repo.setDecisionResult).toHaveBeenCalledTimes(5);
    const ctx = (m.actions.execute.mock.calls[0] as unknown as [unknown, { runId: string; decisionId: string; packet: unknown }])[1];
    expect(ctx).toMatchObject({ runId: 'run1', packet: PACKET });
    expect(ctx.decisionId).toMatch(/^dec-TIGHTEN/);
    expect(m.repo.finishRun).toHaveBeenCalledWith('run1', expect.objectContaining({ summary: 'ok' }));
  });

  it('news engine: a live-desk OPEN whose ref is a paper trade (refKind trade, a paper news lead) is stored as tradeId; others as before', async () => {
    const live = make({ env: { DESK_MANAGER: 'live' }, text: reply(OPEN) });
    live.actions.execute.mockResolvedValueOnce({ status: 'DONE', detail: 'news-lead paper', ref: 'trade-9', refKind: 'trade' });
    await live.svc.runOnce(['cadence'], T0);
    expect(live.repo.setDecisionResult).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ tradeId: 'trade-9' }));
    expect((live.repo.setDecisionResult.mock.calls[0] as unknown[])[1]).not.toHaveProperty('orderRowId');
    const plain = make({ env: { DESK_MANAGER: 'live' }, text: reply(OPEN) });
    plain.actions.execute.mockResolvedValueOnce({ status: 'DONE', detail: 'live', ref: 'ord-1' });
    await plain.svc.runOnce(['cadence'], T0);
    expect(plain.repo.setDecisionResult).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ orderRowId: 'ord-1' }));
  });

  it('an action that throws is stored FAILED and the rest still run', async () => {
    const m = make({ text: reply(EXIT, OPEN) });
    m.actions.execute.mockRejectedValueOnce(new Error('broker down'));
    await m.svc.runOnce(['cadence'], T0);
    expect((m.repo.setDecisionResult.mock.calls[0] as unknown as [string, unknown])[1]).toEqual({ result: { status: 'FAILED', detail: 'broker down' } });
    expect(m.actions.execute).toHaveBeenCalledTimes(2);
  });

  it('malformed reply acts on nothing (error recorded with the raw text)', async () => {
    const m = make({ text: 'Sure! I would buy NIFTY here.' });
    expect(await m.svc.runOnce(['cadence'], T0)).toEqual({ runId: 'run1', decisions: 0 });
    expect(m.actions.execute).not.toHaveBeenCalled();
    expect(m.repo.insertDecision).not.toHaveBeenCalled();
    expect(m.repo.finishRun).toHaveBeenCalledWith('run1', expect.objectContaining({ error: expect.stringMatching(/^reply: /), reply: { raw: 'Sure! I would buy NIFTY here.' } }));
    expect(m.svc.lastCompletedAt()).toBeNull();
  });

  it('a packet failure records the error and skips the AI', async () => {
    const m = make();
    m.builder.build.mockRejectedValueOnce(new Error('db timeout'));
    await m.svc.runOnce(['cadence'], T0);
    expect(m.llm.decide).not.toHaveBeenCalled();
    expect(m.repo.finishRun).toHaveBeenCalledWith('run1', expect.objectContaining({ error: 'packet: db timeout' }));
  });

  it('a WATCH schedules a watch_recheck wake after recheckMin', async () => {
    const m = make({ text: reply({ action: 'WATCH', underlying: 'NIFTY', note: 'n', recheckMin: 6, ...ev }) });
    await m.svc.runOnce(['cadence'], T0);
    const wake = jest.spyOn(m.svc, 'wake');
    await jest.advanceTimersByTimeAsync(6 * 60_000);
    expect(wake).toHaveBeenCalledWith('watch_recheck');
  });

  it('no run while every venue is closed', async () => {
    const m = make({ venueOpen: false });
    await m.svc.tick(T0);
    m.svc.wake('manual', T0);
    await m.svc.tick(min(1));
    expect(m.llm.decide).not.toHaveBeenCalled();
  });

  it('mode off never calls the LLM', async () => {
    const m = make({ env: { DESK_MANAGER: 'off' } });
    m.svc.onModuleInit();
    m.svc.wake('manual', T0);
    await m.svc.tick(T0);
    await m.svc.tick(min(30));
    expect(await m.svc.runOnce(['manual'], min(31))).toBeNull();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(m.llm.decide).not.toHaveBeenCalled();
    expect(m.builder.build).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('no owner configured → no run', async () => {
    const m = make({ env: { HUB_OWNER_USER_ID: '' } });
    await m.svc.tick(T0);
    expect(m.llm.decide).not.toHaveBeenCalled();
  });
});

describe('ManagerRunnerService: trade plans (M1 Task 15)', () => {
  const PLANS_PACKET = { ...PACKET, plans: blk({ plans: [], reports: [] }) } as unknown as DeskPacket;
  const DISPATCH = {
    action: 'DISPATCH_PLAN',
    planId: null,
    trackerId: null,
    underlying: 'NIFTY',
    direction: 'LONG',
    setup: 'RANGE',
    entry: { low: 23980, high: 23990 },
    stop: { underlying: 23950 },
    targets: { underlying: [24100] },
    waitFor: null,
    standAsideIf: null,
    maxReentries: 2,
    validMin: 120,
    note: 'range floor 23980',
    ...ev,
  };
  const WATCH = { action: 'WATCH', underlying: 'NIFTY', note: 'n', recheckMin: 10, ...ev };

  it('flag off (no PLAN_DESK): a DISPATCH_PLAN reply is ok:false as a whole, runFailed as before, nothing acted on', async () => {
    const m = make({ text: reply(EXIT, DISPATCH) });
    await m.svc.runOnce(['manual'], T0);
    expect(m.actions.execute).not.toHaveBeenCalled();
    expect(m.repo.insertDecision).not.toHaveBeenCalled();
    expect(failedAlerts(m.alerts)).toHaveLength(1);
    expect(m.texts[0]).toMatch(/unknown action DISPATCH_PLAN/);
    expect((m.repo.finishRun.mock.calls[0] as unknown as [string, { error: string }])[1].error).toMatch(/^reply: .*unknown action DISPATCH_PLAN/);
    // flag off: decide is called exactly as before (no third argument)
    expect(m.llm.decide.mock.calls[0]).toHaveLength(2);
  });

  it('PLAN_DESK present but disabled: same as flag off', async () => {
    const m = make({ text: reply(EXIT, DISPATCH), planDesk: { enabled: () => false } });
    await m.svc.runOnce(['manual'], T0);
    expect(m.actions.execute).not.toHaveBeenCalled();
    expect(failedAlerts(m.alerts)).toHaveLength(1);
    expect(m.llm.decide.mock.calls[0]).toHaveLength(2);
  });

  it("C1: decide gets the TRADE_PLANS mode: 'on' under TRADE_PLANS=on, else 'shadow'", async () => {
    const prev = process.env.TRADE_PLANS;
    try {
      process.env.TRADE_PLANS = 'on';
      const on = make({ text: reply(WATCH), planDesk: { enabled: () => true }, packet: PLANS_PACKET });
      await on.svc.runOnce(['manual'], T0);
      expect(on.llm.decide).toHaveBeenCalledWith('owner', PLANS_PACKET, { plans: 'on' });
      process.env.TRADE_PLANS = 'shadow';
      const sh = make({ text: reply(WATCH), planDesk: { enabled: () => true }, packet: PLANS_PACKET });
      await sh.svc.runOnce(['manual'], T0);
      expect(sh.llm.decide).toHaveBeenCalledWith('owner', PLANS_PACKET, { plans: 'shadow' });
    } finally {
      if (prev === undefined) delete process.env.TRADE_PLANS;
      else process.env.TRADE_PLANS = prev;
    }
  });

  it('flag on: the reply parses, decide gets the plans mode; ORDER puts EXIT before DISPATCH_PLAN before WATCH', async () => {
    const m = make({ text: reply(WATCH, DISPATCH, EXIT), planDesk: { enabled: () => true }, packet: PLANS_PACKET });
    await m.svc.runOnce(['manual'], T0);
    expect(m.llm.decide).toHaveBeenCalledWith('owner', PLANS_PACKET, { plans: 'shadow' });
    expect(failedAlerts(m.alerts)).toHaveLength(0);
    expect(m.actions.execute.mock.calls.map((c) => (c[0] as ManagerDecision).action)).toEqual(['EXIT', 'DISPATCH_PLAN', 'WATCH']);
  });

  it('a plan_report wake wakes the runner', async () => {
    const m = make();
    m.svc.wake('plan_report', T0);
    await m.svc.tick(sec(20));
    expect(m.llm.decide).toHaveBeenCalledTimes(1);
    expect((m.repo.createRun.mock.calls[0] as unknown as [{ wakeReasons: string[] }])[0].wakeReasons).toEqual(['plan_report']);
  });

  it('plan_report storm: many reports in the debounce window are ONE run; reports right after a run wait for the busy gap', async () => {
    const m = make();
    for (let s = 0; s < 15; s++) m.svc.wake('plan_report', sec(s));
    await m.svc.tick(sec(20));
    expect(m.llm.decide).toHaveBeenCalledTimes(1);
    // more reports 30 s after that run: no run until busyEveryMin (3) has passed since the last run
    for (let s = 50; s < 120; s += 5) m.svc.wake('plan_report', sec(s));
    await m.svc.tick(sec(75));
    await m.svc.tick(sec(120));
    await m.svc.tick(sec(180));
    expect(m.llm.decide).toHaveBeenCalledTimes(1);
    await m.svc.tick(sec(200));
    expect(m.llm.decide).toHaveBeenCalledTimes(2);
    expect((m.repo.createRun.mock.calls[1] as unknown as [{ wakeReasons: string[] }])[0].wakeReasons).toEqual(['plan_report']);
  });

  it('an unthrottled plan_report arms the timer; an urgent wake inside it joins: exactly one run 20 s after the plan_report', async () => {
    const m = make();
    await m.svc.tick(T0);
    m.svc.wake('plan_report', min(5));
    m.svc.wake('sentinel_exit', new Date(min(5).getTime() + 5_000));
    await m.svc.tick(new Date(min(5).getTime() + 19_000));
    expect(m.llm.decide).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(20_000);
    await jest.advanceTimersByTimeAsync(0);
    expect(m.llm.decide).toHaveBeenCalledTimes(2);
    expect((m.repo.createRun.mock.calls[1] as unknown as [{ wakeReasons: string[]; startedAt: Date }])[0].wakeReasons.sort()).toEqual(['plan_report', 'sentinel_exit']);
    expect((m.repo.createRun.mock.calls[1] as unknown as [{ startedAt: Date }])[0].startedAt).toEqual(new Date(min(5).getTime() + 20_000));
    await jest.advanceTimersByTimeAsync(20_000);
    expect(m.llm.decide).toHaveBeenCalledTimes(2);
  });

  it('a throttled plan_report never delays an urgent wake', async () => {
    const m = make();
    await m.svc.tick(T0);
    m.svc.wake('plan_report', sec(10));
    m.svc.wake('sentinel_exit', sec(15));
    await m.svc.tick(sec(35));
    expect(m.llm.decide).toHaveBeenCalledTimes(2);
    expect((m.repo.createRun.mock.calls[1] as unknown as [{ wakeReasons: string[] }])[0].wakeReasons.sort()).toEqual(['plan_report', 'sentinel_exit']);
  });
});

describe('DeskWakeListener', () => {
  it("a 'plan_report' desk.wake event wakes the runner; unknown reasons are still dropped", () => {
    const runner = { wake: jest.fn() };
    const l = new DeskWakeListener(runner as never, { mode: 'off', maxEventWakes: 0 } as never, {} as never);
    l.onWake({ reason: 'plan_report' } as DeskWakeEvent);
    expect(runner.wake).toHaveBeenCalledWith('plan_report');
    l.onWake({ reason: 'bogus' } as unknown as DeskWakeEvent);
    expect(runner.wake).toHaveBeenCalledTimes(1);
  });

  it('the trade-plans store emits the reason the listener accepts', () => {
    expect(PLAN_REPORT_WAKE_REASON).toBe('plan_report');
    expect(PLAN_DESK_WAKE_EVENT).toBe(DESK_WAKE_EVENT);
  });
});
