import { adx, ema, hull, rsi, supertrend } from './indicators';
import type { Series } from './types';

export const PLAN_VERSION = 'TEST4-v1';
const CRORE = 1e7;

/**
 * The 14 ARYAN_TEST4 rules on the series' last day (spec 4.1). Cheap rules run first, so most stocks stop early.
 * `profitUnknown` is set only when the missing profit figure is the one thing in the way.
 */
export function passesRules(s: Series, netProfitCr: number | null): { pass: boolean; profitUnknown: boolean } {
  if (!pricesPass(s)) return { pass: false, profitUnknown: false };
  return { pass: netProfitCr !== null && netProfitCr > 30, profitUnknown: netProfitCr === null };
}

/** Chartink: max(5, close) > 6 days ago max(120, close) * 1.05. The sixth-last close is in neither window. */
export function brokeOut(closes: number[]): boolean {
  return Math.max(...closes.slice(-5)) > 1.05 * Math.max(...closes.slice(-126, -6));
}

function pricesPass(s: Series): boolean {
  const n = s.days.length;
  if (s.bars <= 130 || n <= 130 || s.shares === null) return false;
  const day = s.days[n - 1];
  const close = day.c;
  const closes = s.days.map((b) => b.c);

  if (!(day.rawV > 200_000 && day.avg > 14 && close > closes[n - 2])) return false;
  if (!((s.shares * close) / CRORE > 2000)) return false;
  if (!(day.v > s.days.slice(-5).reduce((sum, b) => sum + b.v, 0) / 5)) return false;
  if (!brokeOut(closes)) return false;
  if (!(rsi(closes, 14) > 64 && adx(s.days, 14) > 14 && close > supertrend(s.days, 7, 3))) return false;

  const weekly = s.weeks.map((w) => w.c);
  const monthly = s.months.map((m) => m.c);
  const macd = (a: number[]) => ema(a, 12) - ema(a, 26);
  return (
    macd(weekly) > macd(monthly) &&
    close > supertrend(s.weeks, 7, 3) &&
    ema(weekly, 80) > ema(weekly, 200) &&
    hull(weekly, 20) > hull(weekly, 80)
  );
}
