import { N15_PERIOD, n15FromBars } from '../../exit-discipline/cut-loss-yardstick';
import type { Bar15, PlanDirection } from './plan.types';

/**
 * 15-minute STRUCTURE toolkit (spec 2026-11-30-supreme-trader-design.md, M1 Task 5). Pure — no DB, no DI.
 *
 * Every input is the UNDERLYING's CLOSED 15m bars (Bar15, already in the analysis session), never premium
 * alone. The unit of distance is N15 (ATR14 of 15m bars, the exit-discipline yardstick — not re-implemented).
 *
 *  - swings: k-bar fractal pivots; a pivot is confirmed only once k later bars exist.
 *  - detectRange (review round 1 rules, controller ruling 2026-12-01, proven on REAL LUPIN-EQ 2026-11-30 bars):
 *    · Ranges are read on the UNDERLYING (plans trail the underlying), never on premium.
 *    · Touch points = every bar's extreme at the edge (this includes every confirmed swing pivot from swings(),
 *      which is always a bar extreme, plus unconfirmed extremes such as the last k bars).
 *    · Edge tolerance = 0.5 x N15 (tolN default 0.5; was 0.25).
 *    · Touches are CLUSTERED: two touches of an edge count separately only when price LEFT the edge by
 *      >= 0.5 x N15 between them (some bar strictly between reached edge ∓ 0.5 N15). Adjacent bars resting
 *      on the edge are one touch.
 *    · The edge is the cluster level, not a single extreme: ONE outlier wick beyond an edge is allowed when that
 *      bar's CLOSE is back inside (the edge is then the next extreme). A close beyond the edge means price
 *      broke out: no outlier allowance, so two closes beyond an edge can never be a range.
 *    · The stretch's FIRST bar is how price arrived: it sets extremes but is never a touch and never the
 *      outlier (otherwise a trend-in bar fakes a touch).
 *    · Width >= 1.5 N15 and >= 2 touches of EACH edge. The LONGEST qualifying stretch ending at the last bar
 *      wins; edges are tried without the outlier first.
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
/** Default edge tolerance, in N15. */
export const RANGE_TOUCH_TOL_N15 = 0.5;
/** Price must leave the edge by this many N15 between two touches for them to count separately. */
export const RANGE_LEAVE_N15 = 0.5;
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
 * Only period 14 exists in that helper — any other period THROWS a RangeError (by design: a second ATR
 * implementation is forbidden, and silently returning the 14-bar value would be a silent-absence bug).
 * @throws RangeError when period !== 14.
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

/**
 * One edge of stretch `w`, worked as a HIGH edge (a LOW edge is mirrored by negating prices).
 * `top` = the bar's extreme at the edge, `bottom` = its extreme away from it, `close` = its close.
 * Index 0 is the entry bar: it sets extremes but is never a touch and never the outlier.
 */
type EdgeBar = { top: number; bottom: number; close: number };
function readEdge(w: readonly EdgeBar[], tol: number, leave: number): { level: number; touches: number } | null {
  const touchesAt = (level: number): number => {
    let n = 0;
    let prev = -1;
    for (let i = 1; i < w.length; i++) {
      if (w[i].top < level - tol) continue;
      let separate = prev < 0;
      for (let m = prev + 1; !separate && m < i; m++) if (w[m].bottom <= level - leave) separate = true;
      if (separate) n++;
      prev = i;
    }
    return n;
  };
  const order = w.map((_, i) => i).sort((a, c) => w[c].top - w[a].top);
  // A: the extreme itself is the edge.
  const levelA = w[order[0]].top;
  const tA = touchesAt(levelA);
  if (tA >= RANGE_MIN_TOUCHES) return { level: levelA, touches: tA };
  // B: one outlier wick beyond the edge, allowed only when its close is back inside and it is not the entry bar.
  const out = order[0];
  if (out === 0 || w.length < 2) return null;
  const levelB = w[order[1]].top;
  if (w[out].close > levelB) return null;
  const tB = touchesAt(levelB);
  return tB >= RANGE_MIN_TOUCHES ? { level: levelB, touches: tB } : null;
}

/**
 * The longest stretch ending at the last bar that is a range under the rules in the file header (0.5 N15
 * tolerance by default, touches clustered by a >= 0.5 N15 departure, one inside-closing outlier wick per edge,
 * entry bar never a touch, width >= 1.5 N15, >= 2 touches each edge). Feed the UNDERLYING's bars; detect on
 * the bars BEFORE a candidate breaking bar and test that bar with rangeBreak.
 */
export function detectRange(bars: Bar15[], n15: number, tolN = RANGE_TOUCH_TOL_N15): Range | null {
  if (!okN(n15) || !fin(tolN) || tolN < 0) return null;
  const b = clean(bars);
  const tol = tolN * n15;
  const leave = RANGE_LEAVE_N15 * n15;
  const hiBars: EdgeBar[] = b.map((x) => ({ top: x.high, bottom: x.low, close: x.close }));
  const loBars: EdgeBar[] = b.map((x) => ({ top: -x.low, bottom: -x.high, close: -x.close }));
  for (let s = 0; s + RANGE_MIN_BARS <= b.length; s++) {
    const hi = readEdge(hiBars.slice(s), tol, leave);
    if (!hi) continue;
    const lo = readEdge(loBars.slice(s), tol, leave);
    if (!lo) continue;
    const high = hi.level;
    const low = -lo.level;
    if (high - low < RANGE_MIN_WIDTH_N15 * n15) continue;
    return { low: r2(low), high: r2(high), touchesLow: lo.touches, touchesHigh: hi.touches };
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
 * null when n15 is non-finite or <= 0, or an edge is non-finite (no level is better than a NaN level).
 */
export function rangeLevels(range: Pick<Range, 'low' | 'high'>, direction: PlanDirection, n15: number): RangeLevels | null {
  if (!okN(n15) || !fin(range?.low) || !fin(range?.high)) return null;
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
