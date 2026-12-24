/**
 * One paper trade and the exit rule it follows. The page's backtest, the choices given to the AI and the live paper
 * trades all go through step(), so what was tested is what runs.
 */
export const PER_TRADE = 1_00_000;
/** Buy and sell together, in percent. */
const CHARGES_PCT = 0.3;
/** A price more than this far above the buy-back level is not chased. */
const AGAIN_CHASE = 1.03;
const EPS = 1e-9;

/** All shares are fractions of the first buy price: 0.2 is 20%. */
export interface ExitRule {
  stop: number;
  target: number | null;
  /** Trading days after the first buy. */
  maxDays: number;
  /** Once the price touches `at`, the stop moves up to `to`. */
  lock: { at: number; to: number } | null;
  /** From a gain of `from`, the stop follows `by` below the highest price. */
  trail: { from: number; by: number } | null;
  /** After a sale at the lock, the profit stays invested and the lakh goes back in once at `at`, with its own stop. */
  buyBack: { at: number; stop: number } | null;
}
/**
 * The owner's own rule (2026-12-22): lock +10%, leave that profit in, buy back at +15%, trail 30%, +300% or 180 days.
 * scripts/anand-swing-replay.ts checks it trade by trade against research/anand-swing/exit-search-2026-12-22.
 */
export const OWNER_RULE: ExitRule = { stop: 0.2, target: 3, maxDays: 180, lock: { at: 0.1, to: 0.1 }, trail: { from: 0.3, by: 0.3 }, buyBack: { at: 0.15, stop: 0.07 } };

export type Why = 'STOP' | 'TARGET' | 'TIME' | 'KILL_SWITCH';
export interface Leg { buy: number; buyDay: string; sell: number | null; sellDay: string | null; why: Why | null; /** Rupees after charges, once sold. */ gain: number | null }
export interface Kept { size: number; buy: number; buyDay: string; sell: number | null; sellDay: string | null; why: Why | null; gain: number | null }

export interface SwingTrade {
  rule: ExitRule;
  symbol: string;
  signalDay: string;
  /** First buy: every level is measured from it. */
  first: number;
  /** HOLD: the Rs 1 lakh is in. WAIT: booked, waiting for +15%. DONE: no more buys. */
  phase: 'HOLD' | 'WAIT' | 'DONE';
  stop: number;
  top: number;
  locked: boolean;
  days: number;
  last: number;
  lastDay: string;
  legs: Leg[];
  kept: Kept | null;
  /** The day's high and low already dealt with. Saved, so a restart misses nothing and repeats nothing. */
  seen?: { day: string; high: number; low: number };
}

/** A piece of a day, in order. `eod` marks the day's last piece. */
export interface Bar { d: string; o: number; h: number; l: number; c: number; eod: boolean; /** Lower limit all day: no buyers, so nothing can be sold. */ locked?: boolean }
export type TradeEvent = { type: 'BUY_BACK' | 'BOOKED' | 'SOLD' | 'KEPT_SOLD' | 'LOCKED'; price: number; gain?: number; why?: Why };

export function openTrade(symbol: string, day: string, price: number, rule: ExitRule): SwingTrade {
  return {
    rule, symbol, signalDay: day, first: price, phase: 'HOLD', stop: price * (1 - rule.stop), top: price, locked: false, days: 0, last: price, lastDay: day,
    legs: [{ buy: price, buyDay: day, sell: null, sellDay: null, why: null, gain: null }], kept: null,
  };
}

export const finished = (t: SwingTrade) => t.phase === 'DONE' && (!t.kept || t.kept.sell !== null);
const legPct = (buy: number, sell: number) => (sell / buy - 1) * 100 - CHARGES_PCT;
const keptGain = (k: Kept, price: number) => k.size * (price / k.buy - 1) - ((k.size * price) / k.buy) * 0.0015;

/** Rupees after charges: what is sold, plus what is still in at the latest price. */
export function profit(t: SwingTrade): number {
  const legs = t.legs.reduce((sum, l) => sum + (l.gain ?? legPct(l.buy, t.last) * (PER_TRADE / 100)), 0);
  return legs + (t.kept ? (t.kept.gain ?? keptGain(t.kept, t.last)) : 0);
}

/**
 * Moves the trade through one bar, in place. Within a bar the stop is taken to come first. `canBuy` false (kill switch,
 * or no room) holds back the buy-back only: sales always go on.
 */
export function step(t: SwingTrade, b: Bar, canBuy = true): TradeEvent[] {
  const events: TradeEvent[] = [];
  const { rule } = t;
  if (b.d !== t.lastDay) t.days++;
  if (b.locked) {
    t.last = b.c;
    t.lastDay = b.d;
    return events;
  }
  const keptBefore = t.kept;

  const sell = (price: number, why: Why) => {
    const leg = t.legs[t.legs.length - 1];
    const pct = legPct(leg.buy, price);
    Object.assign(leg, { sell: price, sellDay: b.d, why, gain: pct * (PER_TRADE / 100) });
    const firstLeg = t.legs.length === 1;
    // Only a sale at the lock level books: a trailing stop higher up takes everything out.
    const lockPct = (rule.lock?.to ?? 0) * 100 - CHARGES_PCT;
    const books = !!rule.buyBack && !!rule.lock && firstLeg && why === 'STOP' && pct > lockPct - 3.7 && pct <= lockPct + 0.1;
    if (books) t.kept = { size: leg.gain!, buy: price, buyDay: b.d, sell: null, sellDay: null, why: null, gain: null };
    t.phase = !rule.buyBack || why !== 'STOP' || !firstLeg || pct < 0 ? 'DONE' : 'WAIT';
    events.push({ type: books ? 'BOOKED' : 'SOLD', price, gain: leg.gain!, why });
  };
  const raise = () => {
    const gain = t.top / t.first - 1 + EPS;
    if (rule.lock && !t.locked && gain >= rule.lock.at) {
      t.locked = true;
      t.stop = Math.max(t.stop, t.first * (1 + rule.lock.to));
      events.push({ type: 'LOCKED', price: t.stop });
    }
    if (rule.trail && gain >= rule.trail.from) t.stop = Math.max(t.stop, t.top * (1 - rule.trail.by));
  };

  const target = rule.target === null ? Infinity : t.first * (1 + rule.target);
  if (t.phase === 'HOLD') {
    if (b.o <= t.stop) sell(b.o, 'STOP');
    else if (b.l <= t.stop) sell(t.stop, 'STOP');
    else if (b.h >= target) sell(Math.max(b.o, target), 'TARGET');
    else {
      if (b.h > t.top) {
        t.top = b.h;
        const before = t.stop;
        raise();
        if (t.stop > before && b.c <= t.stop) sell(t.stop, 'STOP');
      }
      if (t.phase === 'HOLD' && t.days >= rule.maxDays && b.eod) sell(b.c, 'TIME');
    }
  } else if (t.phase === 'WAIT' && rule.buyBack) {
    const level = t.first * (1 + rule.buyBack.at);
    if (t.days >= rule.maxDays) t.phase = 'DONE';
    else if (canBuy && b.h >= level && b.o <= level * AGAIN_CHASE && t.last < level) {
      const price = Math.max(b.o, level);
      t.legs.push({ buy: price, buyDay: b.d, sell: null, sellDay: null, why: null, gain: null });
      t.phase = 'HOLD';
      t.top = Math.max(t.top, b.h);
      t.stop = price * (1 - rule.buyBack.stop);
      events.push({ type: 'BUY_BACK', price });
      raise();
      if (b.c <= t.stop) sell(Math.min(t.stop, price), 'STOP');
    }
  }

  const k = keptBefore;
  if (k && k.sell === null) {
    const out = (price: number, why: Why) => {
      Object.assign(k, { sell: price, sellDay: b.d, why, gain: keptGain(k, price) });
      events.push({ type: 'KEPT_SOLD', price, gain: k.gain!, why });
    };
    if (b.h >= target) out(Math.max(b.o, target), 'TARGET');
    else if (t.days >= rule.maxDays && b.eod) out(b.c, 'TIME');
  }
  t.last = b.c;
  t.lastDay = b.d;
  return events;
}

/** Sells everything at one price (kill switch). */
export function closeAll(t: SwingTrade, day: string, price: number): void {
  if (t.phase === 'HOLD') {
    const leg = t.legs[t.legs.length - 1];
    Object.assign(leg, { sell: price, sellDay: day, why: 'KILL_SWITCH', gain: legPct(leg.buy, price) * (PER_TRADE / 100) });
  }
  if (t.kept && t.kept.sell === null) Object.assign(t.kept, { sell: price, sellDay: day, why: 'KILL_SWITCH', gain: keptGain(t.kept, price) });
  Object.assign(t, { phase: 'DONE', last: price, lastDay: day });
}

/** Restates every price after a split or bonus. Gains are already in rupees and stay. */
export function restateTrade(t: SwingTrade, q: number): void {
  t.first *= q; t.stop *= q; t.top *= q; t.last *= q;
  if (t.seen) t.seen = { ...t.seen, high: t.seen.high * q, low: t.seen.low * q };
  for (const l of [...t.legs, ...(t.kept ? [t.kept] : [])]) {
    l.buy *= q;
    if (l.sell !== null) l.sell *= q;
  }
}

export type SignalVerdict = 'BUY' | 'ALREADY_HOLDING' | 'SOLD_TODAY' | 'FULL';
/** What a new signal does, given the same stock's unfinished trades. A trade that is only waiting gives way to it. */
export function onSignal(trades: SwingTrade[], symbol: string, day: string, holding: number, maxOpen: number): { verdict: SignalVerdict; endWait: SwingTrade[] } {
  const same = trades.filter((t) => t.symbol === symbol);
  if (same.some((t) => t.phase === 'HOLD')) return { verdict: 'ALREADY_HOLDING', endWait: [] };
  if (same.some((t) => t.legs[t.legs.length - 1].sellDay === day)) return { verdict: 'SOLD_TODAY', endWait: [] };
  if (holding >= maxOpen) return { verdict: 'FULL', endWait: [] };
  return { verdict: 'BUY', endWait: same.filter((t) => t.phase === 'WAIT') };
}
