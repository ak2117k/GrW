import { adx, ema, hull, rsi, supertrend } from '../domain/indicators';
import type { Series } from '../domain/types';

const CRORE = 1e7;

/** One company year: net profit in crore, and the day (YYYYMMDD) it may first be used. */
export interface ProfitYear { usableFrom: string; crore: number }

/**
 * Owner's scanner "ANAND SWING 21ST DEC 26", rules 12-15: profit above 100 crore, and more than 2.2 / 3.2 / 4.2 times
 * the profit one / two / three years before. `years` in any order. Fewer than four years fails (a new listing), and so
 * does a missing last year. An older gap uses the year before it, as Chartink does (DIACABS, insolvent 2018-2023).
 * Figures older than MAX_PROFIT_AGE fail: last year's jump says nothing once the next results are due.
 */
export const MAX_PROFIT_AGE_DAYS = 430;
const age = (from: string, to: string) => (Date.UTC(+to.slice(0, 4), +to.slice(4, 6) - 1, +to.slice(6)) - Date.UTC(+from.slice(0, 4), +from.slice(4, 6) - 1, +from.slice(6))) / 86_400_000;

export function profitPasses(years: ProfitYear[], day: string): boolean {
  const y = years.filter((p) => p.usableFrom <= day).sort((a, b) => (a.usableFrom < b.usableFrom ? 1 : -1)).slice(0, 4);
  if (y.length < 4 || +y[0].usableFrom.slice(0, 4) - +y[1].usableFrom.slice(0, 4) !== 1 || age(y[0].usableFrom, day) > MAX_PROFIT_AGE_DAYS) return false;
  const [now, one, two, three] = y.map((p) => p.crore);
  return now > 100 && now > 2.2 * one && now > 3.2 * two && now > 4.2 * three;
}

export const MIN_CAP_CR = 1500;
/** Rules 1-11, on the series' last day. LOW_CAP: only the market cap is too small (noted, not bought). */
export function pricesPass(s: Series): 'PASS' | 'LOW_CAP' | 'NO' {
  const n = s.days.length;
  if (n <= 70 || s.shares === null) return 'NO';
  const day = s.days[n - 1];
  const close = day.c;
  const closes = s.days.map((b) => b.c);
  if (!(day.rawV > 200_000 && close > closes[n - 2])) return 'NO';
  if (!(day.v > s.days.slice(-3).reduce((sum, b) => sum + b.v, 0) / 3)) return 'NO';
  // "6 days ago max(60)": the sixth-last close is in neither window, as in domain/rules.ts.
  if (!(Math.max(...closes.slice(-5)) > 1.05 * Math.max(...closes.slice(-66, -6)))) return 'NO';
  const weekly = s.weeks.map((w) => w.c);
  const macd = (a: number[]) => ema(a, 12) - ema(a, 26);
  const pass =
    rsi(closes, 14) > 45 &&
    adx(s.days, 14) > 10 &&
    close > supertrend(s.days, 7, 3) &&
    macd(closes) > macd(weekly) &&
    close > supertrend(s.weeks, 7, 3) &&
    hull(weekly, 10) > hull(weekly, 50);
  if (!pass) return 'NO';
  return (s.shares * close) / CRORE > MIN_CAP_CR ? 'PASS' : 'LOW_CAP';
}

/** The four MACD rules (in rupees) the scanner gained on 23 Dec 2026. Noted on every pick, never a reason to skip. */
export function macdRulesPass(s: Series): boolean {
  const closes = s.days.map((b) => b.c);
  let fast = closes[0];
  let slow = closes[0];
  let signal = 0;
  const line: number[] = [];
  const hist: number[] = [];
  closes.forEach((c, i) => {
    if (i) {
      fast += (2 / 13) * (c - fast);
      slow += (2 / 27) * (c - slow);
    }
    line.push(fast - slow);
    signal += i ? (2 / 10) * (line[i] - signal) : line[i];
    hist.push(line[i] - signal);
  });
  return line[line.length - 1] > 4 && hist.slice(-3).every((h) => h > 1);
}
