import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { contractValueFactor } from '@td/shared';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { estimateCharges, segmentFor } from '../../trade-sentinel/charges';
import { isExchangeOpen, sessionFor } from '../../trade-sentinel/market-sessions';
import { isPaperTracker } from '../../trade-sentinel/paper/paper-tracker';
import { ownerChange } from '../domain/owner-rules';
import { isTerminal } from '../domain/plan-transitions';
import { BAR_MS, waitSinceTs, type NewPlanEvent, type TradePlanRow, type WaitCondition } from '../domain/plan.types';
import { evaluateWait } from '../domain/wait-for';
import { TradePlanRepository, type PlanEventRow, type PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { TRADE_PLANS_CONFIG, type LookReason } from '../trade-plans.tokens';
import { PlanActuator, type ActResult } from './plan-actuator.service';
import { PLAN_AGENT_KIND, PlanLookService } from './plan-look.service';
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
 * A wait met on the last closed bar is still the scheduler's to act on while that bar's own pass can still run
 * (PLAN_BAR_CRON fires 20 s after each close; 60 s with margin). Later than that the pass was missed → stale.
 */
export const SCHEDULER_PASS_GRACE_MS = 60_000;
/** FAILED exit actuations looked at for a restart retry (older ones are the owner's / ops' problem by then). */
const FAILED_EXIT_LOOKBACK_MS = 7 * 86_400_000;
/** History read for re-evaluating waits / stand-aside conditions on the bars closed while the app was down. */
const BAR_HISTORY_MS = 7 * 86_400_000;
/** Events read for the WAIT_MET / STAND_ASIDE markers. */
const EVENTS_READ = 50;
/** signal_orders statuses that never filled into a position. */
const DEAD_ORDER_STATUSES = ['FAILED', 'REJECTED', 'CANCELLED'];
/** ai_exit_executions statuses meaning the app is exiting (or has exited) the tracker (same set as the adoption sweep). */
const APP_EXIT_STATUSES = ['CLAIMED', 'PLACED', 'FILLED'];
const FAILED_UNKNOWN_FATE = (e: { status: string; reason?: string | null; brokerOrderId?: string | null }) =>
  e.status === 'FAILED' && (!!e.brokerOrderId || String(e.reason ?? '').startsWith('ORDER_UNCERTAIN') || String(e.reason ?? '').startsWith('CANCEL_UNCERTAIN'));
const SILENT_MARK = 'SILENT';
const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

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
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const r2 = (n: number) => Math.round(n * 100) / 100;
const istHm = (ms: number) => new Date(ms + IST_MS).toISOString().slice(11, 16);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** The next 15m close strictly after `now`. */
const nextClose = (now: Date) => new Date((Math.floor(now.getTime() / BAR_MS) + 1) * BAR_MS);
/** Venue whose clock a plan lives by: its underlying's line, else its contract's, else NSE (the narrowest session). */
const venueOf = (p: TradePlanRow): string => p.body?.underlyingRef?.exchange || p.body?.contract?.exchange || 'NSE';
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
 *  - IN_TRADE whose (non-paper) tracker is CLOSED → APP_EXIT when a live app exit on it exists since the position's
 *    legs opened, else OWNER_EXIT (ownerChange), applied through PlanStore.applyOwner (applyOwnerEvent: WATCHING for a
 *    re-entry, or DONE); the open LIVE/OWNER legs are closed at the tracker's exit price, an OWNER EXIT leg is booked
 *    for an owner exit. OPEN / missing / unreadable tracker → nothing (never act on unknown data);
 *  - ENTRY_PENDING whose newest plan entry order (signal_orders ENTRY / REENTRY) died without a fill (FAILED /
 *    REJECTED / CANCELLED) → WATCHING. The STATUS event carries `status`, NOT `to`: it is not an exit, so lastExitAt
 *    (and the one-continuation-fire-per-exit guard) does not move and the dead re-entry is not re-fired by it;
 *  - STOOD_ASIDE whose standAside.untilAt has passed (time-only stand-asides included) or whose `until` condition was
 *    met on a closed bar → WATCHING (stand-aside cleared, again no `to`) + a RECOVERY look;
 *  - a WAIT_FOR met while the app was down — on a bar older than the last closed bar, or on the last closed bar once
 *    that bar's own scheduler pass can no longer run — is NEVER acted on: one WAIT_MET_STALE event, the wait cleared in
 *    the same version-locked write (no later pass can fire it at the stale price), and a WAIT_MET_STALE look on fresh
 *    bars. A wait already marked WAIT_MET (the scheduler acted before the restart) is left alone;
 *  - nextLookAt = the next 15m close;
 *  - TRADE_PLANS=on, live plan, IN_TRADE on an OPEN live tracker in an open venue → a RECOVERY look (its pre-decision
 *    retry re-arms a stop not armed at currentSl).
 *  Exit retry (any status, terminal included): a live plan whose newest EXIT actuation is FAILED (retry) while its
 *  tracker is still OPEN is handed to PlanActuator again (a SUPREME_EXIT alarm, never a raw order) when its venue is
 *  open, and the outcome is reported on the plan (DONE ends the retry). Skipped when an entry-side leg opened after the
 *  failure (the open tracker then carries a newer position). Also run by every silentCheck, so it survives a boot after
 *  the close.
 *
 * silentCheck(now) — every 5 min, TRADE_PLANS shadow|on, only while NSE or MCX is open:
 *  - a plan in an open venue with no look for > 2 × 15 min (reference: the latest of lastLookAt, createdAt, today's
 *    venue open and this process's boot) → sendOpsAlert('plan-silent:<planId>') once per silence streak (the FAILED
 *    agent_instances row marks the streak, so a restart does not re-alert it; the helper's 30 min cooldown on top),
 *    agent_instances FAILED with a SILENT last_error, one STATUS event (cause SILENT_AGENT, no `to`);
 *  - the scheduler heartbeat (agent_instances plan-scheduler/main) older than 35 min while a venue is open and a plan
 *    lives in it → sendOpsAlert('plan-scheduler-silent').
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

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly store: PlanStore,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig | null,
    @Optional() @Inject(PrismaService) private readonly prisma?: PrismaService | null,
    // Explicit class tokens: a Pick<> type would emit `Object` metadata and never be injected.
    @Optional() @Inject(PlanLookService) private readonly looks?: Pick<PlanLookService, 'look'> | null,
    @Optional() @Inject(PlanActuator) private readonly actuator?: Pick<PlanActuator, 'act'> | null,
    @Optional() @Inject(PLAN_RECOVERY_ALERT) alert?: PlanRecoveryAlert | null,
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
      } else if (r === 'OPEN' && this.cfg.mode === 'on' && plan.mode === 'live' && isExchangeOpen(venueOf(plan), now)) {
        looks.push({ planId: plan.id, why: 'RECOVERY' });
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
      const next = await this.releaseStandAside(plan, bars, events, now);
      if (next) {
        out.reconciled++;
        plan = next;
        looks.push({ planId: plan.id, why: 'RECOVERY' });
      }
    }

    if (plan.body?.waitFor && bars.length) {
      const next = await this.staleWait(plan, bars, events, now);
      if (next) {
        out.stale++;
        plan = next;
        if (!looks.some((l) => l.planId === plan!.id)) looks.push({ planId: plan.id, why: 'WAIT_MET_STALE' });
        else looks.splice(looks.findIndex((l) => l.planId === plan!.id), 1, { planId: plan.id, why: 'WAIT_MET_STALE' });
      }
    }

    if (await this.rearm(plan, now)) out.rearmed++;
  }

  /** nextLookAt = the next 15m close (version-locked; one re-read on a conflict). */
  private async rearm(plan: TradePlanRow, now: Date): Promise<boolean> {
    const at = nextClose(now);
    let p: TradePlanRow | null = plan;
    for (let i = 0; i < 2 && p && !isTerminal(p.status); i++) {
      if (await this.repo.update(p.id, p.version, { nextLookAt: at })) return true;
      p = await this.repo.byId(plan.id);
    }
    if (p && !isTerminal(p.status)) this.logger.warn(`[trade-plans] recovery: ${plan.id} nextLookAt not written (version races)`);
    return false;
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
      select: { trackerId: true, status: true, mode: true, reason: true, brokerOrderId: true, createdAt: true },
    })) as Array<{ trackerId: string; status: string; mode: string; reason: string | null; brokerOrderId: string | null; createdAt: Date }>;
    const appExitInFlight = exits.some(
      (e) => e.trackerId === plan.trackerId && e.mode === 'live' && (APP_EXIT_STATUSES.includes(e.status) || FAILED_UNKNOWN_FATE(e)) && new Date(e.createdAt).getTime() >= openedAt,
    );
    const change = ownerChange({ ledgerQty: 0, brokerQty: null, trackerStatus: 'CLOSED', appOrderInFlight: false, appExitInFlight });
    if (change.kind !== 'APP_EXIT' && change.kind !== 'OWNER_EXIT') return 'UNKNOWN';

    const price = fin(t.exitPrice) && t.exitPrice > 0 ? t.exitPrice : fin(t.lastLtp) && t.lastLtp > 0 ? t.lastLtp : fin(t.entryPrice) ? t.entryPrice : 0;
    const r = await this.store.applyOwner(plan.id, { kind: change.kind, price }, now);
    if (!r.ok) {
      this.logger.warn(`[trade-plans] recovery: ${change.kind} on ${plan.id} not applied (${r.reason})`);
      return 'UNKNOWN';
    }
    await this.closeLegs(plan, open, price, now);
    if (change.kind === 'OWNER_EXIT') {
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

  /** ENTRY_PENDING whose newest plan entry order died unfilled → WATCHING (not an exit: no `to`). */
  private async releaseDeadEntry(plan: TradePlanRow, now: Date): Promise<TradePlanRow | null> {
    if (!this.prisma) return null;
    const o = (await this.prisma.signalOrder.findFirst({
      where: { planId: plan.id, planIntent: { in: ['ENTRY', 'REENTRY'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, fillQty: true, createdAt: true },
    })) as { id: string; status: string; fillQty: number | null } | null;
    if (!o || !DEAD_ORDER_STATUSES.includes(o.status) || (fin(o.fillQty) && o.fillQty > 0)) return null;
    return this.locked(plan, (p) => {
      if (p.status !== 'ENTRY_PENDING') return null;
      return {
        patch: { status: 'WATCHING' },
        events: [this.ev(p, now, 'STATUS', { from: 'ENTRY_PENDING', status: 'WATCHING', cause: `ENTRY_ORDER_${o.status}`, orderId: o.id, note: 'recovery: the entry order died unfilled; not an exit' }, null)],
      };
    });
  }

  /** STOOD_ASIDE → WATCHING when untilAt passed or the `until` condition was met on a closed bar. */
  private async releaseStandAside(plan: TradePlanRow, bars: Awaited<ReturnType<TradePlanRepository['closed15mBars']>>, events: PlanEventRow[], now: Date): Promise<TradePlanRow | null> {
    const sa = plan.body.standAside!;
    let cause: string | null = null;
    let detail = '';
    const untilAt = sa.untilAt ? Date.parse(sa.untilAt) : Number.NaN;
    if (Number.isFinite(untilAt) && untilAt <= now.getTime()) {
      cause = 'STAND_ASIDE_TIME';
      detail = `untilAt ${sa.untilAt} passed`;
    } else if (sa.until && bars.length) {
      const set = events.find((e) => e.kind === 'STAND_ASIDE' && fin(e.barTs));
      if (set) {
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
    const r = this.evaluate(w.condition, bars, waitSinceTs(w), plan, now);
    if (!r?.met || !fin(r.metBarTs)) return null;
    const lastClosed = bars[bars.length - 1].ts;
    const freshForScheduler = r.metBarTs >= lastClosed && now.getTime() < r.metBarTs + BAR_MS + SCHEDULER_PASS_GRACE_MS;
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

  private evaluate(c: WaitCondition, bars: Awaited<ReturnType<TradePlanRepository['closed15mBars']>>, sinceTs: number, plan: TradePlanRow, now: Date) {
    try {
      return evaluateWait(c, bars, sinceTs, { exchange: plan.body?.underlyingRef?.exchange ?? null, nowMs: now.getTime() });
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
   * again (venue open only). Returns the plan ids retried.
   */
  private async retryFailedExits(now: Date): Promise<Set<string>> {
    const done = new Set<string>();
    if (this.cfg.mode !== 'on' || !this.prisma || !this.actuator) return done;
    let ids: string[];
    try {
      const rows = (await this.prisma.tradePlanEvent.findMany({
        where: { kind: 'REPORT', at: { gte: new Date(now.getTime() - FAILED_EXIT_LOOKBACK_MS) }, payload: { path: ['actuation', 'effect'], equals: 'EXIT' } },
        select: { planId: true },
      })) as Array<{ planId: string }>;
      ids = [...new Set(rows.map((r) => r.planId))];
    } catch (err) {
      this.logger.warn(`[trade-plans] exit retry: actuation reports unreadable: ${errText(err)}`);
      return done;
    }
    for (const id of ids) {
      try {
        if (await this.retryExit(id, now)) done.add(id);
      } catch (err) {
        this.logger.error(`[trade-plans] exit retry ${id} failed: ${errText(err)}`);
      }
    }
    return done;
  }

  private async retryExit(planId: string, now: Date): Promise<boolean> {
    const last = await this.repo.lastActuation(planId, 'EXIT');
    const a = last ? ((last.payload as { actuation?: Actuation }).actuation ?? null) : null;
    if (!last || !a || a.status !== 'FAILED' || a.retry !== true) return false;
    const plan = await this.repo.byId(planId);
    if (!plan || plan.mode !== 'live' || !plan.trackerId || isPaperTracker(plan.trackerId)) return false;
    const venue = plan.body?.contract?.exchange || venueOf(plan);
    if (!isExchangeOpen(venue, now)) return false;
    const t = (await this.prisma!.tradeTracker.findUnique({ where: { id: plan.trackerId }, select: { status: true } })) as { status: string } | null;
    if (t?.status !== 'OPEN') return false;
    // A position opened after the failure is a NEWER one: the failed exit was not about it.
    const newer = (await this.repo.openLegs(plan.id)).some((l) => l.mode !== 'PAPER' && new Date(l.at).getTime() > last.at.getTime());
    if (newer) return false;

    const decisionId = a.decisionId ?? `recovery:${plan.id}:${Math.floor(now.getTime() / BAR_MS) * BAR_MS}`;
    const res: ActResult = await this.actuator!.act(plan, { kind: 'EXIT' }, { now, reason: 'recovery: the last exit was not handed over', decisionId });
    const failed = res.status === 'FAILED';
    const act: Actuation = { effect: 'EXIT', status: res.status, detail: res.detail.slice(0, 300), decisionId: a.decisionId ?? null, retry: failed };
    try {
      await this.repo.appendEvent({
        planId: plan.id,
        at: now,
        actor: 'code',
        kind: 'REPORT',
        payload: { text: `EXIT retry (recovery) ${res.status}: ${act.detail}${failed ? ' — retried again' : ''}`, actuation: act as unknown as Record<string, unknown> },
        barTs: null,
        version: plan.version,
      });
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} exit retry report failed: ${errText(err)}`);
    }
    this.logger.warn(`[trade-plans] exit retry ${plan.id} (${plan.status}): ${res.status} ${res.detail}`);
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
      const plans = (await this.repo.nonTerminal()).filter((p) => isExchangeOpen(venueOf(p), now));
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
    if (now.getTime() - ref <= SILENT_AFTER_MS) return false;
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
