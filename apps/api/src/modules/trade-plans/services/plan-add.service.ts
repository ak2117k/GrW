import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { contractValueFactor } from '@td/shared';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { SETUP_WATCH_MARKET } from '../../ai-setups/services/setup-watch.service';
import { estimatePremiumLoss, estimateSpread } from '../../desk-manager/domain/premium-risk';
import { DESK_OPTION_DELTA, type DeskMarket, type DeskOptionDelta, type DeskRef } from '../../desk-manager/services/desk-actions.ports';
import { parseMasterExpiry } from '../../market-data/services/master-contract';
import { findOrderByTag } from '../../sentinel-executor/domain/exit-order';
import { OwnerBrokerSessionProvider } from '../../sentinel-executor/services/owner-broker-session.provider';
import { slEnforceability } from '../../signal-trader/domain/execution';
import { ceilToTick, floorToTick, marketableLimit, riskValueFactor, type EntryPlan } from '../../signal-trader/domain/gate';
import { evaluateOrderGate } from '../../signal-trader/domain/order-gate';
import { parseSignalTraderConfig, type SignalTraderConfig } from '../../signal-trader/domain/signal-trader.config';
import { SignalExecutorService, type PlaceResult } from '../../signal-trader/services/signal-executor.service';
import { SIGNAL_QUOTES, type QuotesLike } from '../../signal-trader/services/signal-trader.service';
import { minutesToClose } from '../../trade-sentinel/market-sessions';
import { answeredPositions } from '../../trade-tracker/services/trade-tracker.service';
import { addRisk, type AddRiskResult } from '../domain/add-risk';
import { ownerBlocks } from '../domain/owner-rules';
import { PLAN_ADD_LOTS_CAP } from '../domain/plan-agent-validate';
import { pendingAddOf } from '../domain/plan-transitions';
import { BAR_MS, type NewPlanEvent, type PlanBody, type PlanContract, type PlanGateFacts, type TradePlanRow } from '../domain/plan.types';
import { profitRisk } from '../domain/structure';
import { countCommittedLots, hasFill, type CommittedLots } from '../repositories/committed-lots';
import { TradePlanRepository, type PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { OWNER_ORDERS, TRADE_PLANS_CONFIG, type OwnerOrdersPort, type PlanAddPort } from '../trade-plans.tokens';
import { landPlanFact } from './plan-handoff.service';
import { PlanStore } from './plan-store.service';

/** Optional env override (specs); default process.env. Read for the SL-enforceability and signal-trader settings. */
export const PLAN_ADD_ENV = Symbol('PLAN_ADD_ENV');
/** signal_orders.channel of a plan ADD order. */
export const PLAN_ADD_CHANNEL = 'trade-plan';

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
const IST_MS = 330 * 60_000;
/** IST calendar date of an instant. */
const istDate = (ms: number) => new Date(ms + IST_MS).toISOString().slice(0, 10);
/** Open ts of the last CLOSED 15m bar at `now`. */
const lastClosedBarTs = (now: Date) => Math.floor(now.getTime() / BAR_MS) * BAR_MS - BAR_MS;

/** +1 = the position is long the contract's price (bought CE / PE, LONG future), −1 = SHORT future; null = mismatch. */
export function premiumSideOf(direction: TradePlanRow['direction'], kind: PlanContract['kind']): 1 | -1 | null {
  if (kind === 'FUT') return direction === 'LONG' ? 1 : direction === 'SHORT' ? -1 : null;
  if (kind === 'CE') return direction === 'LONG' ? 1 : null;
  if (kind === 'PE') return direction === 'SHORT' ? 1 : null;
  return null;
}

type Lots = CommittedLots;

/** Everything the paper leg / the live order needs, read once. */
interface Ready {
  plan: TradePlanRow;
  contract: PlanContract;
  premium: number;
  spot: number;
  sl: number;
  /** Estimated 1-lot ₹ risk of the new lot at the plan's SL (spread included). */
  risk: number;
  risk2: AddRiskResult;
  /** The first lot's ₹ risk, one lot (the cap). */
  first: number;
  /** Lots the plan holds now (open legs / lotsOpen). */
  held: number;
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
 *   plan IN_TRADE with body.add.allowed; contract kind matches the direction (LONG ↔ CE / FUT, SHORT ↔ PE / FUT); the
 *   open legs all on body.contract (no new strike for an add); never an option expiring today (expiry unknown refuses).
 *   lots: open legs + in-flight plan orders + filled-but-unbound orders, + 1 ≤ min(cfg, plan, body.add, 2) whole lots;
 *   an order still working / unbound refuses (the legs are not settled).
 *   the owner's resting order on the contract (or an unreadable book) refuses — in paper too.
 *   profit:risk of the new lot (underlying now → nearest target ahead vs → SL) ≥ body.add.minProfitRisk (no target = refused).
 *   delta: DESK_OPTION_DELTA's answer, else 1.0 (unknown = the conservative largest per-point loss).
 *   addRisk(): SL on the open lots AT OR BEYOND the average entry on the underlying AND in premium terms; the first lot's
 *   ₹ risk is REAL (its entry order: |fill − SL| × qty × factor ÷ lots) or, for a leg with no order, its original-SL
 *   estimate — unknown → ADD_WORST_CASE_UNKNOWN; new-lot risk + max(0, open-lots loss) ≤ that cap (ADD_WORST_CASE).
 *   Then the order gate's pure evaluator (₹2,000 per order, the venue's last 30 minutes, the F&O-stock cutoff).
 *
 *   PAPER (TRADE_PLAN_ADD=paper, TRADE_PLANS≠on, or a non-live plan): the PAPER ADD leg first, then (version-locked) the
 *   pending ADD cleared and — a paper plan only — lotsOpen + 1 (a shadow / live plan's lotsOpen stays the broker's: the
 *   adoption sweep sets ledger = broker; the PAPER leg holds the lot). A lost plan write closes the leg flat. SL /
 *   targets are never touched.
 *   LIVE (TRADE_PLAN_ADD=on, TRADE_PLANS=on, plan mode live): the order's own risk (spread / buffer included) re-checked
 *   against the cap; the stop ARMED (the tracker's ARMED UNDERLYING trigger at / tighter than currentSl, else
 *   SL_NOT_ARMED); the broker's net position on the contract must equal the plan's held lots × lot size with the
 *   plan's sign (unreadable → OWNER_POSITION_UNKNOWN); then SignalExecutorService.place({ source 'plan', intent 'ADD',
 *   decisionId 'plan-add:<planId>:<barTs>', 1-lot LIMIT }) — the order gate, desk guard, kill switch and
 *   LIVE_TRADING_ENABLED stay in front of it. The fill lands through the hand-off (ADD leg, lotsOpen + lots, SL / thesis
 *   kept, pending ADD FILLED). Exits close the whole net position (a live BOOK of N lots is not supported in M1).
 *
 * The pending ADD is released on every refusal / BLOCKED / REJECTED / FAILED, on a later book rejection (onRejected) and
 * on an unfilled end (onUnfilled: cancelled / unresolved). UNCERTAIN / an executor throw / DUPLICATE keep it locked (it
 * may fill); sweepPendingAdds (scheduler pass + boot recovery) settles whatever is left. Never throws.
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
    @Optional() @Inject(SETUP_WATCH_MARKET) private readonly market?: Pick<DeskMarket, 'master' | 'underlyingRef' | 'ltps'> | null,
    @Optional() @Inject(OWNER_ORDERS) private readonly owner?: OwnerOrdersPort | null,
    @Optional() @Inject(DESK_OPTION_DELTA) private readonly deltas?: DeskOptionDelta | null,
    @Optional() @Inject(PLAN_ADD_ENV) env?: Env | null,
    // The owner's BORROWED broker session: the live add's net-position check (never a second login).
    @Optional() @Inject(OwnerBrokerSessionProvider) private readonly sessions?: Pick<OwnerBrokerSessionProvider, 'withOwnerSession'> | null,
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

    // ---- the contract: the open lots' own, never a new strike; kind matches the direction ----
    const c = plan.body?.contract ?? null;
    if (!c?.exchange || !c?.token || !(fin(c.lotSize) && c.lotSize >= 1)) return refuse('NO_CONTRACT', 'the plan has no contract (or no lot size)');
    const pside = premiumSideOf(plan.direction, c.kind);
    if (pside === null) return refuse('CONTRACT_DIRECTION', `${plan.direction} plan on a ${c.kind} contract (LONG ↔ CE / FUT, SHORT ↔ PE / FUT)`);
    let legs: PlanLegRow[];
    try {
      legs = await this.repo.openLegs(plan.id);
    } catch (err) {
      return refuse('UNKNOWN_INPUT', `LEGS_UNKNOWN: ${errText(err)}`);
    }
    if (legs.length === 0) return refuse('UNKNOWN_INPUT', 'NO_LEGS: no open leg to add to (entry unknown)');
    const other = legs.find((l) => keyOf(l) !== keyOf(c));
    if (other) return refuse('CONTRACT_MISMATCH', `open leg ${other.tradingsymbol} is not the plan contract ${c.tradingsymbol} — no add on another contract`);
    if (c.kind !== 'FUT') {
      const exp = await this.expiryOf(c);
      if (exp === null) return refuse('EXPIRY_UNKNOWN', `${c.tradingsymbol}: expiry unknown — no add`);
      if (exp <= istDate(now.getTime())) return refuse('EXPIRY_DAY', `${c.tradingsymbol} expires ${exp} — no add on an option expiring today`);
    }

    // ---- lots: open legs + in-flight + filled-unbound, never only plan.lotsOpen ----
    const lots = await this.committedLots(plan);
    if (!lots) return refuse('UNKNOWN_INPUT', 'LOTS_UNKNOWN: plan orders / legs could not be counted');
    const committed = lots.held + lots.inFlight + lots.unbound;
    const caps = [this.cfg.maxLots, plan.lotsMax, addRule.maxLots].filter((v) => fin(v) && v > 0);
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

    // ---- the new lot's ₹ risk, the open lots and the first lot's real risk ----
    const vf = contractValueFactor(c.exchange, c.tradingsymbol);
    const side = c.kind === 'FUT' ? 'BUY_FUT' : c.kind === 'CE' ? 'BUY_CE' : 'BUY_PE';
    // Final-fix item 4: an unknown delta (DESK_OPTION_DELTA unbound / no answer) is 1.0 for an ADD — the largest per-point
    // loss a bought option can have — for the ₹ risk, the premium-SL check and the worst case ≤ first lot (conservative).
    const delta = (await this.deltaFor(plan, c, now)) ?? 1;
    const risk = estimatePremiumLoss({ side, strikePolicy: 'ATM', underlyingEntry: spot, underlyingStop: sl, lotQty: c.lotSize, valueFactor: vf, delta, spread: estimateSpread(premium, c.tick) });
    const realFirst = await this.firstLotOrderRisk(legs[0], c);
    if (realFirst === 'UNKNOWN') return refuse('ADD_WORST_CASE_UNKNOWN', `the first lot's entry order ${legs[0].signalOrderId} has no readable ₹ risk`);
    const risk2 = addRisk({
      direction: plan.direction,
      // qty normalised to units of this contract (a leg's qty may be in the order's own unit).
      legs: legs.map((l) => ({ lots: l.lots, qty: (fin(l.lots) && l.lots > 0 ? l.lots : 1) * c.lotSize, underlyingEntry: fin(l.underlyingPrice) ? l.underlyingPrice : Number.NaN, premiumEntry: l.price })),
      currentSl: sl,
      originalSl: plan.body?.sl?.underlying ?? null,
      firstLotRiskRupees: realFirst,
      premiumSide: pside,
      newLot: { qty: c.lotSize, underlyingEntry: spot, premiumEntry: premium, delta },
      valueFactor: vf,
    });
    // The hard rules first (the gate checks the underlying ones again): the open lots must be risk-free before anything else.
    if (!risk2.slAtOrBeyondEntry) {
      return refuse('ADD_SL_NOT_AT_ENTRY', `${plan.direction} SL ${sl} vs average entry ${fin(risk2.avgEntryUnderlying) ? r2(risk2.avgEntryUnderlying) : 'unknown'} — the open lots are not risk-free`);
    }
    if (!risk2.premiumSlAtOrBeyondEntry) {
      return refuse('ADD_PREMIUM_NOT_AT_ENTRY', `${c.tradingsymbol} at the SL ≈ ${fin(risk2.premiumAtSl) ? risk2.premiumAtSl : 'unknown'} vs premium entry ${fin(risk2.avgEntryPremium) ? risk2.avgEntryPremium : 'unknown'} — not risk-free in premium terms`);
    }
    const first = risk2.firstLotRiskRupees;
    if (!fin(first) || !(first > 0)) {
      return refuse('ADD_WORST_CASE_UNKNOWN', `the first lot's original risk is unknown (no entry order, original SL ${plan.body?.sl?.underlying ?? 'unknown'} not on the risk side of its entry)`);
    }
    const openLoss = fin(risk2.openLotsLossRupees) ? Math.max(0, risk2.openLotsLossRupees) : Number.NaN;
    const worst = r2(Math.max(fin(risk2.worstCaseRupeesAfter) ? risk2.worstCaseRupeesAfter : Number.NaN, risk + openLoss));
    if (!fin(worst)) return refuse('ADD_WORST_CASE_UNKNOWN', 'the worst case after the add is unknown');
    if (worst > first) return refuse('ADD_WORST_CASE', `worst case after the add ₹${worst} > the first lot's risk ₹${first}`);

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
          worstCaseRupeesAfter: worst,
          firstLotRiskRupees: first,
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

    const ready: Ready = { plan, contract: { ...c }, premium, spot, sl, risk, risk2, first, held: lots.held, pr, barTs, cause };
    const live = this.cfg.add === 'on' && this.cfg.mode === 'on' && plan.mode === 'live';
    return live ? this.placeLive(ready, now) : this.paperLeg(ready, now);
  }

  // ---- paper ----

  /**
   * The PAPER ADD leg FIRST, then (version-locked) the pending ADD cleared and — a paper plan only — lotsOpen + 1. A
   * crash between the two leaves an open paper leg (counted, closed on exit: fail closed); a lost plan write closes the
   * leg flat at once.
   */
  private async paperLeg(r: Ready, now: Date): Promise<AddResult> {
    const { plan, contract: c, premium } = r;
    const qty = c.lotSize;
    const what = `${c.tradingsymbol} x${qty} @ ${premium} (${plan.underlying} ${r.spot}, SL ${r.sl}, 1-lot risk ₹${r.risk}, first lot ₹${r.first}, profit:risk ${r.pr})`;
    // A plan on a real broker position (mode shadow / live) keeps lotsOpen = the broker's lots (the adoption sweep sets
    // ledger = broker): its paper lot lives in the PAPER leg only. Only a paper plan's lotsOpen grows.
    const bump = plan.mode === 'paper' ? 1 : 0;
    let legId: string;
    try {
      legId = await this.repo.addLeg({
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
      await this.clearPending(plan.id, now, `PAPER_LEG_FAILED: ${errText(err)}`);
      return out('FAILED', `PAPER_LEG_FAILED: ${errText(err)}`);
    }
    let wrote = false;
    const written = await landPlanFact(this.repo, plan.id, (p) => {
      wrote = false;
      // Another writer moved the plan (an exit, a fill, another add): do not book on top of it.
      if (p.status !== 'IN_TRADE' || p.lotsOpen !== plan.lotsOpen) return null;
      wrote = true;
      return {
        patch: { ...(bump ? { lotsOpen: p.lotsOpen + bump } : {}), body: { ...p.body, pendingAdd: null } as AddPendingBody },
        events: [
          this.event(now, r.barTs, 'LEG', { kind: 'ADD', mode: 'PAPER', legId, tradingsymbol: c.tradingsymbol, exchange: c.exchange, token: c.token, lots: 1, qty, price: premium, underlyingPrice: r.spot, underlyingSl: r.sl, riskRupees: r.risk, firstLotRiskRupees: r.first, premiumAtSl: r.risk2.premiumAtSl, profitRisk: r.pr, addCause: r.cause }),
          this.event(now, r.barTs, 'STATUS', { from: p.status, to: p.status, cause: 'ADD_FILLED', mode: 'PAPER', pendingAdd: pendingAddOf(p), lotsOpen: p.lotsOpen + bump, paperLots: 1 }),
        ],
      };
    }).catch(() => null);
    if (!written || !wrote) {
      await this.repo.closeLeg(legId, { closedAt: now, exitPrice: premium, pnl: 0, charges: 0 }).catch((err: unknown) =>
        this.logger.error(`[trade-plans] ${plan.id} paper ADD leg ${legId} could not be closed after a lost plan write: ${errText(err)}`),
      );
      return this.refuse(plan.id, now, 'PLAN_MOVED', 'the plan changed under the ADD (exited, filled or added) — paper leg closed flat');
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
    // The REAL order risk (LIMIT buffer, tick rounding, spread) + the open lots' loss at the SL, against the first lot's risk.
    const openLoss = Math.max(0, r.risk2.openLotsLossRupees);
    if (!fin(openLoss)) return refuse('ADD_WORST_CASE_UNKNOWN', 'the open lots loss at the SL is unknown');
    const worst = r2(entry.riskRupees + openLoss);
    if (worst > r.first) return refuse('ADD_WORST_CASE', `order risk ₹${entry.riskRupees} + open lots ₹${r2(openLoss)} = ₹${worst} > the first lot's risk ₹${r.first}`);

    // Final-fix item 3: the SL on the open lots must be ARMED before a live ADD — the tracker's newest ARMED UNDERLYING
    // trigger at or tighter than plan.currentSl (plan-look's armed-trigger read). None / looser / unreadable → refused.
    const armed = await this.slArmed(plan, r.sl);
    if (armed !== true) return refuse('SL_NOT_ARMED', `${plan.direction} SL ${r.sl}: ${armed}`);

    // The broker's net position on the contract must be exactly the plan's held lots (an owner trade on it → no add).
    const want = (premiumSideOf(plan.direction, c.kind) ?? 1) * r.held * c.lotSize;
    const net = await this.brokerNet(plan.userId, c);
    if (net === null) return refuse('OWNER_POSITION_UNKNOWN', `broker positions unreadable for ${c.tradingsymbol} — no live add`);
    if (net !== want) return refuse('OWNER_POSITION_MISMATCH', `broker net ${net} on ${c.tradingsymbol} ≠ the plan's ${r.held} lot(s) × ${c.lotSize} (${want})`);

    const decisionId = `plan-add:${plan.id}:${r.barTs}`;
    const what = `plan ${plan.id} ADD ${plan.direction} ${plan.underlying}: LIMIT ${entry.side} ${c.tradingsymbol} x${entry.qty} (1 lot) @ ${entry.limitPrice}, risk ₹${entry.riskRupees}; plan SL ${r.sl} kept`;
    const release = (why: string) => async (reason: string) => {
      await this.store.resolvePendingAdd(plan.id, 'REJECTED', new Date(), 'code', `ADD order ${decisionId} ${why}: ${reason}`.slice(0, 300));
    };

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
        // The ADD will not happen: its pending lock is released (never paper-traded in its place).
        onRejected: release('rejected'),
        onUnfilled: release('unfilled'),
      });
    } catch (err) {
      // The order state is not known (it may have been sent): the pending ADD stays locked (the sweep settles it).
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

  /**
   * The first lot's REAL ₹ risk, one lot: its entry order's |fill (else LIMIT) − premium SL| × qty × risk factor ÷ lots
   * (the order gate's formula). null = the leg has no order (paper / owner leg: the caller uses the original-SL
   * estimate); 'UNKNOWN' = it has one but it is unreadable (refused).
   */
  private async firstLotOrderRisk(l: PlanLegRow, c: PlanContract): Promise<number | null | 'UNKNOWN'> {
    if (!l.signalOrderId) return null;
    try {
      const o = (await this.prisma.signalOrder.findUnique({
        where: { id: l.signalOrderId },
        select: { limitPrice: true, fillPrice: true, sl: true, qty: true, lots: true, exchange: true, tradingsymbol: true },
      })) as { limitPrice: number; fillPrice: number | null; sl: number; qty: number; lots: number | null; exchange: string; tradingsymbol: string } | null;
      if (!o) return 'UNKNOWN';
      const price = fin(o.fillPrice) && o.fillPrice > 0 ? o.fillPrice : o.limitPrice;
      const lots = fin(o.lots) && o.lots > 0 ? o.lots : fin(o.qty) && c.lotSize > 0 ? Math.max(1, Math.round(o.qty / c.lotSize)) : Number.NaN;
      const vf = riskValueFactor(o.exchange, o.tradingsymbol, this.env);
      const risk = (Math.abs(price - o.sl) * o.qty * (fin(vf) && vf > 0 ? vf : 1)) / lots;
      return fin(risk) && risk > 0 && fin(o.sl) && o.sl > 0 ? r2(risk) : 'UNKNOWN';
    } catch (err) {
      this.logger.warn(`[trade-plans] first-lot order ${l.signalOrderId} unreadable: ${errText(err)}`);
      return 'UNKNOWN';
    }
  }

  /**
   * Is the plan's stop ARMED at or tighter than `sl`? The tracker's newest ARMED UNDERLYING sentinel_exit_triggers row:
   * LONG → op BELOW at price ≥ sl; SHORT → op ABOVE at price ≤ sl. true, or the reason it is not (fail closed).
   */
  private async slArmed(plan: TradePlanRow, sl: number): Promise<true | string> {
    if (!plan.trackerId) return 'no tracker — the stop cannot be armed';
    const db = this.prisma as unknown as { sentinelExitTrigger?: { findFirst: (a: unknown) => Promise<{ op: string; price: number } | null> } };
    if (!db.sentinelExitTrigger) return 'the armed-trigger reader is not wired';
    try {
      const a = await db.sentinelExitTrigger.findFirst({
        where: { trackerId: plan.trackerId, status: 'ARMED', instrument: 'UNDERLYING' },
        orderBy: { createdAt: 'desc' },
        select: { op: true, price: true },
      });
      if (!a) return `no ARMED UNDERLYING trigger on tracker ${plan.trackerId}`;
      const p = a.price;
      const covered = fin(p) && (plan.direction === 'LONG' ? a.op === 'BELOW' && p >= sl : plan.direction === 'SHORT' ? a.op === 'ABOVE' && p <= sl : false);
      return covered ? true : `armed ${a.op} ${p} is not at or tighter than the plan SL`;
    } catch (err) {
      return `armed trigger unreadable (${errText(err)})`;
    }
  }

  /** The broker's signed net quantity on the contract (brokerNetOn); null = unreadable / no session. */
  private async brokerNet(userId: string, c: PlanContract): Promise<number | null> {
    return brokerNetOn(this.sessions, userId, c, (m) => this.logger.warn(m));
  }

  /** The option's expiry as an IST calendar date 'YYYY-MM-DD': the plan contract's, else the instrument master's. */
  private async expiryOf(c: PlanContract): Promise<string | null> {
    if (typeof c.expiry === 'string' && /^\d{4}-\d{2}-\d{2}/.test(c.expiry)) return c.expiry.slice(0, 10);
    if (!this.market) return null;
    try {
      const master = (await this.market.master()) as Array<Record<string, unknown>> | null;
      const row = (master ?? []).find((m) => m && up(m.exch_seg) === up(c.exchange) && String(m.token ?? '') === c.token);
      const exp = row ? parseMasterExpiry(row.expiry) : null;
      if (!exp) return null;
      return `${exp.getFullYear()}-${String(exp.getMonth() + 1).padStart(2, '0')}-${String(exp.getDate()).padStart(2, '0')}`;
    } catch {
      return null;
    }
  }

  /** Lots the plan holds or has in flight (the shared countCommittedLots rule). null = could not count (refused). */
  private async committedLots(plan: TradePlanRow): Promise<Lots | null> {
    try {
      return await countCommittedLots(this.prisma, plan, await this.repo.openLegs(plan.id));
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

// ---- the broker's net position on a contract (live ADD and live RE-ENTRY) ----

/**
 * The owner's signed broker net quantity on the contract (sum of its position rows; 0 = flat / no row), read on the
 * owner's BORROWED session (never a second login). null = no session wired / unanswered / unreadable / a non-numeric
 * netqty (callers refuse OWNER_POSITION_UNKNOWN).
 */
export async function brokerNetOn(
  sessions: Pick<OwnerBrokerSessionProvider, 'withOwnerSession'> | null | undefined,
  userId: string,
  c: Pick<PlanContract, 'exchange' | 'token' | 'tradingsymbol'>,
  warn: (msg: string) => void = () => undefined,
): Promise<number | null> {
  if (!sessions) return null;
  try {
    const rows = await sessions.withOwnerSession(userId, async (s) => answeredPositions(await s.getPositionsEnvelope()));
    if (rows === null || rows === undefined) return null;
    let net = 0;
    for (const r of rows as Array<Record<string, unknown>>) {
      if (up(r?.exchange) === up(c.exchange) && String(r?.symboltoken ?? '').trim() === c.token) {
        const q = Number(r?.netqty);
        if (!Number.isFinite(q)) return null;
        net += q;
      }
    }
    return net;
  } catch (err) {
    warn(`[trade-plans] positions unreadable for ${c.tradingsymbol}: ${errText(err)}`);
    return null;
  }
}

// ---- the pending-ADD sweep (scheduler pass + boot recovery) ----

export interface PendingAddSweepDeps {
  store: Pick<PlanStore, 'resolvePendingAdd'>;
  prisma: {
    signalOrder: { findMany: (args: unknown) => Promise<unknown> };
    tradePlanLeg: { findMany: (args: unknown) => Promise<unknown> };
  };
  /** The executor's fill wait (s): an ADD with no order after 1 bar + this is dead. */
  fillWaitSec: number;
  /**
   * Final-fix item 7: the owner's broker order book rows (null = unreadable) for the CLAIMED-orphan sweep run at the
   * start of every pass. Not wired → the orphan sweep is skipped with one log line (see sweepClaimOrphans).
   */
  orderBook?: (userId: string) => Promise<unknown[] | null>;
  /** "Log once" keys for the orphan sweep (default: process-wide). */
  logged?: Set<string>;
  /** Ops alert (key, text) — one per UNCERTAIN order; `alerted` dedupes across passes. */
  alert?: (key: string, text: string) => Promise<unknown>;
  alerted?: Set<string>;
  log?: (msg: string) => void;
}

export interface PendingAddSweepResult {
  released: number;
  filled: number;
  kept: number;
}

/**
 * Settle every IN_TRADE plan's pending ADD that its order path can no longer settle (a restart loses the in-memory
 * executor hooks; an executor that was never reached leaves no order). Per plan with body.pendingAdd, the plan's ADD
 * orders created since the ask (pendingAdd.barTs):
 *   none, and older than 1 bar + fillWaitSec           → REJECTED ADD_NO_ORDER
 *   any filled (FILLED / PARTIAL with a fill) and bound → FILLED (the hand-off booked it); filled unbound → left (it will)
 *   any CLAIMED / PLACED / PARTIAL with no fill         → left (still working)
 *   any UNCERTAIN                                       → kept locked + one ops alert per order
 *   all REJECTED / CANCELLED / FAILED / BLOCKED, no fill → REJECTED ADD_ORDER_DEAD
 *   the venue session over (closed, or the ask was on an earlier IST day) with no in-flight order → REJECTED ADD_SESSION_END
 * Never throws (a failing plan is logged and skipped).
 */
export async function sweepPendingAdds(deps: PendingAddSweepDeps, plans: readonly TradePlanRow[], now: Date): Promise<PendingAddSweepResult> {
  const res: PendingAddSweepResult = { released: 0, filled: 0, kept: 0 };
  const log = deps.log ?? (() => undefined);
  // Final-fix item 7: a plan order claimed but never sent (a crash between the claim and the send) is FAILED first, so
  // it neither holds the pending ADD nor counts as an in-flight lot forever. Never throws.
  const orphanDb = deps.prisma.signalOrder as Partial<ClaimOrphanDeps['prisma']['signalOrder']>;
  if (typeof orphanDb.updateMany === 'function') {
    await sweepClaimOrphans(
      { prisma: { signalOrder: orphanDb as ClaimOrphanDeps['prisma']['signalOrder'] }, orderBook: deps.orderBook, logged: deps.logged, log },
      now,
    ).catch((err: unknown) => log(`[trade-plans] CLAIMED-orphan sweep failed: ${errText(err)}`));
  }
  const resolve = async (p: TradePlanRow, outcome: 'FILLED' | 'REJECTED', detail: string) => {
    const r = await deps.store.resolvePendingAdd(p.id, outcome, now, 'code', detail.slice(0, 300));
    if (r.ok) {
      if (outcome === 'FILLED') res.filled++;
      else res.released++;
      log(`[trade-plans] ${p.id} pending ADD → ${outcome} (${detail})`);
    }
  };
  for (const p of plans) {
    const pending = p.status === 'IN_TRADE' ? pendingAddOf(p) : null;
    if (!pending || !fin(pending.barTs)) continue;
    try {
      const orders = ((await deps.prisma.signalOrder.findMany({
        where: { planId: p.id, planIntent: 'ADD', createdAt: { gte: new Date(pending.barTs) } },
        select: { id: true, status: true, fillQty: true, filledAt: true, createdAt: true },
      })) ?? []) as Array<{ id: string; status: string; fillQty: number | null; filledAt: Date | null }>;
      const askedAt = pending.barTs + BAR_MS;
      const exchange = p.body?.contract?.exchange ?? (p.body?.underlyingRef?.exchange || 'NSE');
      const sessionOver = minutesToClose(exchange, now) === null || istDate(askedAt) !== istDate(now.getTime());

      if (orders.length === 0) {
        if (now.getTime() - askedAt > BAR_MS + Math.max(0, deps.fillWaitSec) * 1000) await resolve(p, 'REJECTED', 'ADD_NO_ORDER: no ADD order since the ask');
        else if (sessionOver) await resolve(p, 'REJECTED', 'ADD_SESSION_END: the session ended with no ADD order');
        else res.kept++;
        continue;
      }
      const filled = orders.filter(hasFill);
      if (filled.length) {
        const bound = ((await deps.prisma.tradePlanLeg.findMany({
          where: { planId: p.id, signalOrderId: { in: filled.map((o) => o.id) } },
          select: { signalOrderId: true },
        })) ?? []) as Array<{ signalOrderId: string | null }>;
        if (bound.length) await resolve(p, 'FILLED', `ADD order ${bound[0].signalOrderId} filled and booked`);
        else res.kept++;
        continue;
      }
      if (orders.some((o) => ['CLAIMED', 'PLACED', 'PARTIAL'].includes(o.status))) {
        res.kept++;
        continue;
      }
      const uncertain = orders.filter((o) => o.status === 'UNCERTAIN');
      if (uncertain.length) {
        res.kept++;
        for (const o of uncertain) {
          if (deps.alerted?.has(o.id)) continue;
          deps.alerted?.add(o.id);
          await deps.alert?.(`plan-add-uncertain:${o.id}`, `Plan ${p.id} ADD order ${o.id} is UNCERTAIN — it may exist; check the broker. The plan's pending ADD stays locked.`).catch(() => undefined);
        }
        continue;
      }
      await resolve(p, 'REJECTED', `ADD_ORDER_DEAD: ${orders.map((o) => `${o.id} ${o.status}`).join(', ')} — no fill`);
    } catch (err) {
      log(`[trade-plans] ${p.id} pending ADD sweep failed: ${errText(err)}`);
    }
  }
  return res;
}

// ---- the CLAIMED-orphan sweep (final-fix item 7) ----

/** A plan order still CLAIMED after this long was never sent (the executor sends within seconds of the claim). */
export const CLAIM_ORPHAN_AGE_MS = 10 * 60_000;
const PROCESS_ORPHAN_LOGGED = new Set<string>();

export interface ClaimOrphanDeps {
  prisma: {
    signalOrder: {
      findMany: (args: unknown) => Promise<unknown>;
      updateMany: (args: unknown) => Promise<{ count: number }>;
    };
  };
  /** The owner's broker order book rows; null = unreadable. Absent = not wired (skipped, logged once). */
  orderBook?: (userId: string) => Promise<unknown[] | null>;
  logged?: Set<string>;
  log?: (msg: string) => void;
}

/**
 * A plan signal_orders row in CLAIMED older than 10 minutes whose ordertag is NOT in the owner's broker order book was
 * never sent: → FAILED, status_reason CLAIM_ORPHAN (guarded: only while still CLAIMED). Its tag IN the book → left (the
 * order exists; the executor's follow-up / resume settles it). An unreadable book (or no reader) → left, logged once.
 * The book only carries today: an older orphan is not in it either, and is failed the same way (it can no longer fill).
 */
export async function sweepClaimOrphans(deps: ClaimOrphanDeps, now: Date): Promise<{ failed: number; kept: number }> {
  const res = { failed: 0, kept: 0 };
  const log = deps.log ?? (() => undefined);
  const logged = deps.logged ?? PROCESS_ORPHAN_LOGGED;
  const once = (key: string, msg: string) => {
    if (logged.has(key)) return;
    logged.add(key);
    log(msg);
  };
  if (!deps.orderBook) {
    once('no-reader', '[trade-plans] CLAIMED-orphan sweep skipped: no broker order-book reader wired');
    return res;
  }
  const cutoff = new Date(now.getTime() - CLAIM_ORPHAN_AGE_MS);
  const rows = ((await deps.prisma.signalOrder.findMany({
    where: { planId: { not: null }, status: 'CLAIMED', createdAt: { lt: cutoff } },
    select: { id: true, userId: true, orderTag: true, planId: true, status: true, createdAt: true },
  })) ?? []) as Array<{ id: string; userId: string; orderTag: string; planId: string | null; status: string; createdAt: Date }>;
  const books = new Map<string, unknown[] | null>();
  for (const o of rows) {
    // Re-checked here: a widened query can never fail a young or non-CLAIMED row.
    if (o.status !== 'CLAIMED' || !o.planId || !(o.createdAt instanceof Date) || o.createdAt.getTime() >= cutoff.getTime()) {
      res.kept++;
      continue;
    }
    if (!books.has(o.userId)) {
      let book: unknown[] | null = null;
      try {
        book = await deps.orderBook(o.userId);
      } catch {
        book = null;
      }
      books.set(o.userId, Array.isArray(book) ? book : null);
    }
    const book = books.get(o.userId) ?? null;
    if (book === null) {
      once(`book:${o.userId}`, `[trade-plans] CLAIMED-orphan sweep: order book unreadable for user ${o.userId} — CLAIMED rows left`);
      res.kept++;
      continue;
    }
    if (findOrderByTag(book, o.orderTag)) {
      res.kept++;
      continue;
    }
    const r = await deps.prisma.signalOrder.updateMany({
      where: { id: o.id, status: 'CLAIMED' },
      data: { status: 'FAILED', statusReason: `CLAIM_ORPHAN: claimed ${o.createdAt.toISOString()}, never sent (tag ${o.orderTag} not in the broker order book)`.slice(0, 300) },
    });
    if (r.count > 0) {
      res.failed++;
      log(`[trade-plans] plan ${o.planId} order ${o.id} CLAIMED → FAILED CLAIM_ORPHAN (tag ${o.orderTag} not in the book)`);
    } else res.kept++;
  }
  return res;
}

/** The owner's order book rows on their borrowed session, for sweepClaimOrphans; null = unreadable / no session. */
export function ownerOrderBookReader(sessions: Pick<OwnerBrokerSessionProvider, 'withOwnerSession'> | null | undefined) {
  return async (userId: string): Promise<unknown[] | null> => {
    if (!sessions) return null;
    const rows = await sessions.withOwnerSession(userId, async (s) => answeredPositions(await s.getOrderBookEnvelope()));
    return Array.isArray(rows) ? rows : null;
  };
}

/** Default ops alert for the sweep (Telegram ops channel; cooldown per key). */
export const pendingAddAlert = (key: string, text: string) => sendOpsAlert(key, text);
