import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  applyDecision,
  applyOwnerEvent,
  isTerminal,
  transitionProblems,
  type OwnerEvent,
  type PlanEffect,
  type TransitionResult,
} from '../domain/plan-transitions';
import type { NewPlan, PlanActor, PlanReply, TradePlanRow } from '../domain/plan.types';
import { TradePlanRepository } from '../repositories/trade-plan.repository';
import { TRADE_PLANS_CONFIG, PLAN_NUDGE_EVENT, type LookReason, type PlanNudge } from '../trade-plans.tokens';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';

/**
 * Same string as desk-manager's DESK_WAKE_EVENT (desk-wake.listener.ts). Declared here so the plan core never imports
 * the manager module (the spec asserts the two are equal).
 */
export const PLAN_DESK_WAKE_EVENT = 'desk.wake';
export const PLAN_REPORT_WAKE_REASON = 'plan_report';

export type PlanApplyResult =
  | { ok: true; plan: TradePlanRow; effects: PlanEffect[] }
  | { ok: false; reason: 'NOT_FOUND' | 'TERMINAL' | 'VERSION_CONFLICT' | 'INVALID'; problems?: string[] };

export interface PlanApplyContext {
  actor: PlanActor;
  now: Date;
  /** Open ts (ms) of the closed 15m bar the writer read; stamped on every event. */
  barTs: number;
  /** The caller's own checks (e.g. validatePlanDecision), re-run on whatever version the write is attempted against. */
  revalidate?: (plan: TradePlanRow) => string[];
}

/** Write attempts for an owner/app event: the owner always wins, so it re-reads and re-applies a few times. */
const OWNER_ATTEMPTS = 4;

/**
 * The one writer of trade plans (spec §6.2 sync rule): every change goes through the repository's optimistic version
 * lock. A decision that loses a race is NEVER blindly retried — the plan is re-read once, the structural checks
 * (transitionProblems: status, SL ratchet, partial-book lots) and the caller's `revalidate` run on the NEW version, and
 * the transition is recomputed from that version before the single retry. A second conflict → VERSION_CONFLICT.
 * Thin: the rules live in domain/plan-transitions.ts. Nothing here runs unless a TRADE_PLANS-gated caller calls it.
 */
@Injectable()
export class PlanStore {
  private readonly logger = new Logger(PlanStore.name);
  private readonly cfg: TradePlansConfig;

  constructor(
    private readonly repo: TradePlanRepository,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig,
    @Optional() private readonly events?: EventEmitter2,
  ) {
    // No config wired → the env-less defaults (the tightest caps), never a looser value.
    this.cfg = cfg ?? parseTradePlansConfig({});
  }

  async create(p: NewPlan, actor: PlanActor, createdBy: string): Promise<TradePlanRow> {
    const row = await this.repo.create({ ...p, createdBy });
    await this.repo.appendEvent({
      planId: row.id,
      at: new Date(),
      actor,
      kind: 'PLAN_SET',
      payload: { status: row.status, createdBy, body: row.body as unknown as Record<string, unknown> },
      barTs: null,
      version: row.version,
    });
    return row;
  }

  async apply(planId: string, reply: PlanReply, ctx: PlanApplyContext): Promise<PlanApplyResult> {
    const d = reply.decision;
    let plan = await this.repo.byId(planId);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!plan) return { ok: false, reason: 'NOT_FOUND' };
      if (isTerminal(plan.status)) return { ok: false, reason: 'TERMINAL' };
      const problems = [...new Set<string>([...transitionProblems(plan, d), ...(ctx.revalidate ? ctx.revalidate(plan) : [])])];
      if (problems.length) return { ok: false, reason: 'INVALID', problems };

      const t = applyDecision(plan, d, { actor: ctx.actor, now: ctx.now, cfg: this.cfg, cancelWait: reply.cancelWait });
      const written = await this.write(plan, t, ctx.barTs);
      if (written) return { ok: true, plan: written, effects: t.effects };

      plan = await this.repo.byId(planId);
      this.logger.debug(`[trade-plans] ${planId} version conflict on ${d.action} (${ctx.actor}); re-validating on v${plan?.version ?? '-'}`);
    }
    return { ok: false, reason: 'VERSION_CONFLICT' };
  }

  /** Owner / app position event (§9a.1). The owner always wins: re-read and re-apply on a conflict. */
  async applyOwner(planId: string, e: OwnerEvent, now: Date): Promise<PlanApplyResult> {
    for (let attempt = 0; attempt < OWNER_ATTEMPTS; attempt++) {
      const plan = await this.repo.byId(planId);
      if (!plan) return { ok: false, reason: 'NOT_FOUND' };
      if (isTerminal(plan.status)) return { ok: false, reason: 'TERMINAL' };
      const t = applyOwnerEvent(plan, e, now, this.cfg);
      const written = await this.write(plan, t, null);
      if (written) return { ok: true, plan: written, effects: t.effects };
    }
    this.logger.warn(`[trade-plans] ${planId} owner event ${e.kind} lost ${OWNER_ATTEMPTS} version races`);
    return { ok: false, reason: 'VERSION_CONFLICT' };
  }

  /** The Supreme's INSTRUCTION to a plan (append-only; the agent acts on it on its next look). null = plan missing/terminal. */
  async instruct(planId: string, payload: Record<string, unknown>, now: Date): Promise<string | null> {
    const plan = await this.live(planId);
    if (!plan) return null;
    const id = await this.repo.appendEvent({ planId, at: now, actor: 'supreme', kind: 'INSTRUCTION', payload, barTs: null, version: plan.version });
    this.nudge(planId, 'INSTRUCTION');
    return id;
  }

  /**
   * A REPORT to the Supreme (agent, news, ops). Wakes the desk. Nudges the plan's look unless the plan's own agent
   * wrote it (it has just looked; nudging itself would loop looks). null = plan missing/terminal.
   */
  async report(planId: string, text: string, actor: PlanActor, now: Date, extra: Record<string, unknown> = {}): Promise<string | null> {
    const plan = await this.live(planId);
    if (!plan) return null;
    const id = await this.repo.appendEvent({ planId, at: now, actor, kind: 'REPORT', payload: { text, ...extra }, barTs: null, version: plan.version });
    if (actor !== 'trade-agent') this.nudge(planId, 'REPORT');
    this.emit(PLAN_DESK_WAKE_EVENT, { reason: PLAN_REPORT_WAKE_REASON });
    return id;
  }

  private async live(planId: string): Promise<TradePlanRow | null> {
    const plan = await this.repo.byId(planId);
    return plan && !isTerminal(plan.status) ? plan : null;
  }

  /** Version-locked write, then the events (stamped with the version they were computed against). null = stale/gone. */
  private async write(plan: TradePlanRow, t: TransitionResult, barTs: number | null): Promise<TradePlanRow | null> {
    const updated = await this.repo.update(plan.id, plan.version, t.patch);
    if (!updated) return null;
    for (const ev of t.events) await this.repo.appendEvent({ ...ev, barTs: barTs ?? ev.barTs, version: plan.version });
    return updated;
  }

  private nudge(planId: string, reason: LookReason): void {
    const n: PlanNudge = { planId, reason };
    this.emit(PLAN_NUDGE_EVENT, n);
  }

  private emit(name: string, payload: unknown): void {
    try {
      this.events?.emit(name, payload);
    } catch (err) {
      this.logger.warn(`[trade-plans] emit ${name} failed: ${(err as Error).message}`);
    }
  }
}
