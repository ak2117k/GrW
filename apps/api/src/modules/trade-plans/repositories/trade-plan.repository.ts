import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { analysisMinuteFilter } from '../../market-hub/candles/session-sql';
import { analysisSession, istMinuteOf } from '../../exit-discipline/session-bars';
import {
  BAR_MS,
  TERMINAL_PLAN_STATUSES,
  type Bar15,
  type LegKind,
  type LegMode,
  type NewPlan,
  type NewPlanDecision,
  type NewPlanEvent,
  type NewPlanLeg,
  type PlanActor,
  type PlanBody,
  type PlanDecisionAction,
  type PlanDirection,
  type PlanEventKind,
  type PlanGateFacts,
  type PlanMode,
  type PlanPatch,
  type PlanStatus,
  type SetupType,
  type TradePlanRow,
} from '../domain/plan.types';
import type { PlanGateReader } from '../trade-plans.tokens';
import { countCommittedLots } from './committed-lots';

/** Stored `trade_plan_events` row. `barTs` is epoch ms (the column is TIMESTAMPTZ). */
export interface PlanEventRow {
  id: string;
  planId: string;
  at: Date;
  actor: PlanActor;
  kind: PlanEventKind;
  payload: Record<string, unknown>;
  barTs: number | null;
  version: number;
}

/** Stored `trade_plan_legs` row. */
export interface PlanLegRow extends NewPlanLeg {
  id: string;
  closedAt: Date | null;
  exitPrice: number | null;
  pnl: number | null;
  charges: number | null;
  createdAt: Date;
}

/** Stored `trade_plan_decisions` row. `barTs` is epoch ms (the column is TIMESTAMPTZ). */
export interface PlanDecisionRow extends NewPlanDecision {
  id: string;
  grade: Record<string, unknown> | null;
  gradedAt: Date | null;
}

/** Stored `agent_instances` row. */
export interface AgentInstanceRow {
  id: string;
  kind: string;
  subjectId: string;
  status: string;
  heartbeatAt: Date;
  lastError: string | null;
  startedAt: Date;
  updatedAt: Date;
}

type Row = Record<string, unknown>;

/** A 15m bucket counts as closed only this long after its end (hub-engine TICK_GRACE_MS 2 s + TICK_FLUSH_MS 5 s, with margin). */
export const SETTLE_MS = 15_000;
/** After this long past its end a bucket counts as closed even without its last minute (illiquid lines never get stuck). */
export const LATE_GRACE_MS = 120_000;
const MINUTE_MS = 60_000;

/**
 * When the bucket opening at `b` really ends, and the open of its last possible minute: the 15m end, or earlier when
 * the venue's analysis session (exit-discipline/session-bars: MCX 23:55, NSE family's dated auction cut) ends inside it.
 */
function bucketBounds(exchange: string, b: number): { end: number; lastMinute: number } {
  let end = b + BAR_MS;
  const s = analysisSession(exchange, b);
  if (s) end = Math.min(end, b + (s.toMin - istMinuteOf(b)) * MINUTE_MS);
  return { end, lastMinute: end - MINUTE_MS };
}

/** When the 15m bucket opening at `b` really ends on `exchange` (the analysis-session end when it comes first: MCX 23:45 → 23:55). */
export function bucketEnd(exchange: string, b: number): number {
  return bucketBounds(exchange, b).end;
}

const NOT_TERMINAL = { notIn: [...TERMINAL_PLAN_STATUSES] as string[] };
/** Order rows that never became a re-entry (the order gate counts every other status, pending included). */
const DEAD_ORDER_STATUSES = ['FAILED', 'REJECTED', 'CANCELLED'];
/** Legs that hold lots (BOOK / EXIT legs record the closing side). */
const ENTRY_SIDE_LEG_KINDS: LegKind[] = ['ENTRY', 'ADD', 'REENTRY'];
/** Option / future venues of the master (same set as SignalTraderRepository.nearestFuture). */
const FUTURE_EXCHANGES = ['NFO', 'BFO', 'MCX'];
const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

const isUnique = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v));
  return Number.isFinite(n) ? n : null;
};

/** IST midnight (as an instant) of the IST day containing `at`. */
function istDayStart(at: Date): Date {
  const d = new Date(at.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST_OFFSET_MS);
}

/** epoch ms → TIMESTAMPTZ value (Task 2's barTs is a number; the column is a timestamp). */
const barTsToDb = (ms: number | null): Date | null => (ms === null || ms === undefined ? null : new Date(ms));
const barTsFromDb = (v: unknown): number | null => (v instanceof Date ? v.getTime() : v === null || v === undefined ? null : new Date(String(v)).getTime());

const json = (v: unknown): Prisma.InputJsonValue => v as Prisma.InputJsonValue;
const jsonOrNull = (v: unknown) => (v === null || v === undefined ? Prisma.DbNull : (v as Prisma.InputJsonValue));
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function toPlan(r: Row): TradePlanRow {
  const targets = Array.isArray(r.currentTargets) ? (r.currentTargets as unknown[]).map(num).filter((n): n is number => n !== null) : [];
  return {
    id: String(r.id),
    userId: String(r.userId),
    underlying: String(r.underlying),
    direction: r.direction as PlanDirection,
    setup: r.setup as SetupType,
    status: r.status as PlanStatus,
    ownerAgent: String(r.ownerAgent),
    trackerId: (r.trackerId as string | null) ?? null,
    createdBy: String(r.createdBy),
    mode: r.mode as PlanMode,
    body: r.body as PlanBody,
    currentSl: num(r.currentSl),
    currentTargets: targets,
    lotsOpen: Number(r.lotsOpen ?? 0),
    lotsMax: Number(r.lotsMax ?? 1),
    reEntriesUsed: Number(r.reEntriesUsed ?? 0),
    version: Number(r.version ?? 1),
    validUntil: r.validUntil as Date,
    lastLookAt: (r.lastLookAt as Date | null) ?? null,
    nextLookAt: (r.nextLookAt as Date | null) ?? null,
    createdAt: r.createdAt as Date,
    updatedAt: r.updatedAt as Date,
  };
}

function toEvent(r: Row): PlanEventRow {
  return {
    id: String(r.id),
    planId: String(r.planId ?? r.plan_id),
    at: r.at as Date,
    actor: r.actor as PlanActor,
    kind: r.kind as PlanEventKind,
    payload: obj(r.payload),
    barTs: barTsFromDb(r.barTs !== undefined ? r.barTs : r.bar_ts),
    version: Number(r.version),
  };
}

function toLeg(r: Row): PlanLegRow {
  return {
    id: String(r.id),
    planId: String(r.planId),
    kind: r.kind as LegKind,
    mode: r.mode as LegMode,
    signalOrderId: (r.signalOrderId as string | null) ?? null,
    trackerId: (r.trackerId as string | null) ?? null,
    exchange: String(r.exchange),
    token: String(r.token),
    tradingsymbol: String(r.tradingsymbol),
    lots: Number(r.lots),
    qty: Number(r.qty),
    price: Number(r.price),
    underlyingPrice: num(r.underlyingPrice),
    at: r.at as Date,
    decidedBy: r.decidedBy as PlanActor,
    closedAt: (r.closedAt as Date | null) ?? null,
    exitPrice: num(r.exitPrice),
    pnl: num(r.pnl),
    charges: num(r.charges),
    createdAt: r.createdAt as Date,
  };
}

function toDecision(r: Row): PlanDecisionRow {
  return {
    id: String(r.id),
    planId: String(r.planId),
    userId: String(r.userId),
    at: r.at as Date,
    barTs: barTsFromDb(r.barTs) ?? 0,
    action: r.action as PlanDecisionAction,
    mode: r.mode as PlanMode,
    underlying: String(r.underlying),
    direction: r.direction as PlanDirection,
    underlyingPrice: num(r.underlyingPrice),
    payload: obj(r.payload),
    applied: Boolean(r.applied),
    applyNote: (r.applyNote as string | null) ?? null,
    legacy: r.legacy && typeof r.legacy === 'object' ? (r.legacy as Record<string, unknown>) : null,
    latencyMs: num(r.latencyMs),
    grade: r.grade && typeof r.grade === 'object' ? (r.grade as Record<string, unknown>) : null,
    gradedAt: (r.gradedAt as Date | null) ?? null,
  };
}

/** NewPlanEvent → Prisma create data (fresh id; barTs epoch ms → TIMESTAMPTZ). */
function eventData(e: NewPlanEvent) {
  return { id: randomUUID(), planId: e.planId, at: e.at, actor: e.actor, kind: e.kind, payload: json(e.payload), barTs: barTsToDb(e.barTs), version: e.version };
}

/** PlanPatch → Prisma update data (JSON columns cast; undefined keys left out). */
function patchData(patch: PlanPatch): Prisma.TradePlanUpdateManyMutationInput {
  const { body, currentTargets, ...rest } = patch;
  const data: Prisma.TradePlanUpdateManyMutationInput = { ...rest };
  if (body !== undefined) data.body = json(body);
  if (currentTargets !== undefined) data.currentTargets = json(currentTargets);
  return data;
}

/**
 * The one data-access layer for trade plans (M1): plans with an optimistic version lock, the event ledger, legs,
 * per-bar decisions, agent heartbeats, the order gate's plan facts and the plan agent's closed 15m bars.
 * Everything is read/written through the generated Prisma client (so @updatedAt is set) except the two joins /
 * aggregations that need SQL. Nothing here runs unless a TRADE_PLANS-gated caller calls it.
 */
@Injectable()
export class TradePlanRepository implements PlanGateReader {
  constructor(private readonly prisma: PrismaService) {}

  // ---- plans ----

  async create(p: NewPlan): Promise<TradePlanRow> {
    const row = await this.prisma.tradePlan.create({ data: this.planCreateData(p) });
    return toPlan(row as unknown as Row);
  }

  /**
   * Create the plan for a tracker. The partial unique index `trade_plans_tracker_live_key` (one non-terminal plan per
   * tracker) makes a concurrent second create fail with P2002: return the plan that won, `created: false`.
   */
  async createForTracker(p: NewPlan & { trackerId: string }): Promise<{ row: TradePlanRow; created: boolean }> {
    try {
      return { row: await this.create(p), created: true };
    } catch (err) {
      if (!isUnique(err)) throw err;
      const existing = await this.activeForTracker(p.trackerId);
      if (!existing) throw err; // the winner already went terminal: surface the conflict rather than guess
      return { row: existing, created: false };
    }
  }

  async byId(id: string): Promise<TradePlanRow | null> {
    const r = await this.prisma.tradePlan.findUnique({ where: { id } });
    return r ? toPlan(r as unknown as Row) : null;
  }

  async activeForTracker(trackerId: string): Promise<TradePlanRow | null> {
    const r = await this.prisma.tradePlan.findFirst({ where: { trackerId, status: NOT_TERMINAL } });
    return r ? toPlan(r as unknown as Row) : null;
  }

  async active(userId: string): Promise<TradePlanRow[]> {
    const rows = await this.prisma.tradePlan.findMany({ where: { userId, status: NOT_TERMINAL }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => toPlan(r as unknown as Row));
  }

  async nonTerminal(): Promise<TradePlanRow[]> {
    const rows = await this.prisma.tradePlan.findMany({ where: { status: NOT_TERMINAL }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => toPlan(r as unknown as Row));
  }

  async activeOnUnderlying(userId: string, underlying: string): Promise<TradePlanRow[]> {
    const rows = await this.prisma.tradePlan.findMany({
      where: { userId, underlying: underlying.trim().toUpperCase(), status: NOT_TERMINAL },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => toPlan(r as unknown as Row));
  }

  /**
   * Scheduler bookkeeping WITHOUT a version bump (a look in flight never loses its write to it): nextLookAt and,
   * when given, lastLookAt, on a non-terminal row only. false = row missing or terminal.
   */
  async touchSchedule(id: string, f: { lastLookAt?: Date; nextLookAt: Date | null }): Promise<boolean> {
    const data: Prisma.TradePlanUpdateManyMutationInput = { nextLookAt: f.nextLookAt };
    if (f.lastLookAt !== undefined) data.lastLookAt = f.lastLookAt;
    const res = await this.prisma.tradePlan.updateMany({ where: { id, status: NOT_TERMINAL }, data });
    return res.count > 0;
  }

  /** Optimistic lock: writes only when the row is still at `expectedVersion`, bumping it by one. null = stale / gone. */
  async update(id: string, expectedVersion: number, patch: PlanPatch): Promise<TradePlanRow | null> {
    const res = await this.prisma.tradePlan.updateMany({
      where: { id, version: expectedVersion },
      data: { ...patchData(patch), version: { increment: 1 } },
    });
    if (res.count === 0) return null;
    return this.byId(id);
  }

  /**
   * Atomic plan write: the version-locked update, its events and the re-read in ONE transaction. Stale version → null
   * and nothing written. Any failure (e.g. an event insert) rejects and the database rolls the plan update back, so a
   * committed plan change always has its events.
   */
  async updateWithEvents(id: string, expectedVersion: number, patch: PlanPatch, events: NewPlanEvent[]): Promise<TradePlanRow | null> {
    return this.prisma.$transaction(async (tx) => {
      const res = await tx.tradePlan.updateMany({ where: { id, version: expectedVersion }, data: { ...patchData(patch), version: { increment: 1 } } });
      if (res.count === 0) return null;
      for (const e of events) await tx.tradePlanEvent.create({ data: eventData(e) });
      const r = await tx.tradePlan.findUnique({ where: { id } });
      return r ? toPlan(r as unknown as Row) : null;
    });
  }

  /** Atomic create: the plan and its first event (planId / version filled from the new row) in one transaction. */
  async createWithEvent(p: NewPlan, ev: Omit<NewPlanEvent, 'planId' | 'version'>): Promise<TradePlanRow> {
    return this.prisma.$transaction(async (tx) => {
      const row = toPlan((await tx.tradePlan.create({ data: this.planCreateData(p) })) as unknown as Row);
      await tx.tradePlanEvent.create({ data: eventData({ ...ev, planId: row.id, version: row.version }) });
      return row;
    });
  }

  // ---- events ----

  async appendEvent(e: NewPlanEvent): Promise<string> {
    const data = eventData(e);
    await this.prisma.tradePlanEvent.create({ data });
    return data.id;
  }

  /** The plan's newest `limit` events, newest first. */
  async events(planId: string, limit: number): Promise<PlanEventRow[]> {
    const rows = await this.prisma.tradePlanEvent.findMany({
      where: { planId },
      orderBy: [{ at: 'desc' }, { version: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return rows.map((r) => toEvent(r as unknown as Row));
  }

  /** REPORT events of the user's plans at or after `since`, newest first (events carry no user id: joined via the plan). */
  async reportsSince(userId: string, since: Date, limit: number): Promise<PlanEventRow[]> {
    const kind: PlanEventKind = 'REPORT';
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT e.id, e.plan_id, e.at, e.actor, e.kind, e.payload, e.bar_ts, e.version
      FROM "trade_plan_events" e
      JOIN "trade_plans" p ON p.id = e.plan_id
      WHERE p.user_id = ${userId} AND e.kind = ${kind} AND e.at >= ${since}
      ORDER BY e.at DESC
      LIMIT ${limit}`;
    return rows.map(toEvent);
  }

  /** The plan's last exit: the newest STATUS event that moved it to WATCHING. null = it never had a position closed. */
  async lastExitAt(planId: string): Promise<Date | null> {
    const r = await this.prisma.tradePlanEvent.findFirst({
      where: { planId, kind: 'STATUS', payload: { path: ['to'], equals: 'WATCHING' } },
      orderBy: [{ at: 'desc' }, { version: 'desc' }],
      select: { at: true },
    });
    return r ? (r.at as Date) : null;
  }

  /** The plan's newest event of `kind` (a dedicated query: never limited to a recent-events window). */
  async lastEventOfKind(planId: string, kind: PlanEventKind): Promise<PlanEventRow | null> {
    const r = await this.prisma.tradePlanEvent.findFirst({
      where: { planId, kind },
      orderBy: [{ at: 'desc' }, { version: 'desc' }, { id: 'desc' }],
    });
    return r ? toEvent(r as unknown as Row) : null;
  }

  /** The newest REPORT event recording an actuation of `effect` (the plan look's retry ledger). */
  async lastActuation(planId: string, effect: string): Promise<PlanEventRow | null> {
    const r = await this.prisma.tradePlanEvent.findFirst({
      where: { planId, kind: 'REPORT', payload: { path: ['actuation', 'effect'], equals: effect } },
      orderBy: [{ at: 'desc' }, { version: 'desc' }, { id: 'desc' }],
    });
    return r ? toEvent(r as unknown as Row) : null;
  }

  // ---- legs ----

  async addLeg(l: NewPlanLeg): Promise<string> {
    const id = randomUUID();
    await this.prisma.tradePlanLeg.create({ data: { id, ...l } });
    return id;
  }

  /** The plan's lot-holding legs (ENTRY / ADD / REENTRY) not yet closed, oldest first. */
  async openLegs(planId: string): Promise<PlanLegRow[]> {
    const rows = await this.prisma.tradePlanLeg.findMany({
      where: { planId, closedAt: null, kind: { in: ENTRY_SIDE_LEG_KINDS } },
      orderBy: { at: 'asc' },
    });
    return rows.map((r) => toLeg(r as unknown as Row));
  }

  async closeLeg(id: string, f: { closedAt: Date; exitPrice: number; pnl: number; charges: number }): Promise<void> {
    await this.prisma.tradePlanLeg.update({ where: { id }, data: { closedAt: f.closedAt, exitPrice: f.exitPrice, pnl: f.pnl, charges: f.charges } });
  }

  // ---- decisions ----

  async recordDecision(d: NewPlanDecision): Promise<string> {
    const id = randomUUID();
    await this.prisma.tradePlanDecision.create({
      data: {
        id,
        planId: d.planId,
        userId: d.userId,
        at: d.at,
        barTs: new Date(d.barTs),
        action: d.action,
        mode: d.mode,
        underlying: d.underlying,
        direction: d.direction,
        underlyingPrice: d.underlyingPrice,
        payload: json(d.payload),
        applied: d.applied,
        applyNote: d.applyNote,
        legacy: jsonOrNull(d.legacy),
        latencyMs: d.latencyMs,
      },
    });
    return id;
  }

  /** Has the code fired a continuation re-entry (meta.source LEGACY_CONTINUATION) on this plan at/after `since`? */
  async continuationFiredSince(planId: string, since: Date): Promise<boolean> {
    const n = await this.prisma.tradePlanDecision.count({
      where: { planId, action: 'RE_ENTER', at: { gte: since }, payload: { path: ['meta', 'source'], equals: 'LEGACY_CONTINUATION' } },
    });
    return n > 0;
  }

  /** Every decision taken on IST day `ymd` (YYYY-MM-DD), oldest first. */
  async decisionsOn(ymd: string): Promise<PlanDecisionRow[]> {
    const gte = new Date(`${ymd}T00:00:00+05:30`);
    const rows = await this.prisma.tradePlanDecision.findMany({ where: { at: { gte, lt: new Date(gte.getTime() + DAY_MS) } }, orderBy: { at: 'asc' } });
    return rows.map((r) => toDecision(r as unknown as Row));
  }

  async setGrade(id: string, grade: object): Promise<void> {
    await this.prisma.tradePlanDecision.update({ where: { id }, data: { grade: json(grade), gradedAt: new Date() } });
  }

  // ---- agent heartbeats ----

  /** Upsert on (kind, subject_id). `error` undefined leaves last_error as it was; null clears it. */
  async heartbeat(kind: string, subjectId: string, status: string, error?: string | null): Promise<void> {
    const now = new Date();
    await this.prisma.agentInstance.upsert({
      where: { kind_subjectId: { kind, subjectId } },
      create: { id: randomUUID(), kind, subjectId, status, heartbeatAt: now, lastError: error ?? null, startedAt: now },
      update: { status, heartbeatAt: now, ...(error !== undefined ? { lastError: error } : {}) },
    });
  }

  async instance(kind: string, subjectId: string): Promise<AgentInstanceRow | null> {
    const r = await this.prisma.agentInstance.findUnique({ where: { kind_subjectId: { kind, subjectId } } });
    return r ? (r as AgentInstanceRow) : null;
  }

  // ---- the order gate's plan facts (PlanGateReader) ----

  /**
   * Facts for a plan-sourced order. null when the plan is missing or not the user's.
   * - reentriesToday: the user's REENTRY signal_orders since IST midnight that did not die (FAILED / REJECTED /
   *   CANCELLED) + the user's PAPER REENTRY legs opened today (paper re-entries place no order).
   * - reentryLossesToday: the user's REENTRY legs (any mode) closed today with pnl < 0.
   * - avgEntryUnderlying: lot-weighted underlying price of the plan's open entry-side legs (null if any lacks one).
   * - worstCaseRupeesAfter / firstLotRiskRupees / ownerRestingOrder: null here — they need quotes / the broker, so the
   *   gate service fills them (null = not proven).
   */
  /**
   * `excludeOrderId`: the order being gated (Task 11) — its own CLAIMED signal_orders row is already in the table when the
   * gate reads, and must not count against the re-entry day cap. Excluded by id (never by subtracting one).
   */
  async facts(planId: string, userId: string, now: Date, excludeOrderId: string | null = null): Promise<PlanGateFacts | null> {
    const plan = await this.byId(planId);
    if (!plan || plan.userId !== userId) return null;
    const dayStart = istDayStart(now);
    const today = (d: Date | null | undefined) => !!d && d.getTime() >= dayStart.getTime() && d.getTime() <= now.getTime();

    const orders = await this.prisma.signalOrder.findMany({
      where: {
        userId,
        planIntent: 'REENTRY',
        createdAt: { gte: dayStart },
        status: { notIn: DEAD_ORDER_STATUSES },
        ...(excludeOrderId ? { id: { not: excludeOrderId } } : {}),
      },
      select: { id: true, status: true, createdAt: true },
    });
    // The where clause already narrows; re-checked here so a widened query can never over-count.
    const liveReentries = orders.filter(
      (o) => !DEAD_ORDER_STATUSES.includes(o.status) && today(o.createdAt) && (!excludeOrderId || o.id !== excludeOrderId),
    ).length;

    const legs = (await this.prisma.tradePlanLeg.findMany({
      where: { kind: 'REENTRY', OR: [{ at: { gte: dayStart } }, { closedAt: { gte: dayStart } }] },
      select: { id: true, planId: true, kind: true, mode: true, at: true, closedAt: true, pnl: true },
    })) as Array<{ id: string; planId: string; kind: string; mode: string; at: Date; closedAt: Date | null; pnl: number | null }>;
    const planIds = [...new Set(legs.map((l) => l.planId))];
    const mine = new Set(
      planIds.length === 0
        ? []
        : (await this.prisma.tradePlan.findMany({ where: { id: { in: planIds }, userId }, select: { id: true } })).map((r) => r.id),
    );
    const userLegs = legs.filter((l) => l.kind === 'REENTRY' && mine.has(l.planId));
    const paperReentries = userLegs.filter((l) => l.mode === 'PAPER' && today(l.at)).length;
    const reentryLossesToday = userLegs.filter((l) => today(l.closedAt) && l.pnl !== null && l.pnl < 0).length;

    const open = (await this.prisma.tradePlanLeg.findMany({
      where: { planId, closedAt: null, kind: { in: ENTRY_SIDE_LEG_KINDS } },
      select: { id: true, kind: true, lots: true, underlyingPrice: true, closedAt: true },
    })) as Array<{ lots: number; underlyingPrice: number | null }>;
    let avgEntryUnderlying: number | null = null;
    const lots = open.reduce((s, l) => s + l.lots, 0);
    if (open.length > 0 && lots > 0 && open.every((l) => l.underlyingPrice !== null)) {
      avgEntryUnderlying = open.reduce((s, l) => s + l.lots * (l.underlyingPrice as number), 0) / lots;
    }

    // Final-fix item 2: the gate's lot cap counts every committed lot — held + plan orders in flight + filled-unbound —
    // the gated order's own row excluded (the same rule as the ADD executor: countCommittedLots). A read failure throws
    // (the gate fails closed: PLAN_MISSING).
    const committed = await countCommittedLots(this.prisma, plan, open, excludeOrderId);

    return {
      planId: plan.id,
      status: plan.status,
      direction: plan.direction,
      mode: plan.mode,
      lotsOpen: committed.held + committed.inFlight + committed.unbound,
      lotsMax: plan.lotsMax,
      reEntriesUsed: plan.reEntriesUsed,
      reentriesToday: liveReentries + paperReentries,
      reentryLossesToday,
      currentSlUnderlying: plan.currentSl ?? plan.body?.sl?.underlying ?? null,
      avgEntryUnderlying,
      worstCaseRupeesAfter: null,
      firstLotRiskRupees: null,
      ownerRestingOrder: null,
    };
  }

  // ---- market reads ----

  /** `name`'s nearest active future expiring on or after `from` — the same master query as SignalTraderRepository.nearestFuture. */
  async nearestFuture(name: string, from: Date): Promise<{ exchange: string; token: string; symbol: string } | null> {
    const r = await this.prisma.instrument.findFirst({
      where: { name: name.toUpperCase(), exchange: { in: FUTURE_EXCHANGES }, optionType: null, symbol: { endsWith: 'FUT' }, isActive: true, expiry: { gte: from } },
      orderBy: { expiry: 'asc' },
      select: { id: true, symbol: true, exchange: true, token: true },
    });
    return r ? { exchange: r.exchange, token: r.token, symbol: r.symbol } : null;
  }

  /**
   * CLOSED 15m bars of a line from candles_1m, oldest first: the SignalTraderRepository.hub15mBars roll-up (epoch
   * 15-minute buckets = IST quarter-hours) restricted to minutes in [from, now) and to the venue's ANALYSIS window
   * (analysisMinuteFilter: NSE family ends at the dated closing-auction cut, MCX its session), keeping only buckets
   * that are settled — never the forming bar. A bucket's end is open + 15 min, or the venue's analysis-session end
   * when that comes first (MCX 23:45 bucket → 23:55). It is closed when end + SETTLE_MS ≤ now (the hub writes a
   * minute's row 2–7 s after it ends: TICK_GRACE_MS + TICK_FLUSH_MS) AND either its newest stored minute is its last
   * possible minute (end − 1 min) or now ≥ end + LATE_GRACE_MS (an illiquid line with no tick in that minute). `from` is floored to its 15m boundary so the first bucket is never partial.
   */
  async closed15mBars(exchange: string, token: string, from: Date, now: Date): Promise<Bar15[]> {
    const fromBucket = new Date(Math.floor(from.getTime() / BAR_MS) * BAR_MS);
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT date_bin('15 minutes', ts, TIMESTAMPTZ '1970-01-01 00:00:00+00') AS b,
             (array_agg(open ORDER BY ts))[1] AS open, max(high) AS high, min(low) AS low,
             (array_agg(close ORDER BY ts DESC))[1] AS close, max(ts) AS last
      FROM "candles_1m"
      WHERE exchange = ${exchange} AND token = ${token}
        AND ts >= ${fromBucket.toISOString()}::timestamptz AND ts < ${now.toISOString()}::timestamptz
        AND low > 0 AND high >= low${analysisMinuteFilter(exchange)}
      GROUP BY b
      ORDER BY b`;
    const cutoff = now.getTime();
    return rows
      .filter((r) => {
        const b = (r.b as Date).getTime();
        const last = r.last instanceof Date ? r.last.getTime() : null;
        const { end, lastMinute } = bucketBounds(exchange, b);
        if (end + SETTLE_MS > cutoff) return false;
        return (last !== null && last >= lastMinute) || cutoff >= end + LATE_GRACE_MS;
      })
      .map((r) => ({ ts: (r.b as Date).getTime(), open: num(r.open) ?? 0, high: num(r.high) ?? 0, low: num(r.low) ?? 0, close: num(r.close) ?? 0 }));
  }

  private planCreateData(p: NewPlan): Prisma.TradePlanCreateInput {
    return {
      id: randomUUID(),
      userId: p.userId,
      underlying: p.underlying,
      direction: p.direction,
      setup: p.setup,
      status: p.status,
      ownerAgent: p.ownerAgent,
      trackerId: p.trackerId,
      createdBy: p.createdBy,
      mode: p.mode,
      body: json(p.body),
      currentSl: p.currentSl,
      currentTargets: json(p.currentTargets),
      lotsOpen: p.lotsOpen,
      lotsMax: p.lotsMax,
      reEntriesUsed: p.reEntriesUsed,
      validUntil: p.validUntil,
      lastLookAt: p.lastLookAt,
      nextLookAt: p.nextLookAt,
    };
  }
}
