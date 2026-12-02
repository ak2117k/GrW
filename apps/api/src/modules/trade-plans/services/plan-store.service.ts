import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  applyDecision,
  applyOwnerEvent,
  isTerminal,
  resolvePendingAdd,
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

/**
 * ok → committed (plan change + its events, atomically); act on `effects`.
 * Not ok → nothing was written and there are NO effects to act on:
 *  - NOT_FOUND / TERMINAL: the plan is gone or final.
 *  - INVALID: `problems` hold on the version the write was attempted against (may be a newer one than the caller read).
 *  - VERSION_CONFLICT: the plan moved twice under the caller — RE-DECIDE on a fresh look; never resubmit the same decision.
 *  - WRITE_FAILED: the transaction failed and was rolled back (`problems[0]` = the error); the caller may retry.
 */
export type PlanApplyResult =
  | { ok: true; plan: TradePlanRow; effects: PlanEffect[] }
  | { ok: false; reason: 'NOT_FOUND' | 'TERMINAL' | 'VERSION_CONFLICT' | 'INVALID' | 'WRITE_FAILED'; problems?: string[] };

class WriteFailed extends Error {}

export interface PlanApplyContext {
  actor: PlanActor;
  now: Date;
  /** Open ts (ms) of the closed 15m bar the writer read; stamped on every event. */
  barTs: number;
  /** The caller's own checks (e.g. validatePlanDecision), re-run on whatever version the write is attempted against. */
  revalidate?: (plan: TradePlanRow) => string[];
  /** The scheduler's met WAIT_FOR: WAIT_MET + wait cleared in the same write as the decision (DecisionContext.consumeWait). */
  consumeWait?: { waitId: string; payload: Record<string, unknown> } | null;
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
    return this.repo.createWithEvent(
      { ...p, createdBy },
      { at: new Date(), actor, kind: 'PLAN_SET', payload: { status: p.status, createdBy, body: p.body as unknown as Record<string, unknown> }, barTs: null },
    );
  }

  async apply(planId: string, reply: PlanReply, ctx: PlanApplyContext): Promise<PlanApplyResult> {
    try {
      return await this.applyOnce(planId, reply, ctx);
    } catch (err) {
      if (err instanceof WriteFailed) return { ok: false, reason: 'WRITE_FAILED', problems: [err.message] };
      throw err;
    }
  }

  private async applyOnce(planId: string, reply: PlanReply, ctx: PlanApplyContext): Promise<PlanApplyResult> {
    const d = reply.decision;
    let plan = await this.repo.byId(planId);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!plan) return { ok: false, reason: 'NOT_FOUND' };
      if (isTerminal(plan.status)) return { ok: false, reason: 'TERMINAL' };
      const problems = [...new Set<string>([...transitionProblems(plan, d), ...(ctx.revalidate ? ctx.revalidate(plan) : [])])];
      if (problems.length) return { ok: false, reason: 'INVALID', problems };

      const t = applyDecision(plan, d, { actor: ctx.actor, now: ctx.now, cfg: this.cfg, cancelWait: reply.cancelWait, consumeWait: ctx.consumeWait ?? null });
      const written = await this.write(plan, t, ctx.barTs);
      if (written) return { ok: true, plan: written, effects: t.effects };

      plan = await this.repo.byId(planId);
      this.logger.debug(`[trade-plans] ${planId} version conflict on ${d.action} (${ctx.actor}); re-validating on v${plan?.version ?? '-'}`);
    }
    return { ok: false, reason: 'VERSION_CONFLICT' };
  }

  /** Owner / app position event (§9a.1). The owner always wins: re-read and re-apply on a conflict. */
  async applyOwner(planId: string, e: OwnerEvent, now: Date): Promise<PlanApplyResult> {
    return this.mustLand(planId, `owner event ${e.kind}`, (plan) => applyOwnerEvent(plan, e, now, this.cfg));
  }

  /**
   * The ADD leg's fill or reject (fill hook, actuator, ADD service refusals such as ADD_PATH_OFF): clears the plan's
   * pending ADD so a later ADD may be asked. Re-reads and re-applies on a conflict (a fact, not a decision).
   */
  async resolvePendingAdd(planId: string, outcome: 'FILLED' | 'REJECTED', now: Date, actor: PlanActor = 'code', detail: string | null = null): Promise<PlanApplyResult> {
    return this.mustLand(planId, `ADD ${outcome}`, (plan) => resolvePendingAdd(plan, outcome, now, actor, detail));
  }

  /** Facts (owner / fills) always land: re-read and re-apply to whatever version is current, a few times. */
  private async mustLand(planId: string, what: string, f: (plan: TradePlanRow) => TransitionResult): Promise<PlanApplyResult> {
    try {
      for (let attempt = 0; attempt < OWNER_ATTEMPTS; attempt++) {
        const plan = await this.repo.byId(planId);
        if (!plan) return { ok: false, reason: 'NOT_FOUND' };
        if (isTerminal(plan.status)) return { ok: false, reason: 'TERMINAL' };
        const t = f(plan);
        if (!Object.keys(t.patch).length && !t.events.length) return { ok: true, plan, effects: t.effects };
        const written = await this.write(plan, t, null);
        if (written) return { ok: true, plan: written, effects: t.effects };
      }
    } catch (err) {
      if (err instanceof WriteFailed) return { ok: false, reason: 'WRITE_FAILED', problems: [err.message] };
      throw err;
    }
    this.logger.warn(`[trade-plans] ${planId} ${what} lost ${OWNER_ATTEMPTS} version races`);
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
   * wrote it — actor equals plan.ownerAgent, or ownerAgent is `<actor>:<id>` — (it has just looked; nudging itself
   * would loop looks). null = plan missing/terminal.
   */
  async report(planId: string, text: string, actor: PlanActor, now: Date, extra: Record<string, unknown> = {}): Promise<string | null> {
    const plan = await this.live(planId);
    if (!plan) return null;
    const id = await this.repo.appendEvent({ planId, at: now, actor, kind: 'REPORT', payload: { text, ...extra }, barTs: null, version: plan.version });
    const own = plan.ownerAgent === actor || plan.ownerAgent.startsWith(`${actor}:`);
    if (!own) this.nudge(planId, 'REPORT');
    this.emit(PLAN_DESK_WAKE_EVENT, { reason: PLAN_REPORT_WAKE_REASON });
    return id;
  }

  private async live(planId: string): Promise<TradePlanRow | null> {
    const plan = await this.repo.byId(planId);
    return plan && !isTerminal(plan.status) ? plan : null;
  }

  /**
   * Version-locked write of the patch AND its events in one transaction (events stamped with the version they were
   * computed against). null = stale/gone, nothing written. A failed transaction (rolled back) → WriteFailed.
   */
  private async write(plan: TradePlanRow, t: TransitionResult, barTs: number | null): Promise<TradePlanRow | null> {
    const events = t.events.map((ev) => ({ ...ev, barTs: barTs ?? ev.barTs, version: plan.version }));
    try {
      return await this.repo.updateWithEvents(plan.id, plan.version, t.patch, events);
    } catch (err) {
      this.logger.warn(`[trade-plans] ${plan.id} write failed (rolled back): ${(err as Error).message}`);
      throw new WriteFailed((err as Error).message);
    }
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
