import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { contractValueFactor } from '@td/shared';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { SETUP_WATCH_MARKET } from '../../ai-setups/services/setup-watch.service';
import { defaultDelta, estimatePremiumLoss, estimateSpread } from '../../desk-manager/domain/premium-risk';
import { DESK_OPTION_DELTA, type DeskMarket, type DeskOptionDelta, type DeskRef } from '../../desk-manager/services/desk-actions.ports';
import { slEnforceability } from '../../signal-trader/domain/execution';
import { ceilToTick, floorToTick, marketableLimit, type EntryPlan } from '../../signal-trader/domain/gate';
import { evaluateOrderGate } from '../../signal-trader/domain/order-gate';
import { parseSignalTraderConfig, type SignalTraderConfig } from '../../signal-trader/domain/signal-trader.config';
import { SignalExecutorService, type PlaceResult } from '../../signal-trader/services/signal-executor.service';
import { SIGNAL_QUOTES, type QuotesLike } from '../../signal-trader/services/signal-trader.service';
import { minutesToClose } from '../../trade-sentinel/market-sessions';
import { addRisk, type AddRiskResult } from '../domain/add-risk';
import { ownerBlocks } from '../domain/owner-rules';
import { PLAN_ADD_LOTS_CAP } from '../domain/plan-agent-validate';
import { pendingAddOf } from '../domain/plan-transitions';
import { BAR_MS, type NewPlanEvent, type PlanBody, type PlanContract, type PlanGateFacts, type TradePlanRow } from '../domain/plan.types';
import { profitRisk } from '../domain/structure';
import { TradePlanRepository, type PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { OWNER_ORDERS, TRADE_PLANS_CONFIG, type OwnerOrdersPort, type PlanAddPort } from '../trade-plans.tokens';
import { landPlanFact } from './plan-handoff.service';
import { PlanStore } from './plan-store.service';

/** Optional env override (specs); default process.env. Read for the SL-enforceability and signal-trader settings. */
export const PLAN_ADD_ENV = Symbol('PLAN_ADD_ENV');
/** signal_orders.channel of a plan ADD order. */
export const PLAN_ADD_CHANNEL = 'trade-plan';

/** signal_orders statuses that are still working (UNCERTAIN counts: it may have filled — fail closed). */
const IN_FLIGHT_ORDER_STATUSES = ['CLAIMED', 'PLACED', 'PARTIAL', 'UNCERTAIN'];
const FILLED_ORDER_STATUS = 'FILLED';
/** Order intents that add lots to a plan (null = a legacy row on the plan). */
const LOT_ADDING_INTENTS = ['ENTRY', 'ADD', 'REENTRY'];

export type AddStatus = 'DONE' | 'REFUSED' | 'BLOCKED' | 'DUPLICATE' | 'UNCERTAIN' | 'REJECTED' | 'FAILED';
export interface AddResult {
  status: AddStatus;
  detail: string;
}

type Env = Record<string, string | undefined>;
type AddPendingBody = PlanBody & { pendingAdd?: unknown };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const r2 = (n: number) => Math.round(n * 100) / 100;
const up = (v: unknown) => String(v ?? '').trim().toUpperCase();
const out = (status: AddStatus, detail: string): AddResult => ({ status, detail: detail.slice(0, 500) });
const keyOf = (r: Pick<DeskRef, 'exchange' | 'token'>) => `${up(r.exchange)}:${r.token}`;
/** Open ts of the last CLOSED 15m bar at `now`. */
const lastClosedBarTs = (now: Date) => Math.floor(now.getTime() / BAR_MS) * BAR_MS - BAR_MS;

interface Lots {
  held: number;
  inFlight: number;
  unbound: number;
  note: string;
}

/** Everything the paper leg / the live order needs, read once. */
interface Ready {
  plan: TradePlanRow;
  contract: PlanContract;
  premium: number;
  spot: number;
  sl: number;
  /** Estimated 1-lot ₹ risk of the new lot at the plan's SL (spread included): the order's risk. */
  risk: number;
  risk2: AddRiskResult;
  pr: number;
  barTs: number;
  cause: 'WAIT_MET' | 'AGENT';
}

/**
 * THE ADD EXECUTOR (spec 2026-11-30 §6.4, §6.5; M1 Task 30) — the owner's "scaling" requirement: one more lot on a
 * WINNING plan, on the SAME contract as the open lots. `add(planId, now, cause)` is called by the plan look (agent ADD),
 * the actuator and the scheduler (a met WAIT_FOR then ADD); every check is made again here. HARD RULES (code, never AI):
 *
 *   TRADE_PLAN_ADD off → REFUSED ADD_OFF (TRADE_PLANS off: no read, no write; else the plan's pending ADD is cleared).
 *   plan IN_TRADE with body.add.allowed; the open legs all on body.contract (no new strike for an add).
 *   lots: open legs + in-flight plan orders + filled-but-unbound orders, + 1 ≤ min(cfg, plan, body.add, 2) whole lots;
 *   an order still working / unbound refuses (the legs are not settled).
 *   the owner's resting order on the contract (or an unreadable book) refuses — in paper too.
 *   profit:risk of the new lot (underlying now → nearest target ahead vs → SL) ≥ body.add.minProfitRisk (no target = refused).
 *   addRisk(): SL on the open lots AT OR BEYOND the average entry (LONG ≥, SHORT ≤), and the worst case after the add
 *   (the new lot's own risk; locked profit is never credited) ≤ the first lot's original risk. These facts, the 1-lot
 *   ₹ risk (≤ ₹2,000) and the venue's last 30 minutes go through the order gate's pure evaluator (paper obeys it too).
 *
 *   PAPER (TRADE_PLAN_ADD=paper, TRADE_PLANS≠on, or a non-live plan): a PAPER ADD leg at the contract LTP and the pending
 *   ADD cleared in ONE version-locked write; a paper plan's lotsOpen + 1 (a shadow / live plan's lotsOpen stays the
 *   broker's — the adoption sweep sets ledger = broker — and the PAPER leg holds the lot). SL / targets never touched.
 *   LIVE (TRADE_PLAN_ADD=on, TRADE_PLANS=on, plan mode live): SignalExecutorService.place({ source 'plan', intent 'ADD',
 *   decisionId 'plan-add:<planId>:<barTs>', 1-lot LIMIT on the plan's own contract }) — the order gate (with its own
 *   order-book read), desk guard, kill switch and LIVE_TRADING_ENABLED stay in front of it. The fill lands through the
 *   hand-off (ADD leg, lotsOpen + lots, SL / thesis kept, pending ADD FILLED); the tracker keeps the broker's average.
 *   Exits close the whole net position (a live BOOK of N lots is not supported in M1).
 *
 * Every refusal / BLOCKED / REJECTED / FAILED clears the pending ADD (PlanStore.resolvePendingAdd REJECTED). An order
 * whose state is unknown (UNCERTAIN, executor threw, DUPLICATE) keeps it locked: it may fill. Never throws.
 */
@Injectable()
export class PlanAddService implements PlanAddPort {
  private readonly logger = new Logger(PlanAddService.name);
  private readonly cfg: TradePlansConfig;
  private readonly env: Env;
  private readonly traderCfg: SignalTraderConfig;
  private readonly running = new Set<string>();

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly store: PlanStore,
    private readonly prisma: PrismaService,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig | null,
    @Optional() @Inject(SignalExecutorService) private readonly executor?: Pick<SignalExecutorService, 'place'> | null,
    @Optional() @Inject(SIGNAL_QUOTES) private readonly quotes?: QuotesLike | null,
    @Optional() @Inject(SETUP_WATCH_MARKET) private readonly market?: Pick<DeskMarket, 'underlyingRef' | 'ltps'> | null,
    @Optional() @Inject(OWNER_ORDERS) private readonly owner?: OwnerOrdersPort | null,
    @Optional() @Inject(DESK_OPTION_DELTA) private readonly deltas?: DeskOptionDelta | null,
    @Optional() @Inject(PLAN_ADD_ENV) env?: Env | null,
  ) {
    // No config wired → env-less defaults: TRADE_PLAN_ADD off, nothing runs.
    this.cfg = cfg ?? parseTradePlansConfig({});
    this.env = env ?? process.env;
    this.traderCfg = parseSignalTraderConfig(this.env);
  }

  async add(planId: string, now: Date, cause: 'WAIT_MET' | 'AGENT'): Promise<AddResult> {
    if (this.cfg.add === 'off') {
      const detail = 'ADD_OFF: TRADE_PLAN_ADD is off';
      // TRADE_PLANS off: no read, no write (today's app). Plans on: only the pending ADD is cleared.
      if (this.cfg.mode !== 'off') await this.clearPending(planId, now, detail);
      return out('REFUSED', detail);
    }
    if (this.running.has(planId)) return out('REFUSED', 'BUSY: an ADD on this plan is already running');
    this.running.add(planId);
    try {
      return await this.run(planId, now, cause === 'AGENT' ? 'AGENT' : 'WAIT_MET');
    } catch (err) {
      this.logger.error(`[trade-plans] ADD ${planId} failed: ${errText(err)}`);
      await this.clearPending(planId, now, `ADD_FAILED: ${errText(err)}`);
      return out('FAILED', `INTERNAL: ${errText(err)}`);
    } finally {
      this.running.delete(planId);
    }
  }

  private async run(planId: string, now: Date, cause: 'WAIT_MET' | 'AGENT'): Promise<AddResult> {
    const refuse = (limit: string, detail: string) => this.refuse(planId, now, limit, detail);
    const plan = await this.repo.byId(planId);
    if (!plan) return out('REFUSED', 'NOT_FOUND: no such plan');
    if (plan.status !== 'IN_TRADE') return refuse('WRONG_STATUS', `plan is ${plan.status} (ADD needs IN_TRADE)`);
    const addRule = plan.body?.add;
    if (!addRule?.allowed) return refuse('ADD_NOT_ALLOWED', 'the plan does not allow adding (body.add.allowed false)');
    const barTs = lastClosedBarTs(now);

    // ---- the contract: the open lots' own, never a new strike ----
    const c = plan.body?.contract ?? null;
    if (!c?.exchange || !c?.token || !(fin(c.lotSize) && c.lotSize >= 1)) return refuse('NO_CONTRACT', 'the plan has no contract (or no lot size)');
    let legs: PlanLegRow[];
    try {
      legs = await this.repo.openLegs(plan.id);
    } catch (err) {
      return refuse('UNKNOWN_INPUT', `LEGS_UNKNOWN: ${errText(err)}`);
    }
    if (legs.length === 0) return refuse('UNKNOWN_INPUT', 'NO_LEGS: no open leg to add to (entry unknown)');
    const other = legs.find((l) => keyOf(l) !== keyOf(c));
    if (other) return refuse('CONTRACT_MISMATCH', `open leg ${other.tradingsymbol} is not the plan contract ${c.tradingsymbol} — no add on another contract`);

    // ---- lots: open legs + in-flight + filled-unbound, never only plan.lotsOpen ----
    const lots = await this.committedLots(plan);
    if (!lots) return refuse('UNKNOWN_INPUT', 'LOTS_UNKNOWN: plan orders / legs could not be counted');
    const committed = lots.held + lots.inFlight + lots.unbound;
    const caps = [this.cfg.maxLots, plan.lotsMax, addRule.maxLots, PLAN_ADD_LOTS_CAP].filter((v) => fin(v) && v > 0);
    const maxLots = Math.min(...caps, PLAN_ADD_LOTS_CAP);
    if (committed + 1 > maxLots) return refuse('ADD_LOTS_MAX', `${committed} lot(s) committed (${lots.note}) + 1 > ${maxLots}`);
    if (committed < 1) return refuse('NO_POSITION', `no open lot to add to (${lots.note})`);
    if (lots.inFlight + lots.unbound > 0) return refuse('IN_FLIGHT', `a plan order is still working / unbound (${lots.note})`);

    // ---- the stop ----
    const sl = plan.currentSl;
    if (!fin(sl) || !(sl > 0)) return refuse('ADD_SL_NOT_AT_ENTRY', 'the plan has no underlying stop');

    // ---- owner wins: a resting order on the contract (unknown = resting), paper included ----
    let resting: boolean | null = null;
    try {
      resting = this.owner ? await this.owner.restingOn(plan.userId, c.exchange, c.token) : null;
    } catch {
      resting = null;
    }
    if (ownerBlocks('ADD', resting)) {
      return refuse('OWNER_RESTING_ORDER', resting === null ? `owner order book unreadable for ${c.tradingsymbol} (unknown = resting)` : `the owner has a resting order on ${c.tradingsymbol} (owner wins)`);
    }

    // ---- market reads ----
    const spot = await this.underlyingNow(plan, now);
    if (spot === null) return refuse('UNKNOWN_INPUT', `NO_PRICE: no fresh price for ${plan.underlying}`);
    const long = plan.direction === 'LONG';
    if (!(long ? sl < spot : sl > spot)) return refuse('STOP_PASSED', `${plan.underlying} ${spot} is already past the ${plan.direction} stop ${sl}`);
    const premium = await this.ltp(plan.userId, c);
    if (premium === null) return refuse('UNKNOWN_INPUT', `NO_PRICE: no fresh LTP for ${c.tradingsymbol}`);

    // ---- profit:risk of the new lot ≥ body.add.minProfitRisk ----
    if (!(fin(addRule.minProfitRisk) && addRule.minProfitRisk > 0)) return refuse('UNKNOWN_INPUT', `ADD_PROFIT_RISK: minProfitRisk ${addRule.minProfitRisk} unusable`);
    const ahead = (plan.currentTargets ?? []).filter((t) => fin(t) && (long ? t > spot : t < spot));
    const target = ahead.length ? (long ? Math.min(...ahead) : Math.max(...ahead)) : null;
    const pr = target === null ? null : profitRisk(plan.direction, spot, sl, target);
    if (pr === null) return refuse('ADD_PROFIT_RISK', `no target ahead of ${plan.underlying} ${spot} — profit:risk unknown`);
    if (pr < addRule.minProfitRisk) return refuse('ADD_PROFIT_RISK_LOW', `profit:risk ${pr} (${spot} → ${target} vs SL ${sl}) < ${addRule.minProfitRisk}`);

    // ---- the new lot's ₹ risk and the combined worst case ----
    const vf = contractValueFactor(c.exchange, c.tradingsymbol);
    const side = c.kind === 'FUT' ? 'BUY_FUT' : c.kind === 'CE' ? 'BUY_CE' : 'BUY_PE';
    const delta = (await this.deltaFor(plan, c, now)) ?? defaultDelta(side, 'ATM');
    const risk = estimatePremiumLoss({ side, strikePolicy: 'ATM', underlyingEntry: spot, underlyingStop: sl, lotQty: c.lotSize, valueFactor: vf, delta, spread: estimateSpread(premium, c.tick) });
    const risk2 = addRisk({
      direction: plan.direction,
      // qty normalised to units of this contract (a leg's qty may be in the order's own unit).
      legs: legs.map((l) => ({ lots: l.lots, qty: (fin(l.lots) && l.lots > 0 ? l.lots : 1) * c.lotSize, underlyingEntry: fin(l.underlyingPrice) ? l.underlyingPrice : Number.NaN, premiumEntry: l.price })),
      currentSl: sl,
      originalSl: plan.body?.sl?.underlying ?? null,
      newLot: { qty: c.lotSize, underlyingEntry: spot, premiumEntry: premium, delta },
      valueFactor: vf,
    });
    // The hard rule first (the gate checks it again): the open lots must be risk-free before anything else is weighed.
    if (!risk2.slAtOrBeyondEntry) {
      return refuse('ADD_SL_NOT_AT_ENTRY', `${plan.direction} SL ${sl} vs average entry ${fin(risk2.avgEntryUnderlying) ? r2(risk2.avgEntryUnderlying) : 'unknown'} — the open lots are not risk-free`);
    }

    // ---- the order gate's own limits on the same facts (paper obeys them too) ----
    let facts: PlanGateFacts | null = null;
    try {
      facts = await this.repo.facts(plan.id, plan.userId, now);
    } catch (err) {
      return refuse('UNKNOWN_INPUT', `PLAN_FACTS_UNKNOWN: ${errText(err)}`);
    }
    if (!facts) return refuse('PLAN_MISSING', 'plan facts unreadable');
    const nn = (v: number) => (fin(v) ? v : null);
    const gate = evaluateOrderGate(
      {
        source: 'plan',
        intent: 'ADD',
        exchange: c.exchange,
        underlying: plan.underlying,
        at: now,
        minutesToClose: minutesToClose(c.exchange, now),
        riskRupees: fin(risk) ? risk : null,
        riskCap: this.cfg.riskRupees,
        lots: 1,
        // The desk guard guards real money: a live order meets the real guard inside place(); a paper leg is not blocked by it.
        guard: { blocked: false, reasons: [] },
        plan: {
          ...facts,
          lotsOpen: committed,
          lotsMax: Math.min(fin(facts.lotsMax) ? facts.lotsMax : maxLots, maxLots),
          currentSlUnderlying: sl,
          avgEntryUnderlying: nn(risk2.avgEntryUnderlying),
          worstCaseRupeesAfter: nn(risk2.worstCaseRupeesAfter),
          firstLotRiskRupees: nn(risk2.firstLotRiskRupees),
          ownerRestingOrder: resting,
        },
      },
      {
        maxLots,
        reentriesPerPlan: this.cfg.reentriesPerPlan,
        reentriesPerDay: this.cfg.reentriesPerDay,
        reentryLossStop: this.cfg.reentryLossStop,
        noEntryLastMin: this.cfg.noEntryLastMin,
        fnoStockCutoffIst: this.cfg.fnoStockCutoffIst,
      },
    );
    if (!gate.ok) return refuse(gate.limit, gate.detail);

    const ready: Ready = { plan, contract: { ...c }, premium, spot, sl, risk, risk2, pr, barTs, cause };
    const live = this.cfg.add === 'on' && this.cfg.mode === 'on' && plan.mode === 'live';
    return live ? this.placeLive(ready, now) : this.paperLeg(ready, now);
  }

  // ---- paper ----

  /** A PAPER ADD leg at the contract LTP: lotsOpen + 1 and the pending ADD cleared (version-locked), then the leg. */
  private async paperLeg(r: Ready, now: Date): Promise<AddResult> {
    const { plan, contract: c, premium } = r;
    const qty = c.lotSize;
    const what = `${c.tradingsymbol} x${qty} @ ${premium} (${plan.underlying} ${r.spot}, SL ${r.sl}, 1-lot risk ₹${r.risk}, worst case after ₹${r.risk2.worstCaseRupeesAfter} ≤ first lot ₹${r.risk2.firstLotRiskRupees}, profit:risk ${r.pr})`;
    // A plan on a real broker position (mode shadow / live) keeps lotsOpen = the broker's lots (the adoption sweep sets
    // ledger = broker): its paper lot lives in the PAPER leg only (still counted by committedLots, closed by the
    // actuator's paper close). Only a paper plan's lotsOpen grows.
    const bump = plan.mode === 'paper' ? 1 : 0;
    let wrote = false;
    const written = await landPlanFact(this.repo, plan.id, (p) => {
      wrote = false;
      // Another writer moved the plan (an exit, a fill, another add): do not book on top of it.
      if (p.status !== 'IN_TRADE' || p.lotsOpen !== plan.lotsOpen) return null;
      wrote = true;
      return {
        patch: { ...(bump ? { lotsOpen: p.lotsOpen + bump } : {}), body: { ...p.body, pendingAdd: null } as AddPendingBody },
        events: [
          this.event(now, r.barTs, 'LEG', { kind: 'ADD', mode: 'PAPER', tradingsymbol: c.tradingsymbol, exchange: c.exchange, token: c.token, lots: 1, qty, price: premium, underlyingPrice: r.spot, underlyingSl: r.sl, riskRupees: r.risk, worstCaseRupeesAfter: r.risk2.worstCaseRupeesAfter, firstLotRiskRupees: r.risk2.firstLotRiskRupees, profitRisk: r.pr, addCause: r.cause }),
          this.event(now, r.barTs, 'STATUS', { from: p.status, to: p.status, cause: 'ADD_FILLED', mode: 'PAPER', pendingAdd: pendingAddOf(p), lotsOpen: p.lotsOpen + bump, paperLots: 1 }),
        ],
      };
    });
    if (!written || !wrote) return this.refuse(plan.id, now, 'PLAN_MOVED', 'the plan changed under the ADD (exited, filled or added) — no paper leg');
    try {
      await this.repo.addLeg({
        planId: plan.id,
        kind: 'ADD',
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
        decidedBy: r.cause === 'AGENT' ? 'trade-agent' : 'code',
      });
    } catch (err) {
      // No leg: the plan must not claim the lot.
      await landPlanFact(this.repo, plan.id, (p) =>
        p.status === 'IN_TRADE' && p.lotsOpen === plan.lotsOpen + bump
          ? { patch: bump ? { lotsOpen: plan.lotsOpen } : {}, events: [this.event(now, r.barTs, 'STATUS', { from: p.status, to: p.status, cause: 'ADD_PAPER_LEG_FAILED', detail: errText(err).slice(0, 300) })] }
          : null,
      ).catch(() => undefined);
      return out('FAILED', `PAPER_LEG_FAILED: ${errText(err)}`);
    }
    this.logger.warn(`[trade-plans] ${plan.id} PAPER ADD 1×${what}`);
    const lotsNote = bump ? `lots ${plan.lotsOpen} → ${plan.lotsOpen + 1}` : `paper lot on a ${plan.mode} plan: lotsOpen stays ${plan.lotsOpen} (the broker's), the PAPER leg holds the lot`;
    return out('DONE', `paper ADD 1 lot ${what}; ${lotsNote}`);
  }

  // ---- live ----

  private async placeLive(r: Ready, now: Date): Promise<AddResult> {
    const { plan, contract: c } = r;
    const refuse = (limit: string, detail: string) => this.refuse(plan.id, now, limit, detail);
    if (!this.executor) return refuse('UNKNOWN_INPUT', 'NO_EXECUTOR: the live order path is not wired');
    const enf = slEnforceability(this.env, plan.userId, c.exchange, c.tradingsymbol);
    if (!enf.ok) return refuse('SL_NOT_ENFORCEABLE', enf.detail);

    const entry = this.entryPlan(r);
    const slOnRiskSide = entry.side === 'BUY' ? entry.sl < entry.limitPrice : entry.sl > entry.limitPrice;
    if (!(entry.sl > 0) || !slOnRiskSide || !(entry.riskRupees > 0)) {
      return refuse('UNKNOWN_INPUT', `ZERO_RISK_SL: premium SL ${entry.sl} vs LIMIT ${entry.limitPrice} (${entry.side})`);
    }
    if (entry.riskRupees > this.cfg.riskRupees) return refuse('RISK_PER_ORDER', `order risk ₹${entry.riskRupees} > ₹${this.cfg.riskRupees} — no lot shrink`);
    const decisionId = `plan-add:${plan.id}:${r.barTs}`;
    const what = `plan ${plan.id} ADD ${plan.direction} ${plan.underlying}: LIMIT ${entry.side} ${c.tradingsymbol} x${entry.qty} (1 lot) @ ${entry.limitPrice}, risk ₹${entry.riskRupees}; plan SL ${r.sl} kept`;

    let placed: PlaceResult;
    try {
      placed = await this.executor.place({
        decisionId,
        ownerUserId: plan.userId,
        plan: entry,
        product: this.traderCfg.product,
        qtyUnit: enf.qtyUnit,
        channel: PLAN_ADD_CHANNEL,
        signalSummary: what,
        fillWaitSec: this.traderCfg.fillWaitSec,
        source: 'plan',
        planId: plan.id,
        intent: 'ADD',
        underlying: plan.underlying,
        underlyingPrice: r.spot,
        // A rejection found later in the book: the ADD will not happen, so its pending lock is released (never paper-traded).
        onRejected: async (reason: string) => {
          await this.store.resolvePendingAdd(plan.id, 'REJECTED', new Date(), 'code', `ADD order ${decisionId} rejected: ${reason}`.slice(0, 300));
        },
      });
    } catch (err) {
      // The order state is not known (it may have been sent): the pending ADD stays locked (fail closed).
      const detail = `executor error — order state unknown, check the broker: ${errText(err)}`;
      this.logger.error(`[trade-plans] ${plan.id} ADD ${detail}`);
      await this.note(plan, now, r.barTs, { cause: 'ADD_ORDER_UNKNOWN', decisionId, detail: detail.slice(0, 300) });
      return out('UNCERTAIN', detail);
    }

    switch (placed.kind) {
      case 'PLACED':
        await this.note(plan, now, r.barTs, { cause: 'ADD_ORDER', decisionId, orderRowId: placed.orderRowId, limitPrice: entry.limitPrice, riskRupees: entry.riskRupees });
        this.logger.warn(`[trade-plans] ${what} — order ${placed.brokerOrderId} (row ${placed.orderRowId})`);
        return out('DONE', `live: placed ${what} (order ${placed.brokerOrderId}, row ${placed.orderRowId})`);
      case 'UNCERTAIN':
        await this.note(plan, now, r.barTs, { cause: 'ADD_ORDER_UNCERTAIN', decisionId, orderRowId: placed.orderRowId, detail: placed.reason.slice(0, 300) });
        return out('UNCERTAIN', `live: UNCERTAIN ${what} — the order MAY exist, check the broker (${placed.reason})`);
      case 'DUPLICATE':
        return out('DUPLICATE', `this bar's ADD ${decisionId} already has an order — nothing sent`);
      default: {
        const p = placed as Extract<PlaceResult, { reason: string }>;
        const detail = `${p.kind}: ${String(p.reason ?? '')}`;
        await this.clearPending(plan.id, now, `ADD order ${decisionId} ${detail}`);
        return out(p.kind === 'BLOCKED' ? 'BLOCKED' : p.kind === 'REJECTED' ? 'REJECTED' : 'FAILED', `live ${detail}`);
      }
    }
  }

  /** The 1-lot LIMIT order (the re-entry's rule): premium SL at the plan's 1-lot risk, LIMIT inside the tolerance band. */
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
      engineSl: { method: 'plan-underlying-sl', detail: `plan ${r.plan.id} ADD: ${r.plan.underlying} SL ${r.sl} from ${r.spot} → premium ${sl} (1-lot est. ₹${r.risk})` },
    };
  }

  // ---- refusals / notes ----

  private async refuse(planId: string, now: Date, limit: string, detail: string): Promise<AddResult> {
    const text = `${limit}: ${detail}`;
    await this.clearPending(planId, now, text);
    this.logger.log(`[trade-plans] ${planId} ADD refused ${text}`);
    return out('REFUSED', text);
  }

  /** The ADD will not happen: release the plan's pending ADD (no pending → nothing written). Never throws. */
  private async clearPending(planId: string, now: Date, detail: string): Promise<void> {
    try {
      const r = await this.store.resolvePendingAdd(planId, 'REJECTED', now, 'code', detail.slice(0, 300));
      if (!r.ok && r.reason !== 'NOT_FOUND' && r.reason !== 'TERMINAL') this.logger.warn(`[trade-plans] ${planId} pending ADD not cleared (${r.reason}): stays locked (fail closed)`);
    } catch (err) {
      this.logger.warn(`[trade-plans] ${planId} clearing the pending ADD failed: ${errText(err)} (stays locked: fail closed)`);
    }
  }

  private async note(plan: TradePlanRow, now: Date, barTs: number, payload: Record<string, unknown>): Promise<void> {
    await this.repo
      .appendEvent({ ...this.event(now, barTs, 'STATUS', { from: plan.status, to: plan.status, ...payload }), planId: plan.id, version: plan.version })
      .catch((err: unknown) => this.logger.warn(`[trade-plans] ${plan.id} ADD event not written: ${errText(err)}`));
  }

  private event(at: Date, barTs: number, kind: NewPlanEvent['kind'], payload: Record<string, unknown>): Omit<NewPlanEvent, 'planId' | 'version'> {
    return { at, actor: 'code', kind, payload, barTs };
  }

  // ---- reads ----

  /** Lots the plan holds or has in flight (the actuator / re-entry count). null = could not count (refused). */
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
}
