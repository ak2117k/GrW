import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { SwingPlanOrder } from '@prisma/client';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { istMinutes, lastDueTradingDay } from '../../ops-manager/contracts/window';
import { findOrderFill } from '../../sentinel-executor/domain/exit-fill';
import { findOrderByTag, isDeadOrderStatus } from '../../sentinel-executor/domain/exit-order';
import { PLAN_VERSION } from '../domain/rules';
import { price } from '../services/swing-plan-messages';
import { type Env, LIVE_DEPS, type SwingDeps, swingPlanOn } from '../services/swing-plan.deps';
import { SwingOpenCheckService } from '../services/swing-open-check.service';
import { checkLimits, floorToTick, type LimitReason, type LiveSettings, stopPrice } from './live-limits';
import { liveAllowed, LiveSettingsService } from './live-settings.service';
import { type SwingInstrument, SwingBroker } from './swing-broker';
import { SwingLiveRepository } from './swing-live.repository';

export interface Clock { now(): Date; sleep(ms: number): Promise<void> }
const REAL_CLOCK: Clock = { now: () => new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

const OPEN_MIN = 9 * 60 + 15;
const LAST_BUY_MIN = 15 * 60;
const CLOSE_MIN = 15 * 60 + 35;
const ABOVE_PRICE = 0.005;
const FILL_WAIT_MS = 120_000;
const POLL_MS = 5_000;
const TAG_WAIT_MS = 3_000;

const LIMITS: Record<LimitReason, string> = {
  PRICE_TOO_HIGH: 'one share costs more than the money per trade',
  MAX_TOTAL: 'it would pass the total money allowed in trades',
  MAX_PER_DAY: "today's number of buys is used up",
  DAILY_LOSS: "today's loss limit is reached",
  CASH_UNKNOWN: 'the free cash in Angel One could not be read',
  NOT_ENOUGH_CASH: 'it would use cash that must stay free',
};

type Via = 'BUTTON' | 'AUTO';
export interface BuyPlan { symbol: string; signalId: string; signalDay: string; day: string; qty: number; limitPrice: number; stop: number; instrument: SwingInstrument; settings: LiveSettings }
/** `text` is one line for the owner. */
export interface BuyResult { result: 'PLACED' | 'DUPLICATE' | 'BLOCKED' | 'REJECTED' | 'UNCERTAIN'; text: string }

const compact = (ymd: string | null) => (ymd ?? '').replace(/-/g, '');
const istDay = (at: Date) => new Date(at.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
/** Today when NSE trades today, else null. */
const tradingDay = (now: Date) => (compact(lastDueTradingDay(now, 0)) === istDay(now) ? istDay(now) : null);

/** Real buys (spec 16.2). Saves before sending, sends once, and treats "no clear answer" as "it may exist". */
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
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
    @Optional() @Inject('SWING_PLAN_CLOCK') private readonly clock: Clock = REAL_CLOCK,
  ) {}

  /** One buy at a time, so two buys can't both fit into the same last bit of a limit. */
  buy(signalId: string, via: Via): Promise<BuyResult> {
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

  private async place(signalId: string, via: Via): Promise<BuyResult> {
    const checked = await this.check(signalId, via);
    if (!checked.ok) return { result: 'BLOCKED', text: `Not bought: ${checked.why}.` };
    const { symbol, signalDay, day, qty, limitPrice, instrument, settings } = checked.plan;
    const tag = `sw${signalId.replace(/[^A-Za-z0-9]/g, '').slice(-18)}`;
    const order = await this.repo.claim({ key: `${PLAN_VERSION}:${signalDay}:${symbol}`, signalId, symbol, ...instrument, side: 'BUY', via, day, qty, limitPrice, tag, settings });
    if (!order) return { result: 'DUPLICATE', text: `${symbol}: already ordered. Nothing was sent again.` };

    let answer = await this.broker.place({ tradingsymbol: instrument.tradingsymbol, token: instrument.token, side: 'BUY', qty, limitPrice }, tag, async () => this.locked() ?? ((await this.deps.entryAllowed()) ? null : 'the kill switch is on'));
    if (answer.status === 'UNCERTAIN') {
      await this.clock.sleep(TAG_WAIT_MS);
      const mine = findOrderByTag((await this.broker.orders()) ?? [], tag);
      if (mine) answer = isDeadOrderStatus(mine.status) ? { status: 'REJECTED', message: mine.text || mine.status } : { status: 'PLACED', orderId: mine.orderId };
    }
    this.log.warn(`[swing-plan] ${via} buy ${qty} ${symbol} at ${limitPrice} (${tag}): ${answer.status}`);
    switch (answer.status) {
      case 'PLACED':
        await this.repo.updateOrder(order.id, { status: 'PLACED', brokerOrderId: answer.orderId });
        this.followSoon();
        return { result: 'PLACED', text: `Order sent: buy ${qty} ${symbol} at up to ${price(limitPrice)}.` };
      case 'UNCERTAIN':
        await this.repo.updateOrder(order.id, { status: 'UNCERTAIN', note: answer.message });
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
    for (;;) {
      const today = istDay(this.clock.now());
      const waiting = (await this.repo.unsettled()).filter((o) => o.day === today);
      if (!waiting.length) return;
      const book = await this.broker.orders();
      if (book) for (const o of waiting) await this.settle(o, book);
      const fresh = (o: SwingPlanOrder) => this.clock.now().getTime() - o.createdAt.getTime() < 2 * FILL_WAIT_MS;
      if (!waiting.some(fresh)) return;
      await this.clock.sleep(POLL_MS);
    }
  }

  private async settle(o: SwingPlanOrder, book: unknown[]): Promise<void> {
    const id = o.brokerOrderId ?? findOrderByTag(book, o.tag)?.orderId;
    const mine = id ? findOrderFill(book, id) : null;
    if (!id || !mine) {
      // By now the order book is complete: an order that is not in it never existed.
      if (istMinutes(this.clock.now()) >= CLOSE_MIN && !o.brokerOrderId) await this.close(o, 'CANCELLED', "it is not in Angel One's order book");
      return;
    }
    if (!o.brokerOrderId) await this.repo.updateOrder(o.id, { status: 'PLACED', brokerOrderId: id });
    const bought = mine.status === 'complete' ? mine.filledQty ?? o.qty : mine.filledQty ?? 0;
    if (mine.status === 'complete' || (isDeadOrderStatus(mine.status) && bought > 0)) {
      const paid = mine.averagePrice ?? o.limitPrice;
      const trade = await this.repo.fillBuy(o, bought, paid, stopPrice(paid, o.tick));
      if (trade) await this.tell(o, `BOUGHT ${trade.qty} ${o.symbol} at ${price(trade.buy)}.`);
    } else if (isDeadOrderStatus(mine.status)) {
      await this.close(o, mine.status === 'rejected' ? 'REJECTED' : 'CANCELLED', mine.text || 'not filled within 2 minutes');
    } else if (this.clock.now().getTime() - o.createdAt.getTime() >= FILL_WAIT_MS) {
      await this.broker.cancel(id);
    }
  }

  private async close(o: SwingPlanOrder, status: 'REJECTED' | 'CANCELLED', why: string): Promise<void> {
    if (await this.repo.updateOrder(o.id, { status, note: why })) await this.tell(o, `${o.symbol} was not bought: ${why}.`);
  }
  private async tell(o: SwingPlanOrder, text: string): Promise<void> {
    await this.deps.send(`swing-plan:order:${o.id}`, `SWING PLAN (REAL)\n${text}`);
  }
}
