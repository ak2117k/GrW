/**
 * Source reliability (news engine Task 3, 2026-11-29): nightly, after self-review has written its NEWS_IMPACT
 * verification rows (00:30 IST), read them back over a rolling window, summarise with the self-review
 * `newsImpactSummary(...).bySource` (hit rate by the source that broke the story) and store a Laplace-smoothed hit
 * rate per registry source: (right + 1) / (right + wrong + 2). No graded calls → 0.5. A source not graded in the
 * window falls back to 0.5 / graded 0 (reliability is a rolling measure, not a memory).
 *
 * The registry is (re)seeded first, so it can never sit empty. NEWS_ENGINE=off → the cron does nothing.
 * Wire agencies are never a `firstSource` today, so they stay at 0.5 until a later attribution exists.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { newsImpactSummary } from '../../self-review/domain/news-impact-scorer';
import type { NewsEngineMode } from '../domain/news-engine.types';
import { NEWS_ENGINE_MODE } from '../news-engine.tokens';
import { NewsEngineRepository } from '../repositories/news-engine.repository';
import { seedSources, sourceTypeOf } from './source-registry';

export const DEFAULT_RELIABILITY = 0.5;
export const RELIABILITY_WINDOW_DAYS = 180;
/** 01:30 IST Tue–Sat: an hour after the self-review run (SELF_REVIEW_CRON '0 30 0 * * 2-6'). */
export const SOURCE_RELIABILITY_CRON = '0 30 1 * * 2-6';
const MAX_ROWS = 50_000;

export function laplaceReliability(right: number, wrong: number): number {
  return Math.round(((right + 1) / (right + wrong + 2)) * 1000) / 1000;
}

export interface ReliabilityRefresh {
  /** Registry rows whose reliability / graded changed. */
  updated: number;
  /** Graded sources that were not in the registry and were added. */
  created: number;
  /** Graded calls (right + wrong) in the window. */
  graded: number;
}

@Injectable()
export class SourceReliabilityService {
  private readonly logger = new Logger(SourceReliabilityService.name);

  constructor(
    private readonly repo: NewsEngineRepository,
    private readonly prisma: PrismaService,
    @Inject(NEWS_ENGINE_MODE) private readonly mode: NewsEngineMode,
  ) {}

  @Cron(SOURCE_RELIABILITY_CRON, { name: 'news-engine-source-reliability', timeZone: 'Asia/Kolkata' })
  async onNight(): Promise<void> {
    if (this.mode === 'off') return;
    try {
      const r = await this.refresh();
      this.logger.log(`source reliability: ${r.updated} updated, ${r.created} created, ${r.graded} graded calls`);
    } catch (e) {
      this.logger.error(`source reliability refresh failed: ${(e as Error).message}`);
    }
  }

  async refresh(now: Date = new Date()): Promise<ReliabilityRefresh> {
    await seedSources(this.repo);
    const cutoff = new Date(now.getTime() - RELIABILITY_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
    const rows = await this.prisma.verificationResult.findMany({
      where: { kind: 'NEWS_IMPACT', sessionDate: { gte: cutoff } },
      select: { subject: true, correct: true, details: true },
      take: MAX_ROWS,
    });
    const bySource = newsImpactSummary(rows).bySource;
    const known = await this.repo.listSources();
    const knownNames = new Set(known.map((s) => s.name));

    let updated = 0;
    let created = 0;
    let graded = 0;
    for (const s of Object.values(bySource)) graded += s.right + s.wrong;

    for (const src of known) {
      const st = bySource[src.name];
      const right = st?.right ?? 0;
      const wrong = st?.wrong ?? 0;
      const reliability = laplaceReliability(right, wrong);
      const n = right + wrong;
      if (reliability === src.reliability && n === src.graded) continue;
      await this.repo.updateSource(src.id, { reliability, graded: n });
      updated++;
    }
    for (const [name, st] of Object.entries(bySource)) {
      if (name === 'unknown' || knownNames.has(name)) continue;
      await this.repo.upsertSource({ name, type: sourceTypeOf(name), reliability: laplaceReliability(st.right, st.wrong), graded: st.right + st.wrong });
      created++;
    }
    return { updated, created, graded };
  }
}
