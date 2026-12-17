import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { SwingPlanOrder, SwingPlanRealTrade } from '@prisma/client';
import { findOrderFill, type OrderFill } from '../../sentinel-executor/domain/exit-fill';
import { findOrderByTag, isDeadOrderStatus } from '../../sentinel-executor/domain/exit-order';
import { price } from '../services/swing-plan-messages';
import { LIVE_DEPS, type SwingDeps } from '../services/swing-plan.deps';
import { SwingPricesService } from '../services/swing-prices.service';
import { floorToTick } from './live-limits';
import { type Clock, istDay, marketOpen, REAL_CLOCK } from './market-day';
import { SwingBroker } from './swing-broker';
import { baseName } from './swing-held.port';
import { SwingLiveRepository } from './swing-live.repository';

/** `stopId` is Angel One's number of the long stop, or one of these. Null: there is no stop. */
const UNCLEAR = '?';
const DAY_ORDER = 'DAY';
/** The sale may go this far below the stop price. */
const BELOW_STOP = 0.02;
const TRIES = 3;

export const hasStop = (t: Pick<SwingPlanRealTrade, 'stopId'>) => t.stopId !== null && t.stopId !== UNCLEAR;
export const heldShares = (t: Pick<SwingPlanRealTrade, 'qty' | 'sold'>) => t.qty - t.sold;
const signed = (x: number) => `${x < 0 ? '-' : '+'}Rs ${Math.abs(Math.round(x)).toLocaleString('en-IN')}`;

/** "SOLD 48 ABC at Rs 331.00 ..." for the owner. `t` is the trade after the sale. */
export function soldText(t: SwingPlanRealTrade, qty: number, at: number, why: string): string {
  const left = heldShares(t);
  return `SOLD ${qty} ${t.symbol} at ${price(at)} (${why}).\n${left ? `${left} shares are left.` : `Result ${signed(t.soldValue - t.sold * t.buy)} before charges.`}`;
}

/** Keeps exactly one stop on every real trade (spec 16.4). Two stops could sell shares the owner bought himself. */
@Injectable()
export class SwingStopService {
  private readonly log = new Logger(SwingStopService.name);
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly repo: SwingLiveRepository,
    private readonly broker: SwingBroker,
    private readonly prices: SwingPricesService,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
    @Optional() @Inject('SWING_PLAN_CLOCK') private readonly clock: Clock = REAL_CLOCK,
  ) {}

  /** Stops and sales change one at a time. `fn` must not call another locked method. */
  locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Checks the trade's stop and sets one when it has none. Also records a sale made by the stop. */
  ensureStop(tradeId: string): Promise<'ACTIVE' | 'MISSING'> {
    return this.locked(() => this.ensure(tradeId));
  }
  /** True when the trade surely has no stop any more. */
  removeStop(tradeId: string): Promise<boolean> {
    return this.locked(async () => {
      const t = await this.repo.trade(tradeId);
      return !t || this.remove(t);
    });
  }

  private async ensure(tradeId: string): Promise<'ACTIVE' | 'MISSING'> {
    const t = await this.repo.trade(tradeId);
    if (!t || t.exitDay) return 'ACTIVE';
    const sells = (await this.repo.unsettled()).filter((o) => o.signalId === t.id && o.side === 'SELL');
    if (sells.some((o) => o.via !== 'STOP')) return 'MISSING';

    const day = sells[0];
    if (day && day.day === istDay(this.clock.now())) {
      if (day.status === 'PLACED' && day.qty === heldShares(t)) return 'ACTIVE';
      if (day.status !== 'PLACED') return this.warn(t, 'the one-day stop got no clear answer. Check the Angel One app');
      if (!(await this.remove(t))) return this.warn(t, 'the old stop could not be cancelled');
    } else if (day) {
      await this.repo.updateOrder(day.id, { status: 'CANCELLED', note: 'its day is over' });
    } else if (t.stopId && t.stopId !== UNCLEAR && t.stopId !== DAY_ORDER) {
      const { state, qty } = await this.broker.stopState(t.stopId);
      if (state === 'ACTIVE' && (qty === null || qty === heldShares(t))) return 'ACTIVE';
      if (state === 'UNKNOWN') return this.warn(t, 'its stop could not be checked');
      if (state === 'ACTIVE' && !(await this.remove(t))) return this.warn(t, 'the old stop could not be cancelled');
      if (state === 'FIRED') return this.fired(t);
    }
    return this.create(t);
  }

  private async create(t: SwingPlanRealTrade): Promise<'ACTIVE' | 'MISSING'> {
    const qty = heldShares(t);
    if (t.stopId === UNCLEAR) {
      const found = await this.broker.findStop(t.token, qty, t.stopPrice);
      if (found === undefined) return this.warn(t, 'its stop may exist, but Angel One does not answer');
      if (found) return this.save(t, found);
    }
    const ltp = (await this.prices.quotes([t.symbol])).get(t.symbol)?.ltp;
    if (ltp && ltp <= t.stopPrice) {
      await this.repo.updateTrade(t.id, { stopId: null });
      return this.warn(t, `the price ${price(ltp)} is already below the stop ${price(t.stopPrice)}`);
    }

    const limit = floorToTick(t.stopPrice * (1 - BELOW_STOP), t.tick);
    const answer = await this.broker.createStop({ tradingsymbol: t.tradingsymbol, token: t.token, qty, trigger: t.stopPrice, limit });
    this.log.warn(`[swing-plan] stop ${qty} ${t.symbol} at ${t.stopPrice}: ${answer.status}`);
    if (answer.status === 'PLACED') return this.save(t, answer.orderId);
    if (answer.status === 'UNCERTAIN') {
      const found = await this.broker.findStop(t.token, qty, t.stopPrice);
      if (found) return this.save(t, found);
      await this.repo.updateTrade(t.id, { stopId: UNCLEAR });
      return this.warn(t, 'Angel One gave no clear answer about the stop');
    }
    await this.repo.updateTrade(t.id, { stopId: null });
    if (answer.status === 'REJECTED' && marketOpen(this.clock.now()) && (await this.dayStop(t, limit))) return 'ACTIVE';
    return this.warn(t, answer.message);
  }

  /** For the buy day, when a long stop is not accepted yet. At most one a day. */
  private async dayStop(t: SwingPlanRealTrade, limitPrice: number): Promise<boolean> {
    const day = istDay(this.clock.now());
    const { tradingsymbol, token, tick, symbol } = t;
    const qty = heldShares(t);
    const tag = `ss${day.slice(4)}${t.id.slice(-14)}`;
    const order = await this.repo.claim({ key: `${t.id}:STOP:${day}`, signalId: t.id, symbol, tradingsymbol, token, tick, side: 'SELL', via: 'STOP', day, qty, limitPrice, tag });
    if (!order) return false;
    const answer = await this.broker.placeAndFind({ tradingsymbol, token, side: 'SELL', qty, limitPrice, trigger: t.stopPrice }, tag, async () => null, this.clock.sleep);
    if (answer.status === 'PLACED') {
      await this.repo.updateOrder(order.id, { status: 'PLACED', brokerOrderId: answer.orderId });
      await this.repo.updateTrade(t.id, { stopId: DAY_ORDER });
      return true;
    }
    await this.repo.updateOrder(order.id, { status: answer.status === 'UNCERTAIN' ? 'UNCERTAIN' : 'REJECTED', note: answer.message });
    return false;
  }

  /** Angel One has sent the stop's sale to the exchange: what came of it? */
  private async fired(t: SwingPlanRealTrade): Promise<'ACTIVE' | 'MISSING'> {
    const qty = heldShares(t);
    const book = (await this.broker.orders()) as Record<string, unknown>[] | null;
    if (!book) return this.warn(t, 'its stop was used, but the result could not be read');
    const own = new Set((await this.repo.ordersOf(t.id)).map((o) => o.tag));
    const row = book.find((r) => String(r.symboltoken) === t.token && r.transactiontype === 'SELL' && Number(r.quantity) === qty && !own.has(String(r.ordertag ?? '')));
    const sale = row ? findOrderFill(book, String(row.orderid)) : null;
    if (sale && sale.status !== 'complete' && !isDeadOrderStatus(sale.status)) return 'ACTIVE';
    if (sale) {
      const left = await this.recordStopSale(t, sale);
      if (left.exitDay) return 'ACTIVE';
      if (!sale.filledQty) await this.warn(t, `its stop was used, but Angel One did not sell: ${sale.text || sale.status}`);
      return this.create(left);
    }
    const shares = await this.broker.shares();
    if (!shares || (shares.get(baseName(t.tradingsymbol)) ?? 0) < qty) return this.warn(t, 'its stop was used, but no sale was found. Check the Angel One app');
    return marketOpen(this.clock.now()) ? this.warn(t, 'its stop was used, but the shares are still there') : this.create(t);
  }
  private async recordStopSale(t: SwingPlanRealTrade, sale: OrderFill): Promise<SwingPlanRealTrade> {
    await this.repo.updateTrade(t.id, { stopId: null });
    const qty = sale.status === 'complete' ? heldShares(t) : sale.filledQty ?? 0;
    const at = sale.averagePrice ?? t.stopPrice;
    const after = qty ? await this.repo.recordSale(t.id, qty, at, 'STOP', istDay(this.clock.now())) : null;
    if (after) await this.tell(`swing-plan:sold:${t.id}:${after.sold}`, soldText(after, qty, at, 'stop'));
    return after ?? { ...t, stopId: null };
  }

  /** Cancels the stop and looks whether it is really gone. Call it inside `locked`. */
  async remove(t: SwingPlanRealTrade): Promise<boolean> {
    if (!t.stopId) return true;
    if (t.stopId === DAY_ORDER) return this.removeDayStop(t);
    let id: string | null | undefined = t.stopId;
    if (id === UNCLEAR) id = await this.broker.findStop(t.token, heldShares(t), t.stopPrice);
    if (id === undefined) return false;
    if (id) {
      await this.broker.cancelStop(id, t.token);
      if (!(await this.until(async () => (await this.broker.stopState(id)).state === 'GONE'))) return false;
    }
    await this.repo.updateTrade(t.id, { stopId: null });
    return true;
  }
  private async removeDayStop(t: SwingPlanRealTrade): Promise<boolean> {
    const order = (await this.repo.unsettled()).find((o) => o.signalId === t.id && o.via === 'STOP');
    if (order) {
      if (!order.brokerOrderId) return false;
      await this.broker.cancel(order.brokerOrderId, 'STOPLOSS');
      if (!(await this.until(() => this.endedUnsold(order)))) return false;
      await this.repo.updateOrder(order.id, { status: 'CANCELLED', note: 'cancelled by the app' });
    }
    await this.repo.updateTrade(t.id, { stopId: null });
    return true;
  }
  private async endedUnsold(o: SwingPlanOrder): Promise<boolean> {
    const book = (await this.broker.orders()) ?? [];
    const id = o.brokerOrderId ?? findOrderByTag(book, o.tag)?.orderId;
    const row = id ? findOrderFill(book, id) : null;
    return !!row && isDeadOrderStatus(row.status) && !row.filledQty;
  }
  private async until(done: () => Promise<boolean>): Promise<boolean> {
    for (let i = 0; i < TRIES; i++) {
      if (i) await this.clock.sleep(1000);
      if (await done()) return true;
    }
    return false;
  }

  private async save(t: SwingPlanRealTrade, stopId: string): Promise<'ACTIVE'> {
    await this.repo.updateTrade(t.id, { stopId });
    return 'ACTIVE';
  }
  private async warn(t: SwingPlanRealTrade, why: string): Promise<'MISSING'> {
    await this.tell(`swing-plan:stop:${t.id}`, `URGENT\n${heldShares(t)} ${t.symbol} may have no stop at Rs ${t.stopPrice}: ${why}.\nThe app keeps trying. No new real buys until this is fixed.`);
    return 'MISSING';
  }
  private async tell(key: string, text: string): Promise<void> {
    await this.deps.send(key, `SWING PLAN (REAL)\n${text}`);
  }
}
