/**
 * Small shared pieces for contract probes. Probes are READ-ONLY: `$queryRaw` tagged templates only
 * (parameters bound, never interpolated), every query bounded by an indexed time range.
 *
 * Each query starts with a `/* ops:<tag> *\/` comment: it names the probe in pg_stat_statements and
 * lets the contract spec route a mocked `$queryRaw` to the right fixture.
 */
import type { HealthContract, ProbeDeps, ProbeResult, Severity } from '../domain/ops.types';
import { RERUN_JOBS } from '../repairs/rerun-job';

export const MIN_MS = 60_000;
export const HOUR_MS = 60 * MIN_MS;
export const DAY_MS = 24 * HOUR_MS;

/** Re-alert minutes per severity (brief: TRADING 30, DATA 120, HYGIENE 720). */
export const REALERT_MIN: Readonly<Record<Severity, number>> = Object.freeze({ TRADING: 30, DATA: 120, HYGIENE: 720 });

export type Numbers = ProbeResult['numbers'];

export function green(numbers: Numbers, note: string): ProbeResult {
  return { status: 'GREEN', numbers, note };
}

export function red(numbers: Numbers, note: string): ProbeResult {
  return { status: 'RED', numbers, note };
}

/** Minutes after process start in which TRADING freshness contracts are not judged (feeds, reader, desk reconnect). */
export const BOOT_GRACE_MIN = 10;
/** When this process started (specs override `startedAtMs`). */
export const BOOT = { startedAtMs: Date.now() - process.uptime() * 1000 };

/** Minutes since process start when `now` is inside the boot grace, else null. */
export function bootGraceAge(now: Date): number | null {
  const age = (now.getTime() - BOOT.startedAtMs) / MIN_MS;
  return age >= 0 && age < BOOT_GRACE_MIN ? Math.round(age * 10) / 10 : null;
}

/**
 * A freshness contract with the boot grace: GREEN "boot grace" (no query) for the first BOOT_GRACE_MIN minutes after
 * the process started — a deploy restarts the feed, the Telegram reader and the desk, and their first bars / posts /
 * runs need those minutes. Judged normally afterwards.
 */
export function withBootGrace(c: HealthContract): HealthContract {
  const probe = c.probe.bind(c);
  return {
    ...c,
    async probe(deps: ProbeDeps): Promise<ProbeResult> {
      const age = bootGraceAge(deps.now);
      if (age !== null) return green({ bootAgeMin: age, bootGraceMin: BOOT_GRACE_MIN }, `boot grace: process started ${age} min ago`);
      return probe(deps);
    },
  };
}

/** A pg value (Date, ISO text, null) as a Date, or null. */
export function asDate(v: unknown): Date | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A pg count (bigint / number / numeric text) as a number; null/garbage → 0. */
export function asNum(v: unknown): number {
  if (v === null || v === undefined) return 0;
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Whole minutes from `at` to `now` (1 decimal), or null when `at` is null. */
export function ageMin(at: Date | null, now: Date): number | null {
  if (!at) return null;
  return Math.round(((now.getTime() - at.getTime()) / MIN_MS) * 10) / 10;
}

export function iso(at: Date | null): string | null {
  return at ? at.toISOString() : null;
}

/**
 * The jobs contracts name, by Task 4's alias (the `rerun-job:<alias>` repair id). Each alias maps to the
 * `job_runs.jobName` candidates it may be recorded under — Task 4's RERUN_JOBS map (registered name,
 * then the cron recorder's `Class.method`), so a contract reads exactly the rows its repair re-runs.
 */
export const JOB_CANDIDATES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ...RERUN_JOBS,
  /** @Cron name option on SelfReviewCron (not re-runnable as a job; its repair is rerun-self-review-stage). */
  'self-review': ['self-review'],
});

/** The candidate jobNames of an alias (the alias itself when unknown). */
export function jobCandidates(alias: string): string[] {
  return [...(JOB_CANDIDATES[alias] ?? [alias])];
}

/** The repair id that re-runs `alias` (must be one of Task 4's REPAIR_IDS). */
export function rerunJobId(alias: keyof typeof RERUN_JOBS | string): string {
  return `rerun-job:${alias}`;
}
