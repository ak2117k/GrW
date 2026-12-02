import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { contractValueFactor } from '@td/shared';
import { MANUAL_VERDICT_PREFIX } from '../../sentinel-executor/domain/manual-exit';
import { contractByToken } from '../../../common/instruments/contract-by-token';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { underlyingFromSymbol } from '../../desk-manager/domain/packet-blocks';
import { OwnerBrokerSessionProvider } from '../../sentinel-executor/services/owner-broker-session.provider';
import { estimateCharges, segmentFor } from '../../trade-sentinel/charges';
import { isExchangeOpen } from '../../trade-sentinel/market-sessions';
import { answeredPositions, TradeTrackerService } from '../../trade-tracker/services/trade-tracker.service';
import { defaultPlanFromTracker } from '../domain/default-plan';
import { ownerChange } from '../domain/owner-rules';
import type { LegKind, LegMode, OrderIntent, PlanActor, PlanContract, TradePlanRow } from '../domain/plan.types';
import { TradePlanRepository, type PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { PLAN_NUDGE_EVENT, TRADE_PLANS_CONFIG, type PlanNudge } from '../trade-plans.tokens';
import { landPlanFact, PlanHandoffService, venueCloseAt } from './plan-handoff.service';
import { PlanStore } from './plan-store.service';

/**
 * M1 Task 19 — every open tracker gets a plan, and the owner always wins (spec 2026-11-30 §9a.1, §9a.2).
 *
 * The owner's manual trades never pass through SignalExecutorService.handOff, so this sweep adopts them. Per user:
 *  1. Repair: an app entry fill the hand-off never booked (past HANDOFF_GRACE_MS, tracker still without a plan) is
 *     replayed through PlanHandoffService.onEntryFill (idempotent per order row) — the trade gets its LIVE leg.
 *  2. Each IN_TRADE plan with a tracker: ownerChange(ledger vs broker, in-flight app orders / exits) → PlanStore.applyOwner.
 *     The plan's quantity follows the broker (ledger = brokerQty, at lot granularity). OWNER_EXIT → WATCHING for re-entry
 *     (or DONE), an OWNER EXIT leg and a nudge for a look. APP_EXIT → the same transition, actor code, no owner leg.
 *  3. Each OPEN POSITION tracker without a non-terminal plan:
 *       - an app order on its contract still in flight / filled but not yet booked → left to the hand-off this cycle;
 *       - the owner opened by hand on the contract of a WATCHING / STOOD_ASIDE plan (a suggestion taken by hand,
 *         §9a.3) → that plan takes the tracker (OWNER REENTRY leg, IN_TRADE via applyOwner OWNER_ADD);
 *       - else a DEFAULT_THESIS plan (defaultPlanFromTracker: no numeric SL, look now) with an OWNER ENTRY leg.
 *     Default plans ignore maxLivePlans: every trade has an owner. createForTracker's partial unique index (one live plan
 *     per tracker) makes a concurrent second create a no-op (`created: false`).
 *
 * Broker reads: ONE positions read per sweep per user, over the user's EXISTING feed session (never a login). The
 * SmartAPI SDK never rejects — a failed read resolves to `{}` — so only an answered envelope counts; anything else is
 * UNKNOWN (null) and ownerChange then does nothing on an open tracker (never "flat / owner exited").
 *
 * Cadence: on every tracker open-set change, and every 60 s while NSE or MCX is open. This is bookkeeping, not a trading
 * decision (decisions stay on closed 15m bars): it only books what the broker already did. Cost: a few indexed DB reads
 * and one read-only positions call per user per minute (Angel allows ~1 positions call/s) — and nothing at all when
 * the user has no open tracker and no plan in trade. A 15-minute cadence would leave the owner's trade unowned, and
 * the agent unaware of an owner exit (still free to MOVE_SL a position that is gone), for up to a whole bar.
 *
 * TRADE_PLANS=off (or no config wired) → nothing subscribes, no timer, sweep() returns zeros without a read.
 */

export const ADOPTION_SWEEP_MS = 60_000;
/** An app fill is the hand-off's to book for this long (its 2 s bound + tracker reconcile retries, with margin). */
export const HANDOFF_GRACE_MS = 5 * 60_000;
/** An order row in CLAIMED / PLACED / UNCERTAIN counts as in flight only this long (the executor resolves within ~10 min). */
const IN_FLIGHT_MAX_AGE_MS = 30 * 60_000;
const RECENT_FILLS_MS = 24 * 3_600_000;
const IN_FLIGHT = ['CLAIMED', 'PLACED', 'UNCERTAIN'];
const FILLED = ['FILLED', 'PARTIAL'];
const ENTRY_INTENTS: ReadonlyArray<string | null> = [null, 'ENTRY', 'ADD', 'REENTRY'];
/** ai_exit_executions statuses meaning the app is exiting (or has exited) this tracker. */
const APP_EXIT_STATUSES = ['CLAIMED', 'PLACED', 'FILLED'];
/** ai_exit_executions written by the owner's Exit button (ManualExitService) carry verdictId 'man_…'. */
const isOwnerManualExit = (verdictId: string | null | undefined) => typeof verdictId === 'string' && verdictId.startsWith(MANUAL_VERDICT_PREFIX);
/** A FAILED exit whose order may have reached the broker (fate unknown) still counts as the app's exit. */
const FAILED_UNKNOWN_FATE = (e: { status: string; reason?: string | null; brokerOrderId?: string | null }) =>
  e.status === 'FAILED' && (!!e.brokerOrderId || String(e.reason ?? '').startsWith('ORDER_UNCERTAIN') || String(e.reason ?? '').startsWith('CANCEL_UNCERTAIN'));
/** One warning per (user, reason) every 10 min: a user with no feed session is logged, not spammed every minute. */
const WARN_EVERY_MS = 10 * 60_000;
const r2 = (n: number) => Math.round(n * 100) / 100;

const ZERO = Object.freeze({ created: 0, ownerEvents: 0 });

interface TrackerRow {
  id: string;
  userId: string;
  symbol: string;
  exchange: string;
  token: string;
  kind: string;
  qty: number;
  entryPrice: number | null;
  entryTime: Date;
  status: string;
  exitPrice: number | null;
  lastLtp: number | null;
}

interface OrderRow {
  id: string;
  userId: string;
  exchange: string;
  token: string;
  tradingsymbol?: string;
  side?: string;
  qty?: number;
  lots?: number | null;
  sl?: number;
  targets?: unknown;
  limitPrice?: number;
  fillPrice?: number | null;
  fillQty?: number | null;
  status: string;
  planId?: string | null;
  planIntent?: string | null;
  source?: string | null;
  createdAt: Date;
  updatedAt: Date;
  filledAt: Date | null;
  trackerId: string | null;
}

type Position = { qty: number; ltp: number | null };

interface SweepCtx {
  userId: string;
  now: Date;
  broker: Map<string, Position> | null;
  orders: OrderRow[];
  booked: Set<string>;
  /** Live app exits on the planned trackers (trackerId, createdAt). */
  exits: Array<{ trackerId: string; createdAt: Date }>;
  /** Ids of the user's OPEN position trackers (a WATCHING plan still holding one of them is not free to bind). */
  openTrackers: Set<string>;
}

const up = (s: unknown) => String(s ?? '').trim().toUpperCase();
const keyOf = (exchange: string, token: string) => `${up(exchange)}:${String(token ?? '').trim()}`;
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
};

/** Expected sign of the broker quantity for a plan (bought options +; futures by direction); null = unknown. */
function expectedSign(plan: TradePlanRow): 1 | -1 | null {
  const k = plan.body?.contract?.kind;
  if (k === 'CE' || k === 'PE') return 1;
  if (k === 'FUT') return plan.direction === 'LONG' ? 1 : -1;
  return null;
}

const lotsFor = (qty: number, lotSize: number): number => Math.ceil(Math.abs(qty) / lotSize - 1e-9);

@Injectable()
export class PlanAdoptionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlanAdoptionService.name);
  private readonly cfg: TradePlansConfig;
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  /** One sweep per user at a time; a trigger during a sweep queues exactly one more. */
  private readonly running = new Map<string, { again: boolean }>();
  private ticking = false;
  private readonly warnedAt = new Map<string, number>();

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly store: PlanStore,
    private readonly prisma: PrismaService,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig,
    @Optional() private readonly handoff?: PlanHandoffService,
    @Optional() private readonly trackers?: TradeTrackerService,
    @Optional() private readonly sessions?: Pick<OwnerBrokerSessionProvider, 'withOwnerSession'>,
    @Optional() private readonly events?: EventEmitter2,
  ) {
    this.cfg = cfg ?? parseTradePlansConfig({});
  }

  onModuleInit(): void {
    if (this.cfg.mode === 'off') return;
    if (this.trackers) {
      this.unsubscribe = this.trackers.onOpenSetChanged((userId) => {
        void this.sweep(userId, new Date()).catch((err) => this.logger.warn(`[trade-plans] adoption sweep (open-set) for ${userId} failed: ${(err as Error).message}`));
      });
    } else {
      this.logger.warn('[trade-plans] adoption: TradeTrackerService not wired — only the 60 s sweep runs');
    }
    this.timer = setInterval(() => void this.tick(new Date()).catch((err) => this.logger.warn(`[trade-plans] adoption tick failed: ${(err as Error).message}`)), ADOPTION_SWEEP_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** The 60 s pass: every user with an open position tracker or a plan in trade, while a venue is open. */
  async tick(now: Date): Promise<void> {
    if (this.cfg.mode === 'off') return;
    if (!isExchangeOpen('NSE', now) && !isExchangeOpen('MCX', now)) return;
    if (this.ticking) return; // the previous pass is still running: skip, never pile up
    this.ticking = true;
    try {
      await this.tickOnce(now);
    } finally {
      this.ticking = false;
    }
  }

  private async tickOnce(now: Date): Promise<void> {
    const rows = (await this.prisma.tradeTracker.findMany({ where: { status: 'OPEN', kind: 'POSITION' }, select: { userId: true } })) as Array<{ userId: string }>;
    const users = new Set(rows.map((r) => r.userId));
    for (const p of await this.repo.nonTerminal()) if (p.status === 'IN_TRADE') users.add(p.userId);
    for (const u of users) {
      try {
        await this.sweep(u, now);
      } catch (err) {
        this.logger.warn(`[trade-plans] adoption sweep for ${u} failed: ${(err as Error).message}`);
      }
    }
  }

  async sweep(userId: string, now: Date): Promise<{ created: number; ownerEvents: number }> {
    if (this.cfg.mode === 'off' || !userId) return { ...ZERO };
    const slot = this.running.get(userId);
    if (slot) {
      slot.again = true;
      return { ...ZERO };
    }
    const me = { again: false };
    this.running.set(userId, me);
    const total = { created: 0, ownerEvents: 0 };
    try {
      let at = now;
      do {
        me.again = false;
        const r = await this.sweepOnce(userId, at);
        at = new Date(); // a queued re-run reads the clock again
        total.created += r.created;
        total.ownerEvents += r.ownerEvents;
      } while (me.again);
    } finally {
      this.running.delete(userId);
    }
    return total;
  }

  private async sweepOnce(userId: string, now: Date): Promise<{ created: number; ownerEvents: number }> {
    const out = { created: 0, ownerEvents: 0 };
    const open = ((await this.prisma.tradeTracker.findMany({ where: { userId, status: 'OPEN', kind: 'POSITION' } })) as TrackerRow[]).filter(
      (t) => t.userId === userId && t.status === 'OPEN' && t.kind === 'POSITION',
    );
    let plans = await this.repo.active(userId);
    const inTrade = () => plans.filter((p) => p.status === 'IN_TRADE' && p.trackerId);
    const planned = () => new Set(plans.map((p) => p.trackerId).filter((x): x is string => !!x));
    if (!open.some((t) => !planned().has(t.id)) && inTrade().length === 0) return out;

    const openIds = open.map((t) => t.id);
    const orders = ((await this.prisma.signalOrder.findMany({
      where: {
        userId,
        OR: [
          { status: { in: IN_FLIGHT }, createdAt: { gte: new Date(now.getTime() - IN_FLIGHT_MAX_AGE_MS) } },
          { status: { in: FILLED }, updatedAt: { gte: new Date(now.getTime() - RECENT_FILLS_MS) } },
          ...(openIds.length ? [{ status: { in: FILLED }, trackerId: { in: openIds } }] : []),
        ],
      },
    })) as OrderRow[]).filter((o) => o.userId === userId && ENTRY_INTENTS.includes(o.planIntent ?? null));
    const filledIds = orders.filter((o) => FILLED.includes(o.status)).map((o) => o.id);
    const booked = new Set(
      filledIds.length
        ? ((await this.prisma.tradePlanLeg.findMany({ where: { signalOrderId: { in: filledIds } }, select: { signalOrderId: true } })) as Array<{ signalOrderId: string | null }>)
            .map((l) => l.signalOrderId)
            .filter((x): x is string => !!x)
        : [],
    );

    // 1. Repair hand-offs that never booked (the trade must not stay without an owner).
    const before = planned();
    const repaired = await this.repairHandoffs(open, orders, booked, new Set(before), now);
    if (repaired) {
      plans = await this.repo.active(userId);
      const after = planned();
      out.created += open.filter((t) => !before.has(t.id) && after.has(t.id)).length;
    }

    const tradeIds = inTrade().map((p) => p.trackerId as string);
    const others = tradeIds.filter((id) => !openIds.includes(id));
    const byId = new Map<string, TrackerRow>(open.map((t) => [t.id, t]));
    if (others.length) {
      for (const t of (await this.prisma.tradeTracker.findMany({ where: { id: { in: others } } })) as TrackerRow[]) if (t.userId === userId) byId.set(t.id, t);
    }
    const exits = tradeIds.length
      ? ((await this.prisma.aiExitExecution.findMany({
          where: { trackerId: { in: tradeIds }, mode: 'live', status: { in: [...APP_EXIT_STATUSES, 'FAILED'] } },
          select: { trackerId: true, status: true, mode: true, reason: true, brokerOrderId: true, createdAt: true, verdictId: true },
        })) as Array<{ trackerId: string; status: string; mode: string; reason: string | null; brokerOrderId: string | null; createdAt: Date; verdictId?: string | null }>)
          // Final-fix item 8: the owner's Exit button (ManualExitService writes verdictId 'man_…') is the OWNER's exit,
          // never an APP_EXIT — only the app's own (AI / sentinel / trigger) executions count here.
          .filter((e) => !isOwnerManualExit(e.verdictId))
          .filter((e) => e.mode === 'live' && (APP_EXIT_STATUSES.includes(e.status) || FAILED_UNKNOWN_FATE(e)))
          .map((e) => ({ trackerId: e.trackerId, createdAt: new Date(e.createdAt) }))
      : [];
    const ctx: SweepCtx = { userId, now, broker: await this.positions(userId), orders, booked, exits, openTrackers: new Set(openIds) };

    // 2. Planned trades: the plan's quantity follows the broker; exits end the position.
    for (const plan of inTrade()) {
      const t = byId.get(plan.trackerId as string);
      if (!t) continue; // tracker row unreadable: unknown, do nothing
      if (await this.reconcile(plan, t, ctx)) out.ownerEvents++;
    }
    if (out.ownerEvents) plans = await this.repo.active(userId);

    // 3. Unplanned open trackers: adopt.
    const taken = planned();
    const bound = new Set<string>();
    for (const t of open) {
      if (taken.has(t.id)) continue;
      const r = await this.adopt(t, plans, bound, ctx);
      out.created += r.created;
      out.ownerEvents += r.ownerEvents;
    }
    return out;
  }

  /** Read the user's net positions by exchange:token. null = UNKNOWN (unanswered / thrown / no session wired). */
  private async positions(userId: string): Promise<Map<string, Position> | null> {
    if (!this.sessions) return null;
    try {
      const rows = await this.sessions.withOwnerSession(userId, async (s) => answeredPositions(await s.getPositionsEnvelope()));
      if (rows === null) {
        this.warn(userId, 'unanswered', `[trade-plans] adoption: positions read unanswered for ${userId} — owner changes unknown this pass`);
        return null;
      }
      const m = new Map<string, Position>();
      for (const r of rows as Array<Record<string, unknown>>) {
        const token = String(r?.symboltoken ?? '').trim();
        if (!token) continue;
        const k = keyOf(String(r?.exchange ?? ''), token);
        const prev = m.get(k);
        const ltp = num(r?.ltp) > 0 ? num(r?.ltp) : null;
        m.set(k, { qty: (prev?.qty ?? 0) + num(r?.netqty), ltp: ltp ?? prev?.ltp ?? null });
      }
      return m;
    } catch (err) {
      this.warn(userId, 'error', `[trade-plans] adoption: positions read failed for ${userId}: ${(err as Error).message} — owner changes unknown this pass`);
      return null;
    }
  }

  private warn(userId: string, why: string, text: string): void {
    const key = `${userId}:${why}`;
    const now = Date.now();
    if (now - (this.warnedAt.get(key) ?? 0) < WARN_EVERY_MS) return;
    this.warnedAt.set(key, now);
    this.logger.warn(text);
  }

  private sameContract(o: { exchange: string; token: string }, t: { exchange: string; token: string }): boolean {
    return keyOf(o.exchange, o.token) === keyOf(t.exchange, t.token);
  }

  private freshUnbooked(o: OrderRow, booked: Set<string>, now: Date): boolean {
    if (!FILLED.includes(o.status) || booked.has(o.id)) return false;
    const at = (o.filledAt ?? o.updatedAt ?? o.createdAt).getTime();
    return now.getTime() - at < HANDOFF_GRACE_MS;
  }

  private inFlight(o: OrderRow, now: Date): boolean {
    return IN_FLIGHT.includes(o.status) && now.getTime() - o.createdAt.getTime() < IN_FLIGHT_MAX_AGE_MS;
  }

  /** Replays unbooked app fills (past the grace) whose open tracker has no plan. Returns how many were replayed. */
  private async repairHandoffs(open: TrackerRow[], orders: OrderRow[], booked: Set<string>, planned: Set<string>, now: Date): Promise<number> {
    if (!this.handoff) return 0;
    let n = 0;
    for (const o of orders) {
      if (!FILLED.includes(o.status) || booked.has(o.id) || this.freshUnbooked(o, booked, now)) continue;
      const t =
        open.find((x) => x.id === o.trackerId) ??
        (o.trackerId ? undefined : open.find((x) => this.sameContract(o, x) && x.entryTime.getTime() >= o.createdAt.getTime() - HANDOFF_GRACE_MS));
      if (!t || planned.has(t.id)) continue;
      const { contract } = await this.resolve(t, now);
      const qty = Math.abs(num(o.fillQty ?? o.qty));
      const lots = fin(o.lots) && o.lots > 0 ? o.lots : contract.lotSize > 0 ? lotsFor(qty, contract.lotSize) : 1;
      const intent: OrderIntent = o.planIntent === 'ADD' || o.planIntent === 'REENTRY' ? o.planIntent : 'ENTRY';
      this.logger.warn(`[trade-plans] adoption: app fill ${o.id} on ${t.symbol} was never booked to a plan — replaying the hand-off`);
      try {
        await this.handoff.onEntryFill({
          userId: t.userId,
          trackerId: t.id,
          orderRowId: o.id,
          planId: o.planId ?? null,
          intent,
          source: o.source ?? 'signal',
          price: num(o.fillPrice ?? o.limitPrice),
          qty,
          lots,
          at: o.filledAt ?? o.updatedAt,
          contract,
          side: o.side === 'SELL' ? 'SELL' : 'BUY',
          sl: num(o.sl),
          targets: Array.isArray(o.targets) ? (o.targets as unknown[]).map(num).filter((x) => x > 0) : [],
          underlying: null,
          underlyingPrice: null,
        });
        planned.add(t.id);
        n++;
      } catch (err) {
        this.logger.error(`[trade-plans] adoption: hand-off replay of ${o.id} failed: ${(err as Error).message}`);
      }
    }
    return n;
  }

  /** ownerChange for one IN_TRADE plan. true = an owner/app position event was applied. */
  private async reconcile(plan: TradePlanRow, t: TrackerRow, ctx: SweepCtx): Promise<boolean> {
    const lotSize = plan.body?.contract?.lotSize ?? 0;
    const pos = ctx.broker ? ctx.broker.get(keyOf(t.exchange, t.token)) : undefined;
    const brokerQty = ctx.broker === null ? null : pos?.qty ?? 0;
    const sign = expectedSign(plan) ?? (Math.sign(num(t.qty)) || 1);
    const known = fin(lotSize) && lotSize > 0;
    const ledgerQty = known ? sign * plan.lotsOpen * lotSize : brokerQty ?? 0;
    const onContract = ctx.orders.filter((o) => this.sameContract(o, t));
    const appOrderInFlight = onContract.some((o) => this.inFlight(o, ctx.now) || this.freshUnbooked(o, ctx.booked, ctx.now));
    // Only an exit made AFTER this position's legs opened is the app's exit of it (never an older exit on the tracker).
    const open = (await this.repo.openLegs(plan.id)).filter((l) => l.mode !== 'PAPER');
    const openedAt = open.length ? Math.min(...open.map((l) => new Date(l.at).getTime())) : new Date(t.entryTime).getTime();
    const appExitInFlight = ctx.exits.some((e) => e.trackerId === t.id && e.createdAt.getTime() >= openedAt);
    const change = ownerChange({
      ledgerQty,
      brokerQty,
      trackerStatus: t.status === 'OPEN' ? 'OPEN' : 'CLOSED',
      appOrderInFlight,
      appExitInFlight,
    });
    if (change.kind === 'NONE') return false;

    if (change.kind === 'OWNER_ADD' || change.kind === 'OWNER_REDUCE') {
      const newLots = known ? lotsFor(change.brokerQty, lotSize) : null;
      if (newLots !== null && newLots === plan.lotsOpen) return false; // same lots: the ledger already follows the broker
      const r = await this.store.applyOwner(plan.id, { kind: change.kind, qtyDelta: change.qtyDelta, brokerQty: change.brokerQty }, ctx.now);
      if (!r.ok) {
        this.logger.warn(`[trade-plans] adoption: ${change.kind} on ${plan.id} not applied (${r.reason})`);
        return false;
      }
      const price = pos?.ltp ?? t.lastLtp ?? t.entryPrice ?? 0;
      if (r.plan.status === 'DONE') {
        await this.closeLegs(plan, open, 'ALL', price, ctx.now); // the planned position is gone (direction flipped)
        await this.closePaperOnTop(plan, price, ctx.now);
      } else {
        const diff = Math.abs(Math.abs(change.brokerQty) - Math.abs(ledgerQty));
        const lots = newLots === null ? 0 : Math.abs(newLots - plan.lotsOpen);
        await this.ownerLeg(plan.id, t, change.kind === 'OWNER_ADD' ? 'ADD' : 'BOOK', diff, lots, price, ctx.now);
        if (change.kind === 'OWNER_REDUCE') await this.closeLegs(plan, open, diff, price, ctx.now);
      }
      this.nudge(plan.id);
      return true;
    }

    // OWNER_EXIT / APP_EXIT: the position is gone.
    const price = fin(t.exitPrice) && t.exitPrice > 0 ? t.exitPrice : pos?.ltp ?? t.lastLtp ?? t.entryPrice ?? 0;
    const r = await this.store.applyOwner(plan.id, { kind: change.kind, price }, ctx.now);
    if (!r.ok) {
      this.logger.warn(`[trade-plans] adoption: ${change.kind} on ${plan.id} not applied (${r.reason})`);
      return false;
    }
    await this.closeLegs(plan, open, 'ALL', price, ctx.now);
    await this.closePaperOnTop(plan, price, ctx.now);
    if (change.kind === 'OWNER_EXIT') {
      const qty = known ? plan.lotsOpen * lotSize : Math.abs(num(t.qty));
      await this.ownerLeg(plan.id, t, 'EXIT', qty, plan.lotsOpen, price, ctx.now);
      this.nudge(plan.id);
    }
    return true;
  }

  /**
   * Task 30: the broker position this plan rode is GONE (owner / app exit, or a flip that ends the plan). A PAPER lot
   * added on top of it (a paper ADD on a shadow / live plan) cannot outlive it: close it at the same broker exit price,
   * so it never blocks the plan's next re-entry as an "open lot". A partial owner reduce leaves paper legs alone.
   */
  private async closePaperOnTop(plan: TradePlanRow, exit: number, at: Date): Promise<void> {
    try {
      const paper = (await this.repo.openLegs(plan.id)).filter((l) => l.mode === 'PAPER');
      if (paper.length) await this.closeLegs(plan, paper, 'ALL', exit, at);
    } catch (err) {
      this.logger.error(`[trade-plans] adoption: closing paper legs on ${plan.id} failed: ${(err as Error).message}`);
    }
  }

  /**
   * Close the plan's open LIVE / OWNER entry-side legs at `exit` — all of them, or `qty` units oldest first (FIFO; a leg
   * larger than what is left is split: the open remainder keeps the leg row, the closed part becomes its own closed leg).
   * P&L and charges by the actuator's formula (contractValueFactor + estimateCharges). PAPER legs are the paper
   * ledger's: closed by a broker event only when the whole position is gone (closePaperOnTop). No positive exit price →
   * nothing closed (logged; never a fake ₹0 exit).
   */
  private async closeLegs(plan: TradePlanRow, open: PlanLegRow[], qty: number | 'ALL', exit: number, at: Date): Promise<void> {
    if (!(fin(exit) && exit > 0)) {
      if (open.length) this.logger.warn(`[trade-plans] adoption: no exit price for ${plan.id} — ${open.length} leg(s) left open`);
      return;
    }
    const side: 'LONG' | 'SHORT' = plan.body?.contract?.kind === 'FUT' && plan.direction === 'SHORT' ? 'SHORT' : 'LONG';
    let left = qty === 'ALL' ? Number.POSITIVE_INFINITY : Math.abs(qty);
    const lotSize = plan.body?.contract?.lotSize ?? 0;
    for (const l of [...open].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())) {
      if (left <= 0) break;
      const take = Math.min(Math.abs(l.qty), left);
      if (take <= 0) continue;
      left -= take;
      const vf = contractValueFactor(l.exchange, l.tradingsymbol);
      const pnl = r2((side === 'LONG' ? exit - l.price : l.price - exit) * take * vf);
      const segment = segmentFor({ exchange: l.exchange, symbol: l.tradingsymbol, kind: 'POSITION' });
      const charges = r2(estimateCharges({ segment, entryPrice: l.price, exitPrice: exit, qty: take, side, valueFactor: vf }));
      try {
        if (take >= Math.abs(l.qty)) {
          await this.repo.closeLeg(l.id, { closedAt: at, exitPrice: exit, pnl, charges });
          continue;
        }
        const partLots = lotSize > 0 ? Math.min(l.lots, Math.round(take / lotSize)) : 0;
        await this.prisma.tradePlanLeg.update({ where: { id: l.id }, data: { qty: Math.abs(l.qty) - take, lots: Math.max(0, l.lots - partLots) } });
        const partId = await this.repo.addLeg({
          planId: l.planId,
          kind: l.kind,
          mode: l.mode,
          signalOrderId: null, // one leg per order: the closed part does not carry the order id
          trackerId: l.trackerId,
          exchange: l.exchange,
          token: l.token,
          tradingsymbol: l.tradingsymbol,
          lots: partLots,
          qty: take,
          price: l.price,
          underlyingPrice: l.underlyingPrice,
          at: l.at,
          decidedBy: l.decidedBy,
        });
        await this.repo.closeLeg(partId, { closedAt: at, exitPrice: exit, pnl, charges });
      } catch (err) {
        this.logger.error(`[trade-plans] adoption: closing leg ${l.id} on ${plan.id} failed: ${(err as Error).message}`);
      }
    }
  }

  private async adopt(t: TrackerRow, plans: TradePlanRow[], bound: Set<string>, ctx: SweepCtx): Promise<{ created: number; ownerEvents: number }> {
    const none = { created: 0, ownerEvents: 0 };
    const onContract = ctx.orders.filter((o) => this.sameContract(o, t));
    // The hand-off owns a fill it has not had time to book (and an order still working).
    if (onContract.some((o) => this.inFlight(o, ctx.now) || this.freshUnbooked(o, ctx.booked, ctx.now))) return none;
    const appLinked = ctx.orders.some((o) => o.trackerId === t.id && FILLED.includes(o.status));
    const pos = ctx.broker ? ctx.broker.get(keyOf(t.exchange, t.token)) : undefined;
    const signedQty = pos && pos.qty !== 0 ? pos.qty : num(t.qty);

    // The owner took a WATCHING plan's setup by hand on its contract: that plan takes the position.
    if (!appLinked) {
      const candidate = plans.find(
        (p) =>
          (p.status === 'WATCHING' || p.status === 'STOOD_ASIDE') &&
          !bound.has(p.id) &&
          p.body?.contract &&
          this.sameContract(p.body.contract, t) &&
          (expectedSign(p) === null || Math.sign(signedQty) === expectedSign(p)) &&
          (!p.trackerId || !ctx.openTrackers.has(p.trackerId)),
      );
      if (candidate && (await this.bind(candidate, t, signedQty, pos, ctx))) {
        bound.add(candidate.id);
        return { created: 0, ownerEvents: 1 };
      }
    }

    const { contract, underlying } = await this.resolve(t, ctx.now);
    const [thesis, brief] = await Promise.all([
      this.prisma.sentinelThesis.findUnique({ where: { trackerId: t.id } }) as Promise<{ direction: string; invalidation: number | null; targetPrice: number | null; reason: string } | null>,
      this.prisma.tradeBrief.findUnique({ where: { trackerId: t.id } }) as Promise<{ text: string } | null>,
    ]);
    const draft = defaultPlanFromTracker({
      tracker: { id: t.id, userId: t.userId, symbol: t.symbol, exchange: t.exchange, token: t.token, qty: signedQty },
      underlying,
      underlyingRef: null,
      contract,
      thesis: thesis ? { direction: thesis.direction, invalidation: thesis.invalidation ?? null, targetPrice: thesis.targetPrice ?? null, reason: thesis.reason } : null,
      brief: brief?.text ?? null,
      now: ctx.now,
      venueClose: venueCloseAt(t.exchange, ctx.now),
      cfg: this.cfg,
    });
    if (!draft) return none;
    const { row, created } = await this.repo.createForTracker({ ...draft, trackerId: t.id });
    if (!created) return none; // a concurrent sweep / hand-off planned it first (partial unique index)
    await this.repo.appendEvent({
      planId: row.id,
      at: ctx.now,
      actor: 'code',
      kind: 'PLAN_SET',
      payload: { status: row.status, createdBy: row.createdBy, body: row.body as unknown as Record<string, unknown>, adoptedTracker: t.id, owner: !appLinked },
      barTs: null,
      version: row.version,
    });
    await this.ownerLeg(row.id, t, 'ENTRY', Math.abs(signedQty), row.lotsOpen, num(t.entryPrice), ctx.now, appLinked ? 'LIVE' : 'OWNER', appLinked ? 'code' : 'owner');
    return { created: 1, ownerEvents: 0 };
  }

  /** Bind an owner-opened tracker to a WATCHING / STOOD_ASIDE plan on the same contract, then adopt the quantity. */
  private async bind(plan: TradePlanRow, t: TrackerRow, signedQty: number, pos: Position | undefined, ctx: SweepCtx): Promise<boolean> {
    let w: TradePlanRow | null;
    try {
      w = await landPlanFact(this.repo, plan.id, (p) =>
        p.status === 'WATCHING' || p.status === 'STOOD_ASIDE'
          ? {
              patch: { trackerId: t.id },
              events: [{ at: ctx.now, actor: 'owner', kind: 'STATUS', payload: { from: p.status, to: p.status, cause: 'OWNER_OPEN', trackerId: t.id, previousTracker: p.trackerId }, barTs: null }],
            }
          : null,
      );
    } catch (err) {
      this.logger.warn(`[trade-plans] adoption: binding ${t.id} to ${plan.id} failed: ${(err as Error).message}`);
      return false;
    }
    if (!w || w.trackerId !== t.id) return false;
    const r = await this.store.applyOwner(plan.id, { kind: 'OWNER_ADD', qtyDelta: signedQty, brokerQty: signedQty }, ctx.now);
    if (!r.ok) this.logger.warn(`[trade-plans] adoption: OWNER_ADD after binding ${t.id} to ${plan.id} not applied (${r.reason})`);
    const lots = r.ok ? r.plan.lotsOpen : 0;
    await this.ownerLeg(plan.id, t, 'REENTRY', Math.abs(signedQty), lots, num(t.entryPrice) || pos?.ltp || 0, ctx.now);
    this.nudge(plan.id);
    return true;
  }

  private async ownerLeg(
    planId: string,
    t: TrackerRow,
    kind: LegKind,
    qty: number,
    lots: number,
    price: number,
    at: Date,
    mode: LegMode = 'OWNER',
    decidedBy: PlanActor = 'owner',
  ): Promise<void> {
    try {
      await this.repo.addLeg({
        planId,
        kind,
        mode,
        signalOrderId: null,
        trackerId: t.id,
        exchange: t.exchange,
        token: t.token,
        tradingsymbol: t.symbol,
        lots: Math.max(0, Math.round(lots)),
        qty: Math.max(0, Math.round(Math.abs(qty))),
        price: fin(price) ? price : 0,
        underlyingPrice: null,
        at,
        decidedBy,
      });
    } catch (err) {
      this.logger.error(`[trade-plans] adoption: ${kind} leg on ${planId} not written: ${(err as Error).message}`);
    }
  }

  /** The tracker's contract (instrument master via contractByToken) and underlying name. */
  private async resolve(t: TrackerRow, now: Date): Promise<{ contract: PlanContract; underlying: string }> {
    let c: Awaited<ReturnType<typeof contractByToken>> = null;
    try {
      c = await contractByToken(this.prisma, t.exchange, t.token, { at: now, symbol: t.symbol });
    } catch (err) {
      this.logger.warn(`[trade-plans] adoption: instrument lookup for ${t.symbol} failed: ${(err as Error).message}`);
    }
    const sym = up(t.symbol);
    const opt = up(c?.optionType);
    const kind: PlanContract['kind'] = opt === 'CE' || opt === 'PE' ? (opt as 'CE' | 'PE') : sym.endsWith('CE') ? 'CE' : sym.endsWith('PE') ? 'PE' : 'FUT';
    const contract: PlanContract = {
      exchange: t.exchange,
      token: t.token,
      tradingsymbol: t.symbol,
      // 0 = unknown: the plan then carries 1 lot and owner events record LOT_SIZE_UNKNOWN (never a guessed size).
      lotSize: c && fin(c.lotSize) && c.lotSize > 0 ? c.lotSize : 0,
      tick: c && fin(c.tickSize) && c.tickSize > 0 ? c.tickSize : 0.05,
      kind,
      expiry: c?.expiry ? c.expiry.toISOString() : null,
    };
    const underlying = c?.name && String(c.name).trim() ? up(c.name) : underlyingFromSymbol(t.symbol) ?? up(t.symbol);
    return { contract, underlying };
  }

  private nudge(planId: string): void {
    const n: PlanNudge = { planId, reason: 'OWNER' };
    try {
      this.events?.emit(PLAN_NUDGE_EVENT, n);
    } catch (err) {
      this.logger.warn(`[trade-plans] adoption: nudge for ${planId} failed: ${(err as Error).message}`);
    }
  }
}
