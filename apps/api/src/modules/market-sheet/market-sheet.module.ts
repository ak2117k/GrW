import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { MarketSheetService } from './services/market-sheet.service';

@Module({ imports: [PrismaModule], providers: [MarketSheetService], exports: [MarketSheetService] })
export class MarketSheetModule {}
