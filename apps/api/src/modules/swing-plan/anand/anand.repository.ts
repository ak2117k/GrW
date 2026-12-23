import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { promisify } from 'util';
import { gunzip } from 'zlib';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { Series } from '../domain/types';
import type { ProfitYear } from './anand-rules';
import { type AnandTrade, finished, type SignalVerdict } from './anand-trade';

const unzip = promisify(gunzip);
export type PickResult = SignalVerdict | 'KILL_SWITCH' | 'NO_SELLERS' | 'LOW_CAP';
export interface Pick { symbol: string; price: number; result: PickResult; /** Also passes the four MACD rules of 23 Dec. */ macdRules: boolean }
export interface Scan { day: string; checked: number; unread: number; picks: Pick[] }
export interface SavedTrade { id: string; trade: AnandTrade }

const json = (x: unknown) => x as Prisma.InputJsonValue;
// The column wins: a renamed stock is moved there.
const toSaved = (r: { id: string; symbol: string; state: unknown }): SavedTrade => ({ id: r.id, trade: { ...(r.state as AnandTrade), symbol: r.symbol } });

@Injectable()
export class AnandRepository {
  constructor(private readonly prisma: PrismaService) {}

  async live(): Promise<SavedTrade[]> {
    return (await this.prisma.anandSwingTrade.findMany({ where: { done: false }, orderBy: { createdAt: 'asc' } })).map(toSaved);
  }
  async all(): Promise<SavedTrade[]> {
    return (await this.prisma.anandSwingTrade.findMany({ orderBy: [{ signalDay: 'desc' }, { symbol: 'asc' }] })).map(toSaved);
  }
  async save({ id, trade }: SavedTrade): Promise<void> {
    await this.prisma.anandSwingTrade.updateMany({ where: { id, done: false }, data: { state: json(trade), done: finished(trade) } });
  }
  async scanned(day: string): Promise<boolean> {
    return (await this.prisma.anandSwingScan.count({ where: { day } })) > 0;
  }
  async scans(take: number): Promise<Scan[]> {
    return (await this.prisma.anandSwingScan.findMany({ orderBy: { day: 'desc' }, take })).map((r) => ({ day: r.day, checked: r.checked, unread: r.unread, picks: r.picks as unknown as Pick[] }));
  }
  /** The scan, its new trades and the waits they end: all saved, or nothing. */
  async saveScan(scan: Scan, opened: AnandTrade[], changed: SavedTrade[]): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.anandSwingScan.create({ data: { ...scan, picks: json(scan.picks) } }),
      ...opened.map((t) => this.prisma.anandSwingTrade.create({ data: { symbol: t.symbol, signalDay: t.signalDay, state: json(t) } })),
      ...changed.map((c) => this.prisma.anandSwingTrade.updateMany({ where: { id: c.id, done: false }, data: { state: json(c.trade), done: finished(c.trade) } })),
    ]);
  }
  async profits(): Promise<Map<string, ProfitYear[]>> {
    const out = new Map<string, ProfitYear[]>();
    for (const r of await this.prisma.swingPlanProfit.findMany()) out.set(r.symbol, [...(out.get(r.symbol) ?? []), { usableFrom: r.usableFrom, crore: r.crore }]);
    return out;
  }
  async series(symbols: string[]): Promise<Map<string, Series>> {
    const rows = symbols.length ? await this.prisma.swingPlanSeries.findMany({ where: { symbol: { in: symbols } } }) : [];
    const out = new Map<string, Series>();
    for (const r of rows) out.set(r.symbol, { ...JSON.parse((await unzip(r.data)).toString('utf8')), symbol: r.symbol });
    return out;
  }
}
