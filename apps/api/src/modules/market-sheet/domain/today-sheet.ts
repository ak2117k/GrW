/** Today so far for the market sheet — PURE. `d` YYYYMMDD and `t` HH:MM are the candle's IST start. */
export interface Bar15 { d: string; t: string; o: number; h: number; l: number; c: number }
export interface TodaySheet {
  /** IST start of the last closed 15-minute candle. */
  lastCandle: string;
  open: number;
  high: number;
  low: number;
  last: number;
  /** Null = too few candles to say. */
  trend15m: 'UP' | 'DOWN' | 'SIDEWAYS' | null;
}

const TREND_BARS = 50;
const ema = (xs: number[], n: number) => xs.reduce((e, x) => e + (2 / (n + 1)) * (x - e));

/** From closed 15-minute candles, oldest first, earlier days included for the trend. Null = none closed today. */
export function buildToday(bars: readonly Bar15[], today: string): TodaySheet | null {
  const day = bars.filter((b) => b.d === today);
  if (!day.length) return null;
  const last = day[day.length - 1];
  let trend15m: TodaySheet['trend15m'] = null;
  if (bars.length >= TREND_BARS) {
    const closes = bars.map((b) => b.c);
    const range = bars.slice(-14).reduce((a, b) => a + b.h - b.l, 0) / 14;
    const [fast, slow] = [ema(closes, 20), ema(closes, 50)];
    // Same rule as the daily trend: averages closer than a quarter of the usual range are no trend.
    trend15m = fast - slow > range / 4 && last.c > slow ? 'UP' : slow - fast > range / 4 && last.c < slow ? 'DOWN' : 'SIDEWAYS';
  }
  return { lastCandle: last.t, open: day[0].o, high: Math.max(...day.map((b) => b.h)), low: Math.min(...day.map((b) => b.l)), last: last.c, trend15m };
}
