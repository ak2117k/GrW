/**
 * Support / resistance zones for an open trade — PURE (no I/O, no clock). Port of research/zone-map/zones.mjs
 * (design 2026-12-04-zone-agent-design.md). Every decision is on CLOSED 15m bars; a live price only ever "tests" a zone.
 */
export interface ZoneBar { ts: number; open: number; high: number; low: number; close: number }
export interface StrikeOi { strike: number; ce: number; pe: number }
export interface Zone { lo: number; hi: number; score: number; sources: Array<'price' | 'OI'> }
export type ZoneState = 'HOLDS' | 'TESTED' | 'BROKEN_UNCONFIRMED' | 'TURNED';

export const BAR_MS = 900_000;
/** Volume this many times usual, and this share of the zone's OI gone, confirm a break. */
export const ZONE_VOLUME_X = 1.5;
export const ZONE_OI_DROP = 0.1;
const CFG = { turnX: 1.5, width: 1.5, gap: 1.5, minScore: 4, look15: 10, look60: 40, oiPct: 0.6, oiNear: 0.03 };
const IST_MS = 19_800_000;
const dayOf = (ms: number) => Math.floor((ms + IST_MS) / 86_400_000);
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
const norm = (b: ZoneBar[], n = 50) => median(b.slice(-n).map((x) => x.high - x.low));

const join = (p: ZoneBar[]): ZoneBar => ({
  ts: p[0].ts, open: p[0].open, high: Math.max(...p.map((x) => x.high)), low: Math.min(...p.map((x) => x.low)), close: p[p.length - 1].close,
});

/** Zigzag turning points: kept only once price has moved away by `need`. */
function turns(b: ZoneBar[], need: number, weight: number): Array<{ p: number; day: number; weight: number }> {
  const out: Array<{ p: number; day: number; weight: number }> = [];
  if (b.length === 0) return out;
  let dir = 0;
  let hi = b[0];
  let lo = b[0];
  for (const x of b) {
    if (dir >= 0 && x.high >= hi.high) hi = x;
    if (dir <= 0 && x.low <= lo.low) lo = x;
    if (dir >= 0 && x !== hi && hi.high - x.low >= need) { out.push({ p: hi.high, day: dayOf(hi.ts), weight }); dir = -1; lo = x; continue; }
    if (dir <= 0 && x !== lo && x.high - lo.low >= need) { out.push({ p: lo.low, day: dayOf(lo.ts), weight }); dir = 1; hi = x; }
  }
  return out;
}

/** The zones on closed 15m bars plus heavy OI (puts below price, calls above). Strongest first claim; sorted by price. */
export function markZones(bars: ZoneBar[], oi: StrikeOi[], price: number): Zone[] {
  const days = new Map<number, ZoneBar[]>();
  for (const b of bars) days.set(dayOf(b.ts), [...(days.get(dayOf(b.ts)) ?? []), b]);
  const today = bars.length ? dayOf(bars[bars.length - 1].ts) : 0;
  // A holiday the feed filled with one flat price is not a session.
  const ss = [...days.entries()].filter(([d, x]) => (x.length >= 4 || d === today) && Math.max(...x.map((y) => y.high)) > Math.min(...x.map((y) => y.low)));
  if (ss.length < 3) return [];
  const all = ss.flatMap(([, x]) => x);
  const n = norm(all);
  if (!(n > 0)) return [];
  const hours = ss.slice(-CFG.look60).flatMap(([, x]) => Array.from({ length: Math.floor(x.length / 4) }, (_, i) => join(x.slice(i * 4, i * 4 + 4))));
  const daily = ss.filter(([d]) => d < today).map(([, x]) => join(x));
  type Item = { p: number; day?: number; weight: number };
  const items: Item[] = [
    ...turns(ss.slice(-CFG.look15).flatMap(([, x]) => x), CFG.turnX * n, 1),
    ...(hours.length ? turns(hours, CFG.turnX * norm(hours), 2) : []),
    ...(daily.length ? turns(daily, norm(daily, 20), 3) : []),
  ];
  const near = oi.filter((o) => Math.abs(o.strike / price - 1) <= CFG.oiNear);
  for (const [k, side] of [['pe', near.filter((o) => o.strike < price)], ['ce', near.filter((o) => o.strike > price)]] as const) {
    const top = Math.max(0, ...side.map((o) => o[k]));
    for (const o of side) if (o[k] > 0 && o[k] >= CFG.oiPct * top) items.push({ p: o.strike, weight: 0 });
  }
  const width = CFG.width * n;
  const gap = CFG.gap * n;
  const zones: Zone[] = [];
  let free = items;
  while (free.length) {
    let best: Zone | null = null;
    for (const a of free) {
      const xs = free.filter((x) => x.p >= a.p && x.p <= a.p + width);
      // Price turns count once per day, at their biggest chart; OI counts once.
      const perDay = new Map<number, number>();
      for (const x of xs) if (x.day !== undefined) perDay.set(x.day, Math.max(perDay.get(x.day) ?? 0, x.weight));
      const turn = [...perDay.values()].reduce((p, q) => p + q, 0);
      const hasOi = xs.some((x) => x.day === undefined);
      const z: Zone = { lo: a.p, hi: Math.max(...xs.map((x) => x.p)), score: turn + (hasOi ? 3 : 0), sources: [...(turn ? ['price' as const] : []), ...(hasOi ? ['OI' as const] : [])] };
      if (!best || z.score > best.score || (z.score === best.score && z.hi - z.lo < best.hi - best.lo)) best = z;
    }
    if (!best || best.score < CFG.minScore) break;
    const b = best;
    zones.push(b);
    free = free.filter((x) => x.p < b.lo - gap || x.p > b.hi + gap);
  }
  return zones.sort((a, b) => a.lo - b.lo);
}

/** The zone protecting the trade. On entry the zone price sits in counts (the trade bets on it); later only one fully behind price. */
export function zoneBehind(zones: Zone[], close: number, bull: boolean, entry: boolean): Zone | null {
  const fits = zones.filter((z) => (bull ? (entry ? z.lo : z.hi) <= close : (entry ? z.hi : z.lo) >= close));
  return (bull ? fits[fits.length - 1] : fits[0]) ?? null;
}

/** The next zone in the trade's direction. */
export function zoneAhead(zones: Zone[], price: number, bull: boolean): Zone | null {
  const fits = zones.filter((z) => (bull ? z.lo > price : z.hi < price));
  return (bull ? fits[0] : fits[fits.length - 1]) ?? null;
}

/** Do the zones back the entry: one protecting it, and room to the next of at least 1.5x the risk. */
export function zonesAgree(behind: Zone | null, ahead: Zone | null, price: number, bull: boolean, bars: ZoneBar[]): boolean {
  if (!behind || !ahead || !bars.length) return false;
  const risk = bull ? price - behind.lo : behind.hi - price;
  const room = bull ? ahead.lo - price : price - ahead.hi;
  return room >= 1.5 * Math.max(risk, 0.25 * norm(bars));
}

/** Change in the OI defending the zone (puts for a call trade, calls for a put trade), as a fraction. Null = unknown. */
export function defendingOiChange(z: Zone, bull: boolean, now: StrikeOi[], before: StrikeOi[]): number | null {
  const ks = [...new Set(now.map((o) => o.strike))].sort((a, b) => a - b);
  const steps = ks.slice(1).map((k, i) => k - ks[i]);
  if (!steps.length) return null;
  const pad = Math.min(...steps) / 2;
  const sum = (xs: StrikeOi[]) => xs.filter((o) => o.strike >= z.lo - pad && o.strike <= z.hi + pad).reduce((s, o) => s + (bull ? o.pe : o.ce), 0);
  const was = sum(before);
  const is = sum(now);
  // An empty reading is a failed capture, not every writer leaving at once.
  return was > 0 && is > 0 ? is / was - 1 : null;
}

/** A closed bar's volume against the same time of day (5+ days), else against today's earlier bars (3+). Null = unknown. */
export function volumeVsUsual(vol: Array<{ ts: number; v: number }>, barTs: number): number | null {
  const bar = vol.find((x) => x.ts === barTs);
  if (!bar) return null;
  const earlier = vol.filter((x) => x.ts < barTs && x.v > 0);
  const slot = earlier.filter((x) => (barTs - x.ts) % 86_400_000 === 0);
  const today = earlier.filter((x) => dayOf(x.ts) === dayOf(barTs));
  const base = slot.length >= 5 ? slot : today.length >= 3 ? today : null;
  return base ? bar.v / median(base.map((x) => x.v)) : null;
}

/** TURNED needs all three: a 15m close beyond the zone, its OI leaving, and high volume. Anything unknown is not a yes. */
export function zoneState(z: Zone, bull: boolean, f: { close: number; price: number; oiChange: number | null; volumeX: number | null }): ZoneState {
  const beyond = bull ? f.close < z.lo : f.close > z.hi;
  if (beyond) return f.oiChange !== null && f.oiChange <= -ZONE_OI_DROP && f.volumeX !== null && f.volumeX >= ZONE_VOLUME_X ? 'TURNED' : 'BROKEN_UNCONFIRMED';
  return (bull ? f.price <= z.hi : f.price >= z.lo) ? 'TESTED' : 'HOLDS';
}
