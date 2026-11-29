import { Inject, Injectable, Logger, type Provider } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { NEWS_THREADER, type NewsEngineMode, type NewsSourceRow, type NewsSourceType, type NewsThreadRow } from '../domain/news-engine.types';
import { NEWS_ENGINE_MODE } from '../news-engine.tokens';
import { NewsEngineRepository } from '../repositories/news-engine.repository';
import { sourceTypeOf } from '../sources/source-registry';
import { wireGroup, type WirePeer } from '../sources/wire-detect';
import { ClaimExtractorService, NewsClaimBudgetError, NewsClaimReplyError } from './claim-extractor.service';
import type { KnownThreadKey } from './claim.prompt';
import {
  assignThread,
  canonicalClaimKey,
  CLAIM_WAIT_MS,
  eligibleForThreading,
  EVENT_LOOKAHEAD_MS,
  fallbackClaim,
  isFallbackKey,
  pickEvent,
  settleEndOf,
  THREAD_SEARCH_BACK_MS,
  THREAD_TITLE_SIMILARITY,
  THREADER_BATCH,
  THREADER_LOOKBACK_MS,
  threadOpenAt,
  type ClaimKey,
  type LinkableEvent,
  type ThreadArticle,
} from './threader.domain';

// ─── Store (reads outside the news-engine tables) ────────────────────────────────────────────────────────────

/** An unthreaded article row; `sourceType` is filled by the service from the source registry. */
export type CandidateArticle = Omit<ThreadArticle, 'sourceType'>;

export interface ThreadingStore {
  /** Distinct sources of unthreaded, unfiltered articles fetched since `since`. */
  unthreadedSources(since: Date): Promise<string[]>;
  /**
   * Unthreaded, unfiltered articles fetched since `since` with read importance ≥ minImportance or a source in
   * `officialSources`, oldest published first.
   */
  candidates(since: Date, minImportance: number, officialSources: string[], limit: number): Promise<CandidateArticle[]>;
  /** Title + summary of articles (wire-copy peers). */
  articleTexts(ids: string[]): Promise<Array<{ id: string; title: string; summary: string | null }>>;
  /** market_events of a kind starting in [from, to]. */
  events(kind: string, from: Date, to: Date): Promise<LinkableEvent[]>;
}
export const NEWS_THREADING_STORE = 'NEWS_THREADING_STORE';

/** Raw SQL over news_articles / news_ai_reads / news_thread_members / market_events (read only). */
@Injectable()
export class PrismaThreadingStore implements ThreadingStore {
  constructor(private readonly prisma: PrismaService) {}

  async unthreadedSources(since: Date): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ source: string }>>(Prisma.sql`
      SELECT DISTINCT a."source" AS source
        FROM "news_articles" a
        LEFT JOIN "news_thread_members" m ON m."article_id" = a."id"
       WHERE a."fetchedAt" >= ${since} AND a."filtered" = false AND m."article_id" IS NULL`);
    return rows.map((r) => r.source);
  }

  async candidates(since: Date, minImportance: number, officialSources: string[], limit: number): Promise<CandidateArticle[]> {
    const official = officialSources.length ? Prisma.sql`OR a."source" IN (${Prisma.join(officialSources)})` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT a."id", a."title", a."summary", a."source", a."publishedAt", a."fetchedAt",
             r."importance" AS importance, r."takeaway" AS takeaway
        FROM "news_articles" a
        LEFT JOIN "news_ai_reads" r ON r."article_id" = a."id"
        LEFT JOIN "news_thread_members" m ON m."article_id" = a."id"
       WHERE a."fetchedAt" >= ${since} AND a."filtered" = false AND m."article_id" IS NULL
         AND (r."importance" >= ${minImportance} ${official})
       ORDER BY a."publishedAt" ASC
       LIMIT ${limit}`);
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      summary: r.summary ?? null,
      source: r.source,
      publishedAt: new Date(r.publishedAt),
      fetchedAt: new Date(r.fetchedAt),
      importance: r.importance === null || r.importance === undefined ? null : Number(r.importance),
      takeaway: r.takeaway ?? null,
    }));
  }

  async articleTexts(ids: string[]): Promise<Array<{ id: string; title: string; summary: string | null }>> {
    if (!ids.length) return [];
    return this.prisma.newsArticle.findMany({ where: { id: { in: ids } }, select: { id: true, title: true, summary: true } });
  }

  async events(kind: string, from: Date, to: Date): Promise<LinkableEvent[]> {
    const rows = await this.prisma.marketEvent.findMany({
      where: { kind, startsAt: { gte: from, lte: to } },
      orderBy: { startsAt: 'asc' },
      take: 200,
      select: { id: true, kind: true, key: true, startsAt: true },
    });
    return rows;
  }
}

// ─── Service ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface ThreaderRunSummary {
  ran: boolean;
  reason?: string;
  picked?: number;
  joined?: number;
  created?: number;
  /** Keyed without the AI (budget spent, reply rejected, AI down past CLAIM_WAIT_MS). */
  fallback?: number;
  /** Left for a later tick (AI busy / down, article younger than CLAIM_WAIT_MS). */
  waiting?: number;
  closed?: number;
  providerError?: string;
}

const KNOWN_KEYS_LIMIT = 60;
const TITLE_MAX = 300;
const OFFICIAL_TYPES: ReadonlySet<NewsSourceType> = new Set(['regulator', 'exchange']);
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isBusy = (e: unknown): boolean => e instanceof Error && ['AgentBusyError', 'AiQueueTimeout', 'AssistBusyError'].includes(e.name);

/**
 * Story threading (news engine Task 2), cron every 2 min ('news-engine-thread'). Each tick: closes threads past their
 * window, then keys up to THREADER_BATCH unthreaded articles (importance ≥ 40 or a regulator/exchange source, fetched
 * in the last 48 h, oldest first) with `news.claim` and places each one (threader.domain assignThread): join by claim
 * key, else by trigram title similarity within the window and kind, else a new thread (event-linked when the claim
 * names a scheduled event). Members get source_id and wire_group (Task 3 wire detection, thread members as peers).
 *
 * AI down / budget spent never stops threading: a spent budget or an unusable reply keys the article by the
 * fallback (title similarity only); a provider error stops AI calls for the tick and articles older than
 * CLAIM_WAIT_MS are keyed by the fallback, younger ones wait. NEWS_ENGINE=off: nothing runs.
 */
@Injectable()
export class ThreaderService {
  private readonly logger = new Logger(ThreaderService.name);
  private running = false;

  constructor(
    private readonly repo: NewsEngineRepository,
    private readonly claims: ClaimExtractorService,
    @Inject(NEWS_THREADING_STORE) private readonly store: ThreadingStore,
    @Inject(NEWS_ENGINE_MODE) private readonly mode: NewsEngineMode,
  ) {}

  @Cron('0 */2 * * * *', { name: 'news-engine-thread', timeZone: 'Asia/Kolkata' })
  async onTick(): Promise<ThreaderRunSummary> {
    if (!bootJobsEnabled()) return { ran: false, reason: 'boot jobs off' };
    return this.tick(new Date());
  }

  async tick(now: Date): Promise<ThreaderRunSummary> {
    if (this.mode === 'off') return { ran: false, reason: 'NEWS_ENGINE off' };
    if (this.running) return { ran: false, reason: 'previous run still going' };
    this.running = true;
    try {
      return await this.run(now);
    } catch (e) {
      this.logger.warn(`[news-thread] run failed: ${msg(e)}`);
      return { ran: true, reason: msg(e) };
    } finally {
      this.running = false;
    }
  }

  private async run(now: Date): Promise<ThreaderRunSummary> {
    const out = { picked: 0, joined: 0, created: 0, fallback: 0, waiting: 0, closed: 0 };
    out.closed = await this.closeStale(now);

    const registry = new Map<string, NewsSourceRow>((await this.repo.listSources()).map((s) => [s.name, s]));
    const typeOf = (name: string): NewsSourceType => registry.get(name)?.type ?? sourceTypeOf(name);
    const since = new Date(now.getTime() - THREADER_LOOKBACK_MS);
    const official = (await this.store.unthreadedSources(since)).filter((n) => OFFICIAL_TYPES.has(typeOf(n)));
    const batch = await this.store.candidates(since, 40, official, THREADER_BATCH);
    out.picked = batch.length;

    const known: KnownThreadKey[] = (await this.repo.listThreads({ status: 'OPEN', limit: KNOWN_KEYS_LIMIT }))
      .filter((t) => !isFallbackKey(t.claimKey) && threadOpenAt(t, now))
      .map((t) => ({ key: t.claimKey, kind: t.kind, title: t.title }));

    let providerError: string | undefined;
    let aiStopped = false;
    for (const c of batch) {
      const a: ThreadArticle = { ...c, sourceType: typeOf(c.source) };
      if (!eligibleForThreading(a)) continue;
      const waitedOut = now.getTime() - a.fetchedAt.getTime() >= CLAIM_WAIT_MS;
      let claim: ClaimKey | null = null;
      if (aiStopped) {
        claim = waitedOut ? fallbackClaim(a) : null;
      } else {
        try {
          claim = await this.claims.claimKey(a, known);
        } catch (e) {
          if (e instanceof NewsClaimBudgetError || e instanceof NewsClaimReplyError) {
            if (e instanceof NewsClaimReplyError) this.logger.warn(`[news-thread] claim reply rejected for ${a.id}: ${e.message}`);
            claim = fallbackClaim(a);
          } else {
            aiStopped = true;
            if (!isBusy(e)) providerError ??= msg(e);
            claim = waitedOut ? fallbackClaim(a) : null;
          }
        }
      }
      if (!claim) {
        out.waiting++;
        continue;
      }
      if (isFallbackKey(claim.key)) out.fallback++;
      const placed = await this.place(a, claim, now, registry);
      if (placed.created) {
        out.created++;
        if (!isFallbackKey(placed.thread.claimKey)) known.unshift({ key: placed.thread.claimKey, kind: placed.thread.kind, title: placed.thread.title });
      } else out.joined++;
    }
    if (providerError) this.logger.warn(`[news-thread] AI provider error, AI calls stopped for this tick: ${providerError}`);
    return { ran: true, ...out, ...(providerError ? { providerError } : {}) };
  }

  /** Places one keyed article; returns its thread and whether it was created. */
  private async place(a: ThreadArticle, raw: ClaimKey, now: Date, registry: Map<string, NewsSourceRow>): Promise<{ thread: NewsThreadRow; created: boolean }> {
    const at = new Date(Math.min(a.publishedAt.getTime(), now.getTime()));
    const events = raw.eventKind
      ? await this.store.events(raw.eventKind, new Date(at.getTime() - 7 * 86_400_000), new Date(at.getTime() + EVENT_LOOKAHEAD_MS))
      : [];
    const event = pickEvent(raw, events, at);
    const claim: ClaimKey = { ...raw, key: canonicalClaimKey(raw.key, event) ?? raw.key };

    const searchSince = new Date(at.getTime() - THREAD_SEARCH_BACK_MS);
    const byKey = isFallbackKey(claim.key) ? null : await this.repo.threadByClaimKey(claim.key, searchSince);
    const similar = await this.repo.similarThreads({ title: a.title, kind: claim.kind, since: searchSince, minSimilarity: THREAD_TITLE_SIMILARITY, limit: 10 });
    const candidates = [...(byKey ? [byKey] : []), ...similar];
    const threadId = assignThread(a, claim, candidates);
    // TODO(Task 10): use sourceIdFor(repo, name) from ../sources once committed (upserts on a miss, never null).
    const sourceId = registry.get(a.source)?.id ?? (await this.repo.sourceByName(a.source))?.id ?? null;

    if (threadId) {
      const t = candidates.find((x) => x.id === threadId)!;
      const members = await this.repo.membersOf(threadId);
      const texts = new Map((await this.store.articleTexts(members.map((m) => m.articleId))).map((x) => [x.id, x]));
      const peers: WirePeer[] = members
        .filter((m) => texts.has(m.articleId))
        .map((m) => ({ title: texts.get(m.articleId)!.title, summary: texts.get(m.articleId)!.summary, wireGroup: m.wireGroup }));
      await this.repo.addMember({ threadId, articleId: a.id, sourceId, wireGroup: wireGroup(a, peers), addedAt: now });
      const linkEvent = !t.eventId && event;
      const thread = await this.repo.updateThread(threadId, {
        lastSeen: new Date(Math.max(t.lastSeen.getTime(), at.getTime())),
        importance: Math.max(t.importance, a.importance ?? 0),
        ...(linkEvent ? { eventId: event.id, horizonEnd: settleEndOf(event.kind, event.startsAt) } : {}),
      });
      return { thread, created: false };
    }

    const thread = await this.repo.createThread({
      claimKey: claim.key,
      kind: claim.kind,
      title: a.title.length > TITLE_MAX ? `${a.title.slice(0, TITLE_MAX - 1)}…` : a.title,
      eventId: event?.id ?? null,
      horizonEnd: event ? settleEndOf(event.kind, event.startsAt) : null,
      firstSeen: at,
      lastSeen: at,
      importance: a.importance ?? 0,
    });
    await this.repo.addMember({ threadId: thread.id, articleId: a.id, sourceId, wireGroup: wireGroup(a, []), addedAt: now });
    return { thread, created: true };
  }

  /** OPEN threads past their window (event + settle, else 21 days after the last story) → CLOSED. */
  private async closeStale(now: Date): Promise<number> {
    const open = await this.repo.listThreads({ status: 'OPEN', limit: 500 });
    let n = 0;
    for (const t of open) {
      if (threadOpenAt(t, now)) continue;
      await this.repo.updateThread(t.id, { status: 'CLOSED' });
      n++;
    }
    return n;
  }
}

/**
 * What Task 10 adds to NewsEngineModule's providers (the module must import PrismaModule and provide
 * ConfigService / ClaudeCliTransport / AiCallRepository / SentinelCycleService). Mount ThreaderService only when
 * NEWS_ENGINE ≠ off (the cron also checks the mode).
 */
export const threaderProviders: Provider[] = [
  PrismaThreadingStore,
  { provide: NEWS_THREADING_STORE, useExisting: PrismaThreadingStore },
  ClaimExtractorService,
  ThreaderService,
  { provide: NEWS_THREADER, useExisting: ThreaderService },
];
