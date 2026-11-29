import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { isNewsKind, type HistoryCase, type NewsKind } from '../domain/news-engine.types';

/** Default number of past cases handed to the thread agent. */
export const HISTORY_LIMIT = 8;

/**
 * A past case for the thread agent's history input. `backfilled` flags a view rebuilt from old news (history
 * input only — it never counts toward promotion); `eventKind` is the linked market event's kind (null = none).
 */
export interface HistoryCaseRow extends HistoryCase {
  backfilled: boolean;
  eventKind: string | null;
  /** ISO time the case was graded. */
  gradedAt: string;
}

export interface HistoryCandidate extends Omit<HistoryCaseRow, 'gradedAt'> {
  gradedAt: Date;
}

export interface HistoryOptions {
  /** The asking thread: never its own history. */
  excludeThreadId?: string | null;
  /** Only grades made at or before this (a backfilled view must not see outcomes after its own time). Default now. */
  before?: Date;
}

function wellFormed(c: HistoryCandidate): boolean {
  return (
    typeof c.threadId === 'string' &&
    c.threadId.length > 0 &&
    (c.direction === 'UP' || c.direction === 'DOWN') &&
    Number.isFinite(c.probability) &&
    Number.isFinite(c.moveAtr) &&
    (c.hit === null || typeof c.hit === 'boolean') &&
    c.gradedAt instanceof Date &&
    Number.isFinite(c.gradedAt.getTime())
  );
}

/**
 * Orders past cases: graded live-made views first, then backfilled ones; within each, the same event kind first
 * (only when one is asked), then the newest grade. One case per thread (its live grade over a backfilled one, then
 * its newest). The limit cuts after ordering, so a backfilled case never displaces a live one.
 */
export function rankHistory(rows: readonly HistoryCandidate[], eventKind: string | null, limit: number): HistoryCaseRow[] {
  const better = (a: HistoryCandidate, b: HistoryCandidate) => (a.backfilled !== b.backfilled ? !a.backfilled : a.gradedAt.getTime() > b.gradedAt.getTime());
  const perThread = new Map<string, HistoryCandidate>();
  for (const r of rows) {
    if (!wellFormed(r)) continue;
    const cur = perThread.get(r.threadId);
    if (!cur || better(r, cur)) perThread.set(r.threadId, r);
  }
  const same = (c: HistoryCandidate) => (eventKind !== null && c.eventKind === eventKind ? 1 : 0);
  return [...perThread.values()]
    .sort((a, b) => Number(a.backfilled) - Number(b.backfilled) || same(b) - same(a) || b.gradedAt.getTime() - a.gradedAt.getTime())
    .slice(0, Math.max(0, limit))
    .map((c) => ({
      threadId: c.threadId,
      kind: c.kind,
      underlying: c.underlying,
      direction: c.direction,
      probability: c.probability,
      moveAtr: c.moveAtr,
      hit: c.hit,
      backfilled: c.backfilled,
      eventKind: c.eventKind,
      gradedAt: c.gradedAt.toISOString(),
    }));
}

type DbRow = {
  thread_id: string;
  kind: string;
  underlying: string;
  direction: string;
  probability: unknown;
  move_atr: unknown;
  direction_hit: boolean | null;
  backfilled: boolean;
  event_kind: string | null;
  graded_at: Date | string;
};

/**
 * Similar-history retrieval (news engine Task 4): how past graded views of the same kind of news on the same
 * underlying turned out (direction, probability, realised move in ATRs, hit), the same event kind ranked first.
 * Reads news_view_grades ⋈ news_thread_views ⋈ news_threads (+ market_events for the event kind) in one query —
 * raw SQL, so it needs no regenerated Prisma client. Never throws: a failed read returns [].
 */
@Injectable()
export class HistoryService {
  private readonly logger = new Logger('NewsHistory');

  constructor(private readonly prisma: PrismaService) {}

  async similar(kind: NewsKind, underlying: string, eventKind: string | null, limit = HISTORY_LIMIT, opts: HistoryOptions = {}): Promise<HistoryCaseRow[]> {
    const u = String(underlying ?? '')
      .trim()
      .toUpperCase();
    const n = Math.floor(Number(limit));
    if (!isNewsKind(kind) || !u || !(n > 0)) return [];
    const before = opts.before instanceof Date && Number.isFinite(opts.before.getTime()) ? opts.before : new Date();
    const exclude = opts.excludeThreadId ?? null;
    try {
      const ek = eventKind ?? null;
      // One case per thread IN SQL (its live grade over a backfilled one, then the newest), then the final order
      // and limit — a thread with many graded revisions cannot crowd the others out of the candidate set.
      const rows = await this.prisma.$queryRaw<DbRow[]>`
        SELECT * FROM (
          SELECT DISTINCT ON (v.thread_id)
                 v.thread_id, g.kind, g.underlying, g.direction, g.probability, g.move_atr, g.direction_hit, g.backfilled,
                 e.kind AS event_kind, g.graded_at
          FROM news_view_grades g
          JOIN news_thread_views v ON v.id = g.view_id
          JOIN news_threads t ON t.id = v.thread_id
          LEFT JOIN market_events e ON e.id = t.event_id
          WHERE g.kind = ${kind} AND g.underlying = ${u} AND g.graded_at <= ${before}
            AND (${exclude}::text IS NULL OR v.thread_id <> ${exclude}::text)
          ORDER BY v.thread_id, g.backfilled ASC, g.graded_at DESC
        ) c
        ORDER BY c.backfilled ASC, COALESCE(${ek}::text IS NOT NULL AND c.event_kind = ${ek}::text, false) DESC, c.graded_at DESC
        LIMIT ${n}`;
      const cands: HistoryCandidate[] = (rows ?? []).map((r) => ({
        threadId: String(r.thread_id ?? ''),
        kind: isNewsKind(r.kind) ? r.kind : kind,
        underlying: String(r.underlying ?? u).toUpperCase(),
        direction: r.direction as 'UP' | 'DOWN',
        probability: Number(r.probability),
        moveAtr: Number(r.move_atr),
        hit: r.direction_hit === null || r.direction_hit === undefined ? null : Boolean(r.direction_hit),
        backfilled: Boolean(r.backfilled),
        eventKind: r.event_kind ?? null,
        gradedAt: r.graded_at instanceof Date ? r.graded_at : new Date(r.graded_at),
      }));
      return rankHistory(cands, eventKind ?? null, n);
    } catch (err) {
      this.logger.warn(`[news-engine] history ${kind}/${u} failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }
}
