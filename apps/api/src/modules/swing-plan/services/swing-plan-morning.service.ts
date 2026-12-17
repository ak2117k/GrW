import { Inject, Injectable, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { lastDueTradingDay } from '../../ops-manager/contracts/window';
import { MAX_OPEN_DROP } from '../domain/process-day';
import { SwingPlanRepository } from '../repositories/swing-plan.repository';
import { type MorningCheck, morningText, TITLE } from './swing-plan-messages';
import { type Env, LIVE_DEPS, type SwingDeps, swingPlanOn } from './swing-plan.deps';
import { type SwingQuote, SwingPricesService } from './swing-prices.service';

/** Today's quote has traded, and its previous close is last evening's close. An old quote, or a split, fails this. */
const isToday = (q: SwingQuote, close: number) => q.volume > 0 && Math.abs(q.prevClose / close - 1) <= 0.005;

const compact = (ymd: string | null) => (ymd ?? '').replace(/-/g, '');

/** 09:16: did last evening's stocks open well enough to buy? Says UNKNOWN, never BUY, when it cannot be sure. */
@Injectable()
export class SwingPlanMorningService {
  constructor(
    private readonly repo: SwingPlanRepository,
    private readonly prices: SwingPricesService,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
  ) {}

  @Cron('16 9 * * 1-5', { name: 'swing-plan-morning', timeZone: 'Asia/Kolkata' })
  async morning(): Promise<void> {
    if (bootJobsEnabled()) await this.check(new Date());
  }

  async check(now: Date): Promise<MorningCheck[]> {
    if (!swingPlanOn(this.env)) return [];
    const today = compact(lastDueTradingDay(now, 0));
    const previous = compact(lastDueTradingDay(now, 24 * 60));
    const ist = new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
    if (today !== ist) return []; // holiday
    const signals = await this.repo.waitingSignals();
    if (!signals.length) return [];
    if (!(await this.deps.entryAllowed())) {
      await this.deps.send(`swing-plan:morning:${today}`, `${TITLE} - the kill switch is on. Do not buy today.`);
      return [];
    }
    const upToDate = (await this.repo.lastDay()) === previous;
    const quotes = await this.prices.quotes(signals.map((s) => s.symbol));
    const checks = signals.map((s): MorningCheck => {
      const q = quotes.get(s.symbol);
      const open = q && isToday(q, s.close) ? q.open || null : null;
      const verdict = !upToDate || open === null ? 'UNKNOWN' : open / s.close - 1 < -MAX_OPEN_DROP - 1e-9 ? 'SKIP' : 'BUY';
      return { symbol: s.symbol, close: s.close, open, verdict };
    });
    await this.deps.send(`swing-plan:morning:${today}`, morningText(today, checks));
    return checks;
  }
}
