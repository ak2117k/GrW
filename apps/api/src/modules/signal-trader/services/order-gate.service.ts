import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { OwnerBrokerSessionProvider } from '../../sentinel-executor/services/owner-broker-session.provider';
import { hasOpenOrderFor } from '../../sentinel-executor/domain/exit-order';
import { answeredPositions } from '../../trade-tracker/services/trade-tracker.service';
import { minutesToClose } from '../../trade-sentinel/market-sessions';
import { GateBlockRepository } from '../../gate-grades/gate-block.repository';
import type { GateDirection } from '../../gate-grades/domain/grade';
import { ceilingFor } from '../../desk-manager/domain/premium-risk';
import { parseDeskManagerConfig } from '../../desk-manager/desk-manager.config';
import type { GuardState } from '../../desk-manager/domain/desk.types';
import { TRADE_PLAN_DEFAULTS, type TradePlansConfig } from '../../trade-plans/trade-plans.config';
import { PLAN_GATE_READER, TRADE_PLANS_CONFIG, type PlanGateReader } from '../../trade-plans/trade-plans.tokens';
import type { OrderIntent, PlanGateFacts } from '../../trade-plans/domain/plan.types';

/** The plan reader as the gate calls it: TradePlanRepository.facts takes the gated order's row id to exclude it. */
type GateFactsReader = PlanGateReader & {
  facts(planId: string, userId: string, now: Date, excludeOrderId?: string | null): Promise<PlanGateFacts | null>;
};
import { evaluateOrderGate, type OrderGateLimit, type OrderGateLimits } from '../domain/order-gate';
import { riskCapFor, riskValueFactor } from '../domain/gate';
import { parseSignalTraderConfig } from '../domain/signal-trader.config';
import type { PlaceInput } from './signal-executor.service';

export type OrderSource = 'signal' | 'reentry' | 'manager' | 'plan';
export type OrderGateGuard = GuardState | null | 'NOT_REQUIRED';
export type OrderGateVerdict = { ok: true } | { ok: false; limit: OrderGateLimit; detail: string; enforced: boolean };
export type OrderGateMode = 'off' | 'observe' | 'enforce';

type Env = Record<string, string | undefined>;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

const LEGACY_SOURCES: ReadonlySet<string> = new Set(['signal', 'reentry', 'manager']);

/**
 * The order's source, from the CALL PATH, never from an agent-writable field: every caller of `place()` sets
 * `source` as a code constant ('reentry' in ReentryWatchService, 'manager' in DeskActionsService, absent in the signal
 * trader). Default-deny: anything that carries plan identity (a planId or an intent), or any source that is not
 * exactly a legacy one, IS a plan order (always enforced) — a plan order can never escape the gate by its label.
 */
export function orderSourceOf(i: Pick<PlaceInput, 'source' | 'planId' | 'intent'>): OrderSource {
  const hasPlanId = typeof i.planId === 'string' && i.planId !== '';
  if (hasPlanId || i.intent !== undefined) return 'plan';
  if (i.source === undefined) return 'signal';
  return LEGACY_SOURCES.has(i.source as string) ? (i.source as OrderSource) : 'plan';
}

/**
 * ORDER_GATE for LEGACY sources only (plan orders are always enforced): unset / anything else = off (not evaluated, no
 * log, no row — today's behaviour); 'observe' = evaluate and record only; 'enforce' = binding.
 */
export function orderGateMode(env: Env = process.env): OrderGateMode {
  const v = String(env.ORDER_GATE ?? '').trim().toLowerCase();
  return v === 'enforce' || v === 'observe' ? v : 'off';
}

/** The order's direction on the UNDERLYING (a bought PE is SHORT the underlying; a SELL flips). */
export function underlyingDirection(tradingsymbol: string, side: 'BUY' | 'SELL'): GateDirection {
  const sym = String(tradingsymbol ?? '').toUpperCase();
  const bearishContract = /PE$/.test(sym);
  const long = side === 'BUY' ? !bearishContract : bearishContract;
  return long ? 'LONG' : 'SHORT';
}

/** ₹ at risk to the order's own SL: |limit − SL| × qty × contract value factor (1 off MCX). null when not computable. */
export function orderRiskRupees(p: PlaceInput['plan'], env: Env = process.env): number | null {
  const dist = Math.abs(Number(p.limitPrice) - Number(p.sl));
  const qty = Number(p.qty);
  if (!finite(dist) || !finite(qty) || qty <= 0) return null;
  const vf = riskValueFactor(p.exchange, p.tradingsymbol, env);
  const risk = dist * qty * (finite(vf) && vf > 0 ? vf : 1);
  return finite(risk) ? Math.round(risk * 100) / 100 : null;
}

/**
 * Task 11 (M1, spec §6.4): THE hard-limit gate in front of every order, run by `SignalExecutorService.place()` after the
 * claim and the desk guard, before the owner session. Wraps the pure `evaluateOrderGate` (domain/order-gate.ts) with the
 * facts only the order path knows.
 *
 * Enforcement (controller rulings): source 'plan' is ALWAYS enforced. Legacy sources ('signal' | 'reentry' | 'manager')
 * are not evaluated at all with ORDER_GATE unset (off, today's behaviour); ORDER_GATE=observe evaluates and RECORDS only
 * (placement unchanged); ORDER_GATE=enforce makes the verdict binding for them too (owner's call). A plan order also needs TRADE_PLANS=on and the plan reader; anything
 * missing fails closed.
 *
 * Every non-ok verdict becomes one gate_block_grades row (source 'order-gate' when enforced, 'order-gate.observe' when
 * recorded only), skipped with a warning when the underlying / its price is unknown. A record failure never changes the
 * verdict and never fails the order path.
 */
@Injectable()
export class OrderGateService {
  private readonly logger = new Logger(OrderGateService.name);

  constructor(
    @Optional() @Inject(TRADE_PLANS_CONFIG) private readonly cfg?: TradePlansConfig,
    @Optional() @Inject(PLAN_GATE_READER) private readonly plans?: GateFactsReader,
    @Optional() private readonly blocks?: GateBlockRepository,
    @Optional() private readonly sessions?: OwnerBrokerSessionProvider,
  ) {}

  async check(i: PlaceInput, guard: OrderGateGuard, now: Date, orderRowId: string | null = null): Promise<OrderGateVerdict> {
    const source = orderSourceOf(i);
    const mode = orderGateMode();
    // Legacy source with ORDER_GATE off (the default): not evaluated at all — exactly today's behaviour.
    if (source !== 'plan' && mode === 'off') return { ok: true };
    const enforced = source === 'plan' || mode === 'enforce';
    let facts: PlanGateFacts | null = null;
    let verdict: { ok: true } | { ok: false; limit: OrderGateLimit; detail: string };
    try {
      if (source === 'plan') {
        const pre = this.planPrecondition(i);
        if (pre) {
          verdict = pre;
        } else {
          facts = await this.planFacts(i, now, orderRowId);
          // Final-fix item 1: only a LIVE plan sends a real order (a paper / shadow plan's orders are paper legs).
          verdict =
            facts && facts.mode !== 'live'
              ? { ok: false, limit: 'PLAN_NOT_LIVE', detail: `plan ${facts.planId} is ${facts.mode}: no live order` }
              : this.evaluate(i, source, guard, now, facts);
        }
      } else {
        verdict = this.evaluate(i, source, guard, now, null);
      }
    } catch (err) {
      verdict = { ok: false, limit: 'UNKNOWN_INPUT', detail: `order gate failed: ${errText(err)}` };
    }
    if (verdict.ok) return verdict;

    const out: OrderGateVerdict = { ...verdict, enforced };
    const what = `${source}${source === 'plan' ? ` ${i.intent ?? 'ENTRY'} plan ${i.planId ?? '?'}` : ''} ${i.plan.side} ${i.plan.tradingsymbol}`;
    this.logger.warn(`[order-gate] ${enforced ? 'BLOCK' : 'observe (would block)'} ${what}: ${verdict.limit} ${verdict.detail}`);
    // An enforced block is recorded before the caller acts on it; an observe-only verdict never delays a legacy order.
    if (enforced) await this.record(i, out, facts, now, orderRowId);
    else void this.record(i, out, facts, now, orderRowId);
    return out;
  }

  /** A plan order needs plans ON, a plan id and the plan reader; otherwise it is refused before any read. */
  private planPrecondition(i: PlaceInput): { ok: false; limit: OrderGateLimit; detail: string } | null {
    if (!this.cfg) return { ok: false, limit: 'PLAN_MISSING', detail: 'TRADE_PLANS config not wired' };
    if (this.cfg.mode !== 'on') return { ok: false, limit: 'PLAN_MISSING', detail: `TRADE_PLANS=${this.cfg.mode}: no live plan orders` };
    // Final-fix item 1: an ADD / REENTRY order also needs its own stage flag ON (paper = paper legs only, never an order).
    const intent: OrderIntent = i.intent ?? 'ENTRY';
    if (intent === 'ADD' && this.cfg.add !== 'on') return { ok: false, limit: 'PLAN_STAGE_OFF', detail: `TRADE_PLAN_ADD=${this.cfg.add}: no live ADD order` };
    if (intent === 'REENTRY' && this.cfg.reentry !== 'on') return { ok: false, limit: 'PLAN_STAGE_OFF', detail: `TRADE_PLAN_REENTRY=${this.cfg.reentry}: no live REENTRY order` };
    if (!(typeof i.planId === 'string' && i.planId !== '')) return { ok: false, limit: 'PLAN_MISSING', detail: 'plan order without a planId' };
    if (!this.plans) return { ok: false, limit: 'PLAN_MISSING', detail: 'plan reader not wired' };
    return null;
  }

  /**
   * Plan facts plus the three the repository leaves null (worst case after an ADD, first-lot risk, owner resting order).
   * A reader failure → null facts → PLAN_MISSING (blocks).
   */
  private async planFacts(i: PlaceInput, now: Date, orderRowId: string | null): Promise<PlanGateFacts | null> {
    let f: PlanGateFacts | null;
    try {
      // The gated order's own claimed row is excluded by id from the re-entry day count.
      f = await (this.plans as GateFactsReader).facts(i.planId as string, i.ownerUserId, now, orderRowId);
    } catch (err) {
      this.logger.error(`[order-gate] plan facts for ${i.planId} unreadable: ${errText(err)}`);
      return null;
    }
    if (!f) return null;
    const intent: OrderIntent = i.intent ?? 'ENTRY';
    const out: PlanGateFacts = { ...f };
    if (intent === 'ADD') {
      const risk = orderRiskRupees(i.plan);
      const lots = Number(i.plan.lots);
      // The existing lots' worst case is ≤ 0 once their SL is at/beyond entry (the gate checks that BEFORE this one,
      // ADD_SL_NOT_AT_ENTRY), so the worst case after the add is this order's own risk. First-lot risk = one lot of this
      // order at its own SL distance: an ADD of more than one lot can never pass.
      out.worstCaseRupeesAfter = risk;
      out.firstLotRiskRupees = risk !== null && finite(lots) && lots >= 1 ? Math.round((risk / lots) * 100) / 100 : null;
      out.ownerRestingOrder = await this.ownerResting(i);
    }
    return out;
  }

  /** The owner's resting order on the contract, read from the order book. Unreadable / no session → null (blocks). */
  private async ownerResting(i: PlaceInput): Promise<boolean | null> {
    if (!this.sessions) return null;
    try {
      const rows = await this.sessions.withOwnerSession(i.ownerUserId, async (s) => answeredPositions(await s.getOrderBookEnvelope()));
      if (rows === null) return null;
      return hasOpenOrderFor(rows, i.plan.exchange, i.plan.token);
    } catch (err) {
      this.logger.warn(`[order-gate] order book unreadable for ${i.plan.tradingsymbol}: ${errText(err)}`);
      return null;
    }
  }

  private limits(): OrderGateLimits {
    const c = this.cfg;
    const d = TRADE_PLAN_DEFAULTS;
    return {
      maxLots: c?.maxLots ?? d.maxLots,
      reentriesPerPlan: c?.reentriesPerPlan ?? d.reentriesPerPlan,
      reentriesPerDay: c?.reentriesPerDay ?? d.reentriesPerDay,
      reentryLossStop: c?.reentryLossStop ?? d.reentryLossStop,
      noEntryLastMin: c?.noEntryLastMin ?? d.noEntryLastMin,
      fnoStockCutoffIst: c?.fnoStockCutoffIst ?? d.fnoStockCutoffIst,
    };
  }

  /** Each source's per-order cap as it is today (plan: the plan cap, clamped again to ₹2,000 inside the gate). */
  private riskCap(i: PlaceInput, source: OrderSource): number {
    const u = i.underlying ?? null;
    const sym = i.plan.tradingsymbol;
    if (source === 'plan' || source === 'reentry') return riskCapFor(u, sym, this.cfg?.riskRupees ?? TRADE_PLAN_DEFAULTS.riskRupees);
    if (source === 'manager') {
      // The desk manager's own class ceiling (DeskActionsService: ceilingFor over parseDeskManagerConfig's ceilings,
      // i.e. HARD_LOSS_CEILING_BY_CLASS over the desk defaults). 0 = no ceiling → the gate blocks (RISK_PER_ORDER).
      return ceilingFor(u ?? '', i.plan.exchange, sym, parseDeskManagerConfig(process.env));
    }
    return riskCapFor(u, sym, parseSignalTraderConfig(process.env).maxLossPerTrade);
  }

  private evaluate(i: PlaceInput, source: OrderSource, guard: OrderGateGuard, now: Date, facts: PlanGateFacts | null) {
    const g = guard === null || guard === 'NOT_REQUIRED' ? guard : { blocked: guard.blocked, reasons: guard.reasons };
    return evaluateOrderGate(
      {
        source,
        intent: i.intent ?? 'ENTRY',
        exchange: i.plan.exchange,
        underlying: i.underlying ?? null,
        at: now,
        minutesToClose: minutesToClose(i.plan.exchange, now),
        riskRupees: orderRiskRupees(i.plan),
        riskCap: this.riskCap(i, source),
        lots: Number(i.plan.lots),
        guard: g,
        plan: facts,
      },
      this.limits(),
    );
  }

  private async record(i: PlaceInput, v: { limit: OrderGateLimit; enforced: boolean }, facts: PlanGateFacts | null, now: Date, orderRowId: string | null): Promise<void> {
    const src = v.enforced ? 'order-gate' : 'order-gate.observe';
    const underlying = typeof i.underlying === 'string' && i.underlying.trim() !== '' ? i.underlying.trim().toUpperCase() : null;
    const refPrice = finite(i.underlyingPrice) && (i.underlyingPrice as number) > 0 ? (i.underlyingPrice as number) : null;
    if (!this.blocks) {
      this.logger.warn(`[order-gate] ${src} ${v.limit} not graded: gate-block repository not wired`);
      return;
    }
    if (!orderRowId || !underlying || refPrice === null) {
      this.logger.warn(`[order-gate] ${src} ${v.limit} on ${i.plan.tradingsymbol} not graded: ${!orderRowId ? 'no order row' : !underlying ? 'underlying unknown' : 'underlying price unknown'}`);
      return;
    }
    try {
      await this.blocks.record({
        source: src,
        refId: orderRowId,
        underlying,
        direction: facts?.direction ?? underlyingDirection(i.plan.tradingsymbol, i.plan.side),
        at: now,
        refPrice,
      });
    } catch (err) {
      this.logger.warn(`[order-gate] could not record the ${src} block: ${errText(err)}`);
    }
  }
}
