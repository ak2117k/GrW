import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { MarketDataModule } from '../market-data/market-data.module';
import { ExitAuthorityModule } from '../exit-authority/exit-authority.module';
import { SWING_BUTTONS } from '../exit-authority/exit-authority.tokens';
import { TelegramBotClient } from '../exit-authority/telegram/telegram-bot.client';
import { SentinelExecutorModule } from '../sentinel-executor/sentinel-executor.module';
import { AnandController } from './anand/anand.controller';
import { AnandRepository } from './anand/anand.repository';
import { AnandService } from './anand/anand.service';
import { SwingPlanController } from './controllers/swing-plan.controller';
import { LiveSettingsController } from './live/live-settings.controller';
import { LiveSettingsService } from './live/live-settings.service';
import { SwingBroker } from './live/swing-broker';
import { SwingButtonsHandler } from './live/swing-buttons.handler';
import { SwingLiveCheckService } from './live/swing-live-check.service';
import { SwingLiveRepository } from './live/swing-live.repository';
import { SwingOrderService } from './live/swing-order.service';
import { SwingStopService } from './live/swing-stop.service';
import { SwingPlanRepository } from './repositories/swing-plan.repository';
import { NseEodClient } from './services/nse-eod.client';
import { SwingOpenCheckService } from './services/swing-open-check.service';
import { SwingPlanKillService } from './services/swing-plan-kill.service';
import { SwingPlanMorningService } from './services/swing-plan-morning.service';
import { SwingPlanNightlyService } from './services/swing-plan-nightly.service';
import { SwingPricesService } from './services/swing-prices.service';

/**
 * The ARYAN_TEST4 swing plan (docs/superpowers/specs/2026-12-17-swing-plan-design.md). Off unless SWING_PLAN=paper.
 * Real buying is in live/ and stays locked unless SWING_PLAN_LIVE_ALLOWED=true.
 */
@Module({
  imports: [PrismaModule, MarketDataModule, ExitAuthorityModule, SentinelExecutorModule],
  controllers: [SwingPlanController, AnandController, LiveSettingsController],
  providers: [
    SwingPlanRepository,
    NseEodClient,
    SwingPricesService,
    SwingOpenCheckService,
    SwingPlanNightlyService,
    SwingPlanMorningService,
    SwingPlanKillService,
    AnandRepository,
    AnandService,
    SwingLiveRepository,
    LiveSettingsService,
    SwingBroker,
    SwingStopService,
    SwingOrderService,
    SwingLiveCheckService,
    TelegramBotClient,
    SwingButtonsHandler,
    { provide: 'SWING_LIVE', useExisting: SwingButtonsHandler },
    { provide: SWING_BUTTONS, useExisting: SwingButtonsHandler },
  ],
  exports: [SwingBroker],
})
export class SwingPlanModule {}
