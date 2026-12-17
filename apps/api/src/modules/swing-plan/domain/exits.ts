import type { DayBar } from './types';

export const STOP = 0.2;
export const HOLD_DAYS = 120;

export interface TradeStep { exit: null | { price: number; reason: 'STOP' | 'DAY_120' }; day: number }

/** Moves an open trade through one trading day. `day` counts days held; the buy day is day 1. */
export function stepTrade(t: { buy: number; day: number }, bar: Pick<DayBar, 'o' | 'l' | 'c'>, isBuyDay: boolean): TradeStep {
  const day = t.day + 1;
  const stop = t.buy * (1 - STOP);
  if (bar.l <= stop * (1 + 1e-11)) return { exit: { price: isBuyDay ? stop : Math.min(bar.o, stop), reason: 'STOP' }, day };
  if (day >= HOLD_DAYS) return { exit: { price: bar.c, reason: 'DAY_120' }, day };
  return { exit: null, day };
}

export const PAPER_PER_TRADE = 1_00_000;
export const CHARGES = 0.003;

/** Rupee result of a paper trade after charges; an open trade is valued at its latest close. */
export function paperProfit(t: { buy: number; lastClose: number; exitPrice: number | null }): number {
  return ((t.exitPrice ?? t.lastClose) / t.buy - 1 - CHARGES) * PAPER_PER_TRADE;
}
