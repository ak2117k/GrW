import type { DayBar, Series } from './types';

export type SignalResult = 'BUY' | 'WEAK_MARKET' | 'ALREADY_HOLDING' | 'PROFIT_UNKNOWN' | 'WEAK_OPEN' | 'NOT_TRADED';

/** A stock that passed the rules on `day` (YYYYMMDD). BUY with `settled` false is still waiting for its next open. */
export interface SwingSignal { id: string; day: string; symbol: string; close: number; result: SignalResult; settled: boolean }

export interface SwingTrade {
  id: string;
  signalId: string;
  symbol: string;
  buyDay: string;
  /** Buy price, restated when the stock splits while held. */
  buy: number;
  /** Trading days held; the buy day is day 1. */
  held: number;
  lastClose: number;
  exitDay: string | null;
  exitPrice: number | null;
  reason: 'STOP' | 'DAY_120' | 'KILL_SWITCH' | null;
  /** The buy price was restated for a split or bonus. */
  split: boolean;
}

export type EodRow = Omit<DayBar, 'rawV' | 'd'> & { symbol: string };
export interface Rename { from: string; to: string; on: string }
export interface SwingDay { day: string; above: number; total: number; signals: number }

/** One open database transaction. Everything a day changes goes through here, so a day is saved whole or not at all. */
export interface SwingStore {
  lastDay(): Promise<string | null>;
  /** Processed days after `day`. */
  daysAfter(day: string): Promise<number>;
  openTrades(): Promise<SwingTrade[]>;
  waitingSignals(): Promise<SwingSignal[]>;
  /** Net profit in crore per stock, as known on `day`. */
  profits(day: string): Promise<Map<string, number>>;
  /** Every stored stock, in batches small enough for the server's memory. */
  seriesBatches(): AsyncIterable<Series[]>;
  /** Moves everything stored under an old name, unless the new name already has its own history. */
  rename(from: string, to: string): Promise<void>;
  saveSeries(batch: Series[]): Promise<void>;
  addSignal(s: Omit<SwingSignal, 'id'>): Promise<void>;
  saveSignal(s: SwingSignal): Promise<void>;
  addTrade(t: Omit<SwingTrade, 'id'>): Promise<void>;
  saveTrade(t: SwingTrade): Promise<void>;
  addDay(d: SwingDay): Promise<void>;
}

/** What the evening message shows for one processed day. `sold` is that day's sales; `open` is everything still held. */
export interface EveningReport { day: SwingDay; signals: SwingSignal[]; sold: SwingTrade[]; open: SwingTrade[] }
