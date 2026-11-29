import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import type { SessionClock } from '../../market-hub/session-clock';
import { MCX_UNDERLYINGS } from '../../news-events/keys';
import { liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import { NEWS_KINDS, type NewsEngineMode, type NewsThreadRow, type NewsThreadViewRow, type ThreadView } from '../domain/news-engine.types';
import { NEWS_ENGINE_MODE } from '../news-engine.tokens';
import { NewsEngineRepository } from '../repositories/news-engine.repository';
import { PromotionService } from './promotion';

/**
 * Grading of news thread views at their horizon end (news engine Task 6, spec §5).
 *
 * When a view's underlying is graded (all calendar math through the SessionClock — weekends, NSE/BSE holidays and
 * MCX's own calendar):
 *  - hold = max(view horizonEnd, and for an event-linked thread: event + settle window, thread horizonEnd). Settle
 *    (plan Global Constraints): rbi_mpc / fomc / budget / results +1 trading day; cpi / nfp / eia +2 h; any other
 *    linked kind +1 trading day. "+1 trading day" = the same IST clock time on the underlying exchange's next trading
 *    day, clamped into that day's session; an all-day row settles at that day's close. "+2 h" landing outside the
 *    session moves to the close of the first 15 m bar of the next session. Never graded before event + settle.
 *  - reference = close of the first 15 m bar that closes after the view was made (the standard graded trade's
 *    entry); gradeAt = max(hold, the close of the 15 m bar after the reference), so a horizon over a weekend/holiday
 *    still sees at least one session bar. The price at gradeAt is the last 15 m close at or before it.
 *  - graded only GRADE_DATA_LAG_MS after gradeAt (the bar must be stored).
 *
 * Revision policy (controller ruling): only the revision in force at the underlying's gradeAt is graded — the
 * newest revision of the thread (same backfilled flag) made at or before gradeAt that calls that underlying. Older
 * ones are closed with markGradesComplete(viewId, 'superseded'); an entry whose horizonEnd will not parse is closed
 * 'bad-horizon' (logged); one whose prices / ATR are still missing GRADE_NO_DATA_GIVEUP_MS after gradeAt is closed
 * 'no-data' (logged). No view stays incomplete forever.
 *
 * Grade: move = (close@gradeAt − close@reference) / DAILY ATR14 from the sessions before the story's IST day
 * (thread.firstSeen; the same yardstick as MarketCheckService, so the view's moveAtr and the grade's agree). The
 * ±0.3 band is in daily ATRs. graded_at = when the row is written (never the horizon end: history/backfill leak
 * safety); horizon_end = the gradeAt instant actually measured. |move| ≤ 0.3 ATR → in band,
 * directionHit null; else hit = the move's sign matches the call. Trade P&L = the linked NEWS_LEAD paper trade's
 * pnl − fees once it is closed (refreshed on later ticks while it is open).
 */

export const GRADE_BAND_ATR = 0.3;
export const BAR_MS = 15 * 60_000;
export const GRADE_DATA_LAG_MS = 20 * 60_000;
export const GRADE_NO_DATA_GIVEUP_MS = 5 * 86_400_000;
/** How far back a graded-but-unpriced paper trade is refreshed. */
export const TRADE_REFRESH_DAYS = 21;

const IST_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export const NEWS_GRADE_MARKET = 'NEWS_GRADE_MARKET';
export const NEWS_GRADE_SOURCES = 'NEWS_GRADE_SOURCES';
export const NEWS_GRADE_CLOCK = 'NEWS_GRADE_CLOCK';

/** Prices for grading. Wired by Task 10 to a source holding ≥ 21 days of 15 m bars and daily bars. */
export interface GradeMarket {
  /** Close of the last 15 m bar of `underlying` that closed at or before `at` (across closed sessions); null = unknown. */
  close15mAt(underlying: string, at: Date): Promise<number | null>;
  /** Daily ATR14 from the sessions strictly before `before` (the grader passes IST midnight of the story's day); null = unknown. */
  dailyAtr(underlying: string, before: Date): Promise<number | null>;
}

export interface GradeEvent {
  kind: string;
  startsAt: Date;
  allDay: boolean;
}

export interface NewsLeadTrade {
  id: string;
  /** pnl − fees; null while open. */
  netPnl: number | null;
  closed: boolean;
}

/** Read-only lookups outside the news-engine tables (market_events, trades). */
export interface GradeSources {
  eventById(id: string): Promise<GradeEvent | null>;
  /** The NEWS_LEAD paper trade(s) of the thread on this underlying opened in (from, to]; combined. */
  newsLeadTrade(threadId: string, underlying: string, from: Date, to: Date): Promise<NewsLeadTrade | null>;
  tradeById(id: string): Promise<NewsLeadTrade | null>;
}

// ─── Pure calendar / grade helpers ──────────────────────────────────────────────────────────────────────────

const MCX = new Set(MCX_UNDERLYINGS.map((u) => u.toUpperCase()));

/** The exchange whose calendar an underlying follows: index map (NSE/BSE), MCX list, else NSE (stocks). */
export function exchangeOfUnderlying(underlying: string): 'NSE' | 'BSE' | 'MCX' {
  const u = underlying.trim().toUpperCase();
  const idx = INDEX_UNDERLYINGS[u];
  if (idx) return idx.exchange.toUpperCase() === 'BSE' ? 'BSE' : 'NSE';
  if (u === 'SENSEX50') return 'BSE';
  if (MCX.has(u)) return 'MCX';
  return 'NSE';
}

/** UTC instant of IST midnight `plusDays` after `at`'s IST date. */
function istMidnight(at: number, plusDays = 0): number {
  const d = new Date(at + IST_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + plusDays) - IST_MS;
}

/** The session [open, close] instants of the IST date of `midnight`, or null when the exchange is shut that day. */
function sessionOn(clock: SessionClock, exchange: string, midnight: number): { open: number; close: number } | null {
  const w = clock.tradingWindow(exchange, new Date(midnight + 60_000));
  return w ? { open: midnight + w.openMin * 60_000, close: midnight + w.closeMin * 60_000 } : null;
}

/** Close of the first 15 m bar (aligned to the session open; the last bar ends at the close) that closes strictly after `at`. */
export function nextBarCloseAfter(clock: SessionClock, exchange: string, at: Date): Date | null {
  const t = at.getTime();
  for (let d = 0; d <= 14; d++) {
    const s = sessionOn(clock, exchange, istMidnight(t, d));
    if (!s || s.close <= t) continue;
    if (t < s.open) return new Date(Math.min(s.open + BAR_MS, s.close));
    const k = Math.floor((t - s.open) / BAR_MS) + 1;
    return new Date(Math.min(s.open + k * BAR_MS, s.close));
  }
  return null;
}

const HOUR_SETTLE = /cpi|nfp|eia/i;

/** Event + settle window on the underlying exchange's calendar (see the header). null = calendar gap (≥ 14 days). */
export function settleEndFor(clock: SessionClock, exchange: string, event: GradeEvent): Date | null {
  const start = event.startsAt.getTime();
  if (HOUR_SETTLE.test(event.kind)) {
    const t = new Date(start + 2 * HOUR_MS);
    return clock.isOpen(exchange, t) ? t : nextBarCloseAfter(clock, exchange, t);
  }
  const eventMidnight = istMidnight(start);
  const minuteOfDay = start - eventMidnight;
  for (let d = 1; d <= 15; d++) {
    const mid = istMidnight(start, d);
    const s = sessionOn(clock, exchange, mid);
    if (!s) continue;
    if (event.allDay) return new Date(s.close);
    const same = mid + minuteOfDay;
    return new Date(Math.min(Math.max(same, s.open + BAR_MS), s.close));
  }
  return null;
}

export interface GradeMove {
  moveAtr: number;
  inBand: boolean;
  directionHit: boolean | null;
}

export function gradeMove(direction: 'UP' | 'DOWN', p0: number, p1: number, atr: number): GradeMove {
  const moveAtr = Math.round(((p1 - p0) / atr) * 1000) / 1000;
  const inBand = Math.abs(moveAtr) <= GRADE_BAND_ATR;
  return { moveAtr, inBand, directionHit: inBand ? null : (moveAtr > 0) === (direction === 'UP') };
}

// ─── Service ────────────────────────────────────────────────────────────────────────────────────────────────

export interface GradeTickResult {
  skipped?: 'off' | 'busy';
  graded: number;
  held: number;
  closed: number;
  errors: number;
  tradesRefreshed: number;
}

type Outcome = { kind: 'graded' } | { kind: 'held' } | { kind: 'close'; reason: string };

/** Token NEWS_GRADER. Cron every 15 min (`news-engine-grade`); Task 10 mounts it only when NEWS_ENGINE ≠ off. */
@Injectable()
export class GraderService {
  private readonly logger = new Logger(GraderService.name);
  private readonly clock: SessionClock;
  private running = false;

  constructor(
    private readonly repo: NewsEngineRepository,
    @Inject(NEWS_ENGINE_MODE) private readonly mode: NewsEngineMode,
    @Inject(NEWS_GRADE_MARKET) private readonly market: GradeMarket,
    @Inject(NEWS_GRADE_SOURCES) private readonly sources: GradeSources,
    private readonly promotion: PromotionService,
    @Optional() @Inject(NEWS_GRADE_CLOCK) clock?: SessionClock,
  ) {
    this.clock = clock ?? liveSessionClock();
  }

  @Cron('0 */15 * * * *', { name: 'news-engine-grade', timeZone: 'Asia/Kolkata' })
  async cron(): Promise<void> {
    try {
      const r = await this.tick(new Date());
      if (r.graded || r.closed || r.errors) this.logger.log(`[news-engine] grade tick: ${JSON.stringify(r)}`);
    } catch (err) {
      this.logger.error(`[news-engine] grade tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async tick(now: Date = new Date()): Promise<GradeTickResult> {
    const res: GradeTickResult = { graded: 0, held: 0, closed: 0, errors: 0, tradesRefreshed: 0 };
    if (this.mode === 'off') return { ...res, skipped: 'off' };
    if (this.running) return { ...res, skipped: 'busy' };
    this.running = true;
    try {
      const threads = new Map<string, Promise<NewsThreadRow | null>>();
      const revisions = new Map<string, Promise<NewsThreadViewRow[]>>();
      const events = new Map<string, Promise<GradeEvent | null>>();
      const memo = <T>(m: Map<string, Promise<T>>, k: string, f: () => Promise<T>) => {
        if (!m.has(k)) m.set(k, f());
        return m.get(k) as Promise<T>;
      };
      const ctx = {
        thread: (id: string) => memo(threads, id, () => this.repo.getThread(id)),
        revisions: (id: string) => memo(revisions, id, () => this.repo.viewsOf(id)),
        event: (id: string) => memo(events, id, () => this.sources.eventById(id).catch(() => null)),
      };
      for (const { view, due } of await this.repo.viewsDue(now)) {
        try {
          const r = await this.gradeView(view, due, now, ctx);
          res.graded += r.graded;
          res.held += r.held;
          res.closed += r.closed ? 1 : 0;
        } catch (err) {
          res.errors++;
          this.logger.warn(`[news-engine] grading view ${view.id} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      res.tradesRefreshed = await this.refreshTradePnl(now).catch(() => 0);
      for (const kind of NEWS_KINDS) {
        await this.promotion.evaluate(kind, now).catch((err) => {
          res.errors++;
          this.logger.warn(`[news-engine] promotion of ${kind} failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      return res;
    } finally {
      this.running = false;
    }
  }

  private async gradeView(
    view: NewsThreadViewRow,
    due: ThreadView[],
    now: Date,
    ctx: {
      thread: (id: string) => Promise<NewsThreadRow | null>;
      revisions: (id: string) => Promise<NewsThreadViewRow[]>;
      event: (id: string) => Promise<GradeEvent | null>;
    },
  ): Promise<{ graded: number; held: number; closed: boolean }> {
    const thread = await ctx.thread(view.threadId);
    if (!thread) {
      await this.repo.markGradesComplete(view.id, 'no-thread');
      return { graded: 0, held: 0, closed: true };
    }
    const bad = view.views.filter((v) => !Number.isFinite(Date.parse(v.horizonEnd)));
    for (const b of bad) this.logger.warn(`[news-engine] view ${view.id} ${b.underlying}: unparseable horizonEnd ${JSON.stringify(b.horizonEnd)}`);
    const notYet = view.views.filter((v) => Date.parse(v.horizonEnd) > now.getTime());
    const event = thread.eventId ? await ctx.event(thread.eventId) : null;

    const outcomes: Outcome[] = [];
    for (const tv of due) outcomes.push(await this.gradeOne(view, tv, thread, event, now, ctx));

    const graded = outcomes.filter((o) => o.kind === 'graded').length;
    const held = outcomes.filter((o) => o.kind === 'held').length;
    const reasons = [...new Set([...outcomes.flatMap((o) => (o.kind === 'close' ? [o.reason] : [])), ...(bad.length ? ['bad-horizon'] : [])])];
    // Close only when nothing of this view can still be graded later.
    if (notYet.length === 0 && held === 0 && reasons.length > 0) {
      await this.repo.markGradesComplete(view.id, reasons.join(','));
      return { graded, held, closed: true };
    }
    return { graded, held, closed: false };
  }

  private async gradeOne(
    view: NewsThreadViewRow,
    tv: ThreadView,
    thread: NewsThreadRow,
    event: GradeEvent | null,
    now: Date,
    ctx: { revisions: (id: string) => Promise<NewsThreadViewRow[]> },
  ): Promise<Outcome> {
    const ex = exchangeOfUnderlying(tv.underlying);
    const holds = [Date.parse(tv.horizonEnd)];
    if (thread.eventId) {
      if (thread.horizonEnd) holds.push(thread.horizonEnd.getTime());
      if (event) {
        const settle = settleEndFor(this.clock, ex, event);
        if (!settle) return { kind: 'held' };
        holds.push(settle.getTime());
      }
    }
    const reference = nextBarCloseAfter(this.clock, ex, view.madeAt);
    if (!reference) return { kind: 'held' };
    const afterRef = nextBarCloseAfter(this.clock, ex, reference);
    if (!afterRef) return { kind: 'held' };
    const gradeAt = new Date(Math.max(...holds, afterRef.getTime()));
    if (now.getTime() < gradeAt.getTime() + GRADE_DATA_LAG_MS) return { kind: 'held' };

    // The revision in force at gradeAt for this underlying.
    const revs = (await ctx.revisions(view.threadId)).filter(
      (r) => r.backfilled === view.backfilled && r.madeAt.getTime() <= gradeAt.getTime() && r.views.some((x) => x.underlying === tv.underlying),
    );
    const inForce = revs.reduce<NewsThreadViewRow | null>((a, r) => (!a || r.revision > a.revision ? r : a), null);
    if (inForce && inForce.id !== view.id) return { kind: 'close', reason: 'superseded' };

    const [p0, p1, atr] = await Promise.all([
      this.market.close15mAt(tv.underlying, reference).catch(() => null),
      this.market.close15mAt(tv.underlying, gradeAt).catch(() => null),
      this.market.dailyAtr(tv.underlying, new Date(istMidnight(thread.firstSeen.getTime()))).catch(() => null),
    ]);
    const ok = (x: number | null): x is number => x !== null && Number.isFinite(x) && x > 0;
    if (!ok(p0) || !ok(p1) || !ok(atr)) {
      if (now.getTime() > gradeAt.getTime() + GRADE_NO_DATA_GIVEUP_MS) {
        this.logger.warn(`[news-engine] view ${view.id} ${tv.underlying}: no price/ATR (p0=${p0}, p1=${p1}, atr=${atr}) 5 days after ${gradeAt.toISOString()}: closed no-data`);
        return { kind: 'close', reason: 'no-data' };
      }
      return { kind: 'held' };
    }
    const move = gradeMove(tv.direction, p0, p1, atr);
    const trade = await this.sources.newsLeadTrade(thread.id, tv.underlying, view.madeAt, gradeAt).catch(() => null);
    await this.repo.createGrade({
      viewId: view.id,
      underlying: tv.underlying,
      kind: thread.kind,
      direction: tv.direction,
      probability: tv.probability,
      gradedAt: now,
      horizonEnd: gradeAt,
      directionHit: move.directionHit,
      moveAtr: move.moveAtr,
      inBand: move.inBand,
      tradePnl: trade?.closed ? trade.netPnl : null,
      paperTradeId: trade?.id ?? null,
      backfilled: view.backfilled,
    });
    return { kind: 'graded' };
  }

  /** Grades whose NEWS_LEAD paper trade was still open when graded: fill the P&L once it closes. */
  private async refreshTradePnl(now: Date): Promise<number> {
    const since = new Date(now.getTime() - TRADE_REFRESH_DAYS * DAY_MS);
    const pending = (await this.repo.listGrades({ since, backfilled: false })).filter((g) => g.paperTradeId && g.tradePnl === null);
    let n = 0;
    for (const g of pending) {
      const t = await this.sources.tradeById(g.paperTradeId as string).catch(() => null);
      if (t?.closed && t.netPnl !== null) {
        await this.repo.updateGrade(g.id, { tradePnl: t.netPnl });
        n++;
      }
    }
    return n;
  }
}

// ─── Prisma-backed sources (read-only: market_events, trades) ───────────────────────────────────────────────

const NEWS_LEAD_STRATEGY = 'NEWS_LEAD';

function combine(rows: Array<{ id: string; pnl: number | null; fees: number | null; status: string }>): NewsLeadTrade | null {
  if (!rows.length) return null;
  const closed = rows.every((r) => r.status === 'CLOSED' && r.pnl !== null);
  const net = rows.reduce((a, r) => a + Number(r.pnl ?? 0) - Number(r.fees ?? 0), 0);
  return { id: rows[0].id, netPnl: closed ? Math.round(net * 100) / 100 : null, closed };
}

/** Default GradeSources (token NEWS_GRADE_SOURCES). Reads only; never writes outside the news-engine tables. */
@Injectable()
export class PrismaGradeSources implements GradeSources {
  constructor(private readonly prisma: PrismaService) {}

  async eventById(id: string): Promise<GradeEvent | null> {
    const r = await this.prisma.marketEvent.findUnique({ where: { id }, select: { kind: true, startsAt: true, allDay: true } });
    return r ? { kind: r.kind, startsAt: r.startsAt, allDay: r.allDay } : null;
  }

  async newsLeadTrade(threadId: string, underlying: string, from: Date, to: Date): Promise<NewsLeadTrade | null> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; pnl: number | null; fees: number | null; status: string }>>(Prisma.sql`
      SELECT t.id, t.pnl, t.fees, t.status
        FROM trades t JOIN instruments i ON i.id = t."instrumentId"
       WHERE t.strategy = ${NEWS_LEAD_STRATEGY} AND t."isPaperTrade" = true
         AND ${`thread:${threadId}`} = ANY(t."entryTags")
         AND upper(i.name) = ${underlying.toUpperCase()}
         AND t."createdAt" > ${from} AND t."createdAt" <= ${to}
       ORDER BY t."createdAt" ASC
       LIMIT 20`);
    return combine(rows);
  }

  async tradeById(id: string): Promise<NewsLeadTrade | null> {
    const r = await this.prisma.trade.findUnique({ where: { id }, select: { id: true, pnl: true, fees: true, status: true } });
    return r ? combine([r]) : null;
  }
}
