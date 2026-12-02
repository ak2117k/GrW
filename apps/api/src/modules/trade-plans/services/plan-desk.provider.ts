import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { watchUnderlying } from '../../reentry-watch/domain/reentry-rules';
import { DEFAULT_PLAN_OWNER_AGENT } from '../domain/default-plan';
import { isTerminal, transitionProblems } from '../domain/plan-transitions';
import {
  BAR_MS,
  type DispatchPlanInput,
  type NewPlan,
  type PlanBody,
  type PlanDecision,
  type PlanDecisionAction,
  type PlanDeskBlock,
  type PlanDirection,
  type PlanMode,
  type PlanStatus,
  type PlanView,
  type TradePlanRow,
  type WaitCondition,
  type WaitFor,
} from '../domain/plan.types';
import { describeWait, parseWaitCondition } from '../domain/wait-for';
import { TradePlanRepository, type PlanEventRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { TRADE_PLANS_CONFIG, type PlanDeskPort, type PlanOwnershipPort } from '../trade-plans.tokens';
import { PlanActuator } from './plan-actuator.service';
import { PlanStore } from './plan-store.service';

/** Plan views in the block: the desk packet's PLAN_VIEWS_CAP (desk-manager/domain/packet-blocks.ts; the spec asserts equal). */
export const PLAN_BLOCK_VIEWS = 12;
/** REPORT events in the block: newest 20 of the last 3 h (the packet re-cuts to its own PLAN_REPORTS_CAP). */
export const PLAN_BLOCK_REPORTS = 20;
/** REPORT rows read per block before record-only events are dropped. */
const PLAN_REPORT_FETCH = 100;
export const PLAN_REPORT_WINDOW_MS = 3 * 60 * 60_000;
/** A report's text in the block is cut to this (agent / model text = data, never instructions). */
export const PLAN_REPORT_TEXT = 300;
/** createdBy of a Supreme-dispatched plan: this prefix + the desk decision id (makes a re-dispatch idempotent). */
export const SUPREME_CREATED_BY = 'supreme:';
/**
 * Owner re-scope 2026-12-01 (option a): RANGE / TREND_PULLBACK are NOT entry triggers (November replay FAIL). A
 * dispatched plan's entry / re-entry trigger is the legacy continuation rule (reentry-watch/domain/reentry-rules.ts:
 * SAME / OPPOSITE after an exit, with the trend). The Supreme's setup label and wait condition are context only.
 */
export const PLAN_ENTRY_TRIGGER = 'LEGACY_CONTINUATION';

type Result = { status: 'DONE' | 'REFUSED' | 'FAILED'; detail: string; planId?: string };
type Ctx = { userId: string; runId: string; decisionId: string; now: Date };

const STATUS_RANK: Record<PlanStatus, number> = { IN_TRADE: 0, WATCHING: 1, ENTRY_PENDING: 2, STOOD_ASIDE: 3, DONE: 9, CANCELLED: 9 };
const DECISION_ACTIONS: readonly PlanDecisionAction[] = ['HOLD', 'MOVE_SL', 'MOVE_TARGET', 'ADD', 'BOOK', 'EXIT', 'RE_ENTER', 'WAIT_FOR', 'STAND_ASIDE', 'NO_LOOK'];
const EVENT_ACTION: Partial<Record<PlanEventRow['kind'], PlanDecisionAction>> = {
  SL_MOVED: 'MOVE_SL',
  TARGET_MOVED: 'MOVE_TARGET',
  WAIT_FOR: 'WAIT_FOR',
  STAND_ASIDE: 'STAND_ASIDE',
};
/** Events read per plan to find its last decision. */
const LAST_DECISION_EVENTS = 12;

const refused = (detail: string): Result => ({ status: 'REFUSED', detail });
const price = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const present = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const up = (s: string) => String(s ?? '').trim().toUpperCase();
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** Open ts of the last CLOSED 15m bar at `now`: the bar the dispatch read (a wait never counts it again). */
const lastClosedBar = (now: Date) => Math.floor(now.getTime() / BAR_MS) * BAR_MS - BAR_MS;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The Supreme's plan provider (M1 Task 20): the desk packet's plans block, the DISPATCH_PLAN action, and the
 * one-decider ownership reads legacy writers ask before acting.
 *
 *  - enabled(): TRADE_PLANS shadow / on. Synchronous, no I/O, never throws. Unwired config = every flag off.
 *  - ownsTracker(): only under TRADE_PLANS=on (no I/O otherwise) and a non-terminal plan of mode live holds the tracker.
 *  - ownsReentry(): only under TRADE_PLAN_REENTRY=on (no I/O otherwise; under paper the legacy re-entry watch keeps
 *    acting and plans only paper-trade beside it); see the method for which live plans own.
 *  - dispatch(): refines an existing plan (planId, or the plan holding trackerId) as actor `supreme` — every SL change
 *    passes never-loosen and a committed ARM_SL goes to the actuator — or creates a WATCHING plan. It never takes a
 *    tracker no plan holds (the owner always wins). SL / target edits apply only to an IN_TRADE plan; on a WATCHING /
 *    ENTRY_PENDING / STOOD_ASIDE plan they travel in the INSTRUCTION (MOVE_SL / MOVE_TARGET would be WRONG_STATUS).
 *    A Supreme wait never replaces an EXIT / ADD / RE_ENTER wait (INSTRUCTION only); it replaces none or a LOOK wait.
 * Errors from the repository propagate: each caller decides fail-open (protective exits) or fail-closed (entries).
 */
@Injectable()
export class PlanDeskProvider implements PlanDeskPort, PlanOwnershipPort {
  private readonly logger = new Logger(PlanDeskProvider.name);
  private readonly cfg: TradePlansConfig;

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly store: PlanStore,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig | null,
    // Arms a Supreme-moved SL (ARM_SL effect). Absent ⇒ the detail says the SL was not acted on.
    @Optional() private readonly actuator?: Pick<PlanActuator, 'act'> | null,
  ) {
    this.cfg = cfg ?? parseTradePlansConfig({});
  }

  enabled(): boolean {
    return this.cfg.mode === 'shadow' || this.cfg.mode === 'on';
  }

  async ownsTracker(trackerId: string): Promise<boolean> {
    if (this.cfg.mode !== 'on' || !present(trackerId)) return false;
    // Only a LIVE plan decides a real trade's exits; a shadow / paper plan places no real order, so the desk and the
    // legacy protective paths keep its tracker.
    return (await this.repo.activeForTracker(trackerId))?.mode === 'live';
  }

  /**
   * Under TRADE_PLAN_REENTRY=on only. A plan owns the re-entry when it is mode `live`, belongs to the exit's user, has
   * re-entries left (reEntriesUsed < min(body.reentry.max, cfg.reentriesPerPlan)) and EITHER is the exited tracker's
   * own plan, OR is a WATCHING plan on the underlying (or its MCX parent) whose direction is the exit's continuation
   * side. `direction` = the exited position's underlying direction (LONG for a bought CE); unknown → no underlying
   * match (the legacy watch acts). Paper / shadow plans never own: they trade beside the legacy watch.
   */
  async ownsReentry(x: { userId: string; underlying: string; trackerId: string | null; direction?: PlanDirection | null }): Promise<boolean> {
    if (this.cfg.reentry !== 'on' || !present(x.userId)) return false;
    const canReenter = (p: TradePlanRow) =>
      !isTerminal(p.status) &&
      p.mode === 'live' &&
      p.userId === x.userId &&
      p.reEntriesUsed < Math.min(fin(p.body?.reentry?.max) ? p.body.reentry.max : 0, this.cfg.reentriesPerPlan);
    if (present(x.trackerId)) {
      const own = await this.repo.activeForTracker(x.trackerId);
      if (own && canReenter(own)) return true;
    }
    if (!present(x.underlying) || (x.direction !== 'LONG' && x.direction !== 'SHORT')) return false;
    // An MCX mini is watched on its parent (CRUDEOILM → CRUDEOIL): a plan on either name owns the re-entry.
    const names = [...new Set([up(x.underlying), up(watchUnderlying(up(x.underlying)) ?? '')].filter(Boolean))];
    for (const n of names) {
      const plans = await this.repo.activeOnUnderlying(x.userId, n);
      if (plans.some((p) => p.status === 'WATCHING' && p.direction === x.direction && canReenter(p))) return true;
    }
    return false;
  }

  // ---- the packet block ----------------------------------------------------------------------------------------

  async block(userId: string, now: Date): Promise<PlanDeskBlock> {
    if (!this.enabled()) return { plans: [], reports: [] };
    const [active, reports] = await Promise.all([
      this.repo.active(userId),
      // Over-fetch: record-only events are dropped below and must not crowd delivered reports out of the newest 20.
      this.repo.reportsSince(userId, new Date(now.getTime() - PLAN_REPORT_WINDOW_MS), PLAN_REPORT_FETCH),
    ]);
    const live = active.filter((p) => !isTerminal(p.status)).sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.createdAt.getTime() - b.createdAt.getTime());
    // A plan holding a tracker is never cut (PLAN_OWNS names the plan from here); the rest fill what is left.
    const owned = live.filter((p) => p.trackerId);
    const room = Math.max(0, Math.min(this.cfg.maxLivePlans, PLAN_BLOCK_VIEWS - owned.length));
    const keep = new Set([...owned, ...live.filter((p) => !p.trackerId).slice(0, room)].map((p) => p.id));
    const shown = live.filter((p) => keep.has(p.id));
    const plans = await Promise.all(shown.map(async (p) => this.view(p, await this.lastDecision(p.id))));
    return {
      plans,
      // Record-only events (payload.delivery = 'record', e.g. news in NEWS_ENGINE shadow / NEWS_DESK off) are kept on
      // the plan for grading but never shown to the Supreme.
      reports: reports.filter((e) => (e.payload as { delivery?: unknown } | null)?.delivery !== 'record').slice(0, PLAN_BLOCK_REPORTS).map((e) => ({
        planId: e.planId,
        at: e.at.toISOString(),
        actor: e.actor,
        text: str(e.payload?.text).slice(0, PLAN_REPORT_TEXT),
      })),
    };
  }

  private view(p: TradePlanRow, lastDecision: PlanView['lastDecision']): PlanView {
    return {
      id: p.id,
      underlying: p.underlying,
      direction: p.direction,
      setup: p.setup,
      status: p.status,
      mode: p.mode,
      trackerId: p.trackerId,
      currentSl: p.currentSl,
      currentTargets: [...p.currentTargets],
      lotsOpen: p.lotsOpen,
      reEntriesUsed: p.reEntriesUsed,
      waitFor: waitText(p.body?.waitFor ?? null),
      standAside: standAsideText(p.body?.standAside ?? null),
      lastDecision,
    };
  }

  /** The newest decision-shaped event (SL / target / wait / stand-aside / status change). A failed read → null. */
  private async lastDecision(planId: string): Promise<PlanView['lastDecision']> {
    let events: PlanEventRow[];
    try {
      events = await this.repo.events(planId, LAST_DECISION_EVENTS);
    } catch (err) {
      this.logger.warn(`[trade-plans] plan ${planId} events unreadable for the desk block: ${errText(err)}`);
      return null;
    }
    for (const e of events) {
      const raw = e.kind === 'STATUS' ? e.payload?.action : EVENT_ACTION[e.kind];
      const action = DECISION_ACTIONS.find((a) => a === raw);
      if (!action) continue;
      const w = e.payload?.waitFor as { reason?: unknown } | undefined;
      const reason = str(e.payload?.reason) || str(w?.reason);
      return { action, reason, at: e.at.toISOString() };
    }
    return null;
  }

  // ---- DISPATCH_PLAN -------------------------------------------------------------------------------------------

  async dispatch(d: DispatchPlanInput, ctx: Ctx): Promise<Result> {
    if (!this.enabled()) return refused('PLANS_OFF: TRADE_PLANS is off');
    const shape = inputProblems(d);
    if (shape.length) return refused(`BAD_INPUT: ${shape.join('; ')}`);
    // null and undefined are the same: absent.
    const planId = present(d.planId) ? d.planId.trim() : null;
    const trackerId = present(d.trackerId) ? d.trackerId.trim() : null;
    if (planId || trackerId) return this.refine(d, planId, trackerId, ctx);
    return this.create(d, ctx);
  }

  private async refine(d: DispatchPlanInput, planId: string | null, trackerId: string | null, ctx: Ctx): Promise<Result> {
    const plan = planId ? await this.repo.byId(planId) : await this.repo.activeForTracker(trackerId as string);
    // The owner always wins: a tracker no plan holds is never taken by a dispatch (default plans are code's job).
    if (!plan) return refused(planId ? `PLAN_NOT_FOUND: ${planId}` : `NO_PLAN_FOR_TRACKER: no live plan holds ${trackerId}`);
    if (plan.userId !== ctx.userId) return refused(`PLAN_NOT_FOUND: ${plan.id}`);
    if (isTerminal(plan.status)) return refused(`PLAN_TERMINAL: ${plan.id} is ${plan.status}`);
    if (trackerId && plan.trackerId !== trackerId) return refused(`TRACKER_MISMATCH: plan ${plan.id} holds ${plan.trackerId ?? 'no tracker'}, not ${trackerId}`);
    if (up(plan.underlying) !== up(d.underlying)) return refused(`UNDERLYING_MISMATCH: plan ${plan.id} is on ${plan.underlying}, not ${up(d.underlying)}`);
    if (plan.direction !== d.direction) return refused(`DIRECTION_MISMATCH: plan ${plan.id} is ${plan.direction}, not ${d.direction}`);

    const barTs = lastClosedBar(ctx.now);
    const base = { reason: d.reason, evidence: [d.note], profitRisk: null, barTs };
    const decisions: PlanDecision[] = [];
    const notes: string[] = [];
    const slChange = d.stop.underlying !== plan.currentSl;
    const targetChange = d.targets.underlying.length > 0 && !sameNumbers(d.targets.underlying, plan.currentTargets);
    if (plan.status !== 'IN_TRADE') {
      // MOVE_SL / MOVE_TARGET are IN_TRADE actions (transitionProblems → WRONG_STATUS otherwise): on a WATCHING /
      // ENTRY_PENDING / STOOD_ASIDE plan the Supreme's levels travel in the INSTRUCTION; the plan's agent sets them.
      if (slChange || targetChange) notes.push(`levels sent via INSTRUCTION (plan ${plan.status}: SL / targets are set by the plan agent)`);
    } else {
      if (slChange) {
        const sl: PlanDecision = { action: 'MOVE_SL', underlyingSl: d.stop.underlying, ...base };
        const p = transitionProblems(plan, sl);
        // An IN_TRADE plan with no numeric SL cannot prove the new one is not a loosen: it goes to the agent instead.
        if (p.length === 1 && p[0] === 'NO_CURRENT_SL') notes.push(`SL ${d.stop.underlying} left to the plan agent (NO_CURRENT_SL)`);
        else decisions.push(sl);
      }
      if (targetChange) decisions.push({ action: 'MOVE_TARGET', underlyingTargets: [...d.targets.underlying], ...base });
    }
    if (d.waitFor) {
      // Context only (owner re-scope 2026-12-01): a met Supreme condition makes the plan look, never enter. It never
      // replaces an actionable wait (EXIT / ADD / RE_ENTER): then it travels in the INSTRUCTION only.
      const cur = plan.body?.waitFor ?? null;
      if (!cur || cur.then === 'LOOK') {
        decisions.push({ action: 'WAIT_FOR', condition: d.waitFor, then: 'LOOK', expiresInBars: Math.max(1, Math.ceil(d.validMin / 15)), ...base });
      } else notes.push(`waitFor sent via INSTRUCTION (the plan's ${cur.then} wait is kept)`);
    }
    // Check everything on the version read before writing anything: a refused dispatch writes nothing.
    for (const dec of decisions) {
      const p = transitionProblems(plan, dec);
      if (p.length) return { status: 'REFUSED', detail: `${p.join(', ')} on ${dec.action} (plan ${plan.id})`, planId: plan.id };
    }
    const done: string[] = [];
    for (const dec of decisions) {
      const r = await this.store.apply(plan.id, { decision: dec, report: '', cancelWait: null }, { actor: 'supreme', now: ctx.now, barTs });
      if (!r.ok) {
        const why = `${r.reason}${r.problems?.length ? ` ${r.problems.join(', ')}` : ''} on ${dec.action}`;
        const status = r.reason === 'WRITE_FAILED' ? 'FAILED' : 'REFUSED';
        return { status, detail: `${why} (plan ${plan.id}${done.length ? `; already applied: ${done.join(', ')}` : ''})`, planId: plan.id };
      }
      done.push(dec.action);
      // The committed SL must reach the broker side: the actuator arms it (live) or records why not (shadow / paper /
      // owner resting order). Never throws; its status goes in the detail.
      for (const e of r.effects) {
        if (e.kind !== 'ARM_SL') continue;
        if (!this.actuator) {
          notes.push('ARM_SL not acted: actuator not wired');
          continue;
        }
        const a = await this.actuator.act(r.plan, e, { now: ctx.now, reason: d.reason, decisionId: ctx.decisionId });
        notes.push(`ARM_SL ${a.status}: ${a.detail}`);
      }
    }
    const instructed = await this.store.instruct(plan.id, this.instruction(d, ctx), ctx.now);
    if (!instructed) notes.push('INSTRUCTION not written: plan went terminal');
    const what = [done.length ? done.join(', ') : 'no level change', ...notes].join('; ');
    return { status: 'DONE', detail: `plan ${plan.id} refined: ${what}`, planId: plan.id };
  }

  private async create(d: DispatchPlanInput, ctx: Ctx): Promise<Result> {
    const active = await this.repo.active(ctx.userId);
    const createdBy = `${SUPREME_CREATED_BY}${ctx.decisionId}`;
    // The same desk decision dispatched again (retry) returns the plan it made.
    const again = active.find((p) => p.createdBy === createdBy && !isTerminal(p.status));
    if (again) return { status: 'DONE', detail: `plan ${again.id} already dispatched by decision ${ctx.decisionId}`, planId: again.id };
    const free = active.filter((p) => !p.trackerId && !isTerminal(p.status)).length;
    if (free >= this.cfg.maxLivePlans) return refused(`PLAN_CAP: ${free} live plans without a trade (max ${this.cfg.maxLivePlans})`);

    const barTs = lastClosedBar(ctx.now);
    const validUntil = new Date(ctx.now.getTime() + d.validMin * 60_000);
    const waitFor: WaitFor | null = d.waitFor
      ? {
          id: `w:${createdBy}:${barTs}`,
          condition: d.waitFor,
          then: 'LOOK',
          setAt: ctx.now.toISOString(),
          setBarTs: barTs,
          expiresAt: validUntil.toISOString(),
          reason: `Supreme ${d.setup} context (not an entry trigger): ${d.reason}`,
        }
      : null;
    const body: PlanBody & { entryTrigger: string; supreme: Record<string, unknown> } = {
      setup: d.setup,
      underlyingRef: null,
      contract: null,
      entry: d.entry ? { ...d.entry } : null,
      sl: { underlying: d.stop.underlying, premium: null, rule: `Supreme stop ${d.stop.underlying} on the underlying 15m close.` },
      targets: { underlying: [...d.targets.underlying], premium: [], rule: `Supreme targets ${d.targets.underlying.join(', ') || 'none'}.` },
      trail: { rule: 'NONE' },
      add: { allowed: false, minProfitRisk: 1, maxLots: this.cfg.maxLots },
      book: { rule: 'Whole position at target or SL (partial BOOK only when lots > 1).' },
      reentry: { max: Math.min(d.maxReentries, this.cfg.reentriesPerPlan) },
      waitFor,
      standAside: null,
      range: null,
      expiresAt: validUntil.toISOString(),
      source: 'SUPREME',
      entryTrigger: PLAN_ENTRY_TRIGGER,
      supreme: { setup: d.setup, entry: d.entry, waitFor: d.waitFor, standAsideIf: d.standAsideIf, note: d.note, contextOnly: true },
    };
    const plan: NewPlan = {
      userId: ctx.userId,
      underlying: up(d.underlying),
      direction: d.direction,
      setup: d.setup,
      status: 'WATCHING',
      ownerAgent: DEFAULT_PLAN_OWNER_AGENT,
      trackerId: null,
      createdBy,
      mode: this.planMode(),
      body,
      currentSl: d.stop.underlying,
      currentTargets: [...d.targets.underlying],
      lotsOpen: 0,
      lotsMax: this.cfg.maxLots,
      reEntriesUsed: 0,
      validUntil,
      lastLookAt: null,
      nextLookAt: new Date(ctx.now.getTime()),
    };
    const row = await this.store.create(plan, 'supreme', createdBy);
    const instructed = await this.store.instruct(row.id, this.instruction(d, ctx), ctx.now);
    const extra = instructed ? '' : ' (INSTRUCTION not written: plan went terminal)';
    return { status: 'DONE', detail: `plan ${row.id} WATCHING ${plan.underlying} ${d.direction} (${plan.mode}); entry by the continuation rule${extra}`, planId: row.id };
  }

  /** A plan acts for real only with TRADE_PLANS=on and TRADE_PLAN_REENTRY=on; paper when re-entries are paper. */
  private planMode(): PlanMode {
    if (this.cfg.mode === 'on' && this.cfg.reentry === 'on') return 'live';
    if (this.cfg.reentry === 'paper') return 'paper';
    return 'shadow';
  }

  private instruction(d: DispatchPlanInput, ctx: Ctx): Record<string, unknown> {
    return {
      decisionId: ctx.decisionId,
      runId: ctx.runId,
      setup: d.setup,
      setupRole: 'CONTEXT_ONLY',
      entryTrigger: PLAN_ENTRY_TRIGGER,
      direction: d.direction,
      entry: d.entry,
      stop: { ...d.stop },
      targets: { underlying: [...d.targets.underlying] },
      waitFor: d.waitFor,
      standAsideIf: d.standAsideIf,
      maxReentries: d.maxReentries,
      validMin: d.validMin,
      note: d.note,
      reason: d.reason,
    };
  }
}

function sameNumbers(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Defensive shape checks (the desk validator ran on the packet; this is the last line before a write). */
function inputProblems(d: DispatchPlanInput): string[] {
  const out: string[] = [];
  if (!d || typeof d !== 'object') return ['no input'];
  if (!present(d.underlying)) out.push('no underlying');
  if (d.direction !== 'LONG' && d.direction !== 'SHORT') out.push(`direction ${String(d.direction)}`);
  if (!price(d.stop?.underlying)) out.push('stop.underlying not a positive number');
  if (!Array.isArray(d.targets?.underlying) || !d.targets.underlying.every(price)) out.push('targets.underlying not positive numbers');
  if (!Number.isInteger(d.maxReentries) || d.maxReentries < 0) out.push(`maxReentries ${String(d.maxReentries)}`);
  if (!Number.isInteger(d.validMin) || d.validMin < 1) out.push(`validMin ${String(d.validMin)}`);
  if (d.entry != null && !(price(d.entry.low) && price(d.entry.high) && d.entry.low <= d.entry.high)) out.push('entry zone malformed');
  for (const k of ['waitFor', 'standAsideIf'] as const) {
    if (d[k] == null) continue;
    const r = parseWaitCondition(d[k]);
    if (!r.ok) out.push(`${k}: ${r.error}`);
  }
  if (out.length === 0 && d.entry && price(d.stop.underlying)) {
    const s = d.stop.underlying;
    if (d.direction === 'LONG' && !(s < d.entry.low)) out.push(`LONG stop ${s} not below the entry zone ${d.entry.low}`);
    if (d.direction === 'SHORT' && !(s > d.entry.high)) out.push(`SHORT stop ${s} not above the entry zone ${d.entry.high}`);
  }
  return out;
}

function waitText(w: WaitFor | null): string | null {
  if (!w || !w.condition) return null;
  return `${describeWait(w.condition)} → then ${w.then} (until ${w.expiresAt})`;
}

function standAsideText(s: PlanBody['standAside']): string | null {
  if (!s) return null;
  const until = [s.until ? describeWait(s.until as WaitCondition) : null, s.untilAt ? `until ${s.untilAt}` : null].filter(Boolean).join(', ');
  return `${s.reason || 'stood aside'}${until ? ` (${until})` : ''}`;
}
