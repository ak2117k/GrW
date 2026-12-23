import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { promisify } from 'util';
import { gunzip } from 'zlib';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { buildDaySheet, clueSheet, roomAt, type ClueInput, type ClueSheet, type DaySheet, type Room, type SheetBar } from '../domain/day-sheet';
import { stitchFutures } from '../domain/stitch-futures';
import { analysisMinuteFilter } from '../../market-hub/candles/session-sql';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import { mcxProxyParent } from '../../signal-trader/domain/mcx-chain';
import { SheetOiService, type SheetOi } from './sheet-oi.service';

const unzip = promisify(gunzip);
const KEEP_MS = 60 * 60_000;
const MAX_KEPT = 300;
const DAY_MS = 86_400_000;
/** Recorded minutes are read this far back. */
const LOOK_BACK_DAYS = 90;
/** A day with fewer recorded minutes than this is a gap in the recording, not a session. */
const MIN_MINUTES = 200;

const istYmd = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(0, 10).replace(/-/g, '');

type Levels =
  | ({ status: 'present'; /** The instrument the lines belong to (a mini may use its big contract). */ from: string; price: number; priceFrom: 'live' | 'last close' } & DaySheet & Room)
  | { status: 'unavailable'; reason: string };
export interface SignalSheet {
  mode: 'shadow';
  levels: Levels;
  oi: SheetOi;
  clues: ClueSheet;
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

  constructor(
    private readonly prisma: PrismaService,
    private readonly oi: SheetOiService,
  ) {}

  /** Never throws: a failed read is an `unavailable` with its reason. Null = switched off. */
  async forSignal(s: ClueInput & { underlying: string; expiry?: string | null }, livePrice: number | null, now: Date): Promise<SignalSheet | null> {
    if (process.env.MARKET_SHEET !== 'shadow') return null;
    const [levels, oi] = await Promise.all([this.levels(s.underlying, livePrice, now), this.oi.read(s.underlying, s.expiry ?? null, livePrice, now)]);
    return { mode: 'shadow', levels, oi, clues: clueSheet(s) };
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
