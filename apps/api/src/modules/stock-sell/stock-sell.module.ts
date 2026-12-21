import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { SwingPlanModule } from '../swing-plan/swing-plan.module';
import { StockSellController } from './stock-sell.controller';
import { StockSellService } from './stock-sell.service';

@Module({ imports: [PrismaModule, SwingPlanModule], controllers: [StockSellController], providers: [StockSellService] })
export class StockSellModule {}
