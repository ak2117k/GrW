import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { contractValueFactor } from '@td/shared';
import { CronLeaseService } from '../../../common/cron-lease/cron-lease.service';
import { BOOT_JOBS_DISABLED, bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { estimateCharges, segmentFor } from '../../trade-sentinel/charges';
import { isExchangeOpen } from '../../trade-sentinel/market-sessions';
import { lookDue } from '../domain/look-due';
import { isTerminal, type PlanEffect } from '../domain/plan-transitions';
import { BAR_MS, waitSinceTs, type Bar15, type NewPlan, type NewPlanEvent, type PlanBody, type PlanDecision, type TradePlanRow, type WaitCondition, type WaitFor } from '../domain/plan.types';
import { barBoundary, nextClose, PLAN_BAR_CRON, waitMetFresh } from '../domain/schedule';
import { detectRange, n15Of, rangeBreak, RANGE_BREAK_N15, RANGE_ENTRY_ZONE_N15, RANGE_SL_BEYOND_N15 } from '../domain/structure';
import { evaluateWait } from '../domain/wait-for';
import { TradePlanRepository, type PlanEventRow, type PlanLegRow } from '../repositories/trade-plan.repository';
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
import { PlanActuator, type ActResult } from './plan-actuator.service';
import { PlanLookService } from './plan-look.service';
import { PLAN_SCHEDULER_KIND, PLAN_SCHEDULER_SUBJECT } from './plan-recovery.service';
import { PlanStore } from './plan-store.service';

export { PLAN_BAR_CRON } from '../domain/schedule';
/** Named: an unnamed @Cron double-registers in this app. Also the cron-lease key. */
export const PLAN_BAR_JOB = 'trade-plans-bar';
/** A nudge (INSTRUCTION / REPORT / owner) becomes one look this long later; nudges in the window collapse. */
export const PLAN_NUDGE_DEBOUNCE_MS = 20_000;
/** The evaluation lease outlives a slow pass but never the next tick. */
const LEASE_TTL_MS = 5 * 60_000;
/** History read for N15, waits and stand-aside conditions (covers a weekend + a holiday, as the look). */
const BAR_HISTORY_MS = 7 * 86_400_000;
/** Events read for the WAIT_MET / STAND_ASIDE markers. */
const EVENTS_READ = 50;
const IST_MS = 330 * 60_000;

export interface PassResult {
  evaluated: number;
  looks: number;
  acted: number;
}

/** One look the pass wants, by priority: 0 IN_TRADE bar close, 1 a code event (wait LOOK / stale / release), 2 near / touch. */
interface LookAsk {
  planId: string;
  userId: string;
  why: LookReason;
  rank: number;
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const r2 = (n: number) => Math.round(n * 100) / 100;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const istHm = (ms: number) => new Date(ms + IST_MS).toISOString().slice(11, 16);
/** Venue whose clock a plan lives by: its underlying's line, else its contract's, else NSE (the narrowest session). */
const venueOf = (p: TradePlanRow): string => p.body?.underlyingRef?.exchange || p.body?.contract?.exchange || 'NSE';
/** Earliest of body.expiresAt and validUntil (ms); none parseable → +Infinity (never expire on unknown data). */
function expiryMs(p: TradePlanRow): number {
  const c = [Date.parse(p.body?.expiresAt ?? ''), p.validUntil instanceof Date ? p.validUntil.getTime() : Date.parse(String(p.validUntil ?? ''))].filter(Number.isFinite);
  return c.length ? Math.min(...c) : Number.POSITIVE_INFINITY;
}
/** The app only buys options; a future is long for LONG, short for SHORT (the actuator's rule). */
const sideOf = (p: TradePlanRow): 'LONG' | 'SHORT' => (p.body?.contract?.kind === 'FUT' && p.direction === 'SHORT' ? 'SHORT' : 'LONG');

/**
 * THE PLAN SCHEDULER (spec 2026-11-30 §6.3, §6.8, §9a; M1 Task 23). On each closed 15m bar (PLAN_BAR_CRON, 20 s after
 * the close) the CODE keeps the agent's word:
 *
 * pass(now), per non-terminal plan whose venue was open for the bar that just closed:
 *  1. expiry: past min(body.expiresAt, validUntil) and WATCHING / STOOD_ASIDE → DONE (IN_TRADE keeps its position;
 *     ENTRY_PENDING keeps its in-flight order — both are settled by their own paths);
 *  2. stand-aside: untilAt passed or `until` met on a closed bar → WATCHING. The STATUS event carries {status}, NEVER
 *     {to: 'WATCHING'} (repo.lastExitAt reads `to` as an exit and would re-allow a continuation re-entry) + a look;
 *  3. PAPER legs: the bar crossed currentSl (LONG low ≤ SL, SHORT high ≥ SL) → the open PAPER legs close at the
 *     contract's own 15m close of that bar (P&L gross, charges estimated); a paper-only IN_TRADE plan then exits
 *     through PlanStore (WATCHING for a re-entry, or DONE). No broker action;
 *  4. WAIT_FOR: an expired, unmet wait is cancelled. A wait met on the LATEST closed bar within 60 s of its close
 *     (waitMetFresh) → one WAIT_MET event (payload.then = the then-action) and the wait cleared in ONE version-locked
 *     write (idempotent per wait id), then its `then` with no look: RE_ENTER → PLAN_REENTRY.reenter('WAIT_MET') (it
 *     re-checks stage flags, caps, in-flight lots, the owner's resting order; the scheduler never places an order),
 *     EXIT → PlanStore EXIT + PlanActuator (SUPREME_EXIT alarm / paper close; a failure is reported for the look's
 *     and recovery's retry), ADD → PlanStore ADD + PLAN_ADD (absent / stage off → reported, no order), LOOK → a look.
 *     Met on an OLDER bar (a missed pass) or late → WAIT_MET_STALE (then stored) + wait cleared + a WAIT_MET_STALE look,
 *     never an order;
 *  5. RANGE plan whose last bar closed ≥ 0.25 N15 beyond an edge (rangeBreak): a WATCHING range plan → DONE and one
 *     TREND_PULLBACK WATCHING plan in the break's direction is created (context only — owner re-scope 2026-12-01: it
 *     enters only through the continuation rule). IN_TRADE range plans keep their bar-close look;
 *  6. looks (lookDue), at most cfg.maxLivePlans per user per pass, IN_TRADE first, run after the evaluation through
 *     PlanLookService (its LLM call is on the capped 'trade.plan' lane, so exit looks keep their reserve);
 *  7. every evaluated plan: lastLookAt = now, nextLookAt = the next close (the silent-agent alarm reads it); the
 *     agent_instances('plan-scheduler', 'main') heartbeat every pass.
 * @OnEvent(PLAN_NUDGE_EVENT) → one look per plan, debounced 20 s.
 *
 * TRADE_PLANS=off (or no config) → nothing runs, no DB read. Never throws. SINGLE PROCESS: the cron's evaluation runs
 * under a fail-closed cron lease, but Task 27 should still provide this service in exactly one container.
 */
@Injectable()
export class PlanSchedulerService implements OnModuleDestroy {
  private readonly logger = new Logger(PlanSchedulerService.name);
  private readonly cfg: TradePlansConfig;
  private evaluating = false;
  /** Plans with a scheduler look in flight (not stamped by a later pass: the look stamps itself). */
  private readonly looking = new Set<string>();
  private readonly nudges = new Map<string, { timer: ReturnType<typeof setTimeout>; reason: LookReason }>();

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
  ) {
    // No config wired → env-less defaults: TRADE_PLANS off, nothing runs.
    this.cfg = cfg ?? parseTradePlansConfig({});
  }

  onModuleDestroy(): void {
    for (const n of this.nudges.values()) clearTimeout(n.timer);
    this.nudges.clear();
  }

  @Cron(PLAN_BAR_CRON, { name: PLAN_BAR_JOB, timeZone: 'Asia/Kolkata' })
  async onBarClose(): Promise<void> {
    if (this.cfg.mode === 'off') return;
    if (!bootJobsEnabled()) return void this.logger.log(BOOT_JOBS_DISABLED);
    const now = new Date();
    try {
      const job = () => this.evaluate(now);
      const asks = this.lease ? await this.lease.runExclusiveFailClosed(PLAN_BAR_JOB, LEASE_TTL_MS, job) : await job();
      // Looks run after the lease is released: a slow model never holds the next pass's wait evaluation.
      if (asks) await this.runLooks(asks.asks, now);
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
        void this.lookOne(n.planId, entry.reason, new Date());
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
    try {
      // The bar that just closed must have been inside the venue's session (a 15:30:20 pass evaluates the NSE close).
      const barInSession = new Date(barBoundary(now) - 1_000);
      const plans = (await this.repo.nonTerminal()).filter((p) => isExchangeOpen(venueOf(p), barInSession));
      const bars = new Map<string, Promise<Bar15[]>>();
      for (const p of plans) {
        out.evaluated++;
        try {
          await this.evaluatePlan(p, now, bars, out);
        } catch (err) {
          this.logger.error(`[trade-plans] scheduler: plan ${p.id} failed: ${errText(err)}`);
        }
      }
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

  private async evaluatePlan(first: TradePlanRow, now: Date, cache: Map<string, Promise<Bar15[]>>, out: { acted: number; asks: LookAsk[] }): Promise<void> {
    let plan: TradePlanRow | null = first;
    const bars = await this.barsOf(plan, now, cache);
    const last = bars.length ? bars[bars.length - 1] : null;
    const n15 = bars.length ? n15Of(bars) : null;
    const asks: LookAsk[] = [];
    const ask = (why: LookReason, rank: number) => asks.push({ planId: first.id, userId: first.userId, why, rank });
    let events: PlanEventRow[] | null = null;
    const eventsOf = async () => (events ??= await this.repo.events(first.id, EVENTS_READ).catch(() => [] as PlanEventRow[]));

    // 1. expiry
    if ((plan.status === 'WATCHING' || plan.status === 'STOOD_ASIDE') && expiryMs(plan) <= now.getTime()) {
      const done = await this.locked(plan, (p) =>
        (p.status === 'WATCHING' || p.status === 'STOOD_ASIDE') && expiryMs(p) <= now.getTime()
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
      const released = await this.releaseStandAside(plan, bars, await eventsOf(), now);
      if (released) {
        plan = released;
        out.acted++;
        ask('BAR_CLOSE', 1);
      }
    }

    // 3. paper legs vs currentSl on the last closed bar
    if (last && plan.status === 'IN_TRADE' && fin(plan.currentSl)) {
      const settled = await this.settlePaper(plan, last, now);
      if (settled) {
        out.acted++;
        plan = settled;
      }
    }
    if (!plan || isTerminal(plan.status)) return;

    // 4. WAIT_FOR
    if (plan.body?.waitFor) {
      const r = await this.waitPass(plan, bars, await eventsOf(), now);
      if (r.plan) plan = r.plan;
      out.acted += r.acted;
      if (r.look) ask(r.look, 1);
      if (!plan || isTerminal(plan.status)) return this.pushAsks(asks, out);
    }

    // 5. range break
    if (last && fin(n15) && n15 > 0 && (plan.setup === 'RANGE' || plan.body?.setup === 'RANGE') && plan.status === 'WATCHING') {
      const broke = await this.rangeBreakOf(plan, bars, last, n15, now);
      if (broke) {
        out.acted++;
        return this.pushAsks(asks, out);
      }
    }

    // 6. look due
    const due = lookDue(plan, last, n15);
    if (due) ask(due, plan.status === 'IN_TRADE' ? 0 : 2);

    // 7. stamp (not while this scheduler's own look on it is still running: that look stamps the plan itself)
    if (!this.looking.has(plan.id)) await this.stamp(plan, now);
    this.pushAsks(asks, out);
  }

  /** At most one look per plan per pass: the most urgent ask wins. */
  private pushAsks(asks: LookAsk[], out: { asks: LookAsk[] }): void {
    if (!asks.length) return;
    const best = [...asks].sort((a, b) => a.rank - b.rank || (a.why === 'WAIT_MET_STALE' ? -1 : 0))[0];
    const stale = asks.find((a) => a.why === 'WAIT_MET_STALE');
    out.asks.push(stale ? { ...best, why: 'WAIT_MET_STALE', rank: Math.min(best.rank, stale.rank) } : best);
  }

  // ---- stand-aside ----

  private async releaseStandAside(plan: TradePlanRow, bars: Bar15[], events: PlanEventRow[], now: Date): Promise<TradePlanRow | null> {
    const sa = plan.body.standAside!;
    let cause: string | null = null;
    let detail = '';
    const untilAt = sa.untilAt ? Date.parse(sa.untilAt) : Number.NaN;
    if (Number.isFinite(untilAt) && untilAt <= now.getTime()) {
      cause = 'STAND_ASIDE_TIME';
      detail = `untilAt ${sa.untilAt} passed`;
    } else if (sa.until && bars.length) {
      const set = events.find((e) => e.kind === 'STAND_ASIDE');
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

  private async settlePaper(plan: TradePlanRow, last: Bar15, now: Date): Promise<TradePlanRow | null> {
    const sl = plan.currentSl as number;
    const crossed = plan.direction === 'LONG' ? last.low <= sl : last.high >= sl;
    if (!crossed) return null;
    const open = await this.repo.openLegs(plan.id);
    const paper = open.filter((l) => l.mode === 'PAPER');
    if (!paper.length) return null;

    const closed: string[] = [];
    const missing: string[] = [];
    const side = sideOf(plan);
    for (const l of paper) {
      const exit = await this.contractClose(l, last.ts, now);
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
        closed.push(`${l.kind} ${l.lots}×${l.tradingsymbol} ${l.price}→${exit} P&L ${pnl}`);
      } catch (err) {
        missing.push(`${l.tradingsymbol} (${errText(err)})`);
      }
    }
    const text = `PAPER SL ${plan.underlying} ${plan.direction === 'LONG' ? '≤' : '≥'} ${sl} on the ${istHm(last.ts)} IST bar (${plan.direction === 'LONG' ? `low ${last.low}` : `high ${last.high}`}): ${closed.length ? `closed ${closed.join('; ')}` : 'nothing closed'}${missing.length ? `; NO_CONTRACT_BAR for ${missing.join(', ')} — left open` : ''}`;
    await this.report(plan, now, text.slice(0, 600), last.ts);
    if (!closed.length) return null;

    // Paper-only position fully closed → the plan exits (WATCHING for a re-entry, or DONE). A live leg stays with its trigger.
    const stillOpen = open.length - closed.length;
    if (stillOpen > 0) return this.repo.byId(plan.id);
    const r = await this.store.apply(plan.id, this.codeDecision({ action: 'EXIT' }, `PAPER_SL: ${sl} crossed on the ${istHm(last.ts)} IST bar`, last.ts), { actor: 'code', now, barTs: last.ts });
    if (!r.ok) {
      this.logger.warn(`[trade-plans] ${plan.id} paper SL exit not applied: ${r.reason}`);
      return this.repo.byId(plan.id);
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

  private async waitPass(plan: TradePlanRow, bars: Bar15[], events: PlanEventRow[], now: Date): Promise<{ plan: TradePlanRow | null; acted: number; look: LookReason | null }> {
    const w = plan.body.waitFor!;
    const none = { plan: null, acted: 0, look: null };
    const handled = events.some((e) => (e.kind === 'WAIT_MET' || e.kind === 'WAIT_MET_STALE') && (e.payload as { waitId?: unknown }).waitId === w.id);
    if (handled) {
      // A crash between the WAIT_MET write and a later write cannot leave the wait armed: clear it, act on nothing.
      const p = await this.locked(plan, (p) => (p.body?.waitFor?.id === w.id ? { patch: { body: { ...clone(p.body), waitFor: null } }, events: [] } : null));
      return { ...none, plan: p };
    }
    const lastTs = bars.length ? bars[bars.length - 1].ts : null;
    const r = bars.length ? this.evaluate1(w.condition, bars, waitSinceTs(w), plan, now) : null;

    if (!r?.met || !fin(r.metBarTs)) {
      const exp = Date.parse(w.expiresAt);
      if (Number.isFinite(exp) && exp <= now.getTime()) {
        const p = await this.locked(plan, (p) =>
          p.body?.waitFor?.id === w.id
            ? { patch: { body: { ...clone(p.body), waitFor: null } }, events: [this.ev(p, now, 'WAIT_CANCELLED', { waitId: w.id, then: w.then, reason: 'EXPIRED', expiresAt: w.expiresAt }, lastTs)] }
            : null,
        );
        return { ...none, plan: p };
      }
      return none;
    }

    const metBarTs = r.metBarTs;
    const fresh = waitMetFresh(metBarTs, lastTs, now.getTime());
    const kind = fresh ? 'WAIT_MET' : 'WAIT_MET_STALE';
    const payload: Record<string, unknown> = {
      waitId: w.id,
      then: w.then,
      waitFor: w as unknown as Record<string, unknown>,
      metBarTs,
      lastClosedBarTs: lastTs,
      detail: r.detail,
      ...(fresh ? {} : { note: `met on the ${istHm(metBarTs)} IST bar but that bar's pass was missed: not acted on (stale price); a fresh look decides` }),
    };
    const consumed = await this.locked(plan, (p) =>
      p.body?.waitFor?.id === w.id ? { patch: { body: { ...clone(p.body), waitFor: null } }, events: [this.ev(p, now, kind, payload, fresh ? metBarTs : lastTs)] } : null,
    );
    if (!consumed) return none;
    if (!fresh) {
      this.logger.warn(`[trade-plans] ${plan.id} wait ${w.id} (then ${w.then}) met at ${istHm(metBarTs)} IST — stale → look`);
      return { plan: consumed, acted: 0, look: 'WAIT_MET_STALE' };
    }
    this.logger.log(`[trade-plans] ${plan.id} wait ${w.id} met at ${istHm(metBarTs)} IST → ${w.then}`);
    const reason = `WAIT_MET ${w.id}: ${r.detail}`.slice(0, 300);
    switch (w.then) {
      case 'LOOK':
        return { plan: consumed, acted: 0, look: 'BAR_CLOSE' };
      case 'RE_ENTER':
        return { plan: await this.fireReenter(consumed, now, metBarTs), acted: 1, look: null };
      case 'EXIT':
        return { plan: await this.fireExit(consumed, reason, metBarTs, w, now), acted: 1, look: null };
      case 'ADD':
        return { plan: await this.fireAdd(consumed, reason, metBarTs, now), acted: 1, look: null };
    }
    return { plan: consumed, acted: 0, look: null };
  }

  /** RE_ENTER → PLAN_REENTRY only (it re-checks the stage flag, caps, in-flight lots and the owner's resting order). */
  private async fireReenter(plan: TradePlanRow, now: Date, barTs: number): Promise<TradePlanRow | null> {
    let text: string;
    if (plan.status !== 'WATCHING') text = `RE_ENTER (wait met): REFUSED WRONG_STATUS — plan is ${plan.status}`;
    else if (!this.reentry) text = 'RE_ENTER (wait met): REENTRY_PATH_OFF — PLAN_REENTRY is not wired';
    else {
      try {
        const o = await this.reentry.reenter(plan.id, now, 'WAIT_MET');
        text = `RE_ENTER (wait met): ${o?.status ?? '?'} ${o?.detail ?? ''}`.trim();
      } catch (err) {
        text = `RE_ENTER (wait met): FAILED ${errText(err)}`;
      }
    }
    await this.report(plan, now, text.slice(0, 500), barTs);
    return this.repo.byId(plan.id);
  }

  /** EXIT → the plan exits through PlanStore, then the actuator hands it over (failures reported for the retry). */
  private async fireExit(plan: TradePlanRow, reason: string, barTs: number, w: WaitFor, now: Date): Promise<TradePlanRow | null> {
    const r = await this.store.apply(plan.id, this.codeDecision({ action: 'EXIT' }, reason, barTs), { actor: 'code', now, barTs });
    if (!r.ok) {
      await this.report(plan, now, `EXIT (wait met): NOT_APPLIED ${r.reason}${r.problems?.length ? `: ${r.problems.join(', ')}` : ''}`, barTs);
      return this.repo.byId(plan.id);
    }
    const decisionId = `wait:${w.id}`;
    for (const e of r.effects) {
      if (e.kind !== 'EXIT') continue;
      let a: ActResult;
      if (!this.actuator) a = { status: 'FAILED', detail: 'NO_ACTUATOR: PlanActuator is not wired' };
      else {
        try {
          a = await this.actuator.act(r.plan, e, { now, reason, decisionId });
        } catch (err) {
          a = { status: 'FAILED', detail: errText(err) };
        }
      }
      await this.reportActuation(r.plan, e, a, decisionId, barTs, now);
    }
    return r.plan;
  }

  /** ADD → PLAN_ADD only (Task 30). Stage off / not wired → reported, nothing changes. */
  private async fireAdd(plan: TradePlanRow, reason: string, barTs: number, now: Date): Promise<TradePlanRow | null> {
    if (this.cfg.add === 'off' || !this.add) {
      const why = this.cfg.add === 'off' ? 'ADD_OFF: TRADE_PLAN_ADD is off' : 'ADD_PATH_OFF: PLAN_ADD is not wired';
      await this.report(plan, now, `ADD (wait met): REFUSED ${why}`, barTs);
      return plan;
    }
    const r = await this.store.apply(plan.id, this.codeDecision({ action: 'ADD', lots: 1 }, reason, barTs), { actor: 'code', now, barTs });
    if (!r.ok) {
      await this.report(plan, now, `ADD (wait met): NOT_APPLIED ${r.reason}${r.problems?.length ? `: ${r.problems.join(', ')}` : ''}`, barTs);
      return this.repo.byId(plan.id);
    }
    let status = 'FAILED';
    let detail = '';
    try {
      const o = await this.add.add(plan.id, now, 'WAIT_MET');
      status = String(o?.status ?? '?').toUpperCase();
      detail = String(o?.detail ?? '');
    } catch (err) {
      detail = errText(err);
    }
    if (status === 'REFUSED' || status === 'FAILED' || status === 'BLOCKED') {
      await this.store.resolvePendingAdd(plan.id, 'REJECTED', now, 'code', `${status} ${detail}`.slice(0, 300)).catch((err) => this.logger.warn(`[trade-plans] ${plan.id} clearing pending ADD failed: ${errText(err)}`));
    }
    await this.report(r.plan, now, `ADD (wait met): ${status} ${detail}`.trim().slice(0, 500), barTs);
    return this.repo.byId(plan.id);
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
      entry: { low: Math.min(edge, zoneFar), high: Math.max(edge, zoneFar) },
      sl: { underlying: sl, premium: null, rule: `range ${dir === 'UP' ? 'high' : 'low'} ${edge} retest; SL ${RANGE_SL_BEYOND_N15} N15 back inside` },
      targets: { underlying: [], premium: [], rule: 'none set: the agent sets targets on its look' },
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

  /** At most maxLivePlans looks per user, IN_TRADE first; run together (the 'trade.plan' lane caps the model calls). */
  private async runLooks(asks: LookAsk[], now: Date): Promise<number> {
    if (!asks.length || !this.looks) return 0;
    const byUser = new Map<string, LookAsk[]>();
    for (const a of asks) byUser.set(a.userId, [...(byUser.get(a.userId) ?? []), a]);
    const chosen: LookAsk[] = [];
    for (const list of byUser.values()) chosen.push(...list.sort((a, b) => a.rank - b.rank).slice(0, Math.max(0, this.cfg.maxLivePlans)));
    await Promise.allSettled(chosen.map((a) => this.lookOne(a.planId, a.why, now)));
    return chosen.length;
  }

  private async lookOne(planId: string, why: LookReason, now: Date): Promise<void> {
    if (!this.looks) return;
    this.looking.add(planId);
    try {
      const r = await this.looks.look(planId, why, now);
      this.logger.log(`[trade-plans] look ${planId} (${why}): ${r?.status} ${r?.detail ?? ''}`);
    } catch (err) {
      this.logger.warn(`[trade-plans] look ${planId} (${why}) failed: ${errText(err)}`);
    } finally {
      this.looking.delete(planId);
    }
  }

  // ---- helpers ----

  private async barsOf(plan: TradePlanRow, now: Date, cache: Map<string, Promise<Bar15[]>>): Promise<Bar15[]> {
    const ref = plan.body?.underlyingRef;
    if (!ref?.exchange || !ref?.token) return [];
    const key = `${ref.exchange}:${ref.token}`;
    if (!cache.has(key)) cache.set(key, this.repo.closed15mBars(ref.exchange, ref.token, new Date(now.getTime() - BAR_HISTORY_MS), now).catch((err) => {
      this.logger.warn(`[trade-plans] scheduler: bars of ${ref.symbol} unreadable: ${errText(err)}`);
      return [] as Bar15[];
    }));
    return cache.get(key)!;
  }

  private evaluate1(c: WaitCondition, bars: Bar15[], sinceTs: number, plan: TradePlanRow, now: Date) {
    try {
      return evaluateWait(c, bars, sinceTs, { exchange: plan.body?.underlyingRef?.exchange ?? null, nowMs: now.getTime() });
    } catch (err) {
      this.logger.warn(`[trade-plans] scheduler: ${plan.id} condition not evaluable: ${errText(err)}`);
      return null;
    }
  }

  private codeDecision(d: { action: 'EXIT' } | { action: 'ADD'; lots: 1 }, reason: string, barTs: number) {
    const decision = { ...d, reason, evidence: [reason], profitRisk: null, barTs } as PlanDecision;
    return { decision, report: '', cancelWait: null };
  }

  /** lastLookAt = now, nextLookAt = next close (version-locked; one re-read on a conflict). */
  private async stamp(plan: TradePlanRow, now: Date): Promise<void> {
    let p: TradePlanRow | null = plan;
    for (let i = 0; i < 2 && p && !isTerminal(p.status); i++) {
      try {
        if (await this.repo.update(p.id, p.version, { lastLookAt: now, nextLookAt: nextClose(now) })) return;
      } catch (err) {
        this.logger.warn(`[trade-plans] scheduler: stamp ${plan.id} failed: ${errText(err)}`);
        return;
      }
      p = await this.repo.byId(plan.id);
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

  private async beat(status: string, error: string | null): Promise<void> {
    try {
      await this.repo.heartbeat(PLAN_SCHEDULER_KIND, PLAN_SCHEDULER_SUBJECT, status, error);
    } catch (err) {
      this.logger.warn(`[trade-plans] scheduler heartbeat failed: ${errText(err)}`);
    }
  }
}
