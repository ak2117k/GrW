import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { contractValueFactor } from '@td/shared';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { MANUAL_VERDICT_PREFIX } from '../../sentinel-executor/domain/manual-exit';
import { estimateCharges, segmentFor } from '../../trade-sentinel/charges';
import { isExchangeOpen, sessionFor } from '../../trade-sentinel/market-sessions';
import { isPaperTracker } from '../../trade-sentinel/paper/paper-tracker';
import { ownerChange } from '../domain/owner-rules';
import { isTerminal } from '../domain/plan-transitions';
import { BAR_MS, waitSinceTs, type NewPlanEvent, type TradePlanRow, type WaitCondition } from '../domain/plan.types';
import { planVenue } from '../domain/plan-venue';
import { PLAN_CRON_OFFSET_MS } from '../domain/schedule';
import { evaluateWait } from '../domain/wait-for';
import { TradePlanRepository, type PlanEventRow, type PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { TRADE_PLANS_CONFIG, type LookReason } from '../trade-plans.tokens';
import { parseSignalTraderConfig } from '../../signal-trader/domain/signal-trader.config';
import { PlanActuator, type ActResult } from './plan-actuator.service';
import { OwnerBrokerSessionProvider } from '../../sentinel-executor/services/owner-broker-session.provider';
import { ownerOrderBookReader, sweepPendingAdds, type PendingAddSweepDeps } from './plan-add.service';
import { PLAN_AGENT_KIND, PlanLookService } from './plan-look.service';
import { releaseDeadEntry } from './plan-entry-release';
import { PlanStore } from './plan-store.service';

/** agent_instances row the scheduler (Task 23) heartbeats on every pass. */
export const PLAN_SCHEDULER_KIND = 'plan-scheduler';
export const PLAN_SCHEDULER_SUBJECT = 'main';
/** A plan with no look for 2 × its 15m cadence is silent (spec §6.8). */
export const SILENT_AFTER_MS = 2 * BAR_MS;
/** The scheduler is silent after 35 min without a heartbeat (two missed passes + margin). */
export const SCHEDULER_SILENT_AFTER_MS = 35 * 60_000;
/** silentCheck cadence. */
export const SILENT_CHECK_MS = 5 * 60_000;
/**
 * The scheduler's bar pass fires this long after each 15m close (PLAN_BAR_CRON '20 0,15,30,45 * * * *'). Shared with
 * the scheduler (Task 23 should import it). A wait met on a bar is the scheduler's to act on only when THIS process was
 * already up at that bar's pass (bootAt <= bar close + offset); otherwise the pass ran in no process → stale.
 */
export { PLAN_CRON_OFFSET_MS };
/** Exit retries: at most one per 15m bar, at most this many, then a terminal ops alert. */
export const MAX_EXIT_RETRIES = 4;
/** Exit refusals that are configuration, not transient: never retried. */
const CONFIG_REFUSALS = ['EXIT_AUTHORITY_OFF', 'NO_EXIT_AUTHORITY'];
/** History read for re-evaluating waits / stand-aside conditions on the bars closed while the app was down. */
const BAR_HISTORY_MS = 7 * 86_400_000;
/** Events read for the WAIT_MET / STAND_ASIDE markers. */
const EVENTS_READ = 50;
/** ai_exit_executions statuses meaning the app is exiting (or has exited) the tracker (same set as the adoption sweep). */
const APP_EXIT_STATUSES = ['CLAIMED', 'PLACED', 'FILLED'];
const FAILED_UNKNOWN_FATE = (e: { status: string; reason?: string | null; brokerOrderId?: string | null }) =>
  e.status === 'FAILED' && (!!e.brokerOrderId || String(e.reason ?? '').startsWith('ORDER_UNCERTAIN') || String(e.reason ?? '').startsWith('CANCEL_UNCERTAIN'));
const SILENT_MARK = 'SILENT';
/** B7: the scheduler's heartbeat in ERROR on more than this many distinct passes in a row → one ops alarm per streak. */
export const SCHEDULER_ERROR_PASSES = 2;
/** ai_exit_executions written by the owner's Exit button (ManualExitService) carry verdictId 'man_…'. */
const isOwnerManualExit = (verdictId: string | null | undefined) => typeof verdictId === 'string' && verdictId.startsWith(MANUAL_VERDICT_PREFIX);
const IST_MS = 330 * 60_000;

/** Optional owner/ops alert override (specs); default sendOpsAlert (30 min cooldown per key, telegram_outbox audit). */
export const PLAN_RECOVERY_ALERT = Symbol('PLAN_RECOVERY_ALERT');
export type PlanRecoveryAlert = (key: string, text: string) => Promise<boolean>;

export interface RecoverResult {
  rearmed: number;
  reconciled: number;
  stale: number;
}

interface Actuation {
  effect: string;
  status: string;
  detail?: string;
  decisionId?: string | null;
  retry?: boolean;
  /** This service's retry number (1..MAX_EXIT_RETRIES). */
  attempt?: number;
  /** Tracker quantity the exit was for (the position the failure was about). */
  qty?: number;
}

const isConfigRefusal = (detail: unknown) => CONFIG_REFUSALS.some((c) => String(detail ?? '').startsWith(c));
/** IST midnight (as an instant) of the IST day containing `at`. */
function istDayStart(at: Date): Date {
  const d = new Date(at.getTime() + IST_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST_MS);
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const r2 = (n: number) => Math.round(n * 100) / 100;
const istHm = (ms: number) => new Date(ms + IST_MS).toISOString().slice(11, 16);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** The next 15m close strictly after `now`. */
const nextClose = (now: Date) => new Date((Math.floor(now.getTime() / BAR_MS) + 1) * BAR_MS);
/** Venue whose clock a plan lives by: the shared planVenue (underlyingRef → contract → MCX underlying name → NSE). */
const venueOf = (p: TradePlanRow): string => planVenue(p);
/** The venue's session open today (IST) as an instant. */
function sessionOpenAt(exchange: string, now: Date): number {
  const d = new Date(now.getTime() + IST_MS);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST_MS;
  return midnight + sessionFor(exchange).openMin * 60_000;
}

/**
 * RESTART RECOVERY and the SILENT-AGENT ALARM (spec 2026-11-30 §6.8, M1 Task 24). Push = deploy (~4 min restart): every
 * waiting plan must come back from the DB alone, and a plan agent that quietly stops must be loud.
 *
 * recover(now) — on boot (onApplicationBootstrap, in the background), TRADE_PLANS shadow|on. Per non-terminal plan:
 *  - agent_instances('trade-plan', planId) → RUNNING;
 *  - IN_TRADE whose (non-paper) tracker is CLOSED → APP_EXIT when a live app exit on it (any ai_exit_executions row
 *    but the owner's Exit button, verdictId man_…) exists since the position's legs opened, else OWNER_EXIT (ownerChange), applied through PlanStore.applyOwner (applyOwnerEvent: WATCHING for a
 *    re-entry, or DONE); the open LIVE/OWNER legs are closed at the tracker's exit price, an OWNER EXIT leg is booked
 *    for an owner exit (no real exit price → legs left open, no owner leg: never a fake P&L). OPEN / missing /
 *    unreadable tracker → nothing (never act on unknown data);
 *  - ENTRY_PENDING whose newest plan entry order (signal_orders ENTRY / REENTRY) died without a fill (FAILED /
 *    REJECTED / CANCELLED) → WATCHING. The STATUS event carries `status`, NOT `to`: it is not an exit, so lastExitAt
 *    (and the one-continuation-fire-per-exit guard) does not move and the dead re-entry is not re-fired by it;
 *  - STOOD_ASIDE whose standAside.untilAt has passed (time-only stand-asides included) or whose `until` condition was
 *    met on a closed bar → WATCHING (stand-aside cleared, again no `to`); the scheduler looks at the next close;
 *  - a WAIT_FOR met on a bar whose scheduler pass (close + PLAN_CRON_OFFSET_MS) ran before THIS process booted — i.e.
 *    in no process: every bar older than the last closed one, and the last one unless the boot was in time for its
 *    pass — is NEVER acted on: one WAIT_MET_STALE event, the wait cleared in
 *    the same version-locked write (no later pass can fire it at the stale price), and a WAIT_MET_STALE look on fresh
 *    bars (the only immediate look at boot). A wait already marked WAIT_MET (the scheduler acted before the restart) is
 *    left alone;
 *  - nextLookAt = the next 15m close via touchSchedule, no version bump (IN_TRADE stops are re-armed by the
 *    scheduler's next look, not at boot).
 *  Exit retry (any status, terminal included): a live plan whose newest EXIT actuation is FAILED (retry) while its
 *  tracker is still OPEN is handed to PlanActuator again (a SUPREME_EXIT alarm, never a raw order) when its venue is
 *  open, and the outcome is reported on the plan (DONE ends the retry). Bounded: failures of the venue's current session
 *  only, one retry per 15m bar, MAX_EXIT_RETRIES then retry:false + one terminal ops alert, configuration refusals
 *  (EXIT_AUTHORITY_OFF / NO_EXIT_AUTHORITY) never retried. Never onto another position: skipped when the tracker opened
 *  after the failure, its |qty| differs from the failure's, an entry leg opened after it, or any owner event / OWNER leg
 *  followed it. Also run by every silentCheck, so it survives a boot after the close.
 *
 * silentCheck(now) — every 5 min, TRADE_PLANS shadow|on, only while NSE or MCX is open:
 *  - a plan in an open venue with no look for > 2 × 15 min (reference: the latest of lastLookAt, createdAt, today's
 *    venue open and this process's boot; plans past validUntil skipped) → sendOpsAlert('plan-silent:<planId>') once per silence streak (the FAILED
 *    agent_instances row marks the streak, so a restart does not re-alert it; the helper's 30 min cooldown on top),
 *    agent_instances FAILED with a SILENT last_error, one STATUS event (cause SILENT_AGENT, no `to`);
 *  - the scheduler heartbeat (agent_instances plan-scheduler/main) older than 35 min while a venue is open and a plan
 *    lives in it → sendOpsAlert('plan-scheduler-silent'); a heartbeat in status ERROR on more than 2 passes in a row →
 *    sendOpsAlert('plan-scheduler-error') once per streak (B7).
 *
 * TRADE_PLANS=off (or no config wired) → no timer, no recovery, no DB read. Never throws.
 * SINGLE PROCESS: the module wiring (Task 27) must run this in exactly one container (AI_AGENTS runs 3).
 */
@Injectable()
export class PlanRecoveryService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PlanRecoveryService.name);
  private readonly cfg: TradePlansConfig;
  private readonly alert: PlanRecoveryAlert;
  private timer: ReturnType<typeof setInterval> | null = null;
  private bootAt: number | null = null;
  private recovering = false;
  private checking = false;
  /** planId → silence reference (ms) already alerted in this process. */
  private readonly alerted = new Map<string, number>();
  private schedulerAlertedRef: number | null = null;
  /** B7: heartbeat instants (ms) of the current run of ERROR scheduler passes; cleared on a non-ERROR beat. */
  private readonly schedulerErrorBeats = new Set<number>();
  private schedulerErrorAlerted = false;

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly store: PlanStore,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig | null,
    @Optional() @Inject(PrismaService) private readonly prisma?: PrismaService | null,
    // Explicit class tokens: a Pick<> type would emit `Object` metadata and never be injected.
    @Optional() @Inject(PlanLookService) private readonly looks?: Pick<PlanLookService, 'look'> | null,
    @Optional() @Inject(PlanActuator) private readonly actuator?: Pick<PlanActuator, 'act'> | null,
    @Optional() @Inject(PLAN_RECOVERY_ALERT) alert?: PlanRecoveryAlert | null,
    // The owner's borrowed broker session: the CLAIMED-orphan sweep reads the order book through it.
    @Optional() @Inject(OwnerBrokerSessionProvider) private readonly sessions?: Pick<OwnerBrokerSessionProvider, 'withOwnerSession'> | null,
  ) {
    // No config wired → env-less defaults: TRADE_PLANS off, nothing runs.
    this.cfg = cfg ?? parseTradePlansConfig({});
    this.alert = alert ?? ((k, t) => sendOpsAlert(k, t));
  }

  onApplicationBootstrap(): void {
    if (this.cfg.mode === 'off') return;
    this.bootAt = Date.now();
    // In the background: looks call the model and must not hold the app's listen.
    void this.recover(new Date()).catch((err) => this.logger.error(`[trade-plans] recovery failed: ${errText(err)}`));
    this.timer = setInterval(
      () => void this.silentCheck(new Date()).catch((err) => this.logger.warn(`[trade-plans] silent check failed: ${errText(err)}`)),
      SILENT_CHECK_MS,
    );
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---- boot recovery ----

  async recover(now: Date): Promise<RecoverResult> {
    const out: RecoverResult = { rearmed: 0, reconciled: 0, stale: 0 };
    if (this.cfg.mode === 'off') return out;
    if (this.recovering) return out;
    this.recovering = true;
    if (this.bootAt === null) this.bootAt = now.getTime();
    const looks: Array<{ planId: string; why: LookReason }> = [];
    try {
      const plans = await this.repo.nonTerminal();
      for (const p of plans) {
        try {
          await this.recoverPlan(p, now, out, looks);
        } catch (err) {
          this.logger.error(`[trade-plans] recovery of ${p.id} failed: ${errText(err)}`);
        }
      }
      // Task 30: a pending ADD whose in-memory order hooks died with the old process is settled from the order rows.
      if (this.prisma) {
        try {
          await sweepPendingAdds(
            {
              store: this.store,
              prisma: this.prisma as unknown as PendingAddSweepDeps['prisma'],
              fillWaitSec: parseSignalTraderConfig(process.env).fillWaitSec,
              alert: (k, t) => this.send(k, t),
              orderBook: this.sessions ? ownerOrderBookReader(this.sessions) : undefined,
              log: (m) => this.logger.log(m),
            },
            await this.repo.nonTerminal(),
            now,
          );
        } catch (err) {
          this.logger.warn(`[trade-plans] recovery: pending ADD sweep failed: ${errText(err)}`);
        }
      }
      const retried = await this.retryFailedExits(now);
      for (const l of looks) {
        if (retried.has(l.planId)) continue;
        await this.lookAt(l.planId, l.why, now);
      }
      this.logger.log(`[trade-plans] recovery: ${plans.length} plan(s), ${out.rearmed} re-armed, ${out.reconciled} reconciled, ${out.stale} stale wait(s), ${looks.length} look(s), ${retried.size} exit retr(ies)`);
    } finally {
      this.recovering = false;
    }
    return out;
  }

  private async recoverPlan(first: TradePlanRow, now: Date, out: RecoverResult, looks: Array<{ planId: string; why: LookReason }>): Promise<void> {
    await this.beat(first.id, 'RUNNING', undefined);
    let plan: TradePlanRow | null = first;

    if (plan.status === 'IN_TRADE' && plan.trackerId && !isPaperTracker(plan.trackerId)) {
      const r = await this.reconcileClosed(plan, now);
      if (r === 'RECONCILED') {
        out.reconciled++;
        plan = await this.repo.byId(first.id);
      }
    } else if (plan.status === 'ENTRY_PENDING') {
      const next = await this.releaseDeadEntry(plan, now);
      if (next) {
        out.reconciled++;
        plan = next;
      }
    }
    if (!plan || isTerminal(plan.status)) return;

    const needsBars = !!plan.body?.waitFor || (plan.status === 'STOOD_ASIDE' && !!plan.body?.standAside?.until);
    const bars = needsBars ? await this.bars(plan, now) : [];
    const events = needsBars ? await this.repo.events(plan.id, EVENTS_READ).catch(() => [] as PlanEventRow[]) : [];

    if (plan.status === 'STOOD_ASIDE' && plan.body?.standAside) {
      const next = await this.releaseStandAside(plan, bars, now);
      if (next) {
        out.reconciled++;
        plan = next;
      }
    }

    if (plan.body?.waitFor && bars.length) {
      const next = await this.staleWait(plan, bars, events, now);
      if (next) {
        out.stale++;
        plan = next;
        looks.push({ planId: plan.id, why: 'WAIT_MET_STALE' });
      }
    }

    if (await this.rearm(plan, now)) out.rearmed++;
  }

  /** nextLookAt = the next 15m close, as bookkeeping WITHOUT a version bump (repo.touchSchedule, like the scheduler). */
  private async rearm(plan: TradePlanRow, now: Date): Promise<boolean> {
    if (isTerminal(plan.status)) return false;
    try {
      return await this.repo.touchSchedule(plan.id, { nextLookAt: nextClose(now) });
    } catch (err) {
      this.logger.warn(`[trade-plans] recovery: ${plan.id} nextLookAt not written: ${errText(err)}`);
      return false;
    }
  }

  /**
   * IN_TRADE with a CLOSED tracker: the position ended while the app was down. APP_EXIT when the app's live exit of
   * this position exists, else OWNER_EXIT. 'OPEN' = tracker still open; 'UNKNOWN' = missing / unreadable / not wired.
   */
  private async reconcileClosed(plan: TradePlanRow, now: Date): Promise<'RECONCILED' | 'OPEN' | 'UNKNOWN'> {
    if (!this.prisma) return 'UNKNOWN';
    let t: { status: string; exitPrice: number | null; lastLtp: number | null; entryPrice: number | null; entryTime: Date | null; qty: number | null; exchange?: string; token?: string; symbol?: string } | null;
    try {
      t = (await this.prisma.tradeTracker.findUnique({
        where: { id: plan.trackerId! },
        select: { status: true, exitPrice: true, lastLtp: true, entryPrice: true, entryTime: true, qty: true, exchange: true, token: true, symbol: true },
      })) as typeof t;
    } catch (err) {
      this.logger.warn(`[trade-plans] recovery: tracker ${plan.trackerId} unreadable: ${errText(err)}`);
      return 'UNKNOWN';
    }
    if (!t) return 'UNKNOWN';
    if (t.status === 'OPEN') return 'OPEN';
    if (t.status !== 'CLOSED') return 'UNKNOWN';

    const open = (await this.repo.openLegs(plan.id)).filter((l) => l.mode !== 'PAPER');
    const openedAt = open.length ? Math.min(...open.map((l) => new Date(l.at).getTime())) : t.entryTime ? new Date(t.entryTime).getTime() : 0;
    const exits = (await this.prisma.aiExitExecution.findMany({
      where: { trackerId: plan.trackerId!, mode: 'live', status: { in: [...APP_EXIT_STATUSES, 'FAILED'] } },
      select: { trackerId: true, status: true, mode: true, reason: true, brokerOrderId: true, createdAt: true, verdictId: true },
    })) as Array<{ trackerId: string; status: string; mode: string; reason: string | null; brokerOrderId: string | null; createdAt: Date; verdictId?: string | null }>;
    // Who closed it: the owner's Exit button (verdictId man_…) is the OWNER's exit; every other app execution
    // (AI / sentinel / trigger / the legacy hard-loss and floor exits) is the app's → APP_EXIT. No row → OWNER_EXIT.
    const appExitInFlight = exits.some(
      (e) =>
        e.trackerId === plan.trackerId &&
        e.mode === 'live' &&
        !isOwnerManualExit(e.verdictId) &&
        (APP_EXIT_STATUSES.includes(e.status) || FAILED_UNKNOWN_FATE(e)) &&
        new Date(e.createdAt).getTime() >= openedAt,
    );
    const change = ownerChange({ ledgerQty: 0, brokerQty: null, trackerStatus: 'CLOSED', appOrderInFlight: false, appExitInFlight });
    if (change.kind !== 'APP_EXIT' && change.kind !== 'OWNER_EXIT') return 'UNKNOWN';

    // No real exit price (exitPrice / lastLtp) → NaN: the transition is still a fact, but no leg is closed and no owner
    // leg booked at a made-up price (no fake ₹0 P&L); the STATUS event's price is then null.
    const price = fin(t.exitPrice) && t.exitPrice > 0 ? t.exitPrice : fin(t.lastLtp) && t.lastLtp > 0 ? t.lastLtp : Number.NaN;
    const r = await this.store.applyOwner(plan.id, { kind: change.kind, price }, now);
    if (!r.ok) {
      this.logger.warn(`[trade-plans] recovery: ${change.kind} on ${plan.id} not applied (${r.reason})`);
      return 'UNKNOWN';
    }
    await this.closeLegs(plan, open, price, now);
    if (change.kind === 'OWNER_EXIT' && !fin(price)) {
      this.logger.warn(`[trade-plans] recovery: ${plan.id} owner exit has no price — owner EXIT leg not booked`);
    } else if (change.kind === 'OWNER_EXIT') {
      const lotSize = plan.body?.contract?.lotSize ?? 0;
      const qty = lotSize > 0 && plan.lotsOpen > 0 ? plan.lotsOpen * lotSize : Math.abs(Number(t.qty ?? 0));
      try {
        await this.repo.addLeg({
          planId: plan.id,
          kind: 'EXIT',
          mode: 'OWNER',
          signalOrderId: null,
          trackerId: plan.trackerId,
          exchange: t.exchange ?? plan.body?.contract?.exchange ?? '',
          token: t.token ?? plan.body?.contract?.token ?? '',
          tradingsymbol: t.symbol ?? plan.body?.contract?.tradingsymbol ?? '',
          lots: Math.max(0, Math.round(plan.lotsOpen)),
          qty: Math.max(0, Math.round(qty)),
          price,
          underlyingPrice: null,
          at: now,
          decidedBy: 'owner',
        });
      } catch (err) {
        this.logger.error(`[trade-plans] recovery: owner EXIT leg on ${plan.id} not written: ${errText(err)}`);
      }
    }
    this.logger.warn(`[trade-plans] recovery: ${plan.id} tracker ${plan.trackerId} closed while down → ${change.kind} at ${price}, plan ${r.plan.status}`);
    return 'RECONCILED';
  }

  /** Close the plan's open LIVE / OWNER entry-side legs at `exit` (the adoption sweep's P&L / charges formula). */
  private async closeLegs(plan: TradePlanRow, open: PlanLegRow[], exit: number, at: Date): Promise<void> {
    if (!(fin(exit) && exit > 0)) {
      if (open.length) this.logger.warn(`[trade-plans] recovery: no exit price for ${plan.id} — ${open.length} leg(s) left open`);
      return;
    }
    const side: 'LONG' | 'SHORT' = plan.body?.contract?.kind === 'FUT' && plan.direction === 'SHORT' ? 'SHORT' : 'LONG';
    for (const l of open) {
      const qty = Math.abs(l.qty);
      const vf = contractValueFactor(l.exchange, l.tradingsymbol);
      const pnl = r2((side === 'LONG' ? exit - l.price : l.price - exit) * qty * vf);
      const segment = segmentFor({ exchange: l.exchange, symbol: l.tradingsymbol, kind: 'POSITION' });
      const charges = r2(estimateCharges({ segment, entryPrice: l.price, exitPrice: exit, qty, side, valueFactor: vf }));
      try {
        await this.repo.closeLeg(l.id, { closedAt: at, exitPrice: exit, pnl, charges });
      } catch (err) {
        this.logger.error(`[trade-plans] recovery: closing leg ${l.id} on ${plan.id} failed: ${errText(err)}`);
      }
    }
  }

  /** ENTRY_PENDING whose newest plan entry order died unfilled → WATCHING (shared helper; not an exit: no `to`). */
  private async releaseDeadEntry(plan: TradePlanRow, now: Date): Promise<TradePlanRow | null> {
    if (!this.prisma) return null;
    return releaseDeadEntry({ prisma: this.prisma, repo: this.repo }, plan, now, { by: 'recovery' });
  }

  /** STOOD_ASIDE → WATCHING when untilAt passed or the `until` condition was met on a closed bar. */
  private async releaseStandAside(plan: TradePlanRow, bars: Awaited<ReturnType<TradePlanRepository['closed15mBars']>>, now: Date): Promise<TradePlanRow | null> {
    const sa = plan.body.standAside!;
    let cause: string | null = null;
    let detail = '';
    const untilAt = sa.untilAt ? Date.parse(sa.untilAt) : Number.NaN;
    if (Number.isFinite(untilAt) && untilAt <= now.getTime()) {
      cause = 'STAND_ASIDE_TIME';
      detail = `untilAt ${sa.untilAt} passed`;
    } else if (sa.until && bars.length) {
      // The newest STAND_ASIDE by its own query (never the 50-event window a busy plan may have scrolled past).
      const set = await this.repo.lastEventOfKind(plan.id, 'STAND_ASIDE').catch(() => null);
      if (set && fin(set.barTs)) {
        const r = this.evaluate(sa.until, bars, set.barTs! + BAR_MS, plan, now);
        if (r?.met) {
          cause = 'STAND_ASIDE_CONDITION';
          detail = r.detail;
        }
      }
    }
    if (!cause) return null;
    return this.locked(plan, (p) => {
      if (p.status !== 'STOOD_ASIDE') return null;
      const body = clone(p.body);
      body.standAside = null;
      return {
        patch: { status: 'WATCHING', body },
        events: [this.ev(p, now, 'STATUS', { from: 'STOOD_ASIDE', status: 'WATCHING', cause, detail, note: 'recovery: stand-aside ended; not an exit' }, null)],
      };
    });
  }

  /**
   * A wait met while the app was down → WAIT_MET_STALE + the wait cleared, never an action. null = not met / fresh
   * (left to the scheduler) / already handled.
   */
  private async staleWait(plan: TradePlanRow, bars: Awaited<ReturnType<TradePlanRepository['closed15mBars']>>, events: PlanEventRow[], now: Date): Promise<TradePlanRow | null> {
    const w = plan.body.waitFor!;
    const handled = events.some((e) => (e.kind === 'WAIT_MET' || e.kind === 'WAIT_MET_STALE') && (e.payload as { waitId?: unknown }).waitId === w.id);
    if (handled) return null;
    // B3: the setter's own bar may already be the break (as the scheduler and the replay read it).
    const r = this.evaluate(w.condition, bars, waitSinceTs(w), plan, now, w.setBarTs);
    if (!r?.met || !fin(r.metBarTs)) return null;
    const lastClosed = bars[bars.length - 1].ts;
    const boot = this.bootAt ?? now.getTime();
    const freshForScheduler = r.metBarTs >= lastClosed && boot <= r.metBarTs + BAR_MS + PLAN_CRON_OFFSET_MS;
    if (freshForScheduler) return null;
    const metBarTs = r.metBarTs;
    const next = await this.locked(plan, (p) => {
      if (p.body?.waitFor?.id !== w.id) return null;
      const body = clone(p.body);
      body.waitFor = null;
      return {
        patch: { body },
        events: [
          this.ev(
            p,
            now,
            'WAIT_MET_STALE',
            {
              waitId: w.id,
              waitFor: w as unknown as Record<string, unknown>,
              then: w.then,
              metBarTs,
              lastClosedBarTs: lastClosed,
              detail: r.detail,
              note: `met on the ${istHm(metBarTs)} IST bar while the app was down: not acted on (stale price); a fresh look decides`,
            },
            lastClosed,
          ),
        ],
      };
    });
    if (next) this.logger.warn(`[trade-plans] recovery: ${plan.id} wait ${w.id} (then ${w.then}) met at ${istHm(metBarTs)} IST while down → WAIT_MET_STALE`);
    return next;
  }

  private evaluate(c: WaitCondition, bars: Awaited<ReturnType<TradePlanRepository['closed15mBars']>>, sinceTs: number, plan: TradePlanRow, now: Date, breakAtSetTs: number | null = null) {
    try {
      return evaluateWait(c, bars, sinceTs, { exchange: plan.body?.underlyingRef?.exchange ?? null, nowMs: now.getTime(), breakAtSetTs });
    } catch (err) {
      this.logger.warn(`[trade-plans] recovery: ${plan.id} condition not evaluable: ${errText(err)}`);
      return null;
    }
  }

  private async bars(plan: TradePlanRow, now: Date) {
    const ref = plan.body?.underlyingRef;
    if (!ref?.exchange || !ref?.token) return [];
    try {
      return await this.repo.closed15mBars(ref.exchange, ref.token, new Date(now.getTime() - BAR_HISTORY_MS), now);
    } catch (err) {
      this.logger.warn(`[trade-plans] recovery: bars of ${ref.symbol} unreadable: ${errText(err)}`);
      return [];
    }
  }

  /** A version-locked patch + events computed from the current row; one re-read and recompute on a conflict. */
  private async locked(
    plan: TradePlanRow,
    f: (p: TradePlanRow) => { patch: Parameters<TradePlanRepository['updateWithEvents']>[2]; events: NewPlanEvent[] } | null,
  ): Promise<TradePlanRow | null> {
    let p: TradePlanRow | null = plan;
    for (let i = 0; i < 2 && p && !isTerminal(p.status); i++) {
      const w = f(p);
      if (!w) return null;
      const written = await this.repo.updateWithEvents(p.id, p.version, w.patch, w.events);
      if (written) return written;
      p = await this.repo.byId(plan.id);
    }
    return null;
  }

  private ev(p: TradePlanRow, at: Date, kind: NewPlanEvent['kind'], payload: Record<string, unknown>, barTs: number | null): NewPlanEvent {
    return { planId: p.id, at, actor: 'code', kind, payload, barTs, version: p.version };
  }

  // ---- exit retry (restart-proof) ----

  /**
   * Live plans whose newest EXIT actuation is FAILED (retry) while their tracker is OPEN: hand the exit to the actuator
   * again. Bounded: only failures of TODAY's session of the plan's venue, venue open now, at most one retry per 15m bar,
   * at most MAX_EXIT_RETRIES (the look's own retries count too), never a configuration refusal, and never onto a
   * position that is not the one that failed (tracker opened after the failure, quantity changed, or any owner event /
   * OWNER leg since). Returns the plan ids retried.
   */
  private async retryFailedExits(now: Date): Promise<Set<string>> {
    const done = new Set<string>();
    if (this.cfg.mode !== 'on' || !this.prisma || !this.actuator) return done;
    let rows: Array<{ planId: string; at: Date; payload: unknown }>;
    try {
      rows = (await this.prisma.tradePlanEvent.findMany({
        where: { kind: 'REPORT', at: { gte: istDayStart(now) }, payload: { path: ['actuation', 'effect'], equals: 'EXIT' } },
        select: { planId: true, at: true, payload: true },
        orderBy: { at: 'asc' },
      })) as Array<{ planId: string; at: Date; payload: unknown }>;
    } catch (err) {
      this.logger.warn(`[trade-plans] exit retry: actuation reports unreadable: ${errText(err)}`);
      return done;
    }
    const byPlan = new Map<string, Array<{ at: Date; a: Actuation | null }>>();
    for (const r of rows) {
      const list = byPlan.get(r.planId) ?? [];
      list.push({ at: new Date(r.at), a: ((r.payload as { actuation?: Actuation } | null)?.actuation ?? null) as Actuation | null });
      byPlan.set(r.planId, list);
    }
    for (const [id, list] of byPlan) {
      try {
        if (await this.retryExit(id, list, now)) done.add(id);
      } catch (err) {
        this.logger.error(`[trade-plans] exit retry ${id} failed: ${errText(err)}`);
      }
    }
    return done;
  }

  private async retryExit(planId: string, today: Array<{ at: Date; a: Actuation | null }>, now: Date): Promise<boolean> {
    // The dedicated newest-actuation query decides; today's rows only count the attempts.
    const last = await this.repo.lastActuation(planId, 'EXIT');
    const a = last ? ((last.payload as { actuation?: Actuation }).actuation ?? null) : null;
    if (!last || !a || a.status !== 'FAILED' || a.retry !== true) return false;
    if (isConfigRefusal(a.detail)) return false;
    // Once per 15m bar (the look's retry and the 5-min check share the cap).
    if (Math.floor(last.at.getTime() / BAR_MS) === Math.floor(now.getTime() / BAR_MS)) return false;
    // Attempts = FAILED reports after the last non-FAILED one, minus the original failure.
    let failedRun = 0;
    for (const r of today) failedRun = r.a?.status === 'FAILED' ? failedRun + 1 : 0;
    const attempts = Math.max(0, failedRun - 1);
    if (attempts >= MAX_EXIT_RETRIES) return false;

    const plan = await this.repo.byId(planId);
    if (!plan || plan.mode !== 'live' || !plan.trackerId || isPaperTracker(plan.trackerId)) return false;
    const venue = plan.body?.contract?.exchange || venueOf(plan);
    if (!isExchangeOpen(venue, now)) return false;
    // Only a failure of the venue's CURRENT session.
    if (last.at.getTime() < sessionOpenAt(venue, now)) return false;

    const t = (await this.prisma!.tradeTracker.findUnique({ where: { id: plan.trackerId }, select: { status: true, qty: true, entryTime: true } })) as {
      status: string;
      qty: number | null;
      entryTime: Date | null;
    } | null;
    if (t?.status !== 'OPEN') return false;
    if (t.entryTime && new Date(t.entryTime).getTime() > last.at.getTime()) return false;
    const legs = (await this.repo.openLegs(plan.id)).filter((l) => l.mode !== 'PAPER');
    if (legs.some((l) => new Date(l.at).getTime() > last.at.getTime())) return false;
    const recorded = fin(a.qty) && a.qty > 0 ? a.qty : legs.reduce((sum, l) => sum + Math.abs(l.qty), 0);
    if (!(recorded > 0) || Math.abs(Number(t.qty ?? Number.NaN)) !== recorded) return false;
    const events = await this.repo.events(plan.id, EVENTS_READ).catch(() => null);
    if (!events || events.some((e) => e.actor === 'owner' && e.at.getTime() > last.at.getTime())) return false;
    const ownerLeg = await this.prisma!.tradePlanLeg.findFirst({ where: { planId: plan.id, mode: 'OWNER', at: { gt: last.at } }, select: { id: true } });
    if (ownerLeg) return false;

    const attempt = attempts + 1;
    const decisionId = a.decisionId ?? `recovery:${plan.id}:${Math.floor(now.getTime() / BAR_MS) * BAR_MS}`;
    const res: ActResult = await this.actuator!.act(plan, { kind: 'EXIT' }, { now, reason: 'recovery: the last exit was not handed over', decisionId });
    const failed = res.status === 'FAILED';
    const exhausted = failed && attempt >= MAX_EXIT_RETRIES;
    const retry = failed && !exhausted && !isConfigRefusal(res.detail);
    const act: Actuation = { effect: 'EXIT', status: res.status, detail: res.detail.slice(0, 300), decisionId: a.decisionId ?? null, retry, attempt, qty: recorded };
    try {
      await this.repo.appendEvent({
        planId: plan.id,
        at: now,
        actor: 'code',
        kind: 'REPORT',
        payload: { text: `EXIT retry ${attempt}/${MAX_EXIT_RETRIES} (recovery) ${res.status}: ${act.detail}${retry ? ' (retried on the next bar)' : ''}`, actuation: act as unknown as Record<string, unknown> },
        barTs: Math.floor(now.getTime() / BAR_MS) * BAR_MS,
        version: plan.version,
      });
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} exit retry report failed: ${errText(err)}`);
    }
    if (exhausted) {
      await this.send(
        `plan-exit-retry-exhausted:${plan.id}`,
        `GrW ALERT: trade plan ${plan.id} (${plan.underlying}) could not hand its EXIT to the exit authority after ${MAX_EXIT_RETRIES} retries (${res.detail.slice(0, 200)}). No more automatic retries; the position is still OPEN, check it by hand. The hard-loss backstop still applies.`,
      );
    }
    this.logger.warn(`[trade-plans] exit retry ${attempt}/${MAX_EXIT_RETRIES} ${plan.id} (${plan.status}): ${res.status} ${res.detail}`);
    return true;
  }

  // ---- silent-agent alarm ----

  /** Returns how many plans were newly reported silent. */
  async silentCheck(now: Date): Promise<number> {
    if (this.cfg.mode === 'off') return 0;
    if (!isExchangeOpen('NSE', now) && !isExchangeOpen('MCX', now)) return 0;
    if (this.checking) return 0;
    this.checking = true;
    try {
      const all = await this.repo.nonTerminal();
      // Prune the per-process streak memory to the plans still alive.
      const alive = new Set(all.map((p) => p.id));
      for (const id of [...this.alerted.keys()]) if (!alive.has(id)) this.alerted.delete(id);
      // A plan past validUntil is the scheduler's to close, not a silent agent.
      const plans = all.filter((p) => isExchangeOpen(venueOf(p), now) && !(p.validUntil instanceof Date && p.validUntil.getTime() <= now.getTime()));
      let n = 0;
      for (const p of plans) {
        try {
          if (await this.checkPlan(p, now)) n++;
        } catch (err) {
          this.logger.warn(`[trade-plans] silent check ${p.id} failed: ${errText(err)}`);
        }
      }
      if (plans.length) await this.checkScheduler(plans, now);
      await this.retryFailedExits(now);
      return n;
    } finally {
      this.checking = false;
    }
  }

  private silenceRef(p: TradePlanRow, now: Date): number {
    const c = [sessionOpenAt(venueOf(p), now), p.createdAt instanceof Date ? p.createdAt.getTime() : 0, p.lastLookAt instanceof Date ? p.lastLookAt.getTime() : 0];
    if (this.bootAt !== null) c.push(this.bootAt);
    return Math.max(...c.filter(fin));
  }

  private async checkPlan(p: TradePlanRow, now: Date): Promise<boolean> {
    const ref = this.silenceRef(p, now);
    if (now.getTime() - ref <= SILENT_AFTER_MS) {
      this.alerted.delete(p.id);
      return false;
    }
    if (this.alerted.get(p.id) === ref) return false;
    // The streak was already reported (perhaps by the previous process): the FAILED marker is newer than its start.
    const inst = await this.repo.instance(PLAN_AGENT_KIND, p.id);
    if (inst && inst.status === 'FAILED' && String(inst.lastError ?? '').startsWith(SILENT_MARK) && new Date(inst.heartbeatAt).getTime() >= ref) {
      this.alerted.set(p.id, ref);
      return false;
    }
    this.alerted.set(p.id, ref);
    const silentMin = Math.round((now.getTime() - ref) / 60_000);
    const last = p.lastLookAt ? `${istHm(p.lastLookAt.getTime())} IST` : 'never';
    const why = `${SILENT_MARK}: no look for ${silentMin} min (last look ${last}, cadence 15 min)`;
    await this.beat(p.id, 'FAILED', why);
    try {
      await this.repo.appendEvent({
        planId: p.id,
        at: now,
        actor: 'code',
        kind: 'STATUS',
        payload: { status: p.status, cause: 'SILENT_AGENT', silentMin, lastLookAt: p.lastLookAt ? p.lastLookAt.toISOString() : null },
        barTs: null,
        version: p.version,
      });
    } catch (err) {
      this.logger.warn(`[trade-plans] ${p.id} silent STATUS event failed: ${errText(err)}`);
    }
    await this.send(
      `plan-silent:${p.id}`,
      `GrW ALERT: trade plan ${p.id} (${p.underlying} ${p.direction}, ${p.status}, ${this.cfg.mode}/${p.mode}) has had no look for ${silentMin} min (last look ${last}; expected every 15 min). Its agent may have stopped — check the plan scheduler.`,
    );
    this.logger.error(`[trade-plans] ${p.id} silent: ${why}`);
    return true;
  }

  private async checkScheduler(plans: TradePlanRow[], now: Date): Promise<void> {
    const inst = await this.repo.instance(PLAN_SCHEDULER_KIND, PLAN_SCHEDULER_SUBJECT);
    await this.checkSchedulerErrors(inst, plans.length);
    const opens = [...new Set(plans.map(venueOf))].map((v) => sessionOpenAt(v, now));
    const c = [inst ? new Date(inst.heartbeatAt).getTime() : 0, Math.min(...opens)];
    if (this.bootAt !== null) c.push(this.bootAt);
    const ref = Math.max(...c.filter(fin));
    if (now.getTime() - ref <= SCHEDULER_SILENT_AFTER_MS) return;
    if (this.schedulerAlertedRef === ref) return;
    this.schedulerAlertedRef = ref;
    const ago = inst ? `${Math.round((now.getTime() - new Date(inst.heartbeatAt).getTime()) / 60_000)} min ago` : 'never';
    await this.send(
      'plan-scheduler-silent',
      `GrW ALERT: the trade-plan scheduler has not run its 15m pass for over 35 min (last heartbeat ${ago}) while ${plans.length} plan(s) live in an open venue. WAIT_FORs and looks are not being evaluated.`,
    );
    this.logger.error(`[trade-plans] plan scheduler silent (last heartbeat ${ago})`);
  }

  /**
   * B7: a scheduler that beats but fails every pass (heartbeat status ERROR) is as blind as a silent one. ERROR on more
   * than SCHEDULER_ERROR_PASSES distinct passes in a row → one ops alarm per streak (a non-ERROR beat ends it).
   */
  private async checkSchedulerErrors(inst: { status: string; heartbeatAt: Date; lastError?: string | null } | null, live: number): Promise<void> {
    if (!inst || inst.status !== 'ERROR') {
      this.schedulerErrorBeats.clear();
      this.schedulerErrorAlerted = false;
      return;
    }
    this.schedulerErrorBeats.add(new Date(inst.heartbeatAt).getTime());
    if (this.schedulerErrorBeats.size <= SCHEDULER_ERROR_PASSES || this.schedulerErrorAlerted) return;
    this.schedulerErrorAlerted = true;
    const err = String(inst.lastError ?? '').slice(0, 200);
    await this.send(
      'plan-scheduler-error',
      `GrW ALERT: the trade-plan scheduler has failed ${this.schedulerErrorBeats.size} passes in a row (heartbeat ERROR: ${err || 'no detail'}) while ${live} plan(s) live in an open venue. WAIT_FORs and looks are not being evaluated.`,
    );
    this.logger.error(`[trade-plans] plan scheduler failing every pass (${this.schedulerErrorBeats.size}): ${err}`);
  }

  // ---- helpers ----

  private async lookAt(planId: string, why: LookReason, now: Date): Promise<void> {
    if (!this.looks) {
      this.logger.warn(`[trade-plans] recovery: ${planId} needs a ${why} look but the look service is not wired`);
      return;
    }
    try {
      const r = await this.looks.look(planId, why, now);
      this.logger.log(`[trade-plans] recovery look ${planId} (${why}): ${r.status} ${r.detail}`);
    } catch (err) {
      this.logger.warn(`[trade-plans] recovery look ${planId} failed: ${errText(err)}`);
    }
  }

  private async beat(planId: string, status: string, error: string | null | undefined): Promise<void> {
    try {
      await this.repo.heartbeat(PLAN_AGENT_KIND, planId, status, error);
    } catch (err) {
      this.logger.warn(`[trade-plans] heartbeat ${planId} failed: ${errText(err)}`);
    }
  }

  private async send(key: string, text: string): Promise<void> {
    try {
      await this.alert(key, text);
    } catch (err) {
      this.logger.warn(`[trade-plans] alert ${key} failed: ${errText(err)}`);
    }
  }
}
