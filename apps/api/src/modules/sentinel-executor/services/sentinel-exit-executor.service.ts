// apps/api/src/modules/sentinel-executor/services/sentinel-exit-executor.service.ts
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AUTHORITY_STATE, OWNER_ESCALATION, type AuthorityStatePort, type OwnerEscalationPort } from '../../exit-authority/exit-authority.tokens';
import { isPaperTrackerId } from '../domain/exit-authority';
import { HARD_RISK_ALARM_RULES, isHardRiskExit } from '../domain/hard-risk-exit';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { ExitFailureAlerts, exitFailStreakFrom, scrubBrokerMessage } from '../domain/exit-failure-alert';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { OrderRequest } from '../../../common/interfaces/broker-adapter.interface';
import type {
  ClassifiedCancel,
  ClassifiedPlacement,
  ModifyOrderRequest,
  UserBrokerSession,
} from '../../auto-execution/services/per-user-broker-session.factory';
import { desiredFloorStop, floorStopTag, planFloorStop, restingFloorStop, type RestingStop } from '../domain/floor-broker-sl';
import { answeredPositions } from '../../trade-tracker/services/trade-tracker.service';
import type { SessionClock } from '../../market-hub/session-clock';
import { UNKNOWN_FATE_REASONS, type AiExitStatus, type AutoExitConfig } from '../domain/auto-exit.types';
import {
  protectiveCancelState,
  protectiveOrdersFor,
  type ProtectiveOrder,
  aiExitOrderTag,
  findOrderByTag,
  hasOpenOrderFor,
  hasPriorAiExit,
  isFlat,
  isMarketRefusal,
  isTerminalOrderStatus,
  istDayStartUtc,
  limitFallbackPrice,
  planExitOrder,
  tickRupees,
} from '../domain/exit-order';
import {
  CANCEL_CONFIRM_STEPS_MS,
  OWNER_CANCEL_CONFIRM_STEPS_MS,
  READ_RETRY_BACKOFF_MS,
  READ_RETRY_WINDOW_MS,
  TAG_LOOKUP_DELAY_MS,
} from '../domain/claim-timing';
import { findOrderFill, type OrderFill } from '../domain/exit-fill';
import { evaluateGuards, isHeld } from '../domain/guards';
import {
  describeOwnerOrders,
  isOwnerExitOrder,
  ownerExitOrdersFor,
  ownerOrderShape,
  withOwnerFacts,
  type CancellableOrder,
} from '../domain/owner-orders';
import type { FloorBrokerSlAt } from '../domain/floor-broker-sl';
import type { ExitTrigger } from '../domain/manual-exit';
import {
  AiExitExecutionRepository,
  type AiExitPatch,
  type PendingVerdict,
} from '../repositories/ai-exit-execution.repository';
import { FeedSessionNotReadyError, NoFeedSessionError, OwnerBrokerSessionProvider } from './owner-broker-session.provider';
import { parseExitDisciplineConfig } from '../../exit-discipline/config';
import { bypassRecord, gateSummary, isBlocking } from '../../exit-discipline/decision';
import type { GateRecordV1 } from '../../exit-discipline/types';
import { ExitGateService, type GateContext } from './exit-gate.service';
import { AI_EXIT_SESSION_CLOCK, AI_EXIT_SLEEP } from './executor.tokens';

export { AI_EXIT_SESSION_CLOCK, AI_EXIT_SLEEP } from './executor.tokens';
/** Only stamps the cfg block of a `BYPASS: DISABLED` gate record; the live cfg lives in ExitGateService. */
const DISABLED_CFG = parseExitDisciplineConfig({ EXIT_DISCIPLINE_ENABLED: 'false' });
export type Sleep = (ms: number) => Promise<void>;
export type AiExitOutcome = { status: AiExitStatus | 'DUPLICATE'; reason?: string };

export interface ExecuteOptions {
  /**
   * MANUAL only: the OWNER asked for this exit (the app's Exit button, the Telegram Exit / bx tap). Under
   * TRADE_AGENT_AUTHORITY=live only such an exit may cancel the owner's resting orders (owner ruling 2026-11-27).
   */
  ownerInitiated?: boolean;
}

/** FLOOR_BROKER_SL live: one position's stop request (FloorBrokerSlService builds it from the cycle's floor). */
export interface FloorStopIntent {
  trackerId: string; symbol: string; exchange: string; token: string; trackerQty: number; entryTime: Date | null;
  lotSize: number | null;
  /** Contract tick in rupees (tickRupees of the instrument row by exchange + tradingsymbol). */
  tick: number;
  /** The armed noise floor; null ⇒ nothing to rest. */
  floor: number | null;
  /** Upstream eligibility (fresh armed noise floor, SENTINEL-owned, not held, allow-listed user). */
  eligible: { ok: true } | { ok: false; reason: string };
}
export interface FloorStopResult {
  trackerId: string;
  action: 'PLACE' | 'MODIFY' | 'CANCEL' | 'KEEP' | 'NONE' | 'FILLED' | 'ERROR';
  reason?: string;
  side?: 'BUY' | 'SELL'; trigger?: number; limit?: number; prevTrigger?: number; quantity?: number; productType?: string;
  ltp?: number; orderId?: string; brokerStatus?: string | null; brokerMessage?: string; fillPrice?: number;
}
/** One syncFloorStops pass's settings. `at` (FLOOR_BROKER_SL_AT) absent = noise. */
export interface FloorStopSyncConfig { limitTicks: number; modifyMinSec: number; exit: AutoExitConfig; at?: FloorBrokerSlAt }
/** An exit waits at most this long for a floor-stop change in flight on its position (then goes anyway). */
export const STOP_IDLE_WAIT_MS = 20_000;
const STOP_IDLE_POLL_MS = 250;
/** F3: one blocked-exit (OPEN_ORDER_EXISTS) owner message per tracker per 10 min. */
export const BLOCKED_ALERT_COOLDOWN_MS = 10 * 60_000;
/** Spacing between two floor-stop writes in one pass (Angel: ≤ 10 req/s overall). */
const STOP_WRITE_SPACING_MS = 250;

/** Plan R10: order-book checks at +2 s, +5 s, +10 s after placing. */
const CONFIRM_STEPS_MS = [2_000, 3_000, 5_000];
/** Reason prefix for every outcome that leaves a position whose protective order we cancelled unexited. */
export const UNPROTECTED_AFTER_CANCEL = 'UNPROTECTED_AFTER_CANCEL';
/** EXIT_CANCEL_OWNER_ORDERS: an owner order in the exit's way could not be cancelled (or not confirmed in 5 s). SKIPPED, retried next pass. */
export const OWNER_ORDER_CANCEL_FAILED = 'OWNER_ORDER_CANCEL_FAILED';
/** FLOOR_BROKER_SL_AT=ceiling: an owner exit-side order rests on the contract — the ceiling stop is kept / not placed. */
export const OWNER_ORDER_RESTING = 'OWNER_ORDER_RESTING';
/** FLOOR_BROKER_SL_AT=ceiling: the owner's own stop covers the full position — our ceiling stop is cancelled / not placed. */
export const OWNER_STOP_PROTECTS = 'OWNER_STOP_PROTECTS';

type Tracker = { id: string; userId: string; status: string; kind: string; exchange: string; token: string; symbol: string; qty: number; entryTime?: Date | null };
type Inst = { tickSize: number | null; lotSize: number | null } | null;
type PreCheck =
  | { kind: 'ok'; order: OrderRequest; ltp: number; unitVerified: boolean }
  /**
   * Orders to cancel before the exit. `via` 'protective': AI_AUTO_EXIT_CANCEL_PROTECTIVE's scan (unchanged);
   * 'owner': EXIT_CANCEL_OWNER_ORDERS — the owner's exit-side orders (plus our own floor stop) on the contract.
   */
  | { kind: 'protective'; via: 'protective' | 'owner'; order: OrderRequest; ltp: number; unitVerified: boolean; orders: CancellableOrder[] }
  | { kind: 'skip'; reason: string; detail?: string }
  | { kind: 'fail'; reason: string; detail?: string };
type OkCheck = Extract<PreCheck, { kind: 'ok' }>;

/**
 * Per-verdict state threaded through the flow. `sent` flips the moment placeOrder
 * is invoked; `cancelSent` the moment a cancel of a protective order is invoked.
 */
interface Run {
  id: string;
  v: PendingVerdict;
  cfg: AutoExitConfig;
  inst: Inst;
  sent: boolean;
  /** E5: wall clock immediately before the (last) placeOrder call; null until one is sent. */
  sentAt: Date | null;
  cancelSent: boolean;
  trigger: ExitTrigger;
  /** The `now` the guards judged the verdict's age against. */
  now: Date;
  /** Wall clock (Date.now) when the attempt started: read retries are budgeted from here. */
  startedMs: number;
  /** EXIT_CANCEL_OWNER_ORDERS: "cancelled owner order …", appended to every later row brokerMessage (see `noted`). */
  ownerNote?: string;
}

/** One broker read: its rows, or null when not answered after `attempts` tries (`detail` says why). */
type ReadResult = { rows: unknown[] | null; attempts: number; detail: string };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/**
 * Why an envelope is not an answer, from the broker's own status / errorcode /
 * message only (never the request, credentials or tokens). SDK shapes: `{}` on a
 * network error or its 7 s timeout, `{status:<http>,message}` on an HTTP error,
 * `{status:false,message,errorcode}` on an Angel refusal.
 */
function unansweredDetail(envelope: unknown): string {
  if (envelope == null) return 'no answer (empty)';
  if (Array.isArray(envelope)) return 'no answer (empty array)';
  if (typeof envelope !== 'object') return 'no answer (unexpected shape)';
  const e = envelope as Record<string, unknown>;
  const parts: string[] = [];
  if (e.status !== undefined) parts.push(`status ${String(e.status)}`);
  const code = e.errorcode ?? e.errorCode;
  if (code != null && code !== '') parts.push(`errorcode ${String(code)}`);
  if (typeof e.message === 'string' && e.message) parts.push(`"${e.message}"`);
  if (e.status === true || e.success === true) parts.push('unreadable data');
  return (parts.length > 0 ? parts.join(' ') : 'no answer (empty)').slice(0, 200);
}
/** Angel's expired-session answer: `errorcode AG8001 "Invalid Token"`. */
const isInvalidToken = (detail: string | undefined) => /AG8001|invalid token/i.test(detail ?? '');
/** Consecutive auth failures for one user before the loud one-time ERROR. */
const AUTH_ALERT_AFTER = 3;

/**
 * Thrown from inside the lease when the FIRST positions read answered AG8001 —
 * before anything was cancelled or sent — so the lease is released and the
 * attempt can be retried once on a re-logged-in session.
 */
class SessionTokenExpiredError extends Error {}

/** A non-ok check's reason. `protective` only comes back from a check that may cancel; elsewhere it is an open order. */
const refusal = (pre: Exclude<PreCheck, { kind: 'ok' }>) => (pre.kind === 'protective' ? 'OPEN_ORDER_EXISTS' : pre.reason);
/** "AI exit (verdict cm…: thesis broken)" — the exit an owner order is cancelled for. */
const exitFor = (run: Run) => `${run.trigger} exit (verdict ${run.v.id}: ${String(run.v.reason ?? '').slice(0, 160)})`;
/**
 * A brokerMessage with the owner orders cancelled to make room for this exit appended (unchanged when none).
 * Final review I-2: used on EVERY row write after a cancel (PLACED, REJECTED, FAILED, SKIPPED), so no outcome
 * loses the record; the message is cut, never the note.
 */
function noted(run: Run, message: string): string;
function noted(run: Run, message: string | null | undefined): string | null | undefined;
function noted(run: Run, message: string | null | undefined): string | null | undefined {
  const note = run.ownerNote?.slice(0, 500);
  if (!note) return message;
  if (!message) return note;
  const room = 500 - note.length - 3;
  return room > 0 ? `${message.slice(0, room)} | ${note}` : note;
}
/** The non-terminal orders resting on one contract, for the owner's blocked-exit alert: "123 (LIMIT SELL 75 @ 120.5)". */
function openOrdersOn(book: unknown[], exchange: string, token: string): string {
  const up = (x: unknown) => String(x ?? '').toUpperCase();
  return (book as Array<Record<string, unknown>>)
    .filter((o) => String(o?.symboltoken ?? '') === token && up(o?.exchange) === up(exchange)
      && !isTerminalOrderStatus(String(o?.status ?? o?.orderstatus ?? '')))
    .map((o) => {
      const px = Number(o?.price) > 0 ? ` @ ${String(o.price)}` : '';
      const trg = Number(o?.triggerprice) > 0 ? ` trg ${String(o.triggerprice)}` : '';
      return `${String(o?.orderid ?? '?')} (${String(o?.ordertype ?? '?')} ${String(o?.transactiontype ?? '?')} ${String(o?.quantity ?? '?')}${px}${trg})`;
    })
    .join(', ')
    .slice(0, 300);
}
/** "SL1 (STOPLOSS_MARKET SELL 100), T1 (LIMIT SELL 100)" */
const describeProtective = (orders: ProtectiveOrder[]) =>
  orders.map((o) => `${o.orderId} (${o.orderType} ${o.side} ${o.quantity})`).join(', ');

/**
 * Spec §5 for ONE verdict. Never throws (except when the database itself fails,
 * which leaves the row CLAIMED for the R8 sweep): every path ends in exactly one
 * terminal row status and one `[ai-exit]` log line. Claim first, broker second.
 *
 * The core kill switch is deliberately NOT consulted (CLAUDE.md §9: exits are
 * never blocked).
 */
@Injectable()
export class SentinelExitExecutor {
  private readonly logger = new Logger(SentinelExitExecutor.name);
  private readonly capWarned = new Set<string>();
  /** userId → consecutive AG8001 failures that survived a re-login. */
  private readonly authFailStreak = new Map<string, number>();
  /** One Telegram ops alert per tracker per 30 min when an exit ends FAILED (prod 10-14..19: 471 silent FAILED rows). */
  private readonly failureAlerts = new ExitFailureAlerts(exitFailStreakFrom(process.env.AI_EXIT_FAIL_ALERT_STREAK));
  /** trackerId → exit attempts running on it (FLOOR_BROKER_SL never touches its stop meanwhile). */
  private readonly exitBusy = new Map<string, number>();
  /** trackerIds whose floor stop is being changed right now (an exit waits for it, bounded). */
  private readonly stopBusy = new Set<string>();
  /** trackerId → ms of our last write to its floor stop (the modify rate limit). */
  private readonly stopChangedAt = new Map<string, number>();
  /** FLOOR_BROKER_SL_AT=ceiling: trackers already warned "ceiling stop blocked by owner order" (once per tracker). */
  private readonly ceilingBlockWarned = new Set<string>();
  /** Exit authority: execution rows whose OPEN_ORDER_EXISTS block already went to the owner (once per row; bounded). */
  private readonly blockedEscalated = new Set<string>();
  /** F3: trackerId → ms (the attempt's `now`) of its last blocked-exit owner message (one per tracker per BLOCKED_ALERT_COOLDOWN_MS; bounded). */
  private readonly blockedAlertedAt = new Map<string, number>();

  constructor(
    private readonly repo: AiExitExecutionRepository,
    private readonly prisma: PrismaService,
    private readonly sessions: OwnerBrokerSessionProvider,
    @Inject(AI_EXIT_SESSION_CLOCK) private readonly clock: Pick<SessionClock, 'isOpen' | 'minutesToClose' | 'tradingWindow'>,
    @Inject(AI_EXIT_SLEEP) private readonly sleep: Sleep,
    private readonly gate: ExitGateService,
    // Trade agent exit authority (absent / off ⇒ today): live ⇒ the exit gate is facts only, and a confirmed exit
    // blocked by the owner's resting order goes to the owner (never cancelled for them).
    @Optional() @Inject(AUTHORITY_STATE) private readonly authority?: AuthorityStatePort,
    @Optional() @Inject(OWNER_ESCALATION) private readonly escalation?: OwnerEscalationPort,
  ) {}

  /** TRADE_AGENT_AUTHORITY is live for this tracker (bound, live, not a paper tracker). */
  private authorityLive(trackerId: string): boolean {
    if (isPaperTrackerId(trackerId)) return false;
    try {
      return this.authority?.isLive() === true;
    } catch {
      return false;
    }
  }

  /**
   * F3: is this exit hard-risk (isHardRiskExit)? Its alarm rule is read from trade_alarms: a HARD_LOSS / HARD_LOSS_FAST
   * alarm on the tracker that is still active (OPEN, or SNOOZED with the snooze run out — what the hard-loss backstop
   * exits on) or that THIS verdict answered (the exit router answers the open alarms with the agent's EXIT before it
   * executes), with the same snooze condition, so an owner Hold survives the router's answer.
   * Never on a HOLD-list position or a price trigger. Never throws: an unreadable alarm table is not hard
   * risk (today's no-cancel, OPEN_ORDER_EXISTS → the owner is told).
   */
  private async hardRiskExit(v: PendingVerdict, trigger: ExitTrigger, cfg: AutoExitConfig, now: Date): Promise<boolean> {
    if (trigger === 'PRICE_TRIGGER' || isHeld(cfg.hold, { id: v.trackerId, symbol: v.symbol })) return false;
    let alarmRule: string | null = null;
    try {
      const rows = (await this.prisma.tradeAlarm.findMany({
        where: {
          trackerId: v.trackerId,
          rule: { in: [...HARD_RISK_ALARM_RULES] },
          OR: [
            { status: 'OPEN' },
            { status: 'SNOOZED', OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }] },
            // The router answers SNOOZED alarms too (OPEN_STATUSES) and keeps snoozedUntil: an owner Hold still
            // running is not hard risk even after this verdict answered it (final review 2026-12-01).
            { answerVerdictId: v.id, OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }] },
          ],
        },
        select: { rule: true },
        take: 1,
      })) as Array<{ rule: string }>;
      alarmRule = rows[0]?.rule ?? null;
    } catch (err) {
      this.logger.warn(`[ai-exit] alarms of ${v.symbol} (${v.trackerId}) unreadable — not treated as hard risk: ${errText(err)}`);
    }
    const hard = isHardRiskExit({ promptVersion: v.promptVersion ?? null, reason: v.reason, trigger, alarmRule });
    if (hard) {
      this.logger.warn(`[ai-exit] hard-risk exit (${alarmRule ?? 'rule stamp'}) on ${v.symbol} — may cancel the owner's exit-side order (owner OK 2026-11-30) — verdict ${v.id}`);
    }
    return hard;
  }

  async process(v: PendingVerdict, cfg: AutoExitConfig, now: Date = new Date()): Promise<AiExitOutcome> {
    // 1. CLAIM — the idempotency anchor. Nothing touches the broker before this.
    const id = await this.repo.claim(v, cfg.mode);
    if (!id) return { status: 'DUPLICATE' };
    return this.execute(id, v, cfg, now, 'AI');
  }

  /**
   * Steps 2–7 for an attempt whose row `id` the caller has ALREADY claimed.
   * 'MANUAL' (the owner's "Exit now", ManualExitService): always live whatever
   * AI_AUTO_EXIT_MODE says (still refused when the exchange's qty unit is not
   * configured), the AI switch/allow-list/age/cap guards do not apply, every
   * position and order-book guard does, and the ordertag prefix is 'am'.
   */
  async execute(
    id: string, v: PendingVerdict, aiCfg: AutoExitConfig, now: Date = new Date(), trigger: ExitTrigger = 'AI',
    opts: ExecuteOptions = {},
  ): Promise<AiExitOutcome> {
    // FLOOR_BROKER_SL: an exit and a floor-stop change never overlap on one position. The exit marks the
    // tracker busy (syncFloorStops leaves it alone) and first waits — bounded, exits are never blocked — for
    // a stop change already in flight, so its order-book read sees the stop and cancels it as protective.
    const key = v.trackerId;
    this.exitBusy.set(key, (this.exitBusy.get(key) ?? 0) + 1);
    try {
      for (let waited = 0; this.stopBusy.has(key) && waited < STOP_IDLE_WAIT_MS; waited += STOP_IDLE_POLL_MS) {
        await this.sleep(STOP_IDLE_POLL_MS);
      }
      return await this.executeAttempt(id, v, aiCfg, now, trigger, opts.ownerInitiated === true);
    } finally {
      const n = (this.exitBusy.get(key) ?? 1) - 1;
      if (n > 0) this.exitBusy.set(key, n);
      else this.exitBusy.delete(key);
    }
  }

  private async executeAttempt(
    id: string, v: PendingVerdict, aiCfg: AutoExitConfig, now: Date, trigger: ExitTrigger, ownerInitiated: boolean,
  ): Promise<AiExitOutcome> {
    let cfg: AutoExitConfig = trigger === 'MANUAL' ? { ...aiCfg, mode: 'live' } : aiCfg;
    // TRADE_AGENT_AUTHORITY=live (spec §4.5b, owner 2026-11-27 "keep me alerting"): only an OWNER-initiated exit (the
    // app's Exit button, the Telegram Exit / bx tap: MANUAL + ownerInitiated) may cancel the owner's order. Every other
    // exit — AI, price trigger, and MANUAL without ownerInitiated (backstops, supreme exits, the desk manager's direct
    // fallback) — ignores EXIT_CANCEL_OWNER_ORDERS and AI_AUTO_EXIT_CANCEL_PROTECTIVE, so OPEN_ORDER_EXISTS goes to the
    // owner (blockedExit). Off ⇒ unchanged for every caller.
    // F3 (owner OK 2026-11-30): a HARD-RISK exit (alarm rule HARD_LOSS / HARD_LOSS_FAST: a hard money limit is already
    // breached) keeps both switches, so it cancels the owner's EXIT-SIDE order on the same contract (the exit-side-only
    // filters of domain/owner-orders.ts unchanged; a HOLD-list position never cancels).
    const ownerAction = trigger === 'MANUAL' && ownerInitiated;
    if (!ownerAction && (cfg.cancelOwnerOrders === true || cfg.cancelProtective) && this.authorityLive(v.trackerId)
      && !(await this.hardRiskExit(v, trigger, cfg, now))) {
      cfg = { ...cfg, cancelOwnerOrders: false, cancelProtective: false };
    }

    // 2. GUARDS — DB + clock only.
    const tracker = (await this.prisma.tradeTracker.findUnique({ where: { id: v.trackerId } })) as Tracker | null;
    const [countedToday, inFlight] = await Promise.all([
      trigger === 'MANUAL' ? Promise.resolve(0) : this.repo.countCountedSince(v.userId, istDayStartUtc(now), cfg.mode),
      this.repo.hasInFlight(v.trackerId, id, now, tracker
        ? { userId: v.userId, exchange: String(tracker.exchange ?? '').toUpperCase(), token: String(tracker.token ?? '') }
        : undefined),
    ]);
    const g = evaluateGuards({
      config: cfg, now, verdict: v, tracker, countedToday, inFlight, trigger,
      isOpen: (ex, at) => this.clock.isOpen(ex, at),
    });
    if (!g.ok) {
      if (g.reason === 'DAILY_CAP') this.warnCapOnce(v.userId, now);
      return this.finish(id, v, 'SKIPPED', g.reason);
    }
    const t = tracker as Tracker;

    // Instrument tick + lot size (R5, R16), read once, outside the broker lease.
    let inst: Inst;
    try {
      // The position's OWN contract row: by tradingsymbol first. Tokens are REUSED after expiry (prod 2026-11-06:
      // NFO token of BHARTIARTL23NOV262100CE is also BANKINDIA25AUG26137.5CE, lot 5200) — an unordered token
      // findFirst read BANKINDIA's lot, and every exit of the BHARTIARTL call (91 attempts, from a green floor
      // break at 09:43 to MAX_LOSS at −₹4k) was refused as LOT_SIZE_MISMATCH. Never by token alone: with no row of
      // its own, DIVISLAB23NOV2611500PE read a dead FORTIS row, lot 775, and 17 exits were refused (2026-11-09).
      // No row means no caller lot, and planExitOrder uses the broker position's own lot size.
      inst = (await this.prisma.instrument.findFirst({
        where: { exchange: t.exchange, symbol: t.symbol },
        orderBy: { updatedAt: 'desc' },
        select: { tickSize: true, lotSize: true },
      })) as Inst;
    } catch (err) {
      return this.finish(id, v, 'FAILED', 'INSTRUMENT_READ', { brokerMessage: errText(err) });
    }

    // Exit discipline (plan R8): AI verdicts only — MANUAL and PRICE_TRIGGER never reach the gate (E2).
    // Started now so its DB reads overlap the session lease and the broker reads below.
    // The gate can only PREVENT an AI sell; load never rejects and is bounded (fail-open).
    const gated = trigger === 'AI';
    // TRADE_AGENT_AUTHORITY=live (spec §4.3.4): the gate no longer blocks the agent's confirmed EXIT. Its facts are
    // still computed and stored on the row (`gate`, marked gateFacts) for review; off ⇒ the gate blocks as today.
    const gateFactsOnly = gated && this.authorityLive(v.trackerId);
    const gateLoad: Promise<GateContext> | null = gated && this.gate.enabled() ? this.gate.load(v, now) : null;
    // Never an unhandled rejection if the lease fails before the gate is awaited (gateRecord still sees any rejection).
    gateLoad?.catch(() => undefined);

    const run: Run = { id, v, cfg, inst, sent: false, sentAt: null, cancelSent: false, trigger, now, startedMs: Date.now() };

    // 3–7. BROKER — one session lease, tier chosen once (ruling R1).
    let outcome: AiExitOutcome;
    const attempt = () => this.sessions.withOwnerSession<AiExitOutcome>(v.userId, async (s, source) => {
        await this.repo.update(id, { sessionSource: source });
        const first = await this.preOrderCheck(s, t, run, true);
        if (first.kind === 'fail' && first.reason === 'BROKER_READ' && isInvalidToken(first.detail) && !run.sent && !run.cancelSent) {
          throw new SessionTokenExpiredError(first.detail ?? 'AG8001');
        }
        if (first.kind === 'skip' && first.reason === OWNER_ORDER_CANCEL_FAILED) return this.ownerCancelFailed(run, first.detail ?? '');
        if (first.kind === 'skip' && first.reason === 'OPEN_ORDER_EXISTS' && !ownerAction && this.escalation && this.authorityLive(v.trackerId)) {
          const out = await this.finish(id, v, 'SKIPPED', first.reason);
          this.escalateBlocked(id, v, first.detail, now);
          return out;
        }
        if (first.kind === 'skip' || first.kind === 'fail') {
          return first.kind === 'skip'
            ? this.finish(id, v, 'SKIPPED', first.reason)
            : this.finish(id, v, 'FAILED', first.reason, first.detail ? { brokerMessage: first.detail } : {});
        }
        // Exit gate (plan R7/R8): after the first pre-order check, BEFORE the plan write's
        // consequences — the dry-run branch, any protective cancel and the order. A blocked
        // verdict ends SKIPPED here: nothing is cancelled, nothing is sent.
        const gate = gated ? await this.gateRecord(gateLoad, first, t, now) : null;
        if (gateFactsOnly && gate) {
          const facts: GateRecordV1 & { gateFacts: true } = { ...gate, gateFacts: true };
          await this.recordPlan(id, first.order, first.ltp, { gate: facts });
          this.logger.log(`[exit-gate] facts only (TRADE_AGENT_AUTHORITY=live, not applied): ${gateSummary(gate)} — ${v.symbol} verdict ${v.id}`);
        } else {
          await this.recordPlan(id, first.order, first.ltp, gate ? { gate } : {});
        }
        if (!gateFactsOnly && gate && isBlocking(gate)) {
          this.logger.log(`[exit-gate] ${gateSummary(gate)} — ${v.symbol} verdict ${v.id}`);
          return this.finish(id, v, 'SKIPPED', gate.outcome);
        }
        if (!gateFactsOnly && gate && gate.outcome === 'PASS') {
          this.logger.log(`[exit-gate] ${gateSummary(gate)} — ${v.symbol} verdict ${v.id}`);
        }

        if (cfg.mode === 'dry-run') {
          const sell = `${first.order.side} ${first.order.quantity} ${first.order.symbol} (${first.order.positionType}) at MARKET`;
          const what = first.kind !== 'protective'
            ? `would ${sell}`
            : first.via === 'owner'
              ? `would cancel owner order(s) ${describeOwnerOrders(first.orders)} then ${sell}`
              : `would cancel protective ${describeProtective(first.orders)} then ${sell}`;
          // R16: the table has no flag column, so an unverified unit is stated in the reason.
          const reason = first.unitVerified ? what : `UNIT_UNVERIFIED: ${what}`;
          this.logger.log(`[ai-exit] DRY-RUN ${reason} — verdict ${v.id}: ${v.reason}`);
          await this.repo.update(id, { status: 'DRY_RUN', reason });
          return { status: 'DRY_RUN', reason };
        }
        // Belt and braces: planExitOrder never returns an unverified plan in live mode.
        // Checked BEFORE any cancel, so an unconfigured unit never strips a stop-loss.
        if (!first.unitVerified) return this.finish(id, v, 'SKIPPED', `QTY_UNIT_UNCONFIGURED:${first.order.exchange}`);

        let pre: OkCheck;
        if (first.kind === 'protective') {
          const c = await this.cancelProtective(s, t, run, first.orders, first.via);
          if (c.kind === 'stop') return c.outcome;
          pre = c.pre;
          await this.recordPlan(id, pre.order, pre.ltp);
        } else {
          pre = first;
        }
        const o = pre.order;

        const r = await this.place(s, run, o, 'M');
        this.logger.log(`[ai-exit] LIVE MARKET ${o.side} ${o.quantity} ${o.symbol} → ${r.status} ${r.orderId || ''} (${r.message}) — verdict ${v.id}`);
        if (r.status === 'PLACED' && r.orderId) {
          await this.repo.update(id, { status: 'PLACED', brokerOrderId: r.orderId, brokerMessage: noted(run, r.message), orderSentAt: run.sentAt ?? undefined });
          return this.confirm(s, run, o, r.orderId, 'M');
        }
        return this.settleUnplaced(s, run, o, r, 'M');
      }, { allowEphemeralLogin: cfg.mode === 'live' });
    try {
      try {
        outcome = await attempt();
      } catch (err) {
        if (!(err instanceof SessionTokenExpiredError)) throw err;
        // Angel's ~6 AM reset kills the JWT while the feed socket keeps streaming
        // (prod 2026-10-19: 419 exits failed AG8001 in one day). Re-login, retry ONCE.
        this.logger.warn(`[ai-exit] broker session token rejected (${err.message}) — re-logging in and retrying once — ${v.symbol} verdict ${v.id}`);
        if (!(await this.sessions.reloginOwner(v.userId))) {
          return this.flagUnprotected(run, await this.authFailed(id, v, `${err.message}; re-login failed`));
        }
        try {
          outcome = await attempt();
        } catch (again) {
          if (!(again instanceof SessionTokenExpiredError)) throw again;
          return this.flagUnprotected(run, await this.authFailed(id, v, `${again.message}; still rejected after re-login`));
        }
      }
      this.authFailStreak.delete(v.userId);
    } catch (err) {
      if (err instanceof FeedSessionNotReadyError) {
        // Owner decision: refuse rather than a second Angel login over the live feed.
        return this.finish(id, v, 'SKIPPED', 'FEED_SESSION_NOT_READY', { brokerMessage: err.message }, true);
      }
      if (err instanceof NoFeedSessionError) {
        // Review fix 3: dry-run never logs in to Angel; it rehearses on the warm feed only.
        return this.finish(id, v, 'SKIPPED', 'NO_FEED_SESSION', { brokerMessage: err.message });
      }
      // Once an order has been sent, any later fault means its fate is unknown.
      outcome = await this.finish(id, v, 'FAILED', run.sent ? 'ORDER_UNCERTAIN' : 'SESSION', { brokerMessage: noted(run, errText(err)) });
    }
    return this.flagUnprotected(run, outcome);
  }

  /**
   * An attempt the broker refused with AG8001 even after a re-login (or whose
   * re-login failed). After AUTH_ALERT_AFTER in a row for a user, ONE loud ERROR
   * (there is no outbound notification channel yet) — never one per verdict.
   */
  private async authFailed(id: string, v: PendingVerdict, detail: string): Promise<AiExitOutcome> {
    const n = (this.authFailStreak.get(v.userId) ?? 0) + 1;
    this.authFailStreak.set(v.userId, n);
    if (n === AUTH_ALERT_AFTER) {
      this.logger.error(
        `[ai-exit] BROKER SESSION DEAD for user ${v.userId}: ${n} exits in a row refused "Invalid Token" ` +
          `even after re-login — AI exits are NOT reaching the broker. Reconnect Angel One. Last: ${v.symbol} (${detail})`,
      );
      void sendOpsAlert(
        `broker-session-dead:${v.userId}`,
        `GrW ALERT: AI exits are NOT reaching the broker — ${n} in a row refused "Invalid Token" even after re-login. ` +
          `Reconnect Angel One. Last: ${v.symbol}.`,
      );
    }
    return this.finish(id, v, 'FAILED', 'BROKER_AUTH', { brokerMessage: detail.slice(0, 200) });
  }

  /**
   * TRADE_AGENT_AUTHORITY=live, spec §4.5b: a confirmed exit refused OPEN_ORDER_EXISTS goes to the owner at once
   * (Telegram Exit / Hold) — the owner's order is never cancelled for them. Once per execution row, and (F3, prod
   * 2026-11-30: 12 alerts in 11 min on one GOLDM position) at most once per tracker per BLOCKED_ALERT_COOLDOWN_MS;
   * never awaited, never throws (an alert problem cannot change the attempt's outcome).
   */
  private escalateBlocked(id: string, v: PendingVerdict, detail: string | undefined, now: Date): void {
    if (!this.escalation || this.blockedEscalated.has(id)) return;
    this.blockedEscalated.add(id);
    if (this.blockedEscalated.size > 1_000) this.blockedEscalated.delete(this.blockedEscalated.values().next().value as string);
    // The attempt's injected `now` (the executor's clock), not the wall clock.
    const nowMs = now.getTime();
    const last = this.blockedAlertedAt.get(v.trackerId);
    if (last !== undefined && nowMs - last < BLOCKED_ALERT_COOLDOWN_MS) {
      this.logger.warn(`[ai-exit] blocked exit on ${v.symbol} (execution ${id}): owner already told ${Math.round((nowMs - last) / 1000)} s ago — not re-sent`);
      return;
    }
    this.blockedAlertedAt.delete(v.trackerId);
    this.blockedAlertedAt.set(v.trackerId, nowMs);
    if (this.blockedAlertedAt.size > 1_000) this.blockedAlertedAt.delete(this.blockedAlertedAt.keys().next().value as string);
    const escalation = this.escalation;
    void Promise.resolve()
      .then(() => escalation.blockedExit({
        userId: v.userId, trackerId: v.trackerId, symbol: v.symbol, reason: String(v.reason ?? '').slice(0, 500),
        detail: `OPEN_ORDER_EXISTS: ${detail || 'an open order rests on the contract'} (execution ${id}, verdict ${v.id})`.slice(0, 500),
      }))
      .catch((err) => this.logger.warn(`[ai-exit] owner escalation for ${v.symbol} execution ${id} failed: ${errText(err)}`));
  }

  /**
   * The exit-gate record for an AI verdict. Never throws: the gate may only
   * PREVENT a sell, so any fault here fails OPEN (BYPASS: FACTS_UNREADABLE)
   * instead of ending the attempt FAILED.
   */
  private async gateRecord(
    gateLoad: Promise<GateContext> | null, first: { order: OrderRequest; ltp: number }, t: Tracker, now: Date,
  ): Promise<GateRecordV1> {
    if (!gateLoad) return bypassRecord('DISABLED', DISABLED_CFG, now);
    try {
      return this.gate.decide(await gateLoad, {
        ltpNow: first.ltp, productType: first.order.positionType ?? null, exchange: String(t.exchange ?? '').toUpperCase(), now,
      });
    } catch (err) {
      this.logger.warn(`[exit-gate] gate faulted — failing OPEN: ${errText(err)}`);
      return bypassRecord('FACTS_UNREADABLE', DISABLED_CFG, now, errText(err));
    }
  }

  /** The planned order, with the positions LTP the pre-check saw (E5 `orderLtp`). */
  private recordPlan(id: string, o: OrderRequest, ltp: number, extra: AiExitPatch = {}): Promise<void> {
    return this.repo.update(id, {
      exchange: o.exchange, token: o.token, side: o.side, quantity: o.quantity,
      productType: o.positionType, orderType: 'MARKET',
      ...(Number.isFinite(ltp) && ltp > 0 ? { orderLtp: ltp } : {}), ...extra,
    });
  }

  /** An exit's placement. Marks the run as sent before the call. */
  private place(s: UserBrokerSession, run: Run, o: OrderRequest, leg: 'M' | 'L'): Promise<ClassifiedPlacement> {
    run.sent = true;
    run.sentAt = new Date();
    return this.sendOrder(s, o, aiExitOrderTag(run.v.id, leg, run.trigger));
  }

  /** The ONLY call site of placeOrder (exits via `place`, the floor stop via syncFloorStops). */
  private sendOrder(s: UserBrokerSession, o: OrderRequest, tag: string): Promise<ClassifiedPlacement> {
    return s.placeOrderClassified(o, tag);
  }

  /** The ONLY call site of cancelOrder. Marks the run (an exit's; null for the floor stop) as cancel-sent before the call. */
  private cancel(s: UserBrokerSession, run: Run | null, p: Pick<ProtectiveOrder, 'variety' | 'orderId'>): Promise<ClassifiedCancel> {
    if (run) run.cancelSent = true;
    return s.cancelOrderClassified(p.variety, p.orderId);
  }

  /** The ONLY call site of modifyOrder (FLOOR_BROKER_SL trailing its own stop). */
  private modifyResting(s: UserBrokerSession, m: ModifyOrderRequest): Promise<ClassifiedCancel> {
    if (!s.modifyOrderClassified) return Promise.resolve({ status: 'UNCERTAIN', message: 'this broker session cannot modify orders' });
    return s.modifyOrderClassified(m);
  }

  /**
   * FLOOR_BROKER_SL live: bring each position's resting stop in line with its armed floor, on ONE lease and
   * ONE fresh positions + order-book read for the user. Quantity, product and side come from the broker row
   * (planExitOrder, as for an exit); the LTP the placeability test uses is the broker's. Nothing is written
   * when: either read is unanswered; an exit is running or of unknown fate on the position; any order other
   * than our stop is open on the contract (two stops = a double sell — ours is cancelled instead); the position
   * is flat (ours is cancelled). Never throws; every write's answer is re-read from the book by our ordertag.
   */
  async syncFloorStops(
    userId: string, intents: FloorStopIntent[], cfg: FloorStopSyncConfig, now: Date = new Date(),
  ): Promise<FloorStopResult[]> {
    if (intents.length === 0) return [];
    try {
      return await this.sessions.withOwnerSession(userId, async (s) => {
        const positions = await this.rows(() => s.getPositionsEnvelope());
        const book = positions ? await this.rows(() => s.getOrderBookEnvelope()) : null;
        if (!positions || !book) return intents.map((i) => ({ trackerId: i.trackerId, action: 'ERROR' as const, reason: 'BROKER_READ' }));
        const out: FloorStopResult[] = [];
        let wrote = false;
        for (const i of intents) {
          if (this.exitBusy.has(i.trackerId)) { out.push({ trackerId: i.trackerId, action: 'KEEP', reason: 'EXIT_IN_FLIGHT' }); continue; }
          this.stopBusy.add(i.trackerId);
          try {
            if (wrote) await this.sleep(STOP_WRITE_SPACING_MS);
            const r = await this.syncOneStop(s, userId, i, positions, book, cfg, now);
            if (r.action === 'PLACE' || r.action === 'MODIFY' || r.action === 'CANCEL') wrote = true;
            out.push(r);
          } catch (err) {
            out.push({ trackerId: i.trackerId, action: 'ERROR', reason: 'SYNC_FAULT', brokerMessage: errText(err).slice(0, 200) });
          } finally {
            this.stopBusy.delete(i.trackerId);
          }
        }
        return out;
      }, { allowEphemeralLogin: true });
    } catch (err) {
      return intents.map((i) => ({ trackerId: i.trackerId, action: 'ERROR' as const, reason: 'SESSION', brokerMessage: errText(err).slice(0, 200) }));
    }
  }

  private async syncOneStop(
    s: UserBrokerSession, userId: string, i: FloorStopIntent, positions: unknown[], book: unknown[],
    cfg: FloorStopSyncConfig, now: Date,
  ): Promise<FloorStopResult> {
    const base = { trackerId: i.trackerId };
    const exchange = String(i.exchange).toUpperCase();
    const stop = restingFloorStop(book, i.trackerId);
    if (stop.kind === 'complete') {
      return { ...base, action: 'FILLED', orderId: stop.orderId, brokerStatus: 'complete', fillPrice: stop.averagePrice, quantity: stop.filledQty };
    }
    const plan = planExitOrder(positions, { exchange, token: i.token, trackerQty: i.trackerQty, lotSize: i.lotSize }, { mode: 'live', qtyUnit: cfg.exit.qtyUnits[exchange] });
    // A stop resting on a FLAT position would open a fresh one: it is cancelled whatever else is going on.
    // Otherwise an exit running / of unknown fate, or an exit order of ours on the book: hands off entirely.
    const flat = !plan.ok && plan.reason === 'ALREADY_FLAT';
    if (!flat) {
      if (await this.repo.hasInFlight(i.trackerId, '', now, { userId, exchange, token: i.token })) return { ...base, action: 'KEEP', reason: 'EXIT_IN_FLIGHT' };
      if (hasPriorAiExit(book, exchange, i.token, i.entryTime)) return { ...base, action: 'KEEP', reason: 'EXIT_ORDER_ON_BOOK' };
    }
    const tag = floorStopTag(i.trackerId);
    const otherRows = (book as Array<Record<string, unknown>>).filter((o) =>
      String(o?.symboltoken ?? '') === i.token && String(o?.exchange ?? '').toUpperCase() === exchange
      && String(o?.ordertag ?? '') !== tag && !isTerminalOrderStatus(String(o?.status ?? o?.orderstatus ?? '')));
    const others = otherRows.length > 0;
    // FLOOR_BROKER_SL_AT=ceiling + EXIT_CANCEL_OWNER_ORDERS, when every other open order is the owner's on the exit side:
    //  - all of them TARGETS (LIMIT on the profit side of LTP): a resting ceiling stop is KEPT (no longer cancelled);
    //    none is placed while they rest (two resting exits = a double exit). WARN once per tracker.
    //  - the owner's own STOP (SL / SL-M, trigger on the loss side) covering the full position, the rest targets:
    //    the owner's stop protects — ours is cancelled / not placed (OWNER_STOP_PROTECTS). WARN once per tracker.
    //  - any other shape: today's rule (OTHER_OPEN_ORDER cancels ours).
    // The executor's code exit cancels the owner orders when an exit is needed.
    let ownerStopProtects = false;
    if (others && i.eligible.ok && plan.ok && cfg.at === 'ceiling' && cfg.exit.cancelOwnerOrders === true
      && otherRows.every((o) => isOwnerExitOrder(o, plan.order.side))) {
      const shapes = otherRows.map((o) => ownerOrderShape(o, plan.order.side, plan.ltp, plan.order.quantity));
      const ids = otherRows.map((o) => String(o?.orderid ?? '?')).join(',');
      const warnOnce = (text: string) => {
        if (this.ceilingBlockWarned.has(i.trackerId)) return;
        this.ceilingBlockWarned.add(i.trackerId);
        this.logger.warn(`[floor-sl] ${text}`);
      };
      if (shapes.every((x) => x === 'target') && (stop.kind !== 'open' || stop.quantity <= plan.order.quantity)) {
        // (A resting stop now BIGGER than the position — a target part-filled — falls to today's rule: cancelled.)
        warnOnce(`ceiling stop blocked by owner order ${ids} on ${i.symbol} — owner target(s) resting: ours kept if resting, not placed otherwise (double-exit risk)`);
        if (stop.kind === 'open') {
          return { ...base, action: 'KEEP', reason: OWNER_ORDER_RESTING, ltp: plan.ltp, side: stop.side, trigger: stop.trigger, limit: stop.limit, quantity: stop.quantity };
        }
        return { ...base, action: 'NONE', reason: OWNER_ORDER_RESTING, ltp: plan.ltp };
      }
      if (shapes.includes('full-stop') && shapes.every((x) => x === 'target' || x === 'full-stop')) {
        warnOnce(`ceiling stop blocked by owner order ${ids} on ${i.symbol} — the owner's own stop covers the full position: ours cancelled / not placed`);
        ownerStopProtects = true;
      }
    }
    const eligible = !i.eligible.ok ? i.eligible : !plan.ok ? { ok: false as const, reason: plan.reason }
      : ownerStopProtects ? { ok: false as const, reason: OWNER_STOP_PROTECTS }
      : others ? { ok: false as const, reason: 'OTHER_OPEN_ORDER' } : { ok: true as const };
    const desired = plan.ok
      ? desiredFloorStop({ side: plan.netQty > 0 ? 'LONG' : 'SHORT', floor: i.floor ?? NaN, ltp: plan.ltp, tick: i.tick, limitTicks: cfg.limitTicks, quantity: plan.order.quantity })
      : null;
    const resting: RestingStop | null = stop.kind === 'open'
      ? { side: stop.side, trigger: stop.trigger, limit: stop.limit, quantity: stop.quantity, changedAt: this.stopChangedAt.get(i.trackerId) ?? 0 }
      : null;
    const action = planFloorStop({ eligible, desired, resting, tick: i.tick, nowMs: now.getTime(), modifyMinSec: cfg.modifyMinSec });
    const ltp = plan.ok ? plan.ltp : undefined;
    if (action.kind === 'KEEP' || action.kind === 'NONE') {
      return { ...base, action: action.kind, reason: action.reason, ltp, ...(resting ? { side: resting.side, trigger: resting.trigger, limit: resting.limit, quantity: resting.quantity } : {}) };
    }
    // Re-checked right before the write: JS runs this check and the send with nothing in between.
    if (this.exitBusy.has(i.trackerId)) return { ...base, action: 'KEEP', reason: 'EXIT_IN_FLIGHT' };

    if (action.kind === 'CANCEL') {
      const open = stop as Extract<typeof stop, { kind: 'open' }>;
      const r = await this.cancel(s, null, { variety: open.variety || 'STOPLOSS', orderId: open.orderId });
      this.stopChangedAt.set(i.trackerId, Date.now());
      this.logger.warn(`[floor-sl] LIVE CANCEL ${open.orderId} on ${i.symbol} (${action.reason}) → ${r.status} (${r.message})`);
      return { ...base, action: 'CANCEL', reason: action.reason, orderId: open.orderId, brokerMessage: `${r.status}: ${r.message}`.slice(0, 200),
        brokerStatus: await this.stopStatus(s, i.trackerId), side: open.side, trigger: open.trigger, limit: open.limit, quantity: open.quantity, ltp };
    }
    const d = action.desired;
    const o = plan as Extract<typeof plan, { ok: true }>;
    const order: OrderRequest = { ...o.order, side: d.side, quantity: d.quantity, orderType: 'STOPLOSS', price: d.limit, triggerPrice: d.trigger, variety: 'STOPLOSS' };
    const fields = { side: d.side, trigger: d.trigger, limit: d.limit, quantity: d.quantity, productType: o.order.positionType, ltp };
    if (action.kind === 'PLACE') {
      const r = await this.sendOrder(s, order, tag);
      this.stopChangedAt.set(i.trackerId, Date.now());
      this.logger.warn(`[floor-sl] LIVE PLACE ${d.side} ${d.quantity} ${o.order.symbol} SL-L trigger ${d.trigger} limit ${d.limit} → ${r.status} ${r.orderId || ''} (${r.message})`);
      return { ...base, action: 'PLACE', ...fields, orderId: r.orderId || undefined, brokerMessage: `${r.status}: ${r.message}`.slice(0, 200), brokerStatus: await this.stopStatus(s, i.trackerId) };
    }
    const open = stop as Extract<typeof stop, { kind: 'open' }>;
    const r = await this.modifyResting(s, { ...order, orderId: open.orderId, variety: 'STOPLOSS' });
    this.stopChangedAt.set(i.trackerId, Date.now());
    this.logger.log(`[floor-sl] LIVE MODIFY ${open.orderId} ${o.order.symbol} trigger ${open.trigger} → ${d.trigger} (qty ${open.quantity} → ${d.quantity}) → ${r.status} (${r.message})`);
    return { ...base, action: 'MODIFY', ...fields, prevTrigger: open.trigger, orderId: open.orderId, brokerMessage: `${r.status}: ${r.message}`.slice(0, 200), brokerStatus: await this.stopStatus(s, i.trackerId) };
  }

  /** Our stop's status in a fresh book after a write (the answer is never trusted on its own). Null when unread. */
  private async stopStatus(s: UserBrokerSession, trackerId: string): Promise<string | null> {
    await this.sleep(TAG_LOOKUP_DELAY_MS);
    const book = await this.rows(() => s.getOrderBookEnvelope());
    if (!book) return null;
    const mine = findOrderByTag(book, floorStopTag(trackerId));
    return mine ? `${mine.status}${mine.status === 'rejected' && mine.text ? `: ${mine.text}` : ''}`.slice(0, 200) : 'not in book';
  }

  /**
   * Cancel protective then exit (AI_AUTO_EXIT_CANCEL_PROTECTIVE, 2026-10-13).
   * 1. Intent on the row (reason CANCELLING_PROTECTIVE:<ids>, brokerMessage keeps
   *    the ids even if the R8 sweep later overwrites the reason) BEFORE any cancel.
   * 2. Cancel each order; the cancel ANSWER is never trusted — the order book is
   *    re-read (+1 s, +3 s, +6 s) until every order is terminal. Still open or
   *    unknown (book unanswered) ⇒ FAILED: CANCEL_UNCERTAIN, no exit is sent.
   * 3. ANY fill (whole or part) on a cancelled order, either path ⇒ SKIPPED OWNER_ORDER_FILLED, no exit this
   *    pass (positions may lag the book; the next pass exits only what is left — final review I-1).
   * 4. Otherwise fresh positions + order book (no second cancel): flat ⇒ SKIPPED ALREADY_FLAT; anything else
   *    refusing ⇒ FAILED UNPROTECTED_AFTER_CANCEL:<reason>; ok ⇒ the normal exit of the FRESH |netqty|.
   *
   * `via` 'owner' (EXIT_CANCEL_OWNER_ORDERS, 2026-11-25): the same steps for the owner's exit-side orders, with
   * intent CANCELLING_OWNER_ORDERS:<ids>; the cancel must be confirmed from the book within 5 s
   * (OWNER_CANCEL_CONFIRM_STEPS_MS, one read per step) or the attempt ends SKIPPED OWNER_ORDER_CANCEL_FAILED —
   * no exit sent, loud, retried on the next pass.
   * Either way, with EXIT_CANCEL_OWNER_ORDERS on, every confirmed-cancelled owner order is recorded (log line,
   * ops alert, and every later brokerMessage of the row via `noted`) before the exit is sent.
   */
  private async cancelProtective(
    s: UserBrokerSession, t: Tracker, run: Run, orders: CancellableOrder[], via: 'protective' | 'owner' = 'protective',
  ): Promise<{ kind: 'stop'; outcome: AiExitOutcome } | { kind: 'ok'; pre: OkCheck }> {
    const { id, v } = run;
    const owner = via === 'owner';
    const ids = orders.map((o) => o.orderId);
    if (owner) {
      const what = describeOwnerOrders(orders);
      await this.repo.update(id, {
        reason: `CANCELLING_OWNER_ORDERS:${ids.join(',')}`,
        brokerMessage: `cancelling owner order(s) ${what} to make room for the ${exitFor(run)}`.slice(0, 500),
      });
      this.logger.warn(`[ai-exit] cancelling owner order(s) ${what} on ${v.symbol} to make room for the ${exitFor(run)}`);
    } else {
      const what = describeProtective(orders);
      await this.repo.update(id, {
        reason: `CANCELLING_PROTECTIVE:${ids.join(',')}`,
        brokerMessage: `cancelling protective ${what} before the exit`,
      });
      this.logger.warn(`[ai-exit] cancelling protective ${what} on ${v.symbol} before the exit — verdict ${v.id}`);
    }

    const answers: string[] = [];
    for (const p of orders) {
      const r = await this.cancel(s, run, p);
      answers.push(`${p.orderId}: ${r.status} (${r.message})`);
      this.logger.log(`[ai-exit] cancel ${p.orderId} → ${r.status} (${r.message}) — verdict ${v.id}`);
    }

    let state: { open: string[]; filled: string[] } | null = null;
    let lastBook: unknown[] = [];
    for (const step of owner ? OWNER_CANCEL_CONFIRM_STEPS_MS : CANCEL_CONFIRM_STEPS_MS) {
      await this.sleep(step);
      // Owner path: one read per step, so "confirmed within 5 s" holds (no read retry stretches it).
      const book = owner ? await this.rows(() => s.getOrderBookEnvelope()) : (await this.readRows(run, 'order book', () => s.getOrderBookEnvelope())).rows;
      if (book) { state = protectiveCancelState(book, ids); lastBook = book; }
      if (state && state.open.length === 0) break;
    }
    if (owner && (!state || state.open.length > 0)) {
      const still = state ? state.open.join(',') : ids.join(',');
      return { kind: 'stop', outcome: await this.ownerCancelFailed(run, `not confirmed cancelled within 5 s: ${still}; ${answers.join('; ')}`) };
    }
    if (!state || state.open.length > 0) {
      const still = state ? state.open.join(',') : ids.join(',');
      this.logger.warn(
        `[ai-exit] !!! CANCEL_UNCERTAIN on ${v.symbol}: protective order(s) ${still} not confirmed cancelled — ` +
          `NO exit was sent. The position may be partly unprotected AND unexited: check Angel now. Cancel answers: ${answers.join('; ')}`,
      );
      return { kind: 'stop', outcome: await this.finish(id, v, 'FAILED', 'CANCEL_UNCERTAIN', {
        brokerMessage: `still open/unknown: ${still}; ${answers.join('; ')}`.slice(0, 500),
      }) };
    }

    if (state.filled.length > 0) {
      // Review fix (owner path) + final review I-1 (protective path too — prod runs
      // AI_AUTO_EXIT_CANCEL_PROTECTIVE=true, so the owner's usual SL/LIMIT is caught here as 'protective'):
      // an order traded, wholly or partly, while we cancelled it. Angel's positions are not atomic with its
      // order book — a lagging read would sell the old qty ON TOP of that fill (a reversed / naked position).
      // Send nothing this pass; the next pass re-reads positions fresh and exits only what is left.
      this.recordOwnerCancels(run, orders, state.filled, false);
      return { kind: 'stop', outcome: await this.ownerOrderFilled(run, state.filled, lastBook) };
    }

    this.recordOwnerCancels(run, orders, state.filled);

    const pre = await this.preOrderCheck(s, t, run, false);
    if (pre.kind === 'skip' && pre.reason === 'ALREADY_FLAT') {
      return { kind: 'stop', outcome: await this.finish(id, v, 'SKIPPED', 'ALREADY_FLAT', { brokerMessage: noted(run, undefined) }) };
    }
    if (pre.kind !== 'ok') {
      return { kind: 'stop', outcome: await this.finish(id, v, 'FAILED', `${UNPROTECTED_AFTER_CANCEL}:${refusal(pre)}`, { brokerMessage: noted(run, undefined) }) };
    }
    return { kind: 'ok', pre };
  }

  /**
   * EXIT_CANCEL_OWNER_ORDERS: an owner order in the exit's way could not be cancelled or the cancel was not
   * confirmed. SKIPPED (no exit sent; nothing in flight, so the next pass retries), never silent: WARN with the
   * order id(s) and the broker's answers, the row's brokerMessage, and (live) an ops alert.
   */
  private async ownerCancelFailed(run: Run, detail: string): Promise<AiExitOutcome> {
    const { id, v } = run;
    // Review fix: once a cancel request went out the order may already be gone — never imply it still rests.
    const what = run.cancelSent
      ? 'cancel sent, not confirmed — your order may be gone; check Angel'
      : 'your order resting at Angel could not be cancelled';
    this.logger.warn(
      `[ai-exit] !!! ${OWNER_ORDER_CANCEL_FAILED} on ${v.symbol} (tracker ${v.trackerId}): ${what} (${detail}) — NO exit was sent; ` +
        `retried on the next pass. verdict ${v.id}`,
    );
    if (run.cfg.mode === 'live') {
      void sendOpsAlert(
        `owner-order-cancel-failed:${v.trackerId}`,
        `GrW ALERT: exit of ${v.symbol} is BLOCKED — ${what} (${scrubBrokerMessage(detail, 300)}). No exit was sent; it retries next pass.`,
      ).catch(() => undefined);
    }
    const msg = run.cancelSent ? `cancel sent, not confirmed — order may be gone: ${detail}` : detail;
    return this.finish(id, v, 'SKIPPED', OWNER_ORDER_CANCEL_FAILED, { brokerMessage: msg.slice(0, 500) }, true);
  }

  /**
   * Review fix: an order traded (wholly or partly) while we were cancelling it to exit. No exit this pass —
   * positions may lag the book — SKIPPED OWNER_ORDER_FILLED with each order id + filled qty, WARN + (live) alert.
   * Not in flight: the next pass re-reads positions fresh and exits only what is left.
   */
  private async ownerOrderFilled(run: Run, filled: string[], book: unknown[]): Promise<AiExitOutcome> {
    const { id, v } = run;
    const qty = (oid: string) => {
      const r = (book as Array<Record<string, unknown>>).find((o) => String(o?.orderid ?? '').trim() === oid);
      const shares = Number(r?.filledshares);
      if (Number.isFinite(shares) && shares > 0) return String(shares);
      return String(r?.status ?? '').toLowerCase() === 'complete' && r?.quantity != null ? String(r.quantity) : '?';
    };
    const fills = filled.map((oid) => `${oid} filled ${qty(oid)}`).join(', ');
    const what = `order(s) traded while being cancelled (${fills}) — no exit sent this pass (positions may lag); ` +
      'the next pass re-reads positions and exits only what is left';
    this.logger.warn(`[ai-exit] OWNER_ORDER_FILLED on ${v.symbol} (tracker ${v.trackerId}): ${what}. verdict ${v.id}`);
    if (run.cfg.mode === 'live') {
      void sendOpsAlert(
        `owner-order-filled:${v.trackerId}`,
        `GrW: on ${v.symbol} your order ${fills} at Angel while GrW was cancelling it to exit. No exit sent this pass; the next pass exits only what is left.`,
      ).catch(() => undefined);
    }
    return this.finish(id, v, 'SKIPPED', 'OWNER_ORDER_FILLED', { brokerMessage: noted(run, what.slice(0, 500)) }, true);
  }

  /**
   * With EXIT_CANCEL_OWNER_ORDERS on: each owner order confirmed cancelled (not filled) to make room for this
   * exit — a `[exit] cancelled owner order …` line, one ops alert per tracker, and a note for the PLACED row.
   */
  private recordOwnerCancels(run: Run, orders: CancellableOrder[], filled: string[], sendingExit = true): void {
    if (run.cfg.cancelOwnerOrders !== true) return;
    const gone = orders.filter((o) => o.owner && !filled.includes(o.orderId));
    if (gone.length === 0) return;
    const what = describeOwnerOrders(gone);
    run.ownerNote = `cancelled owner order ${what} to make room for this exit`;
    this.logger.warn(`[exit] cancelled owner order ${what} on ${run.v.symbol} to exit it — ${exitFor(run)}`);
    void sendOpsAlert(
      `owner-order-cancelled:${run.v.trackerId}`,
      `GrW: cancelled your order ${what} on ${run.v.symbol} at Angel to make room for the ${exitFor(run)}. ` +
        (sendingExit ? 'An exit will be sent after a final position check.' : 'Another order traded meanwhile, so no exit this pass; the next pass exits what is left.'),
    ).catch(() => undefined);
  }

  /**
   * After a protective order was cancelled, a REJECTED or FAILED exit leaves the
   * position unprotected: say so in the reason (UNPROTECTED_AFTER_CANCEL:<reason>)
   * and WARN loudly. Unknown-fate reasons (ORDER_UNCERTAIN, INTERRUPTED) keep their
   * exact text — the in-flight guard and the cap match on it — and only warn.
   * v1 never re-places the stop-loss automatically.
   */
  private async flagUnprotected(run: Run, outcome: AiExitOutcome): Promise<AiExitOutcome> {
    if (!run.cancelSent || (outcome.status !== 'REJECTED' && outcome.status !== 'FAILED')) return outcome;
    if (outcome.reason === 'CANCEL_UNCERTAIN') return outcome; // already warned, no exit was sent
    const reason = outcome.reason ?? '';
    const alarm = `[ai-exit] !!! ${run.v.symbol}: the protective stop-loss was cancelled and the exit ended ${outcome.status}` +
      `${reason ? `: ${reason}` : ''} — the position may be UNPROTECTED. Re-place a stop-loss or exit at Angel now. verdict ${run.v.id}`;
    this.logger.warn(alarm);
    if (reason.startsWith(UNPROTECTED_AFTER_CANCEL) || UNKNOWN_FATE_REASONS.includes(reason)) {
      return outcome;
    }
    const flagged = `${UNPROTECTED_AFTER_CANCEL}:${reason || outcome.status}`;
    await this.repo.update(run.id, { status: outcome.status, reason: flagged });
    return { status: outcome.status, reason: flagged };
  }

  /**
   * Review fix 1. A placement that did not come back PLACED-with-an-id is settled
   * from the ORDER BOOK, by our own ordertag, never from the SDK's answer alone:
   * the SDK resolves network errors/timeouts to `{}` and HTTP errors to
   * `{status:<http>}`, so the order may exist.
   *  - book not answered                      → FAILED: ORDER_UNCERTAIN
   *  - our tag live/complete in the book      → PLACED (then the R10 confirm)
   *  - our tag rejected/cancelled in the book → REJECTED (MARKET refusal → the one fallback)
   *  - no row with our tag + Angel's definitive REJECTED → REJECTED (MARKET refusal → fallback)
   *  - no row with our tag otherwise          → FAILED: ORDER_UNCERTAIN
   * Never re-sent.
   */
  private async settleUnplaced(
    s: UserBrokerSession, run: Run, o: OrderRequest, r: ClassifiedPlacement, leg: 'M' | 'L',
  ): Promise<AiExitOutcome> {
    const { id, v } = run;
    const sentAt = { orderSentAt: run.sentAt ?? undefined };
    const definitive = r.status === 'REJECTED';
    if (!definitive) await this.sleep(TAG_LOOKUP_DELAY_MS);
    // A read retry here is safe: it only looks for our tag; nothing is ever re-sent.
    const { rows: book } = await this.readRows(run, 'order book', () => s.getOrderBookEnvelope());
    if (book === null) return this.finish(id, v, 'FAILED', 'ORDER_UNCERTAIN', { brokerMessage: noted(run, r.message), ...sentAt });
    const mine = findOrderByTag(book, aiExitOrderTag(v.id, leg, run.trigger));

    if (mine && mine.status !== 'rejected' && mine.status !== 'cancelled') {
      this.logger.warn(`[ai-exit] ${o.symbol} placement answer was "${r.message}" but order ${mine.orderId || '?'} (${mine.status || 'unknown'}) carries our tag — treating as PLACED`);
      await this.repo.update(id, {
        status: 'PLACED', brokerOrderId: mine.orderId || null, brokerMessage: noted(run, r.message), orderStatus: mine.status || null,
        orderSentAt: run.sentAt ?? undefined,
      });
      return mine.orderId ? this.confirm(s, run, o, mine.orderId, leg) : { status: 'PLACED' };
    }
    if (mine) {
      const text = mine.text || r.message;
      if (mine.status === 'rejected' && leg === 'M' && isMarketRefusal(text)) {
        await this.repo.update(id, { orderStatus: 'rejected', brokerMessage: noted(run, text) });
        return this.fallback(s, run, o, mine.orderId || null);
      }
      return this.finish(id, v, 'REJECTED', mine.status === 'cancelled' ? 'CANCELLED' : 'BROKER_REJECTED', {
        orderStatus: mine.status, brokerMessage: noted(run, text), ...sentAt,
      });
    }
    if (definitive) {
      if (leg === 'M' && isMarketRefusal(r.message)) {
        await this.repo.update(id, { brokerMessage: noted(run, r.message) });
        return this.fallback(s, run, o, null);
      }
      return this.finish(id, v, 'REJECTED', 'BROKER_REJECTED', { brokerMessage: noted(run, r.message), ...sentAt });
    }
    return this.finish(id, v, 'FAILED', 'ORDER_UNCERTAIN', { brokerMessage: noted(run, r.message), ...sentAt });
  }

  /** A broker read whose throw (timeout, disposed) is treated as "not answered". Never retried (R10 confirm polls). */
  private async rows(read: () => Promise<unknown>): Promise<unknown[] | null> {
    try {
      return answeredPositions(await read());
    } catch (err) {
      this.logger.warn(`[ai-exit] broker read failed: ${errText(err)}`);
      return null;
    }
  }

  /**
   * A broker read while the row is CLAIMED. Only an answered envelope
   * (status === true) is an answer; anything else, or a throw, is retried after
   * READ_RETRY_BACKOFF_MS while {@link mayRetryRead} allows. Reads are side-effect
   * free: this never sends, cancels or re-sends anything.
   */
  private async readRows(run: Run, what: 'positions' | 'order book', read: () => Promise<unknown>): Promise<ReadResult> {
    for (let attempt = 1; ; attempt++) {
      let detail: string;
      try {
        const envelope = await read();
        const rows = answeredPositions(envelope);
        if (rows) return { rows, attempts: attempt, detail: '' };
        detail = unansweredDetail(envelope);
      } catch (err) {
        detail = `threw: ${errText(err)}`.slice(0, 200);
      }
      const wait = READ_RETRY_BACKOFF_MS[attempt - 1];
      if (wait === undefined || !this.mayRetryRead(run, wait)) {
        const why = `${what} read not answered (attempts=${attempt}): ${detail}`;
        this.logger.warn(`[ai-exit] ${why} — giving up — ${run.v.symbol} verdict ${run.v.id}`);
        return { rows: null, attempts: attempt, detail: why };
      }
      this.logger.warn(
        `[ai-exit] ${what} read not answered (attempt ${attempt}): ${detail} — retrying in ${wait} ms — ${run.v.symbol} verdict ${run.v.id}`,
      );
      await this.sleep(wait);
    }
  }

  /**
   * A read retry must finish its wait inside READ_RETRY_WINDOW_MS of the attempt
   * (bounds CLAIM_STALE_MS). Before anything was sent or cancelled, an AI
   * (or PRICE_TRIGGER, aged from its fire) attempt must also still be within the
   * verdict's max age when its wait ends.
   * Once a protective order was cancelled (or an order sent) age no longer
   * applies: giving up then leaves the position unprotected/uncertain.
   */
  private mayRetryRead(run: Run, wait: number): boolean {
    const elapsed = Math.max(0, Date.now() - run.startedMs);
    if (elapsed + wait > READ_RETRY_WINDOW_MS) return false;
    if (run.trigger !== 'MANUAL' && !run.sent && !run.cancelSent) {
      const age = run.now.getTime() - run.v.createdAt.getTime() + elapsed + wait;
      if (age > run.cfg.maxVerdictAgeSec * 1000) return false;
    }
    return true;
  }

  /**
   * Ruling R3 + R16: fresh positions + order book, inside the lease, before EVERY order.
   * `allowCancel` (the first check of an attempt only, never the re-check after a
   * cancel nor the LIMIT fallback): with AI_AUTO_EXIT_CANCEL_PROTECTIVE on, open
   * orders that are ALL protective come back as `protective` instead of OPEN_ORDER_EXISTS.
   */
  private async preOrderCheck(s: UserBrokerSession, t: Tracker, run: Run, allowCancel = false): Promise<PreCheck> {
    const pos = await this.readRows(run, 'positions', () => s.getPositionsEnvelope());
    if (pos.rows === null) return { kind: 'fail', reason: 'BROKER_READ', detail: pos.detail };
    const rows = pos.rows;
    const exchange = String(t.exchange ?? '').toUpperCase();
    const plan = planExitOrder(
      rows,
      { exchange: t.exchange, token: t.token, trackerQty: t.qty, lotSize: run.inst?.lotSize ?? null },
      { mode: run.cfg.mode, qtyUnit: run.cfg.qtyUnits[exchange] },
    );
    if (!plan.ok) return { kind: 'skip', reason: plan.reason };
    const ob = await this.readRows(run, 'order book', () => s.getOrderBookEnvelope());
    if (ob.rows === null) return { kind: 'fail', reason: 'ORDER_BOOK_READ', detail: ob.detail };
    const book = ob.rows;
    // Review fix 2: one AI exit per contract per day — an earlier one (even of
    // unknown fate) may have closed or be closing this position already.
    // An exit that completed before this position opened belonged to an earlier round trip (hasPriorAiExit).
    if (hasPriorAiExit(book, plan.order.exchange, plan.order.token, t.entryTime ?? null)) return { kind: 'skip', reason: 'PRIOR_AI_EXIT_TODAY' };
    if (hasOpenOrderFor(book, plan.order.exchange, plan.order.token)) {
      const fields = { order: plan.order, ltp: plan.ltp, unitVerified: plan.unitVerified };
      if (allowCancel && run.cfg.cancelProtective) {
        const scan = protectiveOrdersFor(book, {
          exchange: plan.order.exchange, token: plan.order.token, side: plan.order.side,
          quantity: plan.order.quantity, positionType: plan.order.positionType,
        });
        if (scan.kind === 'protective') {
          return { kind: 'protective', via: 'protective', ...fields, orders: withOwnerFacts(book, scan.orders) };
        }
      }
      // EXIT_CANCEL_OWNER_ORDERS: whatever the protective scan left — the owner's exit-side orders of any type,
      // size or product. Never on a HOLD-list position (the owner's own Exit-now included).
      if (allowCancel && run.cfg.cancelOwnerOrders === true && !isHeld(run.cfg.hold, t)) {
        const own = ownerExitOrdersFor(
          book, { exchange: plan.order.exchange, token: plan.order.token, side: plan.order.side, trackerId: t.id },
          { cancelOwnStop: run.cfg.cancelProtective },
        );
        if (own.kind === 'cancel') return { kind: 'protective', via: 'owner', ...fields, orders: own.orders };
        if (own.kind === 'uncancellable') return { kind: 'skip', reason: OWNER_ORDER_CANCEL_FAILED, detail: own.detail };
      }
      return { kind: 'skip', reason: 'OPEN_ORDER_EXISTS', detail: openOrdersOn(book, plan.order.exchange, plan.order.token) };
    }
    return { kind: 'ok', order: plan.order, ltp: plan.ltp, unitVerified: plan.unitVerified };
  }

  /** Ruling R10. Places nothing except the single R2 fallback (MARKET leg only). */
  private async confirm(
    s: UserBrokerSession, run: Run, o: OrderRequest, orderId: string, leg: 'M' | 'L',
  ): Promise<AiExitOutcome> {
    const { id, v } = run;
    let last: OrderFill | null = null;
    for (const step of CONFIRM_STEPS_MS) {
      await this.sleep(step);
      const book = await this.rows(() => s.getOrderBookEnvelope());
      last = book ? findOrderFill(book, orderId) ?? last : last;
      if (last && isTerminalOrderStatus(last.status)) break;
    }
    if (last?.status === 'rejected') {
      if (leg === 'M' && isMarketRefusal(last.text)) {
        await this.repo.update(id, { orderStatus: 'rejected', brokerMessage: noted(run, last.text) });
        return this.fallback(s, run, o, orderId);
      }
      return this.finish(id, v, 'REJECTED', 'BROKER_REJECTED', { orderStatus: 'rejected', brokerMessage: noted(run, last.text) });
    }
    if (last?.status === 'cancelled') {
      return this.finish(id, v, 'REJECTED', 'CANCELLED', { orderStatus: 'cancelled', brokerMessage: noted(run, last.text) });
    }
    // E5 (plan item 12): Angel's positions lag its order book. A `complete` order IS
    // the fill: FILLED with its price/qty/exchange time even while positions lag.
    const rows = await this.rows(() => s.getPositionsEnvelope());
    const flat = !!rows && isFlat(rows, o.exchange, o.token);
    if (last?.status === 'complete') {
      if (!flat) {
        this.logger.log(`[exit-fill] ${o.symbol} order ${orderId} complete; positions not flat yet (broker lag) — FILLED from the order book`);
      }
      return this.finish(id, v, 'FILLED', undefined, {
        orderStatus: 'complete', fillPrice: last.averagePrice, fillQty: last.filledQty, fillAt: last.fillAt ?? new Date(),
      });
    }
    if (flat) {
      return this.finish(id, v, 'FILLED', undefined, {
        orderStatus: last?.status ?? null,
        ...(last ? { fillPrice: last.averagePrice, fillQty: last.filledQty, fillAt: last.fillAt } : {}),
      });
    }
    await this.repo.update(id, { orderStatus: last?.status ?? null });
    this.logger.log(`[ai-exit] ${o.symbol} order ${orderId} still ${last?.status ?? 'unseen'} after 10 s — left PLACED`);
    return { status: 'PLACED' };
  }

  /** Ruling R2/R3/R5: exactly one LIMIT, same quantity, fresh checks first. */
  private async fallback(
    s: UserBrokerSession, run: Run, first: OrderRequest, marketOrderId: string | null,
  ): Promise<AiExitOutcome> {
    const { id, v, cfg } = run;
    // Synthetic tracker: only the SIGN of qty is used (side check), which is unit-independent.
    const tracker: Tracker = { id: v.trackerId, userId: v.userId, status: 'OPEN', kind: 'POSITION',
      exchange: first.exchange, token: first.token, symbol: first.symbol, qty: first.side === 'SELL' ? first.quantity : -first.quantity };
    const pre = await this.preOrderCheck(s, tracker, run);
    if (pre.kind !== 'ok') return this.finish(id, v, 'FAILED', `FALLBACK_ABORTED:${refusal(pre)}`, { marketOrderId });
    if (pre.order.quantity !== first.quantity || pre.order.side !== first.side) {
      return this.finish(id, v, 'FAILED', 'FALLBACK_ABORTED:POSITION_CHANGED', { marketOrderId });
    }
    const price = limitFallbackPrice(first.side, pre.ltp, cfg.limitFallbackPct, tickRupees(run.inst?.tickSize, first.exchange));
    if (price === null) return this.finish(id, v, 'REJECTED', 'NO_LTP_FOR_LIMIT', { marketOrderId });

    const limit: OrderRequest = { ...pre.order, orderType: 'LIMIT', price };
    await this.repo.update(id, { orderType: 'LIMIT', limitPrice: price, marketOrderId });
    const r = await this.place(s, run, limit, 'L');
    this.logger.log(`[ai-exit] LIVE LIMIT ${limit.side} ${limit.quantity} ${limit.symbol} @ ${price} → ${r.status} ${r.orderId || ''} (${r.message}) — verdict ${v.id}`);
    if (r.status === 'PLACED' && r.orderId) {
      await this.repo.update(id, { status: 'PLACED', brokerOrderId: r.orderId, brokerMessage: noted(run, r.message) });
      return this.confirm(s, run, limit, r.orderId, 'L');
    }
    return this.settleUnplaced(s, run, limit, r, 'L');
  }

  private async finish(
    id: string, v: PendingVerdict, status: AiExitStatus, reason?: string,
    extra: Pick<AiExitPatch, 'orderStatus' | 'marketOrderId' | 'orderSentAt' | 'fillPrice' | 'fillQty' | 'fillAt' | 'gate'> & { brokerMessage?: string | null } = {},
    warn = false,
  ): Promise<AiExitOutcome> {
    await this.repo.update(id, { status, reason: reason ?? null, ...extra });
    const line = `[ai-exit] ${status}${reason ? `: ${reason}` : ''} — ${v.symbol} verdict ${v.id}`;
    if (warn || status === 'FAILED' || status === 'REJECTED') this.logger.warn(line);
    else this.logger.log(line);
    if (status === 'FAILED' && reason && UNKNOWN_FATE_REASONS.includes(reason)) this.alertUncertain(id, v, reason, extra.brokerMessage);
    this.alertOnFailure(v, status, reason, extra.brokerMessage);
    return reason ? { status, reason } : { status };
  }

  /**
   * FAILED ⇒ one ops alert per tracker per 30 min (symbol, reason, scrubbed broker
   * message — never credentials). A placed/filled/dry-run exit ends the streak.
   * Never throws: an alert problem must not change the attempt's outcome.
   */
  private alertOnFailure(v: PendingVerdict, status: AiExitStatus, reason: string | undefined, brokerMessage: string | null | undefined): void {
    try {
      if (status !== 'FAILED') {
        if (status === 'PLACED' || status === 'FILLED' || status === 'DRY_RUN') this.failureAlerts.succeeded(v.trackerId);
        return;
      }
      const alert = this.failureAlerts.failed(
        { trackerId: v.trackerId, symbol: v.symbol, reason: reason ?? null, brokerMessage },
        Date.now(),
      );
      if (alert) void sendOpsAlert(alert.key, alert.text).catch(() => undefined);
    } catch (err) {
      this.logger.warn(`[ai-exit] failure alert could not be built: ${errText(err)}`);
    }
  }

  /**
   * The moment an exit ends with an UNKNOWN fate (2026-11-10): the order may or may not
   * be at Angel, and hasInFlight blocks every later exit on the position until the
   * resolver (ExitUncertainResolver) settles it from the broker's books. Always its own
   * alert (keyed by the row, so no other failure's cooldown can swallow it). Never throws.
   */
  private alertUncertain(id: string, v: PendingVerdict, reason: string, brokerMessage: string | null | undefined): void {
    try {
      this.logger.error(
        `[ai-exit] !!! ${reason} on ${v.symbol} (tracker ${v.trackerId}, verdict ${v.id}): the exit order may or may not exist at Angel ` +
          `(broker: ${scrubBrokerMessage(brokerMessage)}). Exits on this position are BLOCKED until the resolver checks the order book ` +
          `and positions (~1–2 min). Check Angel now.`,
      );
      void sendOpsAlert(
        `ai-exit-uncertain:${id}`,
        `GrW ALERT: exit of ${v.symbol} has an UNKNOWN outcome (${reason}; broker: ${scrubBrokerMessage(brokerMessage)}). ` +
          `The order may or may not be at Angel; further exits on it are blocked until it is resolved from the order book (~1–2 min). Check the position.`,
      ).catch(() => undefined);
    } catch {
      // an alert problem must not change the attempt's outcome
    }
  }

  private warnCapOnce(userId: string, now: Date): void {
    const key = `${userId}|${istDayStartUtc(now).toISOString()}`;
    if (this.capWarned.has(key)) return;
    this.capWarned.add(key);
    this.logger.warn(`[ai-exit] daily cap reached for ${userId} — further EXIT_NOW verdicts are skipped today`);
  }
}
