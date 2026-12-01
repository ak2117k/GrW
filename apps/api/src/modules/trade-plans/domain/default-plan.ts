import { bullishExposure } from '../../desk-manager/domain/exposure';
import type { TradePlansConfig } from '../trade-plans.config';
import type { NewPlan, PlanBody, PlanContract, PlanDirection, PlanMode } from './plan.types';

/**
 * Default plan for every open trade (spec 2026-11-30-supreme-trader-design.md §9a.2, M1 Task 6). Pure — no DB, no DI.
 *
 * Every tracker open gets a plan created by code, so no trade is ever without an owner; the Supreme refines it later.
 *  - defaultPlanFromFill: the app's own fill (signal path) — premium SL / targets as today, no underlying SL yet.
 *  - defaultPlanFromTracker: any tracker (incl. the owner's manual trade) — built from today's thesis / brief TEXT.
 *    Returns null for a tracker with qty 0 (no position, no plan).
 *    sentinel_theses.invalidation / targetPrice do not say whether they are premium or underlying, so no numeric SL
 *    or target is guessed: the plan carries NO numeric SL and asks for a look now (`nextLookAt = now`), and the
 *    first look sets the SL on the underlying's 15m structure.
 *
 * Direction is the UNDERLYING's (a bought PE is SHORT), from the broker position via `bullishExposure`.
 * currentSl / currentTargets are underlying levels, so both builders leave them empty until the first look.
 */

/** Prefix of sl.rule when a plan has no numeric SL: the first look must set one. */
export const NO_NUMERIC_SL_LOOK_NOW = 'NO NUMERIC SL - look now: set the SL on the underlying 15m structure.';

/** The plan is owned by a trading agent from birth; the per-plan instance is keyed by the plan id downstream. */
export const DEFAULT_PLAN_OWNER_AGENT = 'trade-agent';
export const DEFAULT_SIGNAL_CREATED_BY = 'code:default-signal';
export const DEFAULT_THESIS_CREATED_BY = 'code:default-thesis';

/** Only meaningful once TRADE_PLAN_ADD lets a plan add (default plans never do: add.allowed = false). */
const DEFAULT_ADD_MIN_PROFIT_RISK = 1;

type UnderlyingRef = PlanBody['underlyingRef'];

function directionOf(symbol: string, signedQty: number): PlanDirection {
  return bullishExposure(symbol, signedQty) ? 'LONG' : 'SHORT';
}

function modeOf(cfg: Pick<TradePlansConfig, 'mode'>): PlanMode {
  return cfg.mode === 'on' ? 'live' : 'shadow';
}

const copyRef = (r: UnderlyingRef): UnderlyingRef => (r ? { ...r } : null);

/** Lots held, rounded UP (a non-multiple quantity counts the extra part as a lot: worst case, never understated). */
function lotsOf(qty: number, lotSize: number): number {
  const q = Math.abs(Number(qty));
  if (!Number.isFinite(q) || q === 0) return 0;
  if (!(lotSize > 0)) return 1;
  return Math.ceil(q / lotSize - 1e-9);
}

function baseBody(
  contract: PlanContract,
  underlyingRef: UnderlyingRef,
  venueClose: Date,
  cfg: TradePlansConfig,
  source: PlanBody['source'],
): Omit<PlanBody, 'sl' | 'targets' | 'book'> {
  return {
    setup: 'DEFAULT',
    underlyingRef: copyRef(underlyingRef),
    contract: { ...contract },
    entry: null,
    trail: { rule: 'NONE' },
    add: { allowed: false, minProfitRisk: DEFAULT_ADD_MIN_PROFIT_RISK, maxLots: cfg.maxLots },
    reentry: { max: cfg.reentriesPerPlan },
    waitFor: null,
    standAside: null,
    range: null,
    expiresAt: venueClose.toISOString(),
    source,
  };
}

export function defaultPlanFromFill(i: {
  userId: string;
  trackerId: string;
  underlying: string;
  underlyingRef: UnderlyingRef;
  contract: PlanContract;
  side: 'BUY' | 'SELL';
  qty: number;
  lots: number;
  sl: number;
  targets: number[];
  now: Date;
  venueClose: Date;
  cfg: TradePlansConfig;
}): NewPlan {
  const signedQty = i.side === 'SELL' ? -Math.abs(i.qty) : Math.abs(i.qty);
  const body: PlanBody = {
    ...baseBody(i.contract, i.underlyingRef, i.venueClose, i.cfg, 'DEFAULT_SIGNAL'),
    sl: {
      underlying: null,
      premium: i.sl,
      rule: `Signal premium SL ${i.sl}; first look sets the SL on the underlying 15m structure.`,
    },
    targets: {
      underlying: [],
      premium: [...i.targets],
      rule: i.targets.length ? `Signal premium targets ${i.targets.join(', ')}.` : 'No signal targets.',
    },
    book: { rule: 'Default: whole position at target or SL (partial BOOK only when lots > 1).' },
  };
  return {
    userId: i.userId,
    underlying: i.underlying,
    direction: directionOf(i.contract.tradingsymbol, signedQty),
    setup: 'DEFAULT',
    status: 'IN_TRADE',
    ownerAgent: DEFAULT_PLAN_OWNER_AGENT,
    trackerId: i.trackerId,
    createdBy: DEFAULT_SIGNAL_CREATED_BY,
    mode: modeOf(i.cfg),
    body,
    currentSl: null,
    currentTargets: [],
    lotsOpen: i.lots,
    lotsMax: i.cfg.maxLots,
    reEntriesUsed: 0,
    validUntil: new Date(i.venueClose.getTime()),
    lastLookAt: null,
    nextLookAt: new Date(i.now.getTime()),
  };
}

/** Thesis direction words → LONG / SHORT (BULLISH/BUY/UP = LONG, BEARISH/SELL/DOWN = SHORT); else null. */
function normaliseDirection(raw: unknown): PlanDirection | null {
  const s = String(raw ?? '').trim().toUpperCase();
  if (['LONG', 'BULLISH', 'BULL', 'BUY', 'UP'].includes(s)) return 'LONG';
  if (['SHORT', 'BEARISH', 'BEAR', 'SELL', 'DOWN'].includes(s)) return 'SHORT';
  return null;
}

const num = (v: number | null): string | null => (v !== null && Number.isFinite(v) ? String(v) : null);

export function defaultPlanFromTracker(i: {
  tracker: { id: string; userId: string; symbol: string; exchange: string; token: string; qty: number };
  underlying: string;
  underlyingRef: UnderlyingRef;
  contract: PlanContract;
  thesis: { direction: string; invalidation: number | null; targetPrice: number | null; reason: string } | null;
  brief: string | null;
  now: Date;
  venueClose: Date;
  cfg: TradePlansConfig;
}): NewPlan | null {
  const q = Number(i.tracker.qty);
  if (!Number.isFinite(q) || q === 0) return null; // no plan for a non-existent position
  const direction = directionOf(i.tracker.symbol, q);
  const t = i.thesis;

  const slParts = [NO_NUMERIC_SL_LOOK_NOW];
  const targetParts: string[] = [];
  if (t) {
    slParts.push(`Thesis (${t.direction}): ${t.reason}`);
    const inv = num(t.invalidation);
    if (inv) slParts.push(`Thesis invalidation ${inv} (unit unknown: premium or underlying - not used as a number).`);
    const tgt = num(t.targetPrice);
    if (tgt) targetParts.push(`Thesis target ${tgt} (unit unknown: premium or underlying - not used as a number).`);
    const td = normaliseDirection(t.direction);
    if (td && td !== direction) {
      slParts.push(`Thesis direction ${td} disagrees with the broker position (${direction}); the position decides.`);
    }
  } else {
    slParts.push('No thesis.');
  }
  const brief = (i.brief ?? '').trim();

  const body: PlanBody = {
    ...baseBody(i.contract, i.underlyingRef, i.venueClose, i.cfg, 'DEFAULT_THESIS'),
    sl: { underlying: null, premium: null, rule: slParts.join(' ') },
    targets: {
      underlying: [],
      premium: [],
      rule: targetParts.length ? targetParts.join(' ') : 'No numeric target; first look sets targets on 15m structure.',
    },
    book: { rule: brief ? `Brief: ${brief}` : 'No brief.' },
  };
  return {
    userId: i.tracker.userId,
    underlying: i.underlying,
    direction,
    setup: 'DEFAULT',
    status: 'IN_TRADE',
    ownerAgent: DEFAULT_PLAN_OWNER_AGENT,
    trackerId: i.tracker.id,
    createdBy: DEFAULT_THESIS_CREATED_BY,
    mode: modeOf(i.cfg),
    body,
    currentSl: null,
    currentTargets: [],
    lotsOpen: lotsOf(q, i.contract.lotSize),
    lotsMax: i.cfg.maxLots,
    reEntriesUsed: 0,
    validUntil: new Date(i.venueClose.getTime()),
    lastLookAt: null,
    nextLookAt: new Date(i.now.getTime()),
  };
}
