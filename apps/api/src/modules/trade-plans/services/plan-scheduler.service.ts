import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { contractValueFactor } from '@td/shared';
import { CronLeaseService } from '../../../common/cron-lease/cron-lease.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { BOOT_JOBS_DISABLED, bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { estimateCharges, segmentFor } from '../../trade-sentinel/charges';
import { isExchangeOpen } from '../../trade-sentinel/market-sessions';
import { lookDue } from '../domain/look-due';
import { isTerminal, planExpiryMs, type PlanEffect } from '../domain/plan-transitions';
import { BAR_MS, waitSinceTs, type Bar15, type NewPlan, type NewPlanEvent, type PlanBody, type PlanDecision, type TradePlanRow, type WaitCondition, type WaitFor } from '../domain/plan.types';
import { planVenue } from '../domain/plan-venue';
import { barBoundary, nextClose, PLAN_BAR_CRON, waitMetFresh } from '../domain/schedule';
import { detectRange, n15Of, rangeBreak, RANGE_BREAK_N15, RANGE_ENTRY_ZONE_N15, RANGE_SL_BEYOND_N15 } from '../domain/structure';
import { evaluateWait } from '../domain/wait-for';
import { bucketEnd, TradePlanRepository, type PlanEventRow, type PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import {
  PLAN_ADD,
  PLAN_NUDGE_EVENT,
  PLAN_REENTRY,
  TRADE_PLANS_CONFIG,
  type LookReason,
  type PlanAddPort,
  type PlanNudge,
  type PlanReentryPort,
} from '../trade-plans.tokens';
import { parseSignalTraderConfig } from '../../signal-trader/domain/signal-trader.config';
import { PlanActuator, type ActResult } from './plan-actuator.service';
import { OwnerBrokerSessionProvider } from '../../sentinel-executor/services/owner-broker-session.provider';
import { ownerOrderBookReader, pendingAddAlert, sweepPendingAdds, type PendingAddSweepDeps } from './plan-add.service';
import { releaseDeadEntry } from './plan-entry-release';
import { PlanLookService } from './plan-look.service';
import { PLAN_SCHEDULER_KIND, PLAN_SCHEDULER_SUBJECT } from './plan-recovery.service';
import { PlanStore } from './plan-store.service';

export { PLAN_BAR_CRON } from '../domain/schedule';
/** Named: an unnamed @Cron double-registers in this app. Also the cron-lease key. */
export const PLAN_BAR_JOB = 'trade-plans-bar';
/** A nudge (INSTRUCTION / REPORT / owner) becomes one look this long later; nudges in the window collapse. */
export const PLAN_NUDGE_DEBOUNCE_MS = 20_000;
/** Optional clock override (specs): epoch ms. Default Date.now. Decision time = pass start + elapsed on this clock. */
export const PLAN_SCHEDULER_CLOCK = Symbol('PLAN_SCHEDULER_CLOCK');
/** The evaluation lease outlives a slow pass but never the next tick. */
const LEASE_TTL_MS = 5 * 60_000;
/** History read for N15, waits and stand-aside conditions (covers a weekend + a holiday, as the look). */
const BAR_HISTORY_MS = 7 * 86_400_000;
/** Events read for the WAIT_MET / STAND_ASIDE / SL_MOVED markers. */
const EVENTS_READ = 50;
const IST_MS = 330 * 60_000;
/** B6: a plan with no underlying line asks a look at most this often. */
export const NULL_REF_LOOK_EVERY_MS = 60 * 60_000;

export interface PassResult {
  evaluated: number;
  looks: number;
  acted: number;
}

/**
 * One look the pass wants, by rank: 0 IN_TRADE bar close / a refused wait action, 1 a code event (wait LOOK, stand-aside
 * release), 2 near / touch. `exempt` (WAIT_MET_STALE) is never cut by the per-user cap.
 */
interface LookAsk {
  planId: string;
  userId: string;
  why: LookReason;
  rank: number;
  exempt?: boolean;
}

type WaitOutcome = { plan: TradePlanRow | null; acted: number; look: { why: LookReason; rank: number } | null };

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const r2 = (n: number) => Math.round(n * 100) / 100;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const istHm = (ms: number) => new Date(ms + IST_MS).toISOString().slice(11, 16);
/** The app only buys options; a future is long for LONG, short for SHORT (the actuator's rule). */
const sideOf = (p: TradePlanRow): 'LONG' | 'SHORT' => (p.body?.contract?.kind === 'FUT' && p.direction === 'SHORT' ? 'SHORT' : 'LONG');
const withoutWait = (p: TradePlanRow): PlanBody => ({ ...clone(p.body), waitFor: null });
const hasRef = (p: TradePlanRow) => !!(p.body?.underlyingRef?.exchange && p.body?.underlyingRef?.token);

/**
 * THE PLAN SCHEDULER (spec 2026-11-30 §6.3, §6.8, §9a; M1 Task 23). On each closed 15m bar (PLAN_BAR_CRON, 20 s after
 * the close) the CODE keeps the agent's word. pass(now), per non-terminal plan whose venue (shared planVenue) was open
 * for the bar that just closed:
 *  0. ENTRY_PENDING whose newest plan entry order died unfilled more than one bar ago → WATCHING (shared
 *     releaseDeadEntry; STATUS {status}, never {to});
 *  1. expiry (planExpiryMs): WATCHING / STOOD_ASIDE past it → DONE (IN_TRADE keeps its position, ENTRY_PENDING its order);
 *  2. stand-aside: untilAt passed or `until` met on a closed bar → WATCHING, STATUS {status} (NEVER {to}: repo.lastExitAt
 *     reads `to` as an exit and would re-allow a continuation re-entry) + a look;
 *  3. PAPER legs: every bar since the legs opened (bounded by the last bar checked) is tested against the SL IN FORCE AT
 *     THAT BAR (SL_MOVED history: a move read on bar B applies from the bar after B); the first crossing closes the open
 *     PAPER legs at the contract's own 15m close of that bar; a paper-only plan then exits through PlanStore;
 *  4. WAIT_FOR: expired unmet → WAIT_CANCELLED. Met: judged FRESH at the decision time (pass start + elapsed — a slow
 *     earlier action makes a later plan stale) only when met on the LATEST closed bar within 60 s of the bar's REAL end
 *     (waitMetFresh + bucketEnd). Fresh →
 *       RE_ENTER / LOOK: one write (WAIT_MET + wait cleared), then PLAN_REENTRY.reenter('WAIT_MET') (it re-checks stage
 *         flags, caps, in-flight lots, the owner's resting order — the scheduler never places an order) / a look;
 *       EXIT / ADD: WAIT_MET + clear + the transition in ONE PlanStore write (consumeWait), then the actuator / PLAN_ADD.
 *         A refused apply → consume-only write + a rank-0 look. ADD stage off / port missing → consume-only + report.
 *     Stale (older bar = missed pass, or late) → WAIT_MET_STALE + clear + a WAIT_MET_STALE look (cap-exempt), never an
 *     order. Every WAIT_MET / WAIT_MET_STALE payload carries `then` (string);
 *  5. RANGE WATCHING plan + rangeBreak → DONE and one TREND_PULLBACK WATCHING plan in the break's direction (no contract,
 *     neutral trail / book; context only — it enters only through the continuation rule);
 *  6. looks (lookDue): at most cfg.maxLivePlans per user, IN_TRADE first (WAIT_MET_STALE exempt), through
 *     PlanLookService (the capped 'trade.plan' lane: exit looks keep their reserve);
 *  7. bookkeeping WITHOUT a version bump (repo.touchSchedule): nextLookAt = next close for every evaluated plan;
 *     lastLookAt = now only for WATCHING / STOOD_ASIDE whose bars were read this pass (code is watching their wait; a
 *     plan with no underlyingRef asks a rank-1 look instead). IN_TRADE / ENTRY_PENDING get
 *     lastLookAt only from a real look, so the silent-agent alarm still catches failed looks. Heartbeat
 *     agent_instances('plan-scheduler', 'main') every pass.
 * @OnEvent(PLAN_NUDGE_EVENT) → one look per plan, debounced 20 s.
 * TRADE_PLANS=off (or no config) → nothing runs, no DB read. Never throws. SINGLE PROCESS: evaluation runs under a
 * fail-closed cron lease, but Task 27 should still provide this service in exactly one container.
 */
@Injectable()
export class PlanSchedulerService implements OnModuleDestroy {
  private readonly logger = new Logger(PlanSchedulerService.name);
  private readonly cfg: TradePlansConfig;
  private readonly clock: () => number;
  private evaluating = false;
  private readonly nudges = new Map<string, { timer: ReturnType<typeof setTimeout>; reason: LookReason }>();
  /** planId → open ts of the last bar the paper SL check covered (bounds the skipped-bar scan; rebuilt after a restart). */
  private readonly settledThrough = new Map<string, number>();
  /** planId → when its null-underlyingRef look was last asked (B6: at most one per NULL_REF_LOOK_EVERY_MS). */
  private readonly nullRefAskedAt = new Map<string, number>();
  /** UNCERTAIN ADD orders already alerted (one ops alert per order). */
  private readonly addAlerted = new Set<string>();

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly store: PlanStore,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig | null,
    // Explicit class tokens: a Pick<> type would emit `Object` metadata and never be injected.
    @Optional() @Inject(PlanLookService) private readonly looks?: Pick<PlanLookService, 'look'> | null,
    @Optional() @Inject(PlanActuator) private readonly actuator?: Pick<PlanActuator, 'act'> | null,
    @Optional() @Inject(PLAN_REENTRY) private readonly reentry?: PlanReentryPort | null,
    @Optional() @Inject(PLAN_ADD) private readonly add?: PlanAddPort | null,
    @Optional() @Inject(CronLeaseService) private readonly lease?: CronLeaseService | null,
    @Optional() @Inject(PrismaService) private readonly prisma?: PrismaService | null,
    @Optional() @Inject(PLAN_SCHEDULER_CLOCK) clock?: (() => number) | null,
    // The owner's borrowed broker session: the CLAIMED-orphan sweep reads the order book through it.
    @Optional() @Inject(OwnerBrokerSessionProvider) private readonly sessions?: Pick<OwnerBrokerSessionProvider, 'withOwnerSession'> | null,
  ) {
    // No config wired → env-less defaults: TRADE_PLANS off, nothing runs.
    this.cfg = cfg ?? parseTradePlansConfig({});
    this.clock = clock ?? (() => Date.now());
  }

  onModuleDestroy(): void {
    for (const n of this.nudges.values()) clearTimeout(n.timer);
    this.nudges.clear();
  }

  @Cron(PLAN_BAR_CRON, { name: PLAN_BAR_JOB, timeZone: 'Asia/Kolkata' })
  async onBarClose(): Promise<void> {
    if (this.cfg.mode === 'off') return;
    if (!bootJobsEnabled()) return void this.logger.log(BOOT_JOBS_DISABLED);
    const now = new Date(this.clock());
    try {
      const job = () => this.evaluate(now);
      const r = this.lease ? await this.lease.runExclusiveFailClosed(PLAN_BAR_JOB, LEASE_TTL_MS, job) : await job();
      // Looks run after the lease is released: a slow model never holds the next pass's wait evaluation.
      if (r) await this.runLooks(r.asks, now);
    } catch (err) {
      this.logger.error(`[trade-plans] scheduler pass failed: ${errText(err)}`);
    }
  }

  /** One full pass: evaluation, then the looks it asked for (awaited). */
  async pass(now: Date): Promise<PassResult> {
    if (this.cfg.mode === 'off') return { evaluated: 0, looks: 0, acted: 0 };
    const r = await this.evaluate(now);
    const looks = await this.runLooks(r.asks, now);
    return { evaluated: r.evaluated, looks, acted: r.acted };
  }

  @OnEvent(PLAN_NUDGE_EVENT)
  onNudge(n: PlanNudge): void {
    if (this.cfg.mode === 'off' || !this.looks || !n?.planId) return;
    const pending = this.nudges.get(n.planId);
    if (pending) {
      pending.reason = n.reason ?? pending.reason;
      return;
    }
    const entry = {
      reason: n.reason ?? 'INSTRUCTION',
      timer: setTimeout(() => {
        this.nudges.delete(n.planId);
        void this.lookOne(n.planId, entry.reason, new Date(this.clock()));
      }, PLAN_NUDGE_DEBOUNCE_MS),
    };
    entry.timer.unref?.();
    this.nudges.set(n.planId, entry);
  }

  // ---- evaluation ----

  private async evaluate(now: Date): Promise<{ evaluated: number; acted: number; asks: LookAsk[] }> {
    const out = { evaluated: 0, acted: 0, asks: [] as LookAsk[] };
    if (this.cfg.mode === 'off') return out;
    if (this.evaluating) {
      this.logger.warn('[trade-plans] scheduler: the previous evaluation is still running — this pass skipped');
      return out;
    }
    this.evaluating = true;
    const t0 = this.clock();
    // Decision time: the pass's `now` plus what this pass has spent so far (a slow action ages every later plan).
    const at = () => new Date(now.getTime() + Math.max(0, this.clock() - t0));
    try {
      // The bar that just closed must have been inside the venue's session (a 15:30:20 pass evaluates the NSE close).
      const barInSession = new Date(barBoundary(now) - 1_000);
      const all = await this.repo.nonTerminal();
      const plans = all.filter((p) => isExchangeOpen(planVenue(p), barInSession));
      const bars = new Map<string, Promise<Bar15[]>>();
      for (const p of plans) {
        out.evaluated++;
        try {
          await this.evaluatePlan(p, now, at, bars, out);
        } catch (err) {
          this.logger.error(`[trade-plans] scheduler: plan ${p.id} failed: ${errText(err)}`);
        }
      }
      // Task 30: a pending ADD its order path can no longer settle is released (every venue, open or not).
      await this.sweepAdds(all, at());
      await this.beat('RUNNING', null);
      return out;
    } catch (err) {
      this.logger.error(`[trade-plans] scheduler evaluation failed: ${errText(err)}`);
      await this.beat('ERROR', errText(err).slice(0, 300));
      return out;
    } finally {
      this.evaluating = false;
    }
  }

  private async evaluatePlan(
    first: TradePlanRow,
    now: Date,
    at: () => Date,
    cache: Map<string, Promise<Bar15[]>>,
    out: { acted: number; asks: LookAsk[] },
  ): Promise<void> {
    let plan: TradePlanRow | null = first;
    const bars = await this.barsOf(plan, now, cache);
    const last = bars.length ? bars[bars.length - 1] : null;
    const n15 = bars.length ? n15Of(bars) : null;
    const asks: LookAsk[] = [];
    const ask = (why: LookReason, rank: number, exempt = false) => asks.push({ planId: first.id, userId: first.userId, why, rank, exempt });
    let events: PlanEventRow[] | null = null;
    const eventsOf = async () => (events ??= await this.repo.events(first.id, EVENTS_READ).catch(() => [] as PlanEventRow[]));
    const finish = async (p: TradePlanRow | null) => {
      if (p && !isTerminal(p.status)) await this.stamp(p, now, bars.length > 0);
      this.pushAsks(asks, out);
    };

    // 0. a dead entry order (older than one bar) releases ENTRY_PENDING
    if (plan.status === 'ENTRY_PENDING' && this.prisma) {
      try {
        const released = await releaseDeadEntry({ prisma: this.prisma, repo: this.repo }, plan, now, { by: 'scheduler', minAgeMs: BAR_MS, barTs: last?.ts ?? null });
        if (released) {
          plan = released;
          out.acted++;
        }
      } catch (err) {
        this.logger.warn(`[trade-plans] scheduler: ${plan.id} entry order unreadable: ${errText(err)}`);
      }
    }

    // 1. expiry
    if ((plan.status === 'WATCHING' || plan.status === 'STOOD_ASIDE') && planExpiryMs(plan) <= now.getTime()) {
      const done = await this.locked(plan, (p) =>
        (p.status === 'WATCHING' || p.status === 'STOOD_ASIDE') && planExpiryMs(p) <= now.getTime()
          ? { patch: { status: 'DONE', lastLookAt: now, nextLookAt: null }, events: [this.ev(p, now, 'STATUS', { from: p.status, to: 'DONE', cause: 'EXPIRED' }, last?.ts ?? null)] }
          : null,
      );
      if (done) {
        out.acted++;
        return;
      }
      plan = await this.repo.byId(first.id);
      if (!plan || isTerminal(plan.status)) return;
    }

    // 2. stand-aside release
    if (plan.status === 'STOOD_ASIDE' && plan.body?.standAside) {
      const released = await this.releaseStandAside(plan, bars, now);
      if (released) {
        plan = released;
        out.acted++;
        ask('BAR_CLOSE', 1);
      }
    }

    // 3. paper legs vs the SL in force at each bar
    if (last && plan.status === 'IN_TRADE') {
      const settled = await this.settlePaper(plan, bars, await eventsOf(), now);
      if (settled) {
        out.acted++;
        plan = settled;
      }
    }
    if (!plan || isTerminal(plan.status)) return finish(null);

    // 4. WAIT_FOR
    if (plan.body?.waitFor) {
      const r = await this.waitPass(plan, bars, await eventsOf(), now, at);
      if (r.plan) plan = r.plan;
      out.acted += r.acted;
      if (r.look) ask(r.look.why, r.look.rank, r.look.why === 'WAIT_MET_STALE');
      if (!plan || isTerminal(plan.status)) return finish(null);
    }

    // 5. range break
    if (last && fin(n15) && n15 > 0 && (plan.setup === 'RANGE' || plan.body?.setup === 'RANGE') && plan.status === 'WATCHING') {
      if (await this.rangeBreakOf(plan, bars, last, n15, now)) {
        out.acted++;
        return finish(null);
      }
    }

    // 6. look due
    const due = lookDue(plan, last, n15);
    if (due) ask(due, plan.status === 'IN_TRADE' ? 0 : 2);
    // B6: no underlying line yet → code cannot watch it at all: a rank-1 look (the look resolves and stores the ref),
    // at most once per NULL_REF_LOOK_EVERY_MS so an unresolvable line does not cost an AI call every pass.
    else if (!hasRef(plan)) {
      const lastAsk = this.nullRefAskedAt.get(plan.id);
      if (lastAsk === undefined || now.getTime() - lastAsk >= NULL_REF_LOOK_EVERY_MS) {
        this.nullRefAskedAt.set(plan.id, now.getTime());
        ask('BAR_CLOSE', 1);
      }
    } else this.nullRefAskedAt.delete(plan.id);
    await finish(plan);
  }

  /** At most one look per plan per pass: the best rank wins; a stale wait keeps its reason and its cap exemption. */
  private pushAsks(asks: LookAsk[], out: { asks: LookAsk[] }): void {
    if (!asks.length) return;
    const best = [...asks].sort((a, b) => a.rank - b.rank)[0];
    const stale = asks.find((a) => a.exempt);
    out.asks.push(stale ? { ...best, why: stale.why, rank: 0, exempt: true } : best);
  }

  // ---- stand-aside ----

  private async releaseStandAside(plan: TradePlanRow, bars: Bar15[], now: Date): Promise<TradePlanRow | null> {
    const sa = plan.body.standAside!;
    let cause: string | null = null;
    let detail = '';
    const untilAt = sa.untilAt ? Date.parse(sa.untilAt) : Number.NaN;
    if (Number.isFinite(untilAt) && untilAt <= now.getTime()) {
      cause = 'STAND_ASIDE_TIME';
      detail = `untilAt ${sa.untilAt} passed`;
    } else if (sa.until && bars.length) {
      // The newest STAND_ASIDE by its own query: a busy plan's 50-event window may no longer hold it.
      const set = await this.repo.lastEventOfKind(plan.id, 'STAND_ASIDE').catch(() => null);
      const since = set ? (fin(set.barTs) ? set.barTs + BAR_MS : barBoundary(set.at.getTime())) : null;
      if (since !== null) {
        const r = this.evaluate1(sa.until, bars, since, plan, now);
        if (r?.met) {
          cause = 'STAND_ASIDE_CONDITION';
          detail = r.detail;
        }
      }
    }
    if (!cause) return null;
    const lastTs = bars.length ? bars[bars.length - 1].ts : null;
    return this.locked(plan, (p) => {
      if (p.status !== 'STOOD_ASIDE') return null;
      const body = clone(p.body);
      body.standAside = null;
      // {status}, never {to}: a stand-aside ending is not an exit (repo.lastExitAt).
      return { patch: { status: 'WATCHING', body }, events: [this.ev(p, now, 'STATUS', { from: 'STOOD_ASIDE', status: 'WATCHING', cause, detail, note: 'stand-aside ended; not an exit' }, lastTs)] };
    });
  }

  // ---- paper legs ----

  /**
   * The SL in force for the bar opening at `ts`: the newest SL_MOVED (since the legs opened) decided on a bar BEFORE
   * `ts` (event barTs < ts; without a barTs, at ≤ ts) → its `to`; none yet → the `from` of the first later move; no
   * move at all → currentSl.
   */
  private slAt(plan: TradePlanRow, moves: PlanEventRow[], ts: number): number | null {
    const applies = (e: PlanEventRow) => (fin(e.barTs) ? e.barTs < ts : e.at.getTime() <= ts);
    const done = moves.filter(applies);
    if (done.length) {
      const to = (done[done.length - 1].payload as { to?: unknown }).to;
      return fin(to) ? to : plan.currentSl;
    }
    if (moves.length) {
      const from = (moves[0].payload as { from?: unknown }).from;
      return fin(from) ? from : plan.currentSl;
    }
    return plan.currentSl;
  }

  private async settlePaper(plan: TradePlanRow, bars: Bar15[], events: PlanEventRow[], now: Date): Promise<TradePlanRow | null> {
    const open = await this.repo.openLegs(plan.id);
    const paper = open.filter((l) => l.mode === 'PAPER');
    if (!paper.length || !bars.length) {
      this.settledThrough.delete(plan.id);
      return null;
    }
    const legsAt = Math.min(...paper.map((l) => new Date(l.at).getTime()));
    // Only bars that OPEN at or after the fill: the bar the fill landed inside traded partly before the leg existed
    // (its low / high may predate the fill), so it is never read as an SL hit.
    const legBar = Math.ceil(legsAt / BAR_MS) * BAR_MS;
    const checked = this.settledThrough.get(plan.id);
    const moves = events.filter((e) => e.kind === 'SL_MOVED' && e.at.getTime() >= legsAt).sort((a, b) => a.at.getTime() - b.at.getTime());
    let hit: { bar: Bar15; sl: number } | null = null;
    for (const b of bars) {
      if (b.ts < legBar || (checked !== undefined && b.ts <= checked)) continue;
      const sl = this.slAt(plan, moves, b.ts);
      if (!fin(sl)) continue;
      if (plan.direction === 'LONG' ? b.low <= sl : b.high >= sl) {
        hit = { bar: b, sl };
        break;
      }
    }
    if (!hit) {
      this.settledThrough.set(plan.id, bars[bars.length - 1].ts);
      return null;
    }

    const closed: string[] = [];
    const missing: string[] = [];
    const side = sideOf(plan);
    let lastExit: number | null = null;
    for (const l of paper) {
      // A leg filled after the hit bar opened is not hit by it (a later bar is checked for it next pass).
      if (new Date(l.at).getTime() > hit.bar.ts) continue;
      const exit = await this.contractClose(l, hit.bar.ts, now);
      if (exit === null) {
        missing.push(l.tradingsymbol);
        continue;
      }
      const qty = Math.abs(l.qty);
      const vf = contractValueFactor(l.exchange, l.tradingsymbol);
      const pnl = r2((side === 'LONG' ? exit - l.price : l.price - exit) * qty * vf);
      const segment = segmentFor({ exchange: l.exchange, symbol: l.tradingsymbol, kind: 'POSITION' });
      const charges = r2(estimateCharges({ segment, entryPrice: l.price, exitPrice: exit, qty, side, valueFactor: vf }));
      try {
        await this.repo.closeLeg(l.id, { closedAt: now, exitPrice: exit, pnl, charges });
        lastExit = exit;
        closed.push(`${l.kind} ${l.lots}×${l.tradingsymbol} ${l.price}→${exit} P&L ${pnl}`);
      } catch (err) {
        missing.push(`${l.tradingsymbol} (${errText(err)})`);
      }
    }
    const b = hit.bar;
    const text = `PAPER SL ${plan.underlying} ${plan.direction === 'LONG' ? '≤' : '≥'} ${hit.sl} on the ${istHm(b.ts)} IST bar (${plan.direction === 'LONG' ? `low ${b.low}` : `high ${b.high}`}): ${closed.length ? `closed ${closed.join('; ')}` : 'nothing closed'}${missing.length ? `; NO_CONTRACT_BAR for ${missing.join(', ')} — left open` : ''}`;
    await this.report(plan, now, text.slice(0, 600), b.ts);
    if (!closed.length) return null;
    if (!missing.length) this.settledThrough.delete(plan.id);

    // Paper-only position fully closed → the plan exits (WATCHING for a re-entry, or DONE). A live leg stays with its trigger.
    if (open.length - closed.length > 0) return this.repo.byId(plan.id);
    const r = await this.store.apply(plan.id, this.codeDecision({ action: 'EXIT' }, `PAPER_SL: ${hit.sl} crossed on the ${istHm(b.ts)} IST bar`, b.ts), { actor: 'code', now, barTs: b.ts });
    if (!r.ok) {
      // The legs are closed: the plan must not stay IN_TRADE with nothing open. Land the exit as a code fact.
      this.logger.warn(`[trade-plans] ${plan.id} paper SL exit not applied (${r.reason}): landing APP_EXIT`);
      const f = await this.store.applyOwner(plan.id, { kind: 'APP_EXIT', price: lastExit ?? Number.NaN }, now).catch((err) => {
        this.logger.error(`[trade-plans] ${plan.id} paper SL APP_EXIT not landed: ${errText(err)}`);
        return null;
      });
      return f?.ok ? f.plan : this.repo.byId(plan.id);
    }
    return r.plan;
  }

  /** The contract's own 15m close of the bar opening at `barTs`; null when that bar is not stored / unreadable. */
  private async contractClose(l: PlanLegRow, barTs: number, now: Date): Promise<number | null> {
    try {
      const rows = await this.repo.closed15mBars(l.exchange, l.token, new Date(barTs), now);
      const b = rows.find((x) => x.ts === barTs);
      return b && fin(b.close) && b.close > 0 ? b.close : null;
    } catch {
      return null;
    }
  }

  // ---- WAIT_FOR ----

  private async waitPass(plan: TradePlanRow, bars: Bar15[], events: PlanEventRow[], now: Date, at: () => Date): Promise<WaitOutcome> {
    const w = plan.body.waitFor!;
    const none: WaitOutcome = { plan: null, acted: 0, look: null };
    const handled = events.some((e) => (e.kind === 'WAIT_MET' || e.kind === 'WAIT_MET_STALE') && (e.payload as { waitId?: unknown }).waitId === w.id);
    if (handled) {
      // Already acted on (or marked stale) earlier: clear it, act on nothing.
      return { ...none, plan: await this.locked(plan, (p) => (p.body?.waitFor?.id === w.id ? { patch: { body: withoutWait(p) }, events: [] } : null)) };
    }
    const lastTs = bars.length ? bars[bars.length - 1].ts : null;
    // B3: the setter's own bar may already be the break (as the replay reads it).
    const r = bars.length ? this.evaluate1(w.condition, bars, waitSinceTs(w), plan, now, w.setBarTs) : null;

    if (!r?.met || !fin(r.metBarTs)) {
      const exp = Date.parse(w.expiresAt);
      if (Number.isFinite(exp) && exp <= now.getTime()) {
        const p = await this.locked(plan, (p) =>
          p.body?.waitFor?.id === w.id
            ? { patch: { body: withoutWait(p) }, events: [this.ev(p, now, 'WAIT_CANCELLED', { waitId: w.id, then: w.then, reason: 'EXPIRED', expiresAt: w.expiresAt }, lastTs)] }
            : null,
        );
        return { ...none, plan: p };
      }
      return none;
    }

    const metBarTs = r.metBarTs;
    const decideAt = at();
    const exchange = plan.body?.underlyingRef?.exchange || planVenue(plan);
    const fresh = waitMetFresh(metBarTs, lastTs, decideAt.getTime(), bucketEnd(exchange, metBarTs));
    const payload: Record<string, unknown> = {
      waitId: w.id,
      then: w.then,
      waitFor: w as unknown as Record<string, unknown>,
      metBarTs,
      lastClosedBarTs: lastTs,
      detail: r.detail,
      decidedAt: decideAt.toISOString(),
    };

    if (!fresh) {
      payload.note = `met on the ${istHm(metBarTs)} IST bar but judged at ${istHm(decideAt.getTime())} (its pass was missed or late): not acted on (stale price); a fresh look decides`;
      const consumed = await this.consumeOnly(plan, w, 'WAIT_MET_STALE', payload, decideAt, lastTs);
      if (!consumed) return none;
      this.logger.warn(`[trade-plans] ${plan.id} wait ${w.id} (then ${w.then}) met at ${istHm(metBarTs)} IST — stale → look`);
      return { plan: consumed, acted: 0, look: { why: 'WAIT_MET_STALE', rank: 0 } };
    }

    this.logger.log(`[trade-plans] ${plan.id} wait ${w.id} met at ${istHm(metBarTs)} IST → ${w.then}`);
    const reason = `WAIT_MET ${w.id}: ${r.detail}`.slice(0, 300);
    switch (w.then) {
      case 'LOOK': {
        const consumed = await this.consumeOnly(plan, w, 'WAIT_MET', payload, decideAt, metBarTs);
        return consumed ? { plan: consumed, acted: 0, look: { why: 'BAR_CLOSE', rank: 1 } } : none;
      }
      case 'RE_ENTER': {
        const consumed = await this.consumeOnly(plan, w, 'WAIT_MET', payload, decideAt, metBarTs);
        return consumed ? { plan: await this.fireReenter(consumed, decideAt, metBarTs), acted: 1, look: null } : none;
      }
      case 'EXIT':
        return this.fireExit(plan, w, payload, reason, metBarTs, decideAt);
      case 'ADD':
        return this.fireAdd(plan, w, payload, reason, metBarTs, decideAt);
    }
    return none;
  }

  /** One version-locked write: the WAIT_MET / WAIT_MET_STALE event and the wait cleared (idempotent per wait id). */
  private consumeOnly(plan: TradePlanRow, w: WaitFor, kind: 'WAIT_MET' | 'WAIT_MET_STALE', payload: Record<string, unknown>, at: Date, barTs: number | null): Promise<TradePlanRow | null> {
    return this.locked(plan, (p) => (p.body?.waitFor?.id === w.id ? { patch: { body: withoutWait(p) }, events: [this.ev(p, at, kind, payload, barTs)] } : null));
  }

  /** RE_ENTER → PLAN_REENTRY only (it re-checks the stage flag, caps, in-flight lots and the owner's resting order). */
  private async fireReenter(plan: TradePlanRow, at: Date, barTs: number): Promise<TradePlanRow | null> {
    let text: string;
    if (plan.status !== 'WATCHING') text = `RE_ENTER (wait met): REFUSED WRONG_STATUS — plan is ${plan.status}`;
    else if (!this.reentry) text = 'RE_ENTER (wait met): REENTRY_PATH_OFF — PLAN_REENTRY is not wired';
    else {
      try {
        const o = await this.reentry.reenter(plan.id, at, 'WAIT_MET');
        text = `RE_ENTER (wait met): ${o?.status ?? '?'} ${o?.detail ?? ''}`.trim();
      } catch (err) {
        text = `RE_ENTER (wait met): FAILED ${errText(err)}`;
      }
    }
    await this.report(plan, at, text.slice(0, 500), barTs);
    return this.repo.byId(plan.id);
  }

  /** A met wait whose action the store refused: consume it alone and ask a rank-0 look. */
  private async refusedAction(plan: TradePlanRow, w: WaitFor, payload: Record<string, unknown>, at: Date, barTs: number, what: string, why: string): Promise<WaitOutcome> {
    const consumed = await this.consumeOnly(plan, w, 'WAIT_MET', { ...payload, refused: why }, at, barTs);
    if (!consumed) return { plan: null, acted: 0, look: null };
    await this.report(consumed, at, `${what} (wait met): NOT_APPLIED ${why} — a look decides`.slice(0, 500), barTs);
    return { plan: consumed, acted: 0, look: { why: 'BAR_CLOSE', rank: 0 } };
  }

  /** EXIT → WAIT_MET + the exit in ONE PlanStore write, then the actuator (a FAILED exit is reported for the retry). */
  private async fireExit(plan: TradePlanRow, w: WaitFor, payload: Record<string, unknown>, reason: string, barTs: number, at: Date): Promise<WaitOutcome> {
    const r = await this.store.apply(plan.id, this.codeDecision({ action: 'EXIT' }, reason, barTs), {
      actor: 'code',
      now: at,
      barTs,
      consumeWait: { waitId: w.id, payload },
      revalidate: (p) => (p.body?.waitFor?.id === w.id ? [] : ['WAIT_GONE']),
    });
    if (!r.ok) {
      if (r.problems?.includes('WAIT_GONE')) return { plan: await this.repo.byId(plan.id), acted: 0, look: null };
      return this.refusedAction(plan, w, payload, at, barTs, 'EXIT', `${r.reason}${r.problems?.length ? `: ${r.problems.join(', ')}` : ''}`);
    }
    const decisionId = `wait:${w.id}`;
    for (const e of r.effects) {
      if (e.kind !== 'EXIT') continue;
      let a: ActResult;
      if (!this.actuator) a = { status: 'FAILED', detail: 'NO_ACTUATOR: PlanActuator is not wired' };
      else {
        try {
          a = await this.actuator.act(r.plan, e, { now: at, reason, decisionId });
        } catch (err) {
          a = { status: 'FAILED', detail: errText(err) };
        }
      }
      await this.reportActuation(r.plan, e, a, decisionId, barTs, at);
    }
    return { plan: r.plan, acted: 1, look: null };
  }

  /** ADD → WAIT_MET + pending ADD in ONE PlanStore write, then PLAN_ADD (Task 30). Stage off / not wired → consumed, reported. */
  private async fireAdd(plan: TradePlanRow, w: WaitFor, payload: Record<string, unknown>, reason: string, barTs: number, at: Date): Promise<WaitOutcome> {
    if (this.cfg.add === 'off' || !this.add) {
      const why = this.cfg.add === 'off' ? 'ADD_OFF: TRADE_PLAN_ADD is off' : 'ADD_PATH_OFF: PLAN_ADD is not wired';
      const consumed = await this.consumeOnly(plan, w, 'WAIT_MET', { ...payload, refused: why }, at, barTs);
      if (consumed) await this.report(consumed, at, `ADD (wait met): REFUSED ${why}`, barTs);
      return { plan: consumed, acted: 0, look: null };
    }
    const r = await this.store.apply(plan.id, this.codeDecision({ action: 'ADD', lots: 1 }, reason, barTs), {
      actor: 'code',
      now: at,
      barTs,
      consumeWait: { waitId: w.id, payload },
      revalidate: (p) => (p.body?.waitFor?.id === w.id ? [] : ['WAIT_GONE']),
    });
    if (!r.ok) {
      if (r.problems?.includes('WAIT_GONE')) return { plan: await this.repo.byId(plan.id), acted: 0, look: null };
      return this.refusedAction(plan, w, payload, at, barTs, 'ADD', `${r.reason}${r.problems?.length ? `: ${r.problems.join(', ')}` : ''}`);
    }
    let status = 'FAILED';
    let detail = '';
    try {
      const o = await this.add.add(plan.id, at, 'WAIT_MET');
      status = String(o?.status ?? '?').toUpperCase();
      detail = String(o?.detail ?? '');
    } catch (err) {
      detail = errText(err);
    }
    if (status === 'REFUSED' || status === 'FAILED' || status === 'BLOCKED') {
      await this.store
        .resolvePendingAdd(plan.id, 'REJECTED', at, 'code', `${status} ${detail}`.slice(0, 300))
        .catch((err) => this.logger.warn(`[trade-plans] ${plan.id} clearing pending ADD failed: ${errText(err)}`));
    }
    await this.report(r.plan, at, `ADD (wait met): ${status} ${detail}`.trim().slice(0, 500), barTs);
    return { plan: await this.repo.byId(plan.id), acted: 1, look: null };
  }

  /** A FAILED exit is stored as a REPORT actuation (retry=true): the next look and recovery retry it. */
  private async reportActuation(plan: TradePlanRow, e: PlanEffect, a: ActResult, decisionId: string, barTs: number, now: Date): Promise<void> {
    const retry = e.kind === 'EXIT' && a.status === 'FAILED';
    const extra = a.status === 'REFUSED' || a.status === 'FAILED' ? { actuation: { effect: e.kind, status: a.status, detail: a.detail.slice(0, 300), decisionId, retry } } : {};
    await this.report(plan, now, `${e.kind} (wait met): ${a.status} ${a.detail}${retry ? ' — retried on the next look' : ''}`.slice(0, 500), barTs, extra);
  }

  // ---- range break ----

  private async rangeBreakOf(plan: TradePlanRow, bars: Bar15[], last: Bar15, n15: number, now: Date): Promise<boolean> {
    const range = plan.body?.range ?? detectRange(bars.slice(0, -1), n15);
    if (!range) return false;
    const dir = rangeBreak(range, last, n15);
    if (!dir) return false;
    const direction = dir === 'UP' ? 'LONG' : 'SHORT';
    const done = await this.locked(plan, (p) =>
      p.status === 'WATCHING'
        ? {
            patch: { status: 'DONE', lastLookAt: now, nextLookAt: null },
            events: [this.ev(p, now, 'STATUS', { from: 'WATCHING', to: 'DONE', cause: 'RANGE_BREAK', break: dir, range: { low: range.low, high: range.high }, close: last.close, n15: r2(n15) }, last.ts)],
          }
        : null,
    );
    if (!done) return false;
    const edge = dir === 'UP' ? range.high : range.low;
    const sign = dir === 'UP' ? 1 : -1;
    const zoneFar = r2(edge + sign * RANGE_ENTRY_ZONE_N15 * n15);
    const sl = r2(edge - sign * RANGE_SL_BEYOND_N15 * n15);
    const body: PlanBody = {
      ...clone(plan.body),
      setup: 'TREND_PULLBACK',
      // The re-entry path picks the contract for the new direction (the range plan's option may be the wrong side).
      contract: null,
      entry: { low: Math.min(edge, zoneFar), high: Math.max(edge, zoneFar) },
      sl: { underlying: sl, premium: null, rule: `range ${dir === 'UP' ? 'high' : 'low'} ${edge} retest; SL ${RANGE_SL_BEYOND_N15} N15 back inside` },
      targets: { underlying: [], premium: [], rule: 'none set: the agent sets targets on its look' },
      trail: { rule: 'NONE' },
      book: { rule: 'none' },
      waitFor: null,
      standAside: null,
      range: null,
      source: 'CODE',
    };
    delete (body as PlanBody & { pendingAdd?: unknown }).pendingAdd;
    const fresh: NewPlan = {
      userId: plan.userId,
      underlying: plan.underlying,
      direction,
      setup: 'TREND_PULLBACK',
      status: 'WATCHING',
      ownerAgent: plan.ownerAgent,
      trackerId: null,
      createdBy: 'plan-scheduler:range-break',
      mode: plan.mode,
      body,
      currentSl: sl,
      currentTargets: [],
      lotsOpen: 0,
      lotsMax: plan.lotsMax,
      reEntriesUsed: 0,
      validUntil: plan.validUntil,
      lastLookAt: now,
      nextLookAt: nextClose(now),
    };
    try {
      const row = await this.store.create(fresh, 'code', `plan-scheduler:range-break:${plan.id}`);
      this.logger.log(`[trade-plans] ${plan.id} RANGE ${range.low}-${range.high} broke ${dir} (close ${last.close}, ${RANGE_BREAK_N15} N15) → DONE; TREND_PULLBACK ${direction} plan ${row.id}`);
    } catch (err) {
      this.logger.error(`[trade-plans] ${plan.id} range break: pullback plan not created: ${errText(err)}`);
    }
    return true;
  }

  // ---- looks ----

  /** Per user: every WAIT_MET_STALE look, then at most maxLivePlans others, IN_TRADE first; run together. */
  private async runLooks(asks: LookAsk[], now: Date): Promise<number> {
    if (!asks.length || !this.looks) return 0;
    const byUser = new Map<string, LookAsk[]>();
    for (const a of asks) byUser.set(a.userId, [...(byUser.get(a.userId) ?? []), a]);
    const chosen: LookAsk[] = [];
    for (const list of byUser.values()) {
      chosen.push(...list.filter((a) => a.exempt));
      chosen.push(
        ...list
          .filter((a) => !a.exempt)
          .sort((a, b) => a.rank - b.rank)
          .slice(0, Math.max(0, this.cfg.maxLivePlans)),
      );
    }
    await Promise.allSettled(chosen.map((a) => this.lookOne(a.planId, a.why, now)));
    return chosen.length;
  }

  private async lookOne(planId: string, why: LookReason, now: Date): Promise<void> {
    if (!this.looks) return;
    try {
      const r = await this.looks.look(planId, why, now);
      this.logger.log(`[trade-plans] look ${planId} (${why}): ${r?.status} ${r?.detail ?? ''}`);
    } catch (err) {
      this.logger.warn(`[trade-plans] look ${planId} (${why}) failed: ${errText(err)}`);
    }
  }

  // ---- helpers ----

  private async barsOf(plan: TradePlanRow, now: Date, cache: Map<string, Promise<Bar15[]>>): Promise<Bar15[]> {
    const ref = plan.body?.underlyingRef;
    if (!ref?.exchange || !ref?.token) return [];
    const key = `${ref.exchange}:${ref.token}`;
    if (!cache.has(key)) {
      cache.set(
        key,
        this.repo.closed15mBars(ref.exchange, ref.token, new Date(now.getTime() - BAR_HISTORY_MS), now).catch((err) => {
          this.logger.warn(`[trade-plans] scheduler: bars of ${ref.symbol} unreadable: ${errText(err)}`);
          return [] as Bar15[];
        }),
      );
    }
    return cache.get(key)!;
  }

  private evaluate1(c: WaitCondition, bars: Bar15[], sinceTs: number, plan: TradePlanRow, now: Date, breakAtSetTs: number | null = null) {
    try {
      return evaluateWait(c, bars, sinceTs, { exchange: plan.body?.underlyingRef?.exchange ?? null, nowMs: now.getTime(), breakAtSetTs });
    } catch (err) {
      this.logger.warn(`[trade-plans] scheduler: ${plan.id} condition not evaluable: ${errText(err)}`);
      return null;
    }
  }

  private codeDecision(d: { action: 'EXIT' } | { action: 'ADD'; lots: 1 }, reason: string, barTs: number) {
    const decision = { ...d, reason, evidence: [reason], profitRisk: null, barTs } as PlanDecision;
    return { decision, report: '', cancelWait: null };
  }

  /**
   * Bookkeeping without a version bump: nextLookAt for every evaluated plan; lastLookAt only where CODE is the watcher
   * (WATCHING / STOOD_ASIDE) AND it actually read the plan's bars this pass (B6: a plan with no ref / no bars is not
   * being watched, so the silent-agent alarm must still see it). IN_TRADE / ENTRY_PENDING are stamped by real looks only.
   */
  private async stamp(plan: TradePlanRow, now: Date, barsRead: boolean): Promise<void> {
    const codeWatches = barsRead && (plan.status === 'WATCHING' || plan.status === 'STOOD_ASIDE');
    try {
      await this.repo.touchSchedule(plan.id, codeWatches ? { lastLookAt: now, nextLookAt: nextClose(now) } : { nextLookAt: nextClose(now) });
    } catch (err) {
      this.logger.warn(`[trade-plans] scheduler: stamp ${plan.id} failed: ${errText(err)}`);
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

  /** A REPORT on the plan (append only; not PlanStore.report, which would nudge a look and wake the desk). */
  private async report(plan: TradePlanRow, now: Date, text: string, barTs: number | null, extra: Record<string, unknown> = {}): Promise<void> {
    try {
      await this.repo.appendEvent({ planId: plan.id, at: now, actor: 'code', kind: 'REPORT', payload: { text, source: 'plan-scheduler', ...extra }, barTs, version: plan.version });
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} report failed: ${errText(err)}`);
    }
  }

  /** sweepPendingAdds over every non-terminal plan (needs prisma; never throws). */
  private async sweepAdds(plans: TradePlanRow[], now: Date): Promise<void> {
    if (!this.prisma) return;
    try {
      await sweepPendingAdds(
        {
          store: this.store,
          prisma: this.prisma as unknown as PendingAddSweepDeps['prisma'],
          fillWaitSec: parseSignalTraderConfig(process.env).fillWaitSec,
          alert: pendingAddAlert,
          alerted: this.addAlerted,
          orderBook: this.sessions ? ownerOrderBookReader(this.sessions) : undefined,
          log: (m) => this.logger.log(m),
        },
        plans,
        now,
      );
    } catch (err) {
      this.logger.warn(`[trade-plans] scheduler: pending ADD sweep failed: ${errText(err)}`);
    }
  }

  private async beat(status: string, error: string | null): Promise<void> {
    try {
      await this.repo.heartbeat(PLAN_SCHEDULER_KIND, PLAN_SCHEDULER_SUBJECT, status, error);
    } catch (err) {
      this.logger.warn(`[trade-plans] scheduler heartbeat failed: ${errText(err)}`);
    }
  }
}
