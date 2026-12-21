import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { sendOpsAlert } from '../../common/utils/ops-alert';
import { findOrderByTag, isDeadOrderStatus, limitFallbackPrice, tickRupees } from '../sentinel-executor/domain/exit-order';
import { type Clock, marketOpen, REAL_CLOCK } from '../swing-plan/live/market-day';
import { SwingBroker } from '../swing-plan/live/swing-broker';
import { baseName } from '../swing-plan/live/swing-held.port';

/** The limit sits this far under the last price, so it fills like a market order but never much lower. */
export const SELL_BELOW_PCT = 0.5;
const PRICE_MAX_AGE_MS = 2 * 60_000;
const STATUS_WAIT_MS = 2_500;

export interface StockSellResult {
  /** SOLD: filled. WAITING: at the exchange, not filled yet. UNCERTAIN: the order may exist, so check Angel One. */
  status: 'SOLD' | 'WAITING' | 'REJECTED' | 'UNCERTAIN';
  symbol: string;
  qty: number;
  limitPrice: number;
  orderId: string | null;
  message: string;
}
export interface StockSellDeps { clock: Clock; send(key: string, text: string): Promise<boolean>; owner(): string }
const LIVE: StockSellDeps = { clock: REAL_CLOCK, send: (key, text) => sendOpsAlert(key, text), owner: () => (process.env.HUB_OWNER_USER_ID ?? '').trim() };

type Row = Record<string, unknown>;
const num = (v: unknown) => Number(v) || 0;

/** Shares of `symbol` in today's sell orders: whole orders while they live, the filled part once they are dead. */
export function soldToday(orders: unknown[], symbol: string): number {
  return (orders as Row[])
    .filter((o) => String(o.transactiontype).toUpperCase() === 'SELL' && ['NSE', 'BSE'].includes(String(o.exchange).toUpperCase()) && baseName(String(o.tradingsymbol ?? '')) === baseName(symbol))
    .reduce((sum, o) => sum + (isDeadOrderStatus(String(o.status ?? o.orderstatus ?? '')) ? num(o.filledshares) : num(o.quantity)), 0);
}

/**
 * The owner sells shares he holds, from the Portfolio page. Only the controller may call this: the AI exits and the
 * desk manager use ManualExitService, which refuses NSE stocks, and must never sell his holdings.
 */
@Injectable()
export class StockSellService {
  private readonly log = new Logger(StockSellService.name);
  private readonly busy = new Set<string>();
  /** Stocks whose last order got no clear answer. Not sent again until a restart. */
  private readonly unclear = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly broker: SwingBroker,
    @Optional() @Inject('STOCK_SELL_DEPS') private readonly deps: StockSellDeps = LIVE,
  ) {}

  async sell(userId: string, trackerId: string, qty: unknown): Promise<StockSellResult> {
    // The broker session is the owner's, so nobody else's request may reach it.
    if (!userId || userId !== this.deps.owner()) throw new ForbiddenException('Only the account owner can sell from here');
    if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1) throw new BadRequestException('Quantity must be a whole number of shares');
    const t = await this.prisma.tradeTracker.findUnique({ where: { id: trackerId } });
    if (!t || t.userId !== userId) throw new NotFoundException('Holding not found');
    if (t.status !== 'OPEN' || t.kind !== 'HOLDING' || t.exchange.toUpperCase() !== 'NSE') throw new UnprocessableEntityException('Only NSE shares you still hold can be sold here');
    if (qty > t.qty) throw new UnprocessableEntityException(`You hold ${t.qty} shares of ${t.symbol}`);

    const now = this.deps.clock.now();
    if (!marketOpen(now)) throw new UnprocessableEntityException('The NSE is closed');
    if (!t.lastLtp || now.getTime() - t.updatedAt.getTime() > PRICE_MAX_AGE_MS) throw new UnprocessableEntityException('No fresh price for this stock. Try again in a minute');
    if (this.unclear.has(t.symbol)) throw new ConflictException('The last order for this stock got no clear answer. Check it in Angel One');
    if (this.busy.has(t.symbol)) throw new ConflictException('A sale of this stock is already being sent');
    this.busy.add(t.symbol);
    try {
      return await this.send(t, qty, now);
    } finally {
      this.busy.delete(t.symbol);
    }
  }

  private async send(t: { id: string; symbol: string; token: string; lastLtp: number | null }, qty: number, now: Date): Promise<StockSellResult> {
    const master = await this.prisma.instrument.findFirst({ where: { exchange: 'NSE', symbol: t.symbol, token: t.token }, select: { tickSize: true } });
    const limitPrice = master?.tickSize ? limitFallbackPrice('SELL', t.lastLtp!, SELL_BELOW_PCT, tickRupees(master.tickSize, 'NSE')) : null;
    if (!limitPrice) throw new UnprocessableEntityException(`The price step of ${t.symbol} is not known`);

    const [shares, orders] = [await this.broker.shares(), await this.broker.orders()];
    if (!shares || !orders) throw new ServiceUnavailableException('Angel One did not answer. Nothing was sent');
    const left = (shares.get(baseName(t.symbol)) ?? 0) - soldToday(orders, t.symbol);
    if (qty > left) throw new UnprocessableEntityException(`Angel One shows ${Math.max(0, left)} shares of ${t.symbol} left to sell after today's orders`);

    const tag = `ss${now.getTime().toString(36)}${t.id.slice(-8)}`;
    this.log.warn(`[stock-sell] owner sells ${qty} ${t.symbol} at limit ${limitPrice}, tag ${tag}`);
    const order = { tradingsymbol: t.symbol, token: t.token, side: 'SELL' as const, qty, limitPrice };
    const placed = await this.broker.placeAndFind(order, tag, async () => null, (ms) => this.deps.clock.sleep(ms));

    const result = (status: StockSellResult['status'], orderId: string | null, message: string): StockSellResult => ({ status, symbol: t.symbol, qty, limitPrice, orderId, message });
    let out: StockSellResult;
    if (placed.status === 'PLACED') {
      // Angel One can accept an order and refuse it a moment later, for example without DDPI or TPIN approval.
      await this.deps.clock.sleep(STATUS_WAIT_MS);
      const mine = findOrderByTag((await this.broker.orders()) ?? [], tag);
      if (mine && isDeadOrderStatus(mine.status)) out = result('REJECTED', placed.orderId, mine.text || mine.status);
      else if (mine?.status === 'complete') out = result('SOLD', placed.orderId, 'Sold');
      else out = result('WAITING', placed.orderId, mine?.status ?? 'Sent, status not read yet');
    } else if (placed.status === 'UNCERTAIN') {
      this.unclear.add(t.symbol);
      out = result('UNCERTAIN', null, `No clear answer: ${placed.message}. Check Angel One before trying again`);
    } else {
      out = result('REJECTED', null, placed.message);
    }
    this.log.warn(`[stock-sell] ${t.symbol} ${out.status} order ${out.orderId ?? '-'}: ${out.message}`);
    void this.deps.send(`stock-sell:${tag}`, `SELL ${qty} ${t.symbol} at limit Rs ${limitPrice}: ${out.status}. ${out.message}`).catch(() => undefined);
    return out;
  }
}
