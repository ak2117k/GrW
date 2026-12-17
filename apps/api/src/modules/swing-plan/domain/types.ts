/** One trading day. Prices and `v` are restated for later splits; `rawV` is the volume as traded that day. */
export interface DayBar { d: string; o: number; h: number; l: number; c: number; avg: number; v: number; rawV: number }
export interface WeekBar { key: string; h: number; l: number; c: number }
export interface MonthBar { key: string; c: number }

/** Everything the rules need about one stock. The last week and month are unfinished until the next one starts. */
export interface Series {
  symbol: string;
  /** The last 400 trading days, oldest first. Dates are YYYYMMDD. */
  days: DayBar[];
  weeks: WeekBar[];
  months: MonthBar[];
  /** Trading days ever seen, including those no longer in `days`. */
  bars: number;
  /** Issued shares, restated for later splits. Null when NSE's file has no figure. */
  shares: number | null;
}
