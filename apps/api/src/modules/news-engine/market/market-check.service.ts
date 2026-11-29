import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { DeskMarketAdapter } from '../../desk-manager/adapters/desk-market.adapter';
import { NewsImpactRepository } from '../../news-impact/news-impact.repository';
import { atrOf } from '../../news-impact/domain/reaction';
import { SETUP_WATCH_MARKET, type WatchRef } from '../../ai-setups/services/setup-watch.service';
import { SIGNAL_INFO_BARS } from '../../signal-intake/services/signal-outcome.service';
import { istDate, istDayStart } from '../../trade-sentinel/services/oi-read.service';
import { SessionClock } from '../../market-hub/session-clock';
import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';
import { MCX_BENCHMARKS_V2, MCX_UNDERLYINGS } from '../../news-events/keys';
import type { MarketCheck } from '../domain/news-engine.types';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** The whole check for one underlying is time-boxed to this; a read still pending at the deadline counts as missing. */
export const MARKET_CHECK_BUDGET_MS = 2_000;
/** Daily sessions read for the ATR yardstick (atrOf uses the last 14 true ranges). */
export const MARKET_CHECK_ATR_DAYS = 20;
/** "Nearby strikes" = the near expiry's options within this fraction of the price now. */
export const NEAR_STRIKE_PCT = 0.02;
/** While the venue is open, the "now" OI snapshot must be at most this old (else no OI change). */
export const OI_FRESH_MS = 30 * MIN;
/** Venue closed (or the "since" side): an OI snapshot may be this old — covers a long weekend, not a stale week. */
export const OI_LOOKBACK_MS = 4 * DAY;
/** The latest INDIAVIX close may be this old (weekend / holiday). */
export const VIX_LOOKBACK_MS = 5 * DAY;
/** Default cold underlyings (not read by this service within MARKET_CHECK_WARM_MS) a tick may fetch. */
export const MARKET_CHECK_MAX_COLD_PER_TICK = 3;
/** An underlying read within this is served from the desk's 15m bar cache (refreshed once per closed bar). */
export const MARKET_CHECK_WARM_MS = 15 * MIN;
/** Broker daily bars fetched for the ATR fallback (sessions + holidays before the anchor session). */
const INFO_DAILY_LOOKBACK_MS = 40 * DAY;
/** How far back the last finished session is searched (holiday runs). */
const SESSION_SEARCH_DAYS = 14;

export type MarketCheckMissing = 'price' | 'atr' | 'trend' | 'oi' | 'vix';

/**
 * MarketCheck plus which inputs were missing. `moveAtr` is in DAILY-ATR units (14-session ATR of daily bars, not a
 * 15m ATR). `moveAtr` (0) and `trend15m` ('FLAT') are non-null in the shared type, so a missing price / ATR / trend
 * reads as "no move" / "flat" — `missing` says it was not measured, and the thread agent must not read a 0 listed
 * here as "nothing priced in".
 */
export interface MarketCheckResult extends MarketCheck {
  missing: MarketCheckMissing[];
}

type DailyRow = { high: number; low: number; close: number };

/** The DeskMarketAdapter reads used here (the desk's shared 15m bar cache; never throws, null when missing). */
interface DeskReads {
  priceAt(underlying: string, at: Date): Promise<number | null>;
  trend15m(underlying: string, now: Date): Promise<string | null>;
  ltp?(underlying: string, now: Date): Promise<number | null>;
}
interface DailyReads {
  dailyBars(symbol: string, before: Date, days?: number): Promise<DailyRow[] | null>;
}
interface RefReads {
  underlyingRef(underlying: string, now: Date): Promise<WatchRef | null>;
}
interface InfoDailyReads {
  daily(exchange: string, token: string, from: Date, to: Date): Promise<Array<{ day: string; high: number; low: number; close: number }>>;
}

/** Where an underlying trades: the calendar venue and the exchange its options are listed on. */
export interface UnderlyingVenue {
  calendar: 'NSE' | 'BSE' | 'MCX';
  options: 'NFO' | 'BFO' | 'MCX';
}

const BSE_UNDERLYINGS: ReadonlySet<string> = new Set(['SENSEX', 'BANKEX', 'SENSEX50']);
const MCX_NAMES: ReadonlySet<string> = new Set([...MCX_UNDERLYINGS, ...MCX_BENCHMARKS_V2]);

/** SENSEX / BANKEX / SENSEX50 → BSE / BFO; MCX names → MCX; everything else → NSE / NFO. */
export function venueOf(underlying: string): UnderlyingVenue {
  const u = underlying.toUpperCase();
  if (MCX_NAMES.has(u)) return { calendar: 'MCX', options: 'MCX' };
  if (BSE_UNDERLYINGS.has(u)) return { calendar: 'BSE', options: 'BFO' };
  return { calendar: 'NSE', options: 'NFO' };
}

/**
 * The last session of `calendar` that ENDED at or before `at` (trading calendar: weekends, holidays, MCX evening
 * days): its IST midnight and date. An NSE story at 19:00 IST → that day; at 11:00 → the previous trading day.
 */
export function lastSessionEnded(clock: SessionClock, calendar: string, at: Date): { dayStart: Date; ymd: string } | null {
  const today = istDayStart(at).getTime();
  for (let d = 0; d <= SESSION_SEARCH_DAYS; d++) {
    const dayStart = new Date(today - d * DAY);
    const w = clock.tradingWindow(calendar, new Date(dayStart.getTime() + MIN));
    if (!w) continue;
    if (dayStart.getTime() + w.closeMin * MIN <= at.getTime()) return { dayStart, ymd: istDate(dayStart) };
  }
  return null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const r4 = (n: number) => Math.round(n * 10_000) / 10_000;
const pos = (n: unknown): number | null => {
  const v = n === null || n === undefined ? NaN : Number(n);
  return Number.isFinite(v) && v > 0 ? v : null;
};

/** Signed move from `from` to `to` in (daily) ATRs, 2 dp; null without both prices or a positive ATR. */
export function moveInAtr(from: number | null, to: number | null, atr: number | null): number | null {
  if (pos(from) === null || pos(to) === null || pos(atr) === null) return null;
  return r2(((to as number) - (from as number)) / (atr as number));
}

/** The tag of DeskMarketAdapter.trend15m's text ("UP (15m close … )"); null when absent or unreadable. */
export function trendTag(text: string | null | undefined): 'UP' | 'DOWN' | 'FLAT' | null {
  const m = /^\s*(UP|DOWN|FLAT)\b/.exec(text ?? '');
  return m ? (m[1] as 'UP' | 'DOWN' | 'FLAT') : null;
}

/** Fractional OI change (4 dp); null without a positive baseline or a current sum. */
export function oiChangeOf(then: number | null, now: number | null): number | null {
  const t = pos(then);
  const n = now === null || now === undefined ? NaN : Number(now);
  if (t === null || !Number.isFinite(n) || n < 0) return null;
  return r4((n - t) / t);
}

/** Resolves `p`, or `fallback` when it rejects or is still pending at `deadline`. */
function settle<T>(p: Promise<T>, deadline: Promise<void>, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), deadline.then(() => fallback)]);
}

type Yard = { atr: number | null; lastClose: number | null };
const NO_YARD: Yard = { atr: null, lastClose: null };

/**
 * Market check at call time (news engine Task 4): what the market has already done since a story began, so the
 * thread agent can judge "priced in". Inputs: the desk's 15m bar cache (price, 15m trend — 15 m is the smallest
 * unit; reading a last price is fine), daily bars for the DAILY-ATR yardstick (news-impact's store, else the broker
 * daily loader), the near expiry's option OI at strikes within ±2 % of the price now (oi_snapshots, on the
 * underlying's own options exchange), and the last INDIAVIX close (mbm_bars_1m).
 *
 * Every other module's service is reached lazily through ModuleRef (strict: false), so the news-engine module
 * imports none of them and no module cycle forms. The check is time-boxed (MARKET_CHECK_BUDGET_MS) and never
 * throws: a missing or slow read leaves its field null (oi, vix) or neutral (moveAtr 0, trend FLAT) and is listed
 * in `missing`.
 *
 * Broker-call budget (for Task 5's tick): call `beginTick()` at the start of each tick. An underlying this service
 * has not read within MARKET_CHECK_WARM_MS is "cold" (its desk bars may need a broker fetch); at most
 * `maxColdFetchesPerTick` cold underlyings are fetched per tick — past that, check() skips the desk and broker
 * reads and returns with price / trend in `missing`. Warm underlyings are always read.
 */
@Injectable()
export class MarketCheckService {
  private readonly logger = new Logger('NewsMarketCheck');
  /** Test seam: the per-underlying time box. */
  budgetMs = MARKET_CHECK_BUDGET_MS;
  /** Cold underlyings a tick may fetch (see class doc). */
  maxColdFetchesPerTick = MARKET_CHECK_MAX_COLD_PER_TICK;
  /** The trading calendar (NSE/BSE holidays, MCX evening days). Test seam. */
  clock = new SessionClock({ holidays: MARKET_HOLIDAYS });
  /** Wall clock for the warm/cold decision (the bar cache's own clock). Test seam. */
  wallClock: () => number = () => Date.now();
  private coldUsed = 0;
  /** Underlying → wall time of this service's last desk read. */
  private readonly readAt = new Map<string, number>();
  /** Broker-daily ATR fallback, memoised per (underlying, anchor session): the yardstick only changes once a day. */
  private readonly infoAtr = new Map<string, Promise<Yard>>();

  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly prisma: PrismaService,
  ) {}

  /** Start of a tick: the cold-fetch budget is full again. */
  beginTick(): void {
    this.coldUsed = 0;
  }

  /** Cold fetches still allowed this tick. */
  coldFetchesLeft(): number {
    return Math.max(0, this.maxColdFetchesPerTick - this.coldUsed);
  }

  async check(underlying: string, since: Date, now: Date): Promise<MarketCheckResult> {
    const u = String(underlying ?? '')
      .trim()
      .toUpperCase();
    const asOf = validDate(now) ? now.toISOString() : new Date().toISOString();
    const neutral: MarketCheckResult = { underlying: u, moveAtr: 0, trend15m: 'FLAT', oiChangeNear: null, vix: null, asOf, missing: ['price', 'atr', 'trend', 'oi', 'vix'] };
    if (!u || !validDate(since) || !validDate(now)) return neutral;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, this.budgetMs));
        (timer as { unref?: () => void }).unref?.();
      });
      const venue = venueOf(u);
      const fetchAllowed = this.admit(u);
      const desk = fetchAllowed ? this.lazy<DeskReads>(DeskMarketAdapter) : null;
      const daily = this.lazy<DailyReads>(NewsImpactRepository);

      const priceNowP = this.priceNow(desk, u, now);
      const [priceAtSince, priceNow, trendText, yard, oi, vix] = await Promise.all([
        settle(desk ? desk.priceAt(u, since) : Promise.resolve(null), deadline, null),
        settle(priceNowP, deadline, null),
        settle(desk ? desk.trend15m(u, now) : Promise.resolve(null), deadline, null),
        settle(this.yardstick(daily, u, since, venue, fetchAllowed), deadline, NO_YARD),
        settle(
          priceNowP.then((p) => this.oiChange(u, venue, since, now, p)),
          deadline,
          null,
        ),
        settle(this.vixAt(now), deadline, null),
      ]);

      const missing: MarketCheckMissing[] = [];
      const from = pos(priceAtSince) ?? yard.lastClose;
      const move = moveInAtr(from, pos(priceNow), yard.atr);
      if (pos(priceNow) === null || from === null) missing.push('price');
      if (yard.atr === null) missing.push('atr');
      const tag = trendTag(trendText);
      if (tag === null) missing.push('trend');
      if (oi === null) missing.push('oi');
      if (vix === null) missing.push('vix');
      return { underlying: u, moveAtr: move ?? 0, trend15m: tag ?? 'FLAT', oiChangeNear: oi, vix, asOf, missing };
    } catch (err) {
      this.logger.warn(`[news-engine] market check ${u} failed: ${err instanceof Error ? err.message : String(err)}`);
      return neutral;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** May this check read the desk / broker for `u`? Warm → yes; cold → only while the tick's budget lasts. */
  private admit(u: string): boolean {
    const t = this.wallClock();
    const last = this.readAt.get(u);
    const warm = last !== undefined && t - last < MARKET_CHECK_WARM_MS;
    if (!warm) {
      if (this.coldUsed >= this.maxColdFetchesPerTick) return false;
      this.coldUsed++;
    }
    this.readAt.set(u, t);
    if (this.readAt.size > 500) this.readAt.delete(this.readAt.keys().next().value as string);
    return true;
  }

  /** The last closed 15m bar's close within 2 h; else the live price. */
  private async priceNow(desk: DeskReads | null, u: string, now: Date): Promise<number | null> {
    if (!desk) return null;
    const p = pos(await desk.priceAt(u, now).catch(() => null));
    if (p !== null) return p;
    return desk.ltp ? pos(await desk.ltp(u, now).catch(() => null)) : null;
  }

  /**
   * Daily ATR and the anchor close, both up to the last session that ENDED at or before the story (trading
   * calendar): an evening story anchors on that day's close, a mid-session one on the previous session's (the
   * story's own session is not inside its own yardstick). The anchor close is the price at the story when it is
   * older than the 15m cache. news-impact's store first (stocks: candles 1d; NIFTY / BANKNIFTY: mbm), else the
   * broker daily loader (indices / MCX with no store) when the fetch is admitted.
   */
  private async yardstick(daily: DailyReads | null, u: string, since: Date, venue: UnderlyingVenue, fetchAllowed: boolean): Promise<Yard> {
    const anchor = lastSessionEnded(this.clock, venue.calendar, since);
    const anchorStart = anchor?.dayStart ?? new Date(istDayStart(since).getTime() - DAY);
    const before = new Date(anchorStart.getTime() + DAY);
    const res = daily ? await daily.dailyBars(u, before, MARKET_CHECK_ATR_DAYS).catch(() => null) : null;
    const rows = Array.isArray(res) ? res : [];
    const atr = pos(atrOf(rows));
    if (atr !== null) return { atr, lastClose: pos(rows[rows.length - 1]?.close) };
    return fetchAllowed ? this.infoYardstick(u, since, istDate(anchorStart), before) : NO_YARD;
  }

  private infoYardstick(u: string, since: Date, anchorYmd: string, before: Date): Promise<Yard> {
    const key = `${u}|${anchorYmd}`;
    const hit = this.infoAtr.get(key);
    if (hit) return hit;
    const p = (async (): Promise<Yard> => {
      const refs = this.lazy<RefReads>(SETUP_WATCH_MARKET);
      const info = this.lazy<InfoDailyReads>(SIGNAL_INFO_BARS);
      if (!refs || !info) return NO_YARD;
      const ref = await refs.underlyingRef(u, since);
      if (!ref) return NO_YARD;
      const raw = await info.daily(ref.exchange, ref.token, new Date(before.getTime() - INFO_DAILY_LOOKBACK_MS), before);
      const rows = (Array.isArray(raw) ? raw : [])
        .filter((d) => typeof d.day === 'string' && d.day <= anchorYmd && [d.high, d.low, d.close].every((x) => Number.isFinite(Number(x))))
        .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
        .slice(-MARKET_CHECK_ATR_DAYS)
        .map((d) => ({ high: Number(d.high), low: Number(d.low), close: Number(d.close) }));
      return { atr: pos(atrOf(rows)), lastClose: pos(rows[rows.length - 1]?.close) };
    })().catch(() => NO_YARD);
    this.infoAtr.set(key, p);
    // A failed / empty answer is not kept: the next check asks again.
    void p.then((v) => {
      if (v.atr === null) this.infoAtr.delete(key);
    });
    if (this.infoAtr.size > 500) this.infoAtr.delete(this.infoAtr.keys().next().value as string);
    return p;
  }

  /**
   * OI change at nearby strikes: the near expiry (strictly after today — on expiry day the next one) of the
   * underlying's own options exchange, CE+PE with strike within ±NEAR_STRIKE_PCT of the price now; each contract's
   * latest snapshot ≤ now (≤ OI_FRESH_MS old while the venue is open, else ≤ OI_LOOKBACK_MS) vs its latest ≤ since
   * (≤ OI_LOOKBACK_MS), summed over contracts present on both sides. null when there is no price, no fresh chain,
   * or no baseline.
   */
  private async oiChange(u: string, venue: UnderlyingVenue, since: Date, now: Date, price: number | null): Promise<number | null> {
    if (pos(price) === null) return null;
    const lo = (price as number) * (1 - NEAR_STRIKE_PCT);
    const hi = (price as number) * (1 + NEAR_STRIKE_PCT);
    let open = false;
    try {
      open = this.clock.isOpen(venue.calendar, now);
    } catch {
      open = false;
    }
    const nowFrom = new Date(now.getTime() - (open ? OI_FRESH_MS : OI_LOOKBACK_MS));
    const expiryFrom = new Date(istDayStart(now).getTime() + DAY);
    const rows = await this.prisma.$queryRaw<Array<{ now_sum: unknown; then_sum: unknown }>>`
      WITH near AS (
        SELECT MIN(i.expiry) AS e FROM instruments i
        WHERE i.name = ${u} AND i.exchange = ${venue.options} AND i."optionType" IN ('CE','PE') AND i.expiry >= ${expiryFrom}
      ), opts AS (
        SELECT i.id FROM instruments i, near
        WHERE i.name = ${u} AND i.exchange = ${venue.options} AND i."optionType" IN ('CE','PE') AND i.expiry = near.e
          AND i.strike >= ${lo} AND i.strike <= ${hi}
      ), now_oi AS (
        SELECT DISTINCT ON (o."instrumentId") o."instrumentId", o.oi FROM oi_snapshots o JOIN opts ON opts.id = o."instrumentId"
        WHERE o.timestamp <= ${now} AND o.timestamp >= ${nowFrom}
        ORDER BY o."instrumentId", o.timestamp DESC
      ), then_oi AS (
        SELECT DISTINCT ON (o."instrumentId") o."instrumentId", o.oi FROM oi_snapshots o JOIN opts ON opts.id = o."instrumentId"
        WHERE o.timestamp <= ${since} AND o.timestamp >= ${new Date(since.getTime() - OI_LOOKBACK_MS)}
        ORDER BY o."instrumentId", o.timestamp DESC
      )
      SELECT SUM(n.oi)::float8 AS now_sum, SUM(t.oi)::float8 AS then_sum
      FROM now_oi n JOIN then_oi t ON t."instrumentId" = n."instrumentId"`;
    const row = rows?.[0];
    if (!row || row.now_sum === null || row.now_sum === undefined) return null;
    return oiChangeOf(pos(row.then_sum), Number(row.now_sum));
  }

  /** The last INDIAVIX close at or before `now` (mbm_bars_1m), within VIX_LOOKBACK_MS. */
  private async vixAt(now: Date): Promise<number | null> {
    const rows = await this.prisma.$queryRaw<Array<{ close: unknown }>>`
      SELECT close FROM mbm_bars_1m
      WHERE series = 'INDIAVIX' AND ts <= ${now} AND ts >= ${new Date(now.getTime() - VIX_LOOKBACK_MS)}
      ORDER BY ts DESC LIMIT 1`;
    const v = pos(rows?.[0]?.close);
    return v === null ? null : r2(v);
  }

  /** Another module's provider, looked up on use (strict: false) — no module import, no cycle. null when absent. */
  private lazy<T>(token: unknown): T | null {
    try {
      return (this.moduleRef.get(token as never, { strict: false }) as T | undefined) ?? null;
    } catch {
      return null;
    }
  }
}

function validDate(d: unknown): d is Date {
  return d instanceof Date && Number.isFinite(d.getTime());
}
