import type { SheetBar } from './day-sheet';

export interface FutureDays {
  /** YYYYMMDD. */
  expiry: string;
  /** Oldest first. */
  bars: SheetBar[];
  /** Before that day's open (YYYYMMDD): the last traded price of the session before. */
  overnight: Readonly<Record<string, number>>;
}

/**
 * One daily series from consecutive monthly futures, on the price scale of the nearest contract still alive on
 * `today` (YYYYMMDD). Two months are not recorded in the same session, but both show their last traded price on the
 * changeover night: that gap shifts the older one. Without such a night the older contract is left out, because
 * joining it unshifted would draw levels that never existed. Closed days only.
 */
export function stitchFutures(contracts: readonly FutureDays[], today: string): SheetBar[] {
  const all = [...contracts].sort((a, b) => (a.expiry < b.expiry ? -1 : 1));
  const front = all.findIndex((c) => c.expiry >= today);
  if (front < 0) return [];
  let out = all[front].bars.filter((b) => b.d < today);
  let shift = 0;
  for (let i = front - 1; i >= 0; i--) {
    const newer = all[i + 1].overnight;
    const night = Object.keys(all[i].overnight).filter((d) => d <= today && newer[d] !== undefined).sort().pop();
    if (!night) break;
    shift += newer[night] - all[i].overnight[night];
    const first = out[0]?.d ?? today;
    out = [...all[i].bars.filter((b) => b.d < first).map((b) => ({ d: b.d, h: b.h + shift, l: b.l + shift, c: b.c + shift })), ...out];
  }
  return out;
}
