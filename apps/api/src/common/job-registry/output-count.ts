import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-run scope for one recorded scheduled run (ops manager, 2026-11-29).
 *
 * AsyncLocalStorage carries it through every `await` of the job, so a job can
 * say how much it produced (`reportOutput`) without the recorder threading an
 * argument through its signature. Outside a recorded run there is no scope and
 * every function here is a no-op.
 */
export interface RunScope {
  /** Rows/items the run produced, as last reported. Undefined = the job did not report. */
  outputCount?: number;
  /**
   * Set when `JobRunnerService.run` is entered inside this scope. The cron
   * recorder reads it to leave a job that records itself alone (no second row).
   */
  runnerEntered?: boolean;
  /** Set when `JobRunnerService.run` inside this scope did not run its job because the lease was held elsewhere. */
  leaseSkipped?: boolean;
}

const storage = new AsyncLocalStorage<RunScope>();

/** Postgres INT is 32-bit; a count past it is clamped rather than failing the end-record. */
const INT_MAX = 2_147_483_647;

/** Runs `fn` with `scope` as the current run scope. `fn` is called synchronously; its result is returned unchanged. */
export function runInOutputScope<T>(scope: RunScope, fn: () => T): T {
  return storage.run(scope, fn);
}

/**
 * Report how many rows/items the current recorded run produced. Last call wins.
 *
 * NEVER THROWS and never changes the job: it is called from inside production
 * jobs, and observation must not be able to break the thing it observes. A
 * non-finite or negative value is ignored; a fraction is rounded.
 */
export function reportOutput(n: number): void {
  try {
    const scope = storage.getStore();
    if (!scope) return;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return;
    scope.outputCount = Math.min(Math.round(n), INT_MAX);
  } catch {
    // Observation only — never let it reach the job.
  }
}

/** Called by `JobRunnerService.run` when the lease was held elsewhere and the job did not run. Never throws. */
export function markLeaseSkipped(): void {
  try {
    const scope = storage.getStore();
    if (scope) scope.leaseSkipped = true;
  } catch {
    // Observation only.
  }
}

/** Called synchronously at the top of `JobRunnerService.run`. Never throws. */
export function markRunnerEntered(): void {
  try {
    const scope = storage.getStore();
    if (scope) scope.runnerEntered = true;
  } catch {
    // Observation only.
  }
}
