import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AUTHORITY_STATE, type AuthorityStatePort, type SwingButtonsPort } from '../../exit-authority/exit-authority.tokens';
import { type InlineButton, TelegramBotClient, type TelegramCallbackQuery } from '../../exit-authority/telegram/telegram-bot.client';
import { lastDueTradingDay } from '../../ops-manager/contracts/window';
import type { SwingSignal } from '../domain/plan.types';
import type { OpenCheck } from '../services/swing-open-check.service';
import { price } from '../services/swing-plan-messages';
import { type Env, LIVE_DEPS, type SwingDeps, type SwingLivePort, swingPlanOn } from '../services/swing-plan.deps';
import type { LiveSettings } from './live-limits';
import { liveAllowed, LiveSettingsService } from './live-settings.service';
import { SwingLiveRepository } from './swing-live.repository';
import { SwingOrderService } from './swing-order.service';

const TITLE = 'SWING PLAN (REAL)';
const CONFIRM_SEC = 120;
const NO_READER = `${TITLE}\nThe Telegram buttons are not working right now. Use the Swing Plan page or the Angel One app.`;

const button = (text: string, kind: string, id: string): InlineButton => ({ text, data: `sw:${kind}:${id}` });
const skip = (id: string) => button('Skip', 's', id);
const buyNow = (id: string) => [[button('Buy now', 'b', id), skip(id)]];
const inSeconds = (at: Date) => Math.floor(at.getTime() / 1000);
/** The last trading day whose market has opened, YYYYMMDD. */
const lastOpened = (now: Date) => (lastDueTradingDay(now, 9 * 60 + 15) ?? '').replace(/-/g, '');

/** Telegram side of real buying (spec 16.1). Taps reach it through OwnerButtonsService, which checks they are the owner's. */
@Injectable()
export class SwingButtonsHandler implements SwingLivePort, SwingButtonsPort {
  private readonly log = new Logger(SwingButtonsHandler.name);

  constructor(
    private readonly repo: SwingLiveRepository,
    private readonly settings: LiveSettingsService,
    private readonly orders: SwingOrderService,
    private readonly telegram: TelegramBotClient,
    @Inject(AUTHORITY_STATE) private readonly reader: AuthorityStatePort,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
  ) {}

  /** One message with buttons per stock that may be bought at the next open. Never throws. */
  evening(signals: SwingSignal[], now: Date): Promise<void> {
    return this.quietly('evening', async () => {
      const buys = signals.filter((s) => s.result === 'BUY' && lastOpened(now) === s.day);
      const s = await this.active();
      if (!s || !buys.length || !(await this.deps.entryAllowed())) return;
      if (!this.reader.isLive()) return void (await this.send(NO_READER));
      for (const b of buys) {
        const row = s.mode === 'AUTO' ? [skip(b.id)] : [button('Buy at open', 'o', b.id), skip(b.id)];
        await this.send(`${TITLE}\n${b.symbol}   close ${price(b.close)}${s.mode === 'AUTO' ? '\nIt will be bought at the open if the morning check passes.' : ''}`, [row]);
      }
    });
  }

  /** Buys what was approved (or everything, in Automatic) and offers the rest. Never throws. */
  morning(checks: OpenCheck[]): Promise<void> {
    return this.quietly('morning', async () => {
      const s = await this.active();
      let good = checks.filter((c) => c.verdict === 'BUY');
      if (!s || !good.length) return;
      if (s.mode === 'AUTO') {
        // Highest traded value first: the easiest to buy and sell, when the limits don't allow all of them.
        const value = await this.repo.tradedValues(good.map((c) => c.symbol));
        good = [...good].sort((a, b) => (value.get(b.symbol) ?? 0) - (value.get(a.symbol) ?? 0));
      }
      for (const c of good) {
        const choice = (await this.repo.signal(c.id))?.choice;
        if (choice === 'SKIP') continue;
        if (s.mode === 'AUTO' || choice === 'BUY') {
          const r = await this.orders.buy(c.id, s.mode === 'AUTO' ? 'AUTO' : 'BUTTON');
          await this.send(`${TITLE}\n${c.symbol} - ${r.text}`);
        } else if (this.reader.isLive()) {
          await this.send(`${TITLE}\n${c.symbol}   opened ${price(c.open ?? 0)} - OK`, buyNow(c.id));
        } else {
          return void (await this.send(NO_READER));
        }
      }
    });
  }

  async tap(cq: TelegramCallbackQuery, now: Date): Promise<void> {
    const [, kind, id, sentAt] = /^sw:([osbxc]):([A-Za-z0-9]+)(?::([0-9a-z]{1,8}))?$/.exec(cq.data ?? '') ?? [];
    const signal = id ? await this.repo.signal(id) : null;
    const messageId = cq.message?.message_id;
    if (!signal || messageId === undefined || (kind === 'c' && !sentAt)) return this.telegram.answerCallback(cq.id, 'This button no longer works');
    const name = signal.symbol;
    const answer = (text: string) => this.telegram.answerCallback(cq.id, text);
    const edit = (text: string, buttons?: InlineButton[][]) => this.telegram.editMessage(messageId, text, buttons, 'swing-plan');

    switch (kind) {
      case 'o': {
        if (lastOpened(now) !== signal.day || signal.settled) return answer('Too late for the open');
        if (!(await this.active())) return answer('Real buying is off');
        await this.repo.setChoice(id, 'BUY');
        await answer('Saved');
        return edit(`${name} - will be bought at the open if the morning check passes.`, [[skip(id)]]);
      }
      case 's': {
        if (await this.repo.hasOrder(id)) return answer('Too late: the order was already sent');
        await this.repo.setChoice(id, 'SKIP');
        await answer('Skipped');
        return edit(`${name} - skipped.`);
      }
      case 'b': {
        await answer('Checking');
        const c = await this.orders.check(id, 'BUTTON');
        if (!c.ok) return edit(`${name} - not bought: ${c.why}.`, buyNow(id));
        const { qty, limitPrice, stop } = c.plan;
        const about = `Rs ${Math.round(qty * limitPrice).toLocaleString('en-IN')}`;
        return edit(`Buy ${qty} ${name}, about ${about}? Stop ${price(stop)}`, [[button('Confirm', 'c', `${id}:${inSeconds(now).toString(36)}`), button('Cancel', 'x', id)]]);
      }
      case 'x':
        await answer('Cancelled');
        return edit(`${name} - not bought.`, buyNow(id));
      default: {
        const age = inSeconds(now) - parseInt(sentAt, 36);
        if (age < 0 || age > CONFIRM_SEC) {
          await answer('Expired');
          return edit(`${name} - Confirm works for 2 minutes. Tap Buy now again.`, buyNow(id));
        }
        await answer('Sending the order');
        const r = await this.orders.buy(id, 'BUTTON');
        return edit(r.text);
      }
    }
  }

  /** The settings while real buying can happen at all, else null. The order service checks everything again. */
  private async active(): Promise<LiveSettings | null> {
    if (!swingPlanOn(this.env) || !liveAllowed(this.env)) return null;
    const s = await this.settings.read();
    return s.mode === 'OFF' || s.paused ? null : s;
  }
  private async send(text: string, buttons?: InlineButton[][]): Promise<void> {
    await this.telegram.sendMessage(text, buttons, 'swing-plan');
  }
  private async quietly(what: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.log.error(`[swing-plan] real buying, ${what}: ${err instanceof Error ? err.message : err}`);
    }
  }
}
