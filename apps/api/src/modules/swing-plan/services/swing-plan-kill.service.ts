import { Inject, Injectable, Optional } from '@nestjs/common';
import { ScreenerRunnerService } from '../screener/screener-runner.service';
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
    @Optional() private readonly screeners?: ScreenerRunnerService,
  ) {}

  async squareOffAll(now = new Date()): Promise<{ attempted: number; closed: number; skipped: number; real?: { attempted: number; sent: number } }> {
    const real = await this.live?.killSwitch();
    // Both sets of paper trades are closed even when one of them fails; the failure is still reported.
    const [plan, screeners] = await Promise.allSettled([this.closePaper(now), this.screeners?.squareOffAll(now)]);
    if (plan.status === 'rejected') throw plan.reason;
    if (screeners.status === 'rejected') throw screeners.reason;
    const extra = screeners.value ?? { attempted: 0, closed: 0, skipped: 0 };
    const sum = { attempted: plan.value.attempted + extra.attempted, closed: plan.value.closed + extra.closed, skipped: plan.value.skipped + extra.skipped };
    return { ...sum, ...(real && { real }) };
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
