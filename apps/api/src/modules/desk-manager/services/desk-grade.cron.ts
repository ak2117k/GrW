import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { contractValueFactor } from '@td/shared';
import { CronLeaseService } from '../../../common/cron-lease/cron-lease.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { BOOT_JOBS_DISABLED, bootJobsEnabled } from '../../../common/utils/boot-jobs';
import type { Bar15m } from '../../ai-setups/domain/setup-watch';
import type { SetupWatchMarket } from '../../ai-setups/services/setup-watch.service';
import { estimateCharges, segmentFor as chargeSegmentFor } from '../../trade-sentinel/charges';
import { rollToSessionBuckets } from '../../exit-discipline/session-bars';
import { normaliseUnderlyingKey, underlyingFromSymbol } from '../domain/packet-blocks';
import { barsWindow, DESK_GRADE_VERSION, gradeDecision, gradeKindOf, type DeskGrade, type GradeDecisionRow, type GradeInput, type GradeTrade } from '../domain/desk-grade';
import type { Proposal } from '../domain/desk.types';

/** 23:45 IST Mon–Fri, after the MCX close. */
export const DESK_GRADE_CRON = '45 23 * * 1-5';
/**
 * The 15m bar reads the grader needs — the setup watch's market (same loader, same refs). Task 8 binds it with
 * `{ provide: DESK_GRADE_MARKET, useExisting: SETUP_WATCH_MARKET }` (or a fake in specs). Never an order.
 */
export const DESK_GRADE_MARKET = Symbol('DESK_GRADE_MARKET');
export type DeskGradeMarket = Pick<SetupWatchMarket, 'underlyingRef' | 'bars15m'>;
export const DESK_GRADE_NOW = Symbol('DESK_GRADE_NOW');

const LEASE_TTL_MS = 30 * 60_000;
/** Ungraded rows created this far back are (re)tried each night. */
export const DESK_GRADE_LOOKBACK_MS = 7 * 86_400_000;
const BATCH = 500;
/** At most this many batches per kind per night (a normal day is about 1,000 decisions). */
const MAX_BATCHES = 20;
/** Prices that cannot be read are asked for again for this long; then the row is graded without them. */
export const BARS_RETRY_MS = 5 * 86_400_000;
/** Rows scored by an older grader (v1 never found its bars) are scored again this far back. */
export const REGRADE_LOOKBACK_MS = 30 * 86_400_000;
const MONEY = ['OPEN', 'EXIT', 'BOOK'];

const istMidnight = (d: Date) => new Date(Math.floor((d.getTime() + 330 * 60_000) / 86_400_000) * 86_400_000 - 330 * 60_000);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const PAPER_PREFIX = 'paper:';
type Row = GradeDecisionRow & { tradeId: string | null; orderRowId: string | null };

export interface DeskGradeRunResult {
  graded: number;
  notReady: number;
  failed: number;
  grades: DeskGrade[];
}

/**
 * Nightly grading of desk-manager decisions (plan 2026-11-26 Task 6; rules in domain/desk-grade.ts).
 * Reads every ungraded decision of the last 7 days (entries and exits first), then the entries and exits an older
 * grader version scored, gathers what its kind needs (the trade / position, the
 * underlying's 15m bars, the run packet's proposal, the guard events), and writes `grade` with a conditional
 * update (`where grade is null`) so a re-run or a second instance never overwrites a grade. A decision not ready
 * yet (trade still open, window not over) stays null and is retried the next night. One summary line per run.
 */
@Injectable()
export class DeskGradeCron {
  private readonly logger = new Logger(DeskGradeCron.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(DESK_GRADE_MARKET) private readonly market: DeskGradeMarket,
    @Optional() private readonly lease?: CronLeaseService,
    @Optional() @Inject(DESK_GRADE_NOW) private readonly nowFn?: () => Date,
  ) {}

  @Cron(DESK_GRADE_CRON, { name: 'desk-manager-grade', timeZone: 'Asia/Kolkata' })
  async onNight(): Promise<void> {
    const now = this.nowFn ? this.nowFn() : new Date();
    try {
      if (!bootJobsEnabled()) return void this.logger.log(BOOT_JOBS_DISABLED);
      const job = () => this.grade(now);
      if (this.lease) await this.lease.runExclusiveFailClosed('desk-manager-grade', LEASE_TTL_MS, job);
      else await job();
    } catch (e) {
      this.logger.warn(`[desk-grade] run failed: ${errText(e)}`);
    }
  }

  /** One grading pass. */
  async grade(now: Date): Promise<DeskGradeRunResult> {
    const out: DeskGradeRunResult = { graded: 0, notReady: 0, failed: 0, grades: [] };
    this.barsCache.clear();
    const since = (ms: number) => ({ gte: new Date(now.getTime() - ms), lte: now });
    const ungraded = { equals: Prisma.AnyNull };
    await this.pass(now, out, { grade: ungraded, action: { in: MONEY }, createdAt: since(DESK_GRADE_LOOKBACK_MS) }, ungraded);
    await this.pass(now, out, { grade: ungraded, action: { notIn: MONEY }, createdAt: since(DESK_GRADE_LOOKBACK_MS) }, ungraded);
    for (let v = 1; v < DESK_GRADE_VERSION; v++) {
      const old = { path: ['version'], equals: v };
      await this.pass(now, out, { grade: old, action: { in: MONEY }, createdAt: since(REGRADE_LOOKBACK_MS) }, old);
    }
    this.barsCache.clear();
    this.logger.log(summaryLine(out));
    return out;
  }

  /** Every row of `where`, oldest first, in batches; a graded row leaves `where`, the others are skipped over. */
  private async pass(now: Date, out: DeskGradeRunResult, where: Prisma.DeskManagerDecisionWhereInput, still: Prisma.JsonNullableFilter): Promise<void> {
    let left = 0;
    for (let n = 0; n < MAX_BATCHES; n++) {
      const rows = (await this.prisma.deskManagerDecision.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: BATCH, skip: left })) as unknown as Row[];
      const before = out.notReady + out.failed;
      await this.gradeRows(rows, now, out, still);
      left += out.notReady + out.failed - before;
      if (rows.length < BATCH) return;
    }
    this.logger.warn(`[desk-grade] stopped after ${MAX_BATCHES} batches: the rest waits for the next night`);
  }

  private async gradeRows(rows: Row[], now: Date, out: DeskGradeRunResult, still: Prisma.JsonNullableFilter): Promise<void> {
    for (const row of rows) {
      try {
        const input = await this.inputFor(row, now);
        const retry = !!input.barsError && now.getTime() - row.createdAt.getTime() < BARS_RETRY_MS;
        const grade = retry ? null : gradeDecision(input);
        if (!grade) {
          out.notReady++;
          continue;
        }
        const res = await this.prisma.deskManagerDecision.updateMany({
          where: { id: row.id, grade: still },
          data: { grade: grade as unknown as Prisma.InputJsonValue },
        });
        if (res.count === 1) {
          out.graded++;
          out.grades.push(grade);
        }
      } catch (e) {
        out.failed++;
        this.logger.warn(`[desk-grade] ${row.action} ${row.id}: ${errText(e)}`);
      }
    }
  }

  private async inputFor(row: Row, now: Date): Promise<GradeInput> {
    const input: GradeInput = { row, now };
    const kind = gradeKindOf(row.action);
    if (kind === 'OPEN') {
      const pending = await this.prisma.deskManagerPendingEntry.findUnique({ where: { decisionId: row.id } });
      input.pendingStatus = pending?.status ?? null;
      input.pendingMode = pending?.mode ?? null;
      const tradeId = row.tradeId ?? pending?.tradeId ?? null;
      const orderRowId = row.orderRowId ?? pending?.orderRowId ?? null;
      let trackerId = row.trackerId;
      if (!trackerId && orderRowId) {
        const order = await this.prisma.signalOrder.findUnique({ where: { id: orderRowId }, select: { trackerId: true } });
        trackerId = order?.trackerId ?? null;
      }
      input.trade = tradeId ? await this.paperTrade(tradeId) : trackerId ? await this.position(trackerId) : null;
      input.underlying = row.underlying;
      input.proposal = await this.proposalFor(row);
    } else if (kind === 'EXIT') {
      input.trade = row.trackerId ? await this.position(row.trackerId) : null;
      input.underlying = row.underlying ?? underlyingFromSymbol(input.trade?.symbol) ?? (await this.underlyingOfTracker(row.trackerId));
    } else if (kind === 'NO_ACTION') {
      input.proposal = await this.proposalFor(row);
      input.underlying = row.underlying ?? input.proposal?.underlying ?? null;
    } else if (kind === 'PAUSE') {
      const minutes = isRec(row.payload) && typeof row.payload.minutes === 'number' ? row.payload.minutes : 0;
      const events = await this.prisma.deskGuardEvent.findMany({
        where: { userId: row.userId, blocked: true, at: { gte: row.createdAt, lt: new Date(row.createdAt.getTime() + minutes * 60_000) } },
        select: { at: true, reasons: true },
      });
      input.guardEvents = events;
    }
    const w = barsWindow(input);
    if (w && input.underlying) {
      const b = await this.barsFor(input.underlying, w.from, new Date(Math.min(w.to.getTime(), now.getTime())));
      input.bars = b.bars;
      input.barsError = b.error;
    }
    return input;
  }

  /** A trade_trackers row (live), or the paper trade behind a `paper:<id>` / bare trade id. */
  private async position(id: string): Promise<GradeTrade | null> {
    if (id.startsWith(PAPER_PREFIX)) return this.paperTrade(id.slice(PAPER_PREFIX.length));
    const t = await this.prisma.tradeTracker.findUnique({ where: { id } });
    if (!t) return this.paperTrade(id);
    let charges: number | null = null;
    if (t.exitPrice !== null && t.exitPrice !== undefined) {
      charges = estimateCharges({
        segment: chargeSegmentFor({ exchange: t.exchange, symbol: t.symbol, kind: t.kind }),
        entryPrice: t.entryPrice,
        exitPrice: t.exitPrice,
        qty: Math.abs(t.qty),
        side: t.qty < 0 ? 'SHORT' : 'LONG',
        valueFactor: contractValueFactor(t.exchange, t.symbol),
      });
    }
    return { id: t.id, status: t.status, symbol: t.symbol, entryAt: t.entryTime, exitAt: t.exitTime, pnl: t.pnl, charges };
  }

  /** A paper trade: pnl is gross by design, `fees` holds its entry + exit charges. */
  private async paperTrade(id: string): Promise<GradeTrade | null> {
    const t = await this.prisma.trade.findUnique({
      where: { id },
      select: { id: true, status: true, pnl: true, fees: true, entryTime: true, exitTime: true, instrument: { select: { symbol: true } } },
    });
    if (!t) return null;
    return { id: t.id, status: t.status, symbol: t.instrument?.symbol ?? null, entryAt: t.entryTime, exitAt: t.exitTime, pnl: t.pnl, charges: t.fees ?? 0 };
  }

  /** The underlying another decision on the same tracker named (the OPEN carries it). */
  private async underlyingOfTracker(trackerId: string | null): Promise<string | null> {
    if (!trackerId) return null;
    const d = await this.prisma.deskManagerDecision.findFirst({
      where: { trackerId, underlying: { not: null } },
      orderBy: { createdAt: 'asc' },
      select: { underlying: true },
    });
    return d?.underlying ?? null;
  }

  /** NO_ACTION: the proposal it names (`proposalRef` in the payload), read from its run's packet. */
  private async proposalFor(row: GradeDecisionRow): Promise<Proposal | null> {
    const ref = isRec(row.payload) && typeof row.payload.proposalRef === 'string' ? row.payload.proposalRef : null;
    if (!ref) return null;
    const run = await this.prisma.deskManagerRun.findUnique({ where: { id: row.runId }, select: { packet: true } });
    const block = isRec(run?.packet) ? run!.packet.proposals : null;
    const list: unknown[] = isRec(block) && block.status === 'present' && Array.isArray(block.value) ? (block.value as unknown[]) : [];
    const p = list.find((x) => isRec(x) && x.ref === ref);
    return (p as Proposal | undefined) ?? null;
  }

  private async barsFor(underlying: string, from: Date, to: Date): Promise<{ bars: Bar15m[] | null; error: string | null }> {
    // Levels are on the parent's price (a mini tracks it), and many decisions share one underlying and day.
    const u = normaliseUnderlyingKey(underlying) ?? underlying;
    // So whole IST days are read, once each.
    const d0 = istMidnight(from);
    const d1 = new Date(istMidnight(to).getTime() + 86_400_000);
    const key = `${u}|${d0.getTime()}|${d1.getTime()}`;
    let hit = this.barsCache.get(key);
    if (!hit) this.barsCache.set(key, (hit = this.readBars(u, d0, d1)));
    return hit;
  }

  private readonly barsCache = new Map<string, Promise<{ bars: Bar15m[] | null; error: string | null }>>();

  /** Our own recorded prices first (the broker refuses most history requests), the broker's history when we have none. */
  private async readBars(u: string, from: Date, to: Date): Promise<{ bars: Bar15m[] | null; error: string | null }> {
    try {
      const ref = await this.market.underlyingRef(u, from);
      if (!ref) return { bars: null, error: `no priced line for ${u} in the instrument master` };
      const own = await this.recorded(ref, from, to).catch((e) => {
        this.logger.warn(`[desk-grade] recorded prices of ${u}: ${errText(e)}`);
        return [] as Bar15m[];
      });
      if (own.length > 0) return { bars: own, error: null };
      return { bars: await this.market.bars15m(ref, from, to), error: null };
    } catch (e) {
      return { bars: null, error: errText(e) };
    }
  }

  private async recorded(ref: { exchange: string; token: string }, from: Date, to: Date): Promise<Bar15m[]> {
    const rows = await this.prisma.$queryRaw<Array<{ ts: Date; open: number; high: number; low: number; close: number }>>`
      SELECT ts, open, high, low, close FROM candles_1m
      WHERE exchange = ${ref.exchange} AND token = ${ref.token} AND ts >= ${from} AND ts < ${to} ORDER BY ts`;
    const ones = rows.map((r) => ({ ts: new Date(r.ts).getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close) }));
    return rollToSessionBuckets(ones, ref.exchange, 15).map((b) => ({ ts: b.ts, open: b.open, high: b.high, low: b.low, close: b.close }));
  }
}

/** One line per run: counts by kind, OPEN net ₹ and hits, EXIT points saved. */
export function summaryLine(r: DeskGradeRunResult): string {
  const by = (k: string) => r.grades.filter((g) => g.kind === k);
  // Paper news-lead OPENs are their own bucket, never the manager's OPEN line.
  const opens = by('OPEN').filter((g) => g.bucket !== 'paper-news');
  const news = by('OPEN').filter((g) => g.bucket === 'paper-news');
  const newsNet = news.reduce((a, g) => a + (g.netPnl ?? 0), 0);
  const net = opens.reduce((a, g) => a + (g.netPnl ?? 0), 0);
  const exits = by('EXIT');
  const saved = exits.reduce((a, g) => a + (g.vsHold60 ?? 0), 0);
  const hits = (k: string) => opens.filter((g) => g.hit === k).length;
  return (
    `[desk-grade] graded ${r.graded} (OPEN ${opens.length}: net ₹${Math.round(net * 100) / 100}, ${hits('TARGET')} target / ${hits('STOP')} stop; ` +
    `EXIT ${exits.length}: ${Math.round(saved * 100) / 100} pts saved vs hold 60; NO_ACTION ${by('NO_ACTION').length}; PAUSE ${by('PAUSE').length}; OTHER ${by('OTHER').length}); ` +
    (news.length > 0 ? `paper-news OPEN ${news.length}: net ₹${Math.round(newsNet * 100) / 100}; ` : '') +
    `not ready ${r.notReady}; failed ${r.failed}`
  );
}
