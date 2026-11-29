/**
 * Small shared pieces for contract probes. Probes are READ-ONLY: `$queryRaw` tagged templates only
 * (parameters bound, never interpolated), every query bounded by an indexed time range.
 *
 * Each query starts with a `/* ops:<tag> *\/` comment: it names the probe in pg_stat_statements and
 * lets the contract spec route a mocked `$queryRaw` to the right fixture.
 */
import type { ProbeResult, Severity } from '../domain/ops.types';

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
 * `job_runs.jobName` of the jobs contracts and repairs name. Existing registered names where the job
 * already has one (JobRunnerService name or the @Cron `name` option); otherwise the `Class.method` name
 * the cron recorder (Task 5) gives it.
 */
export const JOB_NAMES = Object.freeze({
  hubCandleFixup: 'hub-candle-fixup',
  oiHistoryBackfill: 'oi-history-backfill',
  selfReview: 'self-review',
  /** systemd grw-mbm-export on the VPS (scripts/ops/mbm-export.sh) — the host script must record it. */
  mbmExport: 'mbm-export',
  billingSweep: 'BillingSweepService.runDailySweep',
  instrumentMasterRefresh: 'InstrumentMasterRefreshCron.refreshDaily',
});
