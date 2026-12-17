import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { SwingPlanRepository } from './repositories/swing-plan.repository';
import { NseEodClient } from './services/nse-eod.client';
import { SwingPlanNightlyService } from './services/swing-plan-nightly.service';

/** The ARYAN_TEST4 swing plan on paper (docs/superpowers/specs/2026-12-17-swing-plan-design.md). Off unless SWING_PLAN=paper. */
@Module({
  imports: [PrismaModule],
  providers: [SwingPlanRepository, NseEodClient, SwingPlanNightlyService],
})
export class SwingPlanModule {}
