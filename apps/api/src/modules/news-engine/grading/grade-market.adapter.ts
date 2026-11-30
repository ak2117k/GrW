import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { rollToSessionBuckets, venueSession, type OhlcBar } from '../../exit-discipline/session-bars';
import type { SessionClock } from '../../market-hub/session-clock';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import { atrOf } from '../../news-impact/domain/reaction';
import { NewsImpactRepository } from '../../news-impact/news-impact.repository';
import { MCX_BENCHMARKS_V2, MCX_UNDERLYINGS } from '../../news-events/keys';
import { liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import { MARKET_CHECK_ATR_DAYS } from '../market/market-check.service';
import { NEWS_GRADE_CLOCK, type GradeMarket } from './grader.service';

const MIN = 60_000;
const DAY = 86_400_000;
const IST_MS = 330 * MIN;
export const GRADE_BAR_MS = 15 * MIN;
/** The adapter reads at most this far back from `at` (the grader's event reference looks back 7 days). */
export const GRADE_MARKET_HISTORY_MS = 21 * DAY;
/** Newest session 1 m rows read for one 15 m close (≥ 2 buckets even with gaps / dropped holiday copies). */
const CLOSE_ROWS = 240;
/** Pages of CLOSE_ROWS read back past closed-day copies before giving up (≈ 6 NSE sessions of rows). */
const CLOSE_PAGES = 10;
/** Calendar days of 1 m rows aggregated for the daily-ATR fallback (20 sessions + weekends + holidays). */
const ATR_LOOKBACK_MS = 40 * DAY;
const REF_MEMO_MAX = 500;
/** recentlyPriced: trading sessions back (plus today) a stored price line must reach. */
export const PRICED_SESSIONS = 2;

/** The 1 m line (candles_1m key) an underlying's price is read from. */
export interface GradeLine {
  exchange: string;
  token: string;
  /** mbm_bars_1m series to try when candles_1m has nothing (NIFTY / BANKNIFTY / EQ_<stock>); null = none. */
  mbmSeries: string | null;
}

interface Row {
  ts: Date | string;
  open: unknown;
  high: unknown;
  low: unknown;
  close: unknown;
}

const MCX_NAMES: ReadonlySet<string> = new Set([...MCX_UNDERLYINGS, ...MCX_BENCHMARKS_V2].map((u) => u.toUpperCase()));
const pos = (x: unknown): number | null => {
  const n = x === null || x === undefined ? NaN : Number(x);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const valid = (d: unknown): d is Date => d instanceof Date && Number.isFinite(d.getTime());
const istYmd = (t: number): string => new Date(t + IST_MS).toISOString().slice(0, 10);
/** The calendar an exchange's session follows (SessionClock venue names). */
const calendarOf = (exchange: string): string => {
  const e = exchange.toUpperCase();
  if (e.startsWith('MCX')) return 'MCX';
  return e === 'BSE' || e === 'BFO' ? 'BSE' : 'NSE';
};

/**
 * The 15 m bar that had CLOSED by `at` (pure; the leak guard). Bars are stamped with their START time, so a bar is
 * usable only when `ts + 15 m ≤ at` — the bar in progress at `at` is never returned, even when some of its minutes
 * are already stored. It must also have closed at or after `notBefore` (`ts + 15 m ≥ notBefore`, the port's "a stale
 * bar is never used"); null when no such bar exists. `isSession(ts)` drops buckets outside a trading session.
 */
export function closedBarAt(bars15m: readonly OhlcBar[], at: Date, notBefore: Date, isSession: (ts: number) => boolean = () => true): OhlcBar | null {
  const t = at.getTime();
  const nb = notBefore.getTime();
  let best: OhlcBar | null = null;
  for (const b of bars15m) {
    const end = b.ts + GRADE_BAR_MS;
    if (end > t || end < nb || !isSession(b.ts) || pos(b.close) === null) continue;
    if (!best || b.ts > best.ts) best = b;
  }
  return best;
}

const toBars = (rows: readonly Row[]): OhlcBar[] =>
  rows
    .map((r) => ({ ts: (r.ts instanceof Date ? r.ts : new Date(r.ts)).getTime(), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close) }))
    .filter((b) => [b.ts, b.open, b.high, b.low, b.close].every(Number.isFinite))
    .sort((a, b) => a.ts - b.ts);

/**
 * News-engine GradeMarket (Task 10; port in grader.service.ts): prices for grading from the app's own 1 m store, no
 * broker call. 15 m is the smallest unit: 1 m rows of `candles_1m` (the market hub's live-feed bars; mbm_bars_1m for
 * NIFTY / BANKNIFTY / EQ_<stock> when the hub holds none) are read for session minutes only and rolled into
 * session-aligned 15 m buckets (exit-discipline/session-bars, the shared session filter), and only a CLOSED bucket
 * is ever returned (`closedBarAt`). Up to 21 days of history behind `at`.
 *
 * dailyAtr: the same DAILY-ATR yardstick as MarketCheckService (Task 4) — `atrOf` over up to 20 daily sessions from
 * news-impact's daily store (candles 1d for stocks, mbm for NIFTY / BANKNIFTY), strictly before `before`; when that
 * store has fewer than 5 sessions (FINNIFTY, SENSEX, MCX …) the daily bars are built from the same 1 m session rows
 * (one bar per trading day, flat holiday copies dropped). Never throws: any failure → null (the grader then holds
 * the view and closes it `no-data` after 5 days).
 *
 * The line: indices by their fixed hub token; MCX names by the nearest FUT expiring on or after the bar's IST day
 * (a roll between the reference and the grade bar reads two contracts — a known gap); stocks by NSE `<SYMBOL>-EQ`.
 */
@Injectable()
export class CandleGradeMarket implements GradeMarket {
  private readonly logger = new Logger('NewsGradeMarket');
  private readonly lines = new Map<string, GradeLine | null>();
  private readonly clock: SessionClock;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() @Inject(NEWS_GRADE_CLOCK) clock?: SessionClock,
  ) {
    this.clock = clock ?? liveSessionClock();
  }

  async close15mAt(underlying: string, at: Date, notBefore: Date): Promise<number | null> {
    if (!valid(at) || !valid(notBefore) || notBefore.getTime() > at.getTime()) return null;
    try {
      const line = await this.lineOf(underlying, at);
      if (!line) return null;
      // A bucket closing at ≥ notBefore starts at ≥ notBefore − 15 m; never more than 21 days behind `at`.
      const from = new Date(Math.max(notBefore.getTime() - GRADE_BAR_MS, at.getTime() - GRADE_MARKET_HISTORY_MS));
      const cal = calendarOf(line.exchange);
      const isSession = (ts: number) => this.sessionAt(cal, ts);
      // Newest rows first, a page at a time: a page of holiday copies (session minutes on a closed day) is skipped
      // and the next older page read, until a closed bar is found or `from` is reached.
      let useMbm = false;
      let to = at;
      for (let page = 0; page < CLOSE_PAGES && to.getTime() > from.getTime(); page++) {
        let rows = useMbm ? await this.mbmRows(line.mbmSeries as string, line.exchange, from, to, CLOSE_ROWS) : await this.hubRows(line, from, to, CLOSE_ROWS);
        if (!rows.length && page === 0 && !useMbm && line.mbmSeries) {
          useMbm = true;
          rows = await this.mbmRows(line.mbmSeries, line.exchange, from, to, CLOSE_ROWS);
        }
        if (!rows.length) return null;
        const bar = closedBarAt(rollToSessionBuckets(toBars(rows), line.exchange, 15), at, notBefore, isSession);
        if (bar) return pos(bar.close);
        if (rows.length < CLOSE_ROWS) return null;
        // Older page: up to the oldest row read (its bucket may be cut, so the next page re-reads that bucket).
        to = new Date(Math.min(...toBars(rows).map((b) => b.ts)));
      }
      return null;
    } catch (err) {
      this.logger.warn(`[news-engine] grade close ${underlying} @ ${at.toISOString()} failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  async dailyAtr(underlying: string, before: Date): Promise<number | null> {
    if (!valid(before)) return null;
    const u = String(underlying ?? '').trim().toUpperCase();
    try {
      const store = this.lazy<Pick<NewsImpactRepository, 'dailyBars'>>(NewsImpactRepository);
      const rows = store ? await store.dailyBars(u, before, MARKET_CHECK_ATR_DAYS).catch(() => null) : null;
      if (Array.isArray(rows) && rows.length >= 5) {
        const atr = pos(atrOf(rows.map((r) => ({ high: Number(r.high), low: Number(r.low), close: Number(r.close) }))));
        if (atr !== null) return atr;
      }
      const line = await this.lineOf(u, new Date(before.getTime() - 1));
      if (!line) return null;
      return pos(atrOf(await this.dailyFromMinutes(line, before)));
    } catch (err) {
      this.logger.warn(`[news-engine] grade ATR ${u} before ${before.toISOString()} failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * The names (upper case) whose price line grading can read now: a known line with at least one stored session
   * minute (candles_1m, else mbm_bars_1m) since the start of the 2nd trading day before today (the last 2 sessions,
   * plus today so far) on the line's calendar. A view on any other underlying could only close 'no-data', so the
   * thread agent offers only these (final fix I4). Never throws: a failed read leaves the name out.
   */
  async recentlyPriced(names: readonly string[], now: Date): Promise<Set<string>> {
    const out = new Set<string>();
    if (!valid(now)) return out;
    for (const raw of new Set(names.map((n) => String(n ?? '').trim().toUpperCase()).filter(Boolean))) {
      try {
        const line = await this.lineOf(raw, now);
        if (!line) continue;
        const from = this.sessionsBackStart(calendarOf(line.exchange), now, PRICED_SESSIONS);
        let rows = await this.hubRows(line, from, now, 1);
        if (!rows.length && line.mbmSeries) rows = await this.mbmRows(line.mbmSeries, line.exchange, from, now, 1);
        if (rows.length) out.add(raw);
      } catch (err) {
        this.logger.warn(`[news-engine] price line check ${raw} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  }

  /** IST midnight of the `n`-th trading day before `now`'s IST day on `cal` (bounded look-back of 20 days). */
  private sessionsBackStart(cal: string, now: Date, n: number): Date {
    let found = 0;
    let t = Date.parse(`${istYmd(now.getTime())}T00:00:00+05:30`);
    for (let i = 0; i < 20 && found < n; i++) {
      t -= DAY;
      if (this.tradingDay(cal, istYmd(t + 12 * 3_600_000))) found++;
    }
    return new Date(t);
  }

  /** Daily H/L/C per trading day (IST date) from the line's session 1 m rows strictly before `before`, last 20. */
  private async dailyFromMinutes(line: GradeLine, before: Date): Promise<Array<{ high: number; low: number; close: number }>> {
    const s = venueSession(line.exchange);
    const from = new Date(before.getTime() - ATR_LOOKBACK_MS);
    const sf = s?.fromMin ?? 0;
    const st = s?.toMin ?? 24 * 60;
    const rows = await this.prisma.$queryRaw<Array<{ d: string; high: unknown; low: unknown; close: unknown }>>`
      SELECT to_char((ts AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS d,
             max(high) AS high, min(low) AS low, (array_agg(close ORDER BY ts DESC))[1] AS close
        FROM candles_1m
       WHERE exchange = ${line.exchange} AND token = ${line.token} AND ts >= ${from} AND ts < ${before}
         AND (EXTRACT(HOUR FROM ts AT TIME ZONE 'Asia/Kolkata') * 60 + EXTRACT(MINUTE FROM ts AT TIME ZONE 'Asia/Kolkata')) >= ${sf}
         AND (EXTRACT(HOUR FROM ts AT TIME ZONE 'Asia/Kolkata') * 60 + EXTRACT(MINUTE FROM ts AT TIME ZONE 'Asia/Kolkata')) < ${st}
       GROUP BY 1 ORDER BY 1`;
    const cal = calendarOf(line.exchange);
    return (rows ?? [])
      .map((r) => ({ d: String(r.d), high: Number(r.high), low: Number(r.low), close: Number(r.close) }))
      .filter((r) => [r.high, r.low, r.close].every((x) => Number.isFinite(x) && x > 0) && r.high > r.low)
      .filter((r) => this.tradingDay(cal, r.d))
      .slice(-MARKET_CHECK_ATR_DAYS)
      .map(({ high, low, close }) => ({ high, low, close }));
  }

  /** Newest `limit` session-minute rows in [from, to), returned oldest first. */
  private async hubRows(line: GradeLine, from: Date, to: Date, limit: number): Promise<Row[]> {
    const s = venueSession(line.exchange);
    const sf = s?.fromMin ?? 0;
    const st = s?.toMin ?? 24 * 60;
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT ts, open, high, low, close FROM candles_1m
       WHERE exchange = ${line.exchange} AND token = ${line.token} AND ts >= ${from} AND ts < ${to}
         AND (EXTRACT(HOUR FROM ts AT TIME ZONE 'Asia/Kolkata') * 60 + EXTRACT(MINUTE FROM ts AT TIME ZONE 'Asia/Kolkata')) >= ${sf}
         AND (EXTRACT(HOUR FROM ts AT TIME ZONE 'Asia/Kolkata') * 60 + EXTRACT(MINUTE FROM ts AT TIME ZONE 'Asia/Kolkata')) < ${st}
       ORDER BY ts DESC LIMIT ${limit}`;
    return [...(rows ?? [])].reverse();
  }

  private async mbmRows(series: string, exchange: string, from: Date, to: Date, limit: number): Promise<Row[]> {
    const s = venueSession(exchange);
    const sf = s?.fromMin ?? 0;
    const st = s?.toMin ?? 24 * 60;
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT ts, open, high, low, close FROM mbm_bars_1m
       WHERE series = ${series} AND ts >= ${from} AND ts < ${to}
         AND (EXTRACT(HOUR FROM ts AT TIME ZONE 'Asia/Kolkata') * 60 + EXTRACT(MINUTE FROM ts AT TIME ZONE 'Asia/Kolkata')) >= ${sf}
         AND (EXTRACT(HOUR FROM ts AT TIME ZONE 'Asia/Kolkata') * 60 + EXTRACT(MINUTE FROM ts AT TIME ZONE 'Asia/Kolkata')) < ${st}
       ORDER BY ts DESC LIMIT ${limit}`;
    return [...(rows ?? [])].reverse();
  }

  /** The bucket starting at `ts` lies in an open session of `cal` (weekends, holidays, MCX late close). */
  private sessionAt(cal: string, ts: number): boolean {
    try {
      return this.clock.isOpen(cal, new Date(ts));
    } catch {
      return true;
    }
  }

  private tradingDay(cal: string, ymd: string): boolean {
    try {
      return this.clock.isTradingDay(cal, new Date(Date.parse(`${ymd}T12:00:00+05:30`)));
    } catch {
      return true;
    }
  }

  /** The 1 m line of `underlying` on the IST day of `at` (memoised per day). null = unknown underlying. */
  async lineOf(underlying: string, at: Date): Promise<GradeLine | null> {
    const u = String(underlying ?? '').trim().toUpperCase();
    if (!u) return null;
    const idx = INDEX_UNDERLYINGS[u];
    if (idx) return { exchange: idx.exchange, token: idx.token, mbmSeries: u === 'NIFTY' || u === 'BANKNIFTY' ? u : null };
    const ymd = istYmd(at.getTime());
    const key = `${u}|${MCX_NAMES.has(u) ? ymd : ''}`;
    if (this.lines.has(key)) return this.lines.get(key) ?? null;
    let line: GradeLine | null = null;
    if (MCX_NAMES.has(u)) {
      const f = await this.prisma.instrument.findFirst({
        where: { name: u, exchange: 'MCX', symbol: { endsWith: 'FUT' }, expiry: { gte: new Date(Date.parse(`${ymd}T00:00:00+05:30`)) } },
        orderBy: { expiry: 'asc' },
        select: { exchange: true, token: true },
      });
      line = f ? { exchange: f.exchange, token: f.token, mbmSeries: null } : null;
    } else {
      for (const symbol of [`${u}-EQ`, u]) {
        const r = await this.prisma.instrument.findFirst({ where: { symbol, exchange: 'NSE' }, select: { exchange: true, token: true } });
        if (r) {
          line = { exchange: r.exchange, token: r.token, mbmSeries: `EQ_${u}` };
          break;
        }
      }
    }
    this.lines.set(key, line);
    if (this.lines.size > REF_MEMO_MAX) this.lines.delete(this.lines.keys().next().value as string);
    return line;
  }

  private lazy<T>(token: unknown): T | null {
    if (!this.moduleRef) return null;
    try {
      return (this.moduleRef.get(token as never, { strict: false }) as T | undefined) ?? null;
    } catch {
      return null;
    }
  }
}
