import { N15_PERIOD, n15FromBars } from '../../exit-discipline/cut-loss-yardstick';
import type { Bar15, PlanDirection } from './plan.types';

/**
 * 15-minute STRUCTURE toolkit (spec 2026-11-30-supreme-trader-design.md, M1 Task 5). Pure — no DB, no DI.
 *
 * Every input is the UNDERLYING's CLOSED 15m bars (Bar15, already in the analysis session), never premium
 * alone. The unit of distance is N15 (ATR14 of 15m bars, the exit-discipline yardstick — not re-implemented).
 *
 *  - swings: k-bar fractal pivots; a pivot is confirmed only once k later bars exist.
 *  - detectRange: the LONGEST recent stretch (ending at the last bar) whose lowest low and highest high are
 *    each visited >= 2 times within tolN x N15, and whose width is >= 1.5 N15. A visit = a run of consecutive
 *    touching bars (a bar sitting on the edge for 3 bars is one touch, not three).
 *  - rangeBreak: a CLOSE at least 0.25 N15 beyond an edge.
 *  - trailStop: 0.1 N15 beyond the last confirmed swing in the trade's favour; never loosens.
 *  - rangeLevels / profitRisk: plan levels for a range trade and reward:risk.
 */

export type Swing = { ts: number; kind: 'HIGH' | 'LOW'; price: number };
export type Range = { low: number; high: number; touchesLow: number; touchesHigh: number };
export type RangeLevels = { entryLow: number; entryHigh: number; sl: number; target: number };

/** Minimum range width, in N15. */
export const RANGE_MIN_WIDTH_N15 = 1.5;
/** Minimum touches of EACH edge. */
export const RANGE_MIN_TOUCHES = 2;
/** A break is a close this many N15 beyond an edge. */
export const RANGE_BREAK_N15 = 0.25;
/** Trail sits this many N15 beyond the confirmed swing. */
export const TRAIL_BEYOND_SWING_N15 = 0.1;
/** Range trade levels, in N15: entry zone depth, SL beyond the edge, target short of the far edge. */
export const RANGE_ENTRY_ZONE_N15 = 0.25;
export const RANGE_SL_BEYOND_N15 = 0.5;
export const RANGE_TARGET_SHORT_N15 = 0.1;
/** Fewest bars a range can be read from (2 touches each edge need room). */
const RANGE_MIN_BARS = 4;

const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const r2 = (x: number) => Math.round(x * 100) / 100;
const okN = (n: number) => fin(n) && n > 0;

function clean(bars: readonly Bar15[]): Bar15[] {
  return bars
    .filter((b) => [b.ts, b.open, b.high, b.low, b.close].every(fin) && b.high >= b.low)
    .sort((a, b) => a.ts - b.ts);
}

/**
 * N15 of 15m bars: delegates to exit-discipline `n15FromBars` (ATR14; 5–13 bars ⇒ mean TR; < 5 ⇒ null).
 * Bar15 bars are already closed analysis-session bars, so no venue filter (exchange null) and no clock cut.
 * Only period 14 exists in that helper — any other period throws rather than silently returning 14's answer.
 */
export function n15Of(bars: Bar15[], period = N15_PERIOD): number | null {
  if (period !== N15_PERIOD) throw new RangeError(`n15Of: only period ${N15_PERIOD} is supported (got ${period})`);
  const r = n15FromBars(clean(bars), null, Number.POSITIVE_INFINITY);
  return r ? r.n : null;
}

/**
 * k-bar fractal swings, oldest first. HIGH at i: high > every high in the k bars before and >= every high in
 * the k bars after (so the first of two equal tops counts). LOW mirrors. Bars without k neighbours each side
 * are not swings — the last k bars are never confirmed.
 */
export function swings(bars: Bar15[], k = 2): Swing[] {
  const b = clean(bars);
  const kk = Math.max(1, Math.floor(k));
  const out: Swing[] = [];
  for (let i = kk; i + kk < b.length; i++) {
    let hi = true;
    let lo = true;
    for (let j = i - kk; j <= i + kk && (hi || lo); j++) {
      if (j === i) continue;
      if (j < i ? b[j].high >= b[i].high : b[j].high > b[i].high) hi = false;
      if (j < i ? b[j].low <= b[i].low : b[j].low < b[i].low) lo = false;
    }
    if (hi) out.push({ ts: b[i].ts, kind: 'HIGH', price: b[i].high });
    if (lo) out.push({ ts: b[i].ts, kind: 'LOW', price: b[i].low });
  }
  return out;
}

/** Separate visits: runs of consecutive bars satisfying `hit` count once. */
function visits(bars: readonly Bar15[], hit: (b: Bar15) => boolean): number {
  let n = 0;
  let inside = false;
  for (const b of bars) {
    const h = hit(b);
    if (h && !inside) n++;
    inside = h;
  }
  return n;
}

/**
 * The longest stretch ending at the last bar that is a range: its lowest low and highest high are each touched
 * (low <= edge + tol / high >= edge - tol, tol = tolN x N15) on >= 2 separate visits, width >= 1.5 N15.
 * Pass the bars to search (e.g. today's session); detect BEFORE the breaking bar and test it with rangeBreak.
 */
export function detectRange(bars: Bar15[], n15: number, tolN = 0.25): Range | null {
  if (!okN(n15) || !fin(tolN) || tolN < 0) return null;
  const b = clean(bars);
  const tol = tolN * n15;
  for (let s = 0; s + RANGE_MIN_BARS <= b.length; s++) {
    const w = b.slice(s);
    let low = Infinity;
    let high = -Infinity;
    for (const x of w) {
      if (x.low < low) low = x.low;
      if (x.high > high) high = x.high;
    }
    if (high - low < RANGE_MIN_WIDTH_N15 * n15) continue;
    const touchesLow = visits(w, (x) => x.low <= low + tol);
    const touchesHigh = visits(w, (x) => x.high >= high - tol);
    if (touchesLow >= RANGE_MIN_TOUCHES && touchesHigh >= RANGE_MIN_TOUCHES) {
      return { low: r2(low), high: r2(high), touchesLow, touchesHigh };
    }
  }
  return null;
}

/** 'UP' when the bar CLOSES >= high + 0.25 N15, 'DOWN' when <= low - 0.25 N15, else null. */
export function rangeBreak(range: Pick<Range, 'low' | 'high'>, bar: Bar15, n15: number): 'UP' | 'DOWN' | null {
  if (!okN(n15) || !bar || !fin(bar.close) || !fin(range?.low) || !fin(range?.high)) return null;
  const d = RANGE_BREAK_N15 * n15;
  if (bar.close >= range.high + d) return 'UP';
  if (bar.close <= range.low - d) return 'DOWN';
  return null;
}

/**
 * Trail: LONG → last confirmed swing LOW − 0.1 N15; SHORT → last confirmed swing HIGH + 0.1 N15. Ratchets only
 * (LONG never lower, SHORT never higher than currentSl). A candidate already through the last close (price has
 * since crossed it) is not a trail — that is an exit for the SL check to take — so currentSl is kept.
 * No swing / bad n15 ⇒ currentSl unchanged.
 */
export function trailStop(direction: PlanDirection, bars: Bar15[], currentSl: number | null, n15: number): number | null {
  const cur = fin(currentSl) ? currentSl : null;
  if (!okN(n15)) return cur;
  const b = clean(bars);
  if (!b.length) return cur;
  const want = direction === 'LONG' ? 'LOW' : 'HIGH';
  const sw = swings(b).filter((x) => x.kind === want);
  const last = sw[sw.length - 1];
  if (!last) return cur;
  const off = TRAIL_BEYOND_SWING_N15 * n15;
  const cand = r2(direction === 'LONG' ? last.price - off : last.price + off);
  const close = b[b.length - 1].close;
  if (direction === 'LONG') {
    if (cand >= close) return cur;
    return cur === null || cand > cur ? cand : cur;
  }
  if (cand <= close) return cur;
  return cur === null || cand < cur ? cand : cur;
}

/**
 * Range trade levels. LONG: entry [low, low + 0.25 N15], SL low − 0.5 N15, target high − 0.1 N15.
 * SHORT: entry [high − 0.25 N15, high], SL high + 0.5 N15, target low + 0.1 N15.
 */
export function rangeLevels(range: Pick<Range, 'low' | 'high'>, direction: PlanDirection, n15: number): RangeLevels {
  if (direction === 'LONG') {
    return {
      entryLow: r2(range.low),
      entryHigh: r2(range.low + RANGE_ENTRY_ZONE_N15 * n15),
      sl: r2(range.low - RANGE_SL_BEYOND_N15 * n15),
      target: r2(range.high - RANGE_TARGET_SHORT_N15 * n15),
    };
  }
  return {
    entryLow: r2(range.high - RANGE_ENTRY_ZONE_N15 * n15),
    entryHigh: r2(range.high),
    sl: r2(range.high + RANGE_SL_BEYOND_N15 * n15),
    target: r2(range.low + RANGE_TARGET_SHORT_N15 * n15),
  };
}

/**
 * Reward:risk = |target − entry| / |entry − sl|, rounded to 2 dp. null when any input is non-finite, the SL is
 * not strictly on the losing side, or the target is not strictly on the winning side.
 */
export function profitRisk(direction: PlanDirection, entry: number, sl: number, target: number): number | null {
  if (![entry, sl, target].every(fin)) return null;
  const sign = direction === 'LONG' ? 1 : -1;
  const risk = sign * (entry - sl);
  const reward = sign * (target - entry);
  if (!(risk > 0) || !(reward > 0)) return null;
  return r2(reward / risk);
}
