/**
 * A live position's chart for the desk manager (owner, 8 Dec 2026). Pure — no DB, no DI.
 *
 * On 8 Dec the manager booked SENSEX 84700CE at its first target (₹664.95) while the trade agent, which sees the
 * zones and every timeframe, wanted to hold; the option then ran to ₹817.8. The manager saw neither the zones nor the
 * 30m/1h trend. This gives it both, plus one flag: `trailNotBook` — the chart says let it run, so a target reached is a
 * reason to tighten the stop, not to book. The trail (owner 9 Dec): the stop under each closed 15m bar's low (above its high
 * for a bearish trade), never loosened. On the 8 Dec SENSEX replay it exits ~85,095 at 11:45 vs the 84,990 booking.
 */
import type { MultiTimeframeView, TimeframeResult } from '../../trade-sentinel/services/multi-timeframe';
import type { ZoneView } from '../../trade-sentinel/zones/zone-watch.service';
import type { ChartTrend, ChartZone, PositionChart } from './desk.types';

/** A zone ahead nearer than this many daily ATRs is room too small to run into. */
export const ROOM_ATR = 0.5;

const TFS = ['15m', '30m', '1h', '1d'] as const;

function zoneOf(z: { lo: number; hi: number; score: number; sources: readonly string[] } | null): ChartZone | null {
  return z ? { low: z.lo, high: z.hi, score: z.score, sources: [...z.sources] } : null;
}

function trendOf(r: TimeframeResult | undefined): ChartTrend {
  return r && r.available ? r.verdict : 'UNAVAILABLE';
}

function dailyAtr(mtf: MultiTimeframeView | null): number | null {
  const a = mtf?.levels?.dailyAtr14;
  if (typeof a === 'number' && Number.isFinite(a) && a > 0) return a;
  const d = mtf?.timeframes?.['1d'];
  return d && d.available && Number.isFinite(d.atr14) && d.atr14 > 0 ? d.atr14 : null;
}

/** Null when neither zones nor trend reads are known (nothing to show). */
export function positionChart(
  zone: ZoneView | null,
  mtf: MultiTimeframeView | null,
  bullish: boolean,
  lastBar: { low: number; high: number } | null = null,
): PositionChart | null {
  if (!zone && !mtf) return null;
  const trend = {} as PositionChart['trend'];
  for (const tf of TFS) trend[tf] = trendOf(mtf?.timeframes?.[tf]);
  const dir = bullish ? 'BULLISH' : 'BEARISH';
  const want = `${dir}_CONFIRMED`;
  const close = zone && Number.isFinite(zone.lastClose15m) ? zone.lastClose15m : null;
  const atr = dailyAtr(mtf);

  const no: string[] = [];
  if (!zone) no.push('no zone read yet');
  else if (zone.state === 'TURNED' || zone.state === 'BROKEN_UNCONFIRMED') no.push(`zone behind is ${zone.state}`);
  if (zone?.ahead) {
    const room = close === null ? null : bullish ? zone.ahead.lo - close : close - zone.ahead.hi;
    if (room === null || atr === null) no.push('zone ahead, room unknown');
    else if (room <= ROOM_ATR * atr) no.push(`zone ahead ${zone.ahead.lo}–${zone.ahead.hi} within ${ROOM_ATR} daily ATR`);
  }
  const against = (['15m', '30m', '1h'] as const).filter((tf) => trend[tf] !== want);
  if (against.length) no.push(`${against.map((tf) => `${tf} ${trend[tf]}`).join(', ')} (not ${want})`);

  const trailNotBook = no.length === 0;
  const edge = lastBar ? (bullish ? lastBar.low : lastBar.high) : null;
  const trailStop = trailNotBook && edge !== null && Number.isFinite(edge) && edge > 0 ? edge : null;
  const note = trailNotBook
    ? `Let it run: zone behind ${zone?.state}, ${zone?.ahead ? 'zone ahead is far' : 'no zone ahead'}, 15m/30m/1h all ${want}. At a target, do not book for the target alone: trail the stop to the last closed 15m bar's ${bullish ? 'low' : 'high'}${trailStop !== null ? ` (${trailStop})` : ''}.`
    : `Normal target rules: ${no.join('; ')}.`;
  return {
    zoneState: zone ? zone.state : 'UNKNOWN',
    zoneBehind: zoneOf(zone?.behind ?? null),
    zoneAhead: zoneOf(zone?.ahead ?? null),
    lastClose15m: close,
    trend,
    trailNotBook,
    trailStop,
    note,
  };
}
