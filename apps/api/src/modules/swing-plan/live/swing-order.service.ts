import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { SwingPlanOrder } from '@prisma/client';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { istMinutes } from '../../ops-manager/contracts/window';
import { findOrderFill } from '../../sentinel-executor/domain/exit-fill';
import { findOrderByTag, isDeadOrderStatus } from '../../sentinel-executor/domain/exit-order';
import { PLAN_VERSION } from '../domain/rules';
import { price } from '../services/swing-plan-messages';
import { type Env, LIVE_DEPS, type SwingDeps, swingPlanOn } from '../services/swing-plan.deps';
import { SwingOpenCheckService } from '../services/swing-open-check.service';
import { SwingPricesService } from '../services/swing-prices.service';
import { checkLimits, floorToTick, type LimitReason, type LiveSettings, stopPrice } from './live-limits';
import { liveAllowed, LiveSettingsService } from './live-settings.service';
import { type Clock, istDay, marketOpen, REAL_CLOCK, tradingDay } from './market-day';
import { type SwingInstrument, SwingBroker } from './swing-broker';
import { baseName } from './swing-held.port';
import { SwingLiveRepository } from './swing-live.repository';
import { BOOK_LATE_MS, hasStop, heldShares, soldText, SwingStopService } from './swing-stop.service';

const OPEN_MIN = 9 * 60 + 15;
const LAST_BUY_MIN = 15 * 60;
const CLOSE_MIN = 15 * 60 + 35;
const ABOVE_PRICE = 0.005;
const FILL_WAIT_MS = 120_000;
const POLL_MS = 5_000;
/** A sale may go this far below the current price. */
const BELOW_PRICE = 0.01;
/** The day-120 sale is given up here, so the stop can be set again before the close. */
const DAY_120_UNTIL = 15 * 60 + 25;
/** Note on a buy that was under way when the kill switch was used: its shares are sold when they arrive. */
const KILLED = 'kill switch';

const LIMITS: Record<LimitReason, string> = {
  PRICE_TOO_HIGH: 'one share costs more than the money per trade',
  MAX_TOTAL: 'it would pass the total money allowed in trades',
  MAX_PER_DAY: "today's number of buys is used up",
  DAILY_LOSS: "today's loss limit is reached",
  CASH_UNKNOWN: 'the free cash in Angel One could not be read',
  NOT_ENOUGH_CASH: 'it would use cash that must stay free',
};

type Via = 'BUTTON' | 'AUTO';
export type SellVia = 'DAY_120' | 'KILL_SWITCH' | 'OWNER';
const WHY_SOLD: Record<string, string> = { STOP: 'stop', DAY_120: 'day 120', KILL_SWITCH: 'kill switch', OWNER: 'your request' };
export interface BuyPlan { symbol: string; signalId: string; signalDay: string; day: string; qty: number; limitPrice: number; stop: number; instrument: SwingInstrument; settings: LiveSettings }
/** `text` is one line for the owner. */
export interface OrderResult { result: 'PLACED' | 'DUPLICATE' | 'BLOCKED' | 'REJECTED' | 'UNCERTAIN'; text: string }

/** Real buys and sales (spec 16.2, 16.4). Saves before sending, sends once, and treats "no clear answer" as "it may exist". */
@Injectable()
export class SwingOrderService {
  private readonly log = new Logger(SwingOrderService.name);
  private queue: Promise<unknown> = Promise.resolve();
  private following: Promise<void> | null = null;

  constructor(
    private readonly repo: SwingLiveRepository,
    private readonly settings: LiveSettingsService,
    private readonly opens: SwingOpenCheckService,
    private readonly broker: SwingBroker,
    private readonly stops: SwingStopService,
    private readonly prices: SwingPricesService,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
    @Optional() @Inject('SWING_PLAN_CLOCK') private readonly clock: Clock = REAL_CLOCK,
  ) {}

  /** One buy at a time, so two buys can't both fit into the same last bit of a limit. */
  buy(signalId: string, via: Via): Promise<OrderResult> {
    const run = this.queue.then(() => this.place(signalId, via));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Every check of spec 16.2, in its order. Sends nothing. */
  async check(signalId: string, via: Via): Promise<{ ok: true; plan: BuyPlan } | { ok: false; why: string }> {
    const no = (why: string) => ({ ok: false as const, why });
    const now = this.clock.now();
    const switchedOff = this.locked();
    if (switchedOff) return no(switchedOff);
    let settings: LiveSettings;
    try {
      settings = await this.settings.read();
    } catch {
      return no('the settings could not be read');
    }
    if (settings.mode === 'OFF' || (via === 'AUTO' && settings.mode !== 'AUTO')) return no(via === 'AUTO' ? 'automatic buying is off' : 'real buying is off');
    if (!(await this.deps.entryAllowed())) return no('the kill switch is on');
    if (settings.paused) return no('buying is paused');

    const day = tradingDay(now);
    const minute = istMinutes(now);
    if (!day || minute < OPEN_MIN || minute >= LAST_BUY_MIN) return no('real buying works from 9:15 to 15:00 on trading days');
    const signal = await this.repo.signal(signalId);
    if (!signal || signal.result !== 'BUY' || signal.settled) return no('this signal is finished');
    if (signal.choice === 'SKIP') return no('you skipped it');
    const [open] = await this.opens.check([signal], now);
    if (open?.verdict !== 'BUY') return no(open?.verdict === 'SKIP' ? 'it opened more than 2% down' : 'its opening price could not be checked');

    const [trades, waiting] = await Promise.all([this.repo.openTrades(), this.repo.unsettled()]);
    if (trades.some((t) => t.symbol === signal.symbol)) return no('the plan already holds it');
    if (trades.some((t) => !hasStop(t))) return no('a stock already bought has no stop yet');
    if (waiting.some((o) => o.side === 'BUY' && o.day < day)) return no('nobody knows yet whether an older buy went through');
    if (waiting.some((o) => o.symbol === signal.symbol && o.signalId !== signalId)) return no('an older order for it is not settled');
    const instrument = await this.broker.instrument(signal.symbol);
    if (!instrument) return no('its Angel One details were not found');
    if (!instrument.tradingsymbol.endsWith('-EQ')) return no('it is not in the normal NSE series, so it could not be sold at once');

    const limitPrice = floorToTick(open.ltp * (1 + ABOVE_PRICE), instrument.tick);
    const [buysToday, closed, freeCash] = await Promise.all([this.repo.buysOn(day), this.repo.closedOn(day), this.broker.freeCash()]);
    const limits = checkLimits(settings, {
      price: limitPrice,
      freeCash,
      buysToday,
      used: trades.reduce((sum, t) => sum + (t.qty - t.sold) * t.buy, 0) + waiting.filter((o) => o.side === 'BUY').reduce((sum, o) => sum + o.qty * o.limitPrice, 0),
      lossToday: -closed.reduce((sum, t) => sum + t.soldValue - t.sold * t.buy, 0),
    });
    if (!limits.ok) return no(LIMITS[limits.reason]);
    return { ok: true, plan: { symbol: signal.symbol, signalId, signalDay: signal.day, day, qty: limits.qty, limitPrice, stop: stopPrice(limitPrice, instrument.tick), instrument, settings } };
  }

  private async place(signalId: string, via: Via): Promise<OrderResult> {
    const checked = await this.check(signalId, via);
    if (!checked.ok) return { result: 'BLOCKED', text: `Not bought: ${checked.why}.` };
    const { symbol, signalDay, day, qty, limitPrice, instrument, settings } = checked.plan;
    const tag = `sw${signalId.replace(/[^A-Za-z0-9]/g, '').slice(-18)}`;
    const order = await this.repo.claim({ key: `${PLAN_VERSION}:${signalDay}:${symbol}`, signalId, symbol, ...instrument, side: 'BUY', via, day, qty, limitPrice, tag, settings });
    if (!order) return { result: 'DUPLICATE', text: `${symbol}: already ordered. Nothing was sent again.` };

    const answer = await this.broker.placeAndFind({ tradingsymbol: instrument.tradingsymbol, token: instrument.token, side: 'BUY', qty, limitPrice }, tag, () => this.changedMind(signalId), this.clock.sleep);
    this.log.warn(`[swing-plan] ${via} buy ${qty} ${symbol} at ${limitPrice} (${tag}): ${answer.status}`);
    switch (answer.status) {
      case 'PLACED':
        await this.repo.updateOrder(order.id, { status: 'PLACED', brokerOrderId: answer.orderId });
        this.followSoon();
        return { result: 'PLACED', text: `Order sent: buy ${qty} ${symbol} at up to ${price(limitPrice)}.` };
      case 'UNCERTAIN':
        await this.repo.updateOrder(order.id, { status: 'UNCERTAIN', note: (await this.deps.entryAllowed()) ? answer.message : KILLED });
        this.followSoon();
        return { result: 'UNCERTAIN', text: `${symbol}: Angel One gave no clear answer, so the order may exist. Check the Angel One app. It will not be sent again.` };
      case 'REJECTED':
        await this.repo.updateOrder(order.id, { status: 'REJECTED', note: answer.message });
        return { result: 'REJECTED', text: `${symbol}: Angel One refused the order: ${answer.message}` };
      case 'NOT_SENT':
        await this.repo.updateOrder(order.id, { status: 'FAILED', note: answer.message });
        return { result: 'BLOCKED', text: `Not bought: ${answer.message}.` };
    }
  }

  /** The last look before sending: the checks take some seconds, and a Skip or Pause in that time counts. */
  private async changedMind(signalId: string): Promise<string | null> {
    const off = this.locked();
    if (off) return off;
    if (!(await this.deps.entryAllowed())) return 'the kill switch is on';
    const s = await this.settings.read().catch(() => null);
    if (!s) return 'the settings could not be read';
    if (s.paused || s.mode === 'OFF') return 'buying was switched off';
    return (await this.repo.signal(signalId))?.choice === 'SKIP' ? 'you skipped it' : null;
  }

  /**
   * Sells what the plan still holds of one trade, never more. Works while real buying is locked. The stop is cancelled
   * first, and set again when nothing was sold.
   */
  async sell(tradeId: string, via: SellVia): Promise<OrderResult> {
    let stopTouched = false;
    const done = await this.stops.locked(async (): Promise<OrderResult> => {
      const no = (why: string): OrderResult => ({ result: 'BLOCKED', text: `Not sold: ${why}.` });
      const t = await this.repo.trade(tradeId);
      if (!t || t.exitDay) return no('the trade is already closed');
      const orders = await this.repo.ordersOf(t.id);
      const open = await this.repo.unsettled();
      if (open.some((o) => o.signalId === t.id && o.side === 'SELL' && o.via !== 'STOP')) return no('a sale is already under way');
      if (!marketOpen(this.clock.now())) return no('the market is closed');
      const quote = (await this.prices.quotes([t.symbol])).get(t.symbol);
      if (!quote) return no('its price could not be read');
      const shares = await this.broker.shares();
      const most = shares ? shares.get(baseName(t.tradingsymbol)) ?? 0 : Infinity;
      if (!most) return no('Angel One shows no such shares');
      stopTouched = true;
      if (!(await this.stops.remove(t))) return no('its stop could not be cancelled');
      // The stop may have sold some just now.
      const left = await this.repo.trade(t.id);
      if (!left || left.exitDay) return no('its stop has already sold it');
      const qty = Math.min(heldShares(left), most);

      const n = orders.filter((o) => o.side === 'SELL').length;
      const tag = `sx${n.toString(36)}${t.id.slice(-16)}`;
      const { symbol, tradingsymbol, token, tick } = t;
      const limitPrice = floorToTick(quote.ltp * (1 - BELOW_PRICE), tick);
      const order = await this.repo.claim({ key: `${t.id}:SELL:${n}`, signalId: t.id, symbol, tradingsymbol, token, tick, side: 'SELL', via, day: istDay(this.clock.now()), qty, limitPrice, tag });
      if (!order) return no('a sale is already under way');
      const answer = await this.broker.placeAndFind({ tradingsymbol, token, side: 'SELL', qty, limitPrice }, tag, async () => null, this.clock.sleep);
      this.log.warn(`[swing-plan] ${via} sale ${qty} ${symbol} at ${limitPrice} (${tag}): ${answer.status}`);
      if (answer.status === 'PLACED') {
        await this.repo.updateOrder(order.id, { status: 'PLACED', brokerOrderId: answer.orderId });
        return { result: 'PLACED', text: `Order sent: sell ${qty} ${symbol} at ${price(limitPrice)} or more.` };
      }
      await this.repo.updateOrder(order.id, { status: answer.status === 'NOT_SENT' ? 'FAILED' : answer.status, note: answer.message });
      if (answer.status === 'UNCERTAIN') return { result: 'UNCERTAIN', text: `${symbol}: Angel One gave no clear answer about the sale, and the stock has no stop now. Check the Angel One app.` };
      return answer.status === 'REJECTED' ? { result: 'REJECTED', text: `${symbol}: Angel One refused the sale: ${answer.message}` } : no(answer.message);
    });
    if (done.result === 'PLACED' || done.result === 'UNCERTAIN') this.followSoon();
    else if (stopTouched) await this.stops.ensureStop(tradeId);
    return done;
  }

  /** The kill switch: cancels unfilled buys and sells every real trade. Shares bought meanwhile are sold when they arrive. */
  async sellAll(): Promise<{ attempted: number; sent: number }> {
    for (const o of await this.repo.unsettled()) {
      if (o.side !== 'BUY') continue;
      await this.repo.updateOrder(o.id, { note: KILLED });
      if (o.brokerOrderId) await this.broker.cancel(o.brokerOrderId);
    }
    const trades = await this.repo.openTrades();
    // Marked first, so the 5-minute look tries again whatever happens here.
    for (const t of trades) await this.repo.updateTrade(t.id, { killSale: true });
    let sent = 0;
    for (const t of trades) {
      try {
        if ((await this.sell(t.id, 'KILL_SWITCH')).result === 'PLACED') sent++;
      } catch (err) {
        this.log.error(`[swing-plan] kill switch, ${t.symbol}: ${err instanceof Error ? err.message : err}`);
      }
    }
    this.followSoon();
    return { attempted: trades.length, sent };
  }

  private locked(): string | null {
    if (!swingPlanOn(this.env)) return 'the swing plan is switched off';
    if (!liveAllowed(this.env)) return 'real buying is locked on the server';
    return this.env.LIVE_TRADING_ENABLED === 'true' ? null : 'live trading is off for the whole app';
  }

  /** Also finds orders left behind by a restart. Runs even when buying is locked: a sent order must be followed. */
  @Cron('* 9-15 * * 1-5', { name: 'swing-plan-orders', timeZone: 'Asia/Kolkata' })
  async minute(): Promise<void> {
    if (bootJobsEnabled()) await this.follow();
  }

  private followSoon(): void {
    void this.follow().catch((err) => this.log.error(`[swing-plan] following orders failed: ${err instanceof Error ? err.message : err}`));
  }

  /** Reads the order book until today's orders are settled. Orders still unclear after 4 minutes are left to the next minute's run. */
  follow(): Promise<void> {
    this.following ??= this.followAll().finally(() => {
      this.following = null;
    });
    return this.following;
  }

  private async followAll(): Promise<void> {
    const until = this.clock.now().getTime() + 2 * FILL_WAIT_MS;
    for (;;) {
      const today = istDay(this.clock.now());
      const waiting = (await this.repo.unsettled()).filter((o) => o.day === today);
      if (!waiting.length) return;
      const book = await this.broker.orders();
      let cancelled = false;
      if (book) for (const o of waiting) cancelled = (await this.settle(o, book)) || cancelled;
      const fresh = (o: SwingPlanOrder) => this.clock.now().getTime() - o.createdAt.getTime() < 2 * FILL_WAIT_MS;
      if (!waiting.some(fresh) && !(cancelled && this.clock.now().getTime() < until)) return;
      await this.clock.sleep(POLL_MS);
    }
  }

  /** True when it asked Angel One to cancel the order, so the book should be read again soon. */
  private async settle(o: SwingPlanOrder, book: unknown[]): Promise<boolean> {
    const id = o.brokerOrderId ?? findOrderByTag(book, o.tag)?.orderId;
    const mine = id ? findOrderFill(book, id) : null;
    if (!id || !mine) {
      // By now the order book is complete: an order that is not in it never existed.
      // A sale waits less: its shares have no stop meanwhile.
      const complete = istMinutes(this.clock.now()) >= CLOSE_MIN || (o.side === 'SELL' && this.clock.now().getTime() - o.createdAt.getTime() >= BOOK_LATE_MS);
      if (complete && !o.brokerOrderId) await this.close(o, 'CANCELLED', "it is not in Angel One's order book");
      return false;
    }
    if (!o.brokerOrderId) await this.repo.updateOrder(o.id, { status: 'PLACED', brokerOrderId: id });
    const filled = mine.status === 'complete' ? mine.filledQty ?? o.qty : mine.filledQty ?? 0;
    if (mine.status === 'complete' || (isDeadOrderStatus(mine.status) && filled > 0)) {
      await (o.side === 'BUY' ? this.bought(o, filled, mine.averagePrice ?? o.limitPrice) : this.sold(o, filled, mine.averagePrice ?? o.limitPrice));
    } else if (isDeadOrderStatus(mine.status)) {
      await this.close(o, mine.status === 'rejected' ? 'REJECTED' : 'CANCELLED', mine.text || 'not filled in time');
    } else if (this.overdue(o)) {
      await this.broker.cancel(id);
      return true;
    }
    return false;
  }
  private overdue(o: SwingPlanOrder): boolean {
    if (o.via === 'STOP') return false;
    const now = this.clock.now();
    return o.via === 'DAY_120' ? istMinutes(now) >= DAY_120_UNTIL : now.getTime() - o.createdAt.getTime() >= FILL_WAIT_MS;
  }

  private async bought(o: SwingPlanOrder, qty: number, paid: number): Promise<void> {
    const t = await this.repo.fillBuy(o, qty, paid, stopPrice(paid, o.tick));
    if (!t) return;
    const killed = o.note === KILLED;
    if (killed) {
      await this.repo.updateTrade(t.id, { killSale: true });
      await this.sell(t.id, 'KILL_SWITCH');
    }
    await this.tell(o, `BOUGHT ${t.qty} ${o.symbol} at ${price(t.buy)}. ${killed ? 'The kill switch is on, so it is being sold.' : await this.stopAgain(t.id)}`);
  }
  private async sold(o: SwingPlanOrder, qty: number, at: number): Promise<void> {
    const t = await this.repo.fillSell(o, qty, at);
    if (!t) return;
    await this.tell(o, `${soldText(t, qty, at, WHY_SOLD[o.via])}${t.exitDay ? '' : ` ${await this.stopAgain(t.id)}`}`);
  }
  private async stopAgain(tradeId: string): Promise<string> {
    const ok = (await this.stops.ensureStop(tradeId)) === 'ACTIVE';
    const t = await this.repo.trade(tradeId);
    return ok && t ? `Stop set at ${price(t.stopPrice)}.` : 'There is NO STOP yet.';
  }

  private async close(o: SwingPlanOrder, status: 'REJECTED' | 'CANCELLED', why: string): Promise<void> {
    if (!(await this.repo.updateOrder(o.id, { status, note: why }))) return;
    if (o.side === 'BUY') return this.tell(o, `${o.symbol} was not bought: ${why}.`);
    const stop = await this.stopAgain(o.signalId);
    // A one-day stop always ends with the day; a missing stop sends its own message.
    if (o.via !== 'STOP') await this.tell(o, `${o.symbol} was not sold: ${why}. ${stop}`);
  }
  private async tell(o: SwingPlanOrder, text: string): Promise<void> {
    await this.deps.send(`swing-plan:order:${o.id}`, `SWING PLAN (REAL)\n${text}`);
  }
}
