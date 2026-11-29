import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { retentionCutoff, type JobOutcome, type JobRunRecord } from './job-run.types';

/**
 * Minimum gap between prune sweeps.
 *
 * Retention is LAZY on purpose. This program's whole thesis is that a job which
 * silently fails to fire is the dominant failure mode here — so adding a cron
 * to clean up the table that proves jobs fired would be self-defeating. Piggy-
 * backing on write traffic means the pruner runs exactly when the table is
 * growing, and stops when it is not.
 */
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Error strings are capped and whitespace-collapsed — same rule as `/healthz`. */
function describe(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, ' ').slice(0, 200);
}

/**
 * Persists scheduled-run evidence.
 *
 * EVERY WRITE swallows its own failure. Recording is observation, and an
 * observer that can break the thing it observes is worse than no observer: a
 * `job_runs` insert failing during a Neon wake-up must not abort a broker
 * reconcile. A lost row costs one blank cell on a dashboard.
 *
 * The READ (`lastRunPerJob`) deliberately does NOT swallow — see its own
 * docblock. Do not "make it consistent" with the writes; that reintroduces the
 * silent absence this table exists to detect.
 *
 * All timestamps this class writes come from the Node process clock, never the
 * schema's `@default(now())` database clock — see `recordStart`.
 */
@Injectable()
export class JobRunRepository {
  private readonly logger = new Logger(JobRunRepository.name);

  /**
   * Epoch-ms of the last prune sweep. Zero means "never", which is why the
   * first `maybePrune` of a process always sweeps: any real `now` is more than
   * one interval past 0.
   *
   * Per-instance, not shared. On a multi-instance deploy each container sweeps
   * once a day independently — deleting rows already deleted is a no-op, so the
   * duplication costs a cheap query, never correctness.
   */
  private lastPruneAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Opens a row marked RUNNING.
   *
   * The outcome column is written at INSERT, before the job's fate is known,
   * so the opening value must be one that is TRUE at that instant. `SUCCESS`
   * would make a process OOM-killed mid-job (a live risk at 512 MB) leave a
   * permanent row reading "succeeded" — the exact lie this table exists to
   * prevent. `FAILED` would be the opposite lie: every long-running job would
   * read as failed for the whole time it is working correctly.
   *
   * RUNNING stays diagnosable after a crash, too: the row keeps its startedAt
   * and never advances, so a stale RUNNING is visibly a death rather than a
   * job that is merely busy.
   *
   * `startedAt` is set explicitly rather than left to the schema's
   * `@default(now())`. One clock, not two: `recordEnd` subtracts `startedAt`
   * from a `finishedAt` taken on the Node process clock, so a database-clock
   * `startedAt` would make every duration carry the Render-to-Neon skew and
   * could record a fast job as negative. The same skew would also perturb
   * `ORDER BY "startedAt"`, which is how `lastRunPerJob` picks the newest row.
   */
  async recordStart(jobName: string): Promise<string | null> {
    try {
      const row = await this.prisma.jobRun.create({
        data: { jobName, startedAt: new Date(), outcome: 'RUNNING' },
        select: { id: true },
      });
      return row.id;
    } catch (err) {
      this.logger.warn(`job_runs start not recorded for "${jobName}": ${describe(err)}`);
      return null;
    }
  }

  /**
   * Closes an open row. A `null` id (its start was never recorded) is a no-op.
   *
   * The `row ? … : null` duration fallback below is defensive only and cannot
   * actually be observed: if `findUnique` returns null the row does not exist,
   * so the `update` on that same id throws P2025 and is swallowed below. A
   * missing row therefore loses the ENTIRE end-record — outcome, finishedAt and
   * error alike — not merely the duration. The run stays visible as a stale
   * RUNNING, which is the correct reading of a row nobody could close.
   */
  async recordEnd(id: string | null, outcome: JobOutcome, error?: unknown, outputCount?: number): Promise<void> {
    if (!id) return;
    try {
      const finishedAt = new Date();
      const row = await this.prisma.jobRun.findUnique({
        where: { id },
        select: { startedAt: true },
      });
      await this.prisma.jobRun.update({
        where: { id },
        data: {
          finishedAt,
          outcome,
          error: error === undefined ? null : describe(error),
          durationMs: row ? finishedAt.getTime() - row.startedAt.getTime() : null,
          // Written only when the job reported a count (reportOutput), so a run that does not report
          // writes exactly the columns it wrote before the column existed.
          ...(outputCount === undefined ? {} : { outputCount }),
        },
      });
    } catch (err) {
      this.logger.warn(`job_runs end not recorded for row ${id}: ${describe(err)}`);
    }
  }

  /**
   * One already-finished run in a single insert (the cron recorder's sampled high-frequency ticks,
   * which write no RUNNING row). Swallows its failure like every other write here.
   */
  async recordCompleted(
    jobName: string,
    startedAt: Date,
    finishedAt: Date,
    outcome: 'SUCCESS' | 'FAILED',
    error?: unknown,
    outputCount?: number,
  ): Promise<void> {
    try {
      await this.prisma.jobRun.create({
        data: {
          jobName,
          startedAt,
          finishedAt,
          outcome,
          error: error === undefined ? null : describe(error),
          durationMs: finishedAt.getTime() - startedAt.getTime(),
          ...(outputCount === undefined ? {} : { outputCount }),
        },
      });
    } catch (err) {
      this.logger.warn(`job_runs completed run not recorded for "${jobName}": ${describe(err)}`);
    }
  }

  /**
   * Drops a still-RUNNING row this process opened that turned out to be a duplicate (the cron recorder's row for a
   * job that entered JobRunnerService late, which wrote the real row). Only RUNNING rows; a null id is a no-op.
   * Never throws.
   */
  async discard(id: string | null): Promise<void> {
    if (!id) return;
    try {
      await this.prisma.jobRun.deleteMany({ where: { id, outcome: 'RUNNING' } });
    } catch (err) {
      this.logger.warn(`job_runs duplicate row ${id} not dropped: ${describe(err)}`);
    }
  }

  /** A run that deferred to another instance. Recorded, never silent. */
  async recordSkipped(jobName: string): Promise<void> {
    try {
      const now = new Date();
      await this.prisma.jobRun.create({
        data: { jobName, startedAt: now, finishedAt: now, outcome: 'SKIPPED_LEASE', durationMs: 0 },
      });
    } catch (err) {
      this.logger.warn(`job_runs skip not recorded for "${jobName}": ${describe(err)}`);
    }
  }

  /**
   * Newest row per jobName, for the health surface.
   *
   * THIS METHOD MUST THROW. It is the one place in this class that does not
   * swallow, and that is deliberate: a swallowed read returns `[]`, which
   * renders as "no jobs have ever run" — indistinguishable from the exact
   * condition this table exists to detect. It must throw so the caller can
   * state the absence WITH a reason. `HealthDetailService.checkJobs` (Task 7)
   * catches it and emits `unavailable(reason)`. Do not add a
   * `catch { return []; }` here.
   *
   * The raw SQL depends on the Prisma model's `@@map("job_runs")` and on its
   * quoted camelCase column names. `tsc` cannot see either, so renaming the
   * mapping or a field compiles green and fails only in production — update
   * this query alongside any such change. `DISTINCT ON` is also Postgres-only,
   * and is chosen over Prisma's `distinct` because the latter de-duplicates in
   * the query engine AFTER fetching every matching row, which on a 30-day
   * table means pulling the whole table into a 512 MB instance.
   */
  async lastRunPerJob(): Promise<JobRunRecord[]> {
    const rows = await this.prisma.$queryRaw<JobRunRecord[]>`
      SELECT DISTINCT ON ("jobName")
        "jobName", "startedAt", "finishedAt", "outcome"::text as outcome, "error", "durationMs"
      FROM job_runs
      ORDER BY "jobName", "startedAt" DESC
    `;
    return rows;
  }

  async pruneOlderThan(cutoff: Date): Promise<number> {
    try {
      const res = await this.prisma.jobRun.deleteMany({
        where: { startedAt: { lt: cutoff } },
      });
      return res.count;
    } catch (err) {
      this.logger.warn(`job_runs prune failed: ${describe(err)}`);
      return 0;
    }
  }

  /** Convenience for the lazy pruner in Task 9. */
  async pruneExpired(now: Date): Promise<number> {
    return this.pruneOlderThan(retentionCutoff(now));
  }

  /**
   * Prune expired rows at most once per {@link PRUNE_INTERVAL_MS}.
   *
   * MUST NOT REJECT. Its caller fire-and-forgets it (`void`), so a rejection
   * here surfaces as an unhandled promise rejection rather than as a handled
   * error — on Node that is a process-level event, i.e. the pruner taking down
   * the app it was meant to keep tidy. The swallow lives in `pruneOlderThan`,
   * which is why this method can delegate and stay this small; do not add a
   * throwing step above that delegation.
   *
   * `lastPruneAt` advances BEFORE the sweep, not after. A prune that fails
   * (Neon asleep, statement timeout) therefore waits out the full interval
   * instead of being retried on every subsequent job completion — on a platform
   * with 41 job writers, retry-on-every-write would turn one sick database into
   * a storm of failing deleteMany calls against it.
   */
  async maybePrune(now: Date): Promise<number> {
    if (now.getTime() - this.lastPruneAt < PRUNE_INTERVAL_MS) return 0;
    this.lastPruneAt = now.getTime();
    return this.pruneExpired(now);
  }
}
