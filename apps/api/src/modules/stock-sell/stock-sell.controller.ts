import { Body, Controller, Param, Post } from '@nestjs/common';
import { AdminOnly, CurrentUser } from '../../common/decorators';
import { type StockSellResult, StockSellService } from './stock-sell.service';

/** The Sell button on a held stock. Places a REAL order. */
@AdminOnly()
@Controller('api/stock-sell')
export class StockSellController {
  constructor(private readonly service: StockSellService) {}

  @Post(':trackerId')
  sell(@CurrentUser('userId') userId: string, @Param('trackerId') trackerId: string, @Body() body: { qty?: unknown }): Promise<StockSellResult> {
    return this.service.sell(userId, trackerId, body?.qty);
  }
}
