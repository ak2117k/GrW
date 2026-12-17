import { istMinutes, lastDueTradingDay } from '../../ops-manager/contracts/window';

export interface Clock { now(): Date; sleep(ms: number): Promise<void> }
export const REAL_CLOCK: Clock = { now: () => new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

const OPEN_MIN = 9 * 60 + 15;
const CLOSE_MIN = 15 * 60 + 30;

const compact = (ymd: string | null) => (ymd ?? '').replace(/-/g, '');
/** The date in India, YYYYMMDD. */
export const istDay = (at: Date) => compact(new Date(at.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10));
/** Today when NSE trades today, else null. */
export const tradingDay = (now: Date) => (compact(lastDueTradingDay(now, 0)) === istDay(now) ? istDay(now) : null);
export const marketOpen = (now: Date) => tradingDay(now) !== null && istMinutes(now) >= OPEN_MIN && istMinutes(now) < CLOSE_MIN;
