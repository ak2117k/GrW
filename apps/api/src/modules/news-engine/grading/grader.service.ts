import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { contractValueFactor } from '@td/shared';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import type { SessionClock } from '../../market-hub/session-clock';
import { MCX_UNDERLYINGS } from '../../news-events/keys';
import { estimateCharges, segmentFor as chargeSegmentFor } from '../../trade-sentinel/charges';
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
import { PromotionService, tradeIds, type LiveLeadSource, type LiveLeadTrade } from './promotion';

/**
 * Grading of news thread views at their horizon end (news engine Task 6, spec §5).
 *
 * When an underlying of a view is graded (all calendar math through the SessionClock of the underlying's exchange —
 * weekends, NSE/BSE holidays, MCX's own calendar):
 *  - hold = max(view horizonEnd, and for an event-linked thread: event + settle window and thread.horizonEnd).
 *    Settle = the shared settleEndOf (domain/settle.ts) on the underlying's exchange, with the event row's allDay:
 *    cpi / nfp / eia +2 h (else the next session's close); other kinds the close of the next trading session after
 *    the event (MPC Fri 10:00 → Mon 15:30 IST); an all-day row the close of the session after the event day. Never
 *    graded before event + settle. An event-linked thread whose event cannot be read is held, then closed 'no-event'
 *    5 days after the horizon.
 *  - reference price:
 *      event-linked thread: the last 15 m close at or before the view was made (known then, so leak-safe), so an
 *      overnight / after-hours event's gap is measured;
 *      other threads: the close of the first 15 m bar that closes after the view (the standard graded trade's entry),
 *      never a bar that ended before the view.
 *    gradeAt = max(hold, the close of the next bar after the reference), so a horizon over a weekend/holiday still
 *    sees a session bar. Graded GRADE_DATA_LAG_MS after gradeAt.
 *
 * Revision in force (controller rulings), per (thread, underlying, backfilled), decided ONCE per trading SESSION of
 * gradeAt (sessionKeyOf: horizons 15:15 and 15:30 the same day are one call) among the unresolved revisions whose
 * gradeAt falls in that session — so it never closes all of them. G* = the session's latest gradeAt; nothing in the
 * session is graded before G* + lag, and the chosen one is graded at G*:
 *  - event-linked thread: the newest of them made BEFORE the event start; a revision made at/after the event start is
 *    closed 'post-event' (it could see the outcome). A thread whose only revisions are post-event therefore closes
 *    them all 'post-event' — intended: nothing was called before the event.
 *  - other threads: the newest of them made at least one trading session (the exchange's session length, counted in
 *    session time) before G*; when none is that old, the newest of them.
 *  The others are closed 'superseded' (also early, before the hold ends, when a newer eligible revision in the same
 *  session already exists). A revision whose (e.g. shrunk) horizon falls in another session is decided there.
 *  Grading runs in gradeAt order inside a tick and reads grades fresh, so a second revision of an already-graded
 *  session is seen as decided. A held view's due time is pushed to when it can next be graded (repo.deferView). No view
 *  stays open forever: 'bad-horizon', 'no-data' (prices / ATR missing 5 days after gradeAt), 'calendar-gap' (no
 *  session, 10 days after the horizon), 'no-event', 'no-thread'.
 *
 * Grade: move = (close@gradeAt − close@reference) / DAILY ATR14 from the sessions before the story's IST day
 * (thread.firstSeen; the same yardstick as MarketCheckService). The ±0.3 band is in daily ATRs: |move| ≤ 0.3 → in
 * band, directionHit null; else hit = the move's sign matches the call. graded_at = when the row is written (never
 * the horizon end: history/backfill leak safety); horizon_end = the gradeAt instant measured.
 *
 * Trade P&L: every NEWS_LEAD PAPER trade of the thread on that underlying (Task 7 brands only the paper path), from the
 * thread's first sighting, in windows (previous grade's gradeAt, this gradeAt] — a trade opened after the last graded
 * gradeAt waits for the next grade — each trade attributed to one grade only. paper_trade_id stores every attributed
 * id, comma-joined; trade_pnl = Σ (pnl − fees) once all are closed (filled in on a later tick while any is open).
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

/**
 * The trading session an instant belongs to, as its IST date: the latest session that opened before `at` (a gradeAt
 * after the close or over a weekend belongs to the last session it measures). null = none in 14 days.
 */
export function sessionKeyOf(clock: SessionClock, exchange: string, at: Date): string | null {
  const t = at.getTime();
  for (let d = 0; d <= 14; d++) {
    const mid = istMidnight(t, -d);
    const s = sessionOn(clock, exchange, mid);
    if (s && s.open < t) return new Date(mid + IST_MS).toISOString().slice(0, 10);
  }
  return null;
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
  return settleEndOf(event.kind, event.startsAt, clock, exchange, event.allDay);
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

/** When and against what one (view, underlying) is graded. */
interface Timing {
  ex: 'NSE' | 'BSE' | 'MCX';
  event: GradeEvent | null;
  /** Price lookup for the reference: close15mAt(u, refAt, refNotBefore). */
  refAt: Date;
  refNotBefore: Date;
  /** The first bar after the reference: the p1 bar may not be older than it. */
  afterRef: Date;
  gradeAt: Date;
}

interface Entry {
  view: NewsThreadViewRow;
  tv: ThreadView;
  thread: NewsThreadRow;
  timing: Timing;
}

interface TickCtx {
  thread(id: string): Promise<NewsThreadRow | null>;
  revisions(threadId: string): Promise<NewsThreadViewRow[]>;
  event(id: string): Promise<EventRead>;
  /** Views closed during this tick (the memoised revisions do not see it). */
  closed: Set<string>;
}

const REF_LOOKBACK_MS = 7 * DAY_MS;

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
      const [threads, revisions, events] = [new Map(), new Map(), new Map()];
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
        closed: new Set<string>(),
      };

      // Phase 1: when each due entry can be graded (or why not).
      const plans: Array<{ view: NewsThreadViewRow; notYet: number[]; bad: boolean; outcomes: Map<ThreadView, Outcome> }> = [];
      const ready: Entry[] = [];
      for (const { view, due } of await this.repo.viewsDue(now)) {
        try {
          const thread = await ctx.thread(view.threadId);
          if (!thread) {
            await this.repo.markGradesComplete(view.id, 'no-thread');
            ctx.closed.add(view.id);
            res.closed++;
            continue;
          }
          const badOnes = view.views.filter((v) => !Number.isFinite(Date.parse(v.horizonEnd)));
          for (const b of badOnes) this.logger.warn(`[news-engine] view ${view.id} ${b.underlying}: unparseable horizonEnd ${JSON.stringify(b.horizonEnd)}`);
          const notYet = view.views.map((v) => Date.parse(v.horizonEnd)).filter((t) => Number.isFinite(t) && t > now.getTime());
          const plan = { view, notYet, bad: badOnes.length > 0, outcomes: new Map<ThreadView, Outcome>() };
          plans.push(plan);
          for (const tv of due) {
            const t = await this.timingOf(view, tv, thread, now, ctx);
            if ('kind' in t) {
              plan.outcomes.set(tv, t);
              continue;
            }
            const early = await this.earlySuperseded(view, tv, t, now, ctx);
            if (early) plan.outcomes.set(tv, { kind: 'close', reason: early });
            else if (now.getTime() < t.gradeAt.getTime() + GRADE_DATA_LAG_MS) plan.outcomes.set(tv, { kind: 'held', until: t.gradeAt.getTime() + GRADE_DATA_LAG_MS });
            else ready.push({ view, tv, thread, timing: t });
          }
        } catch (err) {
          res.errors++;
          this.logger.warn(`[news-engine] planning view ${view.id} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Phase 2: decide and grade in gradeAt order (trade windows and same-gradeAt decisions depend on it).
      ready.sort((a, b) => a.timing.gradeAt.getTime() - b.timing.gradeAt.getTime() || a.view.revision - b.view.revision);
      for (const e of ready) {
        const plan = plans.find((p) => p.view.id === e.view.id);
        try {
          const o = await this.resolve(e, now, ctx);
          plan?.outcomes.set(e.tv, o);
          if (o.kind === 'graded') res.graded++;
        } catch (err) {
          res.errors++;
          plan?.outcomes.set(e.tv, { kind: 'held', until: now.getTime() + RETRY_MS });
          this.logger.warn(`[news-engine] grading view ${e.view.id} ${e.tv.underlying} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Phase 3: close a view once nothing in it can still be graded; else push its due time.
      for (const p of plans) {
        try {
          const outs = [...p.outcomes.values()];
          const holds = outs.flatMap((o) => (o.kind === 'held' ? [o.until] : []));
          res.held += holds.length;
          const reasons = [...new Set([...outs.flatMap((o) => (o.kind === 'close' ? [o.reason] : [])), ...(p.bad ? ['bad-horizon'] : [])])];
          if (p.notYet.length === 0 && holds.length === 0 && reasons.length > 0) {
            await this.repo.markGradesComplete(p.view.id, reasons.join(','));
            ctx.closed.add(p.view.id);
            res.closed++;
            continue;
          }
          const next = Math.min(...holds, ...p.notYet);
          if (Number.isFinite(next) && next > now.getTime()) await this.repo.deferView(p.view.id, new Date(next));
        } catch (err) {
          res.errors++;
          this.logger.warn(`[news-engine] closing view ${p.view.id} failed: ${err instanceof Error ? err.message : String(err)}`);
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

  /** gradeAt and the reference of one (view, underlying), or why it cannot be timed yet. */
  private async timingOf(view: NewsThreadViewRow, tv: ThreadView, thread: NewsThreadRow, now: Date, ctx: TickCtx): Promise<Timing | Outcome> {
    const t = now.getTime();
    const horizon = Date.parse(tv.horizonEnd);
    const ex = exchangeOfUnderlying(tv.underlying);
    const holds = [horizon];
    let event: GradeEvent | null = null;
    if (thread.eventId) {
      const read = await ctx.event(thread.eventId);
      if (!read.event) {
        if (t > horizon + GRADE_NO_EVENT_GIVEUP_MS) {
          this.logger.warn(`[news-engine] view ${view.id} ${tv.underlying}: event ${thread.eventId} ${read.failed ? 'unreadable' : 'missing'} 5 days after the horizon: closed no-event`);
          return { kind: 'close', reason: 'no-event' };
        }
        return { kind: 'held', until: t + RETRY_MS };
      }
      event = read.event;
      if (thread.horizonEnd) holds.push(thread.horizonEnd.getTime());
      const settle = settleEndFor(this.clock, ex, event);
      if (!settle) return this.calendarGap(view, tv, horizon, t);
      holds.push(settle.getTime());
    }
    if (event) {
      // Leak-safe reference known when the view was made: the last close at or before it (gaps after it count).
      const afterRef = nextBarCloseAfter(this.clock, ex, view.madeAt);
      if (!afterRef) return this.calendarGap(view, tv, horizon, t);
      return { ex, event, refAt: view.madeAt, refNotBefore: new Date(view.madeAt.getTime() - REF_LOOKBACK_MS), afterRef, gradeAt: new Date(Math.max(...holds, afterRef.getTime())) };
    }
    const reference = nextBarCloseAfter(this.clock, ex, view.madeAt);
    const afterRef = reference ? nextBarCloseAfter(this.clock, ex, reference) : null;
    if (!reference || !afterRef) return this.calendarGap(view, tv, horizon, t);
    return { ex, event: null, refAt: reference, refNotBefore: view.madeAt, afterRef, gradeAt: new Date(Math.max(...holds, afterRef.getTime())) };
  }

  /** The thread's revisions calling `u` with the same backfilled flag, each with its timing (when timeable). */
  private async group(view: NewsThreadViewRow, u: string, thread: NewsThreadRow, now: Date, ctx: TickCtx): Promise<Array<{ r: NewsThreadViewRow; tv: ThreadView; timing: Timing | null }>> {
    const revs = (await ctx.revisions(view.threadId)).filter((r) => r.backfilled === view.backfilled);
    const out: Array<{ r: NewsThreadViewRow; tv: ThreadView; timing: Timing | null }> = [];
    for (const r of revs) {
      const tv = r.views.find((x) => x.underlying === u && Number.isFinite(Date.parse(x.horizonEnd)));
      if (!tv) continue;
      const t = await this.timingOf(r, tv, thread, now, ctx);
      out.push({ r, tv, timing: 'kind' in t ? null : t });
    }
    return out;
  }

  /** Certain before the hold ends: a revision made at/after the event, or a newer eligible one at the same gradeAt. */
  private async earlySuperseded(view: NewsThreadViewRow, tv: ThreadView, t: Timing, now: Date, ctx: TickCtx): Promise<string | null> {
    if (t.event && view.madeAt.getTime() >= t.event.startsAt.getTime()) return 'post-event';
    const thread = (await ctx.thread(view.threadId)) as NewsThreadRow;
    const key = sessionKeyOf(this.clock, t.ex, t.gradeAt);
    // EVERY revision of the session group counts (closed ones too), so the choice never depends on tick timing.
    const peers = (await this.group(view, tv.underlying, thread, now, ctx)).filter(
      (p) => p.r.id !== view.id && !!p.timing && sessionKeyOf(this.clock, p.timing.ex, p.timing.gradeAt) === key,
    );
    // The session's latest known gradeAt: later revisions can only push it (and the cutoff) later, never earlier.
    const gStar = new Date(Math.max(t.gradeAt.getTime(), ...peers.map((p) => (p.timing as Timing).gradeAt.getTime())));
    const limit = t.event ? t.event.startsAt.getTime() - 1 : (oneSessionBefore(this.clock, t.ex, gStar)?.getTime() ?? -Infinity);
    const newer = peers.some((p) => p.r.revision > view.revision && p.r.madeAt.getTime() <= limit);
    return newer ? 'superseded' : null;
  }

  /**
   * Decide the revision in force for this entry's (thread, underlying, trading session of gradeAt) — one call per
   * session — and grade it, at the session's latest gradeAt, if it is this one.
   */
  private async resolve(e: Entry, now: Date, ctx: TickCtx): Promise<Outcome> {
    const { view, tv, thread, timing } = e;
    const key = sessionKeyOf(this.clock, timing.ex, timing.gradeAt);
    const inSession = (at: Date) => sessionKeyOf(this.clock, timing.ex, at) === key;
    const peers = await this.group(view, tv.underlying, thread, now, ctx);
    // Fresh grades (never cached in a tick): an earlier entry of this tick may have graded a peer just now.
    const gradesBy = new Map<string, NewsViewGradeRow | undefined>();
    for (const p of peers) gradesBy.set(p.r.id, (await this.repo.gradesOf(p.r.id)).find((x) => x.underlying === tv.underlying));
    // Already decided for this session (a peer graded in it): this one is superseded.
    if (peers.some((p) => p.r.id !== view.id && gradesBy.get(p.r.id) && inSession((gradesBy.get(p.r.id) as NewsViewGradeRow).horizonEnd))) {
      return { kind: 'close', reason: 'superseded' };
    }
    // EVERY revision of the session group (closed-superseded ones included) sets G* and the choice: deterministic
    // whatever the tick timing. (If the chosen one was closed for missing data, the session simply has no grade.)
    const epoch = peers.filter((p) => p.r.id === view.id || (!!p.timing && inSession(p.timing.gradeAt)));
    const gStar = new Date(Math.max(timing.gradeAt.getTime(), ...epoch.flatMap((p) => (p.timing ? [p.timing.gradeAt.getTime()] : []))));
    if (now.getTime() < gStar.getTime() + GRADE_DATA_LAG_MS) return { kind: 'held', until: gStar.getTime() + GRADE_DATA_LAG_MS };
    let chosen: NewsThreadViewRow | null;
    if (timing.event) {
      const start = timing.event.startsAt.getTime();
      if (view.madeAt.getTime() >= start) return { kind: 'close', reason: 'post-event' };
      chosen = newestOf(epoch.filter((p) => p.r.madeAt.getTime() < start).map((p) => p.r));
    } else {
      const cutoff = oneSessionBefore(this.clock, timing.ex, gStar);
      const old = cutoff ? epoch.filter((p) => p.r.madeAt.getTime() <= cutoff.getTime()).map((p) => p.r) : [];
      chosen = newestOf(old.length ? old : epoch.map((p) => p.r));
    }
    if (chosen && chosen.id !== view.id) return { kind: 'close', reason: 'superseded' };
    return this.grade({ ...e, timing: { ...timing, gradeAt: gStar } }, now, peers.map((p) => p.r), gradesBy);
  }

  private async grade(e: Entry, now: Date, peers: NewsThreadViewRow[], gradesBy: Map<string, NewsViewGradeRow | undefined>): Promise<Outcome> {
    const { view, tv, thread, timing } = e;
    const t = now.getTime();
    const [p0, p1, atr] = await Promise.all([
      this.market.close15mAt(tv.underlying, timing.refAt, timing.refNotBefore).catch(() => null),
      this.market.close15mAt(tv.underlying, timing.gradeAt, timing.afterRef).catch(() => null),
      this.market.dailyAtr(tv.underlying, new Date(istMidnight(thread.firstSeen.getTime()))).catch(() => null),
    ]);
    const ok = (x: number | null): x is number => x !== null && Number.isFinite(x) && x > 0;
    if (!ok(p0) || !ok(p1) || !ok(atr)) {
      if (t > timing.gradeAt.getTime() + GRADE_NO_DATA_GIVEUP_MS) {
        this.logger.warn(`[news-engine] view ${view.id} ${tv.underlying}: no price/ATR (p0=${p0}, p1=${p1}, atr=${atr}) 5 days after ${timing.gradeAt.toISOString()}: closed no-data`);
        return { kind: 'close', reason: 'no-data' };
      }
      return { kind: 'held', until: t + RETRY_MS };
    }
    const move = gradeMove(tv.direction, p0, p1, atr);
    const others = peers.filter((r) => r.id !== view.id).flatMap((r) => (gradesBy.get(r.id) ? [gradesBy.get(r.id) as NewsViewGradeRow] : []));
    const used = others.flatMap((g) => tradeIds(g.paperTradeId));
    const prev = others.map((g) => g.horizonEnd.getTime()).filter((x) => x < timing.gradeAt.getTime());
    const from = new Date(Math.max(thread.firstSeen.getTime() - 1, ...prev));
    const trades = await this.sources.newsLeadTrades(thread.id, tv.underlying, from, timing.gradeAt, used).catch(() => null);
    await this.repo.createGrade({
      viewId: view.id,
      underlying: tv.underlying,
      kind: thread.kind,
      direction: tv.direction,
      probability: tv.probability,
      gradedAt: now,
      horizonEnd: timing.gradeAt,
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

/** One live news-lead entry joined to its order and tracker (PrismaLiveLeadTrades' row). */
export interface LiveLeadRow {
  id: string;
  order_status: string | null;
  t_status: string | null;
  pnl: number | null;
  symbol: string | null;
  exchange: string | null;
  kind: string | null;
  entry: number | null;
  exit: number | null;
  qty: number | null;
}

const ORDER_WORKING = new Set(['CLAIMED', 'PLACED', 'FILLED', 'PARTIAL', 'UNCERTAIN']);

/**
 * A live news-lead entry as a trade: a CLOSED tracker → net = tracker pnl (gross) − estimated round-trip charges
 * (the same estimate desk-grade uses); a working order or an OPEN tracker → open; a rejected / cancelled / failed or
 * never-sent order → not a trade (null).
 */
export function liveLeadTradeOf(r: LiveLeadRow): LiveLeadTrade | null {
  if (r.t_status === 'CLOSED' && r.pnl !== null && r.exit !== null && r.entry !== null && r.qty !== null && r.exchange && r.symbol) {
    const qty = Number(r.qty);
    const charges = estimateCharges({
      segment: chargeSegmentFor({ exchange: r.exchange, symbol: r.symbol, kind: r.kind ?? 'POSITION' }),
      entryPrice: Number(r.entry),
      exitPrice: Number(r.exit),
      qty: Math.abs(qty),
      side: qty < 0 ? 'SHORT' : 'LONG',
      valueFactor: contractValueFactor(r.exchange, r.symbol),
    });
    return { id: r.id, netPnl: Math.round((Number(r.pnl) - charges) * 100) / 100, closed: true };
  }
  if (r.t_status === 'OPEN' || (r.t_status === null && r.order_status !== null && ORDER_WORKING.has(r.order_status))) {
    return { id: r.id, netPnl: null, closed: false };
  }
  return null;
}

/**
 * Default LiveLeadSource (token NEWS_LIVE_LEADS), read-only. Live news-lead OPENs are tagged by the desk on the
 * persisted decision (desk_manager_pending_entries.decision.tags = ['news-lead-live', 'thread:<id>']); the row's
 * order_row_id → signal_orders.tracker_id → trade_trackers carries the real fill and P&L. The kind comes from the
 * tagged thread (news_threads.kind).
 */
@Injectable()
export class PrismaLiveLeadTrades implements LiveLeadSource {
  constructor(private readonly prisma: PrismaService) {}

  async liveLeadTrades(kind: string, since: Date, limit: number): Promise<LiveLeadTrade[]> {
    const rows = await this.prisma.$queryRaw<LiveLeadRow[]>(Prisma.sql`
      SELECT e.id, o.status AS order_status, t.status AS t_status, t.pnl, t.symbol, t.exchange, t.kind,
             t."entryPrice" AS entry, t."exitPrice" AS exit, t.qty
        FROM desk_manager_pending_entries e
        JOIN news_threads n ON (e.decision -> 'tags') @> jsonb_build_array('thread:' || n.id)
        LEFT JOIN signal_orders o ON o.id = e.order_row_id
        LEFT JOIN trade_trackers t ON t.id = o.tracker_id
       WHERE (e.decision -> 'tags') @> '["news-lead-live"]'::jsonb
         AND n.kind = ${kind}
         AND e.created_at >= ${since}
       ORDER BY e.created_at DESC
       LIMIT ${Math.max(1, Math.min(limit, 200))}`);
    return rows.map(liveLeadTradeOf).filter((x): x is LiveLeadTrade => x !== null);
  }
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
