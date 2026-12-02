import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { QtyUnit } from '../../sentinel-executor/domain/auto-exit.types';
import { OwnerBrokerSessionProvider } from '../../sentinel-executor/services/owner-broker-session.provider';
import { findOrderByTag, isDeadOrderStatus } from '../../sentinel-executor/domain/exit-order';
import { findOrderFill } from '../../sentinel-executor/domain/exit-fill';
import type { ClassifiedPlacement, UserBrokerSession } from '../../auto-execution/services/per-user-broker-session.factory';
import { answeredPositions, TradeTrackerService } from '../../trade-tracker/services/trade-tracker.service';
import { coreEntryAllowed } from '../../trade-core/risk-wall/kill-gate';
import { isLiveTradingEnabled } from '../../trade-engine/live-trading';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { eventTags } from '../../../common/utils/market-events';
import { SignalTraderRepository } from '../repositories/signal-trader.repository';
import { buildEntryOrder, signalOrderTag, slExitTrigger } from '../domain/execution';
import { fillAlert, rejectAlert } from '../domain/alerts';
import type { EntryPlan } from '../domain/gate';
import type { SignalProduct } from '../domain/signal-trader.config';
import { DESK_GUARD, type DeskGuardPort } from '../../desk-manager/services/desk-guard.service';
import type { GuardState } from '../../desk-manager/domain/desk.types';
import { PLAN_HANDOFF, type PlanHandOffPort } from '../../trade-plans/trade-plans.tokens';
import type { OrderIntent } from '../../trade-plans/domain/plan.types';
import { OrderGateService, orderSourceOf, type OrderSource } from './order-gate.service';

export const SIGNAL_SLEEP = Symbol('SIGNAL_SLEEP');
export type SignalSleep = (ms: number) => Promise<void>;
const defaultSleep: SignalSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Grace before reading the book after a non-definitive placement answer (auto-execution's value). */
const TAG_LOOKUP_DELAY_MS = 2_000;
const POLL_MS = 5_000;
const TRACKER_TRIES = 5;
const TRACKER_RETRY_MS = 3_000;
/** The plan hand-off on a fill is bounded so it never delays the fill alert (M1 Task 11). */
const PLAN_HANDOFF_TIMEOUT_MS = 2_000;

export type PlaceResult =
  | { kind: 'DUPLICATE' }
  | { kind: 'PLACED'; orderRowId: string; brokerOrderId: string }
  | { kind: 'REJECTED' | 'UNCERTAIN' | 'BLOCKED' | 'FAILED'; orderRowId: string | null; reason: string };

export interface PlaceInput {
  decisionId: string;
  ownerUserId: string;
  plan: EntryPlan;
  product: SignalProduct;
  qtyUnit: QtyUnit | null;
  channel: string;
  signalSummary: string;
  fillWaitSec: number;
  /**
   * Called once with the broker's reason when the entry is definitively REJECTED (at placement or
   * later in the order book). The signal trader uses it for the funds/margin → PAPER fallback.
   * A throw is logged, never propagated into the order path.
   */
  onRejected?: (reason: string) => Promise<unknown> | void;
  /**
   * M1 Task 30: called once when the order ended with NO fill and was not rejected — CANCELLED (the fill wait ran out),
   * or still unresolved 10 min after the wait (marked UNCERTAIN). Separate from onRejected, whose legacy meaning (the
   * funds → PAPER fallback) is unchanged. In memory only: a restart's resume() has no hooks (the plan sweep covers that).
   * A throw is logged, never propagated.
   */
  onUnfilled?: (reason: string) => Promise<unknown> | void;
  /**
   * Re-entry watch LIVE mode (2026-11-23, §6a.8): who places the order. Absent (every signal-trader call) = the
   * claim is exactly as before. 'reentry' stores source + the watch key on the claimed signal_orders row (the
   * ordertag keeps the signal executor's 20-char form) so the re-entry caps count it while it is in flight.
   * 'manager' = a desk-manager entry (stored as source 'manager', no watch key).
   */
  source?: 'signal' | 'reentry' | 'manager' | 'plan';
  reentryWatchKey?: string | null;
  /** The contract's underlying ('NIFTY', 'BSE'), for an underlying-scoped desk guard pause; null/absent = unknown. */
  underlying?: string | null;
  /**
   * M1 trade plans (Task 11). A planId or an intent makes this a PLAN order whatever `source` says (orderSourceOf):
   * claimed as source 'plan' with plan_id / plan_intent, and always held to the order gate. Absent = today's behaviour.
   */
  planId?: string | null;
  intent?: OrderIntent;
  /** The underlying's price when the order was decided (the gate-block grade's reference); null/absent = unknown. */
  underlyingPrice?: number | null;
}

/** What the fill path needs to know about who placed the order (absent on every legacy call = a plain entry). */
type PlanIdentity = Partial<Pick<PlaceInput, 'source' | 'planId' | 'intent' | 'underlying' | 'underlyingPrice'>>;
type FillInput = Pick<PlaceInput, 'ownerUserId' | 'plan' | 'channel' | 'signalSummary'> & PlanIdentity;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

class LateBlockError extends Error {}

/**
 * The live entry path for a TAKE (contract §X rule 3). Reuses the app's existing live order plumbing:
 * the owner's borrowed feed session (OwnerBrokerSessionProvider — never a second login over a live
 * feed), `UserBrokerSession.placeOrderClassified` with an `ordertag`, and the SmartAPI rules (the SDK
 * never rejects: `{}`/`{status}` is NOT a rejection → the book is read by our tag).
 *
 * At-most-once: the signal_orders row is CLAIMED (unique decisionId) BEFORE the broker call and is
 * never re-sent. ALWAYS a LIMIT order. The kill switch and LIVE_TRADING_ENABLED are re-checked inside
 * the session, last thing before the call. An unfilled LIMIT is cancelled after `fillWaitSec` (a
 * resting entry would block the sentinel's exits on the contract).
 */
@Injectable()
export class SignalExecutorService {
  private readonly logger = new Logger(SignalExecutorService.name);
  private readonly sleep: SignalSleep;

  constructor(
    private readonly repo: SignalTraderRepository,
    private readonly sessions: OwnerBrokerSessionProvider,
    private readonly trackers: TradeTrackerService,
    @Optional() @Inject(SIGNAL_SLEEP) sleep?: SignalSleep,
    @Optional() @Inject(DESK_GUARD) private readonly guard?: DeskGuardPort,
    // M1 (Task 11): both optional — wired by Task 27. Absent gate: legacy unchanged, plan orders blocked.
    @Optional() private readonly orderGate?: OrderGateService,
    @Optional() @Inject(PLAN_HANDOFF) private readonly planHandoff?: PlanHandOffPort,
  ) {
    this.sleep = sleep ?? defaultSleep;
  }

  async place(i: PlaceInput): Promise<PlaceResult> {
    const order = buildEntryOrder(i.plan, i.product, i.qtyUnit); // throws on anything but a LIMIT
    if (order.orderType !== 'LIMIT') throw new Error('signal entries are LIMIT only');
    const orderTag = signalOrderTag(i.decisionId);
    // Who places it — from the call path (the caller's code-constant source) or plan identity, never an AI field.
    const source: OrderSource = orderSourceOf(i);
    const rowId = await this.repo.claimOrder({
      decisionId: i.decisionId,
      userId: i.ownerUserId,
      exchange: i.plan.exchange,
      token: i.plan.token,
      tradingsymbol: i.plan.tradingsymbol,
      qty: i.plan.qty,
      lots: i.plan.lots,
      side: i.plan.side,
      productType: i.product,
      limitPrice: i.plan.limitPrice,
      sl: i.plan.sl,
      targets: i.plan.targets,
      orderTag,
      ...(source === 'plan'
        ? { source: 'plan' as const, planId: i.planId ?? null, planIntent: i.intent ?? 'ENTRY' }
        : i.source !== undefined
          ? { source: i.source }
          : {}),
      ...(i.reentryWatchKey !== undefined ? { reentryWatchKey: i.reentryWatchKey } : {}),
    });
    if (!rowId) {
      this.logger.warn(`[signal-exec] decision ${i.decisionId} already has an order — nothing sent`);
      return { kind: 'DUPLICATE' };
    }

    // Desk guard (desk-manager plan Task 1): every automatic live entry, after the claim, before the broker.
    // Fails closed — a guard that throws blocks the entry. Absent provider = unchanged behaviour for legacy sources;
    // a plan order with no guard reaches the order gate with guard null (DESK_GUARD_UNAVAILABLE → blocked).
    let guardState: GuardState | null | 'NOT_REQUIRED' = source === 'plan' ? null : 'NOT_REQUIRED';
    if (this.guard) {
      let block: string | null;
      try {
        const g = await this.guard.check(i.ownerUserId, source, i.underlying ?? null, new Date());
        block = g.blocked ? `DESK_GUARD: ${g.reasons.join('; ') || 'blocked'}` : null;
        guardState = g;
      } catch (err) {
        block = `DESK_GUARD: DESK_GUARD_UNAVAILABLE: ${errText(err)}`;
        guardState = null;
      }
      if (block) {
        await this.repo.updateOrder(rowId, { status: 'FAILED', statusReason: `BLOCKED: ${block}` });
        this.logger.warn(`[signal-exec] decision ${i.decisionId} ${i.plan.tradingsymbol} not sent — ${block}`);
        return { kind: 'BLOCKED', orderRowId: rowId, reason: block };
      }
    }

    // THE order gate (M1 Task 11, spec §6.4): binding for plan orders; legacy sources are not evaluated with ORDER_GATE
    // unset (off, the default), only recorded under ORDER_GATE=observe, and bound under ORDER_GATE=enforce. A plan order fails closed when the gate
    // is missing or throws; a legacy order is never stopped by a gate fault.
    let gateBlock: string | null = null;
    if (this.orderGate) {
      try {
        const v = await this.orderGate.check(i, guardState, new Date(), rowId);
        if (!v.ok && v.enforced) gateBlock = `ORDER_GATE ${v.limit}: ${v.detail}`;
      } catch (err) {
        if (source === 'plan') gateBlock = `ORDER_GATE UNKNOWN_INPUT: gate failed: ${errText(err)}`;
        else this.logger.error(`[signal-exec] order gate (observe) failed for ${i.plan.tradingsymbol}: ${errText(err)}`);
      }
    } else if (source === 'plan') {
      gateBlock = 'ORDER_GATE UNKNOWN_INPUT: order gate not wired';
    }
    if (gateBlock) {
      await this.repo.updateOrder(rowId, { status: 'FAILED', statusReason: `BLOCKED: ${gateBlock}` });
      this.logger.warn(`[signal-exec] decision ${i.decisionId} ${i.plan.tradingsymbol} not sent — ${gateBlock}`);
      return { kind: 'BLOCKED', orderRowId: rowId, reason: gateBlock };
    }

    let sent = false;
    let settled: { kind: 'PLACED'; orderId: string } | { kind: 'REJECTED' | 'UNCERTAIN'; reason: string };
    try {
      settled = await this.sessions.withOwnerSession(
        i.ownerUserId,
        async (session) => {
          if (!isLiveTradingEnabled()) throw new LateBlockError('LIVE_TRADING_ENABLED switched off');
          if (!(await coreEntryAllowed('signal-trader', { userId: i.ownerUserId, ref: i.plan.tradingsymbol, recheck: true }))) {
            throw new LateBlockError('core kill switch engaged');
          }
          sent = true;
          let placement: ClassifiedPlacement;
          try {
            placement = await session.placeOrderClassified(order, orderTag);
          } catch (err) {
            placement = { status: 'UNCERTAIN', orderId: '', message: errText(err) };
          }
          return this.settle(session, placement, orderTag);
        },
        { allowEphemeralLogin: true },
      );
    } catch (err) {
      if (err instanceof LateBlockError) {
        await this.repo.updateOrder(rowId, { status: 'FAILED', statusReason: `BLOCKED: ${err.message}` });
        return { kind: 'BLOCKED', orderRowId: rowId, reason: err.message };
      }
      const why = errText(err);
      const status = sent ? 'UNCERTAIN' : 'FAILED';
      await this.repo.updateOrder(rowId, { status, statusReason: `${sent ? 'FAULT_AFTER_SEND' : 'NOT_SENT'}: ${why}` });
      void sendOpsAlert(`signal-order:${rowId}`, rejectAlert({ symbol: i.plan.tradingsymbol, status, reason: `${why}${sent ? ' — the order MAY exist, check the broker' : ''}` }));
      return { kind: sent ? 'UNCERTAIN' : 'FAILED', orderRowId: rowId, reason: why };
    }

    if (settled.kind === 'PLACED') {
      await this.repo.updateOrder(rowId, { status: 'PLACED', brokerOrderId: settled.orderId });
      this.logger.warn(`[signal-exec] PLACED LIMIT ${i.plan.side} ${i.plan.tradingsymbol} x${order.quantity} @ ${i.plan.limitPrice} (order ${settled.orderId}, tag ${orderTag})`);
      void this.followUp(rowId, settled.orderId, orderTag, i).catch((err) =>
        this.logger.error(`[signal-exec] follow-up for ${rowId} failed: ${errText(err)}`),
      );
      return { kind: 'PLACED', orderRowId: rowId, brokerOrderId: settled.orderId };
    }
    await this.repo.updateOrder(rowId, { status: settled.kind, statusReason: settled.reason });
    if (settled.kind === 'REJECTED') await this.notifyRejected(i, settled.reason);
    void sendOpsAlert(
      `signal-order:${rowId}`,
      rejectAlert({ symbol: i.plan.tradingsymbol, status: settled.kind, reason: settled.kind === 'UNCERTAIN' ? `${settled.reason} — the order MAY exist, check the broker` : settled.reason }),
    );
    return { kind: settled.kind, orderRowId: rowId, reason: settled.reason };
  }

  private async notifyRejected(i: Pick<PlaceInput, 'onRejected' | 'plan'>, reason: string): Promise<void> {
    if (!i.onRejected) return;
    try {
      await i.onRejected(reason);
    } catch (err) {
      this.logger.error(`[signal-exec] rejection hook for ${i.plan.tradingsymbol} failed: ${errText(err)}`);
    }
  }

  /** Classified answer → settlement; only a non-definitive answer reads the book, by OUR tag. Never re-sends. */
  private async settle(session: UserBrokerSession, p: ClassifiedPlacement, tag: string) {
    if (p.status === 'PLACED') return { kind: 'PLACED' as const, orderId: p.orderId };
    if (p.status === 'REJECTED') return { kind: 'REJECTED' as const, reason: p.message };
    await this.sleep(TAG_LOOKUP_DELAY_MS);
    let book: unknown[] | null = null;
    try {
      book = answeredPositions(await session.getOrderBookEnvelope());
    } catch {
      book = null;
    }
    if (book === null) return { kind: 'UNCERTAIN' as const, reason: `ORDER_BOOK_NOT_ANSWERED: ${p.message}` };
    const mine = findOrderByTag(book, tag);
    if (!mine) return { kind: 'UNCERTAIN' as const, reason: `TAG_NOT_IN_ORDER_BOOK: ${p.message}` };
    if (isDeadOrderStatus(mine.status)) return { kind: 'REJECTED' as const, reason: mine.text || p.message };
    return { kind: 'PLACED' as const, orderId: mine.orderId || `tag:${tag}` };
  }

  /** Read our order from the book until it fills, dies, or the wait ends (then cancel it). */
  private async notifyUnfilled(i: Pick<PlaceInput, 'onUnfilled' | 'plan'>, reason: string): Promise<void> {
    if (!i.onUnfilled) return;
    try {
      await i.onUnfilled(reason);
    } catch (err) {
      this.logger.error(`[signal-exec] unfilled hook for ${i.plan.tradingsymbol} failed: ${errText(err)}`);
    }
  }

  async followUp(rowId: string, brokerOrderId: string, tag: string, i: FillInput & Pick<PlaceInput, 'fillWaitSec' | 'onRejected' | 'onUnfilled'>): Promise<void> {
    const deadline = Date.now() + i.fillWaitSec * 1000;
    let cancelSent = false;
    for (let n = 0; n < 400; n++) {
      await this.sleep(POLL_MS);
      let rows: unknown[] | null = null;
      try {
        rows = await this.sessions.withOwnerSession(i.ownerUserId, async (s) => answeredPositions(await s.getOrderBookEnvelope()));
      } catch (err) {
        this.logger.warn(`[signal-exec] order book read failed for ${rowId}: ${errText(err)}`);
      }
      if (rows) {
        const byId = brokerOrderId.startsWith('tag:') ? null : findOrderFill(rows, brokerOrderId);
        const byTag = findOrderByTag(rows, tag);
        const status = byId?.status ?? byTag?.status ?? '';
        const filledQty = byId?.filledQty ?? null;
        if (status === 'complete') {
          await this.onFill(rowId, byId?.averagePrice ?? i.plan.limitPrice, filledQty ?? i.plan.qty, byId?.fillAt ?? new Date(), 'FILLED', i);
          return;
        }
        if (status === 'rejected' || status === 'cancelled') {
          if (filledQty && filledQty > 0) {
            await this.onFill(rowId, byId?.averagePrice ?? i.plan.limitPrice, filledQty, byId?.fillAt ?? new Date(), 'PARTIAL', i);
          } else {
            const st = status === 'rejected' ? 'REJECTED' : 'CANCELLED';
            const reason = byId?.text || byTag?.text || (cancelSent ? `unfilled after ${i.fillWaitSec} s — cancelled` : status);
            await this.repo.updateOrder(rowId, { status: st, statusReason: reason });
            void sendOpsAlert(`signal-order:${rowId}`, rejectAlert({ symbol: i.plan.tradingsymbol, status: st, reason }));
            if (st === 'REJECTED') await this.notifyRejected(i, reason);
            else await this.notifyUnfilled(i, reason);
          }
          return;
        }
      }
      if (!cancelSent && Date.now() >= deadline && !brokerOrderId.startsWith('tag:')) {
        cancelSent = true;
        try {
          const c = await this.sessions.withOwnerSession(i.ownerUserId, (s) => s.cancelOrderClassified('NORMAL', brokerOrderId));
          this.logger.warn(`[signal-exec] cancel of unfilled ${brokerOrderId}: ${c.status} ${c.message}`);
        } catch (err) {
          this.logger.warn(`[signal-exec] cancel of ${brokerOrderId} failed: ${errText(err)}`);
        }
      }
      if (Date.now() > deadline + 10 * 60_000) {
        await this.repo.updateOrder(rowId, { status: 'UNCERTAIN', statusReason: 'order state unresolved 10 min after the fill wait' });
        void sendOpsAlert(`signal-order:${rowId}`, rejectAlert({ symbol: i.plan.tradingsymbol, status: 'UNCERTAIN', reason: 'order state unresolved — check the broker' }));
        await this.notifyUnfilled(i, 'order state unresolved 10 min after the fill wait (UNCERTAIN)');
        return;
      }
    }
  }

  /**
   * Fill → the sentinel watches it: the tracker is created by the standard reconcile (positions read),
   * the signal plan becomes the USER thesis (SL = invalidation, T1 = target), and the SL becomes an
   * explicit exitTrigger the price-trigger watch arms.
   */
  async onFill(
    rowId: string,
    price: number,
    qty: number,
    at: Date,
    status: 'FILLED' | 'PARTIAL',
    i: FillInput,
  ): Promise<void> {
    await this.repo.updateOrder(rowId, { status, fillPrice: price, fillQty: Math.round(qty), filledAt: at });
    const handOff = await this.handOff(rowId, price, at, i, qty);
    void sendOpsAlert(
      `signal-fill:${rowId}`,
      fillAlert({ symbol: i.plan.tradingsymbol, side: i.plan.side, qty, price, sl: i.plan.sl, slArmed: handOff }),
    );
  }

  async handOff(rowId: string, price: number, at: Date, i: FillInput, fillQty?: number): Promise<string> {
    let tracker = await this.repo.findOpenTracker(i.ownerUserId, i.plan.token);
    for (let n = 0; !tracker && n < TRACKER_TRIES; n++) {
      try {
        await this.trackers.backfill(i.ownerUserId, { positionsOnly: true });
      } catch (err) {
        this.logger.warn(`[signal-exec] tracker reconcile failed: ${errText(err)}`);
      }
      tracker = await this.repo.findOpenTracker(i.ownerUserId, i.plan.token);
      if (!tracker) await this.sleep(TRACKER_RETRY_MS);
    }
    if (!tracker) {
      await this.repo.updateOrder(rowId, { statusReason: 'NO_TRACKER: SL not handed to the sentinel' });
      return 'NOT HANDED OFF — no trade tracker appeared; watch this position manually';
    }
    const p = i.plan;
    const t = p.targets;
    const intent: OrderIntent = i.intent ?? 'ENTRY';
    if (intent === 'ADD') {
      // Spec §6.5: an ADD fill joins the broker's net position; the plan keeps its own SL / thesis (never overwritten).
      await this.repo.updateOrder(rowId, { trackerId: tracker.id });
      await this.notifyPlan(rowId, price, at, i, tracker.id, fillQty, intent);
      return `ADD leg on plan ${i.planId ?? '?'} (tracker ${tracker.id}) — the plan's SL and thesis are kept`;
    }
    await this.repo.writeThesis({
      trackerId: tracker.id,
      userId: i.ownerUserId,
      direction: p.side === 'BUY' ? 'LONG' : 'SHORT',
      reason: `Telegram signal (${i.channel}): ${i.signalSummary}. Entry ${price}, SL ${p.sl}, targets ${t.length ? t.join(' / ') : 'none'}.`,
      levelPrice: price,
      targetPrice: t[0] ?? null,
      invalidation: p.sl,
    });
    const verdictId = await this.repo.recordSlVerdict({
      userId: i.ownerUserId,
      trackerId: tracker.id,
      symbol: tracker.symbol,
      reason: `Signal entry plan (${i.channel}): exit if ${p.tradingsymbol} ${p.side === 'BUY' ? '<' : '>'} ${p.sl} (signal SL).`,
      invalidationPoint: `${p.tradingsymbol} ${p.side === 'BUY' ? 'below' : 'above'} ${p.sl}`,
      exitTrigger: slExitTrigger(p, { price, at: at.toISOString() }),
      // Event-day tags (EVENT:<NAME>): a live signal order has no trades row, so no entryTags column.
      packet: { source: 'signal-trader', orderId: rowId, entry: price, sl: p.sl, targets: t, tags: eventTags(at) },
    });
    await this.repo.updateOrder(rowId, { trackerId: tracker.id, slVerdictId: verdictId });
    await this.notifyPlan(rowId, price, at, i, tracker.id, fillQty, intent);
    return `thesis set; SL trigger proposed (verdict ${verdictId}) — armed by the price-trigger watch`;
  }

  /** M1 plan hand-off: every entry-side fill is reported to the plan store. A throw is logged, never fails the fill. */
  private async notifyPlan(rowId: string, price: number, at: Date, i: FillInput, trackerId: string, fillQty: number | undefined, intent: OrderIntent): Promise<void> {
    if (!this.planHandoff) return;
    const p = i.plan;
    const qty = typeof fillQty === 'number' && Number.isFinite(fillQty) && fillQty > 0 ? fillQty : p.qty;
    // Lots in proportion to the planned qty (unit-agnostic: the book's filled qty is in the order's own unit).
    const lots = p.qty > 0 && qty !== p.qty ? Math.max(0, Math.round((p.lots * qty) / p.qty)) : p.lots;
    const sym = String(p.tradingsymbol ?? '').toUpperCase();
    const kind: 'CE' | 'PE' | 'FUT' = sym.endsWith('CE') ? 'CE' : sym.endsWith('PE') ? 'PE' : 'FUT';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const call = this.planHandoff.onEntryFill({
        userId: i.ownerUserId,
        trackerId,
        orderRowId: rowId,
        planId: i.planId ?? null,
        intent,
        source: orderSourceOf(i),
        price,
        qty,
        lots,
        at,
        contract: { exchange: p.exchange, token: p.token, tradingsymbol: p.tradingsymbol, lotSize: p.lotSize, tick: p.tickSize, kind, expiry: null },
        side: p.side,
        sl: p.sl,
        targets: [...p.targets],
        underlying: i.underlying ?? null,
        underlyingPrice: i.underlyingPrice ?? null,
      });
      // Bounded: a slow plan store never delays the fill alert. A late failure is still logged.
      call.catch((err) => this.logger.error(`[signal-exec] plan hand-off for ${rowId} (${intent}) failed late: ${errText(err)}`));
      const timeout = new Promise<'TIMEOUT'>((resolve) => {
        timer = setTimeout(() => resolve('TIMEOUT'), PLAN_HANDOFF_TIMEOUT_MS);
      });
      if ((await Promise.race([call, timeout])) === 'TIMEOUT') {
        this.logger.error(`[signal-exec] plan hand-off for ${rowId} (${intent}) timed out after ${PLAN_HANDOFF_TIMEOUT_MS} ms`);
      }
    } catch (err) {
      this.logger.error(`[signal-exec] plan hand-off for ${rowId} (${intent}) failed: ${errText(err)}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Graceful recovery: resume follow-ups of orders sent before a restart. */
  async resume(rows: Array<{ id: string; brokerOrderId: string | null; orderTag: string; userId: string; exchange: string; token: string; tradingsymbol: string; side: string; qty: number; lots: number | null; limitPrice: number; sl: number; targets: unknown; planId?: string | null; planIntent?: string | null; source?: string | null }>, fillWaitSec: number): Promise<void> {
    for (const r of rows) {
      if (!r.brokerOrderId) continue;
      const plan = {
        exchange: r.exchange, token: r.token, tradingsymbol: r.tradingsymbol, side: r.side as 'BUY' | 'SELL',
        qty: r.qty, lots: r.lots ?? r.qty, limitPrice: r.limitPrice, sl: r.sl,
        targets: Array.isArray(r.targets) ? (r.targets as number[]) : [],
      } as EntryPlan;
      // A plan order keeps its plan identity across a restart (an ADD fill must never overwrite the plan's SL).
      const intent: OrderIntent | undefined = r.planIntent === 'ENTRY' || r.planIntent === 'ADD' || r.planIntent === 'REENTRY' ? r.planIntent : undefined;
      const planned = r.source === 'plan' || (typeof r.planId === 'string' && r.planId !== '') || intent !== undefined
        ? { source: 'plan' as const, planId: r.planId ?? null, intent: intent ?? ('ENTRY' as const) }
        : {};
      void this.followUp(r.id, r.brokerOrderId, r.orderTag, { ownerUserId: r.userId, plan, channel: 'resumed', signalSummary: r.tradingsymbol, fillWaitSec, ...planned }).catch((err) =>
        this.logger.error(`[signal-exec] resumed follow-up ${r.id} failed: ${errText(err)}`),
      );
    }
  }
}
