import { underlyingAgainst } from './hard-floor';
import { DEFAULT_SESSION_MINUTES } from './noise';
import type { Exposure, PositionSide } from './types';

/**
 * TARGET LADDER FOR REAL POSITIONS (owner 2026-11-03, signal trading live: "same rules as paper"). Pure.
 *
 * A live signal order carries its entry LIMIT and its stop only — no target order — and the paper trades
 * manage their targets in signal-trader/domain/paper.ts. The real positions now get the same ladder, run by
 * the trade-sentinel cycle on every pass:
 *  - several targets: T1 reached → the stop moves to the entry (breakeven); T(n) reached → the stop moves to
 *    T(n−1); the LAST target reached → exit (rule TARGET);
 *  - one target: reaching it does not exit — the stop hands over to the NOISE TRAIL (trailN contract noise
 *    units behind the best price, never below the entry; the entry itself while N is unknown), as paper does;
 *  - the stop only ever ratchets in the trade's favour (`prevStop` is never loosened), and once a moved stop
 *    is crossed the position exits (rule TARGET_TRAIL).
 * The stop BEFORE T1 is not this rule's: a signal trade's own SL is the armed price trigger, a manual trade's
 * is the owner's. "Reached" is measured on the best price since entry (the tracker's holdingHigh / holdingLow,
 * a durable column) together with this LTP, so a restart can never forget a target already reached.
 *
 * Not ported from paper: the breakeven guard (PAPER_STEP_MIN_N) — a real stop steps at the target, as the owner
 * stated the rule. The exit is confirmed like the hard floor (two reads ≥ FLOOR_HARD_CONFIRM_SEC apart) and goes
 * through the same verdict → executor → exit-gate path, whose TARGET_LADDER clause re-checks it (gate.ts).
 */
export type LadderRule = 'TARGET' | 'TARGET_TRAIL';

/** Where a position's targets (and the stop that sized them) came from. */
export type LadderSource = 'signal' | 'ai-trigger' | 'atr-default';

/**
 * `money.ladder` in the sentinel packet. WIRE CONTRACT: written by trade-sentinel, read by the exit gate
 * (packet-facts.ts) and shown with the position. A `type` (not an interface) so it stays Prisma JSON.
 */
export type PacketLadder = {
  v: 1;
  source: LadderSource;
  /** How the targets were set (the signal plan, or the engine rule with its R). */
  detail: string;
  entry: number;
  /** The stop the targets were sized from (R = |entry − riskStop|); null for a signal plan without one. */
  riskStop: number | null;
  /** Nearest first, all beyond the entry. */
  targets: number[];
  /** Targets reached so far (0 … targets.length). */
  stage: number;
  /** The ladder's stop now; null before T1. */
  stop: number | null;
  /** The best price since entry the stage was read from. */
  best: number;
  /** The last target of a several-target ladder was reached: the position exits. */
  lastHit: boolean;
  /** A one-target position past its target: the stop is the noise trail. */
  trailing: boolean;
  /** The ladder's exit is carried out (a SENTINEL-owned F&O position, TARGET_LADDER=on); false = shown only. */
  enforced: boolean;
};

const fin = (x: number | null | undefined): x is number => typeof x === 'number' && Number.isFinite(x);
const r2 = (x: number) => Math.round(x * 100) / 100;

/** The plan's targets beyond the entry in the position's direction, nearest first (wrong-side ones dropped). */
export function ladderTargets(side: PositionSide, entry: number, targets: readonly unknown[] | null | undefined): number[] {
  if (!Array.isArray(targets) || !fin(entry) || entry <= 0) return [];
  const long = side === 'LONG';
  const ok = targets.map(Number).filter((t) => fin(t) && t > 0 && (long ? t > entry : t < entry));
  return [...new Set(ok)].sort((a, b) => (long ? a - b : b - a));
}

export interface LadderInput {
  side: PositionSide;
  entry: number;
  targets: number[];
  /** Best price since entry (holdingHigh long / holdingLow short); null = unknown (the LTP stands in). */
  best: number | null;
  ltp: number;
  /** The contract's 1-minute noise unit, for the one-target trail; null = unknown (the trail sits at the entry). */
  nContract: number | null;
  /** FLOOR_TRAIL_N: the trail's distance behind the best price, in N. */
  trailN: number;
  /** The stop already reached (cycle memory / the last packet): never loosened. */
  prevStop: number | null;
  /**
   * PROFIT LOCK (owner 2026-11-12, CRUDE 8250 PE: +₹1,060 open at 302 rode back to −₹130 because the late
   * entry sat just under T1 and the only lock was "entry after T1"). Once the best open profit since entry
   * reaches `armRupees`, the stop keeps `keep` of it, ratcheting with the best price, whatever the stage.
   * Null/absent = no lock (the ladder alone).
   */
  lock?: ProfitLock | null;
  /**
   * FLOOR_CONFIRM_BASIS=n15 (M0 F8, 2026-11-30 NIFTY 25950CE expiry eve): a crossing of the PROFIT-LOCK stop is an
   * exit only once the underlying has moved at least `confirmN` of its own noise units (N15) against the position
   * from its best point — premium decay alone is held. A TARGET-stage stop (entry / T(n−1) / the one-target trail
   * recomputed this pass) and the last target are never held. Null/absent, or the move unmeasurable ⇒ today's
   * premium-only trip.
   */
  confirm?: LadderUnderlyingConfirm | null;
}

export interface LadderUnderlyingConfirm {
  exposure: Exposure | null;
  underlying: number | null;
  /** The underlying at the position's best point (FloorAnchors.best.underlying). */
  bestUnderlying: number | null;
  /** The underlying's noise unit the confirm is read in (N15). */
  nUnderlying: number | null;
  /** FLOOR_NOISE_CONFIRM_N. */
  confirmN: number;
  /** The unit's label for the detail (default `N`). */
  unit?: string;
}

export interface ProfitLock {
  armRupees: number;
  /** 0–1: the share of the best open profit the stop keeps. */
  keep: number;
  /** Rupees per 1 point of premium: |qty| × the exchange value factor. */
  rupeesPerPoint: number;
  /**
   * The least favourable move (points) before the lock arms, whatever the rupees (see {@link profitLockMinMove}).
   * Prod 2026-11-12: IDEA 15 CE × 71,475 made ₹750 on ONE tick (0.09 → 0.11) — a rupee-only lock sat a tick under.
   */
  minMove?: number;
}

/**
 * The lock's minimum move: max(2 × the contract's 1-min noise unit, 3% of the entry, 5 ticks). The tick is
 * estimated (0.01 under ₹1, 0.05 above) — the Angel tick is not on the cycle's tick. Pure.
 */
export function profitLockMinMove(entry: number, nContract: number | null | undefined): number {
  const n = fin(nContract) && nContract > 0 ? nContract : 0;
  const tick = entry < 1 ? 0.01 : 0.05;
  return r2(Math.max(2 * n, 0.03 * entry, 5 * tick));
}

/** The profit-lock stop for this best price; null while unarmed or unknown. Pure. */
export function profitLockStop(side: PositionSide, entry: number, best: number, lock: ProfitLock | null | undefined): number | null {
  if (!lock || !fin(entry) || !fin(best) || !(lock.rupeesPerPoint > 0) || !(lock.armRupees > 0) || !(lock.keep > 0)) return null;
  const long = side === 'LONG';
  const gain = long ? best - entry : entry - best;
  if (!(gain > 0) || gain * lock.rupeesPerPoint < lock.armRupees) return null;
  if (fin(lock.minMove) && gain < lock.minMove - 1e-9) return null;
  const keep = Math.min(lock.keep, 1);
  return r2(long ? entry + keep * gain : entry - keep * gain);
}

export interface LadderReading {
  stage: number;
  stop: number | null;
  best: number;
  lastHit: boolean;
  trailing: boolean;
  /** The exit this read calls for (unconfirmed — the cycle confirms it); null = hold. */
  trip: LadderRule | null;
  detail: string;
  /** FLOOR_CONFIRM_BASIS=n15: the profit-lock stop is crossed but the underlying has not confirmed it — held. */
  noiseHeld?: boolean;
}

export function ladderReading(i: LadderInput): LadderReading {
  const long = i.side === 'LONG';
  const ts = ladderTargets(i.side, i.entry, i.targets);
  const best = fin(i.best) && i.best > 0 ? (long ? Math.max(i.best, i.ltp) : Math.min(i.best, i.ltp)) : i.ltp;
  const beyond = (p: number, level: number) => (long ? p >= level - 1e-9 : p <= level + 1e-9);
  const tighter = (a: number, b: number | null) => b === null || (long ? a > b : a < b);
  const k = ts.filter((t) => beyond(best, t)).length;

  let computed: number | null = null;
  let trailing = false;
  let how = '';
  if (ts.length === 1 && k === 1) {
    trailing = true;
    const n = fin(i.nContract) && i.nContract > 0 && i.trailN > 0 ? i.nContract : null;
    const raw = n === null ? i.entry : long ? best - i.trailN * n : best + i.trailN * n;
    computed = r2(long ? Math.max(i.entry, raw) : Math.min(i.entry, raw));
    how = `only target ${ts[0]} reached (best ${r2(best)}): noise trail ${n === null ? 'at the entry (N unknown)' : `${i.trailN}× N ${r2(n)} behind the best, floored at the entry`}`;
  } else if (k >= 1) {
    computed = k === 1 ? i.entry : ts[k - 2];
    how = `T${k} ${ts[k - 1]} reached (best ${r2(best)}): stop at ${k === 1 ? 'the entry' : `T${k - 1}`}`;
  }
  // The target-stage stop alone (entry / T(n−1) / the one-target trail), before the profit lock tightens it.
  const stageStop = computed;
  const locked = profitLockStop(i.side, i.entry, best, i.lock);
  if (locked !== null && tighter(locked, computed)) {
    const L = i.lock as ProfitLock;
    const lockHow = `profit lock: best ${r2(best)} (+₹${Math.round(Math.abs(best - i.entry) * L.rupeesPerPoint)} open), stop keeps ${Math.round(Math.min(L.keep, 1) * 100)}% at ${locked}`;
    how = how ? `${how}; ${lockHow}` : lockHow;
    computed = locked;
  }
  const prev = fin(i.prevStop) && i.prevStop > 0 ? i.prevStop : null;
  const stop = computed !== null && tighter(computed, prev) ? computed : prev;
  const lastHit = ts.length >= 2 && k === ts.length;
  const crossesAt = (level: number | null) => level !== null && (long ? i.ltp <= level + 1e-9 : i.ltp >= level - 1e-9);
  const crossed = crossesAt(stop);
  // FLOOR_CONFIRM_BASIS=n15: a crossing the TARGET-stage stop (recomputed this pass from the durable best) does not
  // explain is the profit lock's (this pass's or one ratcheted into prevStop) — it needs the underlying to confirm.
  const held = !lastHit && crossed && !crossesAt(stageStop) ? lockNoise(i.confirm) : null;
  const trip: LadderRule | null = lastHit ? 'TARGET' : crossed && !held ? 'TARGET_TRAIL' : null;
  const detail = held
    ? `LTP ${i.ltp} crossed the profit lock stop ${stop} but held: the underlying is only ${held.adverse} pts (${held.adverseN} ${held.unit}) ` +
      `against from its best (< ${held.confirmN} ${held.unit}) — premium noise/decay, not the move`
    : trip === 'TARGET'
      ? `last target T${ts.length} ${ts[ts.length - 1]} reached (best ${r2(best)}, LTP ${i.ltp}) — exit`
      : trip === 'TARGET_TRAIL'
      ? `LTP ${i.ltp} crossed the ladder stop ${stop}${how ? ` (${how})` : ''}`
      : k === 0 && locked === null
      ? `no target reached yet (best ${r2(best)}; T1 ${ts[0] ?? 'none'})`
      : `${how}${stop !== computed ? ` — kept the tighter stop ${stop}` : ''}`;
  return { stage: k, stop, best: r2(best), lastHit, trailing, trip, detail, ...(held ? { noiseHeld: true } : {}) };
}

/** The confirm's reading when the underlying is measurably LESS than confirmN units against from its best; else null (trip). */
function lockNoise(c: LadderUnderlyingConfirm | null | undefined): { adverse: number; adverseN: number; confirmN: number; unit: string } | null {
  if (!c || !fin(c.confirmN) || c.confirmN <= 0) return null;
  const n = fin(c.nUnderlying) && c.nUnderlying > 0 ? c.nUnderlying : null;
  const adverse = underlyingAgainst(c.exposure, c.bestUnderlying, c.underlying);
  if (n === null || adverse === null || adverse >= c.confirmN * n - 1e-9) return null;
  return { adverse, adverseN: r2(adverse / n), confirmN: c.confirmN, unit: c.unit ?? 'N' };
}

/**
 * The R for a manual position whose stop is unknown (owner: "give them targets as we do for the others"):
 * 1 × the contract's DAILY ATR, approximated as its 1-minute noise unit × √(session minutes) — the inverse of
 * exit-discipline's daily → 1-minute scaling, and the paper watch's fallback for a carried trade's daily ATR
 * (trade-setup sizes its stop at 1 × daily ATR too). A long is capped at half its entry price so the stop
 * stays a positive price (an option premium's daily range can rival the premium). Null = N unknown.
 */
export function defaultLadderStop(side: PositionSide, entry: number, nContract: number | null, sessionMinutes = DEFAULT_SESSION_MINUTES): number | null {
  if (!fin(entry) || entry <= 0 || !fin(nContract) || nContract <= 0) return null;
  let risk = nContract * Math.sqrt(sessionMinutes);
  if (side === 'LONG') risk = Math.min(risk, entry * 0.5);
  return r2(side === 'LONG' ? entry - risk : entry + risk);
}

/**
 * PROFIT_LOCK_ARM_RUPEES (default 750; 0 = off) and PROFIT_LOCK_KEEP_PCT (default 50, 10–90). A bad value
 * keeps the default — a typo never switches the lock off.
 */
export function parseProfitLockConfig(env: Record<string, string | undefined>): { armRupees: number; keep: number } | null {
  const num = (raw: string | undefined, d: number, lo: number, hi: number) => {
    const v = Number(String(raw ?? '').trim());
    return String(raw ?? '').trim() !== '' && Number.isFinite(v) && v >= lo && v <= hi ? v : d;
  };
  const arm = num(env.PROFIT_LOCK_ARM_RUPEES, 750, 0, 1_000_000);
  if (arm === 0) return null;
  return { armRupees: arm, keep: num(env.PROFIT_LOCK_KEEP_PCT, 50, 10, 90) / 100 };
}

/** TARGET_LADDER: on (exits carried out) | observe (targets computed and shown, no exit) | off. Default on. */
export type LadderMode = 'on' | 'observe' | 'off';
export function parseLadderMode(raw: string | undefined): LadderMode {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'off' || v === 'false' ? 'off' : v === 'observe' ? 'observe' : 'on';
}
