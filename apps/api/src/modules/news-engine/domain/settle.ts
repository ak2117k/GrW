/**
 * Event settle windows on the trading calendar (news engine; plan Global Constraints "Settle windows by event kind").
 * Shared by threading (thread window), the thread agent (horizon end) and grading.
 *
 *  - cpi / nfp / eia (any kind containing those): event + 2 h, unless that instant is not inside an open session of
 *    the exchange (released after the close, or +2 h lands after it) → the close of the next trading session.
 *  - everything else (rbi_mpc, fomc, budget, results, opec, …): the close of the NEXT trading session, i.e. the first
 *    session that opens strictly after the event (MPC Fri 10:00 IST → Mon 15:30 IST; FOMC 00:30 IST Thu → Thu close).
 *
 * Exchange: NSE by default (15:30 IST close); pass 'MCX' for MCX names (23:30 IST close, or the late close the
 * clock is configured with). Holidays come from the SessionClock (default: the shipped MARKET_HOLIDAYS).
 */
import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';
import { SessionClock } from '../../market-hub/session-clock';

const IST_OFFSET_MS = 330 * 60_000;
const HOUR_SETTLE = /cpi|nfp|eia/i;

let defaultClock: SessionClock | null = null;
const clockOrDefault = (c?: SessionClock): SessionClock => c ?? (defaultClock ??= new SessionClock({ holidays: MARKET_HOLIDAYS }));

const istMidnightOf = (t: number): number => {
  const d = new Date(t + IST_OFFSET_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST_OFFSET_MS;
};

/** Close of the first session that opens strictly after `at`; weekday arithmetic when the calendar has no answer. */
function nextSessionClose(clock: SessionClock, exchange: string, at: Date): Date {
  const open = clock.nextOpen(exchange, at);
  if (open) {
    const w = clock.tradingWindow(exchange, open);
    if (w) return new Date(istMidnightOf(open.getTime()) + w.closeMin * 60_000);
  }
  // Calendar gap: next weekday, 15:30 IST.
  const day = new Date(istMidnightOf(at.getTime()) + IST_OFFSET_MS);
  do day.setUTCDate(day.getUTCDate() + 1);
  while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
  return new Date(day.getTime() - IST_OFFSET_MS + (15 * 60 + 30) * 60_000);
}

/**
 * `allDay` (optional, default false): a row dated by day only (company results, stamped IST midnight) may land at
 * any time that day, so it settles at the close of the session AFTER the event's IST day, never that day's own close.
 * Callers that do not pass it keep the timed behaviour.
 */
export function settleEndOf(eventKind: string, startsAt: Date, clock?: SessionClock, exchange = 'NSE', allDay = false): Date {
  const c = clockOrDefault(clock);
  if (HOUR_SETTLE.test(eventKind)) {
    const t = new Date(startsAt.getTime() + 2 * 3_600_000);
    return c.isOpen(exchange, t) ? t : nextSessionClose(c, exchange, t);
  }
  if (allDay) return nextSessionClose(c, exchange, new Date(istMidnightOf(startsAt.getTime()) + 24 * 3_600_000));
  return nextSessionClose(c, exchange, startsAt);
}
