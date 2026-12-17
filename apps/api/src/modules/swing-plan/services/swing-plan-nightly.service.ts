import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { lastDueTradingDay } from '../../ops-manager/contracts/window';
import type { Rename } from '../domain/plan.types';
import { processDay } from '../domain/process-day';
import { SwingPlanRepository } from '../repositories/swing-plan.repository';
import { NseEodClient } from './nse-eod.client';
import { dayText, eveningText, TITLE } from './swing-plan-messages';
import { type Env, LIVE_DEPS, type SwingDeps, type SwingLivePort, swingPlanOn } from './swing-plan.deps';

const ist = (at: Date) => new Date(at.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');

/** `d` moved by whole days, YYYYMMDD. */
function shift(d: string, by: number): string {
  return new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6) + by)).toISOString().slice(0, 10).replace(/-/g, '');
}
const isWeekend = (d: string) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6))).getUTCDay() % 6 === 0;

/** The evening job (spec section 6). Safe to run any number of times: a processed day is never touched again. */
@Injectable()
export class SwingPlanNightlyService {
  private readonly log = new Logger(SwingPlanNightlyService.name);
  private running = false;

  constructor(
    private readonly repo: SwingPlanRepository,
    private readonly nse: NseEodClient,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
    @Optional() @Inject('SWING_LIVE') private readonly live?: SwingLivePort,
  ) {}

  @Cron('0,30 18-23 * * 1-5', { name: 'swing-plan-nightly', timeZone: 'Asia/Kolkata' })
  async evening(): Promise<void> {
    if (bootJobsEnabled()) await this.run(new Date());
  }

  @Cron('30 7 * * 1-5', { name: 'swing-plan-catchup', timeZone: 'Asia/Kolkata' })
  async catchUp(): Promise<void> {
    if (bootJobsEnabled()) await this.run(new Date());
  }

  async run(now: Date): Promise<{ processed: string[] }> {
    const processed: string[] = [];
    if (!swingPlanOn(this.env) || this.running) return { processed };
    this.running = true;
    let last: string | null = null;
    try {
      last = await this.repo.lastDay();
      if (last === null) {
        this.log.warn('[swing-plan] no starting data loaded (scripts/swing-plan-seed.ts); nothing to do');
        return { processed };
      }
      let renames: Rename[] | null = null;
      for (let d = shift(last, 1); d <= ist(now); d = shift(d, 1)) {
        if (isWeekend(d)) continue;
        // No file for this day but one for a later day means there was no trading. A failed download throws instead.
        const file = await this.nse.dayFile(d);
        if (file.status !== 'OK') continue;
        renames ??= await this.nse.renames();
        const recent = renames.filter((r) => r.on <= d && r.on >= shift(d, -60));
        const shares = d.slice(0, 6) !== last.slice(0, 6) ? await this.newShares(d) : null;
        const buying = await this.deps.entryAllowed();
        const day = await this.repo.inTransaction((store) => processDay(store, { day: d, rows: file.rows, renames: recent, shares, buying }));
        this.log.log(`[swing-plan] ${d}: strength ${day.above}/${day.total}, ${day.signals} signals`);
        const report = await this.repo.report(d);
        await this.deps.send(`swing-plan:${d}`, eveningText(report, now, buying));
        if (buying) await this.live?.evening(report.signals, now);
        processed.push(d);
        last = d;
      }
      return { processed };
    } finally {
      this.running = false;
      if (last !== null) await this.warnIfMissing(last, now);
    }
  }

  /** From 23:00, one warning when today was a trading day and NSE still has no file for it. */
  private async warnIfMissing(last: string, now: Date): Promise<void> {
    const due = lastDueTradingDay(now, 23 * 60)?.replace(/-/g, '');
    if (due !== ist(now) || last >= due) return;
    await this.deps.send(`swing-plan:missing:${due}`, `${TITLE} - NSE has no price file for ${dayText(due)} yet. The app will try again at 07:30.`);
  }

  /** Share counts change slowly, so last month's are kept when the new file cannot be read. */
  private async newShares(d: string): Promise<Map<string, number> | null> {
    try {
      return await this.nse.shares(d);
    } catch (err) {
      this.log.warn(`[swing-plan] share counts for ${d} not read, keeping the old ones: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }
}
