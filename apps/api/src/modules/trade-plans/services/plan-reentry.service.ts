import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { contractValueFactor } from '@td/shared';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { SETUP_WATCH_MARKET } from '../../ai-setups/services/setup-watch.service';
import { estimatePremiumLoss, estimateSpread } from '../../desk-manager/domain/premium-risk';
import { DESK_OPTION_DELTA, type DeskMarket, type DeskOptionDelta, type DeskRef } from '../../desk-manager/services/desk-actions.ports';
import { atmCandidates, engineContract, ENGINE_LIQUIDITY, optionFutureSpot, pickLiquidStrike } from '../../entry-engine/domain/engine-contract';
import { istDayAt, sessionStartOf } from '../../entry-engine/domain/engine-inputs';
import { EntryEngineRepository } from '../../entry-engine/entry-engine.repository';
import { parseMasterExpiry } from '../../market-data/services/master-contract';
import { segmentFor } from '../../signal-trader/domain/contract-resolver';
import { slEnforceability } from '../../signal-trader/domain/execution';
import { ceilToTick, floorToTick, marketableLimit, type EntryPlan } from '../../signal-trader/domain/gate';
import { evaluateOrderGate } from '../../signal-trader/domain/order-gate';
import { parseSignalTraderConfig, type SignalTraderConfig } from '../../signal-trader/domain/signal-trader.config';
import { SignalTraderRepository } from '../../signal-trader/repositories/signal-trader.repository';
import { SignalExecutorService, type PlaceResult } from '../../signal-trader/services/signal-executor.service';
import { SIGNAL_QUOTES, type QuotesLike } from '../../signal-trader/services/signal-trader.service';
import { minutesToClose } from '../../trade-sentinel/market-sessions';
import { ownerBlocks } from '../domain/owner-rules';
import { BAR_MS, type NewPlanEvent, type PlanActor, type PlanContract, type PlanGateFacts, type PlanPatch, type PlanReply, type TradePlanRow } from '../domain/plan.types';
import { TradePlanRepository } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { OWNER_ORDERS, TRADE_PLANS_CONFIG, type OwnerOrdersPort, type PlanReentryPort } from '../trade-plans.tokens';
import { landPlanFact } from './plan-handoff.service';
import { PlanStore } from './plan-store.service';

/** Optional env override (specs); default process.env. Read for the SL-enforceability and signal-trader settings. */
export const PLAN_REENTRY_ENV = Symbol('PLAN_REENTRY_ENV');
/** signal_orders.channel of a plan re-entry order. */
export const PLAN_REENTRY_CHANNEL = 'trade-plan';
/** A RISK_OVER_CAP stand-aside lasts one 15m bar (the risk is re-read on the next look). */
const RISK_STAND_ASIDE_MIN = 15;

/** signal_orders statuses that are still working (UNCERTAIN counts: it may have filled — fail closed). */
const IN_FLIGHT_ORDER_STATUSES = ['CLAIMED', 'PLACED', 'PARTIAL', 'UNCERTAIN'];
const FILLED_ORDER_STATUS = 'FILLED';
/** Order intents that add lots to a plan (null = a legacy row on the plan). */
const LOT_ADDING_INTENTS = ['ENTRY', 'ADD', 'REENTRY'];

export type ReentryStatus = 'DONE' | 'REFUSED' | 'STAND_ASIDE' | 'BLOCKED' | 'DUPLICATE' | 'UNCERTAIN' | 'REJECTED' | 'FAILED';
export interface ReentryResult {
  status: ReentryStatus;
  detail: string;
}

type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const r2 = (n: number) => Math.round(n * 100) / 100;
const up = (v: unknown) => String(v ?? '').trim().toUpperCase();
const out = (status: ReentryStatus, detail: string): ReentryResult => ({ status, detail: detail.slice(0, 500) });
const keyOf = (r: Pick<DeskRef, 'exchange' | 'token'>) => `${up(r.exchange)}:${r.token}`;
const IST_MS = 330 * 60_000;
/** Open ts of the last CLOSED 15m bar at `now`. */
const lastClosedBarTs = (now: Date) => Math.floor(now.getTime() / BAR_MS) * BAR_MS - BAR_MS;

/** Which limit a BLOCKED executor reason names ('ORDER_GATE REENTRY_PER_DAY: …', 'DESK_GUARD: …', 'LIVE_TRADING_ENABLED …'). */
export function blockedLimitOf(reason: string): string {
  const s = String(reason ?? '');
  const gate = /ORDER_GATE\s+([A-Z_0-9]+)/.exec(s);
  if (gate) return gate[1];
  if (/^DESK_GUARD/.test(s)) return 'DAY_GUARD';
  if (/LIVE_TRADING_ENABLED/.test(s)) return 'LIVE_TRADING_OFF';
  if (/kill switch/i.test(s)) return 'KILL_SWITCH';
  return 'BLOCKED';
}

interface Lots {
  /** Lots the plan holds (open legs / lotsOpen). */
  held: number;
  /** Lots of plan orders still working. */
  inFlight: number;
  /** Lots of FILLED plan orders whose leg is not bound yet. */
  unbound: number;
  note: string;
}

type ContractPick = { ok: true; contract: PlanContract; note: string } | { ok: false; reason: string };

/** Everything the paper leg / the live order needs, read once. */
interface Ready {
  plan: TradePlanRow;
  contract: PlanContract;
  premium: number;
  spot: number;
  sl: number;
  risk: number;
  barTs: number;
  actor: PlanActor;
  cause: 'WAIT_MET' | 'AGENT';
  note: string;
}

/**
 * THE RE-ENTRY EXECUTOR (spec 2026-11-30 §6.3, §6.4, §9a.3, §9a.5; M1 Task 22). `reenter(planId, now, cause)` is called
 * by the plan look (code-fired legacy continuation SIGNAL, 'WAIT_MET'; an agent RE_ENTER, 'AGENT'), the actuator and the
 * scheduler — they route straight here, so every check is made again here (defence in depth with the order gate):
 *
 *   TRADE_PLAN_REENTRY off → REFUSED REENTRY_OFF (TRADE_PLANS off: no read, no write; else an ENTRY_PENDING plan is settled).
 *   plan WATCHING / ENTRY_PENDING only (else REFUSED WRONG_STATUS, no write).
 *   caps: re-entries per plan (min(body.reentry.max, cfg)), per day, stop after N losing re-entries (repo facts; unknown
 *   refuses); lots: open legs + in-flight plan orders + filled-but-unbound orders must be 0 (one whole lot, ≤ lot cap).
 *   contract: the plan's own contract while still listed and not expiring today, else the LEGACY re-entry watch's pick
 *   (atmCandidates → MCX option-future centring → strike liquidity → pickLiquidStrike → engineContract) — the same rule
 *   the paper evidence came from; options of any F&O underlying (stocks included, no universe).
 *   1-lot risk = estimatePremiumLoss(underlying now → plan.currentSl): no SL → STAND_ASIDE NO_SL; over cfg.riskRupees →
 *   STAND_ASIDE RISK_OVER_CAP (never a lot shrink, §9a.5). The order gate's pure evaluator then runs on the same facts.
 *   PAPER (TRADE_PLAN_REENTRY=paper, TRADE_PLANS≠on, or a non-live plan): a PAPER REENTRY leg at the contract LTP,
 *   reEntriesUsed + 1, IN_TRADE (version-locked); it settles through the actuator's paper close path.
 *   LIVE (TRADE_PLAN_REENTRY=on, TRADE_PLANS=on, plan mode live): owner resting order on THE chosen contract (unknown →
 *   refuse), SL enforceability, then SignalExecutorService.place({ source 'plan', intent 'REENTRY', decisionId
 *   'plan-reentry:<planId>:<barTs>', 1-lot LIMIT }) — the order gate, desk guard, kill switch and LIVE_TRADING_ENABLED
 *   are enforced inside place(). PLACED / UNCERTAIN → ENTRY_PENDING (the fill binds through the hand-off).
 *
 * Every refusal after the look applied RE_ENTER puts the plan back to WATCHING (STATUS event with the limit), unless a
 * plan order is still in flight (then it stays ENTRY_PENDING: that order may fill). Never throws.
 */
@Injectable()
export class PlanReentryService implements PlanReentryPort {
  private readonly logger = new Logger(PlanReentryService.name);
  private readonly cfg: TradePlansConfig;
  private readonly env: Env;
  private readonly traderCfg: SignalTraderConfig;
  private readonly running = new Set<string>();

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly store: PlanStore,
    private readonly prisma: PrismaService,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig | null,
    // Explicit class tokens: optional, wired by Task 27.
    @Optional() @Inject(SignalExecutorService) private readonly executor?: Pick<SignalExecutorService, 'place'> | null,
    @Optional() @Inject(SIGNAL_QUOTES) private readonly quotes?: QuotesLike | null,
    @Optional() @Inject(SETUP_WATCH_MARKET) private readonly market?: Pick<DeskMarket, 'master' | 'underlyingRef' | 'ltps'> | null,
    @Optional() @Inject(OWNER_ORDERS) private readonly owner?: OwnerOrdersPort | null,
    @Optional() @Inject(DESK_OPTION_DELTA) private readonly deltas?: DeskOptionDelta | null,
    @Optional() @Inject(EntryEngineRepository) private readonly engineRepo?: Pick<EntryEngineRepository, 'strikeLiquidity'> | null,
    @Optional() @Inject(SignalTraderRepository) private readonly signalRepo?: Pick<SignalTraderRepository, 'mcxFutures'> | null,
    @Optional() @Inject(PLAN_REENTRY_ENV) env?: Env | null,
  ) {
    // No config wired → env-less defaults: TRADE_PLAN_REENTRY off, nothing runs.
    this.cfg = cfg ?? parseTradePlansConfig({});
    this.env = env ?? process.env;
    this.traderCfg = parseSignalTraderConfig(this.env);
  }

  async reenter(planId: string, now: Date, cause: 'WAIT_MET' | 'AGENT'): Promise<ReentryResult> {
    // Re-checked here: callers route straight to this port. TRADE_PLANS off = no read, no write. Plans on with the
    // re-entry stage off: no leg / order; a plan already ENTRY_PENDING (an agent RE_ENTER applied) goes back to
    // WATCHING unless a plan order is in flight.
    if (this.cfg.reentry === 'off') {
      const detail = 'REENTRY_OFF: TRADE_PLAN_REENTRY is off';
      if (this.cfg.mode === 'off') return out('REFUSED', detail);
      try {
        const plan = await this.repo.byId(planId);
        if (plan?.status === 'ENTRY_PENDING') {
          const kept = await this.settle(planId, now, lastClosedBarTs(now), { cause: 'REENTRY_REFUSED', limit: 'REENTRY_OFF', detail: 'TRADE_PLAN_REENTRY is off' });
          return out('REFUSED', `${detail}${kept}`);
        }
      } catch (err) {
        this.logger.warn(`[trade-plans] ${planId} REENTRY_OFF settle failed: ${errText(err)}`);
      }
      return out('REFUSED', detail);
    }
    if (this.running.has(planId)) return out('REFUSED', 'BUSY: a re-entry on this plan is already running');
    this.running.add(planId);
    try {
      return await this.run(planId, now, cause === 'AGENT' ? 'AGENT' : 'WAIT_MET');
    } catch (err) {
      this.logger.error(`[trade-plans] re-entry ${planId} failed: ${errText(err)}`);
      // Never leave ENTRY_PENDING with no order behind (an order still in flight keeps it).
      await this.settle(planId, now, lastClosedBarTs(now), { cause: 'REENTRY_FAILED', limit: 'INTERNAL', detail: errText(err).slice(0, 300) }).catch(() => undefined);
      return out('FAILED', `INTERNAL: ${errText(err)}`);
    } finally {
      this.running.delete(planId);
    }
  }

  private async run(planId: string, now: Date, cause: 'WAIT_MET' | 'AGENT'): Promise<ReentryResult> {
    const plan = await this.repo.byId(planId);
    if (!plan) return out('REFUSED', 'NOT_FOUND: no such plan');
    if (plan.status !== 'WATCHING' && plan.status !== 'ENTRY_PENDING') return out('REFUSED', `WRONG_STATUS: plan is ${plan.status}`);
    const barTs = lastClosedBarTs(now);
    const actor: PlanActor = cause === 'AGENT' ? 'trade-agent' : 'code';
    const refuse = (limit: string, detail: string) => this.refuse(plan.id, now, barTs, limit, detail);

    // ---- caps (defence in depth with the order gate) ----
    let facts: PlanGateFacts | null = null;
    try {
      facts = await this.repo.facts(plan.id, plan.userId, now);
    } catch (err) {
      return refuse('UNKNOWN_INPUT', `REENTRY_FACTS_UNKNOWN: ${errText(err)}`);
    }
    if (!facts || !fin(facts.reentriesToday) || !fin(facts.reentryLossesToday)) return refuse('UNKNOWN_INPUT', 'REENTRY_FACTS_UNKNOWN: re-entry counts unreadable');
    const perPlan = Math.min(fin(plan.body?.reentry?.max) ? plan.body.reentry.max : 0, this.cfg.reentriesPerPlan);
    if (!(plan.reEntriesUsed < perPlan)) return refuse('REENTRY_PER_PLAN', `${plan.reEntriesUsed} used ≥ ${perPlan} per plan`);
    if (facts.reentriesToday >= this.cfg.reentriesPerDay) return refuse('REENTRY_PER_DAY', `${facts.reentriesToday} today ≥ ${this.cfg.reentriesPerDay} per day`);
    if (facts.reentryLossesToday >= this.cfg.reentryLossStop) {
      return refuse('REENTRY_LOSS_STOP', `${facts.reentryLossesToday} losing re-entries today ≥ ${this.cfg.reentryLossStop}`);
    }

    // ---- lots: open legs + in-flight + filled-unbound, never only plan.lotsOpen ----
    const lots = await this.committedLots(plan);
    if (!lots) return refuse('UNKNOWN_INPUT', 'LOTS_UNKNOWN: plan orders / legs could not be counted');
    const committed = lots.held + lots.inFlight + lots.unbound;
    if (committed > 0) return refuse('IN_FLIGHT', `${committed} lot(s) still open or in flight (${lots.note}) — no re-entry on top`);
    const maxLots = Math.min(this.cfg.maxLots, fin(plan.lotsMax) && plan.lotsMax > 0 ? plan.lotsMax : this.cfg.maxLots);
    if (committed + 1 > maxLots) return refuse('ADD_LOTS_MAX', `${committed} + 1 lot > ${maxLots}`);

    // ---- the stop (on the underlying) ----
    const sl = plan.currentSl;
    if (!fin(sl) || !(sl > 0)) return this.standAside(plan, now, barTs, 'NO_SL', 'the plan has no underlying stop — no 1-lot risk can be measured', null);

    // ---- market reads: master, underlying now, contract, premium ----
    if (!this.market) return refuse('UNKNOWN_INPUT', 'NO_MARKET: market reads not wired');
    const master = await this.market.master().catch(() => null);
    if (!master || master.length === 0) return refuse('UNKNOWN_INPUT', 'NO_MASTER: instrument master unavailable');
    const spot = await this.underlyingNow(plan, now);
    if (spot === null) return refuse('UNKNOWN_INPUT', `NO_PRICE: no fresh price for ${plan.underlying}`);
    const stopOk = plan.direction === 'LONG' ? sl < spot : sl > spot;
    if (!stopOk) return refuse('STOP_PASSED', `${plan.underlying} ${spot} is already past the ${plan.direction} stop ${sl}`);

    const picked = await this.pickContract(plan, master, spot, now);
    if (!picked.ok) return refuse('NO_CONTRACT', picked.reason);
    const c = picked.contract;
    const premium = await this.ltp(plan.userId, c);
    if (premium === null) return refuse('UNKNOWN_INPUT', `NO_PRICE: no fresh LTP for ${c.tradingsymbol}`);

    // ---- 1-lot risk on the plan's SL (no lot shrink, §9a.5) ----
    const vf = contractValueFactor(c.exchange, c.tradingsymbol);
    const delta = await this.deltaFor(plan, c, now);
    const risk = estimatePremiumLoss({
      side: c.kind === 'FUT' ? 'BUY_FUT' : c.kind === 'CE' ? 'BUY_CE' : 'BUY_PE',
      strikePolicy: 'ATM',
      underlyingEntry: spot,
      underlyingStop: sl,
      lotQty: c.lotSize,
      valueFactor: vf,
      delta,
      spread: estimateSpread(premium, c.tick),
    });
    if (!fin(risk) || !(risk > 0)) return refuse('UNKNOWN_INPUT', `RISK_UNKNOWN: 1-lot risk ${risk}`);
    if (risk > this.cfg.riskRupees) {
      return this.standAside(plan, now, barTs, 'RISK_OVER_CAP', `1-lot risk ₹${risk} on ${c.tradingsymbol} (${plan.underlying} ${spot} → SL ${sl}) > ₹${this.cfg.riskRupees} — no lot shrink`, RISK_STAND_ASIDE_MIN);
    }

    // ---- the order gate's own limits on the same facts (paper obeys them too) ----
    const gate = evaluateOrderGate(
      {
        source: 'plan',
        intent: 'REENTRY',
        exchange: c.exchange,
        underlying: plan.underlying,
        at: now,
        minutesToClose: minutesToClose(c.exchange, now),
        riskRupees: risk,
        riskCap: this.cfg.riskRupees,
        lots: 1,
        // The desk guard (day loss / drawdown / losers) guards real money: a live order meets the real guard inside
        // place(); a paper leg is not blocked by it (owner 2026-12-01, c4f2e9d6).
        guard: { blocked: false, reasons: [] },
        plan: { ...facts, lotsOpen: committed },
      },
      {
        maxLots: this.cfg.maxLots,
        reentriesPerPlan: Math.min(this.cfg.reentriesPerPlan, perPlan),
        reentriesPerDay: this.cfg.reentriesPerDay,
        reentryLossStop: this.cfg.reentryLossStop,
        noEntryLastMin: this.cfg.noEntryLastMin,
        fnoStockCutoffIst: this.cfg.fnoStockCutoffIst,
      },
    );
    if (!gate.ok) return refuse(gate.limit, gate.detail);

    const ready: Ready = { plan, contract: c, premium, spot, sl, risk, barTs, actor, cause, note: picked.note };
    const live = this.cfg.reentry === 'on' && this.cfg.mode === 'on' && plan.mode === 'live';
    return live ? this.placeLive(ready, now) : this.paperLeg(ready, now);
  }

  // ---- paper ----

  /** A PAPER REENTRY leg at the contract LTP: plan IN_TRADE, reEntriesUsed + 1 (version-locked), then the leg. */
  private async paperLeg(r: Ready, now: Date): Promise<ReentryResult> {
    const { plan, contract: c, premium } = r;
    const qty = c.lotSize;
    let wrote = false;
    const written = await landPlanFact(this.repo, plan.id, (p) => {
      wrote = false;
      // Another writer moved the plan (a fill, an exit, another re-entry): do not book on top of it.
      if ((p.status !== 'WATCHING' && p.status !== 'ENTRY_PENDING') || p.reEntriesUsed !== plan.reEntriesUsed) return null;
      wrote = true;
      return {
        // A live plan's old (closed) tracker is unbound: a later live EXIT must never raise a real SUPREME_EXIT on it.
        patch: { status: 'IN_TRADE', lotsOpen: 1, reEntriesUsed: p.reEntriesUsed + 1, body: { ...p.body, contract: c }, ...(p.mode === 'live' ? { trackerId: null } : {}) },
        events: [
          this.event(now, r.barTs, 'STATUS', { from: p.status, to: 'IN_TRADE', cause: 'REENTRY_PAPER', reentryCause: r.cause, tradingsymbol: c.tradingsymbol }),
          this.event(now, r.barTs, 'LEG', {
            kind: 'REENTRY',
            mode: 'PAPER',
            tradingsymbol: c.tradingsymbol,
            exchange: c.exchange,
            token: c.token,
            lots: 1,
            qty,
            price: premium,
            underlyingPrice: r.spot,
            underlyingSl: r.sl,
            riskRupees: r.risk,
            note: r.note,
          }),
        ],
      };
    });
    if (!written || !wrote) return out('REFUSED', 'PLAN_MOVED: the plan changed under the re-entry (gone, filled or re-entered) — no paper leg');
    try {
      await this.repo.addLeg({
        planId: plan.id,
        kind: 'REENTRY',
        mode: 'PAPER',
        signalOrderId: null,
        trackerId: null,
        exchange: c.exchange,
        token: c.token,
        tradingsymbol: c.tradingsymbol,
        lots: 1,
        qty,
        price: premium,
        underlyingPrice: r.spot,
        at: now,
        decidedBy: r.actor,
      });
    } catch (err) {
      // No leg: the plan must not claim a position. reEntriesUsed stays counted (over-count = fail closed).
      await landPlanFact(this.repo, plan.id, (p) =>
        p.status === 'IN_TRADE' && p.reEntriesUsed === plan.reEntriesUsed + 1
          ? { patch: { status: 'WATCHING', lotsOpen: 0 }, events: [this.event(now, r.barTs, 'STATUS', { from: 'IN_TRADE', to: 'WATCHING', cause: 'REENTRY_PAPER_LEG_FAILED', detail: errText(err).slice(0, 300) })] }
          : null,
      ).catch(() => undefined);
      return out('FAILED', `PAPER_LEG_FAILED: ${errText(err)}`);
    }
    this.logger.warn(`[trade-plans] ${plan.id} PAPER REENTRY 1×${c.tradingsymbol} @ ${premium} (${plan.underlying} ${r.spot}, SL ${r.sl}, 1-lot risk ₹${r.risk})`);
    return out('DONE', `paper REENTRY 1 lot ${c.tradingsymbol} x${qty} @ ${premium} (${plan.underlying} ${r.spot}, SL ${r.sl}, 1-lot risk ₹${r.risk}); ${r.note}`);
  }

  // ---- live ----

  private async placeLive(r: Ready, now: Date): Promise<ReentryResult> {
    const { plan, contract: c } = r;
    const refuse = (limit: string, detail: string) => this.refuse(plan.id, now, r.barTs, limit, detail);
    if (!this.executor) return refuse('UNKNOWN_INPUT', 'NO_EXECUTOR: the live order path is not wired');

    // The owner's resting order on THE contract this order would trade (a new contract included). Unknown = resting.
    let resting: boolean | null = null;
    try {
      resting = this.owner ? await this.owner.restingOn(plan.userId, c.exchange, c.token) : null;
    } catch {
      resting = null;
    }
    if (ownerBlocks('RE_ENTER', resting)) {
      return refuse('OWNER_RESTING_ORDER', resting === null ? `owner order book unreadable for ${c.tradingsymbol} (unknown = resting)` : `the owner has a resting order on ${c.tradingsymbol} (owner wins)`);
    }
    const enf = slEnforceability(this.env, plan.userId, c.exchange, c.tradingsymbol);
    if (!enf.ok) return refuse('SL_NOT_ENFORCEABLE', enf.detail);

    const entry = this.entryPlan(r);
    const slOnRiskSide = entry.side === 'BUY' ? entry.sl < entry.limitPrice : entry.sl > entry.limitPrice;
    if (!(entry.sl > 0) || !slOnRiskSide || !(entry.riskRupees > 0)) {
      return refuse('UNKNOWN_INPUT', `ZERO_RISK_SL: premium SL ${entry.sl} vs LIMIT ${entry.limitPrice} (${entry.side}) — no stop below the entry`);
    }
    if (entry.riskRupees > this.cfg.riskRupees) {
      return this.standAside(plan, now, r.barTs, 'RISK_OVER_CAP', `order risk ₹${entry.riskRupees} at LIMIT ${entry.limitPrice} / SL ${entry.sl} > ₹${this.cfg.riskRupees} — no lot shrink`, RISK_STAND_ASIDE_MIN);
    }
    const decisionId = `plan-reentry:${plan.id}:${r.barTs}`;
    const what = `plan ${plan.id} REENTRY ${plan.direction} ${plan.underlying}: LIMIT ${entry.side} ${c.tradingsymbol} x${entry.qty} (1 lot) @ ${entry.limitPrice}, SL ${entry.sl} (underlying ${r.sl}), risk ₹${entry.riskRupees}`;

    let placed: PlaceResult;
    try {
      placed = await this.executor.place({
        decisionId,
        ownerUserId: plan.userId,
        plan: entry,
        product: this.traderCfg.product,
        qtyUnit: enf.qtyUnit,
        channel: PLAN_REENTRY_CHANNEL,
        signalSummary: what,
        fillWaitSec: this.traderCfg.fillWaitSec,
        source: 'plan',
        planId: plan.id,
        intent: 'REENTRY',
        underlying: plan.underlying,
        underlyingPrice: r.spot,
        // No onRejected: a refused plan re-entry is recorded, never paper-traded in its place.
      });
    } catch (err) {
      // The order state is not known (it may have been sent): the plan stays ENTRY_PENDING only if a row is in flight.
      const detail = `executor error — order state unknown, check the broker: ${errText(err)}`;
      this.logger.error(`[trade-plans] ${plan.id} ${detail}`);
      const kept = await this.settle(plan.id, now, r.barTs, { cause: 'REENTRY_ORDER_UNKNOWN', limit: 'UNKNOWN_INPUT', detail: detail.slice(0, 300), decisionId }, true);
      return out('FAILED', `${detail}${kept}`);
    }

    switch (placed.kind) {
      case 'PLACED':
      case 'UNCERTAIN': {
        await this.markPending(plan.id, now, r.barTs, c, { orderRowId: placed.orderRowId, decisionId, kind: placed.kind, limitPrice: entry.limitPrice, premiumSl: entry.sl, riskRupees: entry.riskRupees });
        if (placed.kind === 'PLACED') {
          this.logger.warn(`[trade-plans] ${what} — order ${placed.brokerOrderId} (row ${placed.orderRowId})`);
          return out('DONE', `live: placed ${what} (order ${placed.brokerOrderId}, row ${placed.orderRowId}); ${r.note}`);
        }
        return out('UNCERTAIN', `live: UNCERTAIN ${what} — the order MAY exist, check the broker (${placed.reason})`);
      }
      case 'DUPLICATE': {
        const kept = await this.settle(plan.id, now, r.barTs, { cause: 'REENTRY_DUPLICATE', limit: 'DUPLICATE', detail: `decision ${decisionId} already has an order`, decisionId });
        return out('DUPLICATE', `this bar's re-entry ${decisionId} already has an order — nothing sent${kept}`);
      }
      case 'BLOCKED': {
        const limit = blockedLimitOf(placed.reason);
        await this.settle(plan.id, now, r.barTs, { cause: 'REENTRY_BLOCKED', limit, detail: placed.reason.slice(0, 300), decisionId, orderRowId: placed.orderRowId });
        return out('BLOCKED', `${limit}: ${placed.reason}`);
      }
      case 'REJECTED':
      case 'FAILED':
      default: {
        const p = placed as Extract<PlaceResult, { reason: string }>;
        await this.settle(plan.id, now, r.barTs, { cause: `REENTRY_${p.kind}`, limit: p.kind, detail: String(p.reason ?? '').slice(0, 300), decisionId, orderRowId: p.orderRowId });
        return out(p.kind === 'REJECTED' ? 'REJECTED' : 'FAILED', `live ${p.kind}: ${p.reason}`);
      }
    }
  }

  /**
   * The 1-lot LIMIT entry. Premium SL = the premium at which the order loses the plan's 1-lot risk (rounded TIGHTER to
   * the tick, so the order's own ₹ risk never exceeds the estimate); LIMIT = signal-trader marketableLimit inside the
   * entry-tolerance band around the LTP.
   */
  private entryPlan(r: Ready): EntryPlan {
    const c = r.contract;
    const tick = fin(c.tick) && c.tick > 0 ? c.tick : 0.05;
    const side: 'BUY' | 'SELL' = c.kind === 'FUT' && r.plan.direction === 'SHORT' ? 'SELL' : 'BUY';
    const tol = fin(this.traderCfg.entryTolerancePct) && this.traderCfg.entryTolerancePct > 0 ? this.traderCfg.entryTolerancePct : 0;
    const band = { low: floorToTick(r.premium * (1 - tol / 100), tick), high: ceilToTick(r.premium * (1 + tol / 100), tick) };
    const limitPrice = marketableLimit(side, r.premium, band, this.traderCfg.limitBufferPct, tick);
    const vf = contractValueFactor(c.exchange, c.tradingsymbol);
    const per = c.lotSize * (vf > 0 ? vf : 1);
    const move = r.risk / per;
    const sl = side === 'BUY' ? Math.max(tick, ceilToTick(limitPrice - move, tick)) : floorToTick(limitPrice + move, tick);
    return {
      exchange: c.exchange,
      token: c.token,
      tradingsymbol: c.tradingsymbol,
      lotSize: c.lotSize,
      tickSize: tick,
      side,
      ltp: r.premium,
      bandLow: band.low,
      bandHigh: band.high,
      limitPrice,
      sl,
      slSource: 'engine',
      targets: [],
      lots: 1,
      qty: c.lotSize,
      riskRupees: r2(Math.abs(limitPrice - sl) * per),
      engineSl: { method: 'plan-underlying-sl', detail: `plan ${r.plan.id}: ${r.plan.underlying} SL ${r.sl} from ${r.spot} → premium ${sl} (1-lot est. ₹${r.risk})` },
    };
  }

  /** PLACED / UNCERTAIN: the plan is ENTRY_PENDING on the chosen contract (the fill binds IN_TRADE via the hand-off). */
  private async markPending(planId: string, now: Date, barTs: number, c: PlanContract, info: Record<string, unknown>): Promise<void> {
    try {
      const w = await landPlanFact(this.repo, planId, (p) => {
        const patch: PlanPatch = { body: { ...p.body, contract: c } };
        // A fast fill may already have moved it IN_TRADE: never move it back.
        const to = p.status === 'WATCHING' || p.status === 'ENTRY_PENDING' ? 'ENTRY_PENDING' : p.status;
        if (to !== p.status) patch.status = to;
        return { patch, events: [this.event(now, barTs, 'STATUS', { from: p.status, to, cause: 'REENTRY_ORDER', tradingsymbol: c.tradingsymbol, ...info })] };
      });
      if (!w) this.logger.error(`[trade-plans] ${planId} re-entry order sent but the plan was not updated (gone or lost every race)`);
    } catch (err) {
      this.logger.error(`[trade-plans] ${planId} re-entry order sent but the plan write failed: ${errText(err)}`);
    }
  }

  // ---- refusals ----

  private async refuse(planId: string, now: Date, barTs: number, limit: string, detail: string): Promise<ReentryResult> {
    const kept = await this.settle(planId, now, barTs, { cause: 'REENTRY_REFUSED', limit, detail: detail.slice(0, 300) });
    this.logger.log(`[trade-plans] ${planId} re-entry refused ${limit}: ${detail}${kept}`);
    return out('REFUSED', `${limit}: ${detail}${kept}`);
  }

  /** Stand aside by code (NO_SL / RISK_OVER_CAP): back to WATCHING first (STAND_ASIDE is refused on ENTRY_PENDING), then PlanStore. */
  private async standAside(plan: TradePlanRow, now: Date, barTs: number, code: string, detail: string, untilMin: number | null): Promise<ReentryResult> {
    const kept = await this.settle(plan.id, now, barTs, { cause: 'REENTRY_STAND_ASIDE', limit: code, detail: detail.slice(0, 300) });
    const reply: PlanReply = {
      decision: { action: 'STAND_ASIDE', until: null, untilMin, reason: `${code}: ${detail}`.slice(0, 300), evidence: [detail.slice(0, 200)], profitRisk: null, barTs },
      report: '',
      cancelWait: null,
    };
    let note = '';
    try {
      const a = await this.store.apply(plan.id, reply, { actor: 'code', now, barTs });
      if (!a.ok) note = ` (stand-aside not written: ${a.reason}${a.problems?.length ? ` ${a.problems.join(',')}` : ''}; plan left WATCHING)`;
    } catch (err) {
      note = ` (stand-aside not written: ${errText(err)}; plan left WATCHING)`;
    }
    this.logger.log(`[trade-plans] ${plan.id} re-entry: STAND_ASIDE ${code} — ${detail}${kept}${note}`);
    return out('STAND_ASIDE', `${code}: ${detail}${kept}${note}`);
  }

  /**
   * After a refusal: ENTRY_PENDING → WATCHING with a STATUS event carrying the limit (version-locked fact write); a
   * WATCHING plan gets the STATUS event only. Kept ENTRY_PENDING while a plan order is in flight or filled-unbound
   * (it may fill; the hand-off binds it). Returns a note for the caller's detail ('' when reverted / recorded).
   */
  private async settle(
    planId: string,
    now: Date,
    barTs: number,
    info: { cause: string; limit: string; detail: string } & Record<string, unknown>,
    /** The order may exist (executor threw): an unreadable order count keeps ENTRY_PENDING too. */
    keepIfUnknown = false,
  ): Promise<string> {
    const plan = await this.repo.byId(planId);
    if (!plan) return '';
    let inFlight: number | null = null;
    try {
      const lots = await this.committedLots(plan);
      inFlight = lots ? lots.inFlight + lots.unbound : null;
    } catch {
      inFlight = null;
    }
    if ((inFlight !== null && inFlight > 0) || (inFlight === null && keepIfUnknown)) {
      if (plan.status === 'ENTRY_PENDING') {
        await this.repo
          .appendEvent({ ...this.event(now, barTs, 'STATUS', { from: plan.status, to: plan.status, ...info, note: 'a plan order is in flight — left ENTRY_PENDING' }), planId, version: plan.version })
          .catch(() => undefined);
      }
      return inFlight === null ? ' (order count unreadable after an unknown send: plan left ENTRY_PENDING)' : ' (a plan order is in flight: plan left ENTRY_PENDING)';
    }
    let reverted = false;
    const w = await landPlanFact(this.repo, planId, (p) => {
      reverted = false;
      if (p.status !== 'ENTRY_PENDING') return null;
      reverted = true;
      return { patch: { status: 'WATCHING' }, events: [this.event(now, barTs, 'STATUS', { from: 'ENTRY_PENDING', to: 'WATCHING', ...info })] };
    });
    if (w && reverted) return '';
    if (w && w.status === 'WATCHING') {
      await this.repo.appendEvent({ ...this.event(now, barTs, 'STATUS', { from: 'WATCHING', to: 'WATCHING', ...info }), planId, version: w.version }).catch(() => undefined);
      return '';
    }
    if (!w) this.logger.error(`[trade-plans] ${planId} re-entry refused (${info.limit}) but the plan could not be put back to WATCHING`);
    return w ? '' : ' (plan NOT reverted: write lost — recovery sweep)';
  }

  private event(at: Date, barTs: number, kind: NewPlanEvent['kind'], payload: Record<string, unknown>): Omit<NewPlanEvent, 'planId' | 'version'> {
    return { at, actor: 'code', kind, payload, barTs };
  }

  // ---- reads ----

  /** Lots the plan holds or has in flight (the actuator's count). null = could not count (callers refuse). */
  private async committedLots(plan: TradePlanRow): Promise<Lots | null> {
    try {
      const legs = await this.repo.openLegs(plan.id);
      const legLots = legs.reduce((s, l) => s + (fin(l.lots) && l.lots > 0 ? l.lots : 1), 0);
      const orders = (await this.prisma.signalOrder.findMany({
        where: { planId: plan.id, status: { in: [...IN_FLIGHT_ORDER_STATUSES, FILLED_ORDER_STATUS] } },
        select: { id: true, status: true, lots: true, qty: true, planIntent: true },
      })) as Array<{ id: string; status: string; lots: number | null; qty: number; planIntent: string | null }>;
      const adding = orders.filter((o) => o.planIntent === null || LOT_ADDING_INTENTS.includes(up(o.planIntent)));
      const filled = adding.filter((o) => o.status === FILLED_ORDER_STATUS);
      const bound = filled.length
        ? new Set(
            ((await this.prisma.tradePlanLeg.findMany({
              where: { planId: plan.id, signalOrderId: { in: filled.map((o) => o.id) } },
              select: { signalOrderId: true },
            })) as Array<{ signalOrderId: string | null }>).map((l) => l.signalOrderId),
          )
        : new Set<string | null>();
      const lotSize = plan.body?.contract?.lotSize;
      const lotsOf = (o: { lots: number | null; qty: number }) =>
        fin(o.lots) && o.lots > 0 ? o.lots : fin(lotSize) && lotSize > 0 && fin(o.qty) ? Math.max(1, Math.ceil(o.qty / lotSize)) : 1;
      const inFlight = adding.filter((o) => IN_FLIGHT_ORDER_STATUSES.includes(o.status)).reduce((s, o) => s + lotsOf(o), 0);
      const unbound = filled.filter((o) => !bound.has(o.id)).reduce((s, o) => s + lotsOf(o), 0);
      const held = Math.max(fin(plan.lotsOpen) ? plan.lotsOpen : 0, legLots);
      return { held, inFlight, unbound, note: `held ${held}, in flight ${inFlight}, filled unbound ${unbound}` };
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} lot count failed: ${errText(err)}`);
      return null;
    }
  }

  /** The underlying's price now (DeskMarket line → fresh LTP), falling back to the plan's stored line. null = unknown. */
  private async underlyingNow(plan: TradePlanRow, now: Date): Promise<number | null> {
    if (!this.market) return null;
    let ref: DeskRef | null = null;
    try {
      ref = await this.market.underlyingRef(plan.underlying, now);
    } catch {
      ref = null;
    }
    ref = ref ?? plan.body?.underlyingRef ?? null;
    if (!ref?.exchange || !ref?.token) return null;
    try {
      const p = (await this.market.ltps([ref], now)).get(keyOf(ref));
      return fin(p) && p > 0 ? p : null;
    } catch {
      return null;
    }
  }

  private async ltp(userId: string, c: Pick<PlanContract, 'token' | 'exchange'>): Promise<number | null> {
    if (!this.quotes) return null;
    try {
      const p = await this.quotes.ltp(userId, c.token, c.exchange);
      return fin(p) && p > 0 ? p : null;
    } catch {
      return null;
    }
  }

  private async deltaFor(plan: TradePlanRow, c: PlanContract, now: Date): Promise<number | null> {
    if (c.kind === 'FUT') return 1;
    if (!this.deltas) return null;
    try {
      const d = await this.deltas.delta({ exchange: c.exchange, token: c.token, tradingsymbol: c.tradingsymbol, underlying: plan.underlying }, now);
      return fin(d) && d !== 0 ? d : null;
    } catch {
      return null;
    }
  }

  /**
   * The plan's own contract while it is still listed and does not expire today (the legacy rule never trades the
   * expiry-day contract); otherwise the legacy re-entry watch's pick for the plan's direction (ReentryWatchService.
   * planContract): atmCandidates → MCX option-future centring → strike liquidity → pickLiquidStrike → engineContract.
   */
  private async pickContract(plan: TradePlanRow, master: readonly unknown[], spot: number, now: Date): Promise<ContractPick> {
    const kind: 'CE' | 'PE' = plan.direction === 'LONG' ? 'CE' : 'PE';
    // Today's IST date (istDayAt = IST midnight); the master's expiry is a calendar date (local y/m/d components).
    const todayIst = new Date(istDayAt(now, 0).getTime() + IST_MS).toISOString().slice(0, 10);
    const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const own = plan.body?.contract ?? null;
    if (own && own.exchange && own.token && (own.kind === kind || own.kind === 'FUT')) {
      const row = (master as Row[]).find((r) => r && up(r.exch_seg) === up(own.exchange) && String(r.token ?? '') === own.token);
      const exp = row ? parseMasterExpiry(row.expiry) : null;
      const lot = row ? Number.parseInt(String(row.lotsize ?? ''), 10) : Number.NaN;
      if (row && exp && ymd(exp) > todayIst) {
        const lotSize = Number.isInteger(lot) && lot >= 1 ? lot : own.lotSize;
        if (fin(lotSize) && lotSize >= 1) return { ok: true, contract: { ...own, lotSize }, note: `plan contract ${own.tradingsymbol} (still listed)` };
      }
    }

    const underlying = up(plan.underlying);
    const exchange = segmentFor({ underlying, instrumentKind: kind });
    let cands = atmCandidates(master, underlying, kind, spot, now);
    if (!cands.ok) return { ok: false, reason: cands.reason };
    let centreNote: string | null = null;
    if (this.signalRepo && this.quotes) {
      const repo = this.signalRepo;
      const quotes = this.quotes;
      const centred = await optionFutureSpot({
        exchange,
        expiry: cands.expiry,
        spot,
        futures: () => repo.mcxFutures(underlying, istDayAt(now, 0)),
        ltp: (token, ex) => quotes.ltp(plan.userId, token, ex),
      });
      centreNote = centred.note;
      if (centred.spot !== spot) {
        const again = atmCandidates(master, underlying, kind, centred.spot, now);
        if (again.ok) cands = again;
      }
    }
    let liq: Awaited<ReturnType<EntryEngineRepository['strikeLiquidity']>> | null = null;
    if (this.engineRepo) {
      try {
        liq = await this.engineRepo.strikeLiquidity(underlying, kind, cands.expiry, cands.strikes, sessionStartOf(exchange, now), new Date(now.getTime() - ENGINE_LIQUIDITY.recentMin * 60_000));
      } catch (err) {
        this.logger.warn(`[trade-plans] ${plan.id} liquidity read failed for ${underlying} ${kind}: ${errText(err)} — ATM, unchecked`);
      }
    }
    const pick = pickLiquidStrike(cands.strikes, liq);
    if (!pick.ok) return { ok: false, reason: pick.reason };
    // Resolved from the master by name / expiry / strike / type (never a token).
    const res = engineContract(master, { underlying, instrumentKind: kind, strike: pick.strike, expiry: cands.expiry }, now);
    if (!res.ok) return { ok: false, reason: res.reason };
    const c = res.contract;
    if (!(c.lotSize >= 1)) return { ok: false, reason: `${c.tradingsymbol}: no lot size in the master` };
    return {
      ok: true,
      contract: { exchange: c.exchange, token: c.token, tradingsymbol: c.tradingsymbol, lotSize: c.lotSize, tick: c.tickSize, kind, expiry: c.expiry ?? cands.expiry },
      note: centreNote ? `${pick.note}; ${centreNote}` : pick.note,
    };
  }
}
