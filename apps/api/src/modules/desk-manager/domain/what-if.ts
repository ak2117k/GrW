import { BAR_15M_MS, type Bar15m } from '../../ai-setups/domain/setup-watch';

/** What an entry idea would have done on the underlying, in R (1 R = the distance to its own stop). Before costs. */
export interface WhatIf {
  /** false = the entry price never came in time. */
  entered: boolean;
  r: number | null;
  hit: 'TARGET' | 'STOP' | 'NEITHER' | null;
}

export interface Idea {
  dir: 1 | -1;
  type: 'NOW' | 'ZONE' | 'BREAKOUT';
  low: number | null;
  high: number | null;
  trigger: number | null;
  stop: number;
  target: number;
  validMin: number;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** An OPEN payload as an idea; null when its levels cannot be read. */
export function ideaOf(payload: unknown): Idea | null {
  if (!isRec(payload) || !isRec(payload.entry) || !isRec(payload.stop) || !isRec(payload.targets)) return null;
  const dir = payload.side === 'BUY_PE' ? -1 : payload.side === 'BUY_CE' || payload.side === 'BUY_FUT' ? 1 : null;
  const e = payload.entry;
  const stop = num(payload.stop.underlying);
  const target = num(Array.isArray(payload.targets.underlying) ? payload.targets.underlying[0] : null);
  const type = e.type;
  if (dir === null || stop === null || target === null || (type !== 'NOW' && type !== 'ZONE' && type !== 'BREAKOUT')) return null;
  const i: Idea = { dir, type, low: num(e.low), high: num(e.high), trigger: num(dir === 1 ? e.triggerAbove : e.triggerBelow), stop, target, validMin: num(e.validMin) ?? 60 };
  if (type === 'ZONE' && (i.low === null || i.high === null)) return null;
  if (type === 'BREAKOUT' && i.trigger === null) return null;
  return i;
}

/**
 * Walks closed 15m bars from the one holding `from` (by its close only: its range may predate the idea) to `end`.
 * Inside a bar the adverse extreme comes first, so a bar that touches both stop and target counts as the stop.
 * Null when the first bar is missing.
 */
export function whatIf(i: Idea, bars: readonly Bar15m[], from: number, end: number): WhatIf | null {
  const s0 = Math.floor(from / BAR_15M_MS) * BAR_15M_MS;
  const list = bars.filter((b) => b.ts >= s0 && b.ts < end).sort((a, b) => a.ts - b.ts);
  if (list[0]?.ts !== s0) return null;
  const { dir } = i;
  let entry: number | null = null;
  let risk = 0;
  let last = list[0].close;
  for (const b of list) {
    const steps: Array<[px: number, exact: boolean]> =
      b.ts === s0 ? [[b.close, true]] : [[b.open, true], [dir === 1 ? b.low : b.high, false], [dir === 1 ? b.high : b.low, false], [b.close, true]];
    for (const [px, exact] of steps) {
      if (entry === null) {
        if (b.ts >= from + i.validMin * 60_000) return { entered: false, r: null, hit: null };
        const at = entryAt(i, last, px, exact);
        last = px;
        if (at === null) continue;
        entry = at;
        risk = (entry - i.stop) * dir;
        if (!(risk > 0)) return { entered: false, r: null, hit: null };
      }
      last = px;
      if ((px - i.stop) * dir <= 0) return done(((exact ? px : i.stop) - entry) * dir, risk, 'STOP');
      if ((px - i.target) * dir >= 0) return done(((exact ? px : i.target) - entry) * dir, risk, 'TARGET');
    }
  }
  return entry === null ? { entered: false, r: null, hit: null } : done((last - entry) * dir, risk, 'NEITHER');
}

const done = (move: number, risk: number, hit: 'TARGET' | 'STOP' | 'NEITHER'): WhatIf => ({ entered: true, r: Math.round((move / risk) * 100) / 100, hit });

/** The fill when the price goes from `prev` to `px` (`exact`: px traded at that moment, not a bar extreme). */
function entryAt(i: Idea, prev: number, px: number, exact: boolean): number | null {
  if (i.type === 'NOW') return px;
  if (i.type === 'BREAKOUT') {
    const t = i.trigger as number;
    return (px - t) * i.dir >= 0 ? (exact ? px : t) : null;
  }
  const lo = Math.min(i.low as number, i.high as number);
  const hi = Math.max(i.low as number, i.high as number);
  if (px >= lo && px <= hi) return exact ? px : prev > hi ? hi : prev < lo ? lo : px;
  if (prev > hi && px < lo) return hi;
  if (prev < lo && px > hi) return lo;
  return null;
}
