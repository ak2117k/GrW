/**
 * READ-ONLY replay of the M1 plan CODE rules on one session of closed 15m bars (spec 2026-11-30-supreme-trader-design.md,
 * M1 Task 18). Pure: no DB, no DI, no broker, no clock. Consumes the Task 4/5 helpers — never re-implements them:
 *   detectRange / rangeLevels / rangeBreak / trailStop / n15Of (domain/structure.ts), evaluateWait (domain/wait-for.ts),
 *   estimateCharges (trade-sentinel/charges.ts), venueSession (exit-discipline/session-bars.ts).
 *
 * RULES REPLAYED (one plan per underlying per session; intraday; every decision at a CLOSED 15m bar of the UNDERLYING):
 *  RANGE  While no break has happened, at each bar close detectRange(today's bars so far, N15) is the live range. Its
 *         rangeLevels become RESTING orders for the next bar: LONG limit at the entry-zone top (low + 0.25 N15), SHORT
 *         limit at the zone bottom (high − 0.25 N15); a bar that opens past the limit fills at its open; a bar that
 *         touches both zones fills neither (order unknown). SL = 0.5 N15 outside the edge, target = 0.1 N15 short of the
 *         far edge (structure constants). Re-enter on the next touch after an exit (never on the exit bar).
 *         A rangeBreak close (≥ 0.25 N15 beyond an edge) ends range trading for the session (an open range trade exits
 *         at that close, RANGE_BREAK) and opens the TREND watch in the break direction.
 *  TREND_PULLBACK  The watch is a WAIT_FOR RETEST_HOLD on the broken edge (withinBars, default 8), the break bar as
 *         the setter's bar (breakAtSetTs). Met ⇒ enter at that bar's close. SL = the farther of edge ∓ 0.5 N15 and the
 *         retest bar's extreme ∓ 0.1 N15; then trailStop (0.1 N15 beyond each newly confirmed 15m swing, never loosens).
 *         No target. After a trend exit the watch re-arms from the exit bar (a fresh close back through the edge, then a
 *         new break and retest are needed — evaluateWait semantics).
 *  HARD Rs CAP  capDistance = riskRupees / (lotQty × lots × delta) in underlying points. The trade's effective stop is
 *         the TIGHTER of the structural SL and entry ∓ capDistance (the hard limit is code the plan cannot widen) —
 *         exit reason CAP_STOP when the cap stop is the one hit.
 *  CAP_INSIDE_NOISE (plan-agent-validate.ts: cap < N15 ⇒ refuse RE_ENTER / ADD) — the noise unit is the underlying
 *         N15 vs capDistance, or, when contractBars are given, the CONTRACT's premium N15 vs riskRupees/(lotQty × lots).
 *         Every trade carries the flag at its lots and at 2 lots. applyCapNoiseRule (default true) refuses flagged
 *         RE-entries (first entries are only flagged: the code rule covers RE_ENTER / ADD; the prompt asks the AI to
 *         stand aside on ENTER too).
 *  LIMITS  re-entries ≤ maxReentries per plan, stop after maxLosingReentries (3) losing re-entries; no new entry or
 *         re-entry in the venue's last 30 min (NSE close 15:30 ⇒ none from 15:00; MCX 23:55 ⇒ none from 23:25);
 *         every open trade squares off at the last bar's close (SESSION_END).
 *  FILLS  Intra-bar order is unknown, so it is resolved AGAINST the trade: on a fill bar only the stop is checked; on
 *         later bars the stop is checked before the target. Gaps through a level fill at the bar open.
 *
 * Money: pnlRupees = signed underlying move × lotQty × lots × delta (gross). Charges: estimateCharges on the OPT
 * schedule at the premium proxy when `premium` is given (an option is always bought: CE for LONG, PE for SHORT),
 * else on the FUT schedule at underlying prices. netRupees = pnlRupees − charges.
 */
import { estimateCharges } from '../../trade-sentinel/charges';
import { venueSession, istMinuteOf } from '../../exit-discipline/session-bars';
import { BAR_MS, type Bar15, type PlanDirection, type WaitCondition } from '../domain/plan.types';
import { detectRange, n15Of, rangeBreak, rangeLevels, trailStop, type Range } from '../domain/structure';
import { evaluateWait } from '../domain/wait-for';

export type ReplaySetup = 'RANGE' | 'TREND_PULLBACK';
export type ReplayExitReason = 'SL' | 'CAP_STOP' | 'TARGET' | 'TRAIL' | 'RANGE_BREAK' | 'SESSION_END';

export interface ReplayInput {
  underlying: string;
  /** The session's closed 15m bars of the UNDERLYING (analysis session). */
  bars: Bar15[];
  /** Closed 15m premium bars of the traded contract: when given, CAP_INSIDE_NOISE is judged on premium N15. */
  contractBars?: Bar15[];
  /** Rs per 1-point move of the quoted price per lot (lotSize × MCX value factor). */
  lotQty: number;
  /** Hard Rs cap per order (Rs 2,000 for plan orders). */
  riskRupees: number;
  /** Re-entries allowed after the first entry (per plan). */
  maxReentries: number;
  /** Exchange of the underlying's line; default NSE. */
  exchange?: string;
  /** Earlier sessions' closed 15m bars: N15 warm-up only (never a range touch). */
  priorBars?: Bar15[];
  /** Lots per order; default 1. */
  lots?: number;
  /** Underlying → instrument sensitivity (1 = future; 0.5 = ATM option proxy); default 1. */
  delta?: number;
  /** Option premium proxy for charges; null/absent ⇒ futures charges. */
  premium?: number | null;
  /** Stop re-entering after this many losing re-entries; default 3. */
  maxLosingReentries?: number;
  /** Refuse RE-entries whose Rs cap is inside 1 N15 (CAP_INSIDE_NOISE); default true. */
  applyCapNoiseRule?: boolean;
  /** RETEST_HOLD window for the trend watch, in counted 15m bars; default 8. */
  retestWithinBars?: number;
}

export interface ReplayTrade {
  setup: ReplaySetup;
  direction: PlanDirection;
  entryTs: number;
  entry: number;
  exitTs: number;
  exit: number;
  reason: ReplayExitReason;
  /** Signed underlying move / N15 at entry. */
  pnlUnderlyingN15: number;
  /** Gross Rs. */
  pnlRupees: number;
  charges: number;
  netRupees: number;
  /** Structural SL at entry (underlying). */
  sl: number;
  /** Effective stop at entry: the tighter of sl and the hard Rs cap stop. */
  slEffective: number;
  target: number | null;
  n15: number;
  isReentry: boolean;
  /** Rs cap as an underlying distance. */
  capDistance: number;
  /** The noise unit the cap was compared with (underlying N15, or premium N15 when contractBars were given). */
  noiseUnit: number | null;
  noiseBasis: 'UNDERLYING_N15' | 'PREMIUM_N15';
  /** Cap inside one noise unit at this trade's lots. */
  capInsideNoise: boolean;
  /** Same check at 2 lots. */
  capInsideNoise2Lots: boolean;
  rangeLow: number | null;
  rangeHigh: number | null;
  /** TREND_PULLBACK: the broken edge. */
  level: number | null;
}

export interface ReplayBreak {
  ts: number;
  direction: 'UP' | 'DOWN';
  level: number;
  range: Range;
}

export interface ReplayDayResult {
  trades: ReplayTrade[];
  breaks: ReplayBreak[];
  /** Every range read at a bar close (first sighting of each distinct range). */
  ranges: Array<{ ts: number; range: Range; n15: number }>;
  /** Re-entries refused by CAP_INSIDE_NOISE (applyCapNoiseRule). */
  refusedCapNoise: number;
  /** Re-entries refused by the re-entry count / losing-streak limits. */
  refusedLimit: number;
}

const r2 = (x: number): number => Math.round(x * 100) / 100;
const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

interface Open {
  setup: ReplaySetup;
  direction: PlanDirection;
  entryTs: number;
  entryIdx: number;
  entry: number;
  sl: number;
  slEffective: number;
  /** Live stop (trend: ratchets with trailStop; range: slEffective). */
  stop: number;
  target: number | null;
  n15: number;
  isReentry: boolean;
  capDistance: number;
  noiseUnit: number | null;
  noiseBasis: ReplayTrade['noiseBasis'];
  capInsideNoise: boolean;
  capInsideNoise2Lots: boolean;
  rangeLow: number | null;
  rangeHigh: number | null;
  level: number | null;
}

function assert15m(bars: readonly Bar15[]): Bar15[] {
  const b = [...bars].sort((x, y) => x.ts - y.ts);
  for (let i = 1; i < b.length; i++) if (b[i].ts - b[i - 1].ts < BAR_MS) throw new Error('NOT_15M');
  return b;
}

/** The whole replay of one session: trades plus the ranges / breaks it read and the refusals. */
export function replayDayDetailed(i: ReplayInput): ReplayDayResult {
  const bars = assert15m(i.bars);
  const prior = assert15m((i.priorBars ?? []).filter((b) => bars.length === 0 || b.ts < bars[0].ts));
  const contract = i.contractBars ? assert15m(i.contractBars) : null;
  const exchange = i.exchange ?? 'NSE';
  const lots = fin(i.lots) && i.lots > 0 ? i.lots : 1;
  const delta = fin(i.delta) && i.delta > 0 ? i.delta : 1;
  const maxLosing = fin(i.maxLosingReentries) ? i.maxLosingReentries : 3;
  const applyCap = i.applyCapNoiseRule !== false;
  const within = fin(i.retestWithinBars) ? i.retestWithinBars : 8;
  const session = venueSession(exchange);
  const cutoffMin = session ? session.toMin - 30 : Number.POSITIVE_INFINITY;
  const out: ReplayDayResult = { trades: [], breaks: [], ranges: [], refusedCapNoise: 0, refusedLimit: 0 };
  if (bars.length === 0 || !(i.lotQty > 0) || !(i.riskRupees > 0)) return out;

  const capDistance = (l: number): number => i.riskRupees / (i.lotQty * l * delta);
  /** Fill on a resting order inside bar j is allowed while the bar starts before the cutoff. */
  const fillAllowed = (b: Bar15): boolean => istMinuteOf(b.ts) < cutoffMin;
  /** An entry at bar j's CLOSE is allowed when the close is at or before the cutoff. */
  const closeEntryAllowed = (b: Bar15): boolean => istMinuteOf(b.ts) + 15 <= cutoffMin;

  let entries = 0;
  let reentriesUsed = 0;
  let losingReentries = 0;
  let open: Open | null = null;
  let activeRange: Range | null = null;
  let rangeN15 = 0;
  let rangeDone = false;
  let lastTrendExitTs: number | null = null;
  let watch: { cond: WaitCondition; sinceTs: number; breakAtSetTs: number | null; direction: PlanDirection; level: number } | null = null;

  const n15At = (j: number): number | null => n15Of([...prior, ...bars.slice(0, j + 1)]);

  const noiseFor = (decisionEndTs: number, n15: number): { unit: number | null; basis: ReplayTrade['noiseBasis']; inside: (l: number) => boolean } => {
    if (contract) {
      const closed = contract.filter((b) => b.ts + BAR_MS <= decisionEndTs);
      const pn = closed.length ? n15Of(closed) : null;
      return { unit: pn, basis: 'PREMIUM_N15', inside: (l) => pn === null || i.riskRupees / (i.lotQty * l) < pn };
    }
    return { unit: n15, basis: 'UNDERLYING_N15', inside: (l) => capDistance(l) < n15 };
  };

  /** May a new entry be taken now? Records refusals. */
  const mayEnter = (capInside: boolean): boolean => {
    if (entries === 0) return true;
    if (reentriesUsed >= i.maxReentries || losingReentries >= maxLosing) {
      out.refusedLimit++;
      return false;
    }
    if (applyCap && capInside) {
      out.refusedCapNoise++;
      return false;
    }
    return true;
  };

  const openTrade = (o: Omit<Open, 'slEffective' | 'stop' | 'capDistance' | 'noiseUnit' | 'noiseBasis' | 'capInsideNoise' | 'capInsideNoise2Lots' | 'isReentry'>, decisionEndTs: number): Open | null => {
    const nz = noiseFor(decisionEndTs, o.n15);
    const inside = nz.inside(lots);
    if (!mayEnter(inside)) return null;
    const cap = capDistance(lots);
    // rounded to the paisa on the TIGHTER side: the cap is never loosened by rounding
    const capStop = o.direction === 'LONG' ? Math.ceil((o.entry - cap) * 100 - 1e-9) / 100 : Math.floor((o.entry + cap) * 100 + 1e-9) / 100;
    const slEffective = o.direction === 'LONG' ? Math.max(o.sl, capStop) : Math.min(o.sl, capStop);
    const isReentry = entries > 0;
    entries++;
    if (isReentry) reentriesUsed++;
    return {
      ...o,
      slEffective,
      stop: slEffective,
      capDistance: r2(cap),
      noiseUnit: nz.unit === null ? null : r2(nz.unit),
      noiseBasis: nz.basis,
      capInsideNoise: inside,
      capInsideNoise2Lots: nz.inside(2),
      isReentry,
    };
  };

  const close = (o: Open, exitTs: number, exitRaw: number, reason: ReplayExitReason): void => {
    const exit = r2(exitRaw);
    const signed = o.direction === 'LONG' ? exit - o.entry : o.entry - exit;
    const pnlRupees = r2(signed * i.lotQty * lots * delta);
    const qty = i.lotQty * lots;
    let charges: number;
    if (fin(i.premium) && i.premium > 0) {
      const exitPrem = Math.max(0.05, i.premium + delta * signed);
      charges = estimateCharges({ segment: 'OPT', entryPrice: i.premium, exitPrice: exitPrem, qty, side: 'LONG' });
    } else {
      charges = estimateCharges({ segment: 'FUT', entryPrice: o.entry, exitPrice: exit, qty, side: o.direction });
    }
    charges = r2(charges);
    if (o.isReentry && pnlRupees - charges < 0) losingReentries++;
    if (o.setup === 'TREND_PULLBACK') lastTrendExitTs = exitTs;
    out.trades.push({
      setup: o.setup,
      direction: o.direction,
      entryTs: o.entryTs,
      entry: o.entry,
      exitTs,
      exit,
      reason,
      pnlUnderlyingN15: r2(signed / o.n15),
      pnlRupees,
      charges,
      netRupees: r2(pnlRupees - charges),
      sl: o.sl,
      slEffective: o.slEffective,
      target: o.target,
      n15: r2(o.n15),
      isReentry: o.isReentry,
      capDistance: o.capDistance,
      noiseUnit: o.noiseUnit,
      noiseBasis: o.noiseBasis,
      capInsideNoise: o.capInsideNoise,
      capInsideNoise2Lots: o.capInsideNoise2Lots,
      rangeLow: o.rangeLow,
      rangeHigh: o.rangeHigh,
      level: o.level,
    });
  };

  /** Intra-bar stop / target for an open trade on bar b (stop first). Returns true when it closed. */
  const stopOrTarget = (o: Open, b: Bar15, checkTarget: boolean): boolean => {
    const long = o.direction === 'LONG';
    const stopReason: ReplayExitReason = o.setup === 'TREND_PULLBACK' && o.stop !== o.slEffective ? 'TRAIL' : o.stop === o.sl ? 'SL' : 'CAP_STOP';
    if (long ? b.open <= o.stop : b.open >= o.stop) {
      close(o, b.ts, b.open, stopReason);
      return true;
    }
    if (long ? b.low <= o.stop : b.high >= o.stop) {
      close(o, b.ts, o.stop, stopReason);
      return true;
    }
    if (checkTarget && o.target !== null) {
      if (long ? b.open >= o.target : b.open <= o.target) {
        close(o, b.ts, b.open, 'TARGET');
        return true;
      }
      if (long ? b.high >= o.target : b.low <= o.target) {
        close(o, b.ts, o.target, 'TARGET');
        return true;
      }
    }
    return false;
  };

  for (let j = 0; j < bars.length; j++) {
    const b = bars[j];
    let exitedThisBar = false;

    // 1. Intra-bar: an open trade's stop / target.
    if (open && open.entryIdx < j) {
      if (stopOrTarget(open, b, true)) {
        open = null;
        exitedThisBar = true;
      }
    }

    // 2. Intra-bar: resting RANGE orders from the range read at the previous close.
    if (!open && !exitedThisBar && !rangeDone && activeRange && fillAllowed(b)) {
      const n = rangeN15;
      const L = rangeLevels(activeRange, 'LONG', n);
      const S = rangeLevels(activeRange, 'SHORT', n);
      const hitL = !!L && b.low <= L.entryHigh && b.open > L.sl;
      const hitS = !!S && b.high >= S.entryLow && b.open < S.sl;
      if (hitL !== hitS) {
        const dir: PlanDirection = hitL ? 'LONG' : 'SHORT';
        const lv = (hitL ? L : S)!;
        const entry = r2(dir === 'LONG' ? Math.min(b.open, lv.entryHigh) : Math.max(b.open, lv.entryLow));
        const o = openTrade(
          { setup: 'RANGE', direction: dir, entryTs: b.ts, entryIdx: j, entry, sl: lv.sl, target: lv.target, n15: n, rangeLow: activeRange.low, rangeHigh: activeRange.high, level: null },
          b.ts,
        );
        if (o) {
          open = o;
          if (stopOrTarget(o, b, false)) {
            open = null;
            exitedThisBar = true;
          }
        }
      }
    }

    // 3. Bar close.
    const n15 = n15At(j);
    if (n15 === null) continue;

    // 3a. Range break (judged against the range that was live before this bar).
    if (!rangeDone && activeRange) {
      const brk = rangeBreak(activeRange, b, rangeN15);
      if (brk) {
        rangeDone = true;
        const level = brk === 'UP' ? activeRange.high : activeRange.low;
        out.breaks.push({ ts: b.ts, direction: brk, level, range: activeRange });
        if (open && open.setup === 'RANGE') {
          close(open, b.ts, b.close, 'RANGE_BREAK');
          open = null;
          exitedThisBar = true;
        }
        watch = {
          cond: { kind: 'RETEST_HOLD', side: brk === 'UP' ? 'ABOVE' : 'BELOW', level, withinBars: within },
          sinceTs: b.ts + BAR_MS,
          breakAtSetTs: b.ts,
          direction: brk === 'UP' ? 'LONG' : 'SHORT',
          level,
        };
        activeRange = null;
      }
    }

    // 3b. Trend trade: ratchet the trail on the closed bars.
    if (open && open.setup === 'TREND_PULLBACK') {
      const t = trailStop(open.direction, [...prior, ...bars.slice(0, j + 1)], open.stop, open.n15);
      if (t !== null && (open.direction === 'LONG' ? t > open.stop : t < open.stop)) open.stop = t;
    }

    // 3c. Trend watch (WAIT_FOR RETEST_HOLD on the broken edge, evaluated by code).
    if (watch && !open && !exitedThisBar) {
      const ev = evaluateWait(watch.cond, bars.slice(0, j + 1), watch.sinceTs, { exchange, nowMs: b.ts + BAR_MS, breakAtSetTs: watch.breakAtSetTs });
      if (ev.met && ev.metBarTs === b.ts) {
        const w = watch;
        // consumed either way; re-arms from this bar
        watch = { ...w, sinceTs: b.ts + BAR_MS, breakAtSetTs: null };
        if (closeEntryAllowed(b)) {
          const long = w.direction === 'LONG';
          const sl = r2(long ? Math.min(w.level - 0.5 * n15, b.low - 0.1 * n15) : Math.max(w.level + 0.5 * n15, b.high + 0.1 * n15));
          const o = openTrade({ setup: 'TREND_PULLBACK', direction: w.direction, entryTs: b.ts, entryIdx: j, entry: r2(b.close), sl, target: null, n15, rangeLow: null, rangeHigh: null, level: w.level }, b.ts + BAR_MS);
          if (o) open = o;
        }
      }
    } else if (watch && lastTrendExitTs === b.ts) {
      // a trend exit this bar: the next pullback needs a fresh close back through the edge and a new break.
      watch = { ...watch, sinceTs: b.ts + BAR_MS, breakAtSetTs: null };
    }

    // 3d. Re-read the range while range trading is live and flat (levels of an open trade stay frozen).
    if (!rangeDone && !open) {
      const r = detectRange(bars.slice(0, j + 1), n15);
      if (r && (!activeRange || r.low !== activeRange.low || r.high !== activeRange.high)) out.ranges.push({ ts: b.ts, range: r, n15: r2(n15) });
      activeRange = r;
      rangeN15 = n15;
    }
  }

  if (open) {
    const last = bars[bars.length - 1];
    close(open, last.ts, last.close, 'SESSION_END');
  }
  return out;
}

/** The replayed trades of one session (see replayDayDetailed for the rules). @throws Error('NOT_15M') */
export function replayDay(i: ReplayInput): ReplayTrade[] {
  return replayDayDetailed(i).trades;
}
