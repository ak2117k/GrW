import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { contractValueFactor } from '@td/shared';
import { LEARNING_PAPER_TAG, RiskManagerService } from '../../trade-engine/services/risk-manager.service';
import type { ExecuteTradeDto } from '../../trade-engine/dto/trade.dto';
import { isLiveTradingEnabled } from '../../trade-engine/live-trading';
import { coreEntryAllowed } from '../../trade-core/risk-wall/kill-gate';
import { SIGNAL_TAKE_SKIPPED_EVENT, type SignalTakeSkippedEvent } from '../../../common/events/desk-facts';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { SignalTraderRepository } from '../repositories/signal-trader.repository';
import { resolveContract, segmentFor, type ResolvedContract, type ResolveResult } from '../domain/contract-resolver';
import { applyJudgeTightening, evaluateGate, planEntry, riskCapFor, type EntryPlan, type GateCheck, type GateFacts, type GateLimit, type GateResult, type EntryRetry, type TriggerState } from '../domain/gate';
import { fullLotMisfit, miniFallbackOn, miniMaxLots, miniNameFor, planMini } from '../domain/mini-swap';
import { judgeDecision, signalJudgePromptVersion, signalJudgeSystem, type JudgeVerdict } from '../domain/judge';
import { MarketSheetService, type SignalSheet } from '../../market-sheet/services/market-sheet.service';
import { SIGNAL_TRADER_CONFIG, SIGNAL_TRADER_ENV } from '../signal-trader.tokens';
import { SignalSecondCheckService } from './signal-second-check.service';
import { eventContextFor, type EventContext, type EventContextDeps } from '../../news-events/events/event-context';
import { parseMessageReaderConfig } from '../../message-reader/message-reader.config';
import { slEnforceability } from '../domain/execution';
import { skipAlert, takeAlert, triggerArmedAlert, triggerFiredAlert, updateAlert } from '../domain/alerts';
import { entryNotReached, judgeFresh, readTrigger, triggerExpiry, triggerHit, triggerOf } from '../domain/trigger';
import { SIGNAL_READY, SIGNAL_UPDATE, type SignalReadyEvent, type SignalUpdateEvent, type SignalView } from '../domain/signal.types';
import { learning, liveLearning, liveRouteBlock, liveRouteSummary, withSignalTuning, type SignalTraderConfig } from '../domain/signal-trader.config';
import { SignalJudgeService } from './signal-judge.service';
import { SignalContextService, type CtxBlock } from './signal-context.service';
import { DELAYED_DEFAULTS, delayedRoom, lateRoom, type DelayedRoom, type LateRoom } from '../domain/late-entry';

/** A bounded numeric env value; unset / bad = the default. */
const envNum = (name: string, d: number, lo: number, hi: number): number => {
  const raw = String(process.env[name] ?? '').trim();
  const v = Number(raw);
  return raw !== '' && Number.isFinite(v) && v >= lo && v <= hi ? v : d;
};
import { channelStatsForJudge, labelChain, optionValue, packetMarketFacts } from '../domain/judge-noise';
import { daysToExpiry } from '../domain/option-delta';
import { LESSONS_READER, type InjectedLesson, type LessonsReader } from '../../self-review/lessons/types';
import { SESSION_TUNING, type TuningReader } from '../../self-review/tuning/tunables';
import { SignalExecutorService } from './signal-executor.service';
import type { PaperOpenInput, PaperOpenResult } from './signal-paper.service';
import { isFundsRejection, marginPosition, parseMarginResponse, type BrokerMargin, type FundsCheck } from '../domain/funds';
import { preSendChecks } from './pre-send-checks';
import { SIGNAL_PAPER_SKIP_REASON, SIGNAL_PAPER_STRATEGY, paperAlert, paperCause, paperProduct, type PaperCause } from '../domain/paper';

/** One queued evaluation's hard limit; an older evaluation may not place a live order. */
export const EVAL_TIMEOUT_MS = 5 * 60_000;
/** The running queue job's real start (ms), for the live-order age guard; unset outside the queue. */
const queueJob = new AsyncLocalStorage<{ startedAt: number }>();
/**
 * Where a decision's time went (2026-11-25 signal speed): stored as `judge.timings` on every exit that writes the
 * judge. RECORD ONLY — nothing reads it back for a decision. A step that did not run (or could not be timed) is null.
 * `contextBlocks` = each market-context block's ms from the start of the context collection, with its status.
 * `totalToSendMs` = decision start → the moment the outcome is written (a live TAKE: just before the order is sent).
 */
export interface DecisionTimings {
  receivedToStartMs: number | null;
  contextMs: number | null;
  contextBlocks: Record<string, { status: CtxBlock['status']; ms: number }> | null;
  noiseMs: number | null;
  lateRoomMs: number | null;
  modelMs: number | null;
  oiCheckMs: number | null;
  delayedCheckMs: number | null;
  preSendQuoteMs: number | null;
  totalToSendMs: number | null;
}
export type TimedStep = 'contextMs' | 'noiseMs' | 'lateRoomMs' | 'modelMs' | 'oiCheckMs' | 'delayedCheckMs' | 'preSendQuoteMs';

/** A per-decision monotonic stopwatch (performance.now). Every method is total: a broken clock gives nulls, never a throw. */
export class Stopwatch {
  private readonly t0: number | null;
  private readonly steps: Partial<Record<TimedStep, number>> = {};
  private readonly blocks: Record<string, { status: CtxBlock['status']; ms: number }> = {};
  private receivedToStartMs: number | null = null;

  constructor(private readonly clock: () => number = () => performance.now()) {
    this.t0 = this.read();
  }

  /** The clock, or null when it cannot be read. */
  read(): number | null {
    try {
      const v = this.clock();
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  }

  /** Telegram receipt → this decision's start (wall clock; both are Dates). */
  received(receivedAt: Date | null | undefined, start: Date): void {
    try {
      if (receivedAt instanceof Date && Number.isFinite(receivedAt.getTime())) this.receivedToStartMs = Math.round(start.getTime() - receivedAt.getTime());
    } catch {
      // record only
    }
  }

  /** Runs `work` unchanged (same value, same error) and records its ms under `step`. */
  async time<T>(step: TimedStep, work: () => Promise<T>): Promise<T> {
    const a = this.read();
    try {
      return await work();
    } finally {
      this.record(step, a);
    }
  }

  /** A step's ms from the clock read `a`; a missing read leaves the step null. */
  record(step: TimedStep, a: number | null): void {
    try {
      const b = this.read();
      if (a !== null && b !== null) this.steps[step] = Math.round(b - a);
    } catch {
      // record only
    }
  }

  block(key: string, status: CtxBlock['status'] | undefined, ms: number | null): void {
    try {
      if (status && ms !== null && Number.isFinite(ms)) this.blocks[key] = { status, ms: Math.round(ms) };
    } catch {
      // record only
    }
  }

  /** The timings so far; null only if even building the object failed. */
  snapshot(): DecisionTimings | null {
    try {
      const now = this.read();
      const s = (k: TimedStep) => this.steps[k] ?? null;
      return {
        receivedToStartMs: this.receivedToStartMs,
        contextMs: s('contextMs'),
        contextBlocks: Object.keys(this.blocks).length ? { ...this.blocks } : null,
        noiseMs: s('noiseMs'),
        lateRoomMs: s('lateRoomMs'),
        modelMs: s('modelMs'),
        oiCheckMs: s('oiCheckMs'),
        delayedCheckMs: s('delayedCheckMs'),
        preSendQuoteMs: s('preSendQuoteMs'),
        totalToSendMs: now !== null && this.t0 !== null ? Math.round(now - this.t0) : null,
      };
    } catch {
      return null;
    }
  }
}
/** The running evaluation's / trigger fire's stopwatch; unset outside one (then nothing is timed or stamped). */
const decisionClock = new AsyncLocalStorage<Stopwatch>();

/** Claimed decisions still undecided after this are closed by the sweeper (must exceed EVAL_TIMEOUT_MS). */
export const STUCK_DECISION_MS = 10 * 60_000;

export { SIGNAL_TRADER_CONFIG, SIGNAL_TRADER_ENV };
/** Holiday-aware session clock (market-hub SessionClock). */
export const SIGNAL_SESSION_CLOCK = Symbol('SIGNAL_SESSION_CLOCK');
/** The Angel scrip master (raw rows). */
export const SIGNAL_INSTRUMENT_MASTER = Symbol('SIGNAL_INSTRUMENT_MASTER');
/** A fresh LTP over the owner's own Angel session. */
export const SIGNAL_QUOTES = Symbol('SIGNAL_QUOTES');
/** The market_events reader for the judge's `events` block (MarketEventsRepository). */
export const SIGNAL_MARKET_EVENTS = Symbol('SIGNAL_MARKET_EVENTS');
/** The judge never waits longer than this for the event calendar. */
const EVENTS_READ_TIMEOUT_MS = 5_000;

export interface SessionClockLike {
  isOpen(exchange: string, at?: Date): boolean;
  minutesToClose(exchange: string, at?: Date): number | null;
}
export interface InstrumentMasterLike {
  getInstrumentMaster(): Promise<unknown[]>;
}
export interface QuotesLike {
  ltp(userId: string, token: string, exchange: string): Promise<number | null>;
}
/** The owner's broker RMS available cash (₹), or null when it cannot be read. */
export const SIGNAL_FUNDS = Symbol('SIGNAL_FUNDS');
export interface FundsLike {
  available(userId: string): Promise<number | null>;
  /**
   * Raw SmartAPI marginApi answer for one position over the owner's LIVE session (never a second
   * login); parsed by parseMarginResponse. Optional: absent → the estimate is used.
   */
  margin?(userId: string, position: Record<string, unknown>): Promise<unknown>;
}
/** Opens the PAPER (no funds) trade (SignalPaperService). */
export const SIGNAL_PAPER = Symbol('SIGNAL_PAPER');
export interface PaperLike {
  open(i: PaperOpenInput): Promise<PaperOpenResult>;
}
/**
 * The owner Telegram alert (trade-sentinel's TelegramOwnerAlerts: SENTINEL_OWNER_ALERTS gate, the owner ops bot).
 * Used for the once-per-IST-session "risk manager keeps blocking live calls" alert (F4 2026-11-30).
 */
export const SIGNAL_OWNER_ALERTS = Symbol('SIGNAL_OWNER_ALERTS');
export interface OwnerTextAlertLike {
  sendText(key: string, text: string): Promise<unknown>;
}
/** More than this many live risk_manager blocks in one IST session → one owner alert (F4). */
export const RISK_BLOCKS_ALERT_AFTER = 2;
const IST_MS = 5.5 * 3_600_000;
const istYmdOf = (at: Date): string => new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);

/** What the funds → PAPER path needs about one live TAKE. */
interface NoFundsContext {
  decisionId: string;
  signal: SignalView;
  plan: EntryPlan;
  expiry: string | null;
  channel: string;
  what: string;
  required: number;
  available: number | null;
  method: FundsCheck['funds']['method'];
}

/** Facts that do not depend on the entry price. */
interface BaseFacts {
  contract: ResolveResult;
  c: ResolvedContract | null;
  marketOpen: boolean | null;
  minutesToClose: number | null;
  ltp: number | null;
  tradesToday: number | null;
  signalLossToday: number | null;
  clusterTaken: boolean | null;
  /** The cluster this signal belongs to: a retried entry must keep "not already taken from another channel". */
  clusterId: string | null;
  holding: boolean | null;
  coreOff: boolean | null;
  slEnf: ReturnType<typeof slEnforceability>;
}

export interface JudgeTake {
  ok: true;
  verdict: JudgeVerdict;
  effectiveConfidence: number;
  agreeCount: number;
  conflict: boolean;
  record: unknown;
  judgedAt: string;
}
export type JudgeOutcome = JudgeTake | { ok: false; reason: string; detail: string; record: unknown };

/** One armed trigger in the watch (rebuilt from the DB after a restart). */
export interface PendingTrigger {
  decisionId: string;
  signal: SignalView;
  event: SignalReadyEvent;
  channel: string;
  trigger: TriggerState;
  gate: GateCheck[];
  judge: JudgeOutcome;
  plan: EntryPlan;
  nextPollAt: number;
  persistedAt: number;
}

/** A stored judge record (SignalDecision.judge of an armed trigger) back into a TAKE outcome. */
export function judgeFromRecord(rec: unknown, agreeCount: number, conflict: boolean): JudgeTake | null {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const r = rec as Record<string, unknown>;
  // A learning-mode trigger was armed whatever the judge said (learnTake).
  if (r.verdict !== 'TAKE' && r.learnTaken !== true) return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const verdict: JudgeVerdict = {
    verdict: 'TAKE',
    confidence: n(r.confidence) ?? 0,
    reasons: Array.isArray(r.reasons) ? r.reasons.filter((x): x is string => typeof x === 'string') : [],
    entry: n(r.entry),
    sl: n(r.sl),
    targets: Array.isArray(r.targets) ? r.targets.filter((x): x is number => typeof x === 'number') : [],
    lots: n(r.lots),
  };
  return { ok: true, verdict, effectiveConfidence: n(r.effectiveConfidence) ?? verdict.confidence, agreeCount, conflict, record: rec, judgedAt: typeof r.judgedAt === 'string' ? r.judgedAt : '' };
}

/**
 * PAPER learning mode: the call is traded whatever the judge said. The AI's own call is kept on the
 * record as `aiDecision` (TAKE / SKIP, or NONE when the judge was unavailable) with its reasons, so the
 * closed trade can be scored against it (domain/ai-check).
 */
export function learnTake(j: JudgeOutcome, agreeCount: number, conflict: boolean, now: Date): JudgeTake {
  if (j.ok) return { ...j, record: { ...(j.record as Record<string, unknown>), aiDecision: 'TAKE', learnTaken: true } };
  const rec = j.record && typeof j.record === 'object' && !Array.isArray(j.record) ? (j.record as Record<string, unknown>) : {};
  const judged = rec.verdict === 'TAKE' || rec.verdict === 'SKIP';
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    ok: true,
    verdict: {
      verdict: 'SKIP',
      confidence: n(rec.confidence) ?? 0,
      reasons: Array.isArray(rec.reasons) ? rec.reasons.filter((x): x is string => typeof x === 'string') : [],
      entry: null,
      sl: null,
      targets: [],
      lots: null,
    },
    effectiveConfidence: n(rec.effectiveConfidence) ?? n(rec.confidence) ?? 0,
    agreeCount,
    conflict,
    record: { ...rec, aiDecision: judged ? 'SKIP' : 'NONE', aiSkipReason: j.reason, learnTaken: true },
    judgedAt: typeof rec.judgedAt === 'string' ? rec.judgedAt : now.toISOString(),
  };
}

/** While a TAKE is being tried again, each try re-reads the account and the whole gate, so not every 5 s. */
const ENTRY_RETRY_POLL_SEC = 30;

/** Re-evaluations allowed for one signal (a low-confidence SKIP upgraded by corroboration). */
const MAX_EVALUATIONS = 3;

export interface EvaluationResult {
  decisionId: string;
  /** PENDING = BUY ABOVE / SELL BELOW not reached yet: armed, the LTP is being watched. */
  decision: 'TAKE' | 'SKIP' | 'PAPER' | 'PENDING';
  skipReason: string | null;
  placed?: string;
  /** PAPER: the paper trade id, or why it could not be opened. */
  paper?: PaperOpenResult;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * `work`'s result, or `onTimeout('timed out after <ms> ms')` when it has not settled within `ms`
 * (SIGNAL_CONTEXT_DEADLINE_MS on the judge's market data). The timer is cleared when either side wins and
 * never holds the process open; a `work` that rejects after the deadline is absorbed by the race (no
 * unhandled rejection). `work` should already turn its own errors into its unavailable shape.
 */
function withinDeadline<T>(work: Promise<T>, ms: number, onTimeout: (reason: string) => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout(`timed out after ${ms} ms`)), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function describeSignal(s: SignalView): string {
  const inst = s.instrumentKind === 'CE' || s.instrumentKind === 'PE' ? `${s.underlying} ${s.strike ?? '?'} ${s.instrumentKind}` : `${s.underlying} ${s.instrumentKind}`;
  const entry = s.entryType === 'RANGE' ? `${s.entryLow}-${s.entryHigh}` : `${s.entryType} ${s.entryLow}`;
  return `${s.side} ${inst} ${entry} SL ${s.sl ?? 'none'} T ${s.targets.join('/') || 'none'}`;
}

/**
 * Stream X orchestrator: `signal.ready` → deterministic gate → AI judge → (live) LIMIT entry /
 * (shadow) record only → alerts. Evaluations are SERIALISED (one at a time) so two channels posting
 * the same trade cannot both pass "not holding" / "cluster not taken" in a race; the DB claims
 * (unique decision per signal+evaluation, unique order per decision) are the durable backstop.
 */
@Injectable()
export class SignalTraderService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SignalTraderService.name);
  private chain: Promise<unknown> = Promise.resolve();
  /** Armed triggers (the DB is the source of truth; this is the watch list). */
  private readonly pending = new Map<string, PendingTrigger>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    @Inject(SIGNAL_TRADER_CONFIG) private readonly cfg: SignalTraderConfig,
    @Inject(SIGNAL_TRADER_ENV) private readonly env: Record<string, string | undefined>,
    private readonly repo: SignalTraderRepository,
    private readonly judge: SignalJudgeService,
    private readonly context: SignalContextService,
    private readonly executor: SignalExecutorService,
    private readonly risk: RiskManagerService,
    @Inject(SIGNAL_SESSION_CLOCK) private readonly clock: SessionClockLike,
    @Inject(SIGNAL_INSTRUMENT_MASTER) private readonly master: InstrumentMasterLike,
    @Inject(SIGNAL_QUOTES) private readonly quotes: QuotesLike,
    @Optional() @Inject(SIGNAL_FUNDS) private readonly funds?: FundsLike,
    @Optional() @Inject(SIGNAL_PAPER) private readonly paper?: PaperLike,
    /** Self-review lessons for the entry judge (scope SIGNAL_JUDGE; @Global SelfReviewLearningModule). Absent / off ⇒ none. */
    @Optional() @Inject(LESSONS_READER) private readonly lessons?: LessonsReader,
    /** The stored event calendar (SIGNAL_JUDGE_DEFAULT=take packets). Absent ⇒ `events: absent(...)`. */
    @Optional() @Inject(SIGNAL_MARKET_EVENTS) private readonly marketEvents?: EventContextDeps['repo'],
    /** Self-review session-open tunables (judge min confidence / default take); absent ⇒ the env values. */
    @Optional() @Inject(SESSION_TUNING) private readonly sessionTuning?: TuningReader,
    /** Owner Telegram alert (F4 risk-block alert); bound in signal-trader.module. Absent ⇒ logged only. */
    @Optional() @Inject(SIGNAL_OWNER_ALERTS) private readonly ownerAlerts?: OwnerTextAlertLike,
    /** Announces an approved live call that was not sent (SIGNAL_TAKE_SKIPPED_EVENT). */
    @Optional() private readonly events?: EventEmitter2,
    /** MARKET_SHEET=shadow: stored on the decision as `sheet`; the judge never sees it. */
    @Optional() private readonly sheet?: MarketSheetService,
    /** SIGNAL_SECOND_CHECK=shadow: the same question with the sheet, stored on its own; never read by a decision. */
    @Optional() private readonly secondCheck?: SignalSecondCheckService,
  ) {}

  /**
   * Live risk_manager blocks per IST session (F4). IN MEMORY: a restart resets the day's count (accepted —
   * worst case one extra owner alert, or a late one). Only the current day's entry is kept.
   */
  private riskBlocks: { ymd: string; limits: Array<{ what: string; limit: GateLimit | null; detail: string }>; alerted: boolean } | null = null;

  /** The limit behind a live risk_manager refusal, as stored on the decision (`liveGateLimit`). */
  private static liveLimitOf(checks: readonly GateCheck[]): GateLimit | null {
    const c = checks.find((x) => x.name === 'risk_manager' && x.ok === false);
    return c?.limit ?? null;
  }

  /** Counts one live risk_manager block; on the 3rd of the IST session, one owner alert listing the limits hit. Never throws. */
  private noteRiskBlock(at: Date, what: string, limit: GateLimit | null, detail: string): void {
    try {
      const ymd = istYmdOf(Number.isFinite(at.getTime()) ? at : new Date());
      if (!this.riskBlocks || this.riskBlocks.ymd !== ymd) this.riskBlocks = { ymd, limits: [], alerted: false };
      const day = this.riskBlocks;
      day.limits.push({ what, limit, detail });
      if (day.alerted || day.limits.length <= RISK_BLOCKS_ALERT_AFTER) return;
      day.alerted = true;
      const fmt = (v: number | string | null) => (v === null ? '—' : String(v));
      const lines = day.limits.map((b, i) => `${i + 1}. ${b.what}: ${b.limit ? `${b.limit.name} limit ${fmt(b.limit.value)}, used ${fmt(b.limit.used)}` : `no limit numbers (${b.detail.slice(0, 120)})`}`);
      const text = [`GrW signal trader — the account risk manager blocked ${day.limits.length} live calls today (IST ${ymd}).`, ...lines, 'No live order was sent for these. Check the limits (Settings → risk).'].join('\n');
      this.logger.warn(`[signal-trader] ${day.limits.length} live risk_manager blocks on ${ymd}; owner alert ${this.ownerAlerts ? 'sent' : 'NOT WIRED'}`);
      if (this.ownerAlerts) {
        void Promise.resolve()
          .then(() => this.ownerAlerts!.sendText(`risk-blocks:${ymd}`, text))
          .catch((err: unknown) => this.logger.warn(`[signal-trader] owner risk-block alert failed: ${errText(err)}`));
      }
    } catch (err) {
      this.logger.warn(`[signal-trader] risk-block count failed: ${errText(err)}`);
    }
  }

  /** The judge's `events` block. Never throws; unwired / slow / failing ⇒ absent with the reason. */
  private async eventsFor(underlying: string, now: Date): Promise<EventContext> {
    if (!this.marketEvents) return { status: 'absent', reason: 'the events calendar is not wired into the signal trader — NOT a finding that nothing is scheduled' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<EventContext>((resolve) => {
      timer = setTimeout(() => resolve({ status: 'absent', reason: `the events calendar did not answer within ${EVENTS_READ_TIMEOUT_MS / 1000} s — NOT a finding that nothing is scheduled` }), EVENTS_READ_TIMEOUT_MS);
    });
    try {
      return await Promise.race([eventContextFor(underlying, now, { repo: this.marketEvents, env: this.env }), timeout]);
    } catch (err) {
      return { status: 'absent', reason: `events: ${errText(err)} — NOT a finding that nothing is scheduled` };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  get config(): SignalTraderConfig {
    return this.cfg;
  }

  onApplicationBootstrap(): void {
    for (const p of this.cfg.problems) this.logger.warn(`[signal-trader] ${p}`);
    this.logger.warn(`[signal-trader] mode=${this.cfg.mode} maxLots=${this.cfg.maxLots} maxLoss=₹${this.cfg.maxLossPerTrade} trades/day=${this.cfg.maxTradesPerDay} dailyStop=₹${this.cfg.dailyLossStop} ${liveRouteSummary(this.cfg)}`);
    if (this.cfg.mode === 'live' && bootJobsEnabled()) {
      void this.repo
        .pendingOrders(new Date())
        .then((rows) => this.executor.resume(rows, this.cfg.fillWaitSec))
        .catch((err) => this.logger.error(`[signal-trader] resuming open orders failed: ${errText(err)}`));
    }
    if (this.cfg.mode !== 'off' && bootJobsEnabled()) {
      // Its own timer: the trigger poll above only runs while a trigger is armed (2026-11-16 fix).
      this.sweepTimer = setInterval(() => void this.sweepStuckDecisions(Date.now()), 60_000);
      this.sweepTimer.unref?.();
      void this.sweepStuckDecisions(Date.now());
    }
    if (this.cfg.mode !== 'off' && bootJobsEnabled()) {
      void this.resumeTriggers().catch((err) => this.logger.error(`[signal-trader] resuming pending triggers failed: ${errText(err)}`));
    }
  }

  @OnEvent(SIGNAL_READY)
  onReady(e: SignalReadyEvent): Promise<EvaluationResult | null> {
    if (this.cfg.mode === 'off' || !e?.signalId) return Promise.resolve(null);
    return this.enqueue(() => this.evaluate(e));
  }

  @OnEvent(SIGNAL_UPDATE)
  onUpdate(e: SignalUpdateEvent): Promise<void> {
    if (this.cfg.mode === 'off') return Promise.resolve();
    return this.handleUpdate(e).catch((err) => this.logger.warn(`[signal-trader] update failed: ${errText(err)}`));
  }

  /**
   * The serial queue. Each job is bounded by EVAL_TIMEOUT_MS (2026-11-16: one evaluation hung at 09:20
   * IST and every later signal waited behind it all day): on overrun the queue moves on; the late job
   * can no longer place a live order (see the age guard before executor.place) and its claimed row is
   * closed by the stuck-decision sweeper.
   */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const bounded = () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const overrun = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          this.logger.error(`[signal-trader] a queued evaluation overran ${EVAL_TIMEOUT_MS / 1000} s — the queue moves on (a data or broker call did not answer)`);
          reject(new Error('evaluation_timeout'));
        }, EVAL_TIMEOUT_MS);
        timer.unref?.();
      });
      return Promise.race([queueJob.run({ startedAt: Date.now() }, work), overrun]).finally(() => clearTimeout(timer));
    };
    const run = this.chain.then(bounded, bounded);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private lastSweepAt = 0;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** At most once a minute: close claimed-but-undecided rows older than STUCK_DECISION_MS. Never throws. */
  async sweepStuckDecisions(nowMs: number): Promise<number> {
    if (nowMs - this.lastSweepAt < 60_000) return 0;
    this.lastSweepAt = nowMs;
    try {
      const n = await this.repo.expireStuckDecisions(new Date(nowMs - STUCK_DECISION_MS));
      if (n > 0) this.logger.error(`[signal-trader] closed ${n} stuck decision(s) as SKIP evaluation_timeout (claimed > ${STUCK_DECISION_MS / 60_000} min ago, never decided)`);
      return n;
    } catch (err) {
      this.logger.warn(`[signal-trader] stuck-decision sweep failed: ${errText(err)}`);
      return 0;
    }
  }

  /** One evaluation of one signal. Never throws: every claimed decision is finished. */
  evaluate(e: SignalReadyEvent, now: Date = new Date()): Promise<EvaluationResult | null> {
    return decisionClock.run(new Stopwatch(), () => this.evaluateTimed(e, now));
  }

  private async evaluateTimed(e: SignalReadyEvent, now: Date): Promise<EvaluationResult | null> {
    const prior = await this.repo.decisionsFor(e.signalId);
    let evaluation = 1;
    if (prior.length > 0) {
      if (prior.some((d) => d.decision === 'TAKE' || d.decision === 'PAPER' || d.status === 'PENDING')) return null;
      const last = prior[prior.length - 1];
      const corroborated = last.skipReason === 'low_confidence' && e.agreeCount > (last.agreeCount ?? 0);
      if (!corroborated || prior.length >= MAX_EVALUATIONS) return null;
      evaluation = last.evaluation + 1;
    }

    const owner = this.cfg.ownerUserId;
    let signal: SignalView | null = null;
    let readError: string | null = null;
    try {
      signal = await this.repo.signal(e.signalId);
    } catch (err) {
      readError = errText(err);
    }
    decisionClock.getStore()?.received(signal?.receivedAt, now);
    const decisionId = await this.repo.claimDecision({
      signalId: e.signalId,
      evaluation,
      clusterId: e.clusterId ?? null,
      channelId: signal?.channelId ?? null,
      userId: owner,
      underlying: signal?.underlying ?? null,
      mode: this.cfg.mode,
      agreeCount: e.agreeCount,
      conflict: e.conflict === true,
    });
    if (!decisionId) return null; // a duplicate event: someone else is evaluating it

    if (!signal) {
      return this.skip(decisionId, 'signal_unreadable', readError ?? 'the signal is missing or not tradable as stated', [], null, null, 'unknown channel', e.signalId);
    }
    const channel = await this.repo.channelTitle(signal.channelId).catch(() => signal!.channelId ?? 'unknown channel');
    try {
      return await this.pipeline(decisionId, signal, e, channel, now);
    } catch (err) {
      this.logger.error(`[signal-trader] evaluation of ${e.signalId} failed: ${errText(err)}`);
      return this.skip(decisionId, 'internal_error', errText(err), [], null, null, channel, describeSignal(signal));
    }
  }

  /** Facts that do not depend on the entry price (one read per evaluation / trigger fire). */
  private async gatherBase(s: SignalView, e: Pick<SignalReadyEvent, 'clusterId'>, now: Date): Promise<BaseFacts> {
    const cfg = this.cfg;
    const owner = cfg.ownerUserId;
    const exchange = segmentFor(s);
    let contract: ResolveResult | null = null;
    try {
      contract = resolveContract(await this.master.getInstrumentMaster(), s, now);
    } catch (err) {
      contract = { ok: false, reason: `instrument master unavailable: ${errText(err)}` };
    }
    const c = contract.ok ? contract.contract : null;
    let marketOpen: boolean | null = null;
    let minutesToClose: number | null = null;
    try {
      marketOpen = this.clock.isOpen(c?.exchange ?? exchange, now);
      minutesToClose = this.clock.minutesToClose(c?.exchange ?? exchange, now);
    } catch {
      marketOpen = null;
    }
    const ltp = c && owner ? await this.quotes.ltp(owner, c.token, c.exchange).catch(() => null) : null;
    const [tradesToday, signalLossToday, clusterTaken, holding, coreOff] = await Promise.all([
      this.safe(() => this.repo.tradesToday(cfg.mode, now)),
      this.safe(() => this.repo.signalLossToday(now)),
      this.safe(() => this.repo.clusterTaken(e.clusterId ?? null)),
      c && owner ? this.safe(() => this.repo.holding(owner, c.token, now)) : Promise.resolve(null),
      owner ? this.safe(() => coreEntryAllowed('signal-trader', { userId: owner, ref: c?.tradingsymbol ?? s.underlying })) : Promise.resolve(false),
    ]);
    const slEnf = slEnforceability(this.env, owner, c?.exchange ?? null, c?.tradingsymbol ?? null);
    return { contract, c, marketOpen, minutesToClose, ltp, tradesToday, signalLossToday, clusterTaken, clusterId: e.clusterId ?? null, holding, coreOff, slEnf };
  }

  /** Runs `work` exactly as before; inside an evaluation / trigger fire, its ms is recorded under `step` (record only). */
  private timed<T>(step: TimedStep, work: () => Promise<T>): Promise<T> {
    const sw = decisionClock.getStore();
    return sw ? sw.time(step, work) : work();
  }

  /** The judge record with this evaluation's `timings` (a plain-object record only; else unchanged). Never throws. */
  private stamp(judge: unknown): unknown {
    try {
      const sw = decisionClock.getStore();
      if (!sw || !judge || typeof judge !== 'object' || Array.isArray(judge)) return judge;
      const timings = sw.snapshot();
      return timings ? { ...(judge as Record<string, unknown>), timings } : judge;
    } catch {
      return judge;
    }
  }

  private async safe<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (err) {
      this.logger.warn(`[signal-trader] fact read failed: ${errText(err)}`);
      return null;
    }
  }

  /** Engine SL (when the signal has none) + plan + risk manager + the full gate, at entry price `price`. */
  private async planAndGate(decisionId: string, s: SignalView, base: BaseFacts, price: number | null, now: Date, cfgOver?: SignalTraderConfig): Promise<{ gate: GateResult; plan: EntryPlan | null }> {
    const cfg = cfgOver ?? this.cfg;
    const owner = cfg.ownerUserId;
    let engineSl: number | null = null;
    let engineSlInfo: GateFacts['engineSlInfo'] = null;
    if (s.sl === null && base.c && price !== null && price > 0) {
      if (!cfg.engineSl) {
        engineSlInfo = { method: null, detail: 'SIGNAL_ENGINE_SL=off' };
      } else {
        try {
          const r = await this.context.engineSl({ signal: s, contract: base.c, price, ownerUserId: owner, now, optionPct: cfg.engineSlOptionPct, bufferPct: cfg.engineSlBufferPct });
          engineSl = r.sl;
          engineSlInfo = { method: r.method, detail: r.detail };
        } catch (err) {
          engineSlInfo = { method: null, detail: `engine SL failed: ${errText(err)}` };
        }
      }
    }
    // Engine targets when the channel gave none, or the price already ran past every one (a late call).
    let engineTargets: GateFacts['engineTargets'] = null;
    const chTargets = s.targets.filter((t) => Number.isFinite(t) && t > 0);
    const allPassed = price !== null && chTargets.length > 0 && (s.side === 'BUY' ? price >= Math.max(...chTargets) : price <= Math.min(...chTargets));
    if ((chTargets.length === 0 || allPassed) && base.c && price !== null && price > 0) {
      try {
        engineTargets = await this.context.engineTargets({ signal: s, contract: base.c, price, sl: s.sl ?? engineSl, ownerUserId: owner, now });
      } catch (err) {
        engineTargets = { targets: [], methods: [], detail: `engine targets failed: ${errText(err)}` };
      }
    }
    const planned = planEntry({ signal: s, contract: base.contract, ltp: price, engineSl, engineSlInfo, engineTargets }, cfg);
    const plan = planned.plan;
    const riskManager = plan ? await this.safe(() => this.risk.validateTrade(this.riskDto(plan, decisionId))) : null;
    const facts: GateFacts = {
      signal: s,
      ownerUserId: owner,
      marketOpen: base.marketOpen,
      minutesToClose: base.minutesToClose,
      contract: base.contract,
      ltp: price,
      engineSl,
      engineSlInfo,
      tradesToday: base.tradesToday,
      signalLossToday: base.signalLossToday,
      clusterTaken: base.clusterTaken,
      holding: base.holding,
      coreKillSwitchOff: base.coreOff,
      riskManager: riskManager
        ? { allowed: riskManager.allowed, reason: riskManager.reason, limitName: riskManager.limitName, limitValue: riskManager.limitValue, exposureUsed: riskManager.exposureUsed }
        : null,
      liveTradingEnabled: isLiveTradingEnabled(),
      slEnforceable: { ok: base.slEnf.ok, detail: base.slEnf.detail },
    };
    return { gate: evaluateGate(facts, planned.checks, cfg), plan };
  }

  private async pipeline(decisionId: string, s: SignalView, e: SignalReadyEvent, channel: string, now: Date): Promise<EvaluationResult> {
    const what = describeSignal(s);
    void this.recordTrend(decisionId, s, now);
    const base = await this.gatherBase(s, e, now);
    const pg = await this.planAndGate(decisionId, s, base, base.ltp, now);
    if (!pg.gate.pass || !pg.plan) {
      const armed = await this.maybeArm(decisionId, s, e, channel, now, base, pg.gate);
      if (armed) return armed;
      // Live + learning: a call the live gate refuses (cap, trades/day, kill switch…) is still LEARNING-paper-traded
      // on the paper-mode plan, so the night review keeps scoring it. Marked liveGateBlocked: act() never sends it live.
      if (liveLearning(this.cfg)) {
        const lp = await this.planAndGate(decisionId, s, base, base.ltp, now, { ...this.cfg, mode: 'paper' });
        if (lp.gate.pass && lp.plan) {
          const lj = await this.runJudge(decisionId, s, e, channel, now, lp.plan, base.tradesToday, base.c);
          const take = learnTake(lj, e.agreeCount ?? 1, e.conflict === true, now);
          // Keep WHY the live gate refused: the paper re-check below passes, and its checks are what gets stored. Without
          // this, 16 refused live calls (3-9 Nov) carried "risk_manager" and no number (self-review ticket 2026-11-10).
          const liveFailed = pg.gate.checks.find((x) => x.name === pg.gate.skipReason);
          const liveName = pg.gate.skipReason ?? 'gate';
          const liveDetail = liveFailed?.detail ?? '';
          // F4: a risk_manager refusal also stores its numbers (limit name / value / used) and counts toward the owner alert.
          const liveLimit = liveName === 'risk_manager' ? SignalTraderService.liveLimitOf(pg.gate.checks) : null;
          if (liveName === 'risk_manager') this.noteRiskBlock(now, what, liveLimit, liveDetail);
          const blocked = { ...take, record: { ...(take.record as Record<string, unknown>), liveGateBlocked: liveName, liveGateDetail: liveDetail, ...(liveLimit ? { liveGateLimit: liveLimit } : {}) } };
          const checks: GateCheck[] = [...lp.gate.checks, { name: 'live_gate', ok: false, required: false, detail: `${liveName}: ${liveDetail}`, ...(liveLimit ? { limit: liveLimit } : {}) }];
          this.logger.warn(`[signal-trader] ${what}: not sent live — ${liveName}: ${liveDetail}; paper (learning) instead`);
          void sendOpsAlert(`signal-live-gate:${decisionId}`, `Signal ${what} (${channel}): not sent live — ${liveName}: ${liveDetail}. Paper only.`);
          return this.act(decisionId, s, channel, now, checks, lp.plan, blocked, base);
        }
      }
      const failed = pg.gate.checks.find((x) => x.name === pg.gate.skipReason);
      // Paper asks the judge on every planned call, so each SKIP still carries its OI / level / trend read.
      const judged = this.cfg.mode === 'paper' && pg.plan ? (await this.runJudge(decisionId, s, e, channel, now, pg.plan, base.tradesToday, base.c)).record : null;
      return this.skip(decisionId, pg.gate.skipReason ?? 'gate', failed?.detail ?? '', pg.gate.checks, judged, pg.plan, channel, what, now);
    }
    const j = await this.runJudge(decisionId, s, e, channel, now, pg.plan, base.tradesToday, base.c);
    if (learning(this.cfg)) return this.act(decisionId, s, channel, now, pg.gate.checks, pg.plan, learnTake(j, e.agreeCount ?? 1, e.conflict === true, now), base);
    // Live + learning: a SKIP still opens its learning paper trade (act() never sends a learnTaken outcome live).
    if (!j.ok && liveLearning(this.cfg)) return this.act(decisionId, s, channel, now, pg.gate.checks, pg.plan, learnTake(j, e.agreeCount ?? 1, e.conflict === true, now), base);
    if (!j.ok) return this.skip(decisionId, j.reason, j.detail, pg.gate.checks, j.record, pg.plan, channel, what);
    return this.act(decisionId, s, channel, now, pg.gate.checks, pg.plan, j, base);
  }

  /** The market sheet for the record; null when off or failed. Never throws. */
  private readSheet(s: SignalView, spot: number | null, now: Date, contract: { price: number; tick: number; expiry: string | null }): Promise<SignalSheet | null> {
    if (!this.sheet) return Promise.resolve(null);
    return this.sheet.forSignal(s, spot, now, contract).catch(() => null);
  }

  /** The trend block (domain/trend-tag). Never throws; a failure is an `unavailable` block with the reason. */
  private trendBlock(s: SignalView, now: Date): Promise<CtxBlock> {
    return Promise.resolve()
      .then(() => this.context.trend({ signal: s, exchange: segmentFor(s), now }))
      .catch((err: unknown) => ({ status: 'unavailable' as const, reason: `trend tag: ${errText(err)}` }));
  }

  /**
   * WITH / AGAINST the trend on the decision row (signal_decisions.trend), RECORD ONLY: fired and
   * forgotten at the start of the pipeline so it never holds the signal up, and nothing reads it back
   * for the gate, the sizing, the judge's rules or the exits. Never throws.
   */
  private async recordTrend(decisionId: string, s: SignalView, now: Date): Promise<void> {
    try {
      const b = await this.trendBlock(s, now);
      const row = b.status === 'present' ? { status: 'present', ...(b.value as Record<string, unknown>) } : { status: b.status, reason: b.reason, computedAt: now.toISOString() };
      await this.repo.recordTrend(decisionId, row);
    } catch (err) {
      this.logger.warn(`[signal-trader] trend tag for ${decisionId}: ${errText(err)}`);
    }
  }

  /**
   * A late entry's room, from the packet's own level book + chain blocks and the option's delta. Only the
   * delta read is raced against `deadlineMs` (lateRoom itself is synchronous): past it the delta is null, so
   * the room lists it in `missing` like any other unread input. Never throws.
   */
  private async lateRoomFor(s: SignalView, plan: EntryPlan, market: Record<string, CtxBlock>, contract: ResolvedContract | null, owner: string | null, now: Date, deadlineMs: number): Promise<{ room: LateRoom; deltaTimedOut: boolean }> {
    const val = (b: CtxBlock | undefined) => (b && b.status === 'present' && b.value && typeof b.value === 'object' ? (b.value as Record<string, unknown>) : {});
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const st = val(market.structure);
    const ch = val(market.chain);
    let deltaTimedOut = false;
    const delta = contract
      ? await withinDeadline<number | null>(
          Promise.resolve()
            .then(() => this.context.optionDelta({ signal: s, contract, ownerUserId: owner, now }))
            .catch(() => null),
          deadlineMs,
          () => {
            deltaTimedOut = true;
            return null;
          },
        )
      : null;
    const room = lateRoom({
      kind: s.instrumentKind,
      side: plan.side,
      ltp: plan.ltp,
      sl: plan.sl,
      targets: plan.targets,
      spot: num(st.spot),
      nearestSupport: num(st.nearestSupport),
      nearestResistance: num(st.nearestResistance),
      callWall: num(ch.callWall),
      putWall: num(ch.putWall),
      delta,
    });
    return { room, deltaTimedOut };
  }

  /** The AI judge on a plan. Never throws (an unavailable judge = SKIP). */
  private async runJudge(decisionId: string, s: SignalView, e: SignalReadyEvent, channel: string, now: Date, plan: EntryPlan, tradesToday: number | null, contract?: ResolvedContract | null): Promise<JudgeOutcome> {
    // 2026-11-05: the judge's min confidence / default take may be self-review overrides (session-open values).
    const cfg = withSignalTuning(this.cfg, this.sessionTuning);
    const owner = cfg.ownerUserId;
    const what = describeSignal(s);
    const cluster = await this.repo.cluster(e.clusterId ?? null).catch(() => null);
    const agreeCount = e.agreeCount ?? cluster?.agreeCount ?? 1;
    const conflict = e.conflict === true || cluster?.conflict === true;
    // 2026-11-04: event days reach the judge only on the default-TAKE prompt (skip = the v5 packet exactly).
    const takeDefault = cfg.judgeDefault === 'take';
    // 2026-11-25: MESSAGE_READER=on adds channelViews.verifiedNotes + its prompt rule (v7 / v9-take); off / shadow = unchanged.
    const verifiedNotes = parseMessageReaderConfig(this.env).mode === 'on';
    // 2026-11-25 speed: each market-data source gets at most this long; a miss reaches the judge as unavailable.
    const deadlineMs = cfg.contextDeadlineMs;
    // Timings (record only): each context block's ms from the start of the collection.
    const sw = decisionClock.getStore();
    const blockMs: Record<string, number> = {};
    const ctxStart = sw ? sw.read() : null;
    const blockDone = (key: string) => {
      try {
        const t = sw?.read() ?? null;
        if (ctxStart !== null && t !== null) blockMs[key] = t - ctxStart;
      } catch {
        // record only
      }
    };
    const [market, channelStats, channelViews, events, trend] = await this.timed('contextMs', () => Promise.all([
      // SIGNAL_CONTEXT_DEADLINE_MS caps EACH block (a slow one turns `unavailable`; the others are kept).
      this.context.build({ underlying: s.underlying, kind: s.instrumentKind, exchange: plan.exchange, ownerUserId: owner, now, ltp: plan.ltp, expiry: contract?.expiry ?? null, deadlineMs, ...(sw ? { onBlock: (key: string, ms: number) => { blockMs[key] = ms; } } : {}) }),
      this.repo.channelStats(s.channelId).catch(() => null),
      // Telegram channels' market views on this underlying (read-only context; never a trigger).
      Promise.resolve()
        // verifiedNotes on/off is decided once above and passed down: the repository never reads the env.
        .then(() => this.repo.channelViews(s.underlying, now, null, verifiedNotes)) // no sector lookup here: sector claims are not matched
        .catch((err: unknown) => ({ status: 'unavailable', reason: `channel views: ${err instanceof Error ? err.message : String(err)}` })),
      takeDefault ? this.eventsFor(s.underlying, now) : Promise.resolve(null),
      // Informational (record only): WITH / AGAINST / MIXED / UNKNOWN the 15m trend, or unavailable with the reason.
      this.trendBlock(s, now).then((b) => {
        blockDone('trend');
        return b;
      }),
    ]));
    market.trend = trend;
    if (sw) for (const [key, ms] of Object.entries(blockMs)) sw.block(key, market[key]?.status, ms);
    // 2026-11-04: the per-trade cap the judge reasons with is the underlying's own (GOLD ₹7,500 via
    // HARD_LOSS_EXIT_RUPEES_BY_UNDERLYING) — the same figure the gate sized against (gate.ts riskCapFor).
    // It said ₹2,000 for GOLD, so reward/risk on a GOLD call was judged against a cap 3.75× too small.
    const lossCap = riskCapFor(s.underlying, plan.tradingsymbol, cfg.maxLossPerTrade, this.env);
    // The judge's numbers (domain/judge-noise): noise units + both stops in them, intrinsic from SPOT, chain labels.
    const facts = packetMarketFacts(market);
    const lotQty = plan.lots > 0 ? plan.qty / plan.lots : plan.lotSize;
    market.noise = await this.timed('noiseMs', () =>
      withinDeadline<CtxBlock>(
        Promise.resolve()
          .then(() => this.context.noise({ signal: s, contract: contract ?? null, price: plan.ltp, planSl: plan.sl > 0 ? plan.sl : null, cap: lossCap, lotQty, spot: facts.spot, vix: facts.vix, ownerUserId: owner, now }))
          .catch((err: unknown) => ({ status: 'unavailable' as const, reason: `noise units: ${err instanceof Error ? err.message : String(err)}` })),
        deadlineMs,
        (reason) => ({ status: 'unavailable', reason: `noise units: ${reason}` }),
      ),
    );
    labelChain(market);
    const optionValueBlock = optionValue({
      kind: s.instrumentKind,
      strike: s.strike,
      ltp: plan.ltp,
      spot: facts.spot,
      spotSource: facts.spotSource,
      future: facts.future,
      daysToExpiry: daysToExpiry(contract?.expiry ?? null, now),
    });
    // Self-review lessons (SELF_REVIEW_LESSONS=on, gated: ≥ 2 right cases from ≥ 2 sessions). Never throws.
    let judgeLessons: InjectedLesson[] = [];
    try {
      judgeLessons = this.lessons?.inject('SIGNAL_JUDGE') ?? [];
    } catch {
      judgeLessons = [];
    }
    const lateRead = plan.late ? await this.timed('lateRoomMs', () => this.lateRoomFor(s, plan, market, contract ?? null, owner, now, deadlineMs)) : null;
    const late = plan.late && lateRead ? { ...plan.late, room: lateRead.room } : null;
    // One warn per decision naming every source that hit SIGNAL_CONTEXT_DEADLINE_MS (else the miss is silent).
    const deadlineReason = `timed out after ${deadlineMs} ms`;
    const missed = [
      ...Object.entries(market)
        .filter(([key, b]) => key !== 'noise' && b?.status === 'unavailable' && typeof b.reason === 'string' && b.reason.endsWith(deadlineReason))
        .map(([key]) => key),
      ...(market.noise?.status === 'unavailable' && market.noise.reason === `noise units: ${deadlineReason}` ? ['noise'] : []),
      ...(lateRead?.deltaTimedOut ? ['late-room delta'] : []),
    ];
    if (missed.length > 0) this.logger.warn(`[signal-trader] ${what}: deadline ${deadlineMs} ms hit — ${missed.join(', ')}`);
    const packet = {
      promptVersion: signalJudgePromptVersion(cfg.judgeDefault, verifiedNotes),
      at: now.toISOString(),
      signal: { text: s.rawText.slice(0, 1500), parsed: what, channel, receivedAt: s.receivedAt?.toISOString() ?? null, horizon: s.horizon ?? 'INTRADAY' },
      cluster: { agreeCount, conflict, channels: cluster?.channelIds.length ?? null, strong: !conflict && agreeCount >= cfg.strongChannels },
      channelStats: channelStatsForJudge(channelStats) ?? { status: 'unavailable', reason: 'no self-review byChannel stats yet', scoredCalls: 0, sampleSufficient: false },
      channelViews,
      plan: {
        contract: plan.tradingsymbol,
        side: plan.side,
        ltp: plan.ltp,
        limit: plan.limitPrice,
        sl: plan.sl,
        slSource: plan.slSource,
        engineSl: plan.engineSl ?? null,
        trigger: plan.trigger ? { price: plan.trigger.price, op: plan.trigger.op, expiresAt: plan.trigger.expiresAt } : null,
        targets: plan.targets,
        lots: plan.lots,
        qty: plan.qty,
        riskRupees: plan.riskRupees,
        late,
        optionValue: optionValueBlock,
      },
      caps: { maxLots: cfg.maxLots, maxLossPerTrade: lossCap, tradesToday, maxTradesPerDay: cfg.maxTradesPerDay },
      market,
      ...(events ? { events } : {}),
      ...(judgeLessons.length ? { lessons: judgeLessons } : {}),
    };
    // Read while the judge thinks, so it adds no time.
    const sheetRead = this.readSheet(s, facts.spot, now, { price: plan.limitPrice, tick: plan.tickSize, expiry: contract?.expiry ?? s.expiry });
    const system = signalJudgeSystem(cfg.judgeDefault, cfg.judgeMinConfidence, verifiedNotes);
    const out = await this.timed('modelMs', () =>
      this.judge.judge(packet, {
        model: cfg.judgeModel, timeoutMs: cfg.judgeTimeoutMs, slotWaitMs: cfg.judgeSlotWaitMs, userId: owner,
        system,
      }),
    );
    // The decision never waits for the record: a sheet not ready by now is left out.
    const sheet = await withinDeadline(sheetRead, 250, () => null);
    const extra = { packet, ...(sheet ? { sheet } : {}) };
    if (!out.ok) {
      return { ok: false, reason: out.reason, detail: out.detail, record: { unavailable: out.reason, detail: out.detail, latencyMs: out.latencyMs, ...extra } };
    }
    const v = out.verdict;
    const verdict = judgeDecision(v, { agreeCount, conflict }, cfg);
    // Not awaited: the decision goes on without it.
    void this.secondCheck?.run({
      decisionId, signalId: s.id, now, packet, system, sheet: sheetRead, cluster: { agreeCount, conflict },
      first: { verdict: v, take: verdict.take, effectiveConfidence: verdict.effectiveConfidence, latencyMs: out.latencyMs },
    });
    const record = { ...v, effectiveConfidence: verdict.effectiveConfidence, latencyMs: out.latencyMs, model: cfg.judgeModel, judgedAt: now.toISOString(), ...extra };
    if (!verdict.take) return { ok: false, reason: verdict.reason ?? 'judge_skip', detail: v.reasons[0] ?? '', record };
    return { ok: true, verdict: v, effectiveConfidence: verdict.effectiveConfidence, agreeCount, conflict, record, judgedAt: now.toISOString() };
  }

  /** After the gate and a TAKE verdict: shadow record, or live pre-send check → funds → LIMIT order. */
  private async act(decisionId: string, s: SignalView, channel: string, now: Date, gateChecks: GateCheck[], plan: EntryPlan, j: JudgeTake, base: BaseFacts): Promise<EvaluationResult> {
    const cfg = this.cfg;
    const owner = cfg.ownerUserId;
    const what = describeSignal(s);
    const v = j.verdict;
    // Learning mode trades the plan as built (no stop, fixed size): the judge's tightening does not apply.
    const tightened = plan.learn ? { plan, changed: [] as string[] } : applyJudgeTightening(plan, { sl: v.sl, lots: v.lots }, s.instrumentKind);
    let finalPlan = tightened.plan;
    let judgeWithChanges: Record<string, unknown> = { ...(j.record as Record<string, unknown>), tightened: tightened.changed };
    const { agreeCount, conflict } = j;

    // ---- paper: the TAKE becomes a paper trade; the broker is never called (no funds read either) ----
    // Also in live: a learning outcome (the judge did not TAKE), and a TAKE the live allowlists refuse
    // (liveRouteBlock: SIGNAL_LIVE_UNDERLYINGS, SIGNAL_LIVE_KINDS — options only by default — and
    // SIGNAL_LIVE_FROM_IST, checked at this moment, so a trigger that fires later is checked at its fire time).
    const rec = (j.record ?? {}) as { learnTaken?: unknown; aiDecision?: unknown; liveGateBlocked?: unknown };
    // A learning outcome the judge did not TAKE, or any call the live gate refused, is paper only — never sent.
    const learnOnly = (rec.learnTaken === true && rec.aiDecision !== 'TAKE') || (rec.liveGateBlocked !== undefined && rec.liveGateBlocked !== null);
    let routed = cfg.mode === 'live' && !learnOnly ? liveRouteBlock(cfg, s, now) : null;
    // A delayed call (a re-posted screenshot, or a price already past the band) goes live only with room left
    // from OUR price to the next target it has not reached since the call; the reached ones are dropped.
    if (cfg.mode === 'live' && !learnOnly && routed === null) {
      const d = await this.timed('delayedCheckMs', () => this.delayedCheck(s, finalPlan, owner, now));
      if (d) {
        judgeWithChanges = { ...judgeWithChanges, delayed: d };
        if (!d.room.ok) routed = { reason: d.fresh ? 'moved_no_room' : 'delayed_no_room', detail: `call ${d.ageMin} min old — ${d.room.detail}` };
        else if (d.room.reached.length > 0) finalPlan = { ...finalPlan, targets: d.room.remaining };
      }
    }
    if (cfg.mode === 'paper' || (cfg.mode === 'live' && (learnOnly || routed !== null))) {
      const judge = routed ? { ...judgeWithChanges, liveRouted: routed } : judgeWithChanges;
      if (routed) this.logger.log(`[signal-trader] ${what}: live TAKE paper-traded — ${routed.reason}: ${routed.detail}`);
      await this.repo.finishDecision(decisionId, { gate: gateChecks, judge: this.stamp(judge), plan: finalPlan, decision: 'PAPER', skipReason: null });
      this.announceNotPlaced(decisionId, routed?.reason ?? String(rec.liveGateBlocked ?? 'paper'), judge);
      const n: NoFundsContext = { decisionId, signal: s, plan: finalPlan, expiry: base.c?.expiry ?? null, channel, what, required: finalPlan.limitPrice * finalPlan.qty * contractValueFactor(finalPlan.exchange, finalPlan.tradingsymbol), available: null, method: 'premium' };
      const cause = paperCause({ trigger: 'paper_mode', mode: cfg.mode, record: j.record as Parameters<typeof paperCause>[0]['record'], routed });
      const paper = await this.openPaper(n, 'paper_mode', undefined, cause);
      return { decisionId, decision: 'PAPER', skipReason: null, paper };
    }

    // ---- shadow: identical pipeline, no order ----
    if (cfg.mode !== 'live') {
      await this.repo.finishDecision(decisionId, { gate: gateChecks, judge: this.stamp(judgeWithChanges), plan: finalPlan, decision: 'TAKE', skipReason: null });
      void sendOpsAlert(`signal-take:${decisionId}`, takeAlert({ mode: cfg.mode, channel, plan: finalPlan, agreeCount, conflict, confidence: j.effectiveConfidence, reasons: v.reasons }));
      return { decisionId, decision: 'TAKE', skipReason: null };
    }

    // ---- live: re-check price (the judge took time) right before the order, then enough funds for this entry?
    // (unknown → sent as before; short → PAPER / SKIP).
    // Shared with the desk manager's OPEN (pre-send-checks.ts). MCX mini fallback (owner 2026-11-19): the full lot
    // does not fit the funds or the loss cap → the same call on the mini (same strike + expiry), lots sized to the
    // cap AND the funds (domain/mini-swap). Never throws.
    const pre = await preSendChecks({
      plan: finalPlan,
      signal: s,
      cfg,
      quote: () => this.timed('preSendQuoteMs', () => this.quotes.ltp(owner as string, finalPlan.token, finalPlan.exchange).catch(() => null)),
      margin: (p) => this.brokerMargin(owner as string, p, base.slEnf.qtyUnit),
      available: () => this.readFunds(owner as string),
      mini: (p, px, fundsOk, avail) => this.miniFallback(s, p, px, fundsOk, avail, owner as string, base),
    });
    const fresh = pre.fresh;
    const checks: GateCheck[] = [...gateChecks, ...pre.checks];
    if (pre.stage === 'price') {
      // A crossed stop is a dead call. Otherwise the premium may be back in a moment (CRUDEOIL 8200 PE, 2026-11-09: ₹1.50 out after the judge's 54 s).
      const waiting = fresh !== null && !pre.stillProtective ? null : await this.retryEntry({ kind: 'price', detail: pre.recheck.detail }, decisionId, s, channel, now, checks, finalPlan, j, fresh, base);
      return waiting ?? this.skip(decisionId, 'price_moved', pre.recheck.detail, checks, judgeWithChanges, finalPlan, channel, what);
    }
    if (pre.mini?.plan) {
      this.logger.warn(`[signal-trader] ${what}: MINI fallback — ${pre.mini.check.detail}`);
      finalPlan = pre.plan;
      judgeWithChanges = { ...judgeWithChanges, miniFallback: pre.mini.check.detail };
    }
    const { need, available, funds } = pre;
    const noFunds: NoFundsContext = { decisionId, signal: s, plan: finalPlan, expiry: base.c?.expiry ?? null, channel, what, required: need.required, available, method: need.method };
    if (funds.ok === false) {
      // Cash can free up in minutes (UNIONBANK, 2026-11-09: refused at 15:07, ₹25k came back at 15:09).
      const retry = { kind: 'funds' as const, detail: funds.detail, required: need.required, available, method: need.method, expiry: noFunds.expiry };
      const waiting = await this.retryEntry(retry, decisionId, s, channel, now, checks, finalPlan, j, fresh, base);
      return waiting ?? this.paperOrSkip(noFunds, funds, checks, judgeWithChanges);
    }

    // Age guard: an evaluation that overran the queue limit must never send a live order late.
    const jobStart = queueJob.getStore()?.startedAt;
    if (jobStart !== undefined && Date.now() - jobStart > EVAL_TIMEOUT_MS) {
      return this.skip(decisionId, 'evaluation_timeout', `evaluation took ${Math.round((Date.now() - jobStart) / 1000)} s — too late to send`, checks, judgeWithChanges, finalPlan, channel, what);
    }
    await this.repo.finishDecision(decisionId, { gate: checks, judge: this.stamp(judgeWithChanges), plan: finalPlan, decision: 'TAKE', skipReason: null });
    void sendOpsAlert(`signal-take:${decisionId}`, takeAlert({ mode: 'live', channel, plan: finalPlan, agreeCount, conflict, confidence: j.effectiveConfidence, reasons: v.reasons }));
    const placed = await this.executor.place({
      decisionId,
      ownerUserId: owner as string,
      plan: finalPlan,
      product: cfg.product,
      qtyUnit: base.slEnf.qtyUnit,
      channel,
      signalSummary: what,
      fillWaitSec: cfg.fillWaitSec,
      onRejected: (reason) => this.onBrokerReject(noFunds, reason),
    });
    void now;
    return { decisionId, decision: 'TAKE', skipReason: null, placed: placed.kind };
  }

  /**
   * DELAYED CALLS (domain/late-entry delayedRoom): null when the call is fresh — its own time (a screenshot's
   * CALL_AT, else the post) under SIGNAL_DELAYED_MIN old and the price still in the band. Never throws: a failed
   * history read leaves only the targets behind our price as reached.
   */
  private async delayedCheck(s: SignalView, plan: EntryPlan, owner: string | null, now: Date): Promise<{ callAt: string; ageMin: number; fresh: boolean; extreme: number | null; extremeSource: string | null; room: DelayedRoom } | null> {
    const minAge = envNum('SIGNAL_DELAYED_MIN', DELAYED_DEFAULTS.minAgeMin, 0, 240);
    const minRoom = envNum('SIGNAL_DELAYED_MIN_ROOM', DELAYED_DEFAULTS.minRoom, 0.5, 5);
    const callAt = s.callAt ?? s.receivedAt;
    if (!callAt) return null;
    const ageMin = Math.round((now.getTime() - callAt.getTime()) / 60_000);
    if (ageMin < minAge && !plan.late) return null;
    let ext: { price: number; source: string } | null = null;
    try {
      ext = await this.context.extremeSince({ exchange: plan.exchange, token: plan.token, symbol: plan.tradingsymbol }, plan.side, callAt, now, owner);
    } catch {
      ext = null;
    }
    const room = delayedRoom({ side: plan.side, price: plan.limitPrice, sl: plan.sl, targets: plan.targets, extremeSinceCall: ext?.price ?? null, minRoom });
    this.logger.log(`[signal-trader] ${describeSignal(s)}: delayed call (${ageMin} min, call ${callAt.toISOString()}) — ${room.ok ? 'room OK' : 'NO room'}: ${room.detail}`);
    return { callAt: callAt.toISOString(), ageMin, fresh: ageMin < minAge, extreme: ext?.price ?? null, extremeSource: ext?.source ?? null, room };
  }

  /**
   * A TAKE that failed only on funds or on the price band: keep the decision PENDING in the trigger watch for
   * SIGNAL_ENTRY_RETRY_MIN. Each try is the full gate and this same path, so nothing is bypassed; the judge is reused
   * while fresh. null = no waiting (the caller gives up as before). A real ABOVE / BELOW trigger that fired and then
   * slipped on price goes back to its own wait (rearmTrigger); on funds it is not converted, as before.
   */
  private async retryEntry(retry: EntryRetry, decisionId: string, s: SignalView, channel: string, now: Date, checks: GateCheck[], plan: EntryPlan, j: JudgeTake, ltp: number | null, base: BaseFacts): Promise<EvaluationResult | null> {
    const waitingNow = { decisionId, decision: 'PENDING' as const, skipReason: null };
    if (plan.trigger && (!plan.trigger.retry || plan.trigger.rearmed)) {
      return retry.kind === 'price' ? this.rearmTrigger(decisionId, retry, now, checks, plan, j, ltp) : null;
    }
    if (plan.trigger?.retry) {
      const live = this.pending.get(decisionId);
      if (live) {
        live.trigger.retry = retry;
        live.plan = plan;
        live.gate = checks;
        await this.repo.touchTrigger(decisionId, { ...plan, trigger: live.trigger }).catch(() => undefined);
      }
      return waitingNow;
    }
    const expiresAt = triggerExpiry(now, this.cfg.entryRetryMin, base.minutesToClose, this.cfg.minMinutesToClose);
    if (!expiresAt) return null;
    const pendingNow = await this.safe(() => this.repo.pendingTriggerCount());
    if (pendingNow === null || pendingNow >= this.cfg.triggerMaxPending) return null;
    const trigger: TriggerState = {
      price: plan.limitPrice,
      op: plan.side === 'BUY' ? 'ABOVE' : 'BELOW',
      bandLow: plan.bandLow,
      bandHigh: plan.bandHigh,
      armedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      judgedAt: j.judgedAt,
      lastLtp: ltp,
      lastCheckAt: now.toISOString(),
      retry,
    };
    const planWithRetry: EntryPlan = { ...plan, trigger };
    // The stored and the watched record are the same stamped one, so a later expiry SKIP keeps these timings.
    const armedRecord = this.stamp(j.record);
    if (!(await this.repo.armTrigger(decisionId, { gate: checks, judge: armedRecord, plan: planWithRetry }))) return null;
    this.pending.set(decisionId, {
      decisionId, signal: s, event: { signalId: s.id, clusterId: base.clusterId, agreeCount: j.agreeCount, conflict: j.conflict }, channel, trigger, gate: checks, judge: { ...j, record: armedRecord }, plan: planWithRetry,
      nextPollAt: now.getTime() + ENTRY_RETRY_POLL_SEC * 1000, persistedAt: now.getTime(),
    });
    this.ensureTimer();
    this.logger.log(`[signal-trader] ${describeSignal(s)}: trying again until ${trigger.expiresAt} — ${retry.detail}`);
    void sendOpsAlert(`signal-retry:${decisionId}`, `Signal ${plan.tradingsymbol}: AI said TAKE but ${retry.detail}. Trying again until ${trigger.expiresAt}.`);
    return waitingNow;
  }

  /**
   * HEROMOTOCO 5800 CE ABOVE 140 (2026-11-25): fired at 141, the pre-send quote 18 s later was 138.75 (SL 136.6 still
   * protective) and the call was dropped while price sat 140–145 for ten minutes. A fired ABOVE / BELOW trigger whose
   * pre-send quote slipped (the caller has already refused a crossed SL) goes back to waiting on the SAME band and
   * expiresAt, with `retry` so the expiry SKIPs price_moved. Only while it is still in the watch and before its
   * expiresAt; the row must still be an armed trigger. The watcher fires one trigger at a time and only drops it
   * after a non-WAIT result, so a decision still places at most one order. null = give up as before.
   */
  private async rearmTrigger(decisionId: string, retry: EntryRetry, now: Date, checks: GateCheck[], plan: EntryPlan, j: JudgeTake, ltp: number | null): Promise<EvaluationResult | null> {
    const live = this.pending.get(decisionId);
    if (!live || now.getTime() >= Date.parse(live.trigger.expiresAt)) return null;
    const trigger: TriggerState = {
      ...live.trigger,
      judgedAt: j.judgedAt || live.trigger.judgedAt,
      lastLtp: ltp,
      lastCheckAt: now.toISOString(),
      retry,
      rearmed: true,
    };
    const rearmedPlan: EntryPlan = { ...plan, trigger };
    // The stored and the watched record are the same stamped one, so a later expiry SKIP keeps this try's timings.
    const record = this.stamp(j.record);
    if (!(await this.repo.rearmTrigger(decisionId, { gate: checks, judge: record, plan: rearmedPlan }))) return null;
    live.trigger = trigger;
    live.plan = rearmedPlan;
    live.gate = checks;
    live.judge = { ...j, record };
    live.persistedAt = now.getTime();
    this.logger.log(`[signal-trader] ${describeSignal(live.signal)}: trigger ${trigger.op} ${trigger.price} slipped before sending — waiting again until ${trigger.expiresAt}: ${retry.detail}`);
    void sendOpsAlert(`signal-rearm:${decisionId}`, `Signal ${plan.tradingsymbol}: trigger ${trigger.op} ${trigger.price} hit but ${retry.detail}. Waiting again until ${trigger.expiresAt}.`);
    return { decisionId, decision: 'PENDING', skipReason: null };
  }

  /** The retry window ended: what would have happened at the first try. */
  private giveUpRetry(p: PendingTrigger, retry: EntryRetry): Promise<EvaluationResult> {
    const what = describeSignal(p.signal);
    const plan: EntryPlan = { ...p.plan, trigger: p.trigger };
    if (retry.kind === 'price') return this.skip(p.decisionId, 'price_moved', retry.detail, p.gate, p.judge.record, plan, p.channel, what);
    const check: FundsCheck = {
      name: 'funds', ok: false, required: true, detail: retry.detail, funds: { available: retry.available, required: retry.required, ok: false, method: retry.method },
    };
    const n: NoFundsContext = { decisionId: p.decisionId, signal: p.signal, plan, expiry: retry.expiry, channel: p.channel, what, required: retry.required, available: retry.available, method: retry.method };
    return this.paperOrSkip(n, check, p.gate, p.judge.record);
  }

  /**
   * MCX MINI FALLBACK (domain/mini-swap): null = not applicable (off, not an MCX option BUY with a mini, or the full
   * lot fits). Otherwise a `mini_fallback` check (informational) and, when the swap works, the plan on the mini.
   * The mini is priced from its own live tick; no price → no swap. Never throws.
   */
  private async miniFallback(
    s: SignalView, plan: EntryPlan, fullLtp: number, fundsOk: boolean | null, available: number | null, owner: string, base: BaseFacts,
  ): Promise<{ check: GateCheck; plan: EntryPlan | null } | null> {
    try {
      const miniName = miniNameFor(s.underlying);
      const option = s.instrumentKind === 'CE' || s.instrumentKind === 'PE';
      if (!miniFallbackOn(this.env) || !miniName || !option || plan.side !== 'BUY' || plan.exchange !== 'MCX') return null;
      const fullCap = riskCapFor(s.underlying, plan.tradingsymbol, this.cfg.maxLossPerTrade, this.env);
      const misfit = fullLotMisfit({ fundsOk, riskRupees: plan.riskRupees, cap: fullCap });
      if (!misfit) return null;
      const fail = (detail: string) => ({ check: { name: 'mini_fallback', ok: false, required: false, detail } as GateCheck, plan: null });
      const expiry = base.c?.expiry ?? null;
      const resolved = resolveContract(await this.master.getInstrumentMaster(), { ...s, underlying: miniName, expiry }, new Date());
      if (!resolved.ok) return fail(`full lot ${misfit === 'funds' ? 'short of funds' : `risk ₹${plan.riskRupees} > ₹${fullCap}`}; no ${miniName} contract: ${resolved.reason}`);
      const miniLtp = await this.quotes.ltp(owner, resolved.contract.token, 'MCX').catch(() => null);
      const r = planMini({
        plan, mini: resolved.contract, miniLtp, fullLtp,
        cap: riskCapFor(miniName, resolved.contract.tradingsymbol, this.cfg.maxLossPerTrade, this.env),
        available, fundsBufferPct: this.cfg.fundsBufferPct, maxLots: miniMaxLots(this.env),
      });
      const why = misfit === 'funds' ? 'full lot short of funds' : `full lot risk ₹${plan.riskRupees} > ₹${fullCap}`;
      if (!r.ok) return fail(`${why}; mini not taken: ${r.reason}`);
      return { check: { name: 'mini_fallback', ok: true, required: false, detail: `${why} → ${r.detail}` } as GateCheck, plan: r.plan };
    } catch (err) {
      return { check: { name: 'mini_fallback', ok: false, required: false, detail: `mini fallback failed: ${errText(err)}` } as GateCheck, plan: null };
    }
  }

  /** Broker margin calculator (SmartAPI marginApi over the owner's live session). Never throws. */
  private async brokerMargin(owner: string, plan: EntryPlan, qtyUnit: 'units' | 'lots' | null): Promise<BrokerMargin> {
    if (!this.funds?.margin) return { ok: false, reason: 'margin calculator not wired' };
    try {
      return parseMarginResponse(await this.funds.margin(owner, marginPosition(plan, this.cfg.product, qtyUnit)));
    } catch (err) {
      return { ok: false, reason: errText(err).slice(0, 160) };
    }
  }

  // ───────────────────────── pending triggers (BUY ABOVE / SELL BELOW) ─────────────────────────

  /**
   * The gate failed only because "ABOVE/BELOW x" is not reached yet: re-run the whole gate as if the
   * entry were at x; when that passes (and the judge says TAKE), keep the decision PENDING and watch.
   * null = not a waiting case (the caller SKIPs as before).
   */
  private async maybeArm(decisionId: string, s: SignalView, e: SignalReadyEvent, channel: string, now: Date, base: BaseFacts, gate: GateResult): Promise<EvaluationResult | null> {
    const cfg = this.cfg;
    if (cfg.triggerWaitMin <= 0 || gate.skipReason !== 'entry_tolerance' || !entryNotReached(s, base.ltp, cfg.entryTolerancePct)) return null;
    const trig = triggerOf(s, cfg.entryTolerancePct);
    if (!trig) return null;
    const what = describeSignal(s);
    const expiresAt = triggerExpiry(now, cfg.triggerWaitMin, base.minutesToClose, cfg.minMinutesToClose);
    if (!expiresAt) return null;
    const hyp = await this.planAndGate(decisionId, s, base, trig.price, now);
    if (!hyp.gate.pass || !hyp.plan) {
      const failed = hyp.gate.checks.find((x) => x.name === hyp.gate.skipReason);
      return this.skip(decisionId, hyp.gate.skipReason ?? 'gate', `entry not reached (LTP ${base.ltp} vs ${trig.op} ${trig.price}); at the trigger: ${failed?.detail ?? ''}`, hyp.gate.checks, null, hyp.plan, channel, what, now);
    }
    const pendingNow = await this.safe(() => this.repo.pendingTriggerCount());
    if (pendingNow === null || pendingNow >= cfg.triggerMaxPending) {
      const real = gate.checks.find((x) => x.name === 'entry_tolerance');
      return this.skip(decisionId, 'entry_tolerance', `${real?.detail ?? 'entry not reached'} — trigger watch full (${pendingNow ?? '?'}/${cfg.triggerMaxPending})`, gate.checks, null, null, channel, what);
    }
    const trigger: TriggerState = { ...trig, armedAt: now.toISOString(), expiresAt: expiresAt.toISOString(), judgedAt: null, lastLtp: base.ltp, lastCheckAt: now.toISOString() };
    const planAtTrigger: EntryPlan = { ...hyp.plan, trigger };
    const judged = await this.runJudge(decisionId, s, e, channel, now, planAtTrigger, base.tradesToday);
    if (!judged.ok && !learning(cfg) && !liveLearning(cfg)) return this.skip(decisionId, judged.reason, judged.detail, hyp.gate.checks, judged.record, planAtTrigger, channel, what);
    const j: JudgeTake = judged.ok && !learning(cfg) ? judged : learnTake(judged, e.agreeCount ?? 1, e.conflict === true, now);
    trigger.judgedAt = j.judgedAt;
    const checks: GateCheck[] = [
      ...hyp.gate.checks.map((c) => (c.name === 'entry_tolerance' ? { ...c, ok: null, required: true, detail: `waiting for ${trig.op} ${trig.price} (LTP ${base.ltp}); band [${trig.bandLow}, ${trig.bandHigh}]` } : c)),
    ];
    // The stored and the watched record are the same stamped one, so a later expiry SKIP keeps these timings.
    const armedRecord = this.stamp(j.record);
    if (!(await this.repo.armTrigger(decisionId, { gate: checks, judge: armedRecord, plan: planAtTrigger }))) return null;
    this.pending.set(decisionId, { decisionId, signal: s, event: e, channel, trigger, gate: checks, judge: { ...j, record: armedRecord }, plan: planAtTrigger, nextPollAt: 0, persistedAt: now.getTime() });
    this.ensureTimer();
    void sendOpsAlert(
      `signal-arm:${decisionId}`,
      triggerArmedAlert({ mode: cfg.mode, channel, what, symbol: hyp.plan.tradingsymbol, op: trig.op, price: trig.price, ltp: base.ltp, expiresAt: trigger.expiresAt, slSource: hyp.plan.engineSl ? `engine ${hyp.plan.engineSl.method}` : hyp.plan.slSource }),
    );
    return { decisionId, decision: 'PENDING', skipReason: null };
  }

  private ensureTimer(): void {
    if (this.timer || this.pending.size === 0) return;
    // Outside any evaluation's stopwatch: a timer keeps the async context it was created in, so arming from
    // inside an evaluation would otherwise hand that stopwatch to every later tick (and stamp expiries with it).
    this.timer = decisionClock.exit(() => setInterval(() => void this.checkTriggers(new Date()), Math.min(this.cfg.triggerPollSec, 5) * 1000));
    (this.timer as { unref?: () => void }).unref?.();
  }

  private stopTimerIfIdle(): void {
    if (this.timer && this.pending.size === 0) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Armed triggers held in memory (the page reads the DB; this is for tests / diagnostics). */
  pendingIds(): string[] {
    return [...this.pending.keys()];
  }

  /**
   * One watch pass: expire what is due, poll each armed trigger's LTP at most every
   * SIGNAL_TRIGGER_POLL_SEC (≥ 5 s), and fire the ones inside their no-chase band. Never throws.
   */
  async checkTriggers(now: Date = new Date()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const p of [...this.pending.values()]) {
        try {
          await this.checkOne(p, now);
        } catch (err) {
          this.logger.warn(`[signal-trader] trigger ${p.decisionId} check failed: ${errText(err)}`);
        }
      }
    } finally {
      this.ticking = false;
      this.stopTimerIfIdle();
    }
  }

  private async checkOne(p: PendingTrigger, now: Date): Promise<void> {
    const t = p.trigger;
    if (now.getTime() >= Date.parse(t.expiresAt)) {
      this.pending.delete(p.decisionId);
      await this.enqueue(() => this.expire(p));
      return;
    }
    if (now.getTime() < p.nextPollAt) return;
    // A re-armed trigger keeps the trigger pace: it waits on price, not on the account (the 30 s funds pace).
    p.nextPollAt = now.getTime() + (t.retry && !t.rearmed ? Math.max(ENTRY_RETRY_POLL_SEC, this.cfg.triggerPollSec) : this.cfg.triggerPollSec) * 1000;
    const owner = this.cfg.ownerUserId;
    const ltp = owner ? await this.quotes.ltp(owner, p.plan.token, p.plan.exchange).catch(() => null) : null;
    t.lastLtp = ltp;
    t.lastCheckAt = now.toISOString();
    if (!triggerHit(t, ltp)) {
      if (now.getTime() - p.persistedAt >= 30_000) {
        p.persistedAt = now.getTime();
        await this.repo.touchTrigger(p.decisionId, { ...p.plan, trigger: t }).catch(() => undefined);
      }
      return;
    }
    if (!t.retry) void sendOpsAlert(`signal-trigger:${p.decisionId}:${t.lastCheckAt}`, triggerFiredAlert({ mode: this.cfg.mode, symbol: p.plan.tradingsymbol, op: t.op, price: t.price, ltp: ltp as number }));
    const r = await this.enqueue(() => this.fire(p, new Date(now.getTime())));
    if (r !== 'WAIT') this.pending.delete(p.decisionId);
  }

  /**
   * The trigger price was reached: the FULL gate again on a fresh read (caps, kill switch, risk
   * manager, holding…); the judge again only when its verdict is older than SIGNAL_JUDGE_REUSE_MIN;
   * then the normal shadow / live path (pre-send price, funds, LIMIT order). Price back out of the
   * band by now → keep waiting.
   */
  fire(p: PendingTrigger, now: Date): Promise<EvaluationResult | 'WAIT'> {
    return decisionClock.run(new Stopwatch(), () => {
      decisionClock.getStore()?.received(p.signal?.receivedAt, now);
      return this.fireTimed(p, now);
    });
  }

  private async fireTimed(p: PendingTrigger, now: Date): Promise<EvaluationResult | 'WAIT'> {
    const s = p.signal;
    const what = describeSignal(s);
    try {
      const base = await this.gatherBase(s, p.event, now);
      const pg = await this.planAndGate(p.decisionId, s, base, base.ltp, now);
      if (!pg.gate.pass || !pg.plan) {
        if (pg.gate.skipReason === 'entry_tolerance' && now.getTime() < Date.parse(p.trigger.expiresAt)) return 'WAIT';
        const failed = pg.gate.checks.find((x) => x.name === pg.gate.skipReason);
        return this.skip(p.decisionId, pg.gate.skipReason ?? 'gate', `at the trigger: ${failed?.detail ?? ''}`, pg.gate.checks, p.judge.record, pg.plan ?? p.plan, p.channel, what, now);
      }
      const plan: EntryPlan = { ...pg.plan, trigger: { ...p.trigger } };
      let j: JudgeOutcome = p.judge;
      if (!judgeFresh(p.trigger.judgedAt, now, this.cfg.judgeReuseMin)) {
        j = await this.runJudge(p.decisionId, s, p.event, p.channel, now, plan, base.tradesToday);
      } else {
        j = { ...p.judge, record: { ...(p.judge.record as Record<string, unknown>), reused: true } };
      }
      const untilDone = (r: EvaluationResult): EvaluationResult | 'WAIT' => (r.decision === 'PENDING' ? 'WAIT' : r);
      if (learning(this.cfg)) return untilDone(await this.act(p.decisionId, s, p.channel, now, pg.gate.checks, plan, learnTake(j, p.event.agreeCount ?? 1, p.event.conflict === true, now), base));
      if (!j.ok && liveLearning(this.cfg)) return untilDone(await this.act(p.decisionId, s, p.channel, now, pg.gate.checks, plan, learnTake(j, p.event.agreeCount ?? 1, p.event.conflict === true, now), base));
      if (!j.ok) return this.skip(p.decisionId, j.reason, j.detail, pg.gate.checks, j.record, plan, p.channel, what);
      return untilDone(await this.act(p.decisionId, s, p.channel, now, pg.gate.checks, plan, j, base));
    } catch (err) {
      this.logger.error(`[signal-trader] trigger fire for ${p.decisionId} failed: ${errText(err)}`);
      return this.skip(p.decisionId, 'internal_error', errText(err), p.gate, p.judge.record, p.plan, p.channel, what);
    }
  }

  /** Expiry / give-up: never re-stamped from an ambient stopwatch — the record keeps the timings stored at arm time. */
  private expire(p: PendingTrigger): Promise<EvaluationResult> {
    return decisionClock.exit(() => this.expireNow(p));
  }

  private expireNow(p: PendingTrigger): Promise<EvaluationResult> {
    const t = p.trigger;
    if (t.retry) return this.giveUpRetry(p, t.retry);
    const mins = Math.round((Date.parse(t.expiresAt) - Date.parse(t.armedAt)) / 60_000);
    return this.skip(p.decisionId, 'trigger_expired', `waited ${mins} min for ${t.op} ${t.price}; last LTP ${t.lastLtp ?? '?'}`, p.gate, p.judge.record, { ...p.plan, trigger: t }, p.channel, describeSignal(p.signal));
  }

  /** After a restart: every PENDING trigger back into the watch (expired ones SKIPped at once). */
  async resumeTriggers(now: Date = new Date()): Promise<number> {
    const rows = await this.repo.pendingTriggers();
    let n = 0;
    for (const r of rows) {
      if (this.pending.has(r.id)) continue;
      const trigger = readTrigger(r.plan);
      const signal = await this.repo.signal(r.signalId).catch(() => null);
      const channel = await this.repo.channelTitle(r.channelId ?? null).catch(() => r.channelId ?? 'unknown channel');
      const gate = Array.isArray(r.gate) ? (r.gate as unknown as GateCheck[]) : [];
      const plan = (r.plan ?? null) as unknown as EntryPlan | null;
      const judge = judgeFromRecord(r.judge, r.agreeCount ?? 1, r.conflict === true);
      if (!trigger || !signal || !plan || !judge) {
        await this.skip(r.id, 'internal_error', 'pending trigger unreadable after a restart', gate, r.judge, plan, channel, signal ? describeSignal(signal) : r.signalId);
        continue;
      }
      const p: PendingTrigger = {
        decisionId: r.id,
        signal,
        event: { signalId: r.signalId, clusterId: r.clusterId ?? null, agreeCount: r.agreeCount ?? 1, conflict: r.conflict === true },
        channel,
        trigger,
        gate,
        judge,
        plan,
        nextPollAt: 0,
        persistedAt: now.getTime(),
      };
      if (now.getTime() >= Date.parse(trigger.expiresAt)) {
        await this.enqueue(() => this.expire(p));
        continue;
      }
      this.pending.set(r.id, p);
      n++;
    }
    this.ensureTimer();
    if (n) this.logger.warn(`[signal-trader] resumed ${n} pending trigger(s)`);
    return n;
  }

  /** The owner's RMS available cash; null (= 'unknown') on any failure. Never throws. */
  private async readFunds(owner: string): Promise<number | null> {
    if (!this.funds) return null;
    try {
      const v = await this.funds.available(owner);
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    } catch (err) {
      this.logger.warn(`[signal-trader] funds read failed (recorded unknown): ${errText(err)}`);
      return null;
    }
  }

  /**
   * Every check and the judge said TAKE, the account is short: a PAPER trade when the owner's
   * `paperOnNoFunds` is on (decision PAPER — not a TAKE, so no live cap counts it), else a plain
   * SKIP('insufficient_funds'). No broker call either way.
   */
  private async paperOrSkip(n: NoFundsContext, check: FundsCheck, checks: GateCheck[], judge: unknown): Promise<EvaluationResult> {
    const on = this.paper ? await this.repo.paperOnNoFunds() : false;
    if (!on) {
      const why = this.paper ? 'paper-on-no-funds is OFF' : 'paper path not wired';
      return this.skip(n.decisionId, SIGNAL_PAPER_SKIP_REASON, `${check.detail} — ${why}`, checks, judge, n.plan, n.channel, n.what);
    }
    await this.repo.finishDecision(n.decisionId, { gate: checks, judge: this.stamp(judge), plan: n.plan, decision: 'PAPER', skipReason: SIGNAL_PAPER_SKIP_REASON });
    this.announceNotPlaced(n.decisionId, SIGNAL_PAPER_SKIP_REASON, judge);
    const paper = await this.openPaper(n, 'funds_check');
    return { decisionId: n.decisionId, decision: 'PAPER', skipReason: SIGNAL_PAPER_SKIP_REASON, paper };
  }

  /**
   * The broker rejected a live entry: when the text says funds/margin and the setting is on, the
   * decision becomes PAPER — at most once (claimPaperFallback is a conditional update on 'TAKE').
   */
  async onBrokerReject(n: NoFundsContext, reason: string): Promise<PaperOpenResult | null> {
    if (!isFundsRejection(reason) || !this.paper) return null;
    if (!(await this.repo.paperOnNoFunds())) return null;
    const check = {
      name: 'broker_funds_reject',
      ok: false,
      required: true,
      detail: `broker rejected the entry for funds/margin: ${reason.slice(0, 300)}`,
      funds: { available: n.available, required: n.required, ok: false, method: n.method },
    };
    if (!(await this.repo.claimPaperFallback(n.decisionId, check))) return null;
    return this.openPaper(n, 'broker_reject', reason);
  }

  private async openPaper(n: NoFundsContext, trigger: PaperOpenInput['trigger'], brokerReason?: string, cause?: PaperCause): Promise<PaperOpenResult> {
    const c = cause ?? paperCause({ trigger, mode: this.cfg.mode });
    const why = c.why;
    let res: PaperOpenResult;
    try {
      res = await (this.paper as PaperLike).open({
        decisionId: n.decisionId,
        plan: n.plan,
        signal: n.signal,
        expiry: n.expiry,
        product: paperProduct(n.signal.instrumentKind, n.signal.horizon, this.cfg.product),
        channel: n.channel,
        what: n.what,
        why,
        trigger,
        causeKey: c.key,
      });
    } catch (err) {
      res = { ok: false, reason: errText(err) };
    }
    const p = n.plan;
    const result = res.ok
      ? `Paper trade ${res.tradeId}${res.duplicate ? ' (already open)' : ''}: ${p.side} ${p.tradingsymbol} x${p.qty} @ ${res.entryPrice ?? p.limitPrice} | SL ${p.sl} | T1 ${p.targets[0] ?? 'none'} — no live order.`
      : `Paper trade could NOT be opened: ${res.reason}`;
    void sendOpsAlert(`signal-paper:${n.decisionId}`, paperAlert({ required: n.required, available: n.available, what: n.what, channel: n.channel, result, brokerReason, paperMode: trigger === 'paper_mode', cause: c.key === 'paper-mode' ? undefined : c.why }));
    return res;
  }

  /**
   * Live mode: the judge approved this call and it was not sent to the broker (SKIP, or PAPER instead). The
   * judge's own SKIP / low confidence is not such a case. Record only: never throws, never changes the decision.
   */
  private announceNotPlaced(decisionId: string, reason: string, judge: unknown): void {
    if (!this.events || this.cfg.mode !== 'live' || !this.cfg.ownerUserId || reason === 'low_confidence') return;
    const rec = (judge && typeof judge === 'object' ? judge : {}) as { verdict?: unknown; aiDecision?: unknown };
    if ((rec.aiDecision ?? rec.verdict) !== 'TAKE') return;
    try {
      const evt: SignalTakeSkippedEvent = { userId: this.cfg.ownerUserId, decisionId, reason };
      this.events.emit(SIGNAL_TAKE_SKIPPED_EVENT, evt);
    } catch (err) {
      this.logger.warn(`[signal-trader] ${SIGNAL_TAKE_SKIPPED_EVENT} listener failed for ${decisionId}: ${errText(err)}`);
    }
  }

  private async skip(
    decisionId: string,
    reason: string,
    detail: string,
    checks: GateCheck[],
    judge: unknown,
    plan: EntryPlan | null,
    channel: string,
    what: string,
    at?: Date,
  ): Promise<EvaluationResult> {
    // F4: a LIVE call the account risk manager refused stores which limit, its value and what was used
    // (liveGateLimit, beside liveGateBlocked like the learning path), and counts toward the owner alert.
    if (reason === 'risk_manager' && this.cfg.mode === 'live') {
      const limit = SignalTraderService.liveLimitOf(checks);
      this.noteRiskBlock(at ?? new Date(), what, limit, detail);
      const rec = judge && typeof judge === 'object' && !Array.isArray(judge) ? (judge as Record<string, unknown>) : {};
      judge = { ...rec, liveGateBlocked: 'risk_manager', liveGateDetail: detail, ...(limit ? { liveGateLimit: limit } : {}) };
    }
    try {
      await this.repo.finishDecision(decisionId, { gate: checks, judge: this.stamp(judge), plan, decision: 'SKIP', skipReason: reason });
    } catch (err) {
      this.logger.error(`[signal-trader] could not record SKIP for ${decisionId}: ${errText(err)}`);
    }
    this.announceNotPlaced(decisionId, reason, judge);
    void sendOpsAlert(`signal-skip:${decisionId}`, skipAlert({ mode: this.cfg.mode, channel, what, reason, detail }));
    return { decisionId, decision: 'SKIP', skipReason: reason };
  }

  /**
   * The shared risk backstop sees the order shape that will actually be sent (price = our LIMIT, so
   * its capital cap is real): the LIVE order, or in paper mode the paper order from its own pool.
   */
  private riskDto(plan: EntryPlan, decisionId: string): ExecuteTradeDto {
    // A learning plan is paper whatever the mode (live + learning trades gate-refused calls on paper).
    if (this.cfg.mode === 'paper' || plan.learn === true) {
      return {
        ...this.liveRiskDto(plan, decisionId),
        isPaper: true,
        strategy: SIGNAL_PAPER_STRATEGY,
        ...(plan.learn ? { entryTags: [LEARNING_PAPER_TAG] } : {}),
      } as unknown as ExecuteTradeDto;
    }
    return this.liveRiskDto(plan, decisionId);
  }

  private liveRiskDto(plan: EntryPlan, decisionId: string): ExecuteTradeDto {
    return {
      symbol: plan.tradingsymbol,
      token: plan.token,
      exchange: plan.exchange,
      side: plan.side,
      orderType: 'LIMIT',
      quantity: plan.qty,
      price: plan.limitPrice,
      positionType: this.cfg.product,
      stoploss: plan.sl,
      isPaper: false,
      source: 'AUTO',
      signalId: decisionId,
      strategy: 'TELEGRAM_SIGNAL',
    } as unknown as ExecuteTradeDto;
  }

  /**
   * A channel follow-up ("SL hit", "exit now"…). Information for the sentinel only: appended to the
   * traded position's thesis (the judge reads it on its next look) and alerted. NEVER an order.
   */
  async handleUpdate(e: SignalUpdateEvent): Promise<void> {
    if (!e?.signalId) return;
    const order = await this.repo.orderForSignal(e.signalId);
    const kind = String(e.kind ?? 'UPDATE');
    const text = String(e.text ?? '').trim() || kind;
    if (!order) return;
    let passed = false;
    if (order.trackerId) {
      const at = new Date().toISOString().slice(11, 16);
      passed = await this.repo.appendThesisNote(order.trackerId, order.userId, `Channel update ${at}Z (${kind}${e.price ? ` @ ${e.price}` : ''}): ${text.slice(0, 300)} — information only, not an instruction.`);
    }
    void sendOpsAlert(`signal-update:${order.id}:${kind}:${text.slice(0, 40)}`, updateAlert({ symbol: order.tradingsymbol, kind, text: passed ? text : `${text} (no open tracker to pass it to)` }));
  }
}
