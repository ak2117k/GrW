/**
 * When does a plan need its trading agent's look on a 15m close (spec 2026-11-30 §6.3; M1 Task 23)? Pure.
 *  - IN_TRADE → every bar close (BAR_CLOSE);
 *  - WATCHING → WAIT_NEAR when its WAIT_FOR is near (isNear, 0.5 N15), LEVEL_TOUCH when the bar closed within
 *    0.25 N15 of the entry zone or a range edge, else no look (the code keeps watching the wait);
 *  - STOOD_ASIDE / ENTRY_PENDING / terminal → no look (the scheduler releases stand-asides; an order is in flight).
 * WATCHING without a closed bar or a positive N15 → no look (never a guess).
 */
import type { LookReason } from '../trade-plans.tokens';
import type { Bar15, TradePlanRow } from './plan.types';
import { isNear } from './wait-for';

/** A WATCHING plan's level counts as touched when the bar closed within this many N15 of it. */
export const LEVEL_TOUCH_N15 = 0.25;

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function lookDue(plan: TradePlanRow, lastBar: Bar15 | null, n15: number | null): LookReason | null {
  if (plan.status === 'IN_TRADE') return 'BAR_CLOSE';
  if (plan.status !== 'WATCHING') return null;
  if (!lastBar || !fin(lastBar.close) || !fin(n15) || !(n15 > 0)) return null;
  const close = lastBar.close;
  const w = plan.body?.waitFor;
  if (w?.condition && isNear(w.condition, close, n15)) return 'WAIT_NEAR';
  const band = LEVEL_TOUCH_N15 * n15;
  const e = plan.body?.entry;
  if (e && fin(e.low) && fin(e.high)) {
    const lo = Math.min(e.low, e.high);
    const hi = Math.max(e.low, e.high);
    const dist = close < lo ? lo - close : close > hi ? close - hi : 0;
    if (dist <= band) return 'LEVEL_TOUCH';
  }
  const r = plan.body?.range;
  if (r && ((fin(r.low) && Math.abs(close - r.low) <= band) || (fin(r.high) && Math.abs(close - r.high) <= band))) return 'LEVEL_TOUCH';
  return null;
}
