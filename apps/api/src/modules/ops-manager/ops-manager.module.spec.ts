import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test, type TestingModule } from '@nestjs/testing';
import { CRON_LEASE_REDIS } from '../../common/cron-lease/cron-lease.redis';
import { CronRecorderService, JobRegistryModule } from '../../common/job-registry';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { PrismaService } from '../../common/prisma/prisma.service';
import { MarketHubService } from '../market-hub/market-hub.service';
import { HEALTH_CONTRACTS } from './contracts';
import { CodeFixQueueController } from './controllers/code-fix-queue.controller';
import { OpsDiagnosisService } from './diagnosis/ops-diagnosis.service';
import { JOB_TRIGGERS, OPS_DIAGNOSER, type Repair } from './domain/ops.types';
import { OpsFixTokenGuard } from './guards/ops-fix-token.guard';
import { OPS_TRIGGER_ALLOWLIST, OpsManagerModule } from './ops-manager.module';
import { OPS_CONTRACTS, OPS_MODE, OPS_REPAIRS } from './ops-manager.tokens';
import { REPAIR_IDS } from './repairs';
import { OpsRepository } from './repositories/ops.repository';
import { DESK_OPS } from '../desk-manager/domain/desk.types';
import { OpsDeskProvider } from './services/ops-desk.provider';
import { OpsLoopService } from './services/ops-loop.service';
import { OpsNotifyService } from './services/ops-notify.service';

/**
 * Boot proof for the Task 10 wiring: the REAL OpsManagerModule with its REAL imports (PrismaModule → fake client,
 * AiGatewayModule, plus the app's @Global JobRegistryModule / CronLeaseModule and ScheduleModule), so DI resolution,
 * module cycles and the scheduler's discovery of the loop's @Interval are all exercised. Only Prisma, the lease Redis
 * client and external I/O are fakes.
 */
const OPS_MODELS = ['opsCheck', 'opsIncident', 'opsAction', 'opsHeartbeat'] as const;

function fakePrisma() {
  const model = () => ({
    create: jest.fn(async (a: { data: Record<string, unknown> }) => ({ id: 'x', ...a.data })),
    findFirst: jest.fn(async () => null),
    findMany: jest.fn(async () => []),
    findUnique: jest.fn(async () => null),
    count: jest.fn(async () => 0),
    update: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 0 })),
    upsert: jest.fn(async () => ({})),
    deleteMany: jest.fn(async () => ({ count: 0 })),
    aggregate: jest.fn(async () => ({ _sum: {} })),
  });
  const p = {
    opsCheck: model(),
    opsIncident: model(),
    opsAction: model(),
    opsHeartbeat: model(),
    fixTicket: model(),
    aiCall: model(),
    jobRun: model(),
    deskManagerRun: model(),
    aiExitExecution: model(),
    tradeTracker: model(),
    $queryRaw: jest.fn(async () => []),
  };
  const opsCalls = () => OPS_MODELS.reduce((n, m) => n + Object.values(p[m]).reduce((k, f) => k + (f as jest.Mock).mock.calls.length, 0), 0);
  return { p, opsCalls };
}

async function boot(mode: string | undefined, extra: { hub?: Partial<MarketHubService> } = {}) {
  if (mode === undefined) delete process.env.OPS_MANAGER;
  else process.env.OPS_MANAGER = mode;
  const { p, opsCalls } = fakePrisma();
  @Global()
  @Module({ providers: [{ provide: PrismaService, useValue: p }], exports: [PrismaService] })
  class FakePrismaModule {}
  @Global()
  @Module({ providers: extra.hub ? [{ provide: MarketHubService, useValue: extra.hub }] : [], exports: extra.hub ? [MarketHubService] : [] })
  class FakeFeatureModule {}
  const ref: TestingModule = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      ScheduleModule.forRoot(),
      FakePrismaModule,
      FakeFeatureModule,
      JobRegistryModule,
      OpsManagerModule,
    ],
  })
    .overrideModule(PrismaModule)
    .useModule(FakePrismaModule)
    .overrideProvider(CRON_LEASE_REDIS)
    .useValue(null)
    .compile();
  await ref.init();
  return { ref, p, opsCalls };
}

describe('OpsManagerModule wiring (boot proof)', () => {
  const saved = process.env.OPS_MANAGER;
  let ref: TestingModule | undefined;
  let allowSpy: jest.SpyInstance;
  beforeEach(() => {
    allowSpy = jest.spyOn(CronRecorderService.prototype, 'setTriggerAllowlist');
  });
  afterEach(async () => {
    await ref?.close();
    ref = undefined;
    allowSpy.mockRestore();
    if (saved === undefined) delete process.env.OPS_MANAGER;
    else process.env.OPS_MANAGER = saved;
  });

  it('OPS_MANAGER unset: resolves every provider, but there is no loop, no interval, no allowlist and no ops write', async () => {
    const b = await boot(undefined);
    ref = b.ref;
    expect(ref.get(OPS_MODE)).toBe('off');
    expect(ref.get(OpsLoopService, { strict: false })).toBeNull();
    expect(ref.get(SchedulerRegistry).getIntervals()).toEqual([]);
    expect(allowSpy).not.toHaveBeenCalled();
    // Everything else is wired and resolvable.
    expect(ref.get(OPS_CONTRACTS)).toBe(HEALTH_CONTRACTS);
    expect(ref.get<Repair[]>(OPS_REPAIRS).map((r) => r.id)).toEqual([...REPAIR_IDS]);
    expect(ref.get(OPS_DIAGNOSER)).toBeInstanceOf(OpsDiagnosisService);
    expect(ref.get(OpsDiagnosisService)).toBe(ref.get(OPS_DIAGNOSER));
    expect(ref.get(CodeFixQueueController)).toBeInstanceOf(CodeFixQueueController);
    expect(ref.get(OpsFixTokenGuard)).toBeInstanceOf(OpsFixTokenGuard);
    expect(ref.get(OpsNotifyService)).toBeInstanceOf(OpsNotifyService);
    expect(ref.get(OpsRepository)).toBeInstanceOf(OpsRepository);
    // DESK_OPS (Task 29) resolves but is off: no packet block and no read.
    const deskOps = ref.get(DESK_OPS);
    expect(deskOps).toBeInstanceOf(OpsDeskProvider);
    expect(deskOps.enabled()).toBe(false);
    await expect(deskOps.openTradingIncidents(new Date())).resolves.toEqual([]);
    await new Promise((r) => setTimeout(r, 50));
    expect(b.opsCalls()).toBe(0);
    expect(b.p.$queryRaw).not.toHaveBeenCalled();
  });

  it('OPS_MANAGER=observe: the loop exists and its @Interval is mounted; the trigger allowlist stays empty', async () => {
    ref = (await boot('observe')).ref;
    const loop = ref.get(OpsLoopService, { strict: false });
    expect(loop).toBeInstanceOf(OpsLoopService);
    expect(ref.get(DESK_OPS).enabled()).toBe(true);
    expect(ref.get(SchedulerRegistry).getIntervals()).toHaveLength(1);
    expect(allowSpy).not.toHaveBeenCalled();
  });

  it('OPS_MANAGER=on: the loop runs with the real repairs + diagnoser, and the rerun jobs are allowlisted on the recorder', async () => {
    ref = (await boot('on')).ref;
    expect(ref.get(OpsLoopService, { strict: false })).toBeInstanceOf(OpsLoopService);
    expect(allowSpy).toHaveBeenCalledTimes(1);
    expect(allowSpy).toHaveBeenCalledWith([...OPS_TRIGGER_ALLOWLIST]);
    expect(OPS_TRIGGER_ALLOWLIST).toEqual(
      expect.arrayContaining(['hub-candle-fixup', 'oi-history-backfill', 'InstrumentMasterRefreshCron.refreshDaily', 'BillingSweepService.runDailySweep']),
    );
    // JOB_TRIGGERS (the @Global recorder) reached the repairs: no job is discovered in this module, so the rerun
    // repair reports "job not registered" — not "JOB_TRIGGERS not wired".
    expect(ref.get(JOB_TRIGGERS)).toBe(ref.get(CronRecorderService));
    const rerun = ref.get<Repair[]>(OPS_REPAIRS).find((r) => r.id === 'rerun-job:billing-sweep')!;
    const out = await rerun.run({ incidentId: 'i', contractId: 'c', numbers: {}, now: new Date('2026-11-29T10:00:00Z') });
    expect(out).toMatchObject({ outcome: 'SKIPPED', detail: { reason: 'job not registered' } });
  });

  it('feature services are found lazily across modules; a missing one makes its repair FAIL with the reason, never boot', async () => {
    const candleFixup = jest.fn(async (day: string) => ({ day, filled: 4 }));
    ref = (await boot('on', { hub: { candleFixup } as unknown as Partial<MarketHubService> })).ref;
    const repairs = ref.get<Repair[]>(OPS_REPAIRS);
    const sunday = new Date('2026-11-29T10:00:00Z'); // Sun 15:30 IST: off-session, next open Mon 09:00
    const fix = await repairs.find((r) => r.id === 'rerun-job:hub-candle-fixup')!.run({ incidentId: 'i', contractId: 'c', numbers: { expectedDay: '2026-11-27' }, now: sunday });
    expect(candleFixup).toHaveBeenCalledWith('2026-11-27');
    expect(fix.outcome).toBe('DONE');
    // No DeskMarketAdapter in this app → reseed-levels FAILS with the lookup error.
    const reseed = await repairs.find((r) => r.id === 'reseed-levels')!.run({ incidentId: 'i', contractId: 'c', numbers: { underlying: 'NIFTY' }, now: sunday });
    expect(reseed.outcome).toBe('FAILED');
    expect(String(reseed.detail.error)).toMatch(/DeskMarketAdapter is not available/);
  });
});
