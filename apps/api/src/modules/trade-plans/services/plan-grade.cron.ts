import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { contractValueFactor } from '@td/shared';
import { CronLeaseService } from '../../../common/cron-lease/cron-lease.service';
import { reportOutput } from '../../../common/job-registry/output-count';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { BOOT_JOBS_DISABLED, bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { analysisSession } from '../../exit-discipline/session-bars';
import { GateBlockRepository } from '../../gate-grades/gate-block.repository';
import { estimateCharges, segmentFor } from '../../trade-sentinel/charges';
import {
  FILL_CONVENTION,
  GRADE_BASIS,
  PlanGradeError,
  WAIT_GRADE_BASIS,
  gradeInTrade,
  gradeWait,
  positionOutcomes,
  promotionStatus,
  type ChargeFn,
  type LegacyOutcome,
  type PositionGradeRow,
  type PromotionInput,
  type PromotionStatus,
} from '../domain/plan-grade';
import type { Bar15, PlanDecisionAction, SetupType, TradePlanRow } from '../domain/plan.types';
import { TradePlanRepository, type PlanDecisionRow, type PlanEventRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { TRADE_PLANS_CONFIG } from '../trade-plans.tokens';

/** 00:10 IST Tue–Sat: after M0's gate-block grader (23:58 IST), grading the session that just ended (Mon–Fri). */
export const PLAN_GRADE_CRON = '10 0 * * 2-6';
/** Named: an unnamed @Cron double-registers in this app. */
export const PLAN_GRADE_JOB = 'plan-grade';
export const PLAN_GRADE_NOW = Symbol('PLAN_GRADE_NOW');
/** Owner digest sender override (specs); default sendOpsAlert. */
export const PLAN_GRADE_ALERT = Symbol('PLAN_GRADE_ALERT');
export type PlanGradeAlert = (key: string, text: string) => Promise<boolean>;

/** Days re-tried each night (a wait row's M0 grade lands the night after; a late bar backfill is picked up). */
export const CATCH_UP_DAYS = 5;
/** Readiness reads shadow / paper grades of this many days back. */
export const PROMOTION_LOOKBACK_DAYS = 60;
const LEASE_TTL_MS = 30 * 60_000;
const MIN = 60_000;
const DAY_MS = 86_400_000;
const IST_MS = 330 * MIN;
const EVENT_HISTORY = 500;
/** Decisions graded from the M0 gate_block_grades row (out of a trade by nature). */
const WAIT_ACTIONS: PlanDecisionAction[] = ['WAIT_FOR', 'STAND_ASIDE', 'RE_ENTER'];
const ENTRY_SIDE = new Set(['ENTRY', 'ADD', 'REENTRY']);

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v));
  return Number.isFinite(n) ? n : null;
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const istYmdOf = (at: Date) => new Date(at.getTime() + IST_MS).toISOString().slice(0, 10);
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

type Repo = Pick<TradePlanRepository, 'decisionsOn' | 'setGrade' | 'closed15mBars' | 'byId' | 'events'>;

interface LegRow {
  id: string;
  planId: string;
  kind: string;
  mode: string;
  trackerId: string | null;
  exchange: string;
  token: string;
  tradingsymbol: string;
  lots: number;
  qty: number;
  at: Date;
  closedAt: Date | null;
}

interface M0Row {
  source: string;
  move60mN15: number | null;
  moveCloseN15: number | null;
  gradedAt: Date | null;
}

/** One day's work. `ungraded` reasons are listed in the digest (never written as a grade). */
export interface DayResult {
  ymd: string;
  graded: number;
  pending: number;
  ungraded: Array<{ id: string; action: string; reason: string }>;
  written: Array<Record<string, unknown>>;
  errors: string[];
}

type Outcome = { kind: 'graded'; grade: Record<string, unknown> } | { kind: 'pending'; reason: string };

/** Per-day caches (one read per plan / line). */
interface DayCtx {
  dayStart: Date;
  dayEnd: Date;
  all: PlanDecisionRow[];
  plans: Map<string, Promise<TradePlanRow | null>>;
  legs: Map<string, Promise<LegRow[]>>;
  events: Map<string, Promise<PlanEventRow[]>>;
  bars: Map<string, Promise<Bar15[]>>;
  m0: Map<string, M0Row>;
}

/**
 * NIGHTLY PLAN GRADES (spec 2026-11-30 §9a.3, M1 Task 25). Every trade_plan_decisions row of the session — applied
 * or refused, NO_LOOK included — gets a grade measured in rupees (domain/plan-grade): in a trade, the plan's decision
 * simulated on closed 15m analysis bars (TradePlanRepository.closed15mBars: dated NSE auction cut) net of charges vs
 * what the legacy path really did (the trade_trackers exit); out of a trade, the M0 gate_block_grades row of the
 * decision (SAVED / COST / FLAT). Then the paper → live readiness per setup — rupees per POSITION (each once), the 20
 * counting only decisions that took or managed a position — goes to the owner in ONE Telegram digest. It never
 * flips a flag.
 *
 * Data honesty: a decision whose bars (missing, truncated before the analysis close, or gappy) / plan / position /
 * M0 grade are missing is NOT written (never a 0): it stays ungraded (graded_at NULL), is listed in the digest with
 * its reason and re-tried for CATCH_UP_DAYS nights; older ungraded rows get their own STALE digest line. A wait row
 * without an M0 row gets one recorded (GateBlockRepository.record) so the 23:58 M0 grader grades it next night.
 * Failures surface: every row is tried, then the run throws (job_runs FAILED) with the failures; job_runs
 * outputCount = rows graded. Idempotent: rows with graded_at are skipped. TRADE_PLANS=off → nothing runs at all.
 */
@Injectable()
export class PlanGradeCron {
  private readonly logger = new Logger(PlanGradeCron.name);
  private readonly cfg: TradePlansConfig;
  private readonly alert: PlanGradeAlert;

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly prisma: PrismaService,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig | null,
    @Optional() @Inject(GateBlockRepository) private readonly gateBlocks?: Pick<GateBlockRepository, 'record'> | null,
    // Explicit class tokens: a union / Pick<> type would emit `Object` metadata and never be injected.
    @Optional() @Inject(CronLeaseService) private readonly lease?: CronLeaseService | null,
    @Optional() @Inject(PLAN_GRADE_NOW) private readonly nowFn?: (() => Date) | null,
    @Optional() @Inject(PLAN_GRADE_ALERT) alert?: PlanGradeAlert | null,
  ) {
    this.cfg = cfg ?? parseTradePlansConfig({});
    this.alert = alert ?? ((k, t) => sendOpsAlert(k, t));
  }

  @Cron(PLAN_GRADE_CRON, { name: PLAN_GRADE_JOB, timeZone: 'Asia/Kolkata' })
  async nightly(): Promise<void> {
    if (this.cfg.mode === 'off') return;
    if (!bootJobsEnabled()) return void this.logger.log(BOOT_JOBS_DISABLED);
    const now = this.now();
    const job = () => this.run(now);
    if (this.lease) await this.lease.runExclusiveFailClosed(PLAN_GRADE_JOB, LEASE_TTL_MS, job);
    else await job();
  }

  /** Grade the last CATCH_UP_DAYS IST days, send the digest, report the count; throws when any row failed. */
  async run(now: Date): Promise<{ graded: number; pending: number }> {
    const days: string[] = [];
    for (let k = CATCH_UP_DAYS; k >= 1; k--) days.push(istYmdOf(new Date(now.getTime() - k * DAY_MS)));
    const results: DayResult[] = [];
    const errors: string[] = [];
    for (const ymd of days) {
      try {
        results.push(await this.gradeDayDetailed(ymd));
      } catch (e) {
        errors.push(`${ymd}: ${errText(e)}`);
      }
    }
    for (const r of results) errors.push(...r.errors.map((e) => `${r.ymd} ${e}`));
    const graded = results.reduce((s, r) => s + r.graded, 0);
    const pending = results.reduce((s, r) => s + r.pending, 0);
    reportOutput(graded);

    let readiness: PromotionStatus[] = [];
    try {
      readiness = promotionStatus(await this.promotionInput(now), this.cfg);
    } catch (e) {
      errors.push(`readiness: ${errText(e)}`);
    }
    let stale: { n: number; oldest: Date | null } = { n: 0, oldest: null };
    try {
      stale = await this.staleUngraded(new Date(`${days[0]}T00:00:00+05:30`));
    } catch (e) {
      errors.push(`stale count: ${errText(e)}`);
    }
    const ymd = days[days.length - 1];
    try {
      const sent = await this.alert(`plan-grade:${ymd}`, digest(ymd, results, readiness, stale, errors, this.cfg));
      if (!sent) this.logger.warn(`[plan-grade] digest NOT sent for ${ymd} (Telegram unconfigured, cooled down or refused)`);
    } catch (e) {
      errors.push(`digest: ${errText(e)}`);
    }
    this.logger.log(`[plan-grade] graded ${graded}, pending ${pending}, stale ${stale.n}, failures ${errors.length} (${days[0]}..${ymd})`);
    if (errors.length) throw new Error(`[plan-grade] ${errors.length} failure(s): ${errors.join(' | ').slice(0, 1500)}`);
    return { graded, pending };
  }

  /** Grade every ungraded decision of IST day `ymd`. Idempotent. Throws (after trying every row) when any row failed. */
  async gradeDay(ymd: string): Promise<{ graded: number; pending: number }> {
    if (this.cfg.mode === 'off') return { graded: 0, pending: 0 };
    const r = await this.gradeDayDetailed(ymd);
    if (r.errors.length) throw new Error(`[plan-grade] ${ymd}: ${r.errors.length} failure(s): ${r.errors.join(' | ').slice(0, 1500)}`);
    return { graded: r.graded, pending: r.pending };
  }

  private async gradeDayDetailed(ymd: string): Promise<DayResult> {
    const out: DayResult = { ymd, graded: 0, pending: 0, ungraded: [], written: [], errors: [] };
    const all = await this.repo.decisionsOn(ymd);
    const todo = all.filter((r) => !r.gradedAt);
    if (!todo.length) return out;
    const dayStart = new Date(`${ymd}T00:00:00+05:30`);
    const dayEnd = new Date(dayStart.getTime() + DAY_MS);
    if (this.now().getTime() < dayEnd.getTime()) {
      // The session's bars are not final (MCX runs to 23:55): grade nothing yet.
      for (const r of todo) out.ungraded.push({ id: r.id, action: r.action, reason: 'DAY_NOT_OVER' });
      out.pending = todo.length;
      return out;
    }
    const ctx: DayCtx = { dayStart, dayEnd, all, plans: new Map(), legs: new Map(), events: new Map(), bars: new Map(), m0: await this.m0Rows(todo.map((r) => r.id)) };
    for (const row of todo) {
      try {
        const o = await this.gradeOne(row, ctx);
        if (o.kind === 'pending') {
          out.pending++;
          out.ungraded.push({ id: row.id, action: row.action, reason: o.reason });
          continue;
        }
        await this.repo.setGrade(row.id, o.grade);
        out.graded++;
        out.written.push(o.grade);
      } catch (e) {
        out.errors.push(`${row.id} ${row.action}: ${errText(e)}`);
      }
    }
    return out;
  }

  private async gradeOne(row: PlanDecisionRow, ctx: DayCtx): Promise<Outcome> {
    const plan = await cached(ctx.plans, row.planId, () => this.repo.byId(row.planId));
    if (!plan) return { kind: 'pending', reason: 'PLAN_MISSING' };
    const payload = row.payload as Record<string, unknown>;
    const meta = obj(payload.meta);
    const warnings = Array.isArray(meta.warnings) ? (meta.warnings as unknown[]).map(String) : [];
    const base = {
      status: 'GRADED',
      action: row.action,
      applied: row.applied,
      mode: row.mode,
      setup: plan.setup,
      ymd: istYmdOf(row.at),
      warnings,
      capInsideNoise: warnings.includes('CAP_INSIDE_NOISE'),
    };
    const legs = await cached(ctx.legs, row.planId, () => this.legsOf(row.planId));
    const position = positionAt(legs, row.at);
    const flatLook = !position && (row.action === 'HOLD' || row.action === 'NO_LOOK');
    if (WAIT_ACTIONS.includes(row.action) || flatLook) return this.gradeWaitRow(row, ctx, base);
    if (!position) return { kind: 'pending', reason: 'NO_POSITION_AT_DECISION' };
    return this.gradeInTradeRow(row, plan, position, ctx, base);
  }

  private async gradeWaitRow(row: PlanDecisionRow, ctx: DayCtx, base: Record<string, unknown>): Promise<Outcome> {
    const m0 = ctx.m0.get(row.id);
    if (!m0) {
      if (!this.gateBlocks) return { kind: 'pending', reason: 'NO_M0_ROW' };
      if (!fin(row.underlyingPrice) || !(row.underlyingPrice > 0)) return { kind: 'pending', reason: 'NO_M0_ROW: no underlying price on the decision' };
      await this.gateBlocks.record({
        source: `plan.grade.${row.action.toLowerCase()}`,
        refId: row.id,
        underlying: row.underlying,
        direction: row.direction,
        at: row.at,
        refPrice: row.underlyingPrice,
      });
      return { kind: 'pending', reason: 'M0_ROW_RECORDED' };
    }
    if (!m0.gradedAt) return { kind: 'pending', reason: 'M0_NOT_GRADED' };
    let w: ReturnType<typeof gradeWait>;
    try {
      w = gradeWait(m0);
    } catch (e) {
      if (e instanceof PlanGradeError) return { kind: 'pending', reason: e.code };
      throw e;
    }
    // Graded as PROPOSED (applied or refused): a RE_ENTER proposed going in, so a move in its favour (COST of staying
    // out) makes it the right call; a wait / stand-aside / flat look proposed staying out (SAVED = right).
    const proposedIn = row.action === 'RE_ENTER';
    const rightCall = w.verdict === 'FLAT' ? null : proposedIn ? w.verdict === 'COST' : w.verdict === 'SAVED';
    return {
      kind: 'graded',
      grade: { ...WAIT_GRADE_BASIS, ...base, kind: 'WAIT', ...w, rightCall, m0Source: m0.source, planPnl: 0, netPnl: 0, legacyPnl: null, deltaVsLegacy: null },
    };
  }

  private async gradeInTradeRow(row: PlanDecisionRow, plan: TradePlanRow, pos: Position, ctx: DayCtx, base: Record<string, unknown>): Promise<Outcome> {
    const ref = plan.body?.underlyingRef;
    if (!ref?.exchange || !ref?.token) return { kind: 'pending', reason: 'NO_UNDERLYING_REF' };
    const closeOf = (exchange: string): number | null => {
      const s = analysisSession(exchange, ctx.dayStart.getTime() + 12 * 3_600_000);
      return s ? ctx.dayStart.getTime() + s.toMin * MIN : null;
    };
    const contractClose = closeOf(pos.exchange);
    const underlyingClose = closeOf(ref.exchange);
    if (contractClose === null || underlyingClose === null) return { kind: 'pending', reason: 'UNKNOWN_VENUE_SESSION' };
    const [contractBars, underlyingBars] = await Promise.all([this.barsOf(ctx, pos.exchange, pos.token), this.barsOf(ctx, ref.exchange, ref.token)]);
    if (!contractBars.length) return { kind: 'pending', reason: 'NO_CONTRACT_BARS' };
    if (!underlyingBars.length) return { kind: 'pending', reason: 'NO_UNDERLYING_BARS' };

    const side: 'LONG' | 'SHORT' = /FUT$/i.test(pos.tradingsymbol) ? plan.direction : 'LONG';
    const valueFactor = contractValueFactor(pos.exchange, pos.tradingsymbol);
    const segment = segmentFor({ exchange: pos.exchange, symbol: pos.tradingsymbol, kind: 'POSITION' });
    const charges: ChargeFn = ({ entryPrice, exitPrice, qty }) => estimateCharges({ segment, entryPrice, exitPrice, qty, side, valueFactor });
    const { legacy, trackerId, realised } = await this.legacyOf(pos, plan);
    const events = await cached(ctx.events, plan.id, () => this.repo.events(plan.id, EVENT_HISTORY));
    const lotSize = plan.body?.contract?.lotSize ?? (pos.lots > 0 ? pos.qty / pos.lots : null);

    let g: ReturnType<typeof gradeInTrade>;
    try {
      g = gradeInTrade(
        { action: row.action, barTs: row.barTs, at: row.at, direction: row.direction, payload: row.payload as Record<string, unknown> },
        {
          contractBars,
          underlyingBars,
          legacy,
          qty: pos.qty,
          charges,
          side,
          valueFactor,
          levels: levelsAt(events, row.at, plan),
          lotSize,
          planExitBarTs: nextPlanExit(ctx.all, row),
          sessionClose: { contract: contractClose, underlying: underlyingClose },
        },
      );
    } catch (e) {
      // A data gap stays ungraded; NOT_15M (1m bars reached the grader) is a bug and fails the run.
      if (e instanceof PlanGradeError && e.code !== 'NOT_15M') return { kind: 'pending', reason: e.code };
      throw e;
    }
    const asIf = row.action === 'NO_LOOK' ? 'HOLD' : row.action;
    return {
      kind: 'graded',
      grade: {
        ...GRADE_BASIS,
        ...base,
        kind: 'IN_TRADE',
        asIf,
        ...g,
        fillConvention: FILL_CONVENTION,
        // A HOLD rides the levels in force at the look; later looks' MOVE_SL / MOVE_TARGET are graded on their own rows.
        ...(asIf === 'HOLD' ? { ignoresLaterManagement: true } : {}),
        netPnl: g.planPnl,
        positionKey: pos.key,
        contract: { exchange: pos.exchange, token: pos.token, tradingsymbol: pos.tradingsymbol },
        qty: pos.qty,
        side,
        valueFactor,
        trackerId,
        legacyRealisedPnl: realised,
      },
    };
  }

  // ---- reads ----

  private barsOf(ctx: DayCtx, exchange: string, token: string): Promise<Bar15[]> {
    return cached(ctx.bars, `${exchange}:${token}`, () => this.repo.closed15mBars(exchange, token, ctx.dayStart, ctx.dayEnd));
  }

  private async legsOf(planId: string): Promise<LegRow[]> {
    const rows = await this.prisma.tradePlanLeg.findMany({ where: { planId }, orderBy: { at: 'asc' } });
    return rows as unknown as LegRow[];
  }

  /** The legacy trade: the position's live tracker (a paper-only position has none). */
  private async legacyOf(pos: Position, plan: TradePlanRow): Promise<{ legacy: LegacyOutcome | null; trackerId: string | null; realised: number | null }> {
    if (pos.paperOnly) return { legacy: null, trackerId: null, realised: null };
    const trackerId = pos.trackerId ?? plan.trackerId;
    if (!trackerId) return { legacy: null, trackerId: null, realised: null };
    const t = await this.prisma.tradeTracker.findUnique({ where: { id: trackerId }, select: { id: true, exitTime: true, exitPrice: true, pnl: true, status: true } });
    if (!t) return { legacy: null, trackerId, realised: null };
    const exitAt = (t.exitTime as Date | null) ?? null;
    return { legacy: { exitAt, exitPrice: num(t.exitPrice), pnl: num(t.pnl) }, trackerId, realised: num(t.pnl) };
  }

  /** M0 gate_block_grades rows of these decisions (any source), by ref_id. */
  private async m0Rows(ids: string[]): Promise<Map<string, M0Row>> {
    const out = new Map<string, M0Row>();
    if (!ids.length) return out;
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT "ref_id", "source", "move_60m_n15", "move_close_n15", "graded_at" FROM "gate_block_grades"
      WHERE "ref_id" = ANY(${ids}::text[])`;
    for (const r of rows) {
      const id = String(r.ref_id);
      const row: M0Row = { source: String(r.source), move60mN15: num(r.move_60m_n15), moveCloseN15: num(r.move_close_n15), gradedAt: (r.graded_at as Date | null) ?? null };
      // Prefer a graded row when a decision has more than one source.
      if (!out.has(id) || (!out.get(id)!.gradedAt && row.gradedAt)) out.set(id, row);
    }
    return out;
  }

  /** Readiness input: shadow / paper graded decisions of the last PROMOTION_LOOKBACK_DAYS, with their plan's setup. */
  private async promotionInput(now: Date): Promise<PromotionInput> {
    const since = new Date(now.getTime() - PROMOTION_LOOKBACK_DAYS * DAY_MS);
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT d."at", d."grade", p."setup", d."plan_id" FROM "trade_plan_decisions" d
      JOIN "trade_plans" p ON p."id" = d."plan_id"
      WHERE d."graded_at" IS NOT NULL AND d."mode" IN ('shadow', 'paper') AND d."at" >= ${since}`;
    const decisions: PromotionInput['decisions'] = [];
    const managed: PositionGradeRow[] = [];
    for (const r of rows) {
      const g = obj(r.grade);
      if (g.status !== 'GRADED') continue;
      const setup = String(r.setup) as SetupType;
      const action = String(g.action) as PlanDecisionAction;
      const inTrade = g.kind === 'IN_TRADE' && action !== 'NO_LOOK';
      const applied = g.applied === true;
      const tookPosition = g.kind === 'WAIT' && action === 'RE_ENTER' && applied;
      // B8: a refused (not applied) decision is reported, never counted toward the 20 or a position's rupees.
      decisions.push({ setup, ymd: istYmdOf(r.at as Date), counts: inTrade || tookPosition, applied });
      const exit = obj(g.planExit);
      if (g.kind === 'IN_TRADE' && typeof g.positionKey === 'string' && fin(num(g.refBarTs)) && fin(num(exit.ts))) {
        managed.push({
          setup,
          positionKey: g.positionKey,
          action,
          refBarTs: num(g.refBarTs) as number,
          refPrice: num(g.refPrice) ?? 0,
          planExitTs: num(exit.ts) as number,
          planPnl: num(g.planPnl) ?? 0,
          qty: num(g.qty) ?? 0,
          side: g.side === 'SHORT' ? 'SHORT' : 'LONG',
          valueFactor: num(g.valueFactor) ?? 1,
          legacyPnl: num(g.legacyPnl),
          applied,
        });
      }
    }
    return { decisions, positions: positionOutcomes(managed) };
  }

  /** Decisions still ungraded from before the catch-up window (no longer retried). */
  private async staleUngraded(before: Date): Promise<{ n: number; oldest: Date | null }> {
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT count(*)::int AS "n", min("at") AS "oldest" FROM "trade_plan_decisions"
      WHERE "graded_at" IS NULL AND "at" < ${before}`;
    const r = rows[0] ?? {};
    return { n: num(r.n) ?? 0, oldest: (r.oldest as Date | null) ?? null };
  }

  private now(): Date {
    return this.nowFn ? this.nowFn() : new Date();
  }
}

function cached<T>(m: Map<string, Promise<T>>, key: string, f: () => Promise<T>): Promise<T> {
  let p = m.get(key);
  if (!p) {
    p = f();
    m.set(key, p);
  }
  return p;
}

interface Position {
  /** planId:token:open ms of the oldest open leg. */
  key: string;
  exchange: string;
  token: string;
  tradingsymbol: string;
  qty: number;
  lots: number;
  trackerId: string | null;
  paperOnly: boolean;
}

/** The plan's open lot-holding legs at `at` (one contract: the oldest open leg's). null = flat. */
function positionAt(legs: LegRow[], at: Date): Position | null {
  const t = at.getTime();
  const open = legs.filter((l) => ENTRY_SIDE.has(l.kind) && new Date(l.at).getTime() <= t && (!l.closedAt || new Date(l.closedAt).getTime() > t));
  if (!open.length) return null;
  const first = open[0];
  const same = open.filter((l) => l.exchange === first.exchange && l.token === first.token);
  return {
    key: `${first.planId}:${first.token}:${new Date(first.at).getTime()}`,
    exchange: first.exchange,
    token: first.token,
    tradingsymbol: first.tradingsymbol,
    qty: same.reduce((s, l) => s + Number(l.qty), 0),
    lots: same.reduce((s, l) => s + Number(l.lots), 0),
    trackerId: same.find((l) => l.trackerId)?.trackerId ?? null,
    paperOnly: same.every((l) => l.mode === 'PAPER'),
  };
}

/** SL / targets in force just before `at`, from the SL_MOVED / TARGET_MOVED ledger (events newest first). */
function levelsAt(events: PlanEventRow[], at: Date, plan: TradePlanRow): { sl: number | null; targets: number[] } {
  const t = at.getTime();
  const pick = (kind: 'SL_MOVED' | 'TARGET_MOVED'): { found: boolean; value: unknown } => {
    const of = events.filter((e) => e.kind === kind).sort((a, b) => a.at.getTime() - b.at.getTime());
    const before = of.filter((e) => e.at.getTime() < t);
    if (before.length) return { found: true, value: before[before.length - 1].payload.to };
    if (of.length) return { found: true, value: of[0].payload.from };
    return { found: false, value: null };
  };
  const sl = pick('SL_MOVED');
  const tg = pick('TARGET_MOVED');
  const targets = (tg.found ? tg.value : plan.currentTargets) as unknown;
  return {
    sl: sl.found ? num(sl.value) : (plan.currentSl ?? plan.body?.sl?.underlying ?? null),
    targets: Array.isArray(targets) ? targets.map(num).filter((n): n is number => n !== null) : [],
  };
}

/** Read bar of the plan's own next applied EXIT (or BOOK ALL) after this decision, the same day. */
function nextPlanExit(all: PlanDecisionRow[], row: PlanDecisionRow): number | null {
  const later = all
    .filter((d) => d.planId === row.planId && d.id !== row.id && d.applied && d.barTs > row.barTs)
    .filter((d) => d.action === 'EXIT' || (d.action === 'BOOK' && obj((d.payload as Record<string, unknown>).decision).lots === 'ALL'))
    .map((d) => d.barTs);
  return later.length ? Math.min(...later) : null;
}

/** The one owner Telegram of the night. Report only. */
function digest(
  ymd: string,
  days: DayResult[],
  ready: PromotionStatus[],
  stale: { n: number; oldest: Date | null },
  errors: string[],
  cfg: TradePlansConfig,
): string {
  const written = days.flatMap((d) => d.written);
  const ungraded = days.flatMap((d) => d.ungraded);
  const inTrade = written.filter((g) => g.kind === 'IN_TRADE');
  const waits = written.filter((g) => g.kind === 'WAIT');
  const sum = (rows: Array<Record<string, unknown>>, k: string) => rows.reduce((s, g) => s + (num(g[k]) ?? 0), 0);
  const compared = inTrade.filter((g) => fin(g.deltaVsLegacy));
  const count = (rows: Array<Record<string, unknown>>, v: string) => rows.filter((g) => g.verdict === v).length;
  const reasons = new Map<string, number>();
  for (const u of ungraded) reasons.set(u.reason, (reasons.get(u.reason) ?? 0) + 1);
  const cap = written.filter((g) => g.capInsideNoise === true);
  const capTrade = cap.filter((g) => fin(g.deltaVsLegacy));
  const capWaits = cap.filter((g) => g.kind === 'WAIT');

  const lines = [
    `GrW plan grades — through ${ymd} (closed 15m bars, net of charges)`,
    `Graded ${written.length} · still ungraded ${ungraded.length}${reasons.size ? ` (${[...reasons].map(([r, n]) => `${r} ${n}`).join(', ')})` : ''}`,
    ...(stale.n > 0
      ? [`STALE: ${stale.n} decision(s) still ungraded past the ${CATCH_UP_DAYS}-day retry window (oldest ${stale.oldest ? istYmdOf(stale.oldest) : '?'}) — no longer retried`]
      : []),
    `Per decision in a trade: ${inTrade.length} graded (${inTrade.filter((g) => g.applied === true).length} applied, ${inTrade.filter((g) => g.applied !== true).length} refused — graded as proposed, never counted); vs legacy on ${compared.length}: Δ ${rupees(sum(compared, 'deltaVsLegacy'))} (overlapping rides — readiness counts positions)`,
    `Waits / stand-asides / re-entries: ${waits.length} — SAVED ${count(waits, 'SAVED')} / COST ${count(waits, 'COST')} / FLAT ${count(waits, 'FLAT')}`,
    `CAP_INSIDE_NOISE (record-only): ${cap.length} graded — in trade Δ ${rupees(sum(capTrade, 'deltaVsLegacy'))} on ${capTrade.length}; waits SAVED ${count(capWaits, 'SAVED')} / COST ${count(capWaits, 'COST')}`,
    `Paper → live readiness, last ${PROMOTION_LOOKBACK_DAYS} days (needs ${cfg.promoteSessions} sessions AND ${cfg.promoteDecisions} graded position decisions, net > 0, beats legacy — and the owner's OK):`,
    ...(ready.length
      ? ready.map(
          (s) =>
            `  ${s.setup}: ${s.sessions} session(s), ${s.graded} graded (+${s.waits} waits/no-looks; ${s.refused} refused, not counted), ${s.positions} position(s), net ${rupees(s.netPnl)}, Δ legacy ${s.deltaVsLegacy === null ? 'n/a' : rupees(s.deltaVsLegacy)} — ${s.ready ? 'READY (awaiting the owner)' : 'not ready'}`,
        )
      : ['  no graded decisions yet']),
    ...(errors.length ? [`FAILURES ${errors.length}: ${errors.join(' | ').slice(0, 600)}`] : []),
    'Report only — no flag changed.',
  ];
  return lines.join('\n');
}
