import { Injectable } from '@nestjs/common';
import { promisify } from 'util';
import { gunzip } from 'zlib';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { buildDaySheet, clueSheet, roomAt, type ClueInput, type ClueSheet, type DaySheet, type Room, type SheetBar } from '../domain/day-sheet';

const unzip = promisify(gunzip);
const KEEP_MS = 60 * 60_000;
const MAX_KEPT = 300;

type Levels =
  | ({ status: 'present'; price: number; priceFrom: 'live' | 'last close' } & DaySheet & Room)
  | { status: 'unavailable'; reason: string };
export interface SignalSheet {
  mode: 'shadow';
  levels: Levels;
  clues: ClueSheet;
}

/**
 * The market sheet, part 1 (2026-12-23): daily trend and levels for any NSE stock, read from the daily prices the
 * swing plan already stores every night (`swing_plan_series`) — never a broker call, so it cannot be throttled.
 * MARKET_SHEET=shadow records it beside the signal judge's decision; the judge does not see it. Unset = off.
 */
@Injectable()
export class MarketSheetService {
  private readonly kept = new Map<string, { at: number; sheet: DaySheet }>();

  constructor(private readonly prisma: PrismaService) {}

  /** Never throws: a failed read is an `unavailable` with its reason. Null = switched off. */
  async forSignal(s: ClueInput & { underlying: string }, livePrice: number | null, now: Date): Promise<SignalSheet | null> {
    if (process.env.MARKET_SHEET !== 'shadow') return null;
    const clues = clueSheet(s);
    try {
      const sheet = await this.daySheet(s.underlying.trim().toUpperCase(), now.getTime());
      const live = livePrice !== null && livePrice > 0;
      const price = live ? livePrice : sheet.close;
      return { mode: 'shadow', levels: { status: 'present', price, priceFrom: live ? 'live' : 'last close', ...sheet, ...roomAt(sheet, price) }, clues };
    } catch (err) {
      return { mode: 'shadow', levels: { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) }, clues };
    }
  }

  private async daySheet(symbol: string, now: number): Promise<DaySheet> {
    const hit = this.kept.get(symbol);
    if (hit && now - hit.at < KEEP_MS) return hit.sheet;
    const row = await this.prisma.swingPlanSeries.findUnique({ where: { symbol }, select: { data: true } });
    if (!row) throw new Error(`no stored daily prices for ${symbol}`);
    const sheet = buildDaySheet((JSON.parse((await unzip(row.data)).toString('utf8')) as { days: SheetBar[] }).days);
    if (!sheet) throw new Error(`too few daily prices for ${symbol}`);
    if (this.kept.size >= MAX_KEPT) this.kept.clear();
    this.kept.set(symbol, { at: now, sheet });
    return sheet;
  }
}
