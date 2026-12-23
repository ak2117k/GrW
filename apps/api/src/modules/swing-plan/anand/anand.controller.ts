import { Controller, Get } from '@nestjs/common';
import { AdminOnly } from '../../../common/decorators';
import { profit } from './anand-trade';
import { AnandRepository } from './anand.repository';
import { anandOn } from './anand.service';

/** The ANAND SWING tab of the Swing Plan page. Saved results only, no live prices. */
@AdminOnly()
@Controller('api/swing-plan/anand')
export class AnandController {
  constructor(private readonly repo: AnandRepository) {}

  @Get()
  async get() {
    const [saved, scans] = await Promise.all([this.repo.all(), this.repo.scans(30)]);
    return {
      on: anandOn(),
      scans,
      trades: saved.map(({ id, trade: t }) => {
        const leg = t.legs[t.legs.length - 1];
        const keptIn = !!t.kept && t.kept.sell === null;
        return {
          id, symbol: t.symbol, buyDay: t.signalDay, buy: t.first, price: t.last, days: t.days,
          state: t.phase === 'HOLD' ? 'HOLDING' : t.phase === 'WAIT' ? 'WAITING' : keptIn ? 'PROFIT_LEFT_IN' : 'CLOSED',
          stop: t.phase === 'HOLD' ? t.stop : null,
          buyBackAt: t.phase === 'WAIT' ? t.first * 1.15 : null,
          boughtBack: t.legs.length > 1,
          keptIn: keptIn ? Math.round(t.kept!.size) : 0,
          closedDay: t.phase === 'HOLD' || keptIn ? null : (t.kept?.sellDay ?? leg.sellDay),
          profit: Math.round(profit(t)),
        };
      }),
    };
  }
}
