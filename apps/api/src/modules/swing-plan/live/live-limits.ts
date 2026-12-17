import { STOP } from '../domain/exits';

export type LiveMode = 'OFF' | 'BUTTON' | 'AUTO';

/** Real-money settings the owner can change on the Swing Plan page (spec 16.3). Money in rupees. */
export interface LiveSettings {
  mode: LiveMode;
  paused: boolean;
  perTrade: number;
  /** Money in all open swing trades. */
  maxTotal: number;
  maxPerDay: number;
  /** Cash always left for other trading. */
  keepFree: number;
  /** No new buys once the swing trades closed today have lost this much. */
  dailyLoss: number;
}

export const DEFAULT_SETTINGS: LiveSettings = { mode: 'OFF', paused: false, perTrade: 20000, maxTotal: 500000, maxPerDay: 3, keepFree: 100000, dailyLoss: 10000 };

export type LimitReason = 'PRICE_TOO_HIGH' | 'MAX_TOTAL' | 'MAX_PER_DAY' | 'DAILY_LOSS' | 'CASH_UNKNOWN' | 'NOT_ENOUGH_CASH';
export interface LimitFacts { used: number; buysToday: number; freeCash: number | null; lossToday: number; price: number }

/** How many shares may be bought at `price`, or why none. */
export function checkLimits(s: LiveSettings, f: LimitFacts): { ok: true; qty: number } | { ok: false; reason: LimitReason } {
  const no = (reason: LimitReason) => ({ ok: false as const, reason });
  const qty = f.price > 0 ? Math.floor(s.perTrade / f.price) : 0;
  if (qty < 1) return no('PRICE_TOO_HIGH');
  if (f.buysToday >= s.maxPerDay) return no('MAX_PER_DAY');
  if (f.lossToday >= s.dailyLoss) return no('DAILY_LOSS');
  const cost = qty * f.price;
  if (f.used + cost > s.maxTotal) return no('MAX_TOTAL');
  if (f.freeCash === null || !Number.isFinite(f.freeCash)) return no('CASH_UNKNOWN');
  if (f.freeCash - cost < s.keepFree) return no('NOT_ENOUGH_CASH');
  return { ok: true, qty };
}

const rupees = (x: number) => `Rs ${x.toLocaleString('en-IN')}`;
/** Rs 10 crore: keeps the numbers inside the database column. */
const MOST = 10_00_00_000;
const MODES: LiveMode[] = ['OFF', 'BUTTON', 'AUTO'];
const MODE_NAMES = { OFF: 'Off', BUTTON: 'Button', AUTO: 'Automatic' } as const;

/** Why these settings can't be saved, or null. */
export function settingsError(input: unknown): string | null {
  if (!input || typeof input !== 'object') return 'No settings were sent';
  const s = input as LiveSettings;
  const whole = (x: unknown, low: number, high: number) => Number.isInteger(x) && (x as number) >= low && (x as number) <= high;
  if (!MODES.includes(s.mode)) return 'Real buying must be Off, Button or Automatic';
  if (typeof s.paused !== 'boolean') return 'Pause buying must be yes or no';
  if (!whole(s.perTrade, 1000, 2_00_000)) return 'Money per trade must be between Rs 1,000 and Rs 2,00,000';
  if (!whole(s.maxTotal, s.perTrade, 50_00_000)) return 'Total money must be at least one trade and at most Rs 50,00,000';
  if (!whole(s.maxPerDay, 0, 20)) return 'New buys per day must be between 0 and 20';
  if (!whole(s.keepFree, 0, MOST)) return 'Keep free must be between 0 and Rs 10,00,00,000';
  if (!whole(s.dailyLoss, 1, MOST)) return 'Daily loss limit must be between Rs 1 and Rs 10,00,00,000';
  return null;
}

/** Every change that raises the risk, in words. Empty means it can be saved without asking. */
export function riskRaised(from: LiveSettings, to: LiveSettings): string[] {
  const out: string[] = [];
  const line = (name: string, a: string, b: string) => out.push(`${name}: ${a} -> ${b}`);
  if (MODES.indexOf(to.mode) > MODES.indexOf(from.mode)) line('Real buying', MODE_NAMES[from.mode], MODE_NAMES[to.mode]);
  if (from.paused && !to.paused) line('Pause buying', 'on', 'off');
  if (to.perTrade > from.perTrade) line('Money per trade', rupees(from.perTrade), rupees(to.perTrade));
  if (to.maxTotal > from.maxTotal) line('Total money in trades', rupees(from.maxTotal), rupees(to.maxTotal));
  if (to.maxPerDay > from.maxPerDay) line('New buys per day', String(from.maxPerDay), String(to.maxPerDay));
  if (to.keepFree < from.keepFree) line('Keep free', rupees(from.keepFree), rupees(to.keepFree));
  if (to.dailyLoss > from.dailyLoss) line('Daily loss limit', rupees(from.dailyLoss), rupees(to.dailyLoss));
  return out;
}

/** `price` rounded down to the stock's price step. */
export function floorToTick(price: number, tick: number): number {
  return Number((Math.floor(price / tick + 1e-6) * tick).toFixed(2));
}
export const stopPrice = (buy: number, tick: number) => floorToTick(buy * (1 - STOP), tick);
