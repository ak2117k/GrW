import { Inject, Injectable, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { lastDueTradingDay } from '../../ops-manager/contracts/window';
import { SwingPlanRepository } from '../repositories/swing-plan.repository';
import { type OpenCheck, SwingOpenCheckService } from './swing-open-check.service';
import { morningText, TITLE } from './swing-plan-messages';
import { type Env, LIVE_DEPS, type SwingDeps, type SwingLivePort, swingPlanOn } from './swing-plan.deps';

const compact = (ymd: string | null) => (ymd ?? '').replace(/-/g, '');

/** 09:16: did last evening's stocks open well enough to buy? Says UNKNOWN, never BUY, when it cannot be sure. */
@Injectable()
export class SwingPlanMorningService {
  constructor(
    private readonly repo: SwingPlanRepository,
    private readonly opens: SwingOpenCheckService,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
    @Optional() @Inject('SWING_LIVE') private readonly live?: SwingLivePort,
  ) {}

  @Cron('16 9 * * 1-5', { name: 'swing-plan-morning', timeZone: 'Asia/Kolkata' })
  async morning(): Promise<void> {
    if (bootJobsEnabled()) await this.check(new Date());
  }

  async check(now: Date): Promise<OpenCheck[]> {
    if (!swingPlanOn(this.env)) return [];
    const today = compact(lastDueTradingDay(now, 0));
    const ist = new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
    if (today !== ist) return []; // holiday
    const signals = await this.repo.waitingSignals();
    if (!signals.length) return [];
    if (!(await this.deps.entryAllowed())) {
      await this.deps.send(`swing-plan:morning:${today}`, `${TITLE} - the kill switch is on. Do not buy today.`);
      return [];
    }
    const checks = await this.opens.check(signals, now);
    await this.deps.send(`swing-plan:morning:${today}`, morningText(today, checks));
    await this.live?.morning(checks);
    return checks;
  }
}
