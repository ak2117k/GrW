import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { promisify } from 'util';
import { gunzip } from 'zlib';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { PLAN_VERSION } from '../domain/rules';
import type { Series } from '../domain/types';
import type { ProfitYear } from './clause';
import { type ExitRule, finished, type SignalVerdict, type SwingTrade } from './trade';

const unzip = promisify(gunzip);
export type PickResult = SignalVerdict | 'KILL_SWITCH' | 'NO_SELLERS' | 'NO_PRICE';
export interface Pick { symbol: string; price: number; result: PickResult }
export interface Scan { screenerId: string; day: string; picks: Pick[] }
export interface SavedTrade { id: string; screenerId: string; trade: SwingTrade }
export type Status = 'OFF' | 'RUNNING' | 'RULES_CHANGED';
export interface Screener { id: string; slug: string; name: string; clause: string | null; source: string; report: unknown; status: Status; rule: ExitRule | null; planClause: string | null; startedAt: Date | null }

const json = (x: unknown) => x as Prisma.InputJsonValue;
// The column wins: a renamed stock is moved there.
const toSaved = (r: { id: string; screenerId: string; symbol: string; state: unknown }): SavedTrade => ({ id: r.id, screenerId: r.screenerId, trade: { ...(r.state as SwingTrade), symbol: r.symbol } });
const toScreener = (r: { rule: unknown; status: string }) => r as unknown as Screener;

@Injectable()
export class ScreenerRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ---- screeners ----

  async screeners(): Promise<Screener[]> {
    return (await this.prisma.swingScreener.findMany({ orderBy: { name: 'asc' } })).map(toScreener);
  }
  async screener(id: string): Promise<Screener | null> {
    const r = await this.prisma.swingScreener.findUnique({ where: { id } });
    return r && toScreener(r);
  }
  async running(): Promise<Screener[]> {
    return (await this.prisma.swingScreener.findMany({ where: { status: 'RUNNING' }, orderBy: { startedAt: 'asc' } })).map(toScreener);
  }
  /** Adds a screener or refreshes its name and rules. A list without rules never wipes rules already known. */
  async upsert(s: { slug: string; name: string; clause: string | null; source: 'LOGIN' | 'LINK' }): Promise<string> {
    const known = { name: s.name, ...(s.clause && { clause: s.clause }) };
    return (await this.prisma.swingScreener.upsert({ where: { slug: s.slug }, create: s, update: { ...known, ...(s.source === 'LOGIN' && { source: 'LOGIN' }) } })).id;
  }
  async saveReport(id: string, report: unknown): Promise<void> {
    await this.prisma.swingScreener.update({ where: { id }, data: { report: json(report) } });
  }
  async start(id: string, rule: ExitRule, clause: string, at: Date): Promise<void> {
    await this.prisma.swingScreener.update({ where: { id }, data: { status: 'RUNNING', rule: json(rule), planClause: clause, startedAt: at } });
  }
  async setStatus(id: string, status: Status): Promise<void> {
    await this.prisma.swingScreener.update({ where: { id }, data: { status } });
  }

  // ---- paper trades ----

  async live(): Promise<SavedTrade[]> {
    return (await this.prisma.screenerTrade.findMany({ where: { done: false }, orderBy: { createdAt: 'asc' } })).map(toSaved);
  }
  async trades(screenerId: string): Promise<SavedTrade[]> {
    return (await this.prisma.screenerTrade.findMany({ where: { screenerId }, orderBy: [{ signalDay: 'desc' }, { symbol: 'asc' }] })).map(toSaved);
  }
  async save({ id, trade }: SavedTrade): Promise<void> {
    await this.prisma.screenerTrade.updateMany({ where: { id, done: false }, data: { state: json(trade), done: finished(trade) } });
  }
  async scanned(screenerId: string, day: string): Promise<boolean> {
    return (await this.prisma.screenerScan.count({ where: { screenerId, day } })) > 0;
  }
  async scans(screenerId: string, take: number): Promise<Scan[]> {
    return (await this.prisma.screenerScan.findMany({ where: { screenerId }, orderBy: { day: 'desc' }, take })).map((r) => ({ screenerId, day: r.day, picks: r.picks as unknown as Pick[] }));
  }
  /** The scan, its new trades and the waits they end: all saved, or nothing. */
  async saveScan(scan: Scan, opened: SwingTrade[], changed: SavedTrade[]): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.screenerScan.create({ data: { ...scan, picks: json(scan.picks) } }),
      ...opened.map((t) => this.prisma.screenerTrade.create({ data: { screenerId: scan.screenerId, symbol: t.symbol, signalDay: t.signalDay, state: json(t) } })),
      ...changed.map((c) => this.prisma.screenerTrade.updateMany({ where: { id: c.id, done: false }, data: { state: json(c.trade), done: finished(c.trade) } })),
    ]);
  }

  // ---- prices and company figures ----

  async profits(symbols: string[]): Promise<Map<string, ProfitYear[]>> {
    const out = new Map<string, ProfitYear[]>();
    for (const r of await this.prisma.swingPlanProfit.findMany({ where: { symbol: { in: symbols } } })) out.set(r.symbol, [...(out.get(r.symbol) ?? []), { usableFrom: r.usableFrom, crore: r.crore }]);
    return out;
  }
  async series(symbols: string[]): Promise<Map<string, Series>> {
    const rows = symbols.length ? await this.prisma.swingPlanSeries.findMany({ where: { symbol: { in: symbols } } }) : [];
    const out = new Map<string, Series>();
    for (const r of rows) out.set(r.symbol, { ...JSON.parse((await unzip(r.data)).toString('utf8')), symbol: r.symbol });
    return out;
  }
  /** Every n-th stock that still trades: a fixed, unpicked group to compare with. */
  async sample(count: number): Promise<string[]> {
    const last = (await this.prisma.swingPlanSeries.aggregate({ _max: { lastDay: true } }))._max.lastDay;
    const all = (await this.prisma.swingPlanSeries.findMany({ where: { lastDay: last ?? '' }, select: { symbol: true }, orderBy: { symbol: 'asc' } })).map((r) => r.symbol);
    const every = Math.max(1, Math.floor(all.length / count));
    return all.filter((_, i) => i % every === 0).slice(0, count);
  }
  /** Market strength of the last `take` days, oldest first. */
  async market(take: number): Promise<{ day: string; above: number; total: number }[]> {
    return (await this.prisma.swingPlanDay.findMany({ where: { version: PLAN_VERSION }, orderBy: { day: 'desc' }, take, select: { day: true, above: true, total: true } })).reverse();
  }
}
