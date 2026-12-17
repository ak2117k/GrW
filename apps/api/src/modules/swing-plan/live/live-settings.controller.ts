import { Body, Controller, Get, Inject, Optional, Put } from '@nestjs/common';
import { AdminOnly, CurrentUser } from '../../../common/decorators';
import type { Env } from '../services/swing-plan.deps';
import { liveAllowed, LiveSettingsService } from './live-settings.service';
import { SwingLiveRepository } from './swing-live.repository';

/** Settings tab of the Swing Plan page. */
@AdminOnly()
@Controller('api/swing-plan/settings')
export class LiveSettingsController {
  constructor(
    private readonly settings: LiveSettingsService,
    private readonly repo: SwingLiveRepository,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
  ) {}

  @Get()
  async get() {
    const [settings, autoAllowed, trades, lastChange] = await Promise.all([this.settings.read(), this.settings.autoAllowed(), this.repo.openTrades(), this.repo.lastChange()]);
    return { settings, locked: !liveAllowed(this.env), autoAllowed, used: trades.reduce((sum, t) => sum + (t.qty - t.sold) * t.buy, 0), trades: trades.length, lastChange };
  }

  @Put()
  put(@Body() body: { settings?: unknown; confirmed?: boolean }, @CurrentUser('userId') userId: string) {
    return this.settings.save(body?.settings, userId, body?.confirmed === true);
  }
}
