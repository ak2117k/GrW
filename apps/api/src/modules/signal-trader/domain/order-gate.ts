/**
 * THE hard-limit order gate (spec 2026-11-30-supreme-trader-design.md §6.4). Pure: no DB, no DI, no clock —
 * the caller passes every fact. One gate in front of every order source; the AI cannot override it.
 *
 * Fail closed: any unknown input (null fact) blocks. Limit values can only TIGHTEN — every limit passed in is
 * clamped to the owner-decided hard value (TRADE_PLAN_DEFAULTS), so a loose config can never widen exposure.
 *
 * Check order: UNKNOWN_INPUT → VENUE_CLOSED → LAST_30_MIN → FNO_STOCK_CUTOFF → DAY_GUARD → RISK_PER_ORDER →
 * (source plan) PLAN_MISSING → plan facts / whole lots ≤ lot cap (every intent) → REENTRY_* (intent REENTRY) →
 * ADD rules (intent ADD). Negative counts / ₹ facts count as unknown and block. Unknown source → UNKNOWN_INPUT.
 *
 * CONTRACT with the caller (Task 11, ORDER_GATE=observe ruling): the gate is a pure evaluator for EVERY source and
 * returns the same verdict regardless of who acts on it. The caller ENFORCES the verdict only for source 'plan';
 * for legacy sources ('signal' | 'reentry' | 'manager') it runs the gate in observe mode (record-only) and the
 * legacy path's behaviour is unchanged.
 */
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import { hhmmToMin, istMinuteOf } from '../../reentry-watch/domain/reentry-live-gate';
import { TRADE_PLAN_DEFAULTS } from '../../trade-plans/trade-plans.config';
import { TERMINAL_PLAN_STATUSES, type OrderIntent, type PlanGateFacts } from '../../trade-plans/domain/plan.types';

export type OrderGateLimit =
  | 'UNKNOWN_INPUT'
  | 'VENUE_CLOSED'
  | 'LAST_30_MIN'
  | 'FNO_STOCK_CUTOFF'
  | 'DAY_GUARD'
  | 'RISK_PER_ORDER'
  | 'PLAN_MISSING'
  /** The plan is not mode 'live' (OrderGateService, before the pure evaluator). */
  | 'PLAN_NOT_LIVE'
  /** The intent's stage flag (TRADE_PLAN_ADD / TRADE_PLAN_REENTRY) is not 'on' (OrderGateService precondition). */
  | 'PLAN_STAGE_OFF'
  | 'REENTRY_PER_PLAN'
  | 'REENTRY_PER_DAY'
  | 'REENTRY_LOSS_STOP'
  | 'OWNER_RESTING_ORDER'
  | 'ADD_LOTS_MAX'
  | 'ADD_SL_NOT_AT_ENTRY'
  | 'ADD_WORST_CASE';

export interface OrderGateLimits {
  maxLots: number;
  reentriesPerPlan: number;
  reentriesPerDay: number;
  reentryLossStop: number;
  noEntryLastMin: number;
  fnoStockCutoffIst: string;
}

export interface OrderGateInput {
  source: 'signal' | 'reentry' | 'manager' | 'plan';
  intent: OrderIntent;
  exchange: string;
  /** Master underlying name ('NIFTY', 'LUPIN'); null = unknown (not proven an index). */
  underlying: string | null;
  at: Date;
  /** Minutes until the venue's close (trade-sentinel/market-sessions.ts minutesToClose); null = unknown. */
  minutesToClose: number | null;
  riskRupees: number | null;
  riskCap: number;
  lots: number;
  /** null = desk guard unavailable (blocks). 'NOT_REQUIRED' = legacy source with no wired guard (as today). */
  guard: { blocked: boolean; reasons: string[] } | null | 'NOT_REQUIRED';
  plan: PlanGateFacts | null;
}

export type OrderGateResult = { ok: true } | { ok: false; limit: OrderGateLimit; detail: string };

const FNO_EXCHANGES: ReadonlySet<string> = new Set(['NFO', 'BFO']);
const TERMINAL: ReadonlySet<string> = new Set(TERMINAL_PLAN_STATUSES);

const SOURCES: ReadonlySet<string> = new Set(['signal', 'reentry', 'manager', 'plan']);

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
/** A count or ₹ fact: negative = unknown (not proven), same as null. */
const nonNeg = (n: unknown): n is number => finite(n) && n >= 0;
const block = (limit: OrderGateLimit, detail: string): OrderGateResult => ({ ok: false, limit, detail });

/** Limits clamped to the hard values: a caller can tighten, never loosen. null when a value is malformed. */
function effectiveLimits(l: OrderGateLimits): (Omit<OrderGateLimits, 'fnoStockCutoffIst'> & { cutoffMin: number }) | null {
  const d = TRADE_PLAN_DEFAULTS;
  const nums = [l.maxLots, l.reentriesPerPlan, l.reentriesPerDay, l.reentryLossStop, l.noEntryLastMin];
  if (!nums.every(finite)) return null;
  const cutoff = hhmmToMin(l.fnoStockCutoffIst);
  const hardCutoff = hhmmToMin(d.fnoStockCutoffIst) as number;
  if (cutoff === null) return null;
  return {
    maxLots: Math.min(l.maxLots, d.maxLots),
    reentriesPerPlan: Math.min(l.reentriesPerPlan, d.reentriesPerPlan),
    reentriesPerDay: Math.min(l.reentriesPerDay, d.reentriesPerDay),
    reentryLossStop: Math.min(l.reentryLossStop, d.reentryLossStop),
    // The window is a minimum: a larger value blocks more (tighter), a smaller one cannot shrink it.
    noEntryLastMin: Math.max(l.noEntryLastMin, d.noEntryLastMin),
    cutoffMin: Math.min(cutoff, hardCutoff),
  };
}

export function evaluateOrderGate(i: OrderGateInput, l: OrderGateLimits): OrderGateResult {
  const lim = effectiveLimits(l);
  if (!lim) return block('UNKNOWN_INPUT', 'limits malformed');
  if (!SOURCES.has(i.source)) return block('UNKNOWN_INPUT', `unknown source ${String(i.source)}`);

  // 1. Venue time.
  if (!finite(i.minutesToClose)) return block('UNKNOWN_INPUT', 'venue close unknown');
  if (!(i.at instanceof Date) || !Number.isFinite(i.at.getTime())) return block('UNKNOWN_INPUT', 'order time unknown');
  if (!finite(i.lots) || i.lots < 1) return block('UNKNOWN_INPUT', `lots ${i.lots}`);
  if (i.minutesToClose <= 0) return block('VENUE_CLOSED', `${i.exchange} closed (${i.minutesToClose} min to close)`);
  if (i.minutesToClose <= lim.noEntryLastMin) {
    return block('LAST_30_MIN', `${i.minutesToClose} min to ${i.exchange} close ≤ ${lim.noEntryLastMin}`);
  }

  // 2. F&O-stock cutoff (NFO/BFO, underlying not proven an index).
  const exchange = String(i.exchange ?? '').toUpperCase();
  const underlying = i.underlying === null ? null : String(i.underlying).trim().toUpperCase();
  const isIndex = underlying !== null && Object.prototype.hasOwnProperty.call(INDEX_UNDERLYINGS, underlying);
  if (FNO_EXCHANGES.has(exchange) && !isIndex) {
    const nowMin = istMinuteOf(i.at);
    if (nowMin >= lim.cutoffMin) {
      return block('FNO_STOCK_CUTOFF', `${underlying ?? 'unknown underlying'} ${exchange} at IST min ${nowMin} ≥ cutoff`);
    }
  }

  // 3. Desk guard. 'NOT_REQUIRED' is honoured only for legacy sources; a plan order always needs the guard.
  if (i.guard === 'NOT_REQUIRED' && i.source !== 'plan') {
    // legacy behaviour: no wired guard for this source
  } else if (i.guard === null || i.guard === 'NOT_REQUIRED' || typeof i.guard !== 'object') {
    return block('DAY_GUARD', 'DESK_GUARD_UNAVAILABLE');
  } else if (i.guard.blocked !== false) {
    const reasons = Array.isArray(i.guard.reasons) ? i.guard.reasons.map(String) : [];
    return block('DAY_GUARD', reasons.join(',') || 'DESK_GUARD_BLOCKED');
  }

  // 4. Risk per order. A plan order's cap is never above the hard ₹ value.
  const cap = i.source === 'plan' ? Math.min(i.riskCap, TRADE_PLAN_DEFAULTS.riskRupees) : i.riskCap;
  if (!finite(i.riskRupees) || i.riskRupees <= 0 || !finite(cap) || i.riskRupees > cap) {
    return block('RISK_PER_ORDER', `risk ${i.riskRupees ?? 'unknown'} vs cap ${cap}`);
  }

  if (i.source !== 'plan') return { ok: true };

  // 5. Plan facts.
  const p = i.plan;
  if (!p) return block('PLAN_MISSING', 'no plan facts');
  if (TERMINAL.has(p.status)) return block('PLAN_MISSING', `plan ${p.planId} is ${p.status}`);
  if (!nonNeg(p.lotsOpen) || !nonNeg(p.lotsMax) || !nonNeg(p.reEntriesUsed)) {
    return block('UNKNOWN_INPUT', 'plan lots / re-entry count unknown or negative');
  }
  // Every plan order (ENTRY, REENTRY, ADD): whole lots, never above the lot cap.
  if (!Number.isInteger(i.lots)) return block('UNKNOWN_INPUT', `lots ${i.lots} not a whole number`);
  const maxLots = Math.min(p.lotsMax, lim.maxLots);
  if (i.lots > maxLots) return block('ADD_LOTS_MAX', `${i.intent} ${i.lots} lots > ${maxLots}`);

  if (i.intent === 'REENTRY') {
    if (!nonNeg(p.reentriesToday) || !nonNeg(p.reentryLossesToday)) {
      return block('UNKNOWN_INPUT', 're-entry counts unknown or negative');
    }
    if (p.reEntriesUsed >= lim.reentriesPerPlan) {
      return block('REENTRY_PER_PLAN', `${p.reEntriesUsed} used ≥ ${lim.reentriesPerPlan} per plan`);
    }
    if (p.reentriesToday >= lim.reentriesPerDay) {
      return block('REENTRY_PER_DAY', `${p.reentriesToday} today ≥ ${lim.reentriesPerDay} per day`);
    }
    if (p.reentryLossesToday >= lim.reentryLossStop) {
      return block('REENTRY_LOSS_STOP', `${p.reentryLossesToday} losing re-entries ≥ ${lim.reentryLossStop}`);
    }
    if (p.lotsOpen + i.lots > maxLots) {
      return block('ADD_LOTS_MAX', `REENTRY ${p.lotsOpen} open + ${i.lots} > ${maxLots}`);
    }
  }

  if (i.intent === 'ADD') {
    if (p.ownerRestingOrder !== false) {
      return block('OWNER_RESTING_ORDER', p.ownerRestingOrder === null ? 'resting order unknown' : 'owner has a resting order');
    }
    if (p.lotsOpen + i.lots > maxLots) {
      return block('ADD_LOTS_MAX', `${p.lotsOpen} open + ${i.lots} > ${maxLots}`);
    }
    const sl = p.currentSlUnderlying;
    const entry = p.avgEntryUnderlying;
    if (!finite(sl) || !finite(entry)) return block('ADD_SL_NOT_AT_ENTRY', 'sl or entry unknown');
    const slAtOrBeyond = p.direction === 'LONG' ? sl >= entry : p.direction === 'SHORT' ? sl <= entry : false;
    if (!slAtOrBeyond) return block('ADD_SL_NOT_AT_ENTRY', `${p.direction} sl ${sl} vs avg entry ${entry}`);
    if (!finite(p.worstCaseRupeesAfter) || !finite(p.firstLotRiskRupees)) {
      return block('ADD_WORST_CASE', 'worst case or first-lot risk unknown');
    }
    if (p.worstCaseRupeesAfter < 0 || p.firstLotRiskRupees <= 0) {
      return block('UNKNOWN_INPUT', `worst case ${p.worstCaseRupeesAfter} / first-lot risk ${p.firstLotRiskRupees} not a valid ₹ fact`);
    }
    if (p.worstCaseRupeesAfter > p.firstLotRiskRupees) {
      return block('ADD_WORST_CASE', `worst case ${p.worstCaseRupeesAfter} > first-lot risk ${p.firstLotRiskRupees}`);
    }
  }

  return { ok: true };
}
