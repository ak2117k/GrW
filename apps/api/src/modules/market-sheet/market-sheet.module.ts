import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { SignalTraderRepository } from '../signal-trader/repositories/signal-trader.repository';
import { SheetOiService } from './services/sheet-oi.service';
import { MarketSheetService } from './services/market-sheet.service';

@Module({ imports: [PrismaModule], providers: [MarketSheetService, SheetOiService, SignalTraderRepository], exports: [MarketSheetService] })
export class MarketSheetModule {}
