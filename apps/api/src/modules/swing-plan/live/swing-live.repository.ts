import { Injectable } from '@nestjs/common';
import { Prisma, type SwingPlanOrder, type SwingPlanRealTrade, type SwingPlanSignal } from '@prisma/client';
import { promisify } from 'util';
import { gunzip } from 'zlib';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { PLAN_VERSION } from '../domain/rules';
import type { Series } from '../domain/types';
import type { LiveMode, LiveSettings } from './live-limits';

const unzip = promisify(gunzip);
const version = PLAN_VERSION;
const UNSETTLED = { in: ['CLAIMED', 'PLACED', 'UNCERTAIN'] };

export type NewOrder = Pick<SwingPlanOrder, 'key' | 'signalId' | 'symbol' | 'tradingsymbol' | 'token' | 'tick' | 'side' | 'via' | 'day' | 'qty' | 'limitPrice' | 'tag'> & { settings?: LiveSettings };
export type OrderPatch = Partial<Pick<SwingPlanOrder, 'status' | 'note' | 'brokerOrderId' | 'fillQty' | 'fillPrice'>>;

/** Real-money settings, orders and trades of the swing plan. */
@Injectable()
export class SwingLiveRepository {
  constructor(private readonly prisma: PrismaService) {}

  async settings(): Promise<LiveSettings | null> {
    const r = await this.prisma.swingPlanSettings.findUnique({ where: { id: 1 } });
    return r && { mode: r.mode as LiveMode, paused: r.paused, perTrade: r.perTrade, maxTotal: r.maxTotal, maxPerDay: r.maxPerDay, keepFree: r.keepFree, dailyLoss: r.dailyLoss };
  }
  async saveSettings(before: LiveSettings, after: LiveSettings, userId: string): Promise<void> {
    const json = (s: LiveSettings) => ({ ...s }) as Prisma.InputJsonObject;
    await this.prisma.$transaction([
      this.prisma.swingPlanSettings.upsert({ where: { id: 1 }, create: { id: 1, ...after }, update: after }),
      this.prisma.swingPlanSettingsHistory.create({ data: { userId, before: json(before), after: json(after) } }),
    ]);
  }
  lastChange() {
    return this.prisma.swingPlanSettingsHistory.findFirst({ orderBy: { at: 'desc' }, omit: { id: true, userId: true } });
  }
  /** What must be proven before Automatic: button buys filled, and real trades sold completely. */
  async provenBuys(): Promise<{ buttonBuys: number; sales: number }> {
    const [buttonBuys, sales] = await Promise.all([
      this.prisma.swingPlanOrder.count({ where: { version, side: 'BUY', via: 'BUTTON', status: { in: ['FILLED', 'PARTIAL'] } } }),
      this.prisma.swingPlanRealTrade.count({ where: { version, exitDay: { not: null } } }),
    ]);
    return { buttonBuys, sales };
  }

  signal(id: string): Promise<SwingPlanSignal | null> {
    return this.prisma.swingPlanSignal.findFirst({ where: { id, version } });
  }
  async setChoice(id: string, choice: 'BUY' | 'SKIP'): Promise<void> {
    await this.prisma.swingPlanSignal.update({ where: { id }, data: { choice } });
  }
  /** Rupees traded on the last stored day, per stock. */
  async tradedValues(symbols: string[]): Promise<Map<string, number>> {
    const rows = await this.prisma.swingPlanSeries.findMany({ where: { symbol: { in: symbols } } });
    const out = new Map<string, number>();
    for (const r of rows) {
      const { days } = JSON.parse((await unzip(r.data)).toString('utf8')) as Pick<Series, 'days'>;
      const last = days[days.length - 1];
      out.set(r.symbol, last.c * last.v);
    }
    return out;
  }

  /** Saves a new order, or null when its key was used before. */
  async claim({ settings, ...o }: NewOrder): Promise<SwingPlanOrder | null> {
    try {
      return await this.prisma.swingPlanOrder.create({ data: { ...o, version, status: 'CLAIMED', settings: settings ? { ...settings } : undefined } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null;
      throw err;
    }
  }
  async hasOrder(signalId: string): Promise<boolean> {
    return (await this.prisma.swingPlanOrder.count({ where: { version, signalId } })) > 0;
  }
  unsettled(): Promise<SwingPlanOrder[]> {
    return this.prisma.swingPlanOrder.findMany({ where: { version, status: UNSETTLED }, orderBy: { createdAt: 'asc' } });
  }
  /** False when the order was already settled by someone else. */
  async updateOrder(id: string, data: OrderPatch): Promise<boolean> {
    return (await this.prisma.swingPlanOrder.updateMany({ where: { id, status: UNSETTLED }, data })).count === 1;
  }
  /** Settles a buy and opens its real trade together, or null when that was already done. */
  fillBuy(o: SwingPlanOrder, qty: number, price: number, stopPrice: number): Promise<SwingPlanRealTrade | null> {
    return this.prisma.$transaction(async (tx) => {
      const data = { status: qty < o.qty ? 'PARTIAL' : 'FILLED', fillQty: qty, fillPrice: price };
      if ((await tx.swingPlanOrder.updateMany({ where: { id: o.id, status: UNSETTLED }, data })).count !== 1) return null;
      return tx.swingPlanRealTrade.create({
        data: { id: o.signalId, version, symbol: o.symbol, tradingsymbol: o.tradingsymbol, token: o.token, tick: o.tick, buyDay: o.day, qty, buy: price, stopPrice },
      });
    });
  }
  openTrades(): Promise<SwingPlanRealTrade[]> {
    return this.prisma.swingPlanRealTrade.findMany({ where: { version, exitDay: null } });
  }
  closedOn(day: string): Promise<SwingPlanRealTrade[]> {
    return this.prisma.swingPlanRealTrade.findMany({ where: { version, exitDay: day } });
  }
  /** Buys sent on `day` that were not refused or cancelled. */
  buysOn(day: string): Promise<number> {
    return this.prisma.swingPlanOrder.count({ where: { version, side: 'BUY', day, status: { notIn: ['REJECTED', 'CANCELLED', 'FAILED'] } } });
  }
}
