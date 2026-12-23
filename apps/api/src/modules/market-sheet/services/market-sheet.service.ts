import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { promisify } from 'util';
import { gunzip } from 'zlib';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { buildDaySheet, clueSheet, roomAt, type ClueInput, type ClueSheet, type DaySheet, type Room, type SheetBar } from '../domain/day-sheet';
import { fillPlan, type FilledPlan } from '../domain/fill-plan';
import { buildToday, type Bar15, type TodaySheet } from '../domain/today-sheet';
import { stitchFutures } from '../domain/stitch-futures';
import { analysisMinuteFilter } from '../../market-hub/candles/session-sql';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import { mcxProxyParent } from '../../signal-trader/domain/mcx-chain';
import { SheetOiService, type SheetOi } from './sheet-oi.service';

const unzip = promisify(gunzip);
const KEEP_MS = 60 * 60_000;
const MAX_KEPT = 300;
const CANDLE_MS = 15 * 60_000;
/** Calendar days of 15-minute candles read for the trend. */
const INTRADAY_DAYS = 8;
const DAY_MS = 86_400_000;
/** Recorded minutes are read this far back. */
const LOOK_BACK_DAYS = 90;
/** A day with fewer recorded minutes than this is a gap in the recording, not a session. */
const MIN_MINUTES = 200;

const istYmd = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(0, 10).replace(/-/g, '');

type Levels =
  | ({ status: 'present'; /** The instrument the lines belong to (a mini may use its big contract). */ from: string; price: number; priceFrom: 'live' | 'last close' } & DaySheet & Room)
  | { status: 'unavailable'; reason: string };
type Today = ({ status: 'present' } & TodaySheet) | { status: 'unavailable'; reason: string };
export interface SignalSheet {
  mode: 'shadow';
  levels: Levels;
  today: Today;
  oi: SheetOi;
  clues: ClueSheet;
  /** The missing SL / target worked out; absent without the contract's and the underlying's live price. */
  plan?: FilledPlan;
}

/**
 * The market sheet, part 1 (2026-12-23): daily trend and levels, only from prices the app already stores — never a
 * broker call, so it cannot be throttled. Stocks: the swing plan's nightly NSE file (`swing_plan_series`). Indices and
 * MCX futures: the recorded minutes (`candles_1m`).
 * MARKET_SHEET=shadow records it beside the signal judge's decision; the judge does not see it. Unset = off.
 */
@Injectable()
export class MarketSheetService {
  private readonly kept = new Map<string, { at: number; sheet: DaySheet; from: string }>();

  /** Today's part per name, good until the next 15-minute candle closes. */
  private readonly intraday = new Map<string, { slot: number; today: Today }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly oi: SheetOiService,
  ) {}

  /** Never throws: a failed read is an `unavailable` with its reason. Null = switched off. */
  async forSignal(
    s: ClueInput & { underlying: string; strike?: number | null; expiry?: string | null },
    livePrice: number | null,
    now: Date,
    contract?: { price: number; tick: number; expiry: string | null },
  ): Promise<SignalSheet | null> {
    if (process.env.MARKET_SHEET !== 'shadow') return null;
    const page = this.levels(s.underlying, livePrice, now).then(async (levels) => ({ levels, today: await this.today(s.underlying, now) }));
    const [{ levels, today }, oi] = await Promise.all([page, this.oi.read(s.underlying, s.expiry ?? null, livePrice, now)]);
    const sheet: SignalSheet = { mode: 'shadow', levels, today, oi, clues: clueSheet(s) };
    if (contract && contract.price > 0 && livePrice !== null && livePrice > 0) {
      const has = levels.status === 'present';
      sheet.plan = fillPlan({
        signal: { ...s, strike: s.strike ?? null },
        ...contract,
        index: s.underlying.trim().toUpperCase() in INDEX_UNDERLYINGS,
        now,
        spot: livePrice,
        atr: has ? levels.atr14 : null,
        levels: has ? levels.levels : [],
        walls: oi.status === 'present' ? [oi.callWall, oi.putWall].filter((w): w is number => typeof w === 'number' && w > 0) : [],
      });
    }
    return sheet;
  }

  /** Reads a name's page ahead of need. OI is not read here: the hub stores it every 3 minutes by itself. */
  async prepare(underlying: string, now: Date): Promise<void> {
    await this.levels(underlying, null, now);
    await this.today(underlying, now);
  }

  private async today(underlying: string, now: Date): Promise<Today> {
    const name = underlying.trim().toUpperCase();
    const slot = Math.floor(now.getTime() / CANDLE_MS);
    const hit = this.intraday.get(name);
    if (hit?.slot === slot) return hit.today;
    try {
      let found: TodaySheet | null = null;
      for (const n of [name, mcxProxyParent(name)]) {
        const line = n && !found ? await this.priceLine(n, now) : null;
        if (line) found = buildToday(await this.closed15m(line, now), istYmd(now.getTime()));
      }
      const today: Today = found ? { status: 'present', ...found } : { status: 'unavailable', reason: `the app has recorded no closed 15-minute candle of ${name} today` };
      if (this.intraday.size >= MAX_KEPT) this.intraday.clear();
      this.intraday.set(name, { slot, today });
      return today;
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /** The recorded line of a name: the index, the commodity's nearest future, or the NSE share. */
  private async priceLine(name: string, now: Date): Promise<{ exchange: string; token: string } | null> {
    const index = INDEX_UNDERLYINGS[name];
    if (index) return { exchange: index.exchange, token: index.token };
    const select = { exchange: true, token: true } as const;
    return (
      (await this.prisma.instrument.findFirst({
        where: { name, exchange: 'MCX', optionType: null, symbol: { endsWith: 'FUT' }, expiry: { gte: new Date(now.getTime() - DAY_MS) } },
        orderBy: { expiry: 'asc' },
        select,
      })) ?? (await this.prisma.instrument.findFirst({ where: { exchange: 'NSE', symbol: `${name}-EQ` }, select }))
    );
  }

  /** Closed 15-minute candles from the recorded session minutes, oldest first. */
  private closed15m(line: { exchange: string; token: string }, now: Date): Promise<Bar15[]> {
    const until = new Date(Math.floor(now.getTime() / CANDLE_MS) * CANDLE_MS);
    return this.prisma.$queryRaw<Bar15[]>`
      SELECT to_char(b AT TIME ZONE 'Asia/Kolkata', 'YYYYMMDD') AS d, to_char(b AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') AS t, o, h, l, c FROM (
        SELECT date_bin('15 minutes', ts, '2000-01-01T00:00:00Z'::timestamptz) AS b, (array_agg(open ORDER BY ts))[1]::float8 AS o,
               max(high)::float8 AS h, min(low)::float8 AS l, (array_agg(close ORDER BY ts DESC))[1]::float8 AS c
        FROM "candles_1m"
        WHERE exchange = ${line.exchange} AND token = ${line.token} AND ts >= ${new Date(until.getTime() - INTRADAY_DAYS * DAY_MS)} AND ts < ${until}${analysisMinuteFilter(line.exchange)}
        GROUP BY b
      ) x ORDER BY b`;
  }

  private async levels(underlying: string, livePrice: number | null, now: Date): Promise<Levels> {
    try {
      const { sheet, from } = await this.daySheet(underlying.trim().toUpperCase(), now.getTime());
      const live = livePrice !== null && livePrice > 0;
      const price = live ? livePrice : sheet.close;
      return { status: 'present', from, price, priceFrom: live ? 'live' : 'last close', ...sheet, ...roomAt(sheet, price) };
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private async daySheet(symbol: string, now: number): Promise<{ sheet: DaySheet; from: string }> {
    const hit = this.kept.get(symbol);
    if (hit && now - hit.at < KEEP_MS) return hit;
    const found = await this.build(symbol, now);
    if (!found) throw new Error(`no or too few stored daily prices for ${symbol}`);
    if (this.kept.size >= MAX_KEPT) this.kept.clear();
    this.kept.set(symbol, { at: now, ...found });
    return found;
  }

  private async build(symbol: string, now: number): Promise<{ sheet: DaySheet; from: string } | null> {
    const index = INDEX_UNDERLYINGS[symbol];
    if (index) {
      const days = await this.recordedDays(index.exchange, [index.token], now);
      const sheet = buildDaySheet((days.get(index.token) ?? []).filter((b) => b.d < istYmd(now)));
      return sheet && { sheet, from: symbol };
    }
    for (const name of [symbol, mcxProxyParent(symbol)]) {
      const sheet = name ? await this.commodity(name, now) : null;
      if (sheet) return { sheet, from: name as string };
    }
    const row = await this.prisma.swingPlanSeries.findUnique({ where: { symbol }, select: { data: true } });
    const sheet = row && buildDaySheet((JSON.parse((await unzip(row.data)).toString('utf8')) as { days: SheetBar[] }).days);
    return sheet && { sheet, from: symbol };
  }

  private async commodity(name: string, now: number): Promise<DaySheet | null> {
    const futures = await this.prisma.instrument.findMany({
      where: { name, exchange: 'MCX', optionType: null, symbol: { endsWith: 'FUT' }, expiry: { gte: new Date(now - LOOK_BACK_DAYS * DAY_MS) } },
      orderBy: { expiry: 'asc' },
      select: { token: true, expiry: true },
      take: 6,
    });
    if (!futures.length) return null;
    const tokens = futures.map((f) => f.token);
    const days = await this.recordedDays('MCX', tokens, now);
    const nights = await this.overnightPrices(tokens, now);
    // A month with no recording at all is not a link in the chain: leaving it in would stop the join.
    const months = futures.flatMap((f) => {
      const bars = days.get(f.token) ?? [];
      const overnight = nights.get(f.token) ?? {};
      return f.expiry && (bars.length || Object.keys(overnight).length) ? [{ expiry: istYmd(f.expiry.getTime()), bars, overnight }] : [];
    });
    return buildDaySheet(stitchFutures(months, istYmd(now)));
  }

  /** Per MCX token and IST day: the first price recorded before 09:00, i.e. the last trade of the session before. */
  private async overnightPrices(tokens: string[], now: number): Promise<Map<string, Record<string, number>>> {
    const rows = await this.prisma.$queryRaw<Array<{ token: string; d: string; p: number }>>`
      SELECT token, to_char(ts AT TIME ZONE 'Asia/Kolkata', 'YYYYMMDD') AS d, (array_agg(open ORDER BY ts))[1]::float8 AS p
      FROM "candles_1m"
      WHERE exchange = 'MCX' AND token IN (${Prisma.join(tokens)}) AND ts >= ${new Date(now - LOOK_BACK_DAYS * DAY_MS)}
        AND (ts AT TIME ZONE 'Asia/Kolkata')::time < '09:00'::time
      GROUP BY token, d`;
    const out = new Map<string, Record<string, number>>();
    for (const { token, d, p } of rows) out.set(token, { ...out.get(token), [d]: p });
    return out;
  }

  /** Daily bars per token from the recorded session minutes, oldest first. */
  private async recordedDays(exchange: string, tokens: string[], now: number): Promise<Map<string, SheetBar[]>> {
    const rows = await this.prisma.$queryRaw<Array<SheetBar & { token: string }>>`
      SELECT token, to_char(ts AT TIME ZONE 'Asia/Kolkata', 'YYYYMMDD') AS d,
             max(high)::float8 AS h, min(low)::float8 AS l, (array_agg(close ORDER BY ts DESC))[1]::float8 AS c
      FROM "candles_1m"
      WHERE exchange = ${exchange} AND token IN (${Prisma.join(tokens)}) AND ts >= ${new Date(now - LOOK_BACK_DAYS * DAY_MS)}${analysisMinuteFilter(exchange)}
      GROUP BY token, d HAVING count(*) >= ${MIN_MINUTES} ORDER BY token, d`;
    const out = new Map<string, SheetBar[]>();
    for (const { token, d, h, l, c } of rows) out.set(token, [...(out.get(token) ?? []), { d, h, l, c }]);
    return out;
  }
}
