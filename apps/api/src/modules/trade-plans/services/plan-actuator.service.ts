import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { contractValueFactor } from '@td/shared';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { AUTHORITY_STATE, TRADE_ALARMS, type AuthorityStatePort, type TradeAlarmsPort } from '../../exit-authority/exit-authority.tokens';
import { SIGNAL_QUOTES, type QuotesLike } from '../../signal-trader/services/signal-trader.service';
import { estimateCharges, segmentFor } from '../../trade-sentinel/charges';
import { isPaperTracker } from '../../trade-sentinel/paper/paper-tracker';
import { ownerBlocks } from '../domain/owner-rules';
import type { PlanEffect } from '../domain/plan-transitions';
import type { PlanAction, TradePlanRow } from '../domain/plan.types';
import { TradePlanRepository, type PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlanStageMode, type TradePlansConfig } from '../trade-plans.config';
import {
  OWNER_ORDERS,
  PLAN_ADD,
  PLAN_REENTRY,
  TRADE_PLANS_CONFIG,
  type OwnerOrdersPort,
  type PlanAddPort,
  type PlanReentryPort,
} from '../trade-plans.tokens';
import { PlanStore } from './plan-store.service';

/** sentinel_verdicts.promptVersion of a plan SL row. Not a sentinel judge stamp, so it never counts as the agent's look. */
export const PLAN_SL_PROMPT_VERSION = 'trade-plan-v1';
/** sentinel_verdicts.triggeredBy tag of a plan SL row. */
export const PLAN_SL_TAG = 'PLAN_SL';

export type ActStatus = 'RECORDED' | 'DONE' | 'REFUSED' | 'FAILED';
export interface ActResult {
  status: ActStatus;
  detail: string;
}
export interface ActContext {
  now: Date;
  reason: string;
  decisionId: string;
}

/** signal_orders statuses that are still working (UNCERTAIN counts: it may have filled — fail closed). */
const IN_FLIGHT_ORDER_STATUSES = ['CLAIMED', 'PLACED', 'PARTIAL', 'UNCERTAIN'];
/** A filled order counts until its leg is bound (the fill hook writes the leg a moment later). */
const FILLED_ORDER_STATUS = 'FILLED';
/** Order intents that add lots to a plan. */
const LOT_ADDING_INTENTS = ['ENTRY', 'ADD', 'REENTRY'];

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const r2 = (n: number) => Math.round(n * 100) / 100;
const res = (status: ActStatus, detail: string): ActResult => ({ status, detail });
/** Worst status wins when one effect has several parts (paper legs + live position). */
const RANK: Record<ActStatus, number> = { FAILED: 3, REFUSED: 2, DONE: 1, RECORDED: 0 };

/**
 * The plan actuator (spec 2026-11-30 §6, §9a; M1 Task 17): turns one committed plan effect (PlanStore.apply) into
 * real-world action. It never places an order itself:
 *  - live ARM_SL → one synthetic HOLD `sentinel_verdicts` row carrying an UNDERLYING exitTrigger; the existing
 *    TriggerWatchService arms it (tighten-only) and its crossing goes through the exit authority. Refused while the
 *    owner has — or may have (unreadable book) — a resting order on the contract (§9a.1).
 *  - live EXIT / BOOK 'ALL' → a SUPREME_EXIT alarm (TRADE_ALARMS.raise): the trade's own agent and the exit executor
 *    act; hard-loss backstop and kill switch stay above it. Never a raw exit order. Live partial BOOK is refused
 *    (the executor has no partial-quantity exit; M1 ruling).
 *  - paper legs: EXIT / BOOK close the plan's open PAPER legs at the contract LTP, P&L gross, charges estimated.
 *  - ADD / REENTER (normally routed by the look/scheduler straight to PLAN_ADD / PLAN_REENTRY): stage flag, owner
 *    resting order (live only) and a lot count over open legs + in-flight + unbound filled orders are checked here,
 *    then the port is called. Every ADD refusal clears the plan's pending ADD (PlanStore.resolvePendingAdd REJECTED).
 * Flags: TRADE_PLANS off → RECORDED with no I/O at all. ARM_SL / live EXIT / BOOK act only under TRADE_PLANS=on on a
 * plan in `live` mode; otherwise RECORDED (shadow: the legacy path keeps acting, §9a.3). Paper legs are a ledger, not
 * a broker action, so they close under shadow too (paper re-entries need their exits). Never throws.
 */
@Injectable()
export class PlanActuator {
  private readonly logger = new Logger(PlanActuator.name);
  private readonly cfg: TradePlansConfig;

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly prisma: PrismaService,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig | null,
    @Optional() @Inject(TRADE_ALARMS) private readonly alarms?: Pick<TradeAlarmsPort, 'raise'> | null,
    @Optional() @Inject(AUTHORITY_STATE) private readonly authority?: AuthorityStatePort | null,
    @Optional() @Inject(SIGNAL_QUOTES) private readonly quotes?: QuotesLike | null,
    @Optional() @Inject(OWNER_ORDERS) private readonly owner?: OwnerOrdersPort | null,
    @Optional() private readonly store?: Pick<PlanStore, 'resolvePendingAdd'> | null,
    @Optional() @Inject(PLAN_REENTRY) private readonly reentry?: PlanReentryPort | null,
    @Optional() @Inject(PLAN_ADD) private readonly add?: PlanAddPort | null,
  ) {
    // No config wired → env-less defaults: TRADE_PLANS off, nothing acts.
    this.cfg = cfg ?? parseTradePlansConfig({});
  }

  async act(plan: TradePlanRow, effect: PlanEffect, ctx: ActContext): Promise<ActResult> {
    try {
      if (this.cfg.mode === 'off') return res('RECORDED', `TRADE_PLANS off: ${effect.kind} not acted`);
      switch (effect.kind) {
        case 'NONE':
          return res('RECORDED', 'nothing to act on');
        case 'ARM_SL':
          return await this.armSl(plan, effect.underlying, ctx);
        case 'EXIT':
          return await this.exit(plan, 'ALL', ctx);
        case 'BOOK':
          return await this.exit(plan, effect.lots, ctx);
        case 'ADD':
          return await this.addOrReenter(plan, 'ADD', ctx);
        case 'REENTER':
          return await this.addOrReenter(plan, 'RE_ENTER', ctx);
        default:
          return res('REFUSED', `UNKNOWN_EFFECT: ${(effect as { kind?: string }).kind}`);
      }
    } catch (err) {
      this.logger.error(`[trade-plans] actuator ${plan.id} ${effect.kind} failed: ${errText(err)}`);
      return res('FAILED', errText(err));
    }
  }

  /** Real (broker-side) actions run only under TRADE_PLANS=on on a live plan. */
  private liveFor(plan: TradePlanRow): boolean {
    return this.cfg.mode === 'on' && plan.mode === 'live';
  }

  // ---- ARM_SL ----

  private async armSl(plan: TradePlanRow, level: number, ctx: ActContext): Promise<ActResult> {
    if (!this.liveFor(plan)) {
      const why = plan.mode === 'paper' ? 'paper plan: the SL is kept in the plan (the scheduler closes paper legs on a crossing)' : `${this.cfg.mode}/${plan.mode}: not armed`;
      return res('RECORDED', `SL ${plan.underlying} ${opOf(plan)} ${level} recorded — ${why}`);
    }
    if (!fin(level) || level <= 0) return res('REFUSED', `BAD_SL: ${level}`);
    if (!plan.trackerId) return res('REFUSED', 'NO_TRACKER: the plan has no live position to arm a stop on');
    if (isPaperTracker(plan.trackerId)) return res('RECORDED', `paper tracker ${plan.trackerId}: SL kept in the plan`);

    const resting = await this.restingFor(plan);
    if (ownerBlocks('MOVE_SL', resting)) return res('REFUSED', ownerDetail(resting, 'MOVE_SL'));

    const watch = plan.body?.underlyingRef;
    if (!watch?.exchange || !watch?.token) return res('FAILED', `NO_UNDERLYING_REF: plan ${plan.id} has no underlying line to watch`);

    let seen: number | null = null;
    try {
      const p = this.quotes ? await this.quotes.ltp(plan.userId, watch.token, watch.exchange) : null;
      seen = fin(p) && p > 0 ? p : null;
    } catch {
      seen = null; // audit only: the trigger watch re-reads the price before arming
    }
    const op = opOf(plan);
    const symbol = symbolOf(plan);
    const reason = `PLAN ${plan.id} SL: ${String(ctx.reason ?? '').trim() || 'no reason given'}`.slice(0, 500);
    const row = await this.prisma.sentinelVerdict.create({
      data: {
        userId: plan.userId,
        trackerId: plan.trackerId,
        symbol,
        verdict: 'HOLD',
        confidence: 'high',
        thesisStatus: 'INTACT',
        recoveryAvailable: false,
        reason,
        evidence: [] as Prisma.InputJsonValue,
        invalidationPoint: `${plan.underlying} ${op === 'BELOW' ? 'below' : 'above'} ${level}`,
        reviewInSec: 0,
        packet: { source: 'trade-plan', planId: plan.id, version: plan.version, decisionId: ctx.decisionId, underlyingSl: level, seen } as Prisma.InputJsonValue,
        promptVersion: PLAN_SL_PROMPT_VERSION,
        triggeredBy: [PLAN_SL_TAG] as Prisma.InputJsonValue,
        netPnl: 0,
        greenFloor: null,
        exitTrigger: {
          v: 1,
          instrument: 'UNDERLYING',
          op,
          price: level,
          watch: { exchange: watch.exchange, token: watch.token, symbol: watch.symbol },
          seen: { price: seen, at: ctx.now.toISOString() },
        } as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    this.logger.warn(`[trade-plans] ${plan.id} SL: exit ${symbol} if ${plan.underlying} ${op} ${level}${seen !== null ? ` (now ${r2(seen)})` : ''} — verdict ${row.id}`);
    return res('DONE', `stop proposed: exit if ${plan.underlying} ${op} ${level} — armed by the price-trigger watch (tighten-only), verdict ${row.id}`);
  }

  // ---- EXIT / BOOK ----

  private async exit(plan: TradePlanRow, lots: number | 'ALL', ctx: ActContext): Promise<ActResult> {
    const label = lots === 'ALL' ? 'EXIT' : `BOOK ${lots}`;
    const parts: ActResult[] = [];
    const live = this.liveFor(plan);

    // Paper legs: a ledger close (no broker). A live plan's numeric BOOK is refused whole (below), paper legs untouched.
    if (!(live && lots !== 'ALL')) {
      const legs = (await this.repo.openLegs(plan.id)).filter((l) => l.mode === 'PAPER');
      if (legs.length) parts.push(await this.closePaper(plan, legs, lots, ctx));
    }

    if (live) parts.push(await this.exitLive(plan, lots, ctx));
    else if (plan.mode === 'live' || plan.mode === 'shadow') parts.push(res('RECORDED', `${this.cfg.mode}/${plan.mode}: ${label} recorded, not sent (the legacy path keeps acting)`));

    if (!parts.length) return res('RECORDED', `${label}: no open paper leg to close`);
    return combine(parts);
  }

  private async exitLive(plan: TradePlanRow, lots: number | 'ALL', ctx: ActContext): Promise<ActResult> {
    // PlanStore only emits a numeric BOOK for a partial book (n < lotsOpen); a whole book is 'ALL'.
    if (lots !== 'ALL') return res('REFUSED', `PARTIAL_BOOK_LIVE_UNSUPPORTED: BOOK ${lots} lot(s) — the exit executor has no partial-quantity exit; book ALL or EXIT`);
    if (!plan.trackerId) return res('REFUSED', 'NO_TRACKER: the plan has no live position to exit');
    if (isPaperTracker(plan.trackerId)) return res('RECORDED', `paper tracker ${plan.trackerId}: no live exit`);
    const symbol = symbolOf(plan);
    if (!this.alarms) return this.exitFailed(plan, symbol, 'NO_EXIT_AUTHORITY: TRADE_ALARMS is not wired');
    if (!authorityOn(this.authority)) return this.exitFailed(plan, symbol, 'EXIT_AUTHORITY_OFF: the trade-agent exit authority is not live');
    try {
      const row = await this.alarms.raise(
        {
          userId: plan.userId,
          trackerId: plan.trackerId,
          symbol,
          rule: 'SUPREME_EXIT',
          urgency: 'normal',
          reason: `PLAN ${plan.id}: ${String(ctx.reason ?? '').trim() || 'no reason given'}`.slice(0, 500),
          wouldHave: 'PLAN EXIT',
          sourceRef: ctx.decisionId,
          payload: { planId: plan.id, version: plan.version, decisionId: ctx.decisionId, underlying: plan.underlying },
        },
        ctx.now,
      );
      this.logger.warn(`[trade-plans] ${plan.id} EXIT ${symbol}: SUPREME_EXIT alarm ${row ? row.id : '(already open)'}`);
      return res('DONE', row ? `asked the trade agent to exit ${symbol} (SUPREME_EXIT alarm ${row.id})` : `an open SUPREME_EXIT alarm already covers ${symbol}`);
    } catch (err) {
      return this.exitFailed(plan, symbol, `SUPREME_EXIT alarm failed: ${errText(err)}`);
    }
  }

  /** A live exit that could not be handed to the exit authority: loud (ops alert), never a raw order. */
  private exitFailed(plan: TradePlanRow, symbol: string, detail: string): ActResult {
    this.logger.error(`[trade-plans] ${plan.id} EXIT ${symbol}: ${detail}`);
    void sendOpsAlert(
      `plan-exit-failed:${plan.id}`,
      `GrW ALERT: trade plan ${plan.id} wants ${symbol} EXITED but it could not be handed to the exit authority (${detail.slice(0, 200)}). The hard-loss backstop still applies; check the position.`,
    ).catch(() => undefined);
    return res('FAILED', detail);
  }

  /** Close open PAPER legs (all, or `lots` lots oldest first; a leg is never split) at each contract's LTP. */
  private async closePaper(plan: TradePlanRow, legs: PlanLegRow[], lots: number | 'ALL', ctx: ActContext): Promise<ActResult> {
    const ordered = [...legs].sort((a, b) => a.at.getTime() - b.at.getTime());
    const pick: PlanLegRow[] = [];
    let left = lots === 'ALL' ? Number.POSITIVE_INFINITY : lots;
    for (const l of ordered) {
      if (left <= 0) break;
      if (l.lots > left) break; // never split a leg; stop at the first one that does not fit (oldest first)
      pick.push(l);
      left -= l.lots;
    }
    if (!pick.length) return res('REFUSED', `PAPER_LEG_SPLIT: BOOK ${lots} would split the oldest paper leg (${ordered[0]?.lots} lots) — nothing closed`);

    const ltps = new Map<string, number | null>();
    const closed: string[] = [];
    const missing: string[] = [];
    for (const l of pick) {
      const key = `${l.exchange}:${l.token}`;
      if (!ltps.has(key)) ltps.set(key, await this.ltp(plan.userId, l.token, l.exchange));
      const exit = ltps.get(key) ?? null;
      if (exit === null) {
        missing.push(l.tradingsymbol);
        continue;
      }
      const side = sideOf(plan);
      const vf = contractValueFactor(l.exchange, l.tradingsymbol);
      const pnl = r2((side === 'LONG' ? exit - l.price : l.price - exit) * l.qty * vf);
      const segment = segmentFor({ exchange: l.exchange, symbol: l.tradingsymbol, kind: 'POSITION' });
      const charges = r2(estimateCharges({ segment, entryPrice: l.price, exitPrice: exit, qty: l.qty, side, valueFactor: vf }));
      await this.repo.closeLeg(l.id, { closedAt: ctx.now, exitPrice: exit, pnl, charges });
      closed.push(`${l.kind} ${l.lots}×${l.tradingsymbol} ${l.price}→${exit} P&L ${pnl} (charges ${charges})`);
    }
    const tail = lots !== 'ALL' && left > 0 && pick.length ? `; ${left} lot(s) not booked (a leg is never split)` : '';
    if (missing.length) {
      return res('FAILED', `NO_LTP for ${missing.join(', ')}: paper leg(s) left open${closed.length ? `; closed ${closed.join('; ')}` : ''}`);
    }
    return res('DONE', `paper closed: ${closed.join('; ')}${tail}`);
  }

  private async ltp(userId: string, token: string, exchange: string): Promise<number | null> {
    if (!this.quotes) return null;
    try {
      const p = await this.quotes.ltp(userId, token, exchange);
      return fin(p) && p > 0 ? p : null;
    } catch {
      return null;
    }
  }

  // ---- ADD / RE_ENTER ----

  private async addOrReenter(plan: TradePlanRow, action: Extract<PlanAction, 'ADD' | 'RE_ENTER'>, ctx: ActContext): Promise<ActResult> {
    const isAdd = action === 'ADD';
    const stage: TradePlanStageMode = isAdd ? this.cfg.add : this.cfg.reentry;
    const refuse = async (detail: string): Promise<ActResult> => {
      if (isAdd) await this.clearPendingAdd(plan, detail, ctx.now);
      return res('REFUSED', detail);
    };

    if (stage === 'off') return refuse(isAdd ? 'ADD_OFF: TRADE_PLAN_ADD is off' : 'REENTRY_OFF: TRADE_PLAN_REENTRY is off');

    // A real order only under TRADE_PLANS=on AND the stage on; then the owner's resting order blocks (unknown = blocked).
    if (this.cfg.mode === 'on' && stage === 'on') {
      const resting = await this.restingFor(plan);
      if (ownerBlocks(action, resting)) return refuse(ownerDetail(resting, action));
    }

    // Lots already committed: open legs (any mode), in-flight plan orders and filled orders whose leg is not bound
    // yet — never only plan.lotsOpen (a working ADD order is not in lotsOpen until its fill lands).
    const held = await this.committedLots(plan);
    if (held === null) return refuse('LOTS_UNKNOWN: plan orders / legs could not be counted');
    if (isAdd) {
      const max = Math.min(this.cfg.maxLots, fin(plan.lotsMax) && plan.lotsMax > 0 ? plan.lotsMax : this.cfg.maxLots);
      if (held.lots + 1 > max) return refuse(`LOTS_MAX: ${held.lots} lot(s) committed (${held.note}) + 1 > ${max}`);
    } else if (held.lots > 0) {
      return refuse(`IN_FLIGHT: ${held.lots} lot(s) still open or in flight (${held.note}) — no re-entry on top`);
    }

    const port = isAdd ? this.add : this.reentry;
    if (!port) return refuse(isAdd ? 'ADD_PATH_OFF: PLAN_ADD is not wired' : 'REENTRY_PATH_OFF: PLAN_REENTRY is not wired');
    const out = isAdd ? await (port as PlanAddPort).add(plan.id, ctx.now, 'AGENT') : await (port as PlanReentryPort).reenter(plan.id, ctx.now, 'AGENT');
    const status = String(out?.status ?? '').toUpperCase();
    const detail = `${action}: ${status || '?'} ${out?.detail ?? ''}`.trim();
    if (status === 'REFUSED' || status === 'FAILED' || status === 'BLOCKED') {
      // The leg will not happen: the plan's pending ADD must not stay locked (Task 13 contract).
      if (isAdd) await this.clearPendingAdd(plan, detail, ctx.now);
      return res(status === 'FAILED' ? 'FAILED' : 'REFUSED', detail);
    }
    return res('DONE', detail);
  }

  private async clearPendingAdd(plan: TradePlanRow, detail: string, now: Date): Promise<void> {
    if (!this.store) {
      this.logger.warn(`[trade-plans] ${plan.id} ADD refused (${detail}) but PlanStore is not wired: pending ADD stays locked (blocks further ADDs)`);
      return;
    }
    try {
      await this.store.resolvePendingAdd(plan.id, 'REJECTED', now, 'code', detail.slice(0, 300));
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} clearing the pending ADD failed: ${errText(err)} (stays locked: fail closed)`);
    }
  }

  /** Lots the plan holds or has in flight. null = could not count (callers refuse). */
  private async committedLots(plan: TradePlanRow): Promise<{ lots: number; note: string } | null> {
    try {
      const legs = await this.repo.openLegs(plan.id);
      const legLots = legs.reduce((s, l) => s + (fin(l.lots) && l.lots > 0 ? l.lots : 1), 0);
      const orders = (await this.prisma.signalOrder.findMany({
        where: { planId: plan.id, status: { in: [...IN_FLIGHT_ORDER_STATUSES, FILLED_ORDER_STATUS] } },
        select: { id: true, status: true, lots: true, qty: true, planIntent: true },
      })) as Array<{ id: string; status: string; lots: number | null; qty: number; planIntent: string | null }>;
      const adding = orders.filter((o) => o.planIntent === null || LOT_ADDING_INTENTS.includes(String(o.planIntent).toUpperCase()));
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
      const heldLots = Math.max(fin(plan.lotsOpen) ? plan.lotsOpen : 0, legLots);
      return { lots: heldLots + inFlight + unbound, note: `held ${heldLots}, in flight ${inFlight}, filled unbound ${unbound}` };
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} lot count failed: ${errText(err)}`);
      return null;
    }
  }

  // ---- owner ----

  /** The owner's resting order on the plan's contract: true / false, or null when it cannot be told (fail closed). */
  private async restingFor(plan: TradePlanRow): Promise<boolean | null> {
    const c = plan.body?.contract;
    if (!this.owner || !c?.exchange || !c?.token) return null;
    try {
      return await this.owner.restingOn(plan.userId, c.exchange, c.token);
    } catch {
      return null;
    }
  }
}

function opOf(plan: TradePlanRow): 'BELOW' | 'ABOVE' {
  return plan.direction === 'LONG' ? 'BELOW' : 'ABOVE';
}

/** The app only buys options; a future is long for LONG, short for SHORT. */
function sideOf(plan: TradePlanRow): 'LONG' | 'SHORT' {
  return plan.body?.contract?.kind === 'FUT' && plan.direction === 'SHORT' ? 'SHORT' : 'LONG';
}

function symbolOf(plan: TradePlanRow): string {
  return plan.body?.contract?.tradingsymbol || plan.underlying;
}

function ownerDetail(resting: boolean | null, action: PlanAction): string {
  return resting === null
    ? `OWNER_RESTING_ORDER: owner order book unreadable — ${action} blocked (unknown = resting)`
    : `OWNER_RESTING_ORDER: the owner has a resting order on the contract — ${action} blocked (owner wins)`;
}

function authorityOn(state: AuthorityStatePort | null | undefined): boolean {
  if (!state) return false;
  try {
    return state.isLive() === true;
  } catch {
    return false;
  }
}

function combine(parts: ActResult[]): ActResult {
  const worst = parts.reduce((w, p) => (RANK[p.status] > RANK[w] ? p.status : w), 'RECORDED' as ActStatus);
  return res(worst, parts.map((p) => `${p.status}: ${p.detail}`).join(' | '));
}
