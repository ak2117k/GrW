import { Injectable } from '@nestjs/common';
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
let resolveSlow: (() => void) | null = null;

@Injectable()
class NightlyJobs {
  @Cron('0 30 1 * * *', { name: 'nightly-export', timeZone: 'Asia/Kolkata' })
  async exportRows(): Promise<number> {
    calls.push('export');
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
      rows.push({ id: `row-${++seq}`, jobName, outcome, error: error === undefined ? null : (error as Error).message, outputCount });
    }),
    recordSkipped: jest.fn(async () => undefined),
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
          new JobRunnerService({ runExclusive: async (_n: string, _t: number, fn: () => Promise<unknown>) => fn() } as never, runs),
        inject: [JobRunRepository],
      })
      .compile();
    recorder = moduleRef.get(CronRecorderService);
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

  it("run('nope') is UNKNOWN_JOB, and runs nothing", async () => {
    await expect(recorder.run('nope')).resolves.toBe('UNKNOWN_JOB');
    expect(calls).toEqual([]);
    expect(repo.rows).toEqual([]);
  });

  it('names() lists every scheduled job by registered name or Class.method', () => {
    expect(recorder.names()).toEqual(['NightlyJobs.sweep', 'Pollers.poll', 'nightly-export', 'runner-backed', 'slow']);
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

  it('without the scheduler (BOOT_JOBS=false) wraps nothing but still triggers by name', async () => {
    calls.length = 0;
    const repo = makeRepo();
    const { discovery, scanner } = discoveryOf(new NightlyJobs({} as never), ['exportRows']);
    const moduleRef = {
      get: () => {
        throw new Error('no SchedulerOrchestrator');
      },
    };
    const recorder = new CronRecorderService(discovery as never, scanner as never, moduleRef as never, repo as never, { jobNames: () => new Set() } as never);
    expect(recorder.install()).toBe(0);
    await expect(recorder.run('nightly-export')).resolves.toBe('RAN');
    expect(repo.rows).toEqual([expect.objectContaining({ jobName: 'nightly-export', outcome: 'SUCCESS', outputCount: 7 })]);
  });
});
