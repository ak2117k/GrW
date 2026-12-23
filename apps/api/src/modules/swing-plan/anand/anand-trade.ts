/**
 * The owner's exit rule for ANAND SWING (chosen 2026-12-22). Ported from research/anand-swing/exit-search-2026-12-22
 * (bb2.js group(), lay.js layer()); scripts/anand-swing-replay.ts checks it trade by trade against those files.
 *
 *  1. Buy Rs 1 lakh. Stop 20% below.
 *  2. Touch +10%: the stop moves to +10%. When it is hit the Rs 1 lakh comes out and the profit stays in ("kept").
 *  3. From +30% the stop trails 30% below the high.
 *  4. After the booking, +15% above the FIRST buy: buy Rs 1 lakh back once, stop 7% below that price, same trail.
 *  5. Everything ends at +300% of the first buy or after 180 trading days.
 */
export const PER_TRADE = 1_00_000;
/** Buy and sell together, in percent. */
const CHARGES_PCT = 0.3;
const STOP = 0.2;
const LOCK = 0.1;
const TRAIL = 0.3;
const AGAIN = 0.15;
const AGAIN_STOP = 0.07;
/** A price more than this far above the buy-back level is not chased. */
const AGAIN_CHASE = 1.03;
const TARGET = 3;
export const MAX_DAYS = 180;
const EPS = 1e-9;

export type Why = 'STOP' | 'TARGET' | 'DAY_180' | 'KILL_SWITCH';
export interface Leg { buy: number; buyDay: string; sell: number | null; sellDay: string | null; why: Why | null; /** Rupees after charges, once sold. */ gain: number | null }
export interface Kept { size: number; buy: number; buyDay: string; sell: number | null; sellDay: string | null; why: Why | null; gain: number | null }

export interface AnandTrade {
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
export type AnandEvent = { type: 'BUY_BACK' | 'BOOKED' | 'SOLD' | 'KEPT_SOLD' | 'LOCKED'; price: number; gain?: number; why?: Why };

export function openTrade(symbol: string, day: string, price: number): AnandTrade {
  return {
    symbol, signalDay: day, first: price, phase: 'HOLD', stop: price * (1 - STOP), top: price, locked: false, days: 0, last: price, lastDay: day,
    legs: [{ buy: price, buyDay: day, sell: null, sellDay: null, why: null, gain: null }], kept: null,
  };
}

export const finished = (t: AnandTrade) => t.phase === 'DONE' && (!t.kept || t.kept.sell !== null);
const legPct = (buy: number, sell: number) => (sell / buy - 1) * 100 - CHARGES_PCT;
const keptGain = (k: Kept, price: number) => k.size * (price / k.buy - 1) - ((k.size * price) / k.buy) * 0.0015;

/** Rupees after charges: what is sold, plus what is still in at the latest price. */
export function profit(t: AnandTrade): number {
  const legs = t.legs.reduce((sum, l) => sum + (l.gain ?? legPct(l.buy, t.last) * (PER_TRADE / 100)), 0);
  return legs + (t.kept ? (t.kept.gain ?? keptGain(t.kept, t.last)) : 0);
}

/**
 * Moves the trade through one bar, in place. Within a bar the stop is taken to come first. `canBuy` false (kill switch,
 * or no room) holds back the buy-back only: sales always go on.
 */
export function step(t: AnandTrade, b: Bar, canBuy = true): AnandEvent[] {
  const events: AnandEvent[] = [];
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
    // Only a sale at the +10% level books: a trailing stop higher up takes everything out.
    const books = firstLeg && why === 'STOP' && pct > 6 && pct <= 9.8;
    if (books) t.kept = { size: leg.gain!, buy: price, buyDay: b.d, sell: null, sellDay: null, why: null, gain: null };
    t.phase = why !== 'STOP' || !firstLeg || pct < 0 ? 'DONE' : 'WAIT';
    events.push({ type: books ? 'BOOKED' : 'SOLD', price, gain: leg.gain!, why });
  };
  const raise = () => {
    const gain = t.top / t.first - 1 + EPS;
    if (!t.locked && gain >= LOCK) {
      t.locked = true;
      t.stop = Math.max(t.stop, t.first * (1 + LOCK));
      events.push({ type: 'LOCKED', price: t.stop });
    }
    if (gain >= TRAIL) t.stop = Math.max(t.stop, t.top * (1 - TRAIL));
  };

  const target = t.first * (1 + TARGET);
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
      if (t.phase === 'HOLD' && t.days >= MAX_DAYS && b.eod) sell(b.c, 'DAY_180');
    }
  } else if (t.phase === 'WAIT') {
    const level = t.first * (1 + AGAIN);
    if (t.days >= MAX_DAYS) t.phase = 'DONE';
    else if (canBuy && b.h >= level && b.o <= level * AGAIN_CHASE && t.last < level) {
      const price = Math.max(b.o, level);
      t.legs.push({ buy: price, buyDay: b.d, sell: null, sellDay: null, why: null, gain: null });
      t.phase = 'HOLD';
      t.top = Math.max(t.top, b.h);
      t.stop = price * (1 - AGAIN_STOP);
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
    else if (t.days >= MAX_DAYS && b.eod) out(b.c, 'DAY_180');
  }
  t.last = b.c;
  t.lastDay = b.d;
  return events;
}

/** Sells everything at one price (kill switch). */
export function closeAll(t: AnandTrade, day: string, price: number): void {
  if (t.phase === 'HOLD') {
    const leg = t.legs[t.legs.length - 1];
    Object.assign(leg, { sell: price, sellDay: day, why: 'KILL_SWITCH', gain: legPct(leg.buy, price) * (PER_TRADE / 100) });
  }
  if (t.kept && t.kept.sell === null) Object.assign(t.kept, { sell: price, sellDay: day, why: 'KILL_SWITCH', gain: keptGain(t.kept, price) });
  Object.assign(t, { phase: 'DONE', last: price, lastDay: day });
}

/** Restates every price after a split or bonus. Gains are already in rupees and stay. */
export function restateTrade(t: AnandTrade, q: number): void {
  t.first *= q; t.stop *= q; t.top *= q; t.last *= q;
  if (t.seen) t.seen = { ...t.seen, high: t.seen.high * q, low: t.seen.low * q };
  for (const l of [...t.legs, ...(t.kept ? [t.kept] : [])]) {
    l.buy *= q;
    if (l.sell !== null) l.sell *= q;
  }
}

export type SignalVerdict = 'BUY' | 'ALREADY_HOLDING' | 'SOLD_TODAY' | 'FULL';
/** What a new signal does, given the same stock's unfinished trades. A trade that is only waiting gives way to it. */
export function onSignal(trades: AnandTrade[], symbol: string, day: string, holding: number, maxOpen: number): { verdict: SignalVerdict; endWait: AnandTrade[] } {
  const same = trades.filter((t) => t.symbol === symbol);
  if (same.some((t) => t.phase === 'HOLD')) return { verdict: 'ALREADY_HOLDING', endWait: [] };
  if (same.some((t) => t.legs[t.legs.length - 1].sellDay === day)) return { verdict: 'SOLD_TODAY', endWait: [] };
  if (holding >= maxOpen) return { verdict: 'FULL', endWait: [] };
  return { verdict: 'BUY', endWait: same.filter((t) => t.phase === 'WAIT') };
}
