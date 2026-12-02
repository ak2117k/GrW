/**
 * The venue whose clock a trade plan lives by (pure, shared). Order: the underlying's own line
 * (`body.underlyingRef.exchange`), else the contract's exchange, else — before the first look resolves either — the
 * underlying NAME: an MCX commodity (main or mini, the one MCX_UNDERLYINGS list) is MCX, anything else NSE.
 * Without the name fallback a fresh CRUDEOIL plan would be judged on the NSE clock (closed at 22:00 IST).
 */
import { MCX_UNDERLYINGS } from '../../signal-intake/domain/mcx-underlyings';

export interface PlanVenueInput {
  underlying?: string | null;
  body?: {
    underlyingRef?: { exchange?: string | null } | null;
    contract?: { exchange?: string | null } | null;
  } | null;
}

const clean = (v: unknown): string => (typeof v === 'string' ? v.trim().toUpperCase() : '');

export function planVenue(p: PlanVenueInput): string {
  const ref = clean(p.body?.underlyingRef?.exchange);
  if (ref) return ref;
  const contract = clean(p.body?.contract?.exchange);
  if (contract) return contract;
  return MCX_UNDERLYINGS.has(clean(p.underlying)) ? 'MCX' : 'NSE';
}
