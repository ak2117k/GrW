import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { MarketDataModule } from '../market-data/market-data.module';
import { SwingPlanController } from './controllers/swing-plan.controller';
import { SwingPlanRepository } from './repositories/swing-plan.repository';
import { NseEodClient } from './services/nse-eod.client';
import { SwingPlanKillService } from './services/swing-plan-kill.service';
import { SwingPlanMorningService } from './services/swing-plan-morning.service';
import { SwingPlanNightlyService } from './services/swing-plan-nightly.service';
import { SwingPricesService } from './services/swing-prices.service';

/** The ARYAN_TEST4 swing plan on paper (docs/superpowers/specs/2026-12-17-swing-plan-design.md). Off unless SWING_PLAN=paper. */
@Module({
  imports: [PrismaModule, MarketDataModule],
  controllers: [SwingPlanController],
  providers: [SwingPlanRepository, NseEodClient, SwingPricesService, SwingPlanNightlyService, SwingPlanMorningService, SwingPlanKillService],
})
export class SwingPlanModule {}
