/**
 * When a health contract must hold (ops manager, 2026-11-29). Pure: no I/O, no Nest.
 *
 * Every window is read off the same holiday- and MCX-late-close-aware clock the live sentinel uses
 * ({@link liveSessionClock}), so a contract never goes red on a weekend, an exchange holiday, or after
 * 23:30 in the MCX late season because of a clock that disagrees with the trading code.
 */
import { SessionClock } from '../../market-hub/session-clock';
import { isAnyVenueOpen, istYmd, liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import type { ContractWindow } from '../domain/ops.types';

export { istYmd };

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;
/** `nightly` = 00:00–08:30 IST, every day (the stretch where no venue trades). */
export const NIGHTLY_END_MIN = 8 * 60 + 30;
/** The venues "any venue open" asks about (same set as the sentinel's pre-gate). */
const VENUES = ['NSE', 'BSE', 'MCX'] as const;

/** Minutes since IST midnight of `at`. */
export function istMinutes(at: Date): number {
  return Math.floor(((at.getTime() + IST_OFFSET_MS) % DAY_MS) / MIN_MS);
}

/** The UTC instant of IST midnight starting `ymd` ('YYYY-MM-DD'). */
export function istMidnight(ymd: string): Date {
  return new Date(Date.parse(`${ymd}T00:00:00.000Z`) - IST_OFFSET_MS);
}

/** Is contract window `w` open at `now`? */
export function windowOpen(w: ContractWindow, now: Date, clock: SessionClock = liveSessionClock()): boolean {
  switch (w) {
    case 'always':
      return true;
    case 'nse-session':
      return clock.isOpen('NSE', now);
    case 'mcx-session':
      return clock.isOpen('MCX', now);
    case 'any-venue':
      return isAnyVenueOpen(clock, now);
    case 'nightly':
      return istMinutes(now) < NIGHTLY_END_MIN;
    case 'trading-day':
      return clock.isTradingDay('NSE', now);
    default:
      return false;
  }
}

/** Minutes since `exchange` opened today, or null when it is not open now. */
export function minutesSinceOpen(exchange: string, now: Date, clock: SessionClock = liveSessionClock()): number | null {
  if (!clock.isOpen(exchange, now)) return null;
  const w = clock.tradingWindow(exchange, now);
  return w ? istMinutes(now) - w.openMin : null;
}

/** Minutes since the longest-open venue opened today, or null when no venue is open. */
export function minutesSinceAnyOpen(now: Date, clock: SessionClock = liveSessionClock()): number | null {
  let best: number | null = null;
  for (const v of VENUES) {
    const m = minutesSinceOpen(v, now, clock);
    if (m !== null && (best === null || m > best)) best = m;
  }
  return best;
}

/**
 * The newest `exchange` trading day D (IST 'YYYY-MM-DD') whose output is due by now: D's IST midnight
 * plus `readyAfterMin` minutes is at or before `now`. E.g. a nightly job that writes D's bars at 00:15
 * IST on D+1 is due `24*60 + 30` minutes after D's midnight. Searches 20 days back; null if none.
 */
export function lastDueTradingDay(
  now: Date,
  readyAfterMin: number,
  exchange = 'NSE',
  clock: SessionClock = liveSessionClock(),
): string | null {
  const today = istYmd(now);
  for (let d = 0; d <= 20; d++) {
    const ymd = istYmd(new Date(istMidnight(today).getTime() - d * DAY_MS + 12 * 60 * MIN_MS));
    const midnight = istMidnight(ymd);
    if (midnight.getTime() + readyAfterMin * MIN_MS > now.getTime()) continue;
    if (clock.isTradingDay(exchange, new Date(midnight.getTime() + 12 * 60 * MIN_MS))) return ymd;
  }
  return null;
}

/** Whole IST calendar days strictly between `from` and `to` that are not `exchange` trading days. */
export function nonTradingDaysBetween(
  from: Date,
  to: Date,
  exchange = 'NSE',
  clock: SessionClock = liveSessionClock(),
): number {
  const start = istMidnight(istYmd(from)).getTime() + DAY_MS;
  const end = istMidnight(istYmd(to)).getTime();
  let n = 0;
  for (let t = start; t < end && n < 60; t += DAY_MS) {
    if (!clock.isTradingDay(exchange, new Date(t + 12 * 60 * MIN_MS))) n++;
  }
  return n;
}
