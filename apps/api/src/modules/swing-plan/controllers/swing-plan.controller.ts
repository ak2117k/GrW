import { Controller, Get, Inject, Optional } from '@nestjs/common';
import { AdminOnly } from '../../../common/decorators';
import { lastDueTradingDay } from '../../ops-manager/contracts/window';
import { paperProfit, STOP } from '../domain/exits';
import { MIN_STRENGTH } from '../domain/strength';
import { SwingPlanRepository } from '../repositories/swing-plan.repository';
import { LIVE_DEPS, type SwingDeps, swingPlanOn } from '../services/swing-plan.deps';

/** Everything the Swing Plan page shows. Saved results only, no live prices. */
@AdminOnly()
@Controller('api/swing-plan')
export class SwingPlanController {
  constructor(
    private readonly repo: SwingPlanRepository,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
  ) {}

  @Get()
  get() {
    return this.overview(new Date());
  }

  async overview(now: Date) {
    const { last, today, skipped, trades } = await this.repo.overview();
    const due = (lastDueTradingDay(now, 23 * 60) ?? '').replace(/-/g, '');
    return {
      on: swingPlanOn(),
      last,
      killSwitch: !(await this.deps.entryAllowed()),
      strong: !!last && last.total > 0 && last.above / last.total > MIN_STRENGTH,
      stale: !last || last.day < due,
      today,
      skipped,
      trades: trades.map((t) => ({
        id: t.id,
        symbol: t.symbol,
        buyDay: t.buyDay,
        buy: t.buy,
        stop: t.buy * (1 - STOP),
        price: t.exitPrice ?? t.lastClose,
        held: t.held,
        profit: Math.round(paperProfit(t)),
        exitDay: t.exitDay,
        reason: t.reason,
        split: t.split,
      })),
    };
  }
}
