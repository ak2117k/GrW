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
export type TradePatch = Partial<Pick<SwingPlanRealTrade, 'stopId' | 'stopPrice' | 'stopOk' | 'killSale' | 'fallFactor' | 'buy' | 'qty' | 'sold' | 'symbol' | 'tradingsymbol' | 'token' | 'tick'>>;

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
    const out = new Map<string, number>();
    for (const [symbol, { days }] of await this.series(symbols)) {
      const last = days[days.length - 1];
      out.set(symbol, last.c * last.v);
    }
    return out;
  }
  private async series(symbols: string[]): Promise<Map<string, Pick<Series, 'days'>>> {
    const rows = await this.prisma.swingPlanSeries.findMany({ where: { symbol: { in: symbols } } });
    return new Map(await Promise.all(rows.map(async (r) => [r.symbol, JSON.parse((await unzip(r.data)).toString('utf8'))] as const)));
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
  ordersOf(tradeId: string): Promise<SwingPlanOrder[]> {
    return this.prisma.swingPlanOrder.findMany({ where: { version, signalId: tradeId }, orderBy: { createdAt: 'asc' } });
  }
  /** Settles a sell order and takes its shares off the trade together, or null when that was already done. */
  fillSell(o: SwingPlanOrder, qty: number, price: number): Promise<SwingPlanRealTrade | null> {
    return this.prisma.$transaction(async (tx) => {
      const data = { status: qty < o.qty ? 'PARTIAL' : 'FILLED', fillQty: qty, fillPrice: price };
      if ((await tx.swingPlanOrder.updateMany({ where: { id: o.id, status: UNSETTLED }, data })).count !== 1) return null;
      return sell(tx, o.signalId, qty, price, o.via, o.day);
    });
  }
  /** A sale without an order of ours: the long stop, or the owner himself. */
  recordSale(tradeId: string, qty: number, price: number, reason: string, day: string): Promise<SwingPlanRealTrade | null> {
    return this.prisma.$transaction((tx) => sell(tx, tradeId, qty, price, reason, day));
  }
  trade(id: string): Promise<SwingPlanRealTrade | null> {
    return this.prisma.swingPlanRealTrade.findFirst({ where: { id, version } });
  }
  /** Only while the trade is open. False when it is closed. */
  async updateTrade(id: string, data: TradePatch): Promise<boolean> {
    return (await this.prisma.swingPlanRealTrade.updateMany({ where: { id, exitDay: null }, data })).count === 1;
  }
  /** What the buy order got, the price factor of splits since the signal day (1 = none), and the stock's name today. */
  async splitFacts(t: SwingPlanRealTrade): Promise<{ factor: number; fillPrice: number; fillQty: number; symbol: string } | null> {
    const [order, signal] = await Promise.all([this.prisma.swingPlanOrder.findFirst({ where: { version, signalId: t.id, side: 'BUY' } }), this.signal(t.id)]);
    if (!order?.fillPrice || !signal) return null;
    const bar = (await this.series([signal.symbol])).get(signal.symbol)?.days.find((d) => d.d === signal.day);
    return { factor: bar ? bar.c / signal.close : 1, fillPrice: order.fillPrice, fillQty: order.fillQty, symbol: signal.symbol };
  }
  /** Processed trading days after `day`. */
  daysAfter(day: string): Promise<number> {
    return this.prisma.swingPlanDay.count({ where: { version, day: { gt: day } } });
  }
  openTrades(): Promise<SwingPlanRealTrade[]> {
    return this.prisma.swingPlanRealTrade.findMany({ where: { version, exitDay: null } });
  }
  /** Newest first, each with the paper trade of the same signal. */
  async realTrades() {
    const trades = await this.prisma.swingPlanRealTrade.findMany({ where: { version }, orderBy: [{ buyDay: 'desc' }, { symbol: 'asc' }] });
    const paper = await this.prisma.swingPlanTrade.findMany({ where: { version, signalId: { in: trades.map((t) => t.id) } }, select: { signalId: true, buy: true, lastClose: true, exitPrice: true } });
    const twin = new Map(paper.map((p) => [p.signalId, p]));
    return trades.map((t) => ({ ...t, paper: twin.get(t.id) ?? null }));
  }
  closedOn(day: string): Promise<SwingPlanRealTrade[]> {
    return this.prisma.swingPlanRealTrade.findMany({ where: { version, exitDay: day } });
  }
  /** Buys sent on `day` that were not refused or cancelled. */
  buysOn(day: string): Promise<number> {
    return this.prisma.swingPlanOrder.count({ where: { version, side: 'BUY', day, status: { notIn: ['REJECTED', 'CANCELLED', 'FAILED'] } } });
  }
}

async function sell(tx: Prisma.TransactionClient, id: string, qty: number, price: number, reason: string, day: string): Promise<SwingPlanRealTrade | null> {
  // The row is locked by this update, so two sales at once are added one after the other.
  if ((await tx.swingPlanRealTrade.updateMany({ where: { id, exitDay: null }, data: { sold: { increment: qty }, soldValue: { increment: qty * price } } })).count !== 1) return null;
  const t = await tx.swingPlanRealTrade.findUniqueOrThrow({ where: { id } });
  return t.sold < t.qty ? t : tx.swingPlanRealTrade.update({ where: { id }, data: { exitDay: day, reason, stopId: null } });
}
