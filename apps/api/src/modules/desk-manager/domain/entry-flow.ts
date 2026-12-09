/**
 * Desk-manager entry rules from the 10 Dec 2026 replay of all 87 desk OPEN setups (27 Nov – 9 Dec, outcome in R on
 * the underlying's real 1m bars; 54 would have entered):
 *   - BREAKOUT entries ("buy if it breaks X"): 31 trades, 32% win, −9.1R. ZONE pullbacks: 20 trades, 55% win, +3.5R.
 *     → DESK_BREAKOUT_PAPER=on runs a live BREAKOUT on PAPER (its own bucket, never a live slot). Default off: the
 *       owner kept breakouts live (12-10); the flow gate checks them like any live entry.
 *   - Volume of the last closed 15m bar under its 20-bar average, or near-ATM option OI added against the side:
 *     the 23 such entries lost −7.0R; the 31 others made +1.1R. → a live entry with either is refused, numbers kept.
 *     DESK_FLOW_GATE=off turns the check off. Missing data never blocks (as in the replay).
 * Small sample (luck chance 9–23%): re-run the replay at ~150 setups.
 */

export type DeskSide = 'BUY_CE' | 'BUY_PE' | 'BUY_FUT';

/** Near-ATM (±2% of spot) put / call OI at the day's first and latest chain snapshot. */
export interface OiPair {
  pe0: number;
  ce0: number;
  pe1: number;
  ce1: number;
  firstAt: Date;
  lastAt: Date;
}

export interface EntryFlowRead {
  /** Last closed 15m bar's volume ÷ the mean of the 20 closed bars before it; null = no volume line / too few bars. */
  volRatio: number | null;
  /** The line the volume came from (e.g. NFO:58875), for the record. */
  volLine?: string | null;
  oi: OiPair | null;
}

/** Below this share of the opening OI the change is FLAT (the replay's 3%). */
export const OI_FLAT_SHARE = 0.03;

export type OiBias = 'UP' | 'DOWN' | 'FLAT';

/** Puts added minus calls added since the day's first snapshot, as a share of the opening OI. */
export function oiBias(oi: OiPair | null): { bias: OiBias; netPct: number } | null {
  if (!oi) return null;
  const scale = (oi.pe0 + oi.ce0) / 2;
  if (![oi.pe0, oi.ce0, oi.pe1, oi.ce1].every(Number.isFinite) || !(scale > 0)) return null;
  const net = oi.pe1 - oi.pe0 - (oi.ce1 - oi.ce0);
  const share = net / scale;
  return { bias: Math.abs(share) < OI_FLAT_SHARE ? 'FLAT' : share > 0 ? 'UP' : 'DOWN', netPct: Math.round(share * 1000) / 10 };
}

export const bullishSide = (side: DeskSide) => side !== 'BUY_PE';

/** block = volume under average OR OI flow against the side; `detail` always carries the numbers used. */
export function flowVerdict(side: DeskSide, read: EntryFlowRead): { block: boolean; detail: string; volLow: boolean; oiAgainst: boolean } {
  const vol = read.volRatio;
  const volLow = vol !== null && Number.isFinite(vol) && vol < 1;
  const o = oiBias(read.oi);
  const oiAgainst = !!o && o.bias === (bullishSide(side) ? 'DOWN' : 'UP');
  const volText = vol === null || !Number.isFinite(vol) ? 'volume n/a' : `last 15m volume ${vol.toFixed(2)}× its 20-bar average${read.volLine ? ` (${read.volLine})` : ''}`;
  const oiText = o ? `near-ATM OI since the first snapshot: puts−calls added ${o.netPct > 0 ? '+' : ''}${o.netPct}% of opening OI (${o.bias})` : 'OI n/a';
  const why = [volLow ? 'volume below average' : null, oiAgainst ? `OI flow against a ${bullishSide(side) ? 'bullish' : 'bearish'} entry` : null].filter(Boolean).join(' and ');
  return { block: volLow || oiAgainst, detail: `${why ? `flow gate: ${why}` : 'flow ok'} — ${volText}; ${oiText}`, volLow, oiAgainst };
}

/** Last closed 15m bar's volume ÷ the mean of the 20 closed bars before it (bars sorted by ts, closed only). */
export function volumeRatio(bars: ReadonlyArray<{ volume?: number | null }>): number | null {
  const v = bars.map((b) => (b.volume == null ? NaN : Number(b.volume)));
  if (v.length < 21 || v.slice(-21).some((x) => !Number.isFinite(x))) return null;
  const last = v[v.length - 1];
  const avg = v.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
  return avg > 0 ? last / avg : null;
}

/** The chain the option-chain capture stores for an underlying (a mini is its parent's chain). */
export function chainUnderlying(u: string): string {
  const k = String(u ?? '').trim().toUpperCase();
  return ({ CRUDEOILM: 'CRUDEOIL', NATGASMINI: 'NATURALGAS', GOLDM: 'GOLD', SILVERM: 'SILVER' } as Record<string, string>)[k] ?? k;
}
