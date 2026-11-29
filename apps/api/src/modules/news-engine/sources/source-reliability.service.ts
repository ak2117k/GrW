/**
 * Source reliability (news engine Task 3, 2026-11-29; review round 1): nightly, after self-review has written its
 * NEWS_IMPACT verification rows (00:30 IST), read them back over a rolling window, summarise with the self-review
 * `newsImpactSummary(...).bySource` (hit rate by the source that broke the story) and store a Beta(5,5)-smoothed hit
 * rate per registry source: (right + 5) / (right + wrong + 10), so a lucky 1/1 outlet stays near 0.5. No graded
 * calls → 0.5. Self-review writes one row per affected symbol of a cluster. Rows are deduped to one vote per
 * clusterId (the first judged row, oldest first), so a story touching 4 symbols is not 4 votes. A source not graded in
 * the window falls back to 0.5 / graded 0 (reliability is a rolling measure, not a memory).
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
export const PRIOR_ALPHA = 5;
export const PRIOR_BETA = 5;

export function smoothedReliability(right: number, wrong: number): number {
  return Math.round(((right + PRIOR_ALPHA) / (right + wrong + PRIOR_ALPHA + PRIOR_BETA)) * 1000) / 1000;
}

type VerifyRow = { subject: string | null; correct: boolean | null; details: unknown };

/** One row per details.clusterId (the first judged one, else the first); rows without a clusterId are all kept. Order kept. */
export function dedupeByCluster<T extends VerifyRow>(rows: readonly T[]): T[] {
  const out: T[] = [];
  const slot = new Map<string, number>();
  for (const r of rows) {
    const d = (r.details ?? {}) as Record<string, unknown>;
    const k = typeof d.clusterId === 'string' && d.clusterId ? d.clusterId : null;
    if (!k) {
      out.push(r);
      continue;
    }
    const i = slot.get(k);
    if (i === undefined) {
      slot.set(k, out.length);
      out.push(r);
    } else if (out[i].correct === null && r.correct !== null) out[i] = r;
  }
  return out;
}

export interface ReliabilityRefresh {
  /** Registry rows whose reliability / graded changed. */
  updated: number;
  /** Graded sources that were not in the registry and were added. */
  created: number;
  /** Graded calls (right + wrong) in the window, after the cluster dedupe. */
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
      orderBy: { createdAt: 'asc' },
      take: MAX_ROWS,
    });
    const bySource = newsImpactSummary(dedupeByCluster(rows)).bySource;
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
      const reliability = smoothedReliability(right, wrong);
      const n = right + wrong;
      if (reliability === src.reliability && n === src.graded) continue;
      await this.repo.updateSource(src.id, { reliability, graded: n });
      updated++;
    }
    for (const [name, st] of Object.entries(bySource)) {
      if (name === 'unknown' || knownNames.has(name)) continue;
      await this.repo.upsertSource({ name, type: sourceTypeOf(name), reliability: smoothedReliability(st.right, st.wrong), graded: st.right + st.wrong });
      created++;
    }
    return { updated, created, graded };
  }
}
