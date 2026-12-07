/**
 * Zone plan rules — PURE (design 2026-12-06-zone-plan-paper-design.md). Index levels, CLOSED 15m bars only.
 * Every rule is written for a call (bullish) trade; a put runs the same code on the mirrored chart (prices negated).
 */
import { ZONE_OI_DROP, ZONE_VOLUME_X, zoneAhead, type Zone, type ZoneBar } from '../trade-sentinel/zones/zones';

/** The next zone must be at least this many times the risk away. */
export const ROOM_X = 1.5;
/** A bounce is confirmed within this many bars of the touch. */
const CONFIRM_BARS = 3;

export interface Setup {
  kind: 'BOUNCE' | 'BREAK';
  /** The zone the setup is at. */
  zone: Zone;
  /** The zone a 15m close beyond exits the trade. */
  stop: Zone;
  ahead: Zone | null;
  /** Index level at entry: the confirming bar's close. */
  entry: number;
  barTs: number;
  why: string;
}

export interface OpenState {
  bull: boolean;
  entry: number;
  stop: Zone;
  ahead: Zone | null;
  locked: boolean;
}

export interface SetupInput {
  bars: ZoneBar[];
  zones: Zone[];
  bull: boolean;
  /** Only bars starting at or after this count (the signal's time, or the last exit). */
  afterTs: number;
  /** Change in the OI defending z (puts when defenderBull, calls otherwise); null = unknown. */
  oiChange(z: Zone, defenderBull: boolean): number | null;
  volumeX(ts: number): number | null;
}

const flipBar = (b: ZoneBar): ZoneBar => ({ ts: b.ts, open: -b.open, high: -b.low, low: -b.high, close: -b.close });
const flipZone = (z: Zone): Zone => ({ ...z, lo: -z.hi, hi: -z.lo });
const sorted = (zs: Zone[]) => [...zs].sort((a, b) => a.lo - b.lo);
const band = (z: Zone, bull: boolean) => (bull ? `${z.lo}-${z.hi}` : `${-z.hi}-${-z.lo}`);

export function findSetup(i: SetupInput): Setup | null {
  const bars = i.bull ? i.bars : i.bars.map(flipBar);
  const zones = sorted(i.bull ? i.zones : i.zones.map(flipZone));
  const real = (z: Zone) => (i.bull ? z : flipZone(z));
  const n = bars.length - 1;
  const x = bars[n];
  if (!x || x.ts < i.afterTs) return null;

  const withRoom = (kind: Setup['kind'], z: Zone, why: string): Setup | null => {
    const risk = x.close - z.lo;
    const ahead = zoneAhead(zones.filter((q) => q !== z), x.close, true);
    if (risk <= 0 || (ahead && ahead.lo - x.close < ROOM_X * risk)) return null;
    return { kind, zone: real(z), stop: real(z), ahead: ahead ? real(ahead) : null, entry: i.bull ? x.close : -x.close, barTs: x.ts, why };
  };

  // Bounce: came down into the zone, held it, and the newest bar is the first close above the touching bar's high.
  for (const z of zones) {
    if (x.close <= z.hi) continue;
    for (let k = 1; k <= CONFIRM_BARS && n - k - 1 >= 0; k++) {
      const t = bars[n - k];
      if (t.ts < i.afterTs || t.low > z.hi || bars[n - k - 1].close <= z.hi) continue;
      const after = bars.slice(n - k, n + 1);
      if (after.some((y) => y.close < z.lo) || x.close <= t.high || after.slice(1, -1).some((y) => y.close > t.high)) continue;
      const oi = i.oiChange(real(z), i.bull);
      if (oi !== null && oi <= -ZONE_OI_DROP) continue;
      const s = withRoom('BOUNCE', z, `rejected at ${band(z, i.bull)}, confirmed by the 15m close ${i.bull ? x.close : -x.close}`);
      if (s) return s;
    }
  }

  // Break: the newest bar is exactly the second close in a row beyond the zone, with high volume or its defenders leaving.
  if (n >= 2) {
    const p = bars[n - 1];
    for (const z of zones) {
      if (p.ts < i.afterTs || !(x.close > z.hi && p.close > z.hi && bars[n - 2].close <= z.hi)) continue;
      const vol = Math.max(i.volumeX(x.ts) ?? 0, i.volumeX(p.ts) ?? 0);
      const oi = i.oiChange(real(z), !i.bull);
      const volOk = vol >= ZONE_VOLUME_X;
      const oiOk = oi !== null && oi <= -ZONE_OI_DROP;
      if (!volOk && !oiOk) continue;
      const s = withRoom('BREAK', z, `two 15m closes beyond ${band(z, i.bull)}${volOk ? `, volume ${vol.toFixed(1)}x usual` : ''}${oiOk ? `, its OI ${Math.round(oi! * 100)}%` : ''}`);
      if (s) return s;
    }
  }
  return null;
}

/** One closed bar on an open trade: exit on a close through the stop zone; at the next zone in profit, lock the stop. */
export function stepOpen(s: OpenState, bar: ZoneBar, allZones: Zone[]): { state: OpenState; exit: string | null } {
  const f = (z: Zone) => (s.bull ? z : flipZone(z));
  const b = s.bull ? bar : flipBar(bar);
  const entry = s.bull ? s.entry : -s.entry;
  const zones = sorted(allZones.map(f));
  const stop = f(s.stop);
  if (b.close < stop.lo) {
    return { state: s, exit: `${s.locked ? 'profit lock' : 'stop'}: 15m close ${bar.close} beyond ${s.stop.lo}-${s.stop.hi}` };
  }
  let next = s;
  const ahead = s.ahead ? f(s.ahead) : null;
  if (ahead && b.high >= ahead.lo && b.close > entry) {
    const between = zones.filter((z) => z.lo > entry && z.hi < b.close);
    const lock: Zone = between[between.length - 1] ?? { lo: entry, hi: entry, score: 0, sources: [] };
    const nextAhead = zoneAhead(zones, Math.max(b.close, ahead.hi), true);
    next = { ...s, locked: true, stop: lock.lo > stop.lo ? f(lock) : s.stop, ahead: nextAhead ? f(nextAhead) : null };
  }
  return { state: next, exit: null };
}
