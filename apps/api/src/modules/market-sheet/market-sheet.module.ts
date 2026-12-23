import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { OptionsChainModule } from '../options-chain/options-chain.module';
import { SignalTraderRepository } from '../signal-trader/repositories/signal-trader.repository';
import { SheetOiService } from './services/sheet-oi.service';
import { MarketSheetRefresherService } from './services/market-sheet-refresher.service';
import { MarketSheetService } from './services/market-sheet.service';

@Module({ imports: [PrismaModule, OptionsChainModule], providers: [MarketSheetService, MarketSheetRefresherService, SheetOiService, SignalTraderRepository], exports: [MarketSheetService] })
export class MarketSheetModule {}
