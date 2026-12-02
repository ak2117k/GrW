/**
 * Trade-plan DI tokens, ports and event/job names. Declarations only; every later M1 task codes against these names.
 */
import type {
  DispatchPlanInput,
  OrderIntent,
  PlanContract,
  PlanDeskBlock,
  PlanDirection,
  PlanGateFacts,
} from './domain/plan.types';

/** The parsed TradePlansConfig (see trade-plans.config.ts). */
export const TRADE_PLANS_CONFIG = Symbol('TRADE_PLANS_CONFIG');

/** Read side of the one order gate: plan facts for a plan-sourced ENTRY / ADD / REENTRY. */
export const PLAN_GATE_READER = Symbol('PLAN_GATE_READER');
export interface PlanGateReader {
  facts(planId: string, userId: string, now: Date): Promise<PlanGateFacts | null>;
}

/** Executor hand-off: called on every entry-side fill so the plan records the leg (an ADD fill never overwrites SL/thesis). */
export const PLAN_HANDOFF = Symbol('PLAN_HANDOFF');
export interface PlanEntryFill {
  userId: string;
  trackerId: string;
  orderRowId: string;
  planId: string | null;
  intent: OrderIntent;
  source: string;
  price: number;
  qty: number;
  lots: number;
  at: Date;
  contract: PlanContract;
  side: 'BUY' | 'SELL';
  sl: number;
  targets: number[];
  underlying: string | null;
  underlyingPrice: number | null;
}
export interface PlanHandOffPort {
  onEntryFill(f: PlanEntryFill): Promise<void>;
}

/** The Supreme's (desk manager's) view of plans and its DISPATCH_PLAN action. */
export const PLAN_DESK = Symbol('PLAN_DESK');
export interface PlanDeskPort {
  enabled(): boolean;
  block(userId: string, now: Date): Promise<PlanDeskBlock>;
  dispatch(
    d: DispatchPlanInput,
    ctx: { userId: string; runId: string; decisionId: string; now: Date },
  ): Promise<{ status: 'DONE' | 'REFUSED' | 'FAILED'; detail: string; planId?: string }>;
  ownsTracker(trackerId: string): Promise<boolean>;
}

/** One decider per trade: legacy writers ask this before acting on a tracker / re-entry. */
export const PLAN_OWNERSHIP = Symbol('PLAN_OWNERSHIP');
export interface PlanOwnershipPort {
  ownsTracker(trackerId: string): Promise<boolean>;
  /** `direction` = the exited position's UNDERLYING direction (bought CE = LONG); absent → no WATCHING-plan match. */
  ownsReentry(x: { userId: string; underlying: string; trackerId: string | null; direction?: PlanDirection | null }): Promise<boolean>;
}

export const PLAN_REENTRY = Symbol('PLAN_REENTRY');
export interface PlanReentryPort {
  reenter(planId: string, now: Date, cause: 'WAIT_MET' | 'AGENT'): Promise<{ status: string; detail: string }>;
}

export const PLAN_ADD = Symbol('PLAN_ADD');
export interface PlanAddPort {
  add(planId: string, now: Date, cause: 'WAIT_MET' | 'AGENT'): Promise<{ status: string; detail: string }>;
}

/** Owner's resting broker orders on a contract. null = could not tell (order book unreadable). */
export const OWNER_ORDERS = Symbol('OWNER_ORDERS');
export interface OwnerOrdersPort {
  restingOn(userId: string, exchange: string, token: string): Promise<boolean | null>;
}

/** Why a plan look was requested. */
export type LookReason =
  | 'BAR_CLOSE'
  | 'WAIT_NEAR'
  | 'LEVEL_TOUCH'
  | 'INSTRUCTION'
  | 'REPORT'
  | 'OWNER'
  | 'RECOVERY'
  | 'WAIT_MET_STALE';

export const PLAN_NUDGE_EVENT = 'trade-plan.nudge';
export interface PlanNudge {
  planId: string;
  reason: LookReason;
}

/** Bull job name for one plan look. */
export const PLAN_LOOK_JOB = 'trade.plan';
