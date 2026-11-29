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
import { bootJobsEnabled } from '../utils/boot-jobs';
import { JobRunRepository } from './job-run.repository';
import { JobRunnerService } from './job-runner.service';
import { runInOutputScope, type RunScope } from './output-count';

/** A job ticking more often than this is sampled: every failure, but one SUCCESS per {@link SAMPLE_SUCCESS_MS}. */
export const HIGH_FREQUENCY_BELOW_MS = 5 * 60_000;
export const SAMPLE_SUCCESS_MS = 30 * 60_000;
/** A sampled job failing every tick writes at most one FAILED row per this, with `failedCount=N` in the error. */
export const SAMPLE_FAILURE_MS = 10 * 60_000;

/** `AiSetupsModule` → `ai-setups`: the stable suffix that tells two same-named `Class.method` jobs apart. */
export function moduleBaseName(moduleClassName: string | undefined): string {
  const base = (moduleClassName ?? '').replace(/Module$/, '');
  return base ? base.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z])([A-Z][a-z])/g, '$1-$2').toLowerCase() : 'unknown';
}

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
  lastFailureRowAt?: number;
  failuresSinceRow?: number;
  /** Calls not yet settled (ticks and triggers). */
  inFlight?: number;
  /** For names and the boot log: `Class.method` and the module it was found in. */
  origin: string;
  moduleBase: string;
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
 * Name: the decorator's `name` if given, else `Class.method`. An unnamed `Class.method` found in more
 * than one module is `Class.method@<module>` on every copy (stable across boots, not discovery order).
 * A `useExisting` alias is the same instance, not another copy: alias wrappers are skipped, one entry per
 * instance (an unnamed @Cron on such a class is warned about — the scheduler does run it once per alias).
 * A name registered twice keeps the LAST registration, as the scheduler does.
 *
 * WHAT A ROW MEANS. `SUCCESS` means the method RETURNED, not that its work succeeded — most jobs here
 * catch and log their own errors, and some skip on a gate (market hours, lease, flags) and return.
 * `FAILED` means it threw. `outputCount` (reportOutput) is how a job says what it actually produced.
 *
 * TRIGGERS. `run(name)` only accepts names on the allowlist given by `setTriggerAllowlist` (empty by
 * default: nothing is triggerable). It refuses (FAILED) while the job is in flight, when BOOT_JOBS=false
 * (the scheduler would not run it either), and reports FAILED when the job's lease was held elsewhere.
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
  private allowlist = new Set<string>();
  /** Kept jobs in discovery (= scheduler registration) order. */
  private ordered: ScheduledJob[] = [];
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
      // The name mapping, once: what each job_runs name stands for.
      const mapping = [...this.jobs.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((j) => (j.name === j.origin || j.name === j.registeredName ? j.name : `${j.name}=${j.origin}`));
      this.logger.log(`cron recorder: ${this.jobs.size} scheduled job(s), ${n} recorded in job_runs: ${mapping.join(', ')}`);
      return n;
    } catch (e) {
      this.logger.warn(`cron recorder not installed: ${describe(e)} — jobs run unrecorded, unchanged`);
      return 0;
    }
  }

  /** The only names `run()` accepts. Replaces the previous list; empty (the default) = nothing triggerable. */
  setTriggerAllowlist(names: string[]): void {
    this.allowlist = new Set(names);
  }

  /** Triggerable names: discovered AND on the allowlist. */
  names(): string[] {
    this.safeDiscover();
    return [...this.jobs.keys()].filter((n) => this.allowlist.has(n)).sort();
  }

  /**
   * Runs the job's scheduled method now, recorded exactly like a tick. 'RAN' only when the method
   * actually executed and returned (a runner-backed job whose lease was held elsewhere is 'FAILED').
   */
  async run(jobName: string): Promise<'RAN' | 'UNKNOWN_JOB' | 'FAILED'> {
    this.safeDiscover();
    const job = this.allowlist.has(jobName) ? this.jobs.get(jobName) : undefined;
    if (!job) return 'UNKNOWN_JOB';
    const refuse = (reason: string): 'FAILED' => {
      this.logger.warn(`triggered job "${jobName}" not run: ${reason}`);
      return 'FAILED';
    };
    if (!bootJobsEnabled()) return refuse('boot-jobs-disabled');
    if ((job.inFlight ?? 0) > 0) return refuse('in-flight');
    const { result, recorded, scope } = this.execute(job, []);
    try {
      await result;
      if (scope.leaseSkipped) return refuse('lease-held');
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
    const found: ScheduledJob[] = [];
    const wrappers = [...this.discovery.getControllers(), ...this.discovery.getProviders()];
    // A `useExisting` alias is another wrapper around the SAME instance: the same jobs, not more of them (and
    // its host module is not where the class lives). Skip the alias wrappers, then keep one entry per instance.
    const seen = new Set<object>();
    for (const wrapper of wrappers) {
      if ((wrapper as { isAlias?: boolean }).isAlias) continue;
      const instance = wrapper.instance as Record<string, unknown> | undefined;
      if (!instance || typeof instance !== 'object' || !Object.getPrototypeOf(instance)) continue;
      if (seen.has(instance)) continue;
      seen.add(instance);
      if (!wrapper.isDependencyTreeStatic()) continue;
      const className = (instance.constructor as { name?: string } | undefined)?.name || String(wrapper.name);
      const moduleBase = moduleBaseName((wrapper as { host?: { metatype?: { name?: string } } }).host?.metatype?.name);
      for (const key of this.scanner.getAllMethodNames(Object.getPrototypeOf(instance))) {
        const method = instance[key];
        if (typeof method !== 'function') continue;
        const type = Reflect.getMetadata(SCHEDULER_TYPE, method) as SchedulerType | undefined;
        const origin = `${className}.${key}`;
        const base = { instance, method: method as Method, origin, moduleBase, lastSampledSuccessAt: Number.NEGATIVE_INFINITY };
        if (type === SchedulerType.CRON) {
          const options = Reflect.getMetadata(SCHEDULE_CRON_OPTIONS, method) as { name?: string } | undefined;
          if (!options) continue;
          found.push({ ...base, name: options.name || origin, kind: 'cron', options, registeredName: options.name || undefined });
        } else if (type === SchedulerType.INTERVAL) {
          const meta = Reflect.getMetadata(SCHEDULE_INTERVAL_OPTIONS, method) as { timeout?: number } | undefined;
          const registeredName = (Reflect.getMetadata(SCHEDULER_NAME, method) as string | undefined) || undefined;
          found.push({
            ...base,
            name: registeredName || origin,
            kind: 'interval',
            registeredName,
            intervalMs: typeof meta?.timeout === 'number' ? meta.timeout : undefined,
          });
        }
      }
    }
    this.assignNames(found);
    const kept = new Set(this.jobs.values());
    this.ordered = found.filter((j) => kept.has(j)); // registration order, for pairing with the scheduler
  }

  /**
   * Stable names. A registered name used twice keeps only the LAST registration — the scheduler's map is
   * keyed by name, so the earlier one never ticks. An unnamed `Class.method` in several modules becomes
   * `Class.method@<module>` on every copy; `#n` only if two copies share a module too.
   */
  private assignNames(found: ScheduledJob[]): void {
    const groups = new Map<string, ScheduledJob[]>();
    for (const j of found) groups.set(`${j.kind}:${j.name}`, [...(groups.get(`${j.kind}:${j.name}`) ?? []), j]);
    for (const group of groups.values()) {
      if (group[0].registeredName) {
        if (group.length > 1) this.logger.warn(`cron recorder: "${group[0].name}" registered ${group.length}× — the scheduler keeps the last`);
        this.put(group[group.length - 1], group[0].name);
      } else if (group.length === 1) {
        this.put(group[0], group[0].name);
      } else {
        for (const j of group) this.put(j, `${j.origin}@${j.moduleBase}`);
      }
    }
  }

  private put(job: ScheduledJob, name: string): void {
    let unique = name;
    for (let i = 2; this.jobs.has(unique); i++) unique = `${name}#${i}`;
    job.name = unique;
    this.jobs.set(unique, job);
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
    const all = this.ordered;
    let n = 0;

    // A named cron is keyed by its name, and the scheduler kept the LAST registration (discover() keeps only
    // that one too). Unnamed crons pair by metadata identity — the scheduler stored the very options object
    // the decorator set — in registration order.
    const namedCron = new Map(all.filter((j) => j.kind === 'cron' && j.registeredName).map((j) => [j.registeredName as string, j]));
    const usedCron = new Set<ScheduledJob>();
    for (const [key, entry] of Object.entries(orch.cronJobs ?? {})) {
      const job =
        namedCron.get(key) ??
        all.find((j) => j.kind === 'cron' && !j.registeredName && !usedCron.has(j) && j.options === entry.options);
      if (!job) {
        // The scheduler holds a second entry for a job already paired: an UNNAMED @Cron on a class with a
        // `useExisting` alias is registered once per wrapper (keyed by randomUUID), so it really fires twice.
        const twin = all.find((j) => j.kind === 'cron' && j.options === entry.options);
        if (twin) this.logger.warn(`cron recorder: "${twin.name}" is scheduled more than once (unnamed @Cron on an aliased provider?) — it fires once per copy; give the @Cron a name`);
        continue;
      }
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
  private execute(job: ScheduledJob, args: unknown[]): { result: Promise<unknown>; recorded: Promise<void>; scope: RunScope } {
    const scope: RunScope = {};
    const startedAt = new Date(this.now());
    let result: Promise<unknown>;
    // In flight from the call until the job settles — shared by scheduled ticks and triggers (run() refuses meanwhile).
    job.inFlight = (job.inFlight ?? 0) + 1;
    try {
      result = Promise.resolve(runInOutputScope(scope, () => job.method.apply(job.instance, args)));
    } catch (err) {
      result = Promise.reject(err);
    }
    const settle = () => {
      job.inFlight = Math.max(0, (job.inFlight ?? 1) - 1);
    };
    result.then(settle, settle);
    let recorded: Promise<void>;
    try {
      recorded = this.record(job, scope, startedAt, result).catch(() => undefined);
    } catch {
      recorded = Promise.resolve();
      result.catch(() => undefined); // the caller still handles it; this only stops a stray rejection here
    }
    return { result, recorded, scope };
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
      const at = finishedAt.getTime();
      if (outcome === 'SUCCESS') {
        if (at - job.lastSampledSuccessAt < SAMPLE_SUCCESS_MS) return;
        job.lastSampledSuccessAt = at;
      } else {
        // First failure gets its row; a job failing every tick then writes at most one row per
        // SAMPLE_FAILURE_MS, carrying how many failures it stands for.
        job.failuresSinceRow = (job.failuresSinceRow ?? 0) + 1;
        if (at - (job.lastFailureRowAt ?? Number.NEGATIVE_INFINITY) < SAMPLE_FAILURE_MS) return;
        const count = job.failuresSinceRow;
        job.failuresSinceRow = 0;
        job.lastFailureRowAt = at;
        if (count > 1) error = `failedCount=${count}: ${describe(error)}`;
      }
      await this.runs.recordCompleted(job.name, startedAt, finishedAt, outcome, error, scope.outputCount);
    } else {
      const id = await idP!;
      // Same rule as the sampled path: the runner's row is the real one. Ours (RUNNING) is dropped, not closed —
      // closing it would leave a second row for the same run.
      if (late) return this.runs.discard(id);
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
