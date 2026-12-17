import { Body, Controller, Get, Inject, Optional, Put } from '@nestjs/common';
import { AdminOnly, CurrentUser } from '../../../common/decorators';
import { CHARGES } from '../domain/exits';
import type { Env } from '../services/swing-plan.deps';
import { liveAllowed, LiveSettingsService } from './live-settings.service';
import { SwingLiveRepository } from './swing-live.repository';
import { hasStop } from './swing-stop.service';

/** Settings and Real trades tabs of the Swing Plan page. */
@AdminOnly()
@Controller('api/swing-plan')
export class LiveSettingsController {
  constructor(
    private readonly settings: LiveSettingsService,
    private readonly repo: SwingLiveRepository,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
  ) {}

  @Get('settings')
  async get() {
    const [settings, autoAllowed, trades, lastChange] = await Promise.all([this.settings.read(), this.settings.autoAllowed(), this.repo.openTrades(), this.repo.lastChange()]);
    return { settings, locked: !liveAllowed(this.env), autoAllowed, used: trades.reduce((sum, t) => sum + (t.qty - t.sold) * t.buy, 0), trades: trades.length, lastChange };
  }

  @Put('settings')
  put(@Body() body: { settings?: unknown; confirmed?: boolean }, @CurrentUser('userId') userId: string) {
    return this.settings.save(body?.settings, userId, body?.confirmed === true);
  }

  /** Every real trade with its paper twin. Percentages are after charges, because the two use different amounts. */
  @Get('real')
  async real() {
    return (await this.repo.realTrades()).map(({ paper, ...t }) => {
      const left = t.qty - t.sold;
      const latest = paper ? paper.exitPrice ?? paper.lastClose : t.buy;
      const worth = t.soldValue + left * latest;
      const percent = (worth / (t.qty * t.buy) - 1 - CHARGES) * 100;
      return {
        id: t.id, symbol: t.symbol, buyDay: t.buyDay, qty: t.qty, sold: t.sold, buy: t.buy, paperBuy: paper?.buy ?? null,
        stop: t.stopPrice, stopSet: hasStop(t), price: t.exitDay ? t.soldValue / t.sold : latest,
        percent, paperPercent: paper ? (latest / paper.buy - 1 - CHARGES) * 100 : null, profit: (percent / 100) * t.qty * t.buy,
        exitDay: t.exitDay, reason: t.reason,
      };
    });
  }
}
