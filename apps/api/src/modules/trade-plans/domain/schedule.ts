/**
 * The plan scheduler's clock (spec 2026-11-30 §6.3, §6.8; M1 Tasks 23/24). Pure: shared by the 15m scheduler and the
 * boot recovery so both apply ONE rule for when a met WAIT_FOR may still be acted on.
 */
import { BAR_MS } from './plan.types';

/** The scheduler pass runs this long after each 15m close (the hub settles a minute row 2–7 s after it ends). */
export const PLAN_CRON_OFFSET_MS = 20_000;
/** Alias of PLAN_CRON_OFFSET_MS. */
export const CRON_OFFSET_MS = PLAN_CRON_OFFSET_MS;
/** Cron (seconds field first, Asia/Kolkata): 20 s after every quarter hour. */
export const PLAN_BAR_CRON = '20 0,15,30,45 * * * *';
/**
 * A wait met on the latest closed bar may be acted on until this long after that bar's close (the pass fires at +20 s;
 * 60 s with margin). Later than that the bar's own pass was missed → WAIT_MET_STALE + look, never an order.
 */
export const WAIT_FIRE_GRACE_MS = 60_000;

/** The 15m boundary at or before `now` (the close of the bar that just ended). */
export const barBoundary = (now: Date | number): number => Math.floor((typeof now === 'number' ? now : now.getTime()) / BAR_MS) * BAR_MS;

/** The next 15m close strictly after `now`. */
export const nextClose = (now: Date): Date => new Date(barBoundary(now) + BAR_MS);

/**
 * May a wait met on the bar opening at `metBarTs` be ACTED on at `nowMs` (the decision time, not the pass start)? Only
 * when that bar is the LATEST closed bar the pass read and `nowMs` is within WAIT_FIRE_GRACE_MS of the bar's REAL end
 * (`barEndMs`: the venue's analysis-session end when it comes first, e.g. MCX 23:45 bucket → 23:55; default open + 15m).
 * Anything else (an older bar = a missed pass, or a late decision) is stale.
 */
export function waitMetFresh(metBarTs: number | null | undefined, lastClosedBarTs: number | null | undefined, nowMs: number, barEndMs?: number | null): boolean {
  if (typeof metBarTs !== 'number' || !Number.isFinite(metBarTs)) return false;
  if (typeof lastClosedBarTs !== 'number' || metBarTs !== lastClosedBarTs) return false;
  const end = typeof barEndMs === 'number' && Number.isFinite(barEndMs) ? barEndMs : metBarTs + BAR_MS;
  return nowMs < end + WAIT_FIRE_GRACE_MS;
}
