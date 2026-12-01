/**
 * WAIT_FOR conditions, evaluated by CODE on closed 15m bars of the underlying (spec 2026-11-30 §6, §9a).
 * The AI states a condition once ("15m close above 25909, then a retest holds 25900"); this file decides when it is
 * met, so the condition cannot be forgotten or moved. Pure: no DB, no Nest DI, no clock (callers pass `nowMs`).
 *
 * A bar is COUNTED only when it:
 *   - opened at/after `sinceTs` (callers pass waitSinceTs(w): the bar the setter read never counts again);
 *   - is CLOSED (ts + BAR_MS <= nowMs) — the forming bar never counts;
 *   - is inside the venue's ANALYSIS session on the session grid (exit-discipline/session-bars.ts, which carries the
 *     dated NSE closing-auction regime: NSE/BSE/NFO/BFO 15:15–15:29 bars dropped from 2026-08-03 until 2026-12-07);
 *   - is well-formed (finite, low > 0, low <= open, close <= high). A broken bar is skipped entirely.
 * A FLAT counted bar (O = H = L = C: a stale feed copy, nothing traded) never SATISFIES anything — no run increment,
 * never a break, never a hold — but its close on the wrong side still resets a run / a retest search, and it counts
 * toward the elapsed bars of a retest window.
 * An unknown / null venue fails closed: { met: false, detail: 'UNKNOWN_VENUE' }.
 */
import { analysisSessionOnlyBars, venueSession } from '../../exit-discipline/session-bars';
import { BAR_MS, Bar15, WaitCondition } from './plan.types';

export interface WaitEval {
  met: boolean;
  /** Open ts (ms) of the bar that met the condition, else null. */
  metBarTs: number | null;
  detail: string;
}

/** Facts the evaluator needs to drop non-decision bars. Required on purpose: a forgotten filter must not compile. */
export interface WaitEvalContext {
  /** Exchange of the UNDERLYING's line (NSE/BSE/NFO/BFO/MCX…); drives the session / auction filter. Unknown → fail closed. */
  exchange: string | null | undefined;
  /** Current time (epoch ms). Bars with ts + BAR_MS > nowMs are still forming and never count. */
  nowMs: number;
  /**
   * RETEST_HOLD only: open ts of the setter's bar when that bar ALREADY closed beyond the level (the setter saw the
   * break). The first counted bar may then be the hold. Honoured only when that bar is in `bars`, well-formed, not flat
   * and its close is beyond the level; it is before sinceTs, so it is never itself the met bar.
   */
  breakAtSetTs?: number | null;
}

/** Retest search window cap: one NSE session is 24–25 15m bars. */
const MAX_WITHIN_BARS = 25;

const fmt = (n: number): string => String(n);
const istHm = (ts: number): string => new Date(ts + 330 * 60_000).toISOString().slice(11, 16);

function isWellFormed(b: Bar15): boolean {
  if (![b.ts, b.open, b.high, b.low, b.close].every(Number.isFinite)) return false;
  if (!(b.low > 0) || b.high < b.low) return false;
  return b.low <= b.open && b.open <= b.high && b.low <= b.close && b.close <= b.high;
}
const isFlat = (b: Bar15): boolean => b.open === b.high && b.high === b.low && b.low === b.close;

/**
 * Is `c` met on the closed 15m `bars`, counting only bars with ts >= sinceTs (pass waitSinceTs(w))?
 * Throws 'NOT_15M' when any two bars are less than BAR_MS apart (1m/5m bars, duplicates).
 *
 * CLOSE_ABOVE / CLOSE_BELOW: `closes` consecutive non-flat counted closes strictly beyond `level`; met at the last.
 * RETEST_HOLD (ABOVE): a break (a non-flat close > level: the first after a close <= level, or the first counted bar,
 *   or the setter's bar via ctx.breakAtSetTs), then within `withinBars` later COUNTED bars (flat ones included in the
 *   count) a non-flat bar with low <= level and close > level → met at that bar. A close <= level before the hold
 *   resets the search; the next close above is a new break. A run that stays above past the window does not
 *   re-anchor — it needs a close <= level and a fresh break. BELOW mirrors (high >= level, close < level).
 *   withinBars is in counted bars; the wait as a whole is still bounded by its own expiresAt (caller's job).
 * CLOSE_IN_ZONE: a non-flat counted close within [low, high] (inclusive).
 */
export function evaluateWait(c: WaitCondition, bars: Bar15[], sinceTs: number, ctx: WaitEvalContext): WaitEval {
  const sorted = [...bars].sort((a, b) => a.ts - b.ts);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].ts - sorted[i - 1].ts < BAR_MS) throw new Error('NOT_15M');
  }
  if (!venueSession(ctx.exchange)) return { met: false, metBarTs: null, detail: 'UNKNOWN_VENUE' };
  const counted = analysisSessionOnlyBars(
    sorted.filter((b) => b.ts >= sinceTs && b.ts + BAR_MS <= ctx.nowMs && isWellFormed(b)),
    ctx.exchange,
    15,
  );
  const desc = describeWait(c);
  if (counted.length === 0) return { met: false, metBarTs: null, detail: `no closed 15m bar yet for: ${desc}` };
  const last = counted[counted.length - 1];
  const notYet = (extra: string): WaitEval => ({
    met: false,
    metBarTs: null,
    detail: `not met (${counted.length} bars, last ${istHm(last.ts)} close ${fmt(last.close)}${extra}): ${desc}`,
  });
  const met = (b: Bar15, why: string): WaitEval => ({ met: true, metBarTs: b.ts, detail: `met at ${istHm(b.ts)} IST: ${why}` });

  switch (c.kind) {
    case 'CLOSE_ABOVE':
    case 'CLOSE_BELOW': {
      const beyond = (x: number): boolean => (c.kind === 'CLOSE_ABOVE' ? x > c.level : x < c.level);
      let run = 0;
      for (const b of counted) {
        if (!beyond(b.close)) run = 0;
        else if (!isFlat(b)) run += 1;
        else continue; // flat beyond: no increment, no reset
        if (run >= c.closes) return met(b, `${run} close(s) ${c.kind === 'CLOSE_ABOVE' ? 'above' : 'below'} ${fmt(c.level)}, last ${fmt(b.close)}`);
      }
      return notYet(`, run ${run}/${c.closes}`);
    }
    case 'RETEST_HOLD': {
      const up = c.side === 'ABOVE';
      const beyond = (x: number): boolean => (up ? x > c.level : x < c.level);
      const touched = (b: Bar15): boolean => (up ? b.low <= c.level : b.high >= c.level);
      // breakIdx = index in `counted` of the break; -1 = the setter's bar (before the first counted bar).
      let breakIdx: number | null = null;
      let breakLabel = '';
      const anchor = ctx.breakAtSetTs == null ? undefined : sorted.find((b) => b.ts === ctx.breakAtSetTs);
      if (anchor && anchor.ts < sinceTs && isWellFormed(anchor) && !isFlat(anchor) && beyond(anchor.close)) {
        breakIdx = -1;
        breakLabel = `${istHm(anchor.ts)} close ${fmt(anchor.close)} (setter's bar)`;
      }
      let expired = false; // the current run's window has passed; wait for a close back through the level
      for (let i = 0; i < counted.length; i++) {
        const b = counted[i];
        if (!beyond(b.close)) {
          breakIdx = null;
          expired = false;
          continue;
        }
        if (breakIdx !== null && i - breakIdx > c.withinBars) {
          breakIdx = null;
          expired = true;
          continue;
        }
        if (isFlat(b)) continue; // never a break, never a hold; still counted as elapsed
        if (breakIdx === null) {
          if (!expired) {
            breakIdx = i;
            breakLabel = `${istHm(b.ts)} close ${fmt(b.close)}`;
          }
          continue;
        }
        if (touched(b)) {
          return met(b, `break ${breakLabel}, retest ${up ? 'low' : 'high'} ${fmt(up ? b.low : b.high)} held ${fmt(c.level)} with close ${fmt(b.close)}`);
        }
      }
      return notYet(breakIdx === null ? (expired ? ', retest window passed' : ', no break yet') : `, break at ${breakLabel}`);
    }
    case 'CLOSE_IN_ZONE': {
      for (const b of counted) {
        if (!isFlat(b) && b.close >= c.low && b.close <= c.high) return met(b, `close ${fmt(b.close)} inside ${fmt(c.low)}-${fmt(c.high)}`);
      }
      return notYet('');
    }
  }
}

/** Is `lastClose` within k × N15 of triggering `c`? A price already beyond a CLOSE_ABOVE/BELOW level is near. */
export function isNear(c: WaitCondition, lastClose: number, n15: number, k = 0.5): boolean {
  if (!Number.isFinite(lastClose) || !Number.isFinite(n15) || !(n15 > 0) || !Number.isFinite(k) || k < 0) return false;
  const band = k * n15;
  switch (c.kind) {
    case 'CLOSE_ABOVE':
      return lastClose >= c.level - band;
    case 'CLOSE_BELOW':
      return lastClose <= c.level + band;
    case 'RETEST_HOLD':
      return Math.abs(lastClose - c.level) <= band;
    case 'CLOSE_IN_ZONE': {
      const dist = lastClose < c.low ? c.low - lastClose : lastClose > c.high ? lastClose - c.high : 0;
      return dist <= band;
    }
  }
}

const ALLOWED_KEYS: Record<WaitCondition['kind'], readonly string[]> = {
  CLOSE_ABOVE: ['kind', 'level', 'closes'],
  CLOSE_BELOW: ['kind', 'level', 'closes'],
  RETEST_HOLD: ['kind', 'side', 'level', 'withinBars'],
  CLOSE_IN_ZONE: ['kind', 'low', 'high'],
};
const isPrice = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * Validate an untrusted (LLM / API) condition. Strict: numbers must be finite positive numbers (no strings), no
 * unknown fields, and never a timeframe — every condition is on closed 15m bars ('NO_TIMEFRAME_FIELD').
 */
export function parseWaitCondition(x: unknown): { ok: true; c: WaitCondition } | { ok: false; error: string } {
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return { ok: false, error: 'NOT_AN_OBJECT' };
  const o = x as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(o, 'timeframe')) return { ok: false, error: 'NO_TIMEFRAME_FIELD' };
  const kind = o.kind;
  if (typeof kind !== 'string' || !Object.prototype.hasOwnProperty.call(ALLOWED_KEYS, kind)) return { ok: false, error: 'BAD_KIND' };
  const k = kind as WaitCondition['kind'];
  const extra = Object.keys(o).find((key) => !ALLOWED_KEYS[k].includes(key));
  if (extra) return { ok: false, error: `UNKNOWN_FIELD:${extra}` };
  switch (k) {
    case 'CLOSE_ABOVE':
    case 'CLOSE_BELOW':
      if (!isPrice(o.level)) return { ok: false, error: 'BAD_LEVEL' };
      if (o.closes !== 1 && o.closes !== 2) return { ok: false, error: 'BAD_CLOSES' };
      return { ok: true, c: { kind: k, level: o.level, closes: o.closes } };
    case 'RETEST_HOLD':
      if (o.side !== 'ABOVE' && o.side !== 'BELOW') return { ok: false, error: 'BAD_SIDE' };
      if (!isPrice(o.level)) return { ok: false, error: 'BAD_LEVEL' };
      if (typeof o.withinBars !== 'number' || !Number.isInteger(o.withinBars) || o.withinBars < 1 || o.withinBars > MAX_WITHIN_BARS) {
        return { ok: false, error: 'BAD_WITHIN_BARS' };
      }
      return { ok: true, c: { kind: k, side: o.side, level: o.level, withinBars: o.withinBars } };
    case 'CLOSE_IN_ZONE':
      if (!isPrice(o.low) || !isPrice(o.high)) return { ok: false, error: 'BAD_ZONE' };
      if (o.low > o.high) return { ok: false, error: 'BAD_ZONE' };
      return { ok: true, c: { kind: k, low: o.low, high: o.high } };
  }
}

/** One human-readable line (desk packet, reports). */
export function describeWait(c: WaitCondition): string {
  switch (c.kind) {
    case 'CLOSE_ABOVE':
    case 'CLOSE_BELOW': {
      const dir = c.kind === 'CLOSE_ABOVE' ? 'above' : 'below';
      return c.closes === 1 ? `a closed 15m bar closes ${dir} ${fmt(c.level)}` : `${c.closes} closed 15m bars close ${dir} ${fmt(c.level)}`;
    }
    case 'RETEST_HOLD': {
      const up = c.side === 'ABOVE';
      return `a 15m close ${up ? 'above' : 'below'} ${fmt(c.level)}, then within ${c.withinBars} bars a retest (${up ? 'low <=' : 'high >='} ${fmt(c.level)}) that closes ${up ? 'above' : 'below'} it`;
    }
    case 'CLOSE_IN_ZONE':
      return `a closed 15m bar closes inside ${fmt(c.low)}-${fmt(c.high)}`;
  }
}
