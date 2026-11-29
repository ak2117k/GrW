import { Injectable, Logger } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { Cron, Interval, ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { DiscoveryModule } from '@nestjs/core';
import { CronRecorderService, SAMPLE_SUCCESS_MS } from './cron-recorder.service';
import { JobRunRepository } from './job-run.repository';
import { JobRunnerService } from './job-runner.service';
import { reportOutput } from './output-count';

/*
 * Real @nestjs/schedule (explorer + orchestrator + registry), so the specs prove the recorder against the
 * scheduler it actually wraps, not a model of it. Ticks are fired by hand: CronJob.fireOnTick() and the
 * interval Timeout's callback — exactly what the timers would call.
 */

const calls: string[] = [];
let failNext = false;
let failAlways = false;
let leaseHeld = false;
let resolveSlow: (() => void) | null = null;

@Injectable()
class NightlyJobs {
  tag = '';

  @Cron('0 30 1 * * *', { name: 'nightly-export', timeZone: 'Asia/Kolkata' })
  async exportRows(): Promise<number> {
    calls.push(`export${this.tag}`);
    await Promise.resolve();
    reportOutput(7);
    return 7;
  }

  // Unnamed: recorded as Class.method.
  @Cron('0 0 3 * * *')
  async sweep(): Promise<void> {
    calls.push('sweep');
    await Promise.resolve();
    if (failNext) {
      failNext = false;
      throw new Error('sweep broke');
    }
  }

  @Cron('0 45 2 * * *', { name: 'runner-backed' })
  async viaRunner(): Promise<void> {
    calls.push('runner');
    await this.runner.run('runner-backed', { ttlMs: 1000, onRedisError: 'run-anyway' }, async () => {
      reportOutput(3);
    });
  }

  // Enters the runner only AFTER its first await: the recorder has already written its RUNNING row.
  @Cron('0 50 2 * * *', { name: 'late-runner' })
  async lateRunner(): Promise<void> {
    calls.push('late');
    await Promise.resolve();
    await this.runner.run('late-runner', { ttlMs: 1000, onRedisError: 'run-anyway' }, async () => {
      reportOutput(5);
    });
  }

  @Cron('0 0 4 * * *', { name: 'slow' })
  slow(): Promise<string> {
    calls.push('slow');
    return new Promise((r) => (resolveSlow = () => r('done')));
  }

  constructor(private readonly runner: JobRunnerService) {}
}

@Injectable()
class Pollers {
  // Unnamed 30 s interval: high frequency, sampled.
  @Interval(30_000)
  poll(): void {
    calls.push('poll');
    if (failAlways) throw new Error('poll down');
    if (failNext) {
      failNext = false;
      throw new Error('poll broke');
    }
  }
}

function makeRepo() {
  const rows: Array<Record<string, unknown>> = [];
  let seq = 0;
  const repo = {
    rows,
    recordStart: jest.fn(async (jobName: string) => {
      const id = `row-${++seq}`;
      rows.push({ id, jobName, outcome: 'RUNNING' });
      return id;
    }),
    recordEnd: jest.fn(async (id: string | null, outcome: string, error?: unknown, outputCount?: number) => {
      const row = rows.find((r) => r.id === id);
      if (row) Object.assign(row, { outcome, error: error === undefined ? null : String((error as Error).message ?? error), outputCount });
    }),
    recordCompleted: jest.fn(async (jobName: string, _s: Date, _f: Date, outcome: string, error?: unknown, outputCount?: number) => {
      rows.push({ id: `row-${++seq}`, jobName, outcome, error: error === undefined ? null : error instanceof Error ? error.message : String(error), outputCount });
    }),
    recordSkipped: jest.fn(async () => undefined),
    discard: jest.fn(async (id: string | null) => {
      const i = rows.findIndex((r) => r.id === id && r.outcome === 'RUNNING');
      if (i >= 0) rows.splice(i, 1);
    }),
    maybePrune: jest.fn(async () => 0),
  };
  return repo;
}

const flush = () => new Promise((r) => setImmediate(r));

describe('CronRecorderService', () => {
  let moduleRef: TestingModule;
  let recorder: CronRecorderService;
  let registry: SchedulerRegistry;
  let repo: ReturnType<typeof makeRepo>;
  let clock: number;

  beforeEach(async () => {
    calls.length = 0;
    failNext = false;
    failAlways = false;
    leaseHeld = false;
    repo = makeRepo();
    moduleRef = await Test.createTestingModule({
      imports: [ScheduleModule.forRoot(), DiscoveryModule],
      providers: [
        NightlyJobs,
        Pollers,
        CronRecorderService,
        JobRunnerService,
        { provide: JobRunRepository, useValue: repo },
      ],
    })
      .overrideProvider(JobRunnerService)
      .useFactory({
        factory: (runs: JobRunRepository) =>
          new JobRunnerService(
            { runExclusive: async (_n: string, _t: number, fn: () => Promise<unknown>) => (leaseHeld ? null : fn()) } as never,
            runs,
          ),
        inject: [JobRunRepository],
      })
      .compile();
    recorder = moduleRef.get(CronRecorderService);
    recorder.setTriggerAllowlist(['nightly-export', 'NightlyJobs.sweep', 'runner-backed', 'slow']);
    clock = Date.UTC(2026, 10, 29, 20, 0, 0);
    recorder.now = () => clock;
    await moduleRef.init(); // boot hooks: scheduler mounts, recorder installs (either order)
    registry = moduleRef.get(SchedulerRegistry);
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  const fireCron = async (name: string) => {
    await registry.getCronJob(name).fireOnTick();
    await flush();
    await flush();
  };
  const intervalTimer = () => {
    const keys = registry.getIntervals();
    expect(keys).toHaveLength(1);
    return registry.getInterval(keys[0]) as unknown as { _onTimeout: () => Promise<void> };
  };

  it('a wrapped cron writes RUNNING then SUCCESS with outputCount from reportOutput(7)', async () => {
    await registry.getCronJob('nightly-export').fireOnTick();
    expect(calls).toEqual(['export']);
    expect(repo.recordStart).toHaveBeenCalledWith('nightly-export');
    await flush();
    await flush();
    expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'nightly-export', outcome: 'SUCCESS', outputCount: 7, error: null })]);
  });

  it('a throwing cron writes FAILED and still rethrows to the scheduler (which logs it, as before)', async () => {
    failNext = true;
    const logged = jest.spyOn((recorder as unknown as { schedulerLogger: { error: (e: unknown) => void } }).schedulerLogger, 'error').mockImplementation(() => undefined);
    const key = [...registry.getCronJobs().entries()].find(([, j]) => j.cronTime.source === '0 0 3 * * *')![0];
    await fireCron(key);
    expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'NightlyJobs.sweep', outcome: 'FAILED', error: 'sweep broke' })]);
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ message: 'sweep broke' }));
  });

  it('a triggered throwing job returns FAILED with a FAILED row', async () => {
    failNext = true;
    await expect(recorder.run('NightlyJobs.sweep')).resolves.toBe('FAILED');
    expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'NightlyJobs.sweep', outcome: 'FAILED' })]);
  });

  it('a 30 s interval writes one SUCCESS per 30 min, and every failure', async () => {
    const timer = intervalTimer();
    for (let i = 0; i < 60; i++) {
      await timer._onTimeout();
      await flush();
      clock += 30_000;
    }
    expect(calls.filter((c) => c === 'poll')).toHaveLength(60);
    expect(repo.recordStart).not.toHaveBeenCalled();
    expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'Pollers.poll', outcome: 'SUCCESS' })]);

    failNext = true;
    await timer._onTimeout();
    await flush();
    expect(repo.rows.filter((r) => r.outcome === 'FAILED')).toHaveLength(1);

    clock += SAMPLE_SUCCESS_MS; // past the 30-min window from the first success
    await timer._onTimeout();
    await flush();
    expect(repo.rows.filter((r) => r.outcome === 'SUCCESS')).toHaveLength(2);
  });

  it('a job already on JobRunnerService gets no second row; its own row carries reportOutput', async () => {
    await fireCron('runner-backed');
    await recorder.run('runner-backed');
    expect(calls).toEqual(['runner', 'runner']);
    expect(repo.rows).toHaveLength(2);
    expect(repo.rows.every((r) => r.jobName === 'runner-backed' && r.outcome === 'SUCCESS' && r.outputCount === 3)).toBe(true);
  });

  it('M2: a non-sampled job that enters the runner late leaves only the runner row (its own RUNNING row is dropped), then is learned', async () => {
    await fireCron('late-runner');
    // row-1 = the recorder's own RUNNING row (written before the job's first await); row-2 = the runner's.
    expect(repo.recordEnd.mock.calls.map(([id]) => id)).toEqual(['row-2']);
    expect(repo.discard).toHaveBeenCalledWith('row-1');
    expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'late-runner', outcome: 'SUCCESS', outputCount: 5 })]);
    await fireCron('late-runner');
    expect(repo.recordStart).toHaveBeenCalledTimes(3); // ours + the runner's on tick 1; only the runner's on tick 2
    expect(repo.rows).toHaveLength(2);
    expect(repo.rows.every((r) => r.outcome === 'SUCCESS')).toBe(true);
  });

  it("run('nope') is UNKNOWN_JOB, and runs nothing", async () => {
    await expect(recorder.run('nope')).resolves.toBe('UNKNOWN_JOB');
    expect(calls).toEqual([]);
    expect(repo.rows).toEqual([]);
  });

  it('names() lists the triggerable jobs: discovered AND on the allowlist', () => {
    recorder.setTriggerAllowlist(['NightlyJobs.sweep', 'nightly-export', 'not-a-job']);
    expect(recorder.names()).toEqual(['NightlyJobs.sweep', 'nightly-export']);
  });

  it('a job not on the trigger allowlist is UNKNOWN_JOB and does not run (default allowlist is empty)', async () => {
    await expect(recorder.run('Pollers.poll')).resolves.toBe('UNKNOWN_JOB');
    recorder.setTriggerAllowlist([]);
    await expect(recorder.run('nightly-export')).resolves.toBe('UNKNOWN_JOB');
    expect(calls).toEqual([]);
  });

  it('run() while a tick of the same job is in flight is FAILED (in-flight) and calls nothing a second time', async () => {
    const warn = jest.spyOn((recorder as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn');
    const tick = registry.getCronJob('slow').fireOnTick();
    expect(calls).toEqual(['slow']);
    await expect(recorder.run('slow')).resolves.toBe('FAILED');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('in-flight'));
    expect(calls).toEqual(['slow']);
    resolveSlow!();
    await tick;
    await flush();
    // Once the tick has settled the job is triggerable again.
    const again = recorder.run('slow');
    resolveSlow!();
    await expect(again).resolves.toBe('RAN');
    expect(calls).toEqual(['slow', 'slow']);
  });

  it('a runner-backed job skipped on its lease is FAILED (lease-held), not RAN', async () => {
    leaseHeld = true;
    const warn = jest.spyOn((recorder as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn');
    await expect(recorder.run('runner-backed')).resolves.toBe('FAILED');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('lease-held'));
    expect(repo.recordSkipped).toHaveBeenCalledWith('runner-backed');
  });

  it('BOOT_JOBS=false: run() refuses (FAILED) and calls nothing, as the scheduler would not run it either', async () => {
    process.env.BOOT_JOBS = 'false';
    try {
      await expect(recorder.run('nightly-export')).resolves.toBe('FAILED');
      expect(calls).toEqual([]);
    } finally {
      delete process.env.BOOT_JOBS;
    }
  });

  it('a sampled job writes its first failure, then at most one FAILED row per 10 min carrying failedCount', async () => {
    const timer = intervalTimer();
    failAlways = true;
    for (let i = 0; i < 20; i++) {
      await timer._onTimeout(); // 20 failures over 10 min
      await flush();
      clock += 30_000;
    }
    const failed = () => repo.rows.filter((r) => r.outcome === 'FAILED');
    expect(failed()).toHaveLength(1);
    expect(failed()[0].error).toBe('poll down');
    await timer._onTimeout(); // 10 min after the first row: one more row, counting the 20 since it
    await flush();
    expect(failed()).toHaveLength(2);
    expect(failed()[1].error).toBe('failedCount=20: poll down');
  });

  it('run(name) invokes the job with the same recording', async () => {
    await expect(recorder.run('nightly-export')).resolves.toBe('RAN');
    expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'nightly-export', outcome: 'SUCCESS', outputCount: 7 })]);
  });

  it('never changes timing: the tick settles with the job, not with the recording', async () => {
    let releaseStart: (id: string) => void = () => undefined;
    repo.recordStart.mockImplementationOnce(() => new Promise<string>((r) => (releaseStart = r)));
    const job = registry.getCronJob('slow');
    let settled = false;
    const tick = job.fireOnTick().then(() => (settled = true));
    expect(calls).toEqual(['slow']); // called at once, before any recording await
    resolveSlow!();
    await tick;
    expect(settled).toBe(true); // although recordStart has not even resolved yet
    releaseStart('row-x');
  });

  it('a recorder write failure never fails the job', async () => {
    repo.recordStart.mockRejectedValueOnce(new Error('db down'));
    await expect(recorder.run('nightly-export')).resolves.toBe('RAN');
    expect(calls).toEqual(['export']);
  });

  it('install() twice wraps nothing twice (one row per tick)', async () => {
    expect(recorder.install()).toBe(0);
    await fireCron('nightly-export');
    expect(calls).toEqual(['export']);
    expect(repo.rows).toHaveLength(1);
  });
});

describe('CronRecorderService installed before the scheduler mounts', () => {
  const discoveryOf = (instance: object, methods: string[]) => ({
    discovery: { getControllers: () => [], getProviders: () => [{ instance, name: 'NightlyJobs', isDependencyTreeStatic: () => true }] },
    scanner: { getAllMethodNames: () => methods },
  });

  it('swaps the scheduler entry target, so the job the scheduler later mounts records', async () => {
    calls.length = 0;
    const repo = makeRepo();
    const instance = new NightlyJobs({} as never);
    const options = Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', Object.getPrototypeOf(instance).exportRows);
    const original = jest.fn(async () => undefined);
    const entry: { target: (...a: unknown[]) => Promise<void>; options: object } = { target: original, options };
    const orchestrator = { cronJobs: { 'nightly-export': entry }, intervals: {} };
    const { discovery, scanner } = discoveryOf(instance, ['exportRows', 'sweep', 'viaRunner', 'slow']);
    const runner = { jobNames: () => new Set<string>() };
    const recorder = new CronRecorderService(discovery as never, scanner as never, { get: () => orchestrator } as never, repo as never, runner as never);

    expect(recorder.install()).toBe(1);
    expect(entry.target).not.toBe(original);
    await entry.target(); // what mountCron would hand to the CronJob
    await flush();
    expect(original).not.toHaveBeenCalled();
    expect(calls).toEqual(['export']);
    expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'nightly-export', outcome: 'SUCCESS', outputCount: 7 })]);
    expect(recorder.install()).toBe(0);
  });

  it('without the scheduler module loaded wraps nothing but still triggers by name', async () => {
    calls.length = 0;
    const repo = makeRepo();
    const { discovery, scanner } = discoveryOf(new NightlyJobs({} as never), ['exportRows']);
    const moduleRef = {
      get: () => {
        throw new Error('no SchedulerOrchestrator');
      },
    };
    const recorder = new CronRecorderService(discovery as never, scanner as never, moduleRef as never, repo as never, { jobNames: () => new Set() } as never);
    recorder.setTriggerAllowlist(['nightly-export']);
    expect(recorder.install()).toBe(0);
    await expect(recorder.run('nightly-export')).resolves.toBe('RAN');
    expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'nightly-export', outcome: 'SUCCESS', outputCount: 7 })]);
  });

  const host = (moduleClass: string) => ({ metatype: { name: moduleClass } });

  it('a named job registered twice pairs with the LAST instance (the one the scheduler kept)', async () => {
    calls.length = 0;
    const repo = makeRepo();
    const a = new NightlyJobs({} as never);
    const b = new NightlyJobs({} as never);
    a.tag = 'A';
    b.tag = 'B';
    const options = Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', Object.getPrototypeOf(a).exportRows);
    const entry: { target: (...x: unknown[]) => Promise<void>; options: object } = { target: jest.fn(async () => undefined), options };
    const discovery = {
      getControllers: () => [],
      getProviders: () => [
        { instance: a, name: 'NightlyJobs', host: host('FirstModule'), isDependencyTreeStatic: () => true },
        { instance: b, name: 'NightlyJobs', host: host('SecondModule'), isDependencyTreeStatic: () => true },
      ],
    };
    const recorder = new CronRecorderService(
      discovery as never,
      { getAllMethodNames: () => ['exportRows'] } as never,
      { get: () => ({ cronJobs: { 'nightly-export': entry }, intervals: {} }) } as never,
      repo as never,
      { jobNames: () => new Set() } as never,
    );
    recorder.setTriggerAllowlist(['nightly-export']);
    expect(recorder.install()).toBe(1);
    await entry.target();
    await flush();
    expect(calls).toEqual(['exportB']);
    expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'nightly-export' })]);
    await recorder.run('nightly-export');
    expect(calls).toEqual(['exportB', 'exportB']);
  });

  it('an unnamed Class.method in two modules gets a stable @module suffix on both, not a discovery-order #2', () => {
    const p1 = new Pollers();
    const p2 = new Pollers();
    const discovery = {
      getControllers: () => [],
      getProviders: () => [
        { instance: p2, name: 'Pollers', host: host('StockMonitorModule'), isDependencyTreeStatic: () => true },
        { instance: p1, name: 'Pollers', host: host('AiSetupsModule'), isDependencyTreeStatic: () => true },
      ],
    };
    const recorder = new CronRecorderService(
      discovery as never,
      { getAllMethodNames: () => ['poll'] } as never,
      { get: () => ({ cronJobs: {}, intervals: {} }) } as never,
      makeRepo() as never,
      { jobNames: () => new Set() } as never,
    );
    recorder.setTriggerAllowlist(['Pollers.poll@ai-setups', 'Pollers.poll@stock-monitor', 'Pollers.poll']);
    recorder.install();
    expect(recorder.names()).toEqual(['Pollers.poll@ai-setups', 'Pollers.poll@stock-monitor']);
  });

  describe('a class also provided through useExisting aliases (the same instance, more wrappers)', () => {
    const ALIAS_A = Symbol('ALIAS_A');
    const ALIAS_B = Symbol('ALIAS_B');

    @Injectable()
    class AliasedJobs {
      @Cron('0 15 0 * * 2-6', { name: 'aliased-named' })
      fixup(): void {
        calls.push('fixup');
      }
    }

    it('records each job once under its plain name: no "registered N×" warning, no @module copies', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const repo = makeRepo();
      const mod = await Test.createTestingModule({
        imports: [ScheduleModule.forRoot(), DiscoveryModule],
        providers: [
          AliasedJobs,
          { provide: ALIAS_A, useExisting: AliasedJobs },
          { provide: ALIAS_B, useExisting: AliasedJobs },
          CronRecorderService,
          { provide: JobRunnerService, useValue: { jobNames: () => new Set() } },
          { provide: JobRunRepository, useValue: repo },
        ],
      }).compile();
      try {
        const rec = mod.get(CronRecorderService);
        rec.setTriggerAllowlist(['aliased-named']);
        await mod.init();
        expect(rec.names()).toEqual(['aliased-named']);
        const warnings = warn.mock.calls.map((c) => String(c[0]));
        expect(warnings.filter((w) => /registered \d+×/.test(w))).toEqual([]);
        const mapping = log.mock.calls.map((c) => String(c[0])).find((m) => m.startsWith('cron recorder:')) ?? '';
        expect(mapping).toContain('1 scheduled job(s), 1 recorded');
        // The scheduler kept one entry for the named job (an alias overwrites the same key), and it is recorded.
        calls.length = 0;
        await mod.get(SchedulerRegistry).getCronJob('aliased-named').fireOnTick();
        await flush();
        await flush();
        expect(calls).toEqual(['fixup']);
        expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'aliased-named', outcome: 'SUCCESS' })]);
      } finally {
        await mod.close();
        warn.mockRestore();
        log.mockRestore();
      }
    });

    it('an UNNAMED @Cron on an aliased class (which the scheduler really runs twice) is recorded once and warned about', async () => {
      @Injectable()
      class UnnamedAliased {
        @Cron('0 0 5 * * *')
        sweep(): void {
          calls.push('unnamed');
        }
      }
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const mod = await Test.createTestingModule({
        imports: [ScheduleModule.forRoot(), DiscoveryModule],
        providers: [
          UnnamedAliased,
          { provide: ALIAS_A, useExisting: UnnamedAliased },
          CronRecorderService,
          { provide: JobRunnerService, useValue: { jobNames: () => new Set() } },
          { provide: JobRunRepository, useValue: makeRepo() },
        ],
      }).compile();
      try {
        const rec = mod.get(CronRecorderService);
        rec.setTriggerAllowlist(['UnnamedAliased.sweep', 'UnnamedAliased.sweep@unknown']);
        await mod.init();
        expect(mod.get(SchedulerRegistry).getCronJobs().size).toBe(2); // the double-run itself
        expect(rec.names()).toEqual(['UnnamedAliased.sweep']);
        expect(warn.mock.calls.map((c) => String(c[0])).some((w) => w.includes('"UnnamedAliased.sweep" is scheduled more than once'))).toBe(true);
      } finally {
        await mod.close();
        warn.mockRestore();
      }
    });

    it('an unnamed job on an aliased instance is one job, named Class.method — not Class.method@module ×N', () => {
      const p = new Pollers();
      const discovery = {
        getControllers: () => [],
        getProviders: () => [
          { instance: p, name: 'POLLERS_ALIAS', host: host('SentinelModule'), isAlias: true, isDependencyTreeStatic: () => true },
          { instance: p, name: 'Pollers', host: host('StockMonitorModule'), isDependencyTreeStatic: () => true },
          // The same instance again without the flag (e.g. a factory handing back the instance): still one job.
          { instance: p, name: 'OTHER_TOKEN', host: host('AiSetupsModule'), isDependencyTreeStatic: () => true },
        ],
      };
      const recorder = new CronRecorderService(
        discovery as never,
        { getAllMethodNames: () => ['poll'] } as never,
        { get: () => ({ cronJobs: {}, intervals: {} }) } as never,
        makeRepo() as never,
        { jobNames: () => new Set() } as never,
      );
      recorder.setTriggerAllowlist(['Pollers.poll', 'Pollers.poll@stock-monitor', 'Pollers.poll@sentinel']);
      recorder.install();
      expect(recorder.names()).toEqual(['Pollers.poll']);
    });
  });
});
