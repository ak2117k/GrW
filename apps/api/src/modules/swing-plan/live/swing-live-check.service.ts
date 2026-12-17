import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { SwingPlanRealTrade } from '@prisma/client';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { TelegramBotClient } from '../../exit-authority/telegram/telegram-bot.client';
import { istMinutes } from '../../ops-manager/contracts/window';
import { HOLD_DAYS } from '../domain/exits';
import { price } from '../services/swing-plan-messages';
import { LIVE_DEPS, type SwingDeps } from '../services/swing-plan.deps';
import { SwingPricesService } from '../services/swing-prices.service';
import { stopPrice } from './live-limits';
import { type Clock, istDay, REAL_CLOCK, tradingDay } from './market-day';
import { SwingBroker } from './swing-broker';
import { baseName } from './swing-held.port';
import { SwingLiveRepository } from './swing-live.repository';
import { SwingOrderService } from './swing-order.service';
import { hasStop, heldShares, soldText, SwingStopService } from './swing-stop.service';

/** Angel One sometimes leaves a held stock out of its answer for some minutes, so missing shares must stay missing this long. */
const GONE_MS = 40 * 60_000;
const WATCH_FROM = 9 * 60 + 20;
const WATCH_TO = 15 * 60 + 10;

/** Looks after real trades (spec 16.4). Works while real buying is locked, and does nothing without real trades. */
@Injectable()
export class SwingLiveCheckService {
  private readonly log = new Logger(SwingLiveCheckService.name);
  /** Trade id -> since when shares are missing. */
  private readonly missing = new Map<string, number>();
  /** Trade id -> seen below its stop at the last look; then the day it was offered for sale. */
  private readonly below = new Map<string, string>();

  constructor(
    private readonly repo: SwingLiveRepository,
    private readonly broker: SwingBroker,
    private readonly stops: SwingStopService,
    private readonly orders: SwingOrderService,
    private readonly prices: SwingPricesService,
    private readonly telegram: TelegramBotClient,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
    @Optional() @Inject('SWING_PLAN_CLOCK') private readonly clock: Clock = REAL_CLOCK,
  ) {}

  // Nest keeps only one @Cron per method.
  @Cron('5 9 * * 1-5', { name: 'swing-plan-check-morning', timeZone: 'Asia/Kolkata' })
  async morningJob(): Promise<void> {
    if (bootJobsEnabled()) await this.check();
  }
  @Cron('40 15 * * 1-5', { name: 'swing-plan-check-evening', timeZone: 'Asia/Kolkata' })
  async eveningJob(): Promise<void> {
    if (bootJobsEnabled()) await this.check();
  }
  @Cron('*/5 9-15 * * 1-5', { name: 'swing-plan-watch', timeZone: 'Asia/Kolkata' })
  async watchJob(): Promise<void> {
    const minute = istMinutes(this.clock.now());
    if (bootJobsEnabled() && minute >= WATCH_FROM && minute <= WATCH_TO) await this.watch();
  }
  @Cron('15 15 * * 1-5', { name: 'swing-plan-day-120', timeZone: 'Asia/Kolkata' })
  async day120Job(): Promise<void> {
    if (bootJobsEnabled()) await this.day120();
  }

  /** Right number of shares and one right stop on every trade. */
  async check(): Promise<void> {
    const trades = await this.open();
    if (!trades.length) return;
    const shares = await this.broker.shares();
    if (!shares) await this.tell('swing-plan:shares', 'Angel One did not give the list of shares, so they could not be checked.');
    for (const t of trades) await this.each(t, () => this.checkOne(t, shares));
  }

  private async checkOne(old: SwingPlanRealTrade, shares: Map<string, number> | null): Promise<void> {
    // Orders end with their day. What an old unclear sale did shows in the number of shares.
    for (const o of await this.repo.unsettled()) {
      if (o.signalId === old.id && o.side === 'SELL' && o.day < istDay(this.clock.now())) await this.repo.updateOrder(o.id, { status: 'CANCELLED', note: 'its day is over' });
    }
    await this.restate(old, shares);
    await this.stops.ensureStop(old.id);
    const t = await this.repo.trade(old.id);
    if (t && !t.exitDay && shares) await this.countShares(t, shares);
  }

  /** After a split, bonus or new name: the stop must use today's price, count and name. */
  private async restate(t: SwingPlanRealTrade, shares: Map<string, number> | null): Promise<void> {
    const facts = await this.repo.splitFacts(t);
    if (!facts) return;
    const now = facts.symbol !== t.symbol ? await this.broker.instrument(facts.symbol) : null;
    const buy = facts.fillPrice * facts.factor;
    const moved = Math.abs(buy / t.buy - 1) > 0.001;
    const qty = Math.round(facts.fillQty / facts.factor);
    const sold = Math.round((t.sold * qty) / t.qty);
    // New shares can arrive days after the price has changed.
    const arrived = facts.factor !== 1 && qty !== t.qty && (shares?.get(baseName((now ?? t).tradingsymbol)) ?? 0) >= qty - sold;
    if (!now && !moved && !arrived) return;
    const ok = await this.stops.locked(async () => {
      if (!(await this.stops.remove(t))) return false;
      await this.repo.updateTrade(t.id, {
        ...(now && { symbol: facts.symbol, ...now }),
        ...(moved && { buy, stopPrice: stopPrice(buy, t.tick) }),
        ...(arrived && { qty, sold }),
      });
      return true;
    });
    const what = [now && `is now called ${facts.symbol}`, moved && `had a split or bonus: the buy price is now ${price(buy)}`, arrived && `now has ${qty - sold} shares`].filter(Boolean).join(', ');
    await this.tell(`swing-plan:restated:${t.id}:${what}`, ok ? `${t.symbol} ${what}. The stop is being replaced.` : `${t.symbol} ${what}, but its old stop could not be cancelled. Check the Angel One app.`);
  }

  /** Shares that stay missing were sold by the owner. */
  private async countShares(t: SwingPlanRealTrade, shares: Map<string, number>): Promise<void> {
    const held = heldShares(t);
    const have = shares.get(baseName(t.tradingsymbol)) ?? 0;
    if (have >= held) return void this.missing.delete(t.id);
    const now = this.clock.now().getTime();
    const since = this.missing.get(t.id) ?? now;
    this.missing.set(t.id, since);
    if (now - since < GONE_MS) return;
    const at = (await this.prices.quotes([t.symbol])).get(t.symbol)?.ltp;
    if (!at) return;
    const { gone, after } = await this.stops.locked(async () => ({
      gone: await this.stops.remove(t),
      after: await this.repo.recordSale(t.id, held - have, at, 'OWNER', istDay(this.clock.now())),
    }));
    this.missing.delete(t.id);
    if (!after) return;
    if (!after.exitDay) await this.stops.ensureStop(t.id);
    const stop = gone ? '' : `\nURGENT: cancel the stop for ${t.symbol} in the Angel One app yourself. The app could not.`;
    await this.tell(`swing-plan:sold:${t.id}:${after.sold}`, `${soldText(after, held - have, at, 'outside the plan; the price is the latest one, not the real one')}${stop}`);
  }

  /** Between the two checks: missing stops, missing shares, and prices below a stop. */
  async watch(): Promise<void> {
    const trades = await this.open();
    if (!trades.length) return;
    if (trades.some((t) => this.missing.has(t.id))) {
      const shares = await this.broker.shares();
      if (shares) for (const t of trades) if (this.missing.has(t.id)) await this.each(t, () => this.countShares(t, shares));
    }
    const quotes = await this.prices.quotes(trades.map((t) => t.symbol));
    for (const t of trades) {
      await this.each(t, async () => {
        const ltp = quotes.get(t.symbol)?.ltp;
        const low = !!ltp && ltp <= t.stopPrice;
        if (low || !hasStop(t)) await this.stops.ensureStop(t.id);
        if (low) await this.offerSale(t.id, ltp);
        else this.below.delete(t.id);
      });
    }
  }

  /** A large fall can jump past the stop. The second look in a row below it asks the owner. */
  private async offerSale(tradeId: string, ltp: number): Promise<void> {
    const t = await this.repo.trade(tradeId);
    if (!t || t.exitDay) return;
    const today = istDay(this.clock.now());
    const seen = this.below.get(t.id);
    this.below.set(t.id, seen === undefined ? 'SEEN' : today);
    if (seen === undefined || seen === today) return;
    await this.telegram.sendMessage(
      `SWING PLAN (REAL)\nURGENT\n${t.symbol} is at ${price(ltp)}, below the stop ${price(t.stopPrice)}, and ${heldShares(t)} shares are still held.`,
      [[{ text: 'Sell now', data: `sw:n:${t.id}` }]],
      'swing-plan',
    );
  }

  async day120(): Promise<void> {
    for (const t of await this.open()) {
      // Today is not processed yet: the buy day is day 1, and today comes after the processed days.
      if ((await this.repo.daysAfter(t.buyDay)) + 2 < HOLD_DAYS || t.buyDay === istDay(this.clock.now())) continue;
      await this.each(t, async () => {
        const r = await this.orders.sell(t.id, 'DAY_120');
        if (r.result !== 'PLACED') await this.tell(`swing-plan:day-120:${t.id}`, `${t.symbol}, day 120: ${r.text}`);
      });
    }
  }

  private async open(): Promise<SwingPlanRealTrade[]> {
    return tradingDay(this.clock.now()) ? this.repo.openTrades() : [];
  }
  /** One trade's fault must not stop the others. */
  private async each(t: SwingPlanRealTrade, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.log.error(`[swing-plan] ${t.symbol}: ${err instanceof Error ? err.message : err}`);
      await this.tell(`swing-plan:check:${t.id}`, `URGENT\n${t.symbol} could not be checked. Look at its shares and stop in the Angel One app.`);
    }
  }
  private async tell(key: string, text: string): Promise<void> {
    await this.deps.send(key, `SWING PLAN (REAL)\n${text}`);
  }
}
