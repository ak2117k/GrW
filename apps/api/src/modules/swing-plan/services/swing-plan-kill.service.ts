import { Inject, Injectable, Optional } from '@nestjs/common';
import { SwingPlanRepository } from '../repositories/swing-plan.repository';
import type { SwingLivePort } from './swing-plan.deps';
import { SwingPricesService } from './swing-prices.service';

/** The kill switch's step for the swing plan: sells every real trade, and closes every open paper trade at the live price. */
@Injectable()
export class SwingPlanKillService {
  constructor(
    private readonly repo: SwingPlanRepository,
    private readonly prices: SwingPricesService,
    @Optional() @Inject('SWING_LIVE') private readonly live?: SwingLivePort,
  ) {}

  async squareOffAll(now = new Date()): Promise<{ attempted: number; closed: number; skipped: number; real?: { attempted: number; sent: number } }> {
    const real = await this.live?.killSwitch();
    return { ...(await this.closePaper(now)), ...(real && { real }) };
  }

  private async closePaper(now: Date): Promise<{ attempted: number; closed: number; skipped: number }> {
    const exitDay = new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
    // Prices first: a slow broker must not hold the database transaction open.
    const quotes = await this.prices.quotes((await this.repo.openTrades()).map((t) => t.symbol));
    return this.repo.inTransaction(async (store) => {
      const open = await store.openTrades();
      let closed = 0;
      for (const t of open) {
        const ltp = quotes.get(t.symbol)?.ltp;
        if (!ltp) continue;
        await store.saveTrade({ ...t, exitDay, exitPrice: ltp, reason: 'KILL_SWITCH' });
        closed++;
      }
      return { attempted: open.length, closed, skipped: open.length - closed };
    });
  }
}
