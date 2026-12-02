import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { EventSubscribersLoader } from '@nestjs/event-emitter/dist/event-subscribers.loader';
import { SchedulerRegistry } from '@nestjs/schedule';
import { ScheduleExplorer } from '@nestjs/schedule/dist/schedule.explorer';
import { SchedulerOrchestrator } from '@nestjs/schedule/dist/scheduler.orchestrator';
import { Test, type TestingModule } from '@nestjs/testing';
import { CRON_LEASE_REDIS } from '../../common/cron-lease/cron-lease.redis';
import { PrismaService } from '../../common/prisma/prisma.service';
import { parseDeskManagerConfig } from '../desk-manager/desk-manager.config';
import { DESK_OPS } from '../desk-manager/domain/desk.types';
import { DeskActionsService } from '../desk-manager/services/desk-actions.service';
import { DeskStateService } from '../desk-manager/services/desk-state.service';
import { ManagerRunnerService } from '../desk-manager/services/manager-runner.service';
import { TargetWatchService } from '../desk-manager/services/target-watch.service';
import { GateBlockRepository } from '../gate-grades/gate-block.repository';
import { OpsDeskProvider } from '../ops-manager/services/ops-desk.provider';
import { ReentryWatchService } from '../reentry-watch/reentry-watch.service';
import { OrderGateService } from '../signal-trader/services/order-gate.service';
import { SignalExecutorService } from '../signal-trader/services/signal-executor.service';
import { OwnerOrdersAdapter } from './adapters/owner-orders.adapter';
import { PlanCoreModule } from './plan-core.module';
import { TradePlanRepository } from './repositories/trade-plan.repository';
import { PlanActuator } from './services/plan-actuator.service';
import { PlanAddService } from './services/plan-add.service';
import { PlanAdoptionService } from './services/plan-adoption.service';
import { PlanAgentLlmService } from './services/plan-agent-llm.service';
import { PlanDeskProvider } from './services/plan-desk.provider';
import { PLAN_GRADE_JOB, PlanGradeCron } from './services/plan-grade.cron';
import { PlanHandoffService } from './services/plan-handoff.service';
import { PlanLookService } from './services/plan-look.service';
import { PlanRecoveryService } from './services/plan-recovery.service';
import { PlanReentryService } from './services/plan-reentry.service';
import { PLAN_BAR_JOB, PlanSchedulerService } from './services/plan-scheduler.service';
import { PlanStore } from './services/plan-store.service';
import type { TradePlansConfig } from './trade-plans.config';
import { TradePlansModule } from './trade-plans.module';
import { OWNER_ORDERS, PLAN_ADD, PLAN_DESK, PLAN_GATE_READER, PLAN_HANDOFF, PLAN_NUDGE_EVENT, PLAN_OWNERSHIP, PLAN_REENTRY, TRADE_PLANS_CONFIG } from './trade-plans.tokens';

/**
 * BOOT SMOKE for the M1 wiring (Task 27): the REAL AppModule — so the real TradePlansModule, PlanCoreModule,
 * SignalTraderModule, DeskManagerModule, ReentryWatchModule, GateGradesModule and every module/global beneath them —
 * compiled with only Prisma (a recording fake), the cron-lease Redis client and otplib (ESM-only, MFA never runs)
 * replaced. Exercises DI resolution, module cycles, Pick<>-typed parameters (which emit `Object` metadata and would
 * never be injected), and the real scheduler / event discovery of the plan crons and listener.
 *
 * Not exercised: the app-wide onModuleInit hooks (market feed, instrument master, Telegram…) — they are not trade-plan
 * code and would reach the network. The plan crons / listener are mounted through the real ScheduleExplorer +
 * SchedulerOrchestrator and EventSubscribersLoader, exactly what app.init() runs for them.
 */
jest.mock('otplib', () => ({ generateSecret: () => 'X', generateURI: () => 'otpauth://x', verify: async () => ({ valid: false }), generate: async () => '000000' }));
jest.setTimeout(240_000);

const FLAGS = ['TRADE_PLANS', 'TRADE_PLAN_ADD', 'TRADE_PLAN_REENTRY', 'ORDER_GATE', 'BOOT_JOBS'] as const;
type Flags = Partial<Record<(typeof FLAGS)[number], string>>;
const SAVED = Object.fromEntries(FLAGS.map((f) => [f, process.env[f]]));
const restoreEnv = () => {
  for (const f of FLAGS) {
    if (SAVED[f] === undefined) delete process.env[f];
    else process.env[f] = SAVED[f];
  }
};

/** Every Prisma call, as `model.method` — any model, any method; reads answer empty. */
function recordingPrisma() {
  const calls: string[] = [];
  const answer = (method: string): unknown => {
    if (method === 'findMany' || method === 'groupBy') return [];
    if (method === 'count') return 0;
    if (method.endsWith('Many')) return { count: 0 };
    if (method === 'aggregate') return { _sum: {}, _max: {}, _min: {}, _count: 0 };
    return null;
  };
  const model = (name: string) =>
    new Proxy({}, { get: (_t, m: string | symbol) => (typeof m === 'symbol' || m === 'then' ? undefined : async () => (calls.push(`${name}.${m}`), answer(m))) });
  const prisma: unknown = new Proxy(
    {},
    {
      get: (_t, key: string | symbol) => {
        if (typeof key === 'symbol' || key === 'then') return undefined;
        if (key.startsWith('$query') || key.startsWith('$execute')) return async () => (calls.push(key), key.startsWith('$query') ? [] : 0);
        if (key === '$transaction') return async (fn: unknown) => (calls.push(key), typeof fn === 'function' ? (fn as (p: unknown) => unknown)(prisma) : []);
        if (key.startsWith('$') || key === 'onModuleInit' || key === 'onModuleDestroy' || key === 'enableShutdownHooks') return async () => undefined;
        return model(key);
      },
    },
  );
  return { prisma, calls };
}

const PLAN_LOG = /\[trade-plans\]|\[order-gate\]|PlanCoreModule|^Plan|OwnerOrdersAdapter|OrderGateService/;

interface Booted {
  ref: TestingModule;
  calls: string[];
  logs: string[];
}

async function boot(env: Flags): Promise<Booted> {
  for (const f of FLAGS) delete process.env[f];
  Object.assign(process.env, env);
  // Boot-required app settings only (as test/tda002 does); no network value is set.
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-trade-plans-wiring';
  process.env.EMAIL_TRANSPORT = 'console';
  const logs: string[] = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(function (this: { context?: string }, msg: unknown) {
      const line = `${this?.context ?? ''} ${String(msg)}`;
      // Nest's own one-line "X dependencies initialized" per module (InstanceLoader) is not plan output.
      if (this?.context === 'InstanceLoader') return;
      if (PLAN_LOG.test(line) || PLAN_LOG.test(this?.context ?? '')) logs.push(`${level}: ${line}`);
    });
  }
  const { prisma, calls } = recordingPrisma();
  // Required here, after the env is set: app.module's module-level helpers read it at import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AppModule } = require('../../app.module') as typeof import('../../app.module');
  const ref = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(prisma)
    .overrideProvider(CRON_LEASE_REDIS)
    .useValue(null)
    .compile();
  return { ref, calls, logs };
}

/** Mount every @Cron / @OnEvent of the compiled app exactly as app.init() does for them; returns the plan crons. */
function mountSchedulesAndListeners(ref: TestingModule): string[] {
  ref.get(ScheduleExplorer, { strict: false }).onModuleInit();
  ref.get(SchedulerOrchestrator, { strict: false }).onApplicationBootstrap();
  ref.get(EventSubscribersLoader, { strict: false }).onApplicationBootstrap();
  return [...ref.get(SchedulerRegistry, { strict: false }).getCronJobs().keys()];
}

/** Stop what the boot started: cron timers, listeners, and the Bull queues' Redis clients (never reachable in a test). */
async function shutdown(ref: TestingModule | undefined): Promise<void> {
  if (!ref) return;
  try {
    ref.get(SchedulerOrchestrator, { strict: false }).onApplicationShutdown();
  } catch {
    /* not mounted */
  }
  ref.get(EventEmitter2, { strict: false })?.removeAllListeners();
  const container = (ref as unknown as { container: { getModules(): Map<string, { providers: Map<unknown, { instance: unknown }> }> } }).container;
  for (const mod of container.getModules().values()) {
    for (const w of mod.providers.values()) {
      const q = w.instance as { clients?: Array<{ disconnect?: () => void }>; close?: (f?: boolean) => Promise<void>; constructor?: { name?: string } } | null;
      if (q && q.constructor?.name === 'Queue' && Array.isArray(q.clients)) {
        await Promise.race([q.close?.(true).catch(() => undefined), new Promise((r) => setTimeout(r, 500))]);
        for (const c of q.clients) c.disconnect?.();
      }
    }
  }
}

const PLAN_MODELS = /^(tradePlan|tradePlanLeg|tradePlanEvent|agentInstance)\./;
const field = <T = unknown>(o: unknown, k: string): T => (o as Record<string, T>)[k];

const adopt0 = (b: { ref: { get: (c: unknown, o: { strict: boolean }) => unknown } }) => b.ref.get(PlanAdoptionService, { strict: false });

describe('TradePlansModule wiring — all flags unset (the real AppModule)', () => {
  let b: Booted;
  let cronJobs: string[];
  beforeAll(async () => {
    b = await boot({});
    cronJobs = mountSchedulesAndListeners(b.ref);
  });
  afterAll(async () => {
    await shutdown(b?.ref);
    jest.restoreAllMocks();
    restoreEnv();
  });

  it('TradePlansModule and PlanCoreModule compile inside the app (no module cycle, no unresolved dependency)', () => {
    expect(b.ref.get(TradePlansModule, { strict: false })).toBeInstanceOf(TradePlansModule);
    expect(b.ref.get(PlanCoreModule, { strict: false })).toBeInstanceOf(PlanCoreModule);
    expect(b.ref.get<TradePlansConfig>(TRADE_PLANS_CONFIG, { strict: false })).toMatchObject({ mode: 'off', add: 'off', reentry: 'off', problems: [] });
  });

  it('SignalExecutorService resolves with PLAN_GATE_READER and PLAN_HANDOFF injected — both executors (signal trader + re-entry watch)', () => {
    const repo = b.ref.get(TradePlanRepository, { strict: false });
    const handoff = b.ref.get(PlanHandoffService, { strict: false });
    expect(b.ref.get(PLAN_GATE_READER, { strict: false })).toBe(repo);
    expect(b.ref.get(PLAN_HANDOFF, { strict: false })).toBe(handoff);
    const executors = b.ref.get(SignalExecutorService, { strict: false, each: true });
    expect(executors).toHaveLength(2);
    for (const ex of executors) {
      const gate = field<OrderGateService>(ex, 'orderGate');
      expect(gate).toBeInstanceOf(OrderGateService);
      expect(field(ex, 'planHandoff')).toBe(handoff);
      expect(field(ex, 'guard')).toBeDefined();
      expect(field(gate, 'plans')).toBe(repo);
      expect(field(gate, 'blocks')).toBeInstanceOf(GateBlockRepository);
      expect(field(gate, 'cfg')).toBe(b.ref.get(TRADE_PLANS_CONFIG, { strict: false }));
      expect(field(gate, 'sessions')).toBeTruthy();
    }
  });

  it('one plan core per process: config, store, hand-off and the desk provider are singletons', () => {
    for (const t of [TRADE_PLANS_CONFIG, PlanStore, PlanHandoffService, PlanDeskProvider, TradePlanRepository]) {
      expect(b.ref.get(t as never, { strict: false, each: true })).toHaveLength(1);
    }
  });

  it('DeskActionsService resolves with PLAN_DESK; desk state + runner get PLAN_DESK; target-watch + re-entry watch get PLAN_OWNERSHIP; DESK_OPS → OpsDeskProvider, off (no read)', async () => {
    const provider = b.ref.get(PlanDeskProvider, { strict: false });
    expect(b.ref.get(PLAN_DESK, { strict: false })).toBe(provider);
    expect(b.ref.get(PLAN_OWNERSHIP, { strict: false })).toBe(provider);
    expect(field(b.ref.get(DeskActionsService, { strict: false }), 'planDesk')).toBe(provider);
    expect(field(b.ref.get(DeskStateService, { strict: false }), 'planDesk')).toBe(provider);
    expect(field(b.ref.get(ManagerRunnerService, { strict: false }), 'planDesk')).toBe(provider);
    expect(field(b.ref.get(TargetWatchService, { strict: false }), 'ownership')).toBe(provider);
    expect(field(b.ref.get(ReentryWatchService, { strict: false }), 'ownership')).toBe(provider);
    // DESK_OPS (M2 Task 29) is bound to the ops manager's read port; OPS_MANAGER unset → disabled, [] with no DB read.
    const ops = field<OpsDeskProvider>(b.ref.get(DeskStateService, { strict: false }), 'ops');
    expect(ops).toBeInstanceOf(OpsDeskProvider);
    expect(ops).toBe(b.ref.get(DESK_OPS, { strict: false }));
    expect(ops.enabled()).toBe(false);
    const before = b.calls.length;
    await expect(ops.openTradingIncidents(new Date())).resolves.toEqual([]);
    expect(b.calls.slice(before)).toEqual([]);
    expect(b.calls.filter((c) => /^ops(Incident|Check)\./.test(c))).toEqual([]);
  });

  it('the four single-process jobs are not instantiated; no plan cron mounted; no plan listener', () => {
    for (const cls of [PlanSchedulerService, PlanRecoveryService, PlanAdoptionService, PlanGradeCron]) expect(b.ref.get(cls as never, { strict: false })).toBeNull();
    expect(cronJobs.length).toBeGreaterThan(5); // the app's own crons did mount: the check is not vacuous
    expect(cronJobs).not.toContain(PLAN_BAR_JOB);
    expect(cronJobs).not.toContain(PLAN_GRADE_JOB);
    expect(b.ref.get(EventEmitter2, { strict: false }).listeners(PLAN_NUDGE_EVENT)).toHaveLength(0);
  });

  it('no plan-table read and no trade-plan / order-gate log line during the boot', () => {
    expect(b.calls.filter((c) => PLAN_MODELS.test(c))).toEqual([]);
    expect(b.logs).toEqual([]);
  });

  it('PlanSchedulerService.pass returns zeros, PlanAdoptionService.sweep creates nothing, PlanRecoveryService.recover touches nothing', async () => {
    // The module does not even build them while off; built here from the app's own resolved parts to prove the
    // classes are inert too.
    const repo = b.ref.get(TradePlanRepository, { strict: false });
    const store = b.ref.get(PlanStore, { strict: false });
    const prisma = b.ref.get(PrismaService, { strict: false });
    const cfg = b.ref.get<TradePlansConfig>(TRADE_PLANS_CONFIG, { strict: false });
    const look = b.ref.get(PlanLookService, { strict: false });
    const act = b.ref.get(PlanActuator, { strict: false });
    const now = new Date('2026-12-02T05:00:00Z'); // 10:30 IST, NSE open
    const before = b.calls.length;
    expect(await new PlanSchedulerService(repo, store, cfg, look, act, null, null, null, prisma, null).pass(now)).toEqual({ evaluated: 0, looks: 0, acted: 0 });
    expect(await new PlanAdoptionService(repo, store, prisma, cfg).sweep('owner', now)).toEqual({ created: 0, ownerEvents: 0 });
    expect(await new PlanRecoveryService(repo, store, cfg, prisma, look, act, null).recover(now)).toEqual({ rearmed: 0, reconciled: 0, stale: 0 });
    expect(await look.look('p1', 'BAR_CLOSE', now)).toMatchObject({ status: 'SKIPPED' });
    expect(b.calls.slice(before)).toEqual([]);
  });

  it("DeskStateService.build has no 'plans' key; PLAN_DESK disabled and ownership false with no I/O; the fill hand-off returns at once", async () => {
    const provider = b.ref.get(PlanDeskProvider, { strict: false });
    const before = b.calls.length;
    expect(provider.enabled()).toBe(false);
    expect(await provider.ownsTracker('t1')).toBe(false);
    expect(await provider.ownsReentry({ userId: 'u', underlying: 'NIFTY', trackerId: 't1', direction: 'LONG' })).toBe(false);
    await b.ref.get(PlanHandoffService, { strict: false }).onEntryFill({ userId: 'u', trackerId: 't', orderRowId: 'o', qty: 75 } as never);
    expect(b.calls.slice(before)).toEqual([]);
    const packet = (await b.ref.get(DeskStateService, { strict: false }).build('owner', new Date('2026-12-02T05:00:00Z'), parseDeskManagerConfig({}))) as unknown as Record<string, unknown>;
    expect(packet).toBeTruthy();
    expect('plans' in packet).toBe(false);
    expect(b.calls.filter((c) => PLAN_MODELS.test(c))).toEqual([]);
  });

  it('the plan-agent side resolves too (OWNER_ORDERS, PLAN_REENTRY, PLAN_ADD, actuator ports)', () => {
    const owner = b.ref.get(OwnerOrdersAdapter, { strict: false });
    const reentry = b.ref.get(PlanReentryService, { strict: false });
    expect(b.ref.get(OWNER_ORDERS, { strict: false })).toBe(owner);
    expect(b.ref.get(PLAN_REENTRY, { strict: false })).toBe(reentry);
    const add = b.ref.get(PlanAddService, { strict: false });
    expect(b.ref.get(PLAN_ADD, { strict: false })).toBe(add);
    expect(field(owner, 'sessions')).toBeTruthy();
    const act = b.ref.get(PlanActuator, { strict: false });
    // PlanStore is a Pick<> parameter: without the factory it would be undefined (Object metadata).
    expect(field(act, 'store')).toBe(b.ref.get(PlanStore, { strict: false }));
    expect(field(act, 'reentry')).toBe(reentry);
    expect(field(act, 'owner')).toBe(owner);
    for (const k of ['alarms', 'authority', 'quotes']) expect(field(act, k)).toBeTruthy();
    expect(field(act, 'add')).toBe(add);
    const look = b.ref.get(PlanLookService, { strict: false });
    expect(field(look, 'actuator')).toBe(act);
    expect(field(look, 'llm')).toBeInstanceOf(PlanAgentLlmService);
    expect(field(look, 'reentry')).toBe(reentry);
    expect(field(look, 'owner')).toBe(owner);
    expect(field(look, 'gateBlocks')).toBeInstanceOf(GateBlockRepository);
    for (const k of ['market', 'context', 'engineRepo', 'prisma']) expect(field(look, k)).toBeTruthy();
    const llm = b.ref.get(PlanAgentLlmService, { strict: false });
    for (const k of ['cycle', 'cli', 'calls']) expect(field(llm, k)).toBeTruthy();
    expect(field(reentry, 'executor')).toBeInstanceOf(SignalExecutorService);
    expect(field(reentry, 'owner')).toBe(owner);
    for (const k of ['quotes', 'market', 'engineRepo', 'signalRepo']) expect(field(reentry, k)).toBeTruthy();
  });

  it("the Supreme's ARM_SL reaches this process's actuator through the late binding", async () => {
    const desk = b.ref.get(PlanDeskProvider, { strict: false });
    const spy = jest.spyOn(b.ref.get(PlanActuator, { strict: false }), 'act').mockResolvedValue({ status: 'RECORDED', detail: 'x' });
    const late = field<{ act: (...a: unknown[]) => Promise<unknown> }>(desk, 'actuator');
    await expect(late.act({}, { kind: 'ARM_SL' }, { now: new Date(), reason: 'r', decisionId: 'd' })).resolves.toEqual({ status: 'RECORDED', detail: 'x' });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe('TradePlansModule wiring — TRADE_PLANS=shadow (the real AppModule)', () => {
  let b: Booted;
  let cronJobs: string[];
  beforeAll(async () => {
    b = await boot({ TRADE_PLANS: 'shadow' });
    cronJobs = mountSchedulesAndListeners(b.ref);
  });
  afterAll(async () => {
    await shutdown(b?.ref);
    jest.restoreAllMocks();
    restoreEnv();
  });

  it('each single-process job exists exactly once, fully wired; the two named crons and the nudge listener mount once', () => {
    expect(b.ref.get<TradePlansConfig>(TRADE_PLANS_CONFIG, { strict: false })).toMatchObject({ mode: 'shadow', add: 'off', reentry: 'off', problems: [] });
    for (const cls of [PlanSchedulerService, PlanRecoveryService, PlanAdoptionService, PlanGradeCron]) {
      const all = b.ref.get(cls as never, { strict: false, each: true }) as unknown[];
      expect(all).toHaveLength(1);
      expect(all[0]).toBeInstanceOf(cls);
    }
    expect(cronJobs.filter((n) => n === PLAN_BAR_JOB)).toHaveLength(1);
    expect(cronJobs.filter((n) => n === PLAN_GRADE_JOB)).toHaveLength(1);
    expect(b.ref.get(EventEmitter2, { strict: false }).listeners(PLAN_NUDGE_EVENT)).toHaveLength(1);

    const look = b.ref.get(PlanLookService, { strict: false });
    const act = b.ref.get(PlanActuator, { strict: false });
    const sched = b.ref.get(PlanSchedulerService, { strict: false });
    expect(field(sched, 'looks')).toBe(look);
    expect(field(sched, 'actuator')).toBe(act);
    expect(field(sched, 'reentry')).toBe(b.ref.get(PLAN_REENTRY, { strict: false }));
    expect(field(sched, 'add')).toBe(b.ref.get(PLAN_ADD, { strict: false }));
    for (const k of ['lease', 'prisma', 'sessions']) expect(field(sched, k)).toBeTruthy();
    const rec = b.ref.get(PlanRecoveryService, { strict: false });
    expect(field(rec, 'looks')).toBe(look);
    expect(field(rec, 'actuator')).toBe(act);
    expect(field(rec, 'prisma')).toBeTruthy();
    // the CLAIMED-orphan sweep's order-book reader: the owner's borrowed session reaches both
    expect(field(rec, 'sessions')).toBe(field(adopt0(b), 'sessions'));
    expect(field(sched, 'sessions')).toBe(field(adopt0(b), 'sessions'));
    const adopt = b.ref.get(PlanAdoptionService, { strict: false });
    expect(field(adopt, 'handoff')).toBe(b.ref.get(PlanHandoffService, { strict: false }));
    expect(field(adopt, 'events')).toBe(b.ref.get(EventEmitter2, { strict: false }));
    for (const k of ['trackers', 'sessions']) expect(field(adopt, k)).toBeTruthy();
    const grade = b.ref.get(PlanGradeCron, { strict: false });
    expect(field(grade, 'gateBlocks')).toBeInstanceOf(GateBlockRepository);
    expect(field(grade, 'lease')).toBeTruthy();
    expect(b.ref.get(PlanDeskProvider, { strict: false }).enabled()).toBe(true);
  });

  it('compiling does not read the plan tables (recovery and adoption start only from their boot hooks)', () => {
    expect(b.calls.filter((c) => PLAN_MODELS.test(c))).toEqual([]);
  });
});

describe('TradePlansModule wiring — BOOT_JOBS=false process (one-shot scripts) with TRADE_PLANS=shadow', () => {
  let b: Booted;
  beforeAll(async () => {
    b = await boot({ TRADE_PLANS: 'shadow', BOOT_JOBS: 'false' });
  });
  afterAll(async () => {
    await shutdown(b?.ref);
    jest.restoreAllMocks();
    restoreEnv();
  });

  it('none of the four background jobs in a script process; the order-path pieces still resolve', () => {
    for (const cls of [PlanAdoptionService, PlanRecoveryService, PlanSchedulerService, PlanGradeCron]) expect(b.ref.get(cls as never, { strict: false })).toBeNull();
    expect(b.ref.get(PLAN_HANDOFF, { strict: false })).toBeInstanceOf(PlanHandoffService);
    expect(b.ref.get(PLAN_DESK, { strict: false })).toBeInstanceOf(PlanDeskProvider);
  });
});

describe('TradePlansModule wiring — TRADE_PLAN_ADD unset: the add path is inert (Task 30)', () => {
  let b: Booted;
  beforeAll(async () => {
    b = await boot({});
  });
  afterAll(async () => {
    await shutdown(b?.ref);
    jest.restoreAllMocks();
    restoreEnv();
  });

  it('PLAN_ADD is the one PlanAddService (look, actuator and the add port share it), fully wired', () => {
    const add = b.ref.get(PLAN_ADD, { strict: false });
    expect(add).toBeInstanceOf(PlanAddService);
    expect(b.ref.get(PlanAddService as never, { strict: false, each: true }) as unknown[]).toHaveLength(1);
    expect(field(b.ref.get(PlanLookService, { strict: false }), 'add')).toBe(add);
    expect(field(b.ref.get(PlanActuator, { strict: false }), 'add')).toBe(add);
    expect(field(add, 'store')).toBe(b.ref.get(PlanStore, { strict: false }));
    expect(field(add, 'executor')).toBeInstanceOf(SignalExecutorService);
    expect(field(add, 'owner')).toBe(b.ref.get(OWNER_ORDERS, { strict: false }));
    for (const k of ['repo', 'prisma', 'quotes', 'market']) expect(field(add, k)).toBeTruthy();
    expect(field<TradePlansConfig>(add, 'cfg')).toMatchObject({ mode: 'off', add: 'off' });
  });

  it('add() → REFUSED ADD_OFF with no DB read or write, no order and no log line', async () => {
    const add = b.ref.get(PlanAddService, { strict: false });
    const place = jest.spyOn(SignalExecutorService.prototype, 'place');
    const calls = b.calls.length;
    const logs = b.logs.length;
    await expect(add.add('any-plan', new Date(), 'AGENT')).resolves.toEqual({ status: 'REFUSED', detail: 'ADD_OFF: TRADE_PLAN_ADD is off' });
    await expect(add.add('any-plan', new Date(), 'WAIT_MET')).resolves.toMatchObject({ status: 'REFUSED' });
    expect(b.calls.slice(calls)).toEqual([]);
    expect(b.logs.slice(logs)).toEqual([]);
    expect(place).not.toHaveBeenCalled();
    place.mockRestore();
  });
});
