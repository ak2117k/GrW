import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { CronLeaseService } from '../../common/cron-lease/cron-lease.service';
import { BOOT_JOBS_DISABLED, bootJobsEnabled } from '../../common/utils/boot-jobs';
import { chooseBars, sessionStartOf } from '../entry-engine/domain/engine-inputs';
import type { Bar1m } from '../entry-engine/domain/entry-decision';
import { EntryEngineRepository } from '../entry-engine/entry-engine.repository';
import { INDEX_UNDERLYINGS } from '../market-hub/underlying';
import { SignalTraderRepository } from '../signal-trader/repositories/signal-trader.repository';
import { gradeBlock } from './domain/grade';
import { GateBlockRepository, type GateBlockRow } from './gate-block.repository';

/** 23:58 IST every day: after the MCX close, so NSE / BSE and MCX blocks of the day are all final. */
export const GATE_BLOCK_GRADE_CRON = '0 58 23 * * *';
export const GATE_BLOCK_GRADE_NOW = Symbol('GATE_BLOCK_GRADE_NOW');
const LEASE_TTL_MS = 30 * 60_000;
const MIN = 60_000;
const DAY_MS = 86_400_000;
/** History read before the block day for N15 (as the re-entry watch reads: 6 days). */
const HISTORY_DAYS = 6;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const istYmdOf = (at: Date) => new Date(at.getTime() + 330 * MIN).toISOString().slice(0, 10);

type Store = Pick<GateBlockRepository, 'ungradedBetween' | 'writeGrade'>;
type BarsRepo = Pick<EntryEngineRepository, 'hubBars' | 'tableBars'>;
type LineRepo = Pick<SignalTraderRepository, 'nearestFuture'>;

/**
 * Nightly grading of gate blocks (M0 F7): for each ungraded gate_block_grades row of the IST day, the underlying's
 * 1-minute bars (the re-entry watch's reads: candles_1m, else the legacy candles table) → domain/grade gradeBlock
 * (N15 + 15m session buckets) → a write-once grade. Rows whose data is unreadable stay ungraded and are retried by
 * the next night's catch-up pass (the cron grades today and yesterday).
 */
@Injectable()
export class GateBlockGraderService {
  private readonly logger = new Logger(GateBlockGraderService.name);

  constructor(
    @Inject(GateBlockRepository) private readonly store: Store,
    @Inject(EntryEngineRepository) private readonly barsRepo: BarsRepo,
    @Inject(SignalTraderRepository) private readonly lines: LineRepo,
    @Optional() private readonly lease?: CronLeaseService,
    @Optional() @Inject(GATE_BLOCK_GRADE_NOW) private readonly nowFn?: () => Date,
  ) {}

  @Cron(GATE_BLOCK_GRADE_CRON, { name: 'gate-block-grade', timeZone: 'Asia/Kolkata' })
  async nightly(): Promise<void> {
    const now = this.now();
    try {
      if (!bootJobsEnabled()) return void this.logger.log(BOOT_JOBS_DISABLED);
      const job = async () => {
        const today = istYmdOf(now);
        const yesterday = istYmdOf(new Date(now.getTime() - DAY_MS));
        const a = await this.gradeDay(yesterday);
        const b = await this.gradeDay(today);
        this.logger.log(`[gate-block-grade] graded ${a.graded} (${yesterday}) + ${b.graded} (${today})`);
      };
      if (this.lease) await this.lease.runExclusiveFailClosed('gate-block-grade', LEASE_TTL_MS, job);
      else await job();
    } catch (e) {
      this.logger.warn(`[gate-block-grade] run failed: ${errText(e)}`);
    }
  }

  /** Grade every ungraded block of the IST day `ymd` (YYYY-MM-DD). Idempotent: graded rows are never rewritten. */
  async gradeDay(ymd: string): Promise<{ graded: number }> {
    const now = this.now();
    const from = new Date(`${ymd}T00:00:00+05:30`);
    const to = new Date(from.getTime() + DAY_MS);
    const rows = await this.store.ungradedBetween(from, to);
    const byUnderlying = new Map<string, GateBlockRow[]>();
    for (const r of rows) byUnderlying.set(r.underlying, [...(byUnderlying.get(r.underlying) ?? []), r]);
    let graded = 0;
    for (const [underlying, list] of byUnderlying) {
      try {
        const read = await this.barsOf(underlying, from, to);
        if (!read) {
          this.logger.warn(`[gate-block-grade] ${underlying} ${ymd}: no price line — ${list.length} block(s) left ungraded`);
          continue;
        }
        for (const row of list) {
          const g = gradeBlock(row, read.bars, read.exchange, now);
          if (g.status !== 'graded') {
            this.logger.warn(`[gate-block-grade] ${row.source} ${row.refId} ${underlying}: ${g.status} — ${g.reason}`);
            continue;
          }
          if (await this.store.writeGrade(row.id, { move60mN15: g.move60mN15, moveCloseN15: g.moveCloseN15 }, now)) graded++;
        }
      } catch (e) {
        this.logger.warn(`[gate-block-grade] ${underlying} ${ymd}: ${errText(e)}`);
      }
    }
    return { graded };
  }

  /** The underlying's line (index, else its nearest future — as the re-entry watch resolves it) and its 1m bars. */
  private async barsOf(underlying: string, dayStart: Date, dayEnd: Date): Promise<{ exchange: string; bars: Bar1m[] } | null> {
    const index = INDEX_UNDERLYINGS[underlying.toUpperCase()];
    const line = index ? { exchange: index.exchange, token: index.token } : await this.lines.nearestFuture(underlying, dayStart);
    if (!line) return null;
    const from = new Date(dayStart.getTime() - HISTORY_DAYS * DAY_MS);
    const [hub, table] = await Promise.all([
      this.barsRepo.hubBars(line.exchange, line.token, from, dayEnd),
      this.barsRepo.tableBars(line.exchange, line.token, from, dayEnd),
    ]);
    return { exchange: line.exchange, bars: chooseBars(hub, table, sessionStartOf(line.exchange, dayStart), dayEnd).bars };
  }

  private now(): Date {
    return this.nowFn ? this.nowFn() : new Date();
  }
}
