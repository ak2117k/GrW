import { Injectable } from '@nestjs/common';
import { lastDueTradingDay } from '../../ops-manager/contracts/window';
import { MAX_OPEN_DROP } from '../domain/process-day';
import { SwingPlanRepository } from '../repositories/swing-plan.repository';
import type { MorningCheck } from './swing-plan-messages';
import { type SwingQuote, SwingPricesService } from './swing-prices.service';

export interface OpenCheck extends MorningCheck { id: string; ltp: number }

/** Today's quote has traded, and its previous close is last evening's close. An old quote, or a split, fails this. */
const isToday = (q: SwingQuote, close: number) => q.volume > 0 && Math.abs(q.prevClose / close - 1) <= 0.005;

const compact = (ymd: string | null) => (ymd ?? '').replace(/-/g, '');

/** Did these stocks open well enough to buy? Says UNKNOWN, never BUY, when it cannot be sure. */
@Injectable()
export class SwingOpenCheckService {
  constructor(
    private readonly repo: SwingPlanRepository,
    private readonly prices: SwingPricesService,
  ) {}

  async check(signals: { id: string; symbol: string; close: number }[], now: Date): Promise<OpenCheck[]> {
    const upToDate = (await this.repo.lastDay()) === compact(lastDueTradingDay(now, 24 * 60));
    const quotes = await this.prices.quotes(signals.map((s) => s.symbol));
    return signals.map((s) => {
      const q = quotes.get(s.symbol);
      const open = q && isToday(q, s.close) ? q.open || null : null;
      const verdict = !upToDate || open === null ? 'UNKNOWN' : open / s.close - 1 < -MAX_OPEN_DROP - 1e-9 ? 'SKIP' : 'BUY';
      return { id: s.id, symbol: s.symbol, close: s.close, open, ltp: q?.ltp ?? 0, verdict };
    });
  }
}
