import { ema } from './indicators';
import type { Series } from './types';

const MIN_TURNOVER = 2_00_00_000;

/** Buy only when the share of stocks above their own 50-day EMA is greater than this. */
export const MIN_STRENGTH = 0.6;

/** Spec 4.2. Counts about 70 ETFs too, kept on purpose so live results stay comparable with the backtest. */
export function marketStrength(all: Iterable<Series>, day: string): { above: number; total: number; ratio: number } {
  let above = 0;
  let total = 0;
  for (const s of all) {
    const bar = s.days[s.days.length - 1];
    if (!bar || bar.d !== day || s.bars <= 60 || bar.c * bar.v < MIN_TURNOVER) continue;
    total++;
    if (bar.c > ema(s.days.map((b) => b.c), 50)) above++;
  }
  return { above, total, ratio: total ? above / total : 0 };
}
