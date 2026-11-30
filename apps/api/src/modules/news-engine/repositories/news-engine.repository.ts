import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type {
  CalibrationBucket,
  Corroboration,
  DueView,
  EventRiskShadowFilter,
  EventRiskShadowInput,
  EventRiskShadowRow,
  HistoryCase,
  MarketCheck,
  NewsKind,
  NewsKindStatusPatch,
  NewsKindStatusRow,
  NewsSourceInput,
  NewsSourcePatch,
  NewsSourceRow,
  NewsThreadFilter,
  NewsThreadInput,
  NewsThreadMemberInput,
  NewsThreadMemberPatch,
  NewsThreadMemberRow,
  NewsThreadPatch,
  NewsThreadRow,
  NewsThreadViewInput,
  NewsThreadViewRow,
  NewsViewGradeFilter,
  NewsViewGradeInput,
  NewsViewGradePatch,
  NewsViewGradeRow,
  SimilarThread,
  ThreadView,
} from '../domain/news-engine.types';

/** Default caps when a caller passes no limit. */
export const NEWS_OPEN_THREADS_LIMIT = 50;
export const NEWS_VIEWS_DUE_LIMIT = 200;
const LIST_LIMIT = 500;

const isUnique = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const json = (v: unknown) => (v === undefined || v === null ? Prisma.JsonNull : (v as Prisma.InputJsonValue));
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const dropUndefined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const arr = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

/** A caller passed a value the schema cannot store (e.g. null for a NOT NULL json column). Thrown before Prisma. */
export class NewsEngineInputError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'NewsEngineInputError';
  }
}

/** A NOT NULL json column value: null/undefined is rejected with NewsEngineInputError instead of reaching Prisma. */
function requiredJson(field: string, v: unknown): Prisma.InputJsonValue {
  if (v === null || v === undefined) throw new NewsEngineInputError(field, `news-engine: ${field} is required (NOT NULL json), got ${v}`);
  return v as Prisma.InputJsonValue;
}

function toSource(r: any): NewsSourceRow {
  return { id: r.id, name: r.name, host: r.host ?? null, type: r.type, reliability: Number(r.reliability), graded: r.graded ?? 0, updatedAt: r.updatedAt };
}

function toThread(r: any): NewsThreadRow {
  return {
    id: r.id,
    claimKey: r.claimKey,
    kind: r.kind,
    title: r.title,
    status: r.status,
    eventId: r.eventId ?? null,
    horizonEnd: r.horizonEnd ?? null,
    firstSeen: r.firstSeen,
    lastSeen: r.lastSeen,
    importance: r.importance ?? 0,
  };
}

function toMember(r: any): NewsThreadMemberRow {
  return { id: r.id, threadId: r.threadId, articleId: r.articleId, sourceId: r.sourceId ?? null, wireGroup: r.wireGroup ?? null, addedAt: r.addedAt };
}

function toView(r: any): NewsThreadViewRow {
  return {
    id: r.id,
    threadId: r.threadId,
    revision: r.revision,
    madeAt: r.madeAt,
    trigger: r.trigger,
    model: r.model,
    backfilled: !!r.backfilled,
    corroboration: (r.corroboration ?? { independent: 0, sources: [], official: false, score: 0 }) as Corroboration,
    market: arr<MarketCheck>(r.market),
    history: arr<HistoryCase>(r.history),
    views: arr<ThreadView>(r.views),
    raw: r.raw ?? null,
    firstDueAt: r.firstDueAt ?? null,
    gradesComplete: !!r.gradesComplete,
    gradesNote: r.gradesNote ?? null,
  };
}

function toGrade(r: any): NewsViewGradeRow {
  return {
    id: r.id,
    viewId: r.viewId,
    underlying: r.underlying,
    kind: r.kind,
    direction: r.direction,
    probability: Number(r.probability),
    gradedAt: r.gradedAt,
    horizonEnd: r.horizonEnd,
    directionHit: r.directionHit ?? null,
    moveAtr: Number(r.moveAtr),
    inBand: !!r.inBand,
    tradePnl: num(r.tradePnl),
    paperTradeId: r.paperTradeId ?? null,
    backfilled: !!r.backfilled,
  };
}

function toKindStatus(r: any): NewsKindStatusRow {
  return {
    kind: r.kind,
    state: r.state,
    since: r.since,
    graded: r.graded ?? 0,
    brier: num(r.brier),
    buckets: arr<CalibrationBucket>(r.buckets),
    paperPnl: num(r.paperPnl) ?? 0,
    ownerOkAt: r.ownerOkAt ?? null,
    note: r.note ?? null,
    stored: true,
  };
}

function toShadow(r: any): EventRiskShadowRow {
  return {
    id: r.id,
    at: r.at,
    underlying: r.underlying,
    eventId: r.eventId ?? null,
    decisionRef: r.decisionRef,
    wouldBlock: !!r.wouldBlock,
    outcomePnl: num(r.outcomePnl),
    outcomeAt: r.outcomeAt ?? null,
  };
}

/** Earliest views[].horizonEnd, or null (no views / no parseable horizon). */
function firstDueOf(views: ThreadView[]): Date | null {
  const ts = views.map((v) => Date.parse(v.horizonEnd)).filter((t) => Number.isFinite(t));
  return ts.length ? new Date(Math.min(...ts)) : null;
}

/**
 * News engine data access: news_sources, news_threads, news_thread_members, news_thread_views, news_view_grades,
 * news_kind_status, event_risk_shadow. Writes only these seven tables; reads nothing else.
 *
 * Writes that a re-run may repeat are idempotent on their natural key (source name, member article, grade
 * view+underlying, shadow decision+underlying): a duplicate returns the existing row instead of throwing. Everything
 * else throws — callers decide.
 */
@Injectable()
export class NewsEngineRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Generated-client delegates, untyped so this compiles before `prisma generate` picks up the new models. */
  private get db(): any {
    return this.prisma as any;
  }

  // ─── news_sources ─────────────────────────────────────────────────────────────────────────────────────────

  /** Creates the source or updates the given fields of the existing one (by unique name). */
  async upsertSource(input: NewsSourceInput): Promise<NewsSourceRow> {
    const { name, ...rest } = input;
    const r = await this.db.newsSource.upsert({
      where: { name },
      create: dropUndefined({ name, ...rest }),
      update: dropUndefined(rest),
    });
    return toSource(r);
  }

  async getSource(id: string): Promise<NewsSourceRow | null> {
    const r = await this.db.newsSource.findUnique({ where: { id } });
    return r ? toSource(r) : null;
  }

  async sourceByName(name: string): Promise<NewsSourceRow | null> {
    const r = await this.db.newsSource.findUnique({ where: { name } });
    return r ? toSource(r) : null;
  }

  async listSources(): Promise<NewsSourceRow[]> {
    const rows = await this.db.newsSource.findMany({ orderBy: { name: 'asc' }, take: LIST_LIMIT * 4 });
    return rows.map(toSource);
  }

  async updateSource(id: string, patch: NewsSourcePatch): Promise<NewsSourceRow> {
    return toSource(await this.db.newsSource.update({ where: { id }, data: dropUndefined(patch) }));
  }

  async deleteSource(id: string): Promise<void> {
    await this.db.newsSource.delete({ where: { id } });
  }

  // ─── news_threads ─────────────────────────────────────────────────────────────────────────────────────────

  async createThread(input: NewsThreadInput): Promise<NewsThreadRow> {
    return toThread(await this.db.newsThread.create({ data: dropUndefined({ ...input }) }));
  }

  async getThread(id: string): Promise<NewsThreadRow | null> {
    const r = await this.db.newsThread.findUnique({ where: { id } });
    return r ? toThread(r) : null;
  }

  async updateThread(id: string, patch: NewsThreadPatch): Promise<NewsThreadRow> {
    return toThread(await this.db.newsThread.update({ where: { id }, data: dropUndefined({ ...patch }) }));
  }

  /** Deletes the thread; its members, views and their grades cascade. */
  async deleteThread(id: string): Promise<void> {
    await this.db.newsThread.delete({ where: { id } });
  }

  /** Threads by filter, newest last_seen first. */
  async listThreads(filter: NewsThreadFilter = {}): Promise<NewsThreadRow[]> {
    const rows = await this.db.newsThread.findMany({
      where: dropUndefined({ status: filter.status, kind: filter.kind, lastSeen: filter.since ? { gte: filter.since } : undefined }),
      orderBy: { lastSeen: 'desc' },
      take: Math.min(filter.limit ?? LIST_LIMIT, LIST_LIMIT),
    });
    return rows.map(toThread);
  }

  /** OPEN threads, most important first, then most recently seen. */
  async openThreads(limit = NEWS_OPEN_THREADS_LIMIT): Promise<NewsThreadRow[]> {
    const rows = await this.db.newsThread.findMany({
      where: { status: 'OPEN' },
      orderBy: [{ importance: 'desc' }, { lastSeen: 'desc' }],
      take: Math.max(0, Math.min(limit, LIST_LIMIT)),
    });
    return rows.map(toThread);
  }

  /**
   * One page of OPEN threads by id (keyset cursor: ids after `afterId`), for sweeps that must see EVERY open thread
   * whatever its importance or age (closing threads past their window). Pass the last id of a page to get the next.
   */
  async openThreadsPage(afterId: string | null, take = LIST_LIMIT): Promise<NewsThreadRow[]> {
    const rows = await this.db.newsThread.findMany({
      where: afterId ? { status: 'OPEN', id: { gt: afterId } } : { status: 'OPEN' },
      orderBy: { id: 'asc' },
      take: Math.max(1, Math.min(take, LIST_LIMIT)),
    });
    return rows.map(toThread);
  }

  /** The newest OPEN thread with this claim key seen at or after `since`, or null. */
  async threadByClaimKey(claimKey: string, since: Date): Promise<NewsThreadRow | null> {
    const r = await this.db.newsThread.findFirst({
      where: { claimKey, status: 'OPEN', lastSeen: { gte: since } },
      orderBy: { lastSeen: 'desc' },
    });
    return r ? toThread(r) : null;
  }

  /**
   * OPEN threads whose title is trigram-similar (pg_trgm similarity) to `title`, seen at or after `since`,
   * optionally of one kind, with similarity ≥ minSimilarity, best first.
   */
  async similarThreads(q: { title: string; kind?: NewsKind; since: Date; minSimilarity: number; limit?: number }): Promise<SimilarThread[]> {
    const kindClause = q.kind ? Prisma.sql`AND kind = ${q.kind}` : Prisma.empty;
    const rows: any[] = await this.db.$queryRaw(Prisma.sql`
      SELECT id, claim_key AS "claimKey", kind, title, status, event_id AS "eventId", horizon_end AS "horizonEnd",
             first_seen AS "firstSeen", last_seen AS "lastSeen", importance,
             similarity(title, ${q.title})::float8 AS similarity
        FROM news_threads
       WHERE status = 'OPEN' AND last_seen >= ${q.since} ${kindClause}
         AND similarity(title, ${q.title}) >= ${q.minSimilarity}
       ORDER BY similarity DESC, last_seen DESC
       LIMIT ${Math.max(1, Math.min(q.limit ?? 10, 100))}`);
    return rows.map((r) => ({ ...toThread(r), similarity: Number(r.similarity) }));
  }

  // ─── news_thread_members ──────────────────────────────────────────────────────────────────────────────────

  /** Adds the article to the thread. An article already in a thread returns its existing membership (unchanged). */
  async addMember(input: NewsThreadMemberInput): Promise<NewsThreadMemberRow> {
    try {
      return toMember(await this.db.newsThreadMember.create({ data: dropUndefined({ ...input }) }));
    } catch (err) {
      if (!isUnique(err)) throw err;
      const existing = await this.memberByArticle(input.articleId);
      if (existing) return existing;
      throw err;
    }
  }

  async getMember(id: string): Promise<NewsThreadMemberRow | null> {
    const r = await this.db.newsThreadMember.findUnique({ where: { id } });
    return r ? toMember(r) : null;
  }

  async memberByArticle(articleId: string): Promise<NewsThreadMemberRow | null> {
    const r = await this.db.newsThreadMember.findUnique({ where: { articleId } });
    return r ? toMember(r) : null;
  }

  /** The thread's members, oldest first. */
  async membersOf(threadId: string): Promise<NewsThreadMemberRow[]> {
    const rows = await this.db.newsThreadMember.findMany({ where: { threadId }, orderBy: { addedAt: 'asc' }, take: LIST_LIMIT });
    return rows.map(toMember);
  }

  async updateMember(id: string, patch: NewsThreadMemberPatch): Promise<NewsThreadMemberRow> {
    return toMember(await this.db.newsThreadMember.update({ where: { id }, data: dropUndefined({ ...patch }) }));
  }

  async deleteMember(id: string): Promise<void> {
    await this.db.newsThreadMember.delete({ where: { id } });
  }

  // ─── news_thread_views ────────────────────────────────────────────────────────────────────────────────────

  /** Stores a new view revision (latest + 1 for the thread; one retry if a concurrent writer took the number). */
  async createView(input: NewsThreadViewInput): Promise<NewsThreadViewRow> {
    const corroboration = requiredJson('corroboration', input.corroboration);
    const market = requiredJson('market', input.market);
    const history = requiredJson('history', input.history);
    const views = requiredJson('views', input.views);
    if (!Array.isArray(input.views)) throw new NewsEngineInputError('views', 'news-engine: views must be an array');
    const firstDueAt = firstDueOf(input.views);
    for (let attempt = 0; ; attempt++) {
      const latest = await this.db.newsThreadView.findFirst({ where: { threadId: input.threadId }, orderBy: { revision: 'desc' } });
      try {
        const r = await this.db.newsThreadView.create({
          data: {
            threadId: input.threadId,
            revision: (latest?.revision ?? 0) + 1,
            madeAt: input.madeAt,
            trigger: input.trigger,
            model: input.model,
            backfilled: input.backfilled ?? false,
            corroboration,
            market,
            history,
            views,
            raw: json(input.raw),
            firstDueAt,
            // No views: nothing to grade. Views but no parseable horizon: viewsDue could never return it (Task 6 I5).
            gradesComplete: input.views.length === 0 || firstDueAt === null,
            ...(input.views.length > 0 && firstDueAt === null ? { gradesNote: 'bad-horizon' } : {}),
          },
        });
        return toView(r);
      } catch (err) {
        if (!isUnique(err) || attempt >= 1) throw err;
      }
    }
  }

  async getView(id: string): Promise<NewsThreadViewRow | null> {
    const r = await this.db.newsThreadView.findUnique({ where: { id } });
    return r ? toView(r) : null;
  }

  /** The thread's highest revision, or null. */
  async latestView(threadId: string): Promise<NewsThreadViewRow | null> {
    const r = await this.db.newsThreadView.findFirst({ where: { threadId }, orderBy: { revision: 'desc' } });
    return r ? toView(r) : null;
  }

  /** Each thread's highest revision in ONE read (DISTINCT ON thread_id), keyed by thread id; threads with none are absent. */
  async latestViews(threadIds: readonly string[]): Promise<Map<string, NewsThreadViewRow>> {
    const ids = [...new Set(threadIds)].filter((id) => typeof id === 'string' && id.length > 0);
    const out = new Map<string, NewsThreadViewRow>();
    if (ids.length === 0) return out;
    const rows: any[] = await this.db.$queryRaw(Prisma.sql`
      SELECT DISTINCT ON (thread_id)
             id, thread_id AS "threadId", revision, made_at AS "madeAt", trigger, model, backfilled, corroboration,
             market, history, views, raw, first_due_at AS "firstDueAt", grades_complete AS "gradesComplete"
        FROM news_thread_views
       WHERE thread_id IN (${Prisma.join(ids)})
       ORDER BY thread_id, revision DESC`);
    for (const r of rows) out.set(r.threadId, toView(r));
    return out;
  }

  /** The thread's views, newest revision first. */
  async viewsOf(threadId: string, limit = LIST_LIMIT): Promise<NewsThreadViewRow[]> {
    const rows = await this.db.newsThreadView.findMany({ where: { threadId }, orderBy: { revision: 'desc' }, take: Math.min(limit, LIST_LIMIT) });
    return rows.map(toView);
  }

  async deleteView(id: string): Promise<void> {
    await this.db.newsThreadView.delete({ where: { id } });
  }

  /**
   * Views (every revision, live-made and backfilled) with at least one underlying whose horizonEnd ≤ now and no
   * grade row yet, earliest due first. Only wall-clock horizon is applied here: the grader still holds a view back
   * for event + settle and the trading calendar.
   *
   * Pages on past views that have nothing due (e.g. graded underlyings + one still in the future) until `limit` due
   * views are collected or the candidates run out, so such views can never starve the ones behind them. A view the
   * grader will never grade (superseded revision, unparseable horizon) must be closed with markGradesComplete.
   */
  async viewsDue(now: Date, limit = NEWS_VIEWS_DUE_LIMIT): Promise<DueView[]> {
    const want = Math.max(0, Math.min(limit, 1000));
    const page = Math.max(want, 1);
    const out: DueView[] = [];
    for (let skip = 0; out.length < want; skip += page) {
      const rows = await this.db.newsThreadView.findMany({
        where: { gradesComplete: false, firstDueAt: { lte: now } },
        orderBy: [{ firstDueAt: 'asc' }, { id: 'asc' }],
        skip,
        take: page,
      });
      if (!rows.length) break;
      const views: NewsThreadViewRow[] = rows.map(toView);
      const graded = await this.db.newsViewGrade.findMany({ where: { viewId: { in: views.map((v) => v.id) } } });
      const done = new Set(graded.map((g: any) => `${g.viewId}|${g.underlying}`));
      for (const view of views) {
        const due = view.views.filter((v) => {
          const t = Date.parse(v.horizonEnd);
          return Number.isFinite(t) && t <= now.getTime() && !done.has(`${view.id}|${v.underlying}`);
        });
        if (due.length) out.push({ view, due });
        if (out.length >= want) break;
      }
      if (rows.length < page) break;
    }
    return out;
  }

  /**
   * Closes a view for grading without a full grade set (superseded revision, unparseable horizon, …): it leaves
   * viewsDue for good. `reason` is stored on the row (grades_note).
   */
  /**
   * Moves an open view's due time to `until` (never earlier than it already is), so a view the grader is holding
   * (event + settle, data lag, missing data) leaves viewsDue until then instead of filling its page (Task 6 I4).
   */
  async deferView(viewId: string, until: Date): Promise<void> {
    await this.db.newsThreadView.updateMany({
      where: { id: viewId, gradesComplete: false, OR: [{ firstDueAt: null }, { firstDueAt: { lt: until } }] },
      data: { firstDueAt: until },
    });
  }

  async markGradesComplete(viewId: string, reason: string): Promise<void> {
    await this.db.newsThreadView.update({ where: { id: viewId }, data: { gradesComplete: true, gradesNote: String(reason).slice(0, 500) } });
  }

  // ─── news_view_grades ─────────────────────────────────────────────────────────────────────────────────────

  /**
   * Stores the grade of one underlying of a view (a repeat for the same view+underlying returns the existing row),
   * then marks the view grades-complete once every views[] underlying has a grade.
   */
  async createGrade(input: NewsViewGradeInput): Promise<NewsViewGradeRow> {
    let row: any;
    try {
      row = await this.db.newsViewGrade.create({
        data: dropUndefined({ ...input, backfilled: input.backfilled ?? false, tradePnl: input.tradePnl ?? undefined }),
      });
    } catch (err) {
      if (!isUnique(err)) throw err;
      row = await this.db.newsViewGrade.findFirst({ where: { viewId: input.viewId, underlying: input.underlying } });
      if (!row) throw err;
      // The first writer may have died between its insert and its completion step: complete it here too.
      await this.refreshGradesComplete(input.viewId);
      return toGrade(row);
    }
    await this.refreshGradesComplete(input.viewId);
    return toGrade(row);
  }

  private async refreshGradesComplete(viewId: string): Promise<void> {
    const v = await this.db.newsThreadView.findUnique({ where: { id: viewId } });
    if (!v || v.gradesComplete) return;
    const wanted = new Set(arr<ThreadView>(v.views).map((x) => x.underlying));
    const grades = await this.db.newsViewGrade.findMany({ where: { viewId } });
    const have = new Set(grades.map((g: any) => g.underlying));
    if ([...wanted].every((u) => have.has(u))) await this.db.newsThreadView.update({ where: { id: viewId }, data: { gradesComplete: true } });
  }

  async getGrade(id: string): Promise<NewsViewGradeRow | null> {
    const r = await this.db.newsViewGrade.findUnique({ where: { id } });
    return r ? toGrade(r) : null;
  }

  async gradesOf(viewId: string): Promise<NewsViewGradeRow[]> {
    const rows = await this.db.newsViewGrade.findMany({ where: { viewId }, orderBy: { underlying: 'asc' } });
    return rows.map(toGrade);
  }

  /** Grades by filter, newest graded_at first. */
  async listGrades(filter: NewsViewGradeFilter = {}): Promise<NewsViewGradeRow[]> {
    const rows = await this.db.newsViewGrade.findMany({
      where: dropUndefined({ kind: filter.kind, backfilled: filter.backfilled, gradedAt: filter.since ? { gte: filter.since } : undefined }),
      orderBy: { gradedAt: 'desc' },
      take: Math.min(filter.limit ?? 5000, 5000),
    });
    return rows.map(toGrade);
  }

  async updateGrade(id: string, patch: NewsViewGradePatch): Promise<NewsViewGradeRow> {
    return toGrade(await this.db.newsViewGrade.update({ where: { id }, data: dropUndefined({ ...patch }) }));
  }

  async deleteGrade(id: string): Promise<void> {
    await this.db.newsViewGrade.delete({ where: { id } });
  }

  // ─── news_kind_status ─────────────────────────────────────────────────────────────────────────────────────

  /** The kind's stored status, or the `context` default (stored: false, since epoch) when none is stored. */
  async kindStatus(kind: NewsKind): Promise<NewsKindStatusRow> {
    const r = await this.db.newsKindStatus.findUnique({ where: { kind } });
    if (r) return toKindStatus(r);
    return { kind, state: 'context', since: new Date(0), graded: 0, brier: null, buckets: [], paperPnl: 0, ownerOkAt: null, note: null, stored: false };
  }

  async listKindStatus(): Promise<NewsKindStatusRow[]> {
    const rows = await this.db.newsKindStatus.findMany({ orderBy: { kind: 'asc' } });
    return rows.map(toKindStatus);
  }

  /** Creates or patches the kind's status. A new row defaults to state `context`, since = now. */
  async upsertKindStatus(kind: NewsKind, patch: NewsKindStatusPatch, now: Date): Promise<NewsKindStatusRow> {
    const data = dropUndefined({ ...patch, buckets: patch.buckets === undefined ? undefined : requiredJson('buckets', patch.buckets) });
    const r = await this.db.newsKindStatus.upsert({
      where: { kind },
      create: { kind, state: 'context', since: now, buckets: json([]), ...data },
      update: data,
    });
    return toKindStatus(r);
  }

  /**
   * Compare-and-set on news_kind_status (Task 6 I1): applies `patch` only if the row still has the state, owner OK
   * and note the caller read in `expected` (a row not stored yet is created; a concurrent creator wins). Returns the
   * new row, or null when someone else wrote first — the caller re-reads and decides again.
   */
  async casKindStatus(
    kind: NewsKind,
    expected: Pick<NewsKindStatusRow, 'stored' | 'state' | 'ownerOkAt' | 'note'>,
    patch: NewsKindStatusPatch,
    now: Date,
  ): Promise<NewsKindStatusRow | null> {
    const data = dropUndefined({ ...patch, buckets: patch.buckets === undefined ? undefined : requiredJson('buckets', patch.buckets) });
    if (!expected.stored) {
      try {
        return toKindStatus(await this.db.newsKindStatus.create({ data: { kind, state: 'context', since: now, buckets: json([]), ...data } }));
      } catch (err) {
        if (isUnique(err)) return null;
        throw err;
      }
    }
    const res = await this.db.newsKindStatus.updateMany({
      where: { kind, state: expected.state, ownerOkAt: expected.ownerOkAt, note: expected.note },
      data,
    });
    if (!res?.count) return null;
    const r = await this.db.newsKindStatus.findUnique({ where: { kind } });
    return r ? toKindStatus(r) : null;
  }

  async deleteKindStatus(kind: NewsKind): Promise<void> {
    await this.db.newsKindStatus.delete({ where: { kind } });
  }

  // ─── event_risk_shadow ────────────────────────────────────────────────────────────────────────────────────

  /** Records what the event-risk rule would have done for one decision+underlying (a repeat returns the first row). */
  async recordEventRiskShadow(input: EventRiskShadowInput): Promise<EventRiskShadowRow> {
    try {
      return toShadow(await this.db.eventRiskShadow.create({ data: dropUndefined({ ...input }) }));
    } catch (err) {
      if (!isUnique(err)) throw err;
      const r = await this.db.eventRiskShadow.findFirst({ where: { decisionRef: input.decisionRef, underlying: input.underlying } });
      if (!r) throw err;
      return toShadow(r);
    }
  }

  async getEventRiskShadow(id: string): Promise<EventRiskShadowRow | null> {
    const r = await this.db.eventRiskShadow.findUnique({ where: { id } });
    return r ? toShadow(r) : null;
  }

  /** Shadow rows by filter, oldest first. */
  async listEventRiskShadow(filter: EventRiskShadowFilter = {}): Promise<EventRiskShadowRow[]> {
    const rows = await this.db.eventRiskShadow.findMany({
      where: dropUndefined({
        at: filter.since ? { gte: filter.since } : undefined,
        underlying: filter.underlying,
        wouldBlock: filter.wouldBlock,
        outcomeAt: filter.pendingOutcome ? null : undefined,
      }),
      orderBy: { at: 'asc' },
      take: Math.min(filter.limit ?? LIST_LIMIT, 5000),
    });
    return rows.map(toShadow);
  }

  async setEventRiskOutcome(id: string, outcomePnl: number | null, outcomeAt: Date): Promise<EventRiskShadowRow> {
    return toShadow(await this.db.eventRiskShadow.update({ where: { id }, data: { outcomePnl, outcomeAt } }));
  }

  async deleteEventRiskShadow(id: string): Promise<void> {
    await this.db.eventRiskShadow.delete({ where: { id } });
  }
}
