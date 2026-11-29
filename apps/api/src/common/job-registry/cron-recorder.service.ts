import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { DiscoveryService, MetadataScanner, ModuleRef } from '@nestjs/core';
import { SchedulerType } from '@nestjs/schedule/dist/enums/scheduler-type.enum';
import {
  SCHEDULE_CRON_OPTIONS,
  SCHEDULE_INTERVAL_OPTIONS,
  SCHEDULER_NAME,
  SCHEDULER_TYPE,
} from '@nestjs/schedule/dist/schedule.constants';
import { SchedulerOrchestrator } from '@nestjs/schedule/dist/scheduler.orchestrator';
import type { JobTriggers } from '../../modules/ops-manager/domain/ops.types';
import { JobRunRepository } from './job-run.repository';
import { JobRunnerService } from './job-runner.service';
import { runInOutputScope, type RunScope } from './output-count';

/** A job ticking more often than this is sampled: every failure, but one SUCCESS per {@link SAMPLE_SUCCESS_MS}. */
export const HIGH_FREQUENCY_BELOW_MS = 5 * 60_000;
export const SAMPLE_SUCCESS_MS = 30 * 60_000;

type Method = (...args: unknown[]) => unknown;

/** The scheduler's own bookkeeping for one job (`SchedulerOrchestrator.cronJobs[key]` / `.intervals[key]`). */
interface SchedulerEntry {
  target: Method;
  options?: object;
  timeout?: number;
  /** CronJob (cron) or Node Timeout (interval); set once the scheduler has mounted the job. */
  ref?: {
    _callbacks?: unknown[];
    _onTimeout?: unknown;
    nextDates?: (n: number) => Array<{ toMillis?: () => number } | Date>;
  };
}

interface ScheduledJob {
  name: string;
  kind: 'cron' | 'interval';
  instance: object;
  method: Method;
  /** Cron metadata object — the SAME reference the scheduler stored, which is how the two are paired. */
  options?: object;
  /** Explicit `name` from the decorator, if any. */
  registeredName?: string;
  intervalMs?: number;
  entry?: SchedulerEntry;
  /** Undefined = not computed yet; null = unknown (recorded like a normal job). */
  periodMs?: number | null;
  lastSampledSuccessAt: number;
}

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 200);

/**
 * Every `@Cron` / `@Interval` recorded in `job_runs`, and triggerable by name (ops manager, 2026-11-29).
 *
 * WHY IT WRAPS BELOW THE SCHEDULER'S CLOSURE. `@nestjs/schedule` registers each job as
 * `async (...args) => { try { await method.call(instance, ...args) } catch (e) { logger.error(e) } }`.
 * A wrapper around that closure would never see a failure. So the recorder finds each scheduled
 * method itself (the same discovery walk the scheduler's explorer makes), and swaps the scheduler's
 * closure for an identical one — same call, same args, same catch-and-log to the 'Scheduler' logger —
 * that also records. Before the scheduler mounts, the swap is on its entry's `target`; after, on the
 * mounted CronJob's callback / the interval Timeout's callback. Either order of boot hooks works.
 *
 * NEVER CHANGES A JOB. The job is called first, synchronously, exactly as before; recording runs
 * alongside it and is never awaited by the tick, so the tick settles when the job settles, with the
 * job's own result or error. Every write swallows its failure (JobRunRepository); a failure anywhere
 * in the recorder's own code leaves the job unwrapped or unrecorded, never broken.
 *
 * Jobs that go through `JobRunnerService` record themselves and get no second row: the runner marks
 * the current scope synchronously on entry, and its names are skipped.
 *
 * Name: the decorator's `name` if given, else `Class.method`.
 */
@Injectable()
export class CronRecorderService implements OnApplicationBootstrap, JobTriggers {
  private readonly logger = new Logger(CronRecorderService.name);
  /** Same context as the scheduler's explorer, so a failing job logs exactly as it did before. */
  private readonly schedulerLogger = new Logger('Scheduler');
  private readonly jobs = new Map<string, ScheduledJob>();
  private readonly wrapped = new WeakSet<Method>();
  /** Jobs seen entering JobRunnerService only after their first await — not recorded again. */
  private readonly runnerBacked = new Set<string>();
  private discovered = false;
  private installed = false;

  /** Clock seam for the sampling specs. */
  now: () => number = () => Date.now();

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly moduleRef: ModuleRef,
    private readonly runs: JobRunRepository,
    private readonly runner: JobRunnerService,
  ) {}

  onApplicationBootstrap(): void {
    this.install();
  }

  /** Idempotent: a second call wraps nothing twice. Never throws. */
  install(): number {
    if (this.installed) return 0;
    this.installed = true;
    try {
      this.discover();
      const n = this.wrapScheduled();
      this.logger.log(`cron recorder: ${this.jobs.size} scheduled job(s) found, ${n} recorded in job_runs`);
      return n;
    } catch (e) {
      this.logger.warn(`cron recorder not installed: ${describe(e)} — jobs run unrecorded, unchanged`);
      return 0;
    }
  }

  names(): string[] {
    this.safeDiscover();
    return [...this.jobs.keys()].sort();
  }

  /** Runs the job's scheduled method now, recorded exactly like a tick. */
  async run(jobName: string): Promise<'RAN' | 'UNKNOWN_JOB' | 'FAILED'> {
    this.safeDiscover();
    const job = this.jobs.get(jobName);
    if (!job) return 'UNKNOWN_JOB';
    const { result, recorded } = this.execute(job, []);
    try {
      await result;
      return 'RAN';
    } catch (e) {
      this.logger.warn(`triggered job "${jobName}" failed: ${describe(e)}`);
      return 'FAILED';
    } finally {
      await recorded;
    }
  }

  // ---- discovery ----

  private safeDiscover(): void {
    try {
      this.discover();
    } catch (e) {
      this.logger.warn(`cron recorder discovery failed: ${describe(e)}`);
    }
  }

  /** The scheduler explorer's walk, in the same order: controllers, then providers; static trees only. */
  private discover(): void {
    if (this.discovered) return;
    this.discovered = true;
    const wrappers = [...this.discovery.getControllers(), ...this.discovery.getProviders()];
    for (const wrapper of wrappers) {
      const instance = wrapper.instance as Record<string, unknown> | undefined;
      if (!instance || typeof instance !== 'object' || !Object.getPrototypeOf(instance)) continue;
      if (!wrapper.isDependencyTreeStatic()) continue;
      const className = (instance.constructor as { name?: string } | undefined)?.name || String(wrapper.name);
      for (const key of this.scanner.getAllMethodNames(Object.getPrototypeOf(instance))) {
        const method = instance[key];
        if (typeof method !== 'function') continue;
        const type = Reflect.getMetadata(SCHEDULER_TYPE, method) as SchedulerType | undefined;
        if (type === SchedulerType.CRON) {
          const options = Reflect.getMetadata(SCHEDULE_CRON_OPTIONS, method) as { name?: string } | undefined;
          if (!options) continue;
          this.add({
            name: options.name || `${className}.${key}`,
            kind: 'cron',
            instance,
            method: method as Method,
            options,
            registeredName: options.name || undefined,
            lastSampledSuccessAt: Number.NEGATIVE_INFINITY,
          });
        } else if (type === SchedulerType.INTERVAL) {
          const meta = Reflect.getMetadata(SCHEDULE_INTERVAL_OPTIONS, method) as { timeout?: number } | undefined;
          const registeredName = (Reflect.getMetadata(SCHEDULER_NAME, method) as string | undefined) || undefined;
          this.add({
            name: registeredName || `${className}.${key}`,
            kind: 'interval',
            instance,
            method: method as Method,
            registeredName,
            intervalMs: typeof meta?.timeout === 'number' ? meta.timeout : undefined,
            lastSampledSuccessAt: Number.NEGATIVE_INFINITY,
          });
        }
      }
    }
  }

  private add(job: ScheduledJob): void {
    let name = job.name;
    for (let i = 2; this.jobs.has(name); i++) name = `${job.name}#${i}`;
    job.name = name;
    this.jobs.set(name, job);
  }

  // ---- wrapping ----

  private orchestrator(): { cronJobs?: Record<string, SchedulerEntry>; intervals?: Record<string, SchedulerEntry> } | null {
    try {
      return this.moduleRef.get(SchedulerOrchestrator, { strict: false }) as never;
    } catch {
      return null; // ScheduleModule not loaded (BOOT_JOBS=false): nothing ticks, triggers still work.
    }
  }

  private wrapScheduled(): number {
    const orch = this.orchestrator();
    if (!orch) return 0;
    const all = [...this.jobs.values()];
    let n = 0;

    // Crons pair by metadata identity: the scheduler stored the very options object the decorator set.
    const usedCron = new Set<ScheduledJob>();
    for (const entry of Object.values(orch.cronJobs ?? {})) {
      const job = all.find((j) => j.kind === 'cron' && !usedCron.has(j) && j.options === entry.options);
      if (!job) continue;
      usedCron.add(job);
      if (this.swap(entry, job)) n++;
    }

    // Intervals: a named one is keyed by its name; unnamed ones pair in registration order, checked on the period.
    const named = new Map(all.filter((j) => j.kind === 'interval' && j.registeredName).map((j) => [j.registeredName as string, j]));
    const unnamed = all.filter((j) => j.kind === 'interval' && !j.registeredName);
    let next = 0;
    let inOrder = true;
    for (const [key, entry] of Object.entries(orch.intervals ?? {})) {
      let job = named.get(key);
      if (!job) {
        const candidate = unnamed[next];
        if (!inOrder || !candidate || candidate.intervalMs !== entry.timeout) {
          if (inOrder) this.logger.warn(`cron recorder: interval ${key} not matched to a method — left unrecorded`);
          inOrder = false;
          continue;
        }
        next++;
        job = candidate;
      }
      if (this.swap(entry, job)) n++;
    }
    return n;
  }

  /** Replaces the scheduler's closure with the recording one. False (job untouched) when anything looks unexpected. */
  private swap(entry: SchedulerEntry, job: ScheduledJob): boolean {
    const original = entry.target;
    if (typeof original !== 'function' || this.wrapped.has(original)) return false;
    const tick = this.tickFor(job);
    const ref = entry.ref;
    if (ref) {
      if (job.kind === 'cron') {
        const i = Array.isArray(ref._callbacks) ? ref._callbacks.indexOf(original) : -1;
        if (i < 0) return this.unmatched(job);
        ref._callbacks![i] = tick;
      } else {
        if (ref._onTimeout !== original) return this.unmatched(job);
        ref._onTimeout = tick;
      }
    }
    entry.target = tick;
    job.entry = entry;
    return true;
  }

  private unmatched(job: ScheduledJob): false {
    this.logger.warn(`cron recorder: "${job.name}" is mounted in an unexpected shape — left unrecorded`);
    return false;
  }

  /** The scheduler explorer's closure, plus recording. */
  private tickFor(job: ScheduledJob): Method {
    const tick = async (...args: unknown[]): Promise<void> => {
      const { result, recorded } = this.execute(job, args);
      void recorded;
      try {
        await result;
      } catch (error) {
        this.schedulerLogger.error(error);
      }
    };
    this.wrapped.add(tick);
    return tick;
  }

  // ---- recording ----

  /**
   * Calls the job (synchronously, first) and starts its recording alongside. `result` is the job's own
   * promise; `recorded` never rejects.
   */
  private execute(job: ScheduledJob, args: unknown[]): { result: Promise<unknown>; recorded: Promise<void> } {
    const scope: RunScope = {};
    const startedAt = new Date(this.now());
    let result: Promise<unknown>;
    try {
      result = Promise.resolve(runInOutputScope(scope, () => job.method.apply(job.instance, args)));
    } catch (err) {
      result = Promise.reject(err);
    }
    let recorded: Promise<void>;
    try {
      recorded = this.record(job, scope, startedAt, result).catch(() => undefined);
    } catch {
      recorded = Promise.resolve();
      result.catch(() => undefined); // the caller still handles it; this only stops a stray rejection here
    }
    return { result, recorded };
  }

  private selfRecorded(job: ScheduledJob, scope: RunScope): boolean {
    return !!scope.runnerEntered || this.runnerBacked.has(job.name) || this.runner.jobNames().has(job.name);
  }

  private async record(job: ScheduledJob, scope: RunScope, startedAt: Date, result: Promise<unknown>): Promise<void> {
    if (this.selfRecorded(job, scope)) return;
    const period = this.periodOf(job);
    const sampled = period !== null && period < HIGH_FREQUENCY_BELOW_MS;
    const idP = sampled ? null : this.runs.recordStart(job.name);

    let outcome: 'SUCCESS' | 'FAILED' = 'SUCCESS';
    let error: unknown;
    try {
      await result;
    } catch (err) {
      outcome = 'FAILED';
      error = err;
    }
    const finishedAt = new Date(this.now());
    // Entered the runner after its first await: the runner wrote the real row. Learned, so later ticks skip.
    const late = !!scope.runnerEntered;
    if (late) this.runnerBacked.add(job.name);

    if (sampled) {
      if (late) return;
      if (outcome === 'SUCCESS') {
        if (finishedAt.getTime() - job.lastSampledSuccessAt < SAMPLE_SUCCESS_MS) return;
        job.lastSampledSuccessAt = finishedAt.getTime();
      }
      await this.runs.recordCompleted(job.name, startedAt, finishedAt, outcome, error, scope.outputCount);
    } else {
      const id = await idP!;
      await this.runs.recordEnd(id, outcome, error, scope.outputCount);
    }
    void this.runs.maybePrune(new Date()).catch(() => undefined);
  }

  /** Shortest gap between the job's next few ticks; null when unknown. */
  private periodOf(job: ScheduledJob): number | null {
    if (job.periodMs !== undefined) return job.periodMs;
    if (job.kind === 'interval') return (job.periodMs = job.intervalMs ?? null);
    const ref = job.entry?.ref;
    if (!ref || typeof ref.nextDates !== 'function') return null; // not mounted yet (a trigger before boot)
    let period: number | null = null;
    try {
      const at = ref.nextDates(6).map((d) => (d instanceof Date ? d.getTime() : typeof d?.toMillis === 'function' ? d.toMillis() : NaN));
      for (let i = 1; i < at.length; i++) {
        const gap = at[i] - at[i - 1];
        if (Number.isFinite(gap) && gap > 0 && (period === null || gap < period)) period = gap;
      }
    } catch {
      period = null;
    }
    return (job.periodMs = period);
  }
}
