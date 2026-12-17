import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { SwingPlanOrder, SwingPlanRealTrade } from '@prisma/client';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { type InlineButton, TelegramBotClient } from '../../exit-authority/telegram/telegram-bot.client';
import { istMinutes } from '../../ops-manager/contracts/window';
import { HOLD_DAYS } from '../domain/exits';
import { price } from '../services/swing-plan-messages';
import { LIVE_DEPS, type SwingDeps } from '../services/swing-plan.deps';
import { SwingPricesService } from '../services/swing-prices.service';
import { stopPrice } from './live-limits';
import { type Clock, istDay, marketOpen, REAL_CLOCK, tradingDay } from './market-day';
import { SwingBroker } from './swing-broker';
import { baseName } from './swing-held.port';
import { SwingLiveRepository } from './swing-live.repository';
import { SwingOrderService } from './swing-order.service';
import { heldShares, soldText, SwingStopService } from './swing-stop.service';

/** Angel One sometimes leaves a held stock out of its answer for some minutes, so missing shares must stay missing this long. */
const GONE_MS = 40 * 60_000;
const GONE_LOOKS = 3;
const WATCH_FROM = 9 * 60 + 20;
/** After the 15:40 check, so a restart at that time misses nothing. */
const WATCH_TO = 15 * 60 + 55;

/** What only the owner can say. The buttons are sw:a:<trade>:<answer>. */
const QUESTIONS = {
  BUY: [['Yes, I have the shares', 'got'], ['No, not bought', 'none']],
  SALE: [['Yes, sold', 'used'], ['No, still held', 'unused']],
  SPLIT: [['Yes, split or bonus', 'split'], ['No, a real fall', 'fell']],
  SHARES: [['I sold them', 'sold'], ['I still hold them', 'held']],
} as const;
type Question = keyof typeof QUESTIONS;
interface Answer { text: string; /** Asks again. */ buttons?: InlineButton[][] }
const buttonsOf = (q: Question, id: string): InlineButton[][] => [QUESTIONS[q].map(([text, code]) => ({ text, data: `sw:a:${id}:${code}` }))];
const OUT_OF_DATE: Answer = { text: 'This question is out of date. Nothing was changed.' };
const NO_ANSWER = 'Angel One did not answer. Try again in some minutes.';

/** Looks after real trades (spec 16.4). Works while real buying is locked, and does nothing without real trades. */
@Injectable()
export class SwingLiveCheckService {
  private readonly log = new Logger(SwingLiveCheckService.name);
  /** Trade id -> today's looks that missed its shares. */
  private readonly missing = new Map<string, { day: string; since: number; looks: number }>();
  /** Question and trade -> the day it was asked. */
  private readonly asked = new Map<string, string>();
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
    if (!tradingDay(this.clock.now())) return;
    await this.askOldBuys();
    const trades = await this.repo.openTrades();
    if (!trades.length) return;
    const shares = await this.broker.shares();
    if (!shares) await this.tell('swing-plan:shares', 'Angel One did not give the list of shares, so they could not be checked.');
    for (const t of trades) {
      await this.each(t, async () => {
        await this.restate(t.id, shares);
        if ((await this.lookAtStop(t.id)) && shares) await this.countShares(t.id, shares);
      });
    }
  }

  /** Every 5 minutes: stops, missing shares, prices below a stop, and sales the kill switch still wants. */
  async watch(): Promise<void> {
    if (!tradingDay(this.clock.now())) return;
    await this.askOldBuys();
    const trades = await this.repo.openTrades();
    if (!trades.length) return;
    const killed = trades.some((t) => t.killSale) && !(await this.deps.entryAllowed());
    const shares = trades.some((t) => this.missing.has(t.id)) ? await this.broker.shares() : null;
    const quotes = await this.prices.quotes(trades.map((t) => t.symbol));
    for (const t of trades) {
      await this.each(t, async () => {
        if (t.killSale && killed) return void (await this.orders.sell(t.id, 'KILL_SWITCH'));
        if (t.killSale) await this.repo.updateTrade(t.id, { killSale: false });
        const clear = await this.lookAtStop(t.id);
        if (clear && shares && this.missing.has(t.id)) await this.countShares(t.id, shares);
        const ltp = quotes.get(t.symbol)?.ltp;
        if (clear && ltp && ltp <= t.stopPrice && marketOpen(this.clock.now())) await this.offerSale(t.id, ltp);
        else this.below.delete(t.id);
      });
    }
  }

  /** The owner's tap on a question. */
  async answer(id: string, code: string): Promise<Answer> {
    switch (code) {
      case 'got':
      case 'none':
        return this.oldBuy(id, code === 'got');
      case 'used':
      case 'unused':
        return { text: await this.stops.settleAsked(id, code === 'used') };
      case 'split':
      case 'fell':
        return this.splitAnswer(id, code === 'split');
      case 'sold':
        return this.ownerSold(id);
      case 'held':
        return { text: 'OK, nothing was changed.' };
      default:
        return OUT_OF_DATE;
    }
  }
  /** At most once a day for each question and trade. */
  private async ask(q: Question, id: string, text: string): Promise<void> {
    const key = `${q}:${id}`;
    const today = istDay(this.clock.now());
    if (this.asked.get(key) === today) return;
    await this.telegram.sendMessage(`SWING PLAN (REAL)\n${text}`, buttonsOf(q, id), 'swing-plan');
    this.asked.set(key, today);
  }

  /** The order book forgets a buy after its day. Its shares may be in the account without a stop. */
  private async oldBuys(): Promise<SwingPlanOrder[]> {
    return (await this.repo.unsettled()).filter((o) => o.side === 'BUY' && o.day < istDay(this.clock.now()));
  }
  private async askOldBuys(): Promise<void> {
    for (const o of await this.oldBuys()) {
      await this.each(o, () => this.ask('BUY', o.signalId, `URGENT\nThe app does not know whether the buy of ${o.qty} ${o.symbol} on an earlier day went through. If it did, the shares have NO STOP.\nLook in the Angel One app: did you get the shares?`));
    }
  }
  private async oldBuy(id: string, got: boolean): Promise<Answer> {
    const o = (await this.oldBuys()).find((x) => x.signalId === id);
    if (!o) return OUT_OF_DATE;
    if (!got) {
      await this.repo.updateOrder(o.id, { status: 'CANCELLED', note: 'not bought, says the owner' });
      return { text: `${o.symbol} - not bought. The order is closed.` };
    }
    const shares = await this.broker.shares();
    const qty = Math.min(o.qty, shares?.get(baseName(o.tradingsymbol)) ?? 0);
    if (!qty) return { text: `${o.symbol}: ${shares ? 'Angel One shows no such shares. Try again in some minutes.' : NO_ANSWER}`, buttons: buttonsOf('BUY', id) };
    const t = await this.repo.fillBuy(o, qty, o.limitPrice, stopPrice(o.limitPrice, o.tick));
    if (!t) return OUT_OF_DATE;
    return { text: `${qty} ${o.symbol} added to the plan at ${price(t.buy)}, the most the order could pay. ${await this.stopLine(t.id)}` };
  }
  private async stopLine(id: string): Promise<string> {
    const ok = (await this.stops.ensureStop(id)) === 'ACTIVE';
    const t = await this.repo.trade(id);
    return ok && t ? `Stop set at ${price(t.stopPrice)}.` : 'There is NO STOP yet.';
  }

  /** False when the owner must first say how a stop or sale ended. */
  private async lookAtStop(id: string): Promise<boolean> {
    if ((await this.stops.ensureStop(id)) !== 'ASK') return true;
    const t = await this.repo.trade(id);
    if (t) await this.ask('SALE', id, `URGENT\nThe stop or a sale of ${heldShares(t)} ${t.symbol} ended, but the app did not see how. There is NO STOP now.\nLook in the Angel One app: were the shares sold?`);
    return false;
  }

  /** After a split, bonus, new name or new series: the stop must use today's price, count and name. */
  private async restate(id: string, shares: Map<string, number> | null, isSplit = false): Promise<void> {
    const t = await this.repo.trade(id);
    const facts = t && !t.exitDay ? await this.repo.splitFacts(t) : null;
    if (!t || !facts) return;
    const found = await this.broker.instrument(facts.symbol);
    const now = found && (facts.symbol !== t.symbol || found.tradingsymbol !== t.tradingsymbol || found.token !== t.token) ? found : null;
    const factor = facts.factor / t.fallFactor;
    const buy = facts.fillPrice * factor;
    const moved = Math.abs(buy / t.buy - 1) > 0.001;
    const move = moved && isSplit;
    if (moved && !move) await this.ask('SPLIT', id, `${t.symbol} opened very far from its last close. That is a split or bonus, or a real move. The stop stays at ${price(t.stopPrice)} until you answer.\nWas it a split or bonus?`);
    const qty = Math.round(facts.fillQty / factor);
    const soldOf = (x: SwingPlanRealTrade) => Math.round((x.sold * qty) / x.qty);
    // New shares can arrive days after the price has changed.
    const arrived = moved === move && factor !== 1 && qty !== t.qty && (shares?.get(baseName((now ?? t).tradingsymbol)) ?? 0) >= qty - soldOf(t);
    if (!now && !move && !arrived) return;
    const ok = await this.stops.locked(async () => {
      if (!(await this.stops.remove(t))) return false;
      const left = await this.repo.trade(id);
      if (!left || left.exitDay) return true;
      return this.repo.updateTrade(id, {
        ...(now && { symbol: facts.symbol, ...now }),
        ...(move && { buy, stopPrice: stopPrice(buy, (now ?? t).tick) }),
        ...(arrived && { qty, sold: soldOf(left) }),
      });
    });
    const what = [now && `is now ${now.tradingsymbol}`, move && `had a split or bonus: the buy price is now ${price(buy)}`, arrived && `now has ${qty - soldOf(t)} shares`].filter(Boolean).join(', ');
    await this.tell(`swing-plan:restated:${id}:${what}`, ok ? `${t.symbol} ${what}. The stop is being replaced.` : `${t.symbol} ${what}, but its old stop could not be cancelled. Check the Angel One app.`);
  }
  private async splitAnswer(id: string, isSplit: boolean): Promise<Answer> {
    const t = await this.repo.trade(id);
    const facts = t && !t.exitDay ? await this.repo.splitFacts(t) : null;
    if (!t || !facts) return OUT_OF_DATE;
    if (!isSplit) {
      // What is already in the buy price was a split; only the rest is the fall.
      await this.repo.updateTrade(id, { fallFactor: (facts.factor * facts.fillPrice) / t.buy });
      return { text: `${t.symbol}: a real fall. The stop stays at ${price(t.stopPrice)}.` };
    }
    await this.restate(id, await this.broker.shares(), true);
    return { text: `${t.symbol}: split or bonus. ${await this.stopLine(id)}` };
  }

  /** Shares that stay missing were probably sold by the owner. He must say so: without the trade they would have no stop. */
  private async countShares(id: string, shares: Map<string, number>): Promise<void> {
    const t = await this.repo.trade(id);
    if (!t || t.exitDay) return;
    const gone = heldShares(t) - (shares.get(baseName(t.tradingsymbol)) ?? 0);
    const selling = (await this.repo.unsettled()).some((o) => o.signalId === id && o.side === 'SELL' && o.via !== 'STOP');
    if (gone <= 0 || selling) return void this.missing.delete(id);
    const now = this.clock.now();
    const before = this.missing.get(id);
    const m = before?.day === istDay(now) ? before : { day: istDay(now), since: now.getTime(), looks: 0 };
    m.looks++;
    this.missing.set(id, m);
    if (m.looks < GONE_LOOKS || now.getTime() - m.since < GONE_MS) return;
    await this.ask('SHARES', id, `Angel One no longer shows ${gone} ${t.symbol} that the plan holds.\nDid you sell them yourself?`);
  }
  private async ownerSold(id: string): Promise<Answer> {
    const t = await this.repo.trade(id);
    if (!t || t.exitDay) return OUT_OF_DATE;
    const shares = await this.broker.shares();
    const at = (await this.prices.quotes([t.symbol])).get(t.symbol)?.ltp;
    if (!shares || !at) return { text: `${t.symbol}: ${NO_ANSWER}`, buttons: buttonsOf('SHARES', id) };
    const have = shares.get(baseName(t.tradingsymbol)) ?? 0;
    this.missing.delete(id);
    if (have >= heldShares(t)) return { text: `${t.symbol}: Angel One shows the shares again. Nothing was changed.` };
    const { cancelled, sold, after } = await this.stops.locked(async () => {
      const cancelled = await this.stops.remove(t);
      const left = await this.repo.trade(id);
      const sold = left && !left.exitDay ? heldShares(left) - have : 0;
      return { cancelled, sold, after: sold > 0 ? await this.repo.recordSale(id, sold, at, 'OWNER', istDay(this.clock.now())) : null };
    });
    if (after && !after.exitDay) await this.stops.ensureStop(id);
    const stop = cancelled ? '' : `\nURGENT: cancel the stop for ${t.symbol} in the Angel One app yourself. The app could not.`;
    return { text: `${after ? soldText(after, sold, at, 'outside the plan; the price is the latest one, not the real one') : `${t.symbol}: its stop had already sold the shares.`}${stop}` };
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
    if (!tradingDay(this.clock.now())) return;
    for (const t of await this.repo.openTrades()) {
      // Today is not processed yet: the buy day is day 1, and today comes after the processed days.
      if ((await this.repo.daysAfter(t.buyDay)) + 2 < HOLD_DAYS || t.buyDay === istDay(this.clock.now())) continue;
      await this.each(t, async () => {
        const r = await this.orders.sell(t.id, 'DAY_120');
        if (r.result !== 'PLACED') await this.tell(`swing-plan:day-120:${t.id}`, `${t.symbol}, day 120: ${r.text}`);
      });
    }
  }

  /** One trade's fault must not stop the others. */
  private async each(t: { id: string; symbol: string }, fn: () => Promise<void>): Promise<void> {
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
