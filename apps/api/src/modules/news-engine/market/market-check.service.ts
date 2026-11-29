import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { DeskMarketAdapter } from '../../desk-manager/adapters/desk-market.adapter';
import { NewsImpactRepository } from '../../news-impact/news-impact.repository';
import { atrOf } from '../../news-impact/domain/reaction';
import { SETUP_WATCH_MARKET, type WatchRef } from '../../ai-setups/services/setup-watch.service';
import { SIGNAL_INFO_BARS } from '../../signal-intake/services/signal-outcome.service';
import { istDate, istDayStart } from '../../trade-sentinel/services/oi-read.service';
import type { MarketCheck } from '../domain/news-engine.types';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** The whole check for one underlying is time-boxed to this; a read still pending at the deadline counts as missing. */
export const MARKET_CHECK_BUDGET_MS = 2_000;
/** Daily sessions read for the ATR yardstick (atrOf uses the last 14 true ranges). */
export const MARKET_CHECK_ATR_DAYS = 20;
/** "Nearby strikes" = the near expiry's options within this fraction of the price now. */
export const NEAR_STRIKE_PCT = 0.02;
/** An OI snapshot (either side of the change) may be this old — covers a long weekend, not a stale week. */
export const OI_LOOKBACK_MS = 4 * DAY;
/** The latest INDIAVIX close may be this old (weekend / holiday). */
export const VIX_LOOKBACK_MS = 5 * DAY;
/** Broker daily bars fetched for the ATR fallback (sessions + holidays before the story's day). */
const INFO_DAILY_LOOKBACK_MS = 40 * DAY;

export type MarketCheckMissing = 'price' | 'atr' | 'trend' | 'oi' | 'vix';

/**
 * MarketCheck plus which inputs were missing. `moveAtr` (0) and `trend15m` ('FLAT') are non-null in the shared
 * type, so a missing price / ATR / trend reads as "no move" / "flat" — `missing` says it was not measured, and the
 * thread agent must not read a 0 listed here as "nothing priced in".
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
  dailyBars(symbol: string, before: Date, days?: number): Promise<DailyRow[]>;
}
interface RefReads {
  underlyingRef(underlying: string, now: Date): Promise<WatchRef | null>;
}
interface InfoDailyReads {
  daily(exchange: string, token: string, from: Date, to: Date): Promise<Array<{ day: string; high: number; low: number; close: number }>>;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const r4 = (n: number) => Math.round(n * 10_000) / 10_000;
const pos = (n: unknown): number | null => {
  const v = n === null || n === undefined ? NaN : Number(n);
  return Number.isFinite(v) && v > 0 ? v : null;
};

/** Signed move from `from` to `to` in ATRs (2 dp); null without both prices or a positive ATR. */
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

/**
 * Market check at call time (news engine Task 4): what the market has already done since a story began, so the
 * thread agent can judge "priced in". Inputs: the desk's 15m bar cache (price, 15m trend — 15 m is the smallest
 * unit; reading a last price is fine), daily bars for the ATR yardstick (news-impact's store, else the broker
 * daily loader), the near expiry's option OI at strikes within ±2 % of the price now (oi_snapshots), and the last
 * INDIAVIX close (mbm_bars_1m).
 *
 * Every other module's service is reached lazily through ModuleRef (strict: false), so the news-engine module
 * imports none of them and no module cycle forms. The check is time-boxed (MARKET_CHECK_BUDGET_MS) and never
 * throws: a missing or slow read leaves its field null (oi, vix) or neutral (moveAtr 0, trend FLAT) and is listed
 * in `missing`.
 */
@Injectable()
export class MarketCheckService {
  private readonly logger = new Logger('NewsMarketCheck');
  /** Test seam: the per-underlying time box. */
  budgetMs = MARKET_CHECK_BUDGET_MS;
  /** Broker-daily ATR fallback, memoised per (underlying, story IST day): the yardstick only changes once a day. */
  private readonly infoAtr = new Map<string, Promise<{ atr: number | null; lastClose: number | null }>>();

  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly prisma: PrismaService,
  ) {}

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
      const desk = this.lazy<DeskReads>(DeskMarketAdapter);
      const daily = this.lazy<DailyReads>(NewsImpactRepository);

      const priceNowP = this.priceNow(desk, u, now);
      const [priceAtSince, priceNow, trendText, yard, oi, vix] = await Promise.all([
        settle(desk ? desk.priceAt(u, since) : Promise.resolve(null), deadline, null),
        settle(priceNowP, deadline, null),
        settle(desk ? desk.trend15m(u, now) : Promise.resolve(null), deadline, null),
        settle(this.yardstick(daily, u, since), deadline, { atr: null, lastClose: null }),
        settle(
          priceNowP.then((p) => this.oiChange(u, since, now, p)),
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

  /** The last closed 15m bar's close within 2 h; else the live price. */
  private async priceNow(desk: DeskReads | null, u: string, now: Date): Promise<number | null> {
    if (!desk) return null;
    const p = pos(await desk.priceAt(u, now).catch(() => null));
    if (p !== null) return p;
    return desk.ltp ? pos(await desk.ltp(u, now).catch(() => null)) : null;
  }

  /**
   * Daily ATR from the sessions BEFORE the story's IST day (the reaction is not inside its own yardstick), plus
   * that last close — the price at the story when it is older than the 15m cache. news-impact's store first
   * (stocks: candles 1d; NIFTY / BANKNIFTY: mbm), else the broker daily loader (indices / MCX with no store).
   */
  private async yardstick(daily: DailyReads | null, u: string, since: Date): Promise<{ atr: number | null; lastClose: number | null }> {
    const dayStart = istDayStart(since);
    const rows = daily ? await daily.dailyBars(u, dayStart, MARKET_CHECK_ATR_DAYS).catch(() => [] as DailyRow[]) : [];
    const atr = pos(atrOf(rows ?? []));
    if (atr !== null) return { atr, lastClose: pos(rows[rows.length - 1]?.close) };
    return this.infoYardstick(u, since);
  }

  private infoYardstick(u: string, since: Date): Promise<{ atr: number | null; lastClose: number | null }> {
    const day = istDate(since);
    const key = `${u}|${day}`;
    const hit = this.infoAtr.get(key);
    if (hit) return hit;
    const p = (async () => {
      const refs = this.lazy<RefReads>(SETUP_WATCH_MARKET);
      const info = this.lazy<InfoDailyReads>(SIGNAL_INFO_BARS);
      if (!refs || !info) return { atr: null, lastClose: null };
      const ref = await refs.underlyingRef(u, since);
      if (!ref) return { atr: null, lastClose: null };
      const dayStart = istDayStart(since);
      const raw = await info.daily(ref.exchange, ref.token, new Date(dayStart.getTime() - INFO_DAILY_LOOKBACK_MS), dayStart);
      const rows = (raw ?? [])
        .filter((d) => typeof d.day === 'string' && d.day < day && [d.high, d.low, d.close].every((x) => Number.isFinite(Number(x))))
        .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
        .slice(-MARKET_CHECK_ATR_DAYS)
        .map((d) => ({ high: Number(d.high), low: Number(d.low), close: Number(d.close) }));
      return { atr: pos(atrOf(rows)), lastClose: pos(rows[rows.length - 1]?.close) };
    })().catch(() => ({ atr: null, lastClose: null }));
    this.infoAtr.set(key, p);
    // A failed / empty answer is not kept: the next check asks again.
    void p.then((v) => {
      if (v.atr === null) this.infoAtr.delete(key);
    });
    if (this.infoAtr.size > 500) this.infoAtr.delete(this.infoAtr.keys().next().value as string);
    return p;
  }

  /**
   * OI change at nearby strikes: the near expiry's CE+PE contracts with strike within ±NEAR_STRIKE_PCT of the
   * price now; each contract's latest snapshot ≤ now vs its latest ≤ since (both within OI_LOOKBACK_MS), summed
   * over contracts present on both sides. null when there is no price, no chain, or no baseline.
   */
  private async oiChange(u: string, since: Date, now: Date, price: number | null): Promise<number | null> {
    if (pos(price) === null) return null;
    const lo = (price as number) * (1 - NEAR_STRIKE_PCT);
    const hi = (price as number) * (1 + NEAR_STRIKE_PCT);
    const rows = await this.prisma.$queryRaw<Array<{ now_sum: unknown; then_sum: unknown }>>`
      WITH near AS (
        SELECT MIN(i.expiry) AS e FROM instruments i
        WHERE i.name = ${u} AND i."optionType" IN ('CE','PE') AND i.expiry >= ${istDayStart(now)}
      ), opts AS (
        SELECT i.id FROM instruments i, near
        WHERE i.name = ${u} AND i."optionType" IN ('CE','PE') AND i.expiry = near.e AND i.strike >= ${lo} AND i.strike <= ${hi}
      ), now_oi AS (
        SELECT DISTINCT ON (o."instrumentId") o."instrumentId", o.oi FROM oi_snapshots o JOIN opts ON opts.id = o."instrumentId"
        WHERE o.timestamp <= ${now} AND o.timestamp >= ${new Date(now.getTime() - OI_LOOKBACK_MS)}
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
