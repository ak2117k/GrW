import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { contractValueFactor } from '@td/shared';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { SETUP_WATCH_MARKET } from '../../ai-setups/services/setup-watch.service';
import { DESK_OPTION_DELTA, type DeskMarket, type DeskOptionDelta, type DeskRef } from '../../desk-manager/services/desk-actions.ports';
import { chooseBars, sessionStartOf } from '../../entry-engine/domain/engine-inputs';
import type { Bar1m } from '../../entry-engine/domain/entry-decision';
import { EntryEngineRepository } from '../../entry-engine/entry-engine.repository';
import { GateBlockRepository } from '../../gate-grades/gate-block.repository';
import { segmentFor } from '../../signal-trader/domain/contract-resolver';
import { ContextPacketService } from '../../trade-sentinel/services/context-packet.service';
import { isPaperTracker } from '../../trade-sentinel/paper/paper-tracker';
import { ownerBlocks } from '../domain/owner-rules';
import { planDecisionWarnings, validatePlanDecision, type PlanValidateContext } from '../domain/plan-agent-validate';
import {
  buildPlanPacket,
  capDistanceUnderlying,
  chooseUnderlyingNow,
  legacyContinuation,
  indexReadsFuture,
  trendLeanFrom,
  type ContinuationRead,
} from '../domain/plan-packet';
import { isTerminal, type PlanEffect } from '../domain/plan-transitions';
import { BAR_MS, type Bar15, type PlanReply, type TradePlanRow } from '../domain/plan.types';
import { n15Of } from '../domain/structure';
import { TradePlanRepository, type PlanEventRow, type PlanLegRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import {
  OWNER_ORDERS,
  PLAN_ADD,
  PLAN_REENTRY,
  TRADE_PLANS_CONFIG,
  type LookReason,
  type OwnerOrdersPort,
  type PlanAddPort,
  type PlanReentryPort,
} from '../trade-plans.tokens';
import { PlanActuator, type ActResult } from './plan-actuator.service';
import { PlanAgentLlmService } from './plan-agent-llm.service';
import { PlanStore } from './plan-store.service';

/** agent_instances.kind of a plan's trading agent (subject = plan id). */
export const PLAN_AGENT_KIND = 'trade-plan';
/** Optional owner-alert override (specs); default sendOpsAlert. */
export const PLAN_LOOK_ALERT = Symbol('PLAN_LOOK_ALERT');
export type PlanLookAlert = (key: string, text: string) => Promise<boolean>;

/** History read for N15 and the packet's 40 bars (covers a weekend + a holiday). */
const BAR_HISTORY_MS = 7 * 86_400_000;
/** The legacy re-entry watch's 1m history for its trend / N15 (ReentryWatchService BAR_HISTORY_DAYS = 6). */
const LEGACY_HISTORY_MS = 6 * 86_400_000;
const IST_MS = 330 * 60_000;
/** Problem code: an agent RE_ENTER (direct or via WAIT_FOR) without a continuation SIGNAL (owner re-scope 2026-12-01). */
export const NOT_CONTINUATION = 'NOT_CONTINUATION';
/** Telegram keys remembered for the one-per-bar dedupe (bounded). */
const SENT_KEYS_MAX = 5_000;
/** This many INVALID agent replies in a row on one plan → one ops alarm (the agent is alive but every reply is refused). */
export const INVALID_LOOKS_ALARM = 3;

export type LookStatus = 'APPLIED' | 'INVALID' | 'NO_LOOK' | 'SKIPPED';
/** Prefix of the synthetic decision id a committed decision carries when its row could not be recorded (B5). */
export const UNRECORDED = 'unrecorded:';
export interface LookResult {
  status: LookStatus;
  decisionId?: string;
  detail: string;
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const istHm = (ms: number) => new Date(ms + IST_MS).toISOString().slice(11, 16);
const istText = (ms: number) => new Date(ms + IST_MS).toISOString().slice(0, 16).replace('T', ' ');
/** Open ts of the last CLOSED 15m bar at `now` (a NO_LOOK row's barTs when no bar was read). */
const lastClosedBarTs = (now: Date) => Math.floor(now.getTime() / BAR_MS) * BAR_MS - BAR_MS;
function istDayStart(at: Date): Date {
  const d = new Date(at.getTime() + IST_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST_MS);
}

/** An actuation outcome stored on a plan REPORT event (so the next look can retry it). */
interface Actuation {
  effect: PlanEffect['kind'];
  status: ActResult['status'];
  detail: string;
  decisionId: string | null;
  retry: boolean;
}

/** Everything one look read before deciding. */
interface LookReads {
  plan: TradePlanRow;
  ref: DeskRef;
  bars: Bar15[];
  barTs: number;
  lastClose: number;
  n15: number | null;
  underlyingNow: number;
  underlyingNowSource: string;
  events: PlanEventRow[];
  legs: PlanLegRow[];
  read: { indicators: unknown; oiRead: unknown; news: unknown; events: unknown };
  legacy: Record<string, unknown> | null;
  ownerRestingOrder: boolean | null;
  minutesToClose: number | null;
  sessionOpen: boolean;
  capDistance: number | null;
  continuation: ContinuationRead | null;
  /** The ≥15m multi-timeframe lean, recorded for grading only (never gates). */
  mtfTrend: { lean: string; summary: string };
}

/**
 * ONE PLAN LOOK (spec 2026-11-30 §6.3, M1 Task 21): the trading agent's decision cycle for one plan.
 *
 *   read (closed 15m bars of the underlying, N15, price now, ≥15m market read, legs, events, legacy snapshot, owner
 *   order) → retry a stop / exit that did not land → [WATCHING: the legacy continuation rule may re-enter by code] →
 *   model (PlanAgentLlmService.decide) → validatePlanDecision (+ NOT_CONTINUATION) → PlanStore.apply (version
 *   lock; VERSION_CONFLICT → re-decide once on a fresh look) → one trade_plan_decisions row → effects (ARM_SL / EXIT /
 *   BOOK → PlanActuator; REENTER → PLAN_REENTRY 'AGENT'; ADD → PLAN_ADD or ADD_PATH_OFF) → gate_block row for
 *   WAIT_FOR / STAND_ASIDE → the agent's report to the Supreme → heartbeat → one owner Telegram per decision per bar
 *   (shadow / paper; never for HOLD).
 *
 * Rulings carried: an LLM failure is a NO_LOOK row, never a guessed decision; CAP_INSIDE_NOISE is a recorded warning;
 * a REFUSED/FAILED ARM_SL or FAILED EXIT is reported to the plan and retried on the next look until the tracker's ARMED
 * trigger is at/tighter than currentSl / the exit is handed over; index underlyings read the near future in the dated
 * closing-auction window. TRADE_PLANS=off → SKIPPED with no I/O at all. Never throws.
 */
@Injectable()
export class PlanLookService {
  private readonly logger = new Logger(PlanLookService.name);
  private readonly cfg: TradePlansConfig;
  private readonly running = new Set<string>();
  private readonly sent = new Set<string>();
  private readonly alert: PlanLookAlert;
  /** planId → INVALID agent replies in a row (reset by an applied look); alarmed once per streak. */
  private readonly invalidRun = new Map<string, { n: number; alarmed: boolean }>();

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly store: PlanStore,
    private readonly actuator: PlanActuator,
    private readonly llm: PlanAgentLlmService,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig | null,
    @Optional() @Inject(PLAN_REENTRY) private readonly reentry?: PlanReentryPort | null,
    @Optional() @Inject(PLAN_ADD) private readonly add?: PlanAddPort | null,
    @Optional() @Inject(OWNER_ORDERS) private readonly owner?: OwnerOrdersPort | null,
    @Optional() @Inject(SETUP_WATCH_MARKET) private readonly market?: DeskMarket | null,
    @Optional() @Inject(DESK_OPTION_DELTA) private readonly deltas?: DeskOptionDelta | null,
    // Explicit class tokens: a Pick<> / union type would emit `Object` metadata and never be injected.
    @Optional() @Inject(ContextPacketService) private readonly context?: Pick<ContextPacketService, 'marketRead'> | null,
    @Optional() @Inject(GateBlockRepository) private readonly gateBlocks?: Pick<GateBlockRepository, 'record'> | null,
    @Optional() @Inject(PrismaService) private readonly prisma?: PrismaService | null,
    @Optional() @Inject(EntryEngineRepository) private readonly engineRepo?: Pick<EntryEngineRepository, 'hubBars' | 'tableBars'> | null,
    @Optional() @Inject(PLAN_LOOK_ALERT) alert?: PlanLookAlert | null,
  ) {
    // No config wired → env-less defaults: TRADE_PLANS off, nothing looks.
    this.cfg = cfg ?? parseTradePlansConfig({});
    this.alert = alert ?? ((k, t) => sendOpsAlert(k, t));
  }

  async look(planId: string, why: LookReason, now: Date): Promise<LookResult> {
    if (this.cfg.mode === 'off') return { status: 'SKIPPED', detail: 'TRADE_PLANS off' };
    if (this.running.has(planId)) return { status: 'SKIPPED', detail: 'BUSY: a look on this plan is already running' };
    this.running.add(planId);
    // The last plan read, so a thrown error can still write its NO_LOOK row.
    const seen: { plan: TradePlanRow | null } = { plan: null };
    try {
      return await this.lookOnce(planId, why, now, 0, seen);
    } catch (err) {
      this.logger.error(`[trade-plans] look ${planId} failed: ${errText(err)}`);
      if (seen.plan) return this.noLook(seen.plan, now, lastClosedBarTs(now), 'INTERNAL', `look failed: ${errText(err)}`, why, null);
      await this.beat(planId, 'ERROR', `look failed: ${errText(err)}`);
      return { status: 'NO_LOOK', detail: `INTERNAL: ${errText(err)}` };
    } finally {
      this.running.delete(planId);
    }
  }

  private async lookOnce(planId: string, why: LookReason, now: Date, depth: number, seen: { plan: TradePlanRow | null }): Promise<LookResult> {
    let plan = await this.repo.byId(planId);
    if (!plan) return { status: 'SKIPPED', detail: 'NOT_FOUND' };
    if (isTerminal(plan.status)) return { status: 'SKIPPED', detail: `TERMINAL: ${plan.status}` };
    seen.plan = plan;

    const ref = await this.resolveRef(plan, now);
    plan = ref.plan;
    seen.plan = plan;
    if (!ref.ref) return this.noLook(plan, now, lastClosedBarTs(now), 'NO_UNDERLYING_REF', `no priced line for ${plan.underlying}`, why, null);

    const bars = await this.repo.closed15mBars(ref.ref.exchange, ref.ref.token, new Date(now.getTime() - BAR_HISTORY_MS), now);
    if (!bars.length) return this.noLook(plan, now, lastClosedBarTs(now), 'NO_CLOSED_BAR', `no closed 15m bar of ${ref.ref.symbol}`, why, null);

    const r = await this.reads(plan, ref.ref, bars, now);
    // A re-decide after a version conflict (depth 1) does not retry again: the first pass already did.
    const retryNotes = depth === 0 ? await this.retryActuations(r, now) : [];

    // Owner re-scope 2026-12-01 (a): a WATCHING plan re-enters on the legacy continuation rule, by code (no veto).
    if (r.continuation?.trigger && !ownerBlocks('RE_ENTER', r.ownerRestingOrder)) {
      return this.continuationEntry(r, why, now, retryNotes);
    }

    const packet = buildPlanPacket({
      plan: r.plan,
      events: r.events.map((e) => ({ at: e.at.toISOString(), actor: e.actor, kind: e.kind, payload: e.payload, barTs: e.barTs })),
      legs: r.legs.map((l) => ({ kind: l.kind, mode: l.mode, tradingsymbol: l.tradingsymbol, lots: l.lots, qty: l.qty, price: l.price, underlyingPrice: l.underlyingPrice, at: l.at.toISOString() })),
      bars: r.bars,
      n15: r.n15,
      underlyingNow: r.underlyingNow,
      underlyingNowSource: r.underlyingNowSource,
      read: r.read,
      legacy: r.legacy,
      ownerRestingOrder: r.ownerRestingOrder,
      minutesToClose: r.minutesToClose,
      nowIst: istText(now.getTime()),
      continuation: r.continuation ? { ...r.continuation.verdict, trigger: r.continuation.trigger, exitAt: r.continuation.exitAt, ref: r.continuation.ref } : null,
    });

    const res = await this.llm.decide(packet, r.plan.userId, { capRupees: this.cfg.riskRupees, capDistanceUnderlying: r.capDistance });
    if (!res.ok) return this.noLook(r.plan, now, r.barTs, res.cause, res.reason, why, r, res.latencyMs, retryNotes);

    const reply = res.reply;
    const vctx: PlanValidateContext = {
      plan: r.plan,
      barTs: r.barTs,
      lastClose: r.lastClose,
      n15: r.n15,
      ownerRestingOrder: r.ownerRestingOrder,
      avgEntryUnderlying: avgEntry(r.legs),
      capDistanceUnderlying: r.capDistance,
    };
    const extra = this.continuationProblems(reply, r.continuation);
    const problems = [...validatePlanDecision(reply, vctx), ...extra];
    const warnings = planDecisionWarnings(reply, vctx);
    const meta = { why, model: res.model, promptVersion: res.promptVersion, warnings, capDistanceUnderlying: r.capDistance, underlyingNowSource: r.underlyingNowSource, depth, mtfTrend: r.mtfTrend, continuation: r.continuation };

    if (problems.length) {
      const id = await this.record(r, reply, meta, now, false, note([`INVALID: ${problems.join(', ')}`, ...warnText(warnings), ...retryNotes]), res.latencyMs);
      await this.beat(r.plan.id, 'OK', null);
      await this.invalidLook(r.plan, now, problems.join(', '));
      return { status: 'INVALID', decisionId: id, detail: problems.join(', ') };
    }

    const applied = await this.store.apply(r.plan.id, reply, {
      actor: 'trade-agent',
      now,
      barTs: r.barTs,
      revalidate: (p) => [...validatePlanDecision(reply, { ...vctx, plan: p }), ...extra],
    });
    if (!applied.ok) {
      const why2 = `${applied.reason}${applied.problems?.length ? `: ${applied.problems.join(', ')}` : ''}`;
      const id = await this.record(r, reply, meta, now, false, note([`NOT_APPLIED ${why2}`, ...warnText(warnings), ...retryNotes]), res.latencyMs);
      if (applied.reason === 'VERSION_CONFLICT' && depth === 0) {
        // The plan moved under us: never resubmit — re-decide once on a fresh look.
        return this.lookOnce(planId, why, now, depth + 1, seen);
      }
      await this.beat(r.plan.id, 'OK', null);
      await this.invalidLook(r.plan, now, why2);
      return { status: 'INVALID', decisionId: id, detail: why2 };
    }

    // B5: the decision is committed — its effects (a live EXIT / MOVE_SL) run even when its row cannot be recorded.
    const decisionId = await this.recordCommitted(r, reply, meta, now, note([...warnText(warnings), ...retryNotes]), res.latencyMs);
    this.invalidRun.delete(r.plan.id);
    const acted = await this.actOn(applied.plan, applied.effects, reply, decisionId, r, now);
    await this.amendNote(decisionId, note([...warnText(warnings), ...retryNotes, ...acted]));
    await this.afterApplied(applied.plan, reply, decisionId, r, now);
    return { status: 'APPLIED', decisionId, detail: note([reply.decision.action, ...acted]) ?? reply.decision.action };
  }

  // ---- reads ----

  /** A null body.underlyingRef is resolved with DeskMarket.underlyingRef and stored first (version-locked). */
  private async resolveRef(plan: TradePlanRow, now: Date): Promise<{ plan: TradePlanRow; ref: DeskRef | null }> {
    const have = plan.body?.underlyingRef;
    if (have?.exchange && have?.token) return { plan, ref: have };
    if (!this.market) return { plan, ref: null };
    let ref: DeskRef | null = null;
    try {
      ref = await this.market.underlyingRef(plan.underlying, now);
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} underlyingRef ${plan.underlying} failed: ${errText(err)}`);
      return { plan, ref: null };
    }
    if (!ref?.exchange || !ref?.token) return { plan, ref: null };
    const underlyingRef = { exchange: ref.exchange, token: ref.token, symbol: ref.symbol };
    // Stored with a STATUS event (status, never `to`: not an exit) so the ledger shows where the line came from.
    const stored = await this.repo.updateWithEvents(plan.id, plan.version, { body: { ...plan.body, underlyingRef } }, [
      { planId: plan.id, at: now, actor: 'code', kind: 'STATUS', payload: { status: plan.status, cause: 'UNDERLYING_REF', underlyingRef, note: 'underlying line resolved' }, barTs: null, version: plan.version },
    ]);
    return { plan: stored ?? (await this.repo.byId(plan.id)) ?? plan, ref };
  }

  private async reads(plan: TradePlanRow, ref: DeskRef, bars: Bar15[], now: Date): Promise<LookReads> {
    const last = bars[bars.length - 1];
    const n15 = n15Of(bars);
    const venue = plan.body?.contract?.exchange || ref.exchange;
    const [price, events, legs, legacy, resting, delta] = await Promise.all([
      this.priceNow(plan, ref, last.close, now),
      this.repo.events(plan.id, 12).catch(() => [] as PlanEventRow[]),
      this.repo.openLegs(plan.id).catch(() => [] as PlanLegRow[]),
      this.legacySnapshot(plan),
      this.restingFor(plan),
      this.deltaFor(plan, now),
    ]);
    const read = await this.marketRead(plan, ref, price.price, now);
    const minutesToClose = this.safe(() => this.market?.minutesToClose(venue, now) ?? null, null);
    const sessionOpen = this.safe(() => this.market?.isOpen(venue, now) ?? false, false);
    const c = plan.body?.contract;
    const capDistance = c ? capDistanceUnderlying(this.cfg.riskRupees, c.lotSize, delta, contractValueFactor(c.exchange, c.tradingsymbol)) : null;
    const continuation = plan.status === 'WATCHING' ? await this.continuation(plan, ref, now) : null;
    return {
      plan,
      ref,
      bars,
      barTs: last.ts,
      lastClose: last.close,
      n15,
      underlyingNow: price.price,
      underlyingNowSource: price.source,
      events,
      legs,
      read,
      legacy,
      ownerRestingOrder: resting,
      minutesToClose,
      sessionOpen,
      capDistance,
      continuation,
      mtfTrend: trendLeanFrom(read.indicators),
    };
  }

  /**
   * The legacy continuation rule exactly as the re-entry watch reads it: its 1m raw-store bars (candles_1m, else
   * the legacy candles table, via chooseBars), its option venue's session clock, its 6-day history. Unreadable → a
   * WAIT verdict with the reason (never a trigger).
   */
  private async continuation(plan: TradePlanRow, ref: DeskRef, now: Date): Promise<ContinuationRead | null> {
    const optionExchange = segmentFor({ underlying: plan.underlying, instrumentKind: 'CE' });
    const noData = (why: string): ContinuationRead => ({
      verdict: { action: 'WAIT', direction: null, enter: null, category: 'no-data', move: null, reasons: [`no data: ${why}`] },
      trigger: false,
      exitAt: null,
      ref: null,
      price: null,
      trend: { lean: 'NO_DATA', summary: why },
      noise: null,
    });
    if (!this.engineRepo) return noData('the 1m bar reader is not wired');
    try {
      const from = new Date(now.getTime() - LEGACY_HISTORY_MS);
      const [hub, table] = await Promise.all([this.engineRepo.hubBars(ref.exchange, ref.token, from, now), this.engineRepo.tableBars(ref.exchange, ref.token, from, now)]);
      const chosen = chooseBars(hub as Bar1m[], table as Bar1m[], sessionStartOf(optionExchange, now), now);
      const sessionOpen = this.safe(() => this.market?.isOpen(optionExchange, now) ?? false, false);
      const minutesToClose = this.safe(() => this.market?.minutesToClose(optionExchange, now) ?? null, null);
      // The last exit is a dedicated query (never the packet's recent-events slice).
      const exitAt = await this.repo.lastExitAt(plan.id);
      const read = legacyContinuation({ plan, bars1m: chosen.bars, optionExchange, exitAt, sessionOpen, minutesToClose, reentriesPerPlan: this.cfg.reentriesPerPlan, now });
      // One code fire per exit: a continuation row (applied or refused) since this exit means no second fire.
      if (read.trigger && exitAt && (await this.repo.continuationFiredSince(plan.id, exitAt))) return { ...read, trigger: false, fired: true };
      return read;
    } catch (err) {
      return noData(`bars unreadable (${errText(err)})`);
    }
  }

  /** Price now: the line's LTP; index underlyings in the closing-auction window read the near-month future. */
  private async priceNow(plan: TradePlanRow, ref: DeskRef, lastClose: number, now: Date): Promise<{ price: number; source: string }> {
    let lineLtp: number | null = null;
    let futureLtp: number | null = null;
    try {
      if (indexReadsFuture(plan.underlying, now)) {
        const fut = await this.repo.nearestFuture(plan.underlying, istDayStart(now));
        if (fut && this.market) futureLtp = (await this.market.ltps([fut], now)).get(`${fut.exchange}:${fut.token}`) ?? null;
      } else if (this.market) {
        lineLtp = (await this.market.ltps([ref], now)).get(`${ref.exchange}:${ref.token}`) ?? null;
      }
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} price read failed: ${errText(err)} (last close used)`);
    }
    return chooseUnderlyingNow({ underlying: plan.underlying, now, lineLtp, futureLtp, lastClose });
  }

  private async marketRead(plan: TradePlanRow, ref: DeskRef, spot: number, now: Date): Promise<LookReads['read']> {
    const empty = { indicators: null, oiRead: null, news: null, events: null };
    if (!this.context) return empty;
    try {
      return await this.context.marketRead(plan.underlying, ref.exchange, plan.userId, spot, now);
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} market read failed: ${errText(err)}`);
      return empty;
    }
  }

  /** What the legacy path holds on the same trade (shadow grading): latest sentinel verdict + open trade alarms. */
  private async legacySnapshot(plan: TradePlanRow): Promise<Record<string, unknown> | null> {
    if (!this.prisma || !plan.trackerId) return null;
    try {
      const [verdict, alarms] = await Promise.all([
        this.prisma.sentinelVerdict.findFirst({
          where: { trackerId: plan.trackerId },
          orderBy: { createdAt: 'desc' },
          select: { id: true, verdict: true, reason: true, createdAt: true, exitTrigger: true, promptVersion: true },
        }),
        this.prisma.tradeAlarm.findMany({ where: { trackerId: plan.trackerId, status: 'OPEN' }, select: { id: true, rule: true, urgency: true, reason: true, raisedAt: true } }),
      ]);
      return {
        verdict: verdict ? { ...verdict, reason: String(verdict.reason ?? '').slice(0, 300) } : null,
        openAlarms: alarms.map((a) => ({ ...a, reason: String(a.reason ?? '').slice(0, 200) })),
      };
    } catch (err) {
      return { error: `legacy snapshot unreadable: ${errText(err)}` };
    }
  }

  private async restingFor(plan: TradePlanRow): Promise<boolean | null> {
    const c = plan.body?.contract;
    if (!this.owner || !c?.exchange || !c?.token) return null;
    try {
      return await this.owner.restingOn(plan.userId, c.exchange, c.token);
    } catch {
      return null;
    }
  }

  /** The contract's delta (chain / greeks); a future is 1; unknown → null. */
  private async deltaFor(plan: TradePlanRow, now: Date): Promise<number | null> {
    const c = plan.body?.contract;
    if (!c) return null;
    if (c.kind === 'FUT') return 1;
    if (!this.deltas) return null;
    try {
      const d = await this.deltas.delta({ exchange: c.exchange, token: c.token, tradingsymbol: c.tradingsymbol, underlying: plan.underlying }, now);
      return fin(d) && d !== 0 ? d : null;
    } catch {
      return null;
    }
  }

  // ---- continuation (owner re-scope 2026-12-01, option a) ----

  /** An agent RE_ENTER — direct or a WAIT_FOR's `then` — needs the continuation rule's SAME SIGNAL now. */
  private continuationProblems(reply: PlanReply, c: ContinuationRead | null): string[] {
    const d = reply.decision;
    const reenter = d.action === 'RE_ENTER' || (d.action === 'WAIT_FOR' && d.then === 'RE_ENTER');
    return reenter && !c?.trigger ? [NOT_CONTINUATION] : [];
  }

  /** The continuation rule says SAME SIGNAL: code re-enters (actor code), no model call. */
  private async continuationEntry(r: LookReads, why: LookReason, now: Date, retryNotes: string[]): Promise<LookResult> {
    const v = r.continuation!.verdict;
    const reason = `LEGACY_CONTINUATION: ${v.reasons[0] ?? v.category}`.slice(0, 300);
    const reply: PlanReply = {
      decision: { action: 'RE_ENTER', reason, evidence: v.reasons.slice(0, 4), profitRisk: null, barTs: r.barTs },
      report: '',
      cancelWait: r.plan.body?.waitFor ? `continuation SIGNAL on the ${istHm(r.barTs)} bar` : null,
    };
    const meta = { why, source: 'LEGACY_CONTINUATION', continuation: r.continuation, mtfTrend: r.mtfTrend, underlyingNowSource: r.underlyingNowSource };
    // No path, or a code-held limit already hit: a NON-applied row (it also marks this exit as fired), no plan change,
    // no Telegram. The limits are read here too, not only by the re-entry service (Task 22).
    const refuse = await this.fireRefusal(r.plan, now);
    if (refuse) {
      const id = await this.record(r, reply, meta, now, false, note([refuse, ...retryNotes]), null);
      await this.beat(r.plan.id, 'OK', null);
      // A code refusal is not the agent failing: the plan was looked at (no silent alarm), no INVALID streak.
      await this.stampLook(r.plan, now);
      return { status: 'INVALID', decisionId: id, detail: refuse };
    }
    const applied = await this.store.apply(r.plan.id, reply, { actor: 'code', now, barTs: r.barTs });
    if (!applied.ok) {
      const detail = `${applied.reason}${applied.problems?.length ? `: ${applied.problems.join(', ')}` : ''}`;
      const id = await this.record(r, reply, meta, now, false, note([`NOT_APPLIED ${detail}`, ...retryNotes]), null);
      await this.beat(r.plan.id, 'OK', null);
      await this.stampLook(r.plan, now);
      return { status: 'INVALID', decisionId: id, detail };
    }
    // B5: committed — the re-entry is handed over even when the row cannot be recorded.
    const decisionId = await this.recordCommitted(r, reply, meta, now, note(retryNotes), null);
    const acted: string[] = [];
    if (applied.effects.some((e) => e.kind === 'REENTER')) acted.push(await this.reenter(applied.plan, now, 'WAIT_MET'));
    await this.amendNote(decisionId, note([...retryNotes, ...acted]));
    await this.afterApplied(applied.plan, reply, decisionId, r, now);
    return { status: 'APPLIED', decisionId, detail: note(['RE_ENTER (continuation)', ...acted]) ?? 'RE_ENTER' };
  }

  /** Why the code may not fire a continuation re-entry now, or null. Unknown facts fail closed. */
  private async fireRefusal(plan: TradePlanRow, now: Date): Promise<string | null> {
    if (this.cfg.reentry === 'off') return 'REENTRY_OFF: TRADE_PLAN_REENTRY is off';
    if (!this.reentry) return 'REENTRY_OFF: PLAN_REENTRY is not wired';
    let f: Awaited<ReturnType<TradePlanRepository['facts']>> = null;
    try {
      f = await this.repo.facts(plan.id, plan.userId, now);
    } catch (err) {
      return `REENTRY_FACTS_UNKNOWN: ${errText(err)}`;
    }
    if (!f || f.reentryLossesToday === null || f.reentriesToday === null) return 'REENTRY_FACTS_UNKNOWN: re-entry counts unreadable';
    if (f.reentryLossesToday >= this.cfg.reentryLossStop) return `RE_ENTRY_LOSS_STOP: ${f.reentryLossesToday} losing re-entries today (stop at ${this.cfg.reentryLossStop})`;
    if (f.reentriesToday >= this.cfg.reentriesPerDay) return `RE_ENTRY_DAY_CAP: ${f.reentriesToday} re-entries today (max ${this.cfg.reentriesPerDay})`;
    return null;
  }

  // ---- effects ----

  private async actOn(plan: TradePlanRow, effects: PlanEffect[], reply: PlanReply, decisionId: string, r: LookReads, now: Date): Promise<string[]> {
    const out: string[] = [];
    for (const e of effects) {
      switch (e.kind) {
        case 'NONE':
          break;
        case 'ARM_SL':
        case 'EXIT':
        case 'BOOK': {
          const a = await this.actuator.act(plan, e, { now, reason: reply.decision.reason, decisionId });
          out.push(`${e.kind}: ${a.status} ${a.detail}`.slice(0, 400));
          await this.reportActuation(plan, e, a, decisionId, r.barTs, now);
          break;
        }
        case 'REENTER':
          out.push(await this.reenter(plan, now, 'AGENT'));
          break;
        case 'ADD':
          out.push(await this.addLot(plan, now));
          break;
      }
    }
    return out;
  }

  private async reenter(plan: TradePlanRow, now: Date, cause: 'WAIT_MET' | 'AGENT'): Promise<string> {
    if (!this.reentry) return 'REENTER: REENTRY_PATH_OFF (PLAN_REENTRY is not wired)';
    try {
      const o = await this.reentry.reenter(plan.id, now, cause);
      return `REENTER: ${o?.status ?? '?'} ${o?.detail ?? ''}`.trim().slice(0, 400);
    } catch (err) {
      return `REENTER: FAILED ${errText(err)}`.slice(0, 400);
    }
  }

  /** ADD → PLAN_ADD, or ADD_PATH_OFF. Every refusal clears the plan's pending ADD (Task 13 contract). */
  private async addLot(plan: TradePlanRow, now: Date): Promise<string> {
    let status = 'REFUSED';
    let detail = 'ADD_PATH_OFF: PLAN_ADD is not wired';
    if (this.add) {
      try {
        const o = await this.add.add(plan.id, now, 'AGENT');
        status = String(o?.status ?? '?').toUpperCase();
        detail = String(o?.detail ?? '');
      } catch (err) {
        status = 'FAILED';
        detail = errText(err);
      }
    }
    if (status === 'REFUSED' || status === 'FAILED' || status === 'BLOCKED') {
      try {
        await this.store.resolvePendingAdd(plan.id, 'REJECTED', now, 'code', `${status} ${detail}`.slice(0, 300));
      } catch (err) {
        this.logger.warn(`[trade-plans] ${plan.id} clearing pending ADD failed: ${errText(err)}`);
      }
    }
    return `ADD: ${status} ${detail}`.trim().slice(0, 400);
  }

  /** A stop / exit that did not land is reported to the plan (REPORT event, no self-nudge) for the next look's retry. */
  private async reportActuation(plan: TradePlanRow, e: PlanEffect, a: ActResult, decisionId: string | null, barTs: number, now: Date): Promise<void> {
    if (a.status !== 'REFUSED' && a.status !== 'FAILED') return;
    const exitAll = e.kind === 'EXIT' || (e.kind === 'BOOK' && e.lots === 'ALL');
    const retry = e.kind === 'ARM_SL' || (exitAll && a.status === 'FAILED');
    if (e.kind !== 'ARM_SL' && !exitAll && e.kind !== 'BOOK') return;
    const act: Actuation = { effect: e.kind === 'BOOK' && exitAll ? 'EXIT' : e.kind, status: a.status, detail: a.detail.slice(0, 300), decisionId, retry };
    try {
      await this.repo.appendEvent({
        planId: plan.id,
        at: now,
        actor: 'code',
        kind: 'REPORT',
        payload: { text: `${act.effect} ${a.status}: ${act.detail}${retry ? ' — retried on the next look' : ''}`, actuation: act },
        barTs,
        version: plan.version,
      });
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} actuation report failed: ${errText(err)}`);
    }
  }

  /**
   * Before deciding: a live stop not armed at/tighter than currentSl is armed again; a FAILED exit (newest actuation
   * report, no DONE since) is handed over again. Returns notes for the decision row.
   */
  private async retryActuations(r: LookReads, now: Date): Promise<string[]> {
    const out: string[] = [];
    const plan = r.plan;
    const live = this.cfg.mode === 'on' && plan.mode === 'live' && !!plan.trackerId && !isPaperTracker(plan.trackerId);
    if (!live) return out;

    // EXIT retry (review r2): the newest EXIT actuation (dedicated query) is FAILED and the plan's tracker is still
    // OPEN — whatever the plan status (a committed EXIT has already moved it to WATCHING / DONE). Stops once the
    // tracker is closed or an EXIT lands (a DONE actuation becomes the newest).
    const lastExitRow = await this.repo.lastActuation(plan.id, 'EXIT').catch(() => null);
    const lastExit = lastExitRow ? actuationOf(lastExitRow) : null;
    if (lastExit && lastExit.retry && lastExit.status === 'FAILED' && (await this.trackerOpen(plan.trackerId!, out))) {
      const a = await this.actuator.act(plan, { kind: 'EXIT' }, { now, reason: 'retry: the last exit was not handed over', decisionId: lastExit.decisionId ?? `retry:${plan.id}:${r.barTs}` });
      out.push(`retry EXIT: ${a.status} ${a.detail}`.slice(0, 400));
      if (a.status === 'FAILED') await this.reportActuation(plan, { kind: 'EXIT' }, a, lastExit.decisionId, r.barTs, now);
      else await this.appendDone(plan, 'EXIT', a, r.barTs, now);
    }

    const sl = plan.currentSl;
    if (plan.status !== 'IN_TRADE' || !fin(sl) || !(sl > 0)) return out;
    if (ownerBlocks('MOVE_SL', r.ownerRestingOrder)) {
      out.push(`retry ARM_SL ${sl}: skipped — owner order ${r.ownerRestingOrder === null ? 'unknown' : 'resting'} (owner wins)`);
      return out;
    }
    if (!this.prisma) {
      out.push(`retry ARM_SL ${sl}: skipped — the armed-trigger reader is not wired`);
      return out;
    }
    {
      let covered = false;
      try {
        const armed = await this.prisma.sentinelExitTrigger.findFirst({
          where: { trackerId: plan.trackerId!, status: 'ARMED', instrument: 'UNDERLYING' },
          orderBy: { createdAt: 'desc' },
          select: { op: true, price: true },
        });
        const p = armed?.price;
        covered = !!armed && fin(p) && (plan.direction === 'LONG' ? armed.op === 'BELOW' && p >= sl : armed.op === 'ABOVE' && p <= sl);
      } catch (err) {
        out.push(`retry ARM_SL: armed trigger unreadable (${errText(err)})`);
        return out;
      }
      if (!covered) {
        const a = await this.actuator.act(plan, { kind: 'ARM_SL', underlying: sl }, { now, reason: `retry: stop ${sl} not armed`, decisionId: `retry:${plan.id}:${r.barTs}` });
        out.push(`retry ARM_SL ${sl}: ${a.status} ${a.detail}`.slice(0, 400));
        await this.reportActuation(plan, { kind: 'ARM_SL', underlying: sl }, a, null, r.barTs, now);
      }
    }
    return out;
  }

  /** Is the live tracker still OPEN? Unwired / unreadable / missing → false (no blind exit retry), with a note. */
  private async trackerOpen(trackerId: string, notes: string[]): Promise<boolean> {
    if (!this.prisma) {
      notes.push('retry EXIT: skipped — the tracker reader is not wired');
      return false;
    }
    try {
      const t = await this.prisma.tradeTracker.findUnique({ where: { id: trackerId }, select: { status: true } });
      if (t?.status === 'OPEN') return true;
      notes.push(`retry EXIT: not needed — tracker ${trackerId} is ${t?.status ?? 'missing'}`);
      return false;
    } catch (err) {
      notes.push(`retry EXIT: skipped — tracker unreadable (${errText(err)})`);
      return false;
    }
  }

  private async appendDone(plan: TradePlanRow, effect: 'EXIT', a: ActResult, barTs: number, now: Date): Promise<void> {
    const act: Actuation = { effect, status: a.status, detail: a.detail.slice(0, 300), decisionId: null, retry: false };
    try {
      await this.repo.appendEvent({ planId: plan.id, at: now, actor: 'code', kind: 'REPORT', payload: { text: `${effect} retry ${a.status}: ${act.detail}`, actuation: act }, barTs, version: plan.version });
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} actuation report failed: ${errText(err)}`);
    }
  }

  // ---- after a committed decision ----

  private async afterApplied(plan: TradePlanRow, reply: PlanReply, decisionId: string, r: LookReads, now: Date): Promise<void> {
    const d = reply.decision;
    if ((d.action === 'WAIT_FOR' || d.action === 'STAND_ASIDE') && this.gateBlocks) {
      try {
        await this.gateBlocks.record({
          source: d.action === 'WAIT_FOR' ? 'plan.wait' : 'plan.stand_aside',
          refId: decisionId,
          underlying: plan.underlying,
          direction: plan.direction,
          at: now,
          refPrice: r.underlyingNow,
        });
      } catch (err) {
        this.logger.warn(`[trade-plans] ${plan.id} gate block row failed: ${errText(err)}`);
      }
    }
    if (reply.report.trim()) {
      try {
        await this.store.report(plan.id, reply.report.trim(), 'trade-agent', now, { decisionId, action: d.action, barTs: r.barTs });
      } catch (err) {
        this.logger.warn(`[trade-plans] ${plan.id} report failed: ${errText(err)}`);
      }
    }
    await this.beat(plan.id, 'OK', null);
    await this.suggest(plan, reply, r);
  }

  /** shadow / paper: one owner Telegram per decision per bar, so the owner can take it by hand. Never for HOLD. */
  private async suggest(plan: TradePlanRow, reply: PlanReply, r: LookReads): Promise<void> {
    const d = reply.decision;
    if (d.action === 'HOLD') return;
    if (!(this.cfg.mode === 'shadow' || plan.mode !== 'live')) return;
    const key = `plan:${plan.id}:${r.barTs}`;
    if (this.sent.has(key)) return;
    if (this.sent.size >= SENT_KEYS_MAX) this.sent.clear();
    this.sent.add(key);
    const levels = [
      d.action === 'MOVE_SL' ? `SL → ${d.underlyingSl}` : `SL ${plan.currentSl ?? '-'}`,
      d.action === 'MOVE_TARGET' ? `targets → ${d.underlyingTargets.join(', ')}` : `targets ${plan.currentTargets.join(', ') || '-'}`,
      d.action === 'BOOK' ? `book ${d.lots}` : null,
      d.action === 'WAIT_FOR' ? `wait: ${JSON.stringify(d.condition)} then ${d.then}` : null,
    ].filter(Boolean);
    const pr = fin(d.profitRisk) ? `profit:risk ${Math.round(d.profitRisk * 100) / 100}` : 'profit:risk n/a';
    const text = [
      `GrW plan (${this.cfg.mode}/${plan.mode}) ${plan.underlying} ${plan.direction} — ${d.action} on the ${istHm(r.barTs)} IST 15m bar`,
      `${plan.underlying} ${r.underlyingNow}${r.underlyingNowSource === 'INDEX_FUTURE' ? ' (near future)' : ''}; ${levels.join('; ')}; ${pr}`,
      `Why: ${d.reason.slice(0, 200)}`,
      'Suggestion only (not sent to the broker) — take it by hand if you agree.',
    ].join('\n');
    try {
      await this.alert(key, text);
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} owner alert failed: ${errText(err)}`);
    }
  }

  // ---- rows / heartbeat ----

  private async record(
    r: Pick<LookReads, 'plan' | 'barTs' | 'underlyingNow' | 'legacy'>,
    reply: PlanReply | Record<string, unknown>,
    meta: Record<string, unknown>,
    now: Date,
    applied: boolean,
    applyNote: string | null,
    latencyMs: number | null,
    action?: 'NO_LOOK',
  ): Promise<string> {
    const p = r.plan;
    return this.repo.recordDecision({
      planId: p.id,
      userId: p.userId,
      at: now,
      barTs: r.barTs,
      action: action ?? (reply as PlanReply).decision.action,
      mode: p.mode,
      underlying: p.underlying,
      direction: p.direction,
      underlyingPrice: fin(r.underlyingNow) ? r.underlyingNow : null,
      payload: { ...(reply as Record<string, unknown>), meta } as Record<string, unknown>,
      applied,
      applyNote,
      legacy: r.legacy,
      latencyMs,
    });
  }

  /**
   * B5: the row of a COMMITTED decision. A failed insert must never stop its effects (a live EXIT / MOVE_SL): it is
   * logged loudly and a synthetic id (unrecorded:<plan>:<bar>:<now>) carries the actuation instead.
   */
  private async recordCommitted(
    r: Pick<LookReads, 'plan' | 'barTs' | 'underlyingNow' | 'legacy'>,
    reply: PlanReply,
    meta: Record<string, unknown>,
    now: Date,
    applyNote: string | null,
    latencyMs: number | null,
  ): Promise<string> {
    try {
      return await this.record(r, reply, meta, now, true, applyNote, latencyMs);
    } catch (err) {
      const id = `${UNRECORDED}${r.plan.id}:${r.barTs}:${now.getTime()}`;
      this.logger.error(`[trade-plans] ${r.plan.id} committed ${reply.decision.action} NOT recorded (${errText(err)}): acting on it as ${id}`);
      return id;
    }
  }

  /** The agent replied but code refused it: the agent is alive (lastLookAt, no version bump) — and a streak alarms. */
  private async invalidLook(plan: TradePlanRow, now: Date, detail: string): Promise<void> {
    await this.stampLook(plan, now);
    const run = this.invalidRun.get(plan.id) ?? { n: 0, alarmed: false };
    run.n++;
    this.invalidRun.set(plan.id, run);
    if (run.n < INVALID_LOOKS_ALARM || run.alarmed) return;
    run.alarmed = true;
    try {
      await this.alert(
        `plan-invalid:${plan.id}`,
        `GrW ALERT: trade plan ${plan.id} (${plan.underlying} ${plan.direction}, ${plan.status}) — its agent's last ${run.n} replies were all refused (INVALID; latest: ${detail.slice(0, 200)}). The agent is running but none of its decisions apply — check its prompt / packet.`,
      );
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} INVALID alarm failed: ${errText(err)}`);
    }
  }

  /** lastLookAt = now as bookkeeping (touchSchedule: no version bump, nextLookAt kept). */
  private async stampLook(plan: TradePlanRow, now: Date): Promise<void> {
    try {
      await this.repo.touchSchedule(plan.id, { lastLookAt: now, nextLookAt: plan.nextLookAt ?? null });
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} lastLookAt not stamped: ${errText(err)}`);
    }
  }

  /** The actuation results go on the decision row after the effects ran (the actuator needs the row id first). */
  private async amendNote(decisionId: string, applyNote: string | null): Promise<void> {
    if (!this.prisma || decisionId.startsWith(UNRECORDED)) return;
    try {
      await this.prisma.tradePlanDecision.update({ where: { id: decisionId }, data: { applyNote } });
    } catch (err) {
      this.logger.warn(`[trade-plans] decision ${decisionId} note update failed: ${errText(err)}`);
    }
  }

  /** LLM (or data) failure → a NO_LOOK row and the heartbeat's last_error; never a guessed decision. */
  private async noLook(
    plan: TradePlanRow,
    now: Date,
    barTs: number,
    cause: string,
    reason: string,
    why: LookReason,
    r: LookReads | null,
    latencyMs: number | null = null,
    retryNotes: string[] = [],
  ): Promise<LookResult> {
    const detail = `${cause}: ${reason}`.slice(0, 500);
    let id: string | undefined;
    try {
      id = await this.record(
        { plan, barTs, underlyingNow: r?.underlyingNow ?? Number.NaN, legacy: r?.legacy ?? null },
        { cause, reason: reason.slice(0, 500) },
        { why },
        now,
        false,
        note([detail, ...retryNotes]),
        latencyMs,
        'NO_LOOK',
      );
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} NO_LOOK row failed: ${errText(err)}`);
    }
    await this.beat(plan.id, 'NO_LOOK', detail);
    return { status: 'NO_LOOK', decisionId: id, detail };
  }

  private async beat(planId: string, status: string, error: string | null): Promise<void> {
    try {
      await this.repo.heartbeat(PLAN_AGENT_KIND, planId, status, error);
    } catch (err) {
      this.logger.warn(`[trade-plans] heartbeat ${planId} failed: ${errText(err)}`);
    }
  }

  private safe<T>(f: () => T, fallback: T): T {
    try {
      return f();
    } catch {
      return fallback;
    }
  }
}

/** Lot-weighted underlying entry of the open legs; null when any leg lacks it. */
function avgEntry(legs: PlanLegRow[]): number | null {
  const lots = legs.reduce((s, l) => s + l.lots, 0);
  if (!legs.length || lots <= 0 || legs.some((l) => !fin(l.underlyingPrice))) return null;
  return legs.reduce((s, l) => s + l.lots * (l.underlyingPrice as number), 0) / lots;
}

function actuationOf(e: PlanEventRow): Actuation | null {
  if (e.kind !== 'REPORT') return null;
  const a = (e.payload as { actuation?: unknown }).actuation;
  return a && typeof a === 'object' ? (a as Actuation) : null;
}

const warnText = (w: string[]) => (w.length ? [`WARN ${w.join(', ')} (record-only)`] : []);
const note = (parts: string[]) => {
  const s = parts.filter((p) => p && p.trim()).join(' | ');
  return s ? s.slice(0, 2000) : null;
};
