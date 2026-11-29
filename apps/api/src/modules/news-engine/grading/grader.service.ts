import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import type { SessionClock } from '../../market-hub/session-clock';
import { MCX_UNDERLYINGS } from '../../news-events/keys';
import { liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import {
  NEWS_KINDS,
  type NewsEngineMode,
  type NewsThreadRow,
  type NewsThreadViewRow,
  type NewsViewGradeRow,
  type ThreadView,
} from '../domain/news-engine.types';
import { settleEndOf } from '../domain/settle';
import { NEWS_ENGINE_MODE } from '../news-engine.tokens';
import { NewsEngineRepository } from '../repositories/news-engine.repository';
import { PromotionService, tradeIds } from './promotion';

/**
 * Grading of news thread views at their horizon end (news engine Task 6, spec §5).
 *
 * When an underlying of a view is graded (all calendar math through the SessionClock of the underlying's exchange —
 * weekends, NSE/BSE holidays, MCX's own calendar):
 *  - hold = max(view horizonEnd, and for an event-linked thread: event + settle window and thread.horizonEnd).
 *    Settle = the shared settleEndOf (domain/settle.ts) on the underlying's exchange: cpi / nfp / eia +2 h (else the
 *    next session's close); every other kind the close of the next trading session after the event (MPC Fri 10:00
 *    → Mon 15:30 IST). Never graded before event + settle. An event-linked thread whose event cannot be read is held, and
 *    closed 'no-event' 5 days after the horizon.
 *  - reference = close of the first 15 m bar that closes after the view was made (the standard graded trade's
 *    entry); never a bar that ended before the view. gradeAt = max(hold, the close of the bar after the reference),
 *    so a horizon over a weekend/holiday still sees a session bar. Graded GRADE_DATA_LAG_MS after gradeAt.
 *
 * Revision in force (controller ruling, round 2), per underlying, same backfilled flag:
 *  - event-linked thread: the newest revision made BEFORE the event starts; a revision made at/after the event start
 *    is closed 'post-event' (it could see the outcome);
 *  - other threads: the newest revision made at least one trading session (the exchange's session length, counted
 *    in session time) before gradeAt; when none is that old, the newest one made before gradeAt.
 *  Older (or too-young) revisions are closed 'superseded' as soon as that is certain — before their own hold ends —
 *  and a held view's due time is pushed to when it can next be graded (repo.deferView), so held views do not fill
 *  the viewsDue page. No view stays open forever: 'bad-horizon' (unparseable horizonEnd), 'no-data' (prices / ATR
 *  missing 5 days after gradeAt), 'calendar-gap' (no session found, 10 days after the horizon), 'no-event',
 *  'no-thread'.
 *
 * Grade: move = (close@gradeAt − close@reference) / DAILY ATR14 from the sessions before the story's IST day
 * (thread.firstSeen; the same yardstick as MarketCheckService). The ±0.3 band is in daily ATRs: |move| ≤ 0.3 → in
 * band, directionHit null; else hit = the move's sign matches the call. graded_at = when the row is written (never
 * the horizon end: history/backfill leak safety); horizon_end = the gradeAt instant measured.
 *
 * Trade P&L: every NEWS_LEAD paper trade of the thread on that underlying, over the whole thread (from firstSeen, or
 * from the previous grade's gradeAt for the same thread + underlying), each trade attributed to one grade only.
 * paper_trade_id stores every attributed id, comma-joined; trade_pnl = Σ (pnl − fees) once all are closed (filled
 * in on a later tick while any is open).
 */

export const GRADE_BAND_ATR = 0.3;
export const BAR_MS = 15 * 60_000;
export const GRADE_DATA_LAG_MS = 20 * 60_000;
export const GRADE_NO_DATA_GIVEUP_MS = 5 * 86_400_000;
export const GRADE_NO_EVENT_GIVEUP_MS = 5 * 86_400_000;
export const GRADE_CALENDAR_GAP_GIVEUP_MS = 10 * 86_400_000;
/** How far back a graded-but-unpriced paper trade is refreshed. */
export const TRADE_REFRESH_DAYS = 21;
/** Re-check interval for a hold with no known end (missing data / event / calendar). */
const RETRY_MS = 60 * 60_000;

const IST_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;

export const NEWS_GRADE_MARKET = 'NEWS_GRADE_MARKET';
export const NEWS_GRADE_SOURCES = 'NEWS_GRADE_SOURCES';
export const NEWS_GRADE_CLOCK = 'NEWS_GRADE_CLOCK';

/** Prices for grading. Wired by Task 10 to a source holding ≥ 21 days of 15 m bars and daily bars. */
export interface GradeMarket {
  /**
   * Close of the last 15 m bar of `underlying` that closed at or before `at` (across closed sessions); null when
   * unknown or when that bar closed before `notBefore` (a stale bar is never used).
   */
  close15mAt(underlying: string, at: Date, notBefore: Date): Promise<number | null>;
  /** Daily ATR14 from the sessions strictly before `before` (the grader passes IST midnight of the story's day); null = unknown. */
  dailyAtr(underlying: string, before: Date): Promise<number | null>;
}

export interface GradeEvent {
  kind: string;
  startsAt: Date;
  allDay: boolean;
}

export interface NewsLeadTrades {
  ids: string[];
  /** Σ (pnl − fees); null while any is open. */
  netPnl: number | null;
  closed: boolean;
}

/** Read-only lookups outside the news-engine tables (market_events, trades). */
export interface GradeSources {
  eventById(id: string): Promise<GradeEvent | null>;
  /** NEWS_LEAD paper trades of the thread on this underlying opened in (from, to], minus `excludeIds`; null = none. */
  newsLeadTrades(threadId: string, underlying: string, from: Date, to: Date, excludeIds: readonly string[]): Promise<NewsLeadTrades | null>;
  tradesByIds(ids: readonly string[]): Promise<NewsLeadTrades | null>;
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

/**
 * The instant one full trading session before `at`, counted in session time (the length of the latest session at or
 * before `at`). gradeAt Wed 15:30 on NSE → Wed 09:15; Wed 09:45 → Tue 09:45. null when no session within 21 days.
 */
export function oneSessionBefore(clock: SessionClock, exchange: string, at: Date): Date | null {
  const t = at.getTime();
  let remain: number | null = null;
  for (let d = 0; d <= 21; d++) {
    const s = sessionOn(clock, exchange, istMidnight(t, -d));
    if (!s) continue;
    if (remain === null) {
      if (s.open >= t) continue;
      remain = s.close - s.open;
    }
    const end = Math.min(s.close, t);
    if (end <= s.open) continue;
    const avail = end - s.open;
    if (avail >= remain) return new Date(end - remain);
    remain -= avail;
  }
  return null;
}

/** Event + settle window on the underlying exchange's calendar: the shared settleEndOf (domain/settle.ts). */
export function settleEndFor(clock: SessionClock, exchange: string, event: GradeEvent): Date | null {
  return settleEndOf(event.kind, event.startsAt, clock, exchange);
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

const newestOf = (rs: readonly NewsThreadViewRow[]): NewsThreadViewRow | null =>
  rs.reduce<NewsThreadViewRow | null>((a, r) => (!a || r.revision > a.revision ? r : a), null);

// ─── Service ────────────────────────────────────────────────────────────────────────────────────────────────

export interface GradeTickResult {
  skipped?: 'off' | 'busy';
  graded: number;
  held: number;
  closed: number;
  errors: number;
  tradesRefreshed: number;
}

type Outcome = { kind: 'graded' } | { kind: 'held'; until: number } | { kind: 'close'; reason: string };
type EventRead = { event: GradeEvent | null; failed: boolean };

interface TickCtx {
  thread(id: string): Promise<NewsThreadRow | null>;
  revisions(threadId: string): Promise<NewsThreadViewRow[]>;
  event(id: string): Promise<EventRead>;
  grades(viewId: string): Promise<NewsViewGradeRow[]>;
}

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
      const memo = <T>(m: Map<string, Promise<T>>, k: string, f: () => Promise<T>) => {
        if (!m.has(k)) m.set(k, f());
        return m.get(k) as Promise<T>;
      };
      const [threads, revisions, events, grades] = [new Map(), new Map(), new Map(), new Map()];
      const ctx: TickCtx = {
        thread: (id) => memo(threads, id, () => this.repo.getThread(id)),
        revisions: (id) => memo(revisions, id, () => this.repo.viewsOf(id)),
        event: (id) =>
          memo(events, id, () =>
            this.sources.eventById(id).then(
              (event) => ({ event, failed: false }),
              (err) => {
                this.logger.warn(`[news-engine] event ${id} lookup failed: ${err instanceof Error ? err.message : String(err)}`);
                return { event: null, failed: true };
              },
            ),
          ),
        grades: (viewId) => memo(grades, viewId, () => this.repo.gradesOf(viewId)),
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

  private async gradeView(view: NewsThreadViewRow, due: ThreadView[], now: Date, ctx: TickCtx): Promise<{ graded: number; held: number; closed: boolean }> {
    const thread = await ctx.thread(view.threadId);
    if (!thread) {
      await this.repo.markGradesComplete(view.id, 'no-thread');
      return { graded: 0, held: 0, closed: true };
    }
    const bad = view.views.filter((v) => !Number.isFinite(Date.parse(v.horizonEnd)));
    for (const b of bad) this.logger.warn(`[news-engine] view ${view.id} ${b.underlying}: unparseable horizonEnd ${JSON.stringify(b.horizonEnd)}`);
    const notYet = view.views.map((v) => Date.parse(v.horizonEnd)).filter((t) => Number.isFinite(t) && t > now.getTime());

    const outcomes: Outcome[] = [];
    for (const tv of due) outcomes.push(await this.gradeOne(view, tv, thread, now, ctx));

    const graded = outcomes.filter((o) => o.kind === 'graded').length;
    const holds = outcomes.flatMap((o) => (o.kind === 'held' ? [o.until] : []));
    const reasons = [...new Set([...outcomes.flatMap((o) => (o.kind === 'close' ? [o.reason] : [])), ...(bad.length ? ['bad-horizon'] : [])])];
    if (notYet.length === 0 && holds.length === 0 && reasons.length > 0) {
      await this.repo.markGradesComplete(view.id, reasons.join(','));
      return { graded, held: 0, closed: true };
    }
    const next = Math.min(...holds, ...notYet);
    if (Number.isFinite(next) && next > now.getTime()) await this.repo.deferView(view.id, new Date(next));
    return { graded, held: holds.length, closed: false };
  }

  private async gradeOne(view: NewsThreadViewRow, tv: ThreadView, thread: NewsThreadRow, now: Date, ctx: TickCtx): Promise<Outcome> {
    const t = now.getTime();
    const horizon = Date.parse(tv.horizonEnd);
    const retry: Outcome = { kind: 'held', until: t + RETRY_MS };
    const ex = exchangeOfUnderlying(tv.underlying);

    // Event + settle hold.
    const holds = [horizon];
    let event: GradeEvent | null = null;
    if (thread.eventId) {
      const read = await ctx.event(thread.eventId);
      if (!read.event) {
        if (t > horizon + GRADE_NO_EVENT_GIVEUP_MS) {
          this.logger.warn(`[news-engine] view ${view.id} ${tv.underlying}: event ${thread.eventId} ${read.failed ? 'unreadable' : 'missing'} 5 days after the horizon: closed no-event`);
          return { kind: 'close', reason: 'no-event' };
        }
        return retry;
      }
      event = read.event;
      if (thread.horizonEnd) holds.push(thread.horizonEnd.getTime());
      const settle = settleEndFor(this.clock, ex, event);
      if (!settle) return this.calendarGap(view, tv, horizon, t);
      holds.push(settle.getTime());
    }
    const reference = nextBarCloseAfter(this.clock, ex, view.madeAt);
    const afterRef = reference ? nextBarCloseAfter(this.clock, ex, reference) : null;
    if (!reference || !afterRef) return this.calendarGap(view, tv, horizon, t);
    const gradeAt = new Date(Math.max(...holds, afterRef.getTime()));

    // Revision in force (decided before the time hold, so a superseded revision is closed early).
    const revs = (await ctx.revisions(view.threadId)).filter((r) => r.backfilled === view.backfilled && r.views.some((x) => x.underlying === tv.underlying));
    if (event) {
      const start = event.startsAt.getTime();
      if (view.madeAt.getTime() >= start) return { kind: 'close', reason: 'post-event' };
      const newer = revs.some((r) => r.revision > view.revision && r.madeAt.getTime() < start);
      if (newer) return { kind: 'close', reason: 'superseded' };
    } else {
      const cutoff = oneSessionBefore(this.clock, ex, gradeAt);
      const old = cutoff ? revs.filter((r) => r.madeAt.getTime() <= cutoff.getTime()) : [];
      if (old.length) {
        if (newestOf(old)?.id !== view.id) return { kind: 'close', reason: 'superseded' };
      } else if (t >= gradeAt.getTime()) {
        // Fallback: none is a session old — the newest one made before gradeAt (final once gradeAt has passed).
        const inForce = newestOf(revs.filter((r) => r.madeAt.getTime() <= gradeAt.getTime()));
        if (inForce && inForce.id !== view.id) return { kind: 'close', reason: 'superseded' };
      }
    }

    if (t < gradeAt.getTime() + GRADE_DATA_LAG_MS) return { kind: 'held', until: gradeAt.getTime() + GRADE_DATA_LAG_MS };

    const [p0, p1, atr] = await Promise.all([
      this.market.close15mAt(tv.underlying, reference, view.madeAt).catch(() => null),
      this.market.close15mAt(tv.underlying, gradeAt, afterRef).catch(() => null),
      this.market.dailyAtr(tv.underlying, new Date(istMidnight(thread.firstSeen.getTime()))).catch(() => null),
    ]);
    const ok = (x: number | null): x is number => x !== null && Number.isFinite(x) && x > 0;
    if (!ok(p0) || !ok(p1) || !ok(atr)) {
      if (t > gradeAt.getTime() + GRADE_NO_DATA_GIVEUP_MS) {
        this.logger.warn(`[news-engine] view ${view.id} ${tv.underlying}: no price/ATR (p0=${p0}, p1=${p1}, atr=${atr}) 5 days after ${gradeAt.toISOString()}: closed no-data`);
        return { kind: 'close', reason: 'no-data' };
      }
      return retry;
    }
    const move = gradeMove(tv.direction, p0, p1, atr);
    const trades = await this.tradesFor(view, tv.underlying, thread, gradeAt, revs, ctx).catch(() => null);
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
      tradePnl: trades?.closed ? trades.netPnl : null,
      paperTradeId: trades?.ids.length ? trades.ids.join(',') : null,
      backfilled: view.backfilled,
    });
    return { kind: 'graded' };
  }

  private calendarGap(view: NewsThreadViewRow, tv: ThreadView, horizon: number, t: number): Outcome {
    if (t > horizon + GRADE_CALENDAR_GAP_GIVEUP_MS) {
      this.logger.warn(`[news-engine] view ${view.id} ${tv.underlying}: no trading session found for ${exchangeOfUnderlying(tv.underlying)} 10 days after the horizon: closed calendar-gap`);
      return { kind: 'close', reason: 'calendar-gap' };
    }
    return { kind: 'held', until: t + DAY_MS };
  }

  /** The thread's NEWS_LEAD trades on this underlying since the previous grade (or firstSeen), each counted once. */
  private async tradesFor(view: NewsThreadViewRow, underlying: string, thread: NewsThreadRow, gradeAt: Date, revs: NewsThreadViewRow[], ctx: TickCtx): Promise<NewsLeadTrades | null> {
    const others = (await Promise.all(revs.filter((r) => r.id !== view.id).map((r) => ctx.grades(r.id)))).flat().filter((g) => g.underlying === underlying);
    const used = others.flatMap((g) => tradeIds(g.paperTradeId));
    const prev = others.map((g) => g.horizonEnd.getTime()).filter((x) => x < gradeAt.getTime());
    const from = new Date(Math.max(thread.firstSeen.getTime() - 1, ...prev));
    return this.sources.newsLeadTrades(thread.id, underlying, from, gradeAt, used);
  }

  /** Grades whose NEWS_LEAD paper trades were still open when graded: fill the P&L once all are closed. */
  private async refreshTradePnl(now: Date): Promise<number> {
    const since = new Date(now.getTime() - TRADE_REFRESH_DAYS * DAY_MS);
    const pending = (await this.repo.listGrades({ since, backfilled: false })).filter((g) => g.paperTradeId && g.tradePnl === null);
    let n = 0;
    for (const g of pending) {
      const t = await this.sources.tradesByIds(tradeIds(g.paperTradeId)).catch(() => null);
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
type TradeRow = { id: string; pnl: number | null; fees: number | null; status: string };

function combine(rows: readonly TradeRow[]): NewsLeadTrades | null {
  if (!rows.length) return null;
  const closed = rows.every((r) => r.status === 'CLOSED' && r.pnl !== null);
  const net = rows.reduce((a, r) => a + Number(r.pnl ?? 0) - Number(r.fees ?? 0), 0);
  return { ids: rows.map((r) => r.id), netPnl: closed ? Math.round(net * 100) / 100 : null, closed };
}

/** Default GradeSources (token NEWS_GRADE_SOURCES). Reads only; never writes outside the news-engine tables. */
@Injectable()
export class PrismaGradeSources implements GradeSources {
  constructor(private readonly prisma: PrismaService) {}

  async eventById(id: string): Promise<GradeEvent | null> {
    const r = await this.prisma.marketEvent.findUnique({ where: { id }, select: { kind: true, startsAt: true, allDay: true } });
    return r ? { kind: r.kind, startsAt: r.startsAt, allDay: r.allDay } : null;
  }

  async newsLeadTrades(threadId: string, underlying: string, from: Date, to: Date, excludeIds: readonly string[]): Promise<NewsLeadTrades | null> {
    const rows = await this.prisma.$queryRaw<TradeRow[]>(Prisma.sql`
      SELECT t.id, t.pnl, t.fees, t.status
        FROM trades t JOIN instruments i ON i.id = t."instrumentId"
       WHERE t.strategy = ${NEWS_LEAD_STRATEGY} AND t."isPaperTrade" = true
         AND ${`thread:${threadId}`} = ANY(t."entryTags")
         AND upper(i.name) = ${underlying.toUpperCase()}
         AND t."createdAt" > ${from} AND t."createdAt" <= ${to}
       ORDER BY t."createdAt" ASC
       LIMIT 50`);
    const skip = new Set(excludeIds);
    return combine(rows.filter((r) => !skip.has(r.id)));
  }

  async tradesByIds(ids: readonly string[]): Promise<NewsLeadTrades | null> {
    if (!ids.length) return null;
    const rows = await this.prisma.trade.findMany({ where: { id: { in: [...ids] } }, select: { id: true, pnl: true, fees: true, status: true } });
    // A trade that vanished never closes: keep it open rather than count a partial sum.
    return rows.length === ids.length ? combine(rows) : { ids: [...ids], netPnl: null, closed: false };
  }
}
