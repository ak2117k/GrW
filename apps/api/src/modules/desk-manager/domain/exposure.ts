/**
 * Position exposure helpers. Pure — no DB, no DI. Re-exported by desk-exit-actions.service.ts for existing callers.
 */

/**
 * True when the position gains as the underlying rises: a long CE / FUT (or cash), a short PE. A long PE and a
 * short CE / FUT gain as it falls. Their stop on the underlying sits BELOW resp. ABOVE it.
 */
export function bullishExposure(symbol: string, qty: number): boolean {
  const s = String(symbol ?? '').trim().toUpperCase();
  const put = /\dPE$/.test(s);
  const long = !(qty < 0);
  return put ? !long : long;
}

/** Is `next` a tighter underlying stop than `current` for this exposure (strictly)? */
export function isTighter(bullish: boolean, next: number, current: number | null): boolean {
  if (current === null || !Number.isFinite(current)) return true;
  return bullish ? next > current : next < current;
}
