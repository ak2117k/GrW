import type { StoredMarketEvent } from '../news-events/types';
import { ThreadAgentService, type ThreadAgentData, type ThreadArticle } from './agent/thread-agent.service';
import { NewsDeskProvider } from './desk/news-desk.provider';
import type {
  DueView,
  NewsEngineMode,
  NewsKind,
  NewsKindStatusPatch,
  NewsKindStatusRow,
  NewsSourceInput,
  NewsSourceRow,
  NewsThreadInput,
  NewsThreadMemberInput,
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
} from './domain/news-engine.types';
import { DeskEventRiskLines } from './event-risk/desk-event-risk.adapter';
import type { RiskEvent } from './event-risk/event-risk';
import { GraderService, type GradeMarket, type GradeSources } from './grading/grader.service';
import { PromotionService } from './grading/promotion';
import type { NewsEngineRepository } from './repositories/news-engine.repository';
import { CorroboratorService } from './sources/corroboration';
import type { ClaimExtractorService } from './threading/claim-extractor.service';
import { trigramSimilarity, type ClaimKey } from './threading/threader.domain';
import { ThreaderService, type CandidateArticle, type ThreadingStore } from './threading/threader.service';

/**
 * End to end (Task 10): three RBI-hike articles → ONE thread linked to the Fri 4 Dec MPC → an event-linked view with
 * a probability → the desk's news block shows it with the event-risk line inWindow on Thu 3 Dec → graded only after
 * the settle (Mon 7 Dec 15:30 IST) → the kind's calibration row is written. With NEWS_ENGINE=off nothing runs.
 *
 * Real services throughout (ThreaderService, CorroboratorService, ThreadAgentService, NewsDeskProvider +
 * DeskEventRiskLines, GraderService, PromotionService) over one in-memory NewsEngineRepository; fakes only for the AI
 * transports, the article / event reads and the price source.
 */

const ist = (s: string) => new Date(`${s}+05:30`);
const FETCH_LAG_MS = 3 * 60_000;

const MPC: StoredMarketEvent = {
  id: 'ev-mpc-dec',
  scope: 'market',
  kind: 'rbi_mpc',
  key: 'IN',
  title: 'RBI monetary policy decision',
  startsAt: ist('2026-12-04T10:00:00'),
  allDay: false,
  impact: 'high',
  source: 'config/market-events.json',
  sourceRef: null,
  fetchedAt: ist('2026-11-01T00:00:00'),
} as StoredMarketEvent;
const SETTLE = ist('2026-12-07T15:30:00'); // MPC Fri 10:00 → close of the next session, Mon 7 Dec

const ARTICLES = [
  { id: 'e1', publishedAt: ist('2026-11-26T10:00:00'), source: 'Economic Times', title: 'RBI likely to hike repo rate by 25 bps on December 4, say economists', importance: 70 },
  { id: 'e2', publishedAt: ist('2026-11-27T09:30:00'), source: 'LiveMint', title: 'Economists see RBI raising the repo rate by 25 bps at the December policy', importance: 65 },
  { id: 'e3', publishedAt: ist('2026-11-28T11:00:00'), source: 'Business Standard Markets', title: 'SBI Research: RBI rate hike near-certain at the December 4 policy', importance: 72 },
];
// The model words the same claim differently on each day; the event canonicalisation makes them one key.
const CLAIMS: Record<string, ClaimKey> = {
  e1: { key: 'RBI|DEC-MPC|HIKE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'POLICY-RATE' },
  e2: { key: 'RBI|DECEMBER-POLICY|RAISE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'REPO-RATE' },
  e3: { key: 'RESERVE-BANK|DEC-POLICY|25BPS-HIKE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'POLICY-RATE' },
};

/** The one in-memory NewsEngineRepository every service shares (same semantics as the Prisma one for these calls). */
function memRepo() {
  const sources: NewsSourceRow[] = [];
  const threads: NewsThreadRow[] = [];
  const members: NewsThreadMemberRow[] = [];
  const views: NewsThreadViewRow[] = [];
  const grades: NewsViewGradeRow[] = [];
  const kinds = new Map<string, NewsKindStatusRow>();
  let seq = 0;
  const id = (p: string) => `${p}${++seq}`;
  const copy = <T>(x: T): T => ({ ...x });
  const def = (kind: NewsKind): NewsKindStatusRow => ({ kind, state: 'context', since: new Date(0), graded: 0, brier: null, buckets: [], paperPnl: 0, ownerOkAt: null, note: null, stored: false });
  const latest = (threadId: string) => views.filter((v) => v.threadId === threadId).sort((a, b) => b.revision - a.revision)[0] ?? null;
  const repo = {
    upsertSource: async (i: NewsSourceInput) => {
      let s = sources.find((x) => x.name === i.name);
      if (!s) sources.push((s = { id: id('src'), name: i.name, host: i.host ?? null, type: i.type, reliability: i.reliability ?? 0.5, graded: 0, updatedAt: new Date(0) } as NewsSourceRow));
      return copy(s);
    },
    sourceByName: async (name: string) => sources.find((s) => s.name === name) ?? null,
    listSources: async () => sources.map(copy),
    createThread: async (i: NewsThreadInput) => {
      const t = { id: id('t'), status: 'OPEN', eventId: null, horizonEnd: null, importance: 0, ...i } as NewsThreadRow;
      threads.push(t);
      return copy(t);
    },
    getThread: async (tid: string) => (threads.find((t) => t.id === tid) ? copy(threads.find((t) => t.id === tid)!) : null),
    updateThread: async (tid: string, p: NewsThreadPatch) => {
      const t = threads.find((x) => x.id === tid)!;
      Object.assign(t, Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)));
      return copy(t);
    },
    listThreads: async (f: { status?: string; limit?: number } = {}) =>
      threads.filter((t) => !f.status || t.status === f.status).sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime()).slice(0, f.limit ?? 500).map(copy),
    openThreadsPage: async (afterId: string | null, take = 500) =>
      threads.filter((t) => t.status === 'OPEN' && (afterId === null || t.id > afterId)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, take).map(copy),
    openThreads: async (limit = 50) => threads.filter((t) => t.status === 'OPEN').sort((a, b) => b.importance - a.importance || b.lastSeen.getTime() - a.lastSeen.getTime()).slice(0, limit).map(copy),
    threadByClaimKey: async (key: string, since: Date) =>
      threads.filter((t) => t.claimKey === key && t.status === 'OPEN' && t.lastSeen >= since).sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime())[0] ?? null,
    similarThreads: async (q: { title: string; kind?: string; since: Date; minSimilarity: number }): Promise<SimilarThread[]> =>
      threads
        .filter((t) => t.status === 'OPEN' && t.lastSeen >= q.since && (!q.kind || t.kind === q.kind))
        .map((t) => ({ ...t, similarity: trigramSimilarity(t.title, q.title) }))
        .filter((t) => t.similarity >= q.minSimilarity)
        .sort((a, b) => b.similarity - a.similarity),
    addMember: async (i: NewsThreadMemberInput) => {
      const had = members.find((m) => m.articleId === i.articleId);
      if (had) return copy(had);
      const m = { id: id('m'), sourceId: null, wireGroup: null, ...i } as NewsThreadMemberRow;
      members.push(m);
      return copy(m);
    },
    membersOf: async (tid: string) => members.filter((m) => m.threadId === tid).map(copy),
    createView: async (i: NewsThreadViewInput) => {
      const revision = (latest(i.threadId)?.revision ?? 0) + 1;
      const due = i.views.map((v) => Date.parse(v.horizonEnd)).filter(Number.isFinite);
      const v: NewsThreadViewRow = {
        id: id('v'),
        revision,
        backfilled: false,
        raw: null,
        ...i,
        firstDueAt: due.length ? new Date(Math.min(...due)) : null,
        gradesComplete: i.views.length === 0,
      } as NewsThreadViewRow;
      views.push(v);
      return copy(v);
    },
    getView: async (vid: string) => (views.find((v) => v.id === vid) ? copy(views.find((v) => v.id === vid)!) : null),
    latestView: async (tid: string) => latest(tid),
    latestViews: async (ids: readonly string[]) => new Map(ids.map((i) => [i, latest(i)] as const).filter((x): x is [string, NewsThreadViewRow] => !!x[1])),
    viewsOf: async (tid: string) => views.filter((v) => v.threadId === tid).sort((a, b) => b.revision - a.revision).map(copy),
    viewsDue: async (now: Date): Promise<DueView[]> =>
      views
        .filter((v) => !v.gradesComplete && v.firstDueAt && v.firstDueAt <= now)
        .map((v) => ({ view: copy(v), due: v.views.filter((x) => Date.parse(x.horizonEnd) <= now.getTime() && !grades.some((g) => g.viewId === v.id && g.underlying === x.underlying)) }))
        .filter((d) => d.due.length > 0),
    deferView: async (vid: string, until: Date) => {
      const v = views.find((x) => x.id === vid)!;
      if (!v.gradesComplete && (!v.firstDueAt || v.firstDueAt < until)) v.firstDueAt = until;
    },
    markGradesComplete: async (vid: string, reason: string) => {
      const v = views.find((x) => x.id === vid)!;
      Object.assign(v, { gradesComplete: true, gradesNote: reason });
    },
    createGrade: async (i: NewsViewGradeInput) => {
      const had = grades.find((g) => g.viewId === i.viewId && g.underlying === i.underlying);
      if (had) return copy(had);
      const g = { id: id('g'), tradePnl: null, paperTradeId: null, backfilled: false, ...i } as NewsViewGradeRow;
      grades.push(g);
      const v = views.find((x) => x.id === i.viewId)!;
      if (v.views.every((x) => grades.some((y) => y.viewId === v.id && y.underlying === x.underlying))) v.gradesComplete = true;
      return copy(g);
    },
    gradesOf: async (vid: string) => grades.filter((g) => g.viewId === vid).map(copy),
    listGrades: async (f: NewsViewGradeFilter = {}) =>
      grades
        .filter((g) => (f.kind === undefined || g.kind === f.kind) && (f.backfilled === undefined || g.backfilled === f.backfilled) && (!f.since || g.gradedAt >= f.since))
        .sort((a, b) => b.gradedAt.getTime() - a.gradedAt.getTime())
        .slice(0, f.limit ?? 5000)
        .map(copy),
    updateGrade: async (gid: string, p: NewsViewGradePatch) => {
      const g = grades.find((x) => x.id === gid)!;
      Object.assign(g, p);
      return copy(g);
    },
    kindStatus: async (kind: NewsKind) => (kinds.has(kind) ? copy(kinds.get(kind)!) : def(kind)),
    listKindStatus: async () => [...kinds.values()].map(copy),
    casKindStatus: async (kind: NewsKind, expected: Pick<NewsKindStatusRow, 'stored' | 'state' | 'ownerOkAt' | 'note'>, patch: NewsKindStatusPatch, now: Date) => {
      const cur = kinds.get(kind);
      const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      if (!expected.stored) {
        if (cur) return null;
        const row = { ...def(kind), since: now, ...clean, stored: true } as NewsKindStatusRow;
        kinds.set(kind, row);
        return copy(row);
      }
      if (!cur || cur.state !== expected.state || String(cur.ownerOkAt) !== String(expected.ownerOkAt) || cur.note !== expected.note) return null;
      Object.assign(cur, clean);
      return copy(cur);
    },
  };
  return { repo: repo as unknown as NewsEngineRepository, sources, threads, members, views, grades, kinds };
}

function harness(mode: NewsEngineMode) {
  const db = memRepo();
  const clock = { now: new Date(0) };
  const rows: CandidateArticle[] = ARTICLES.map((a) => ({ ...a, summary: null, fetchedAt: new Date(a.publishedAt.getTime() + FETCH_LAG_MS), takeaway: null }));
  const store: ThreadingStore = {
    candidates: async (q) =>
      rows
        .filter((r) => r.fetchedAt >= q.fetchedSince && r.fetchedAt <= clock.now && r.publishedAt >= q.publishedSince)
        .filter((r) => !db.members.some((m) => m.articleId === r.id) && !q.excludeIds.includes(r.id))
        .filter((r) => r.importance !== null && r.importance >= q.minImportance)
        .slice(0, q.limit),
    articleTexts: async (ids) => rows.filter((r) => ids.includes(r.id)).map((r) => ({ id: r.id, title: r.title, summary: r.summary })),
    events: async (kind, from, to) => [MPC].filter((e) => e.kind === kind && e.startsAt >= from && e.startsAt <= to),
  };
  const claimKey = jest.fn(async (a: { id: string }) => CLAIMS[a.id]);
  const threader = new ThreaderService(db.repo, { claimKey } as unknown as ClaimExtractorService, store, mode);

  // Thread agent: the real corroborator over the same repo; the AI reply states BANKNIFTY DOWN at 0.68.
  const articlePrisma = { newsArticle: { findMany: jest.fn(async () => ARTICLES.map((a) => ({ id: a.id, title: a.title, source: a.source }))) } };
  const corroborator = new CorroboratorService(db.repo, articlePrisma as never);
  const story = (a: (typeof ARTICLES)[number]): ThreadArticle => ({
    id: a.id,
    title: a.title,
    summary: null,
    source: a.source,
    publishedAt: a.publishedAt,
    instruments: ['SBIN', 'HDFCBANK'],
    indices: ['BANKNIFTY'],
    sectors: ['BANKS'],
    read: { direction: 'BEAR', strength: 60, importance: a.importance, takeaway: 'a hike squeezes bank margins', affected: [{ kind: 'INDEX', name: 'BANKNIFTY', direction: 'BEAR', why: 'rates' }] },
  });
  const data: ThreadAgentData = {
    articles: async (ids) => ARTICLES.filter((a) => ids.includes(a.id)).map(story),
    eventsFrom: async (from) => [MPC].filter((e) => e.startsAt >= from),
    eventsByIds: async (ids) => [MPC].filter((e) => ids.includes(e.id)),
    tradeable: async () => new Set(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'SENSEX', 'SBIN', 'HDFCBANK']),
    callsSince: async () => ({ total: 0, opus: 0 }),
  };
  const create = jest.fn(async () => ({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          importance: 74,
          summary: 'A December hike is widely expected; banks lag on margin worries.',
          views: [{ underlying: 'BANKNIFTY', direction: 'DOWN', probability: 0.68, moveBand: 'MEDIUM', horizonEnd: '2026-12-01T10:00:00Z', pricedIn: 0.3, reasons: ['three independent outlets', 'MPC Fri 4 Dec'] }],
        }),
      },
    ],
    stop_reason: 'end_turn',
  }));
  const market = { check: jest.fn(async (u: string, _since: Date, now: Date) => ({ underlying: u, moveAtr: -0.2, trend15m: 'DOWN' as const, oiChangeNear: null, vix: 13, asOf: now.toISOString(), missing: [] as string[] })) };
  const agent = new ThreadAgentService(db.repo, { messages: { create } } as never, corroborator, market, { similar: async () => [] }, data, mode);

  // Desk: the real provider (NEWS_DESK=on: the desk sees news) + Task 8's rule over the stored calendar.
  const deskPrisma = { marketEvent: { findMany: jest.fn(async () => [{ id: MPC.id, startsAt: MPC.startsAt }]) } };
  const highImpactEvents = jest.fn(async () => [MPC as unknown as RiskEvent]);
  const desk = new NewsDeskProvider(mode, db.repo, deskPrisma as never, new DeskEventRiskLines({ highImpactEvents }), 'on');

  // Grading: BANKNIFTY 59,000 before the MPC, 58,000 after it; daily ATR 500 → a −2 ATR move (a DOWN hit).
  const gradeMarket: GradeMarket = {
    close15mAt: jest.fn(async (_u: string, at: Date) => (at < MPC.startsAt ? 59_000 : 58_000)),
    dailyAtr: jest.fn(async () => 500),
  };
  const sources: GradeSources = {
    eventById: async (eid) => (eid === MPC.id ? { kind: MPC.kind, startsAt: MPC.startsAt, allDay: false } : null),
    newsLeadTrades: async () => null,
    tradesByIds: async () => null,
  };
  const alert = jest.fn(async () => true);
  const promotion = new PromotionService(db.repo, alert);
  const grader = new GraderService(db.repo, mode, gradeMarket, sources, promotion);
  return { db, clock, threader, claimKey, agent, create, desk, highImpactEvents, grader, gradeMarket };
}

describe('news engine end to end (Task 10)', () => {
  it('three RBI-hike articles → one thread → event-linked view → desk block inWindow on 3 Dec → graded after the 7 Dec settle → calibration row', async () => {
    const h = harness('shadow');

    // 1. Threading: one tick a few minutes after each article is fetched.
    for (const a of ARTICLES) {
      h.clock.now = new Date(a.publishedAt.getTime() + FETCH_LAG_MS + 60_000);
      await h.threader.tick(h.clock.now);
    }
    expect(h.db.threads).toHaveLength(1);
    const [thread] = h.db.threads;
    expect(thread).toMatchObject({ claimKey: 'RBI|RBI_MPC-20261204|HIKE', kind: 'rates', eventId: MPC.id, status: 'OPEN' });
    expect(thread.horizonEnd).toEqual(SETTLE);
    expect(h.db.members.map((m) => m.articleId).sort()).toEqual(['e1', 'e2', 'e3']);

    // 2. The thread agent states the view (Sun 29 Nov): event-linked, so it holds until the settle.
    const r = await h.agent.tick(ist('2026-11-29T15:30:00'));
    expect(r.written).toBe(1);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.db.views).toHaveLength(1);
    const [view] = h.db.views;
    expect(view.backfilled).toBe(false);
    expect(view.corroboration.independent).toBe(3);
    expect(view.views).toHaveLength(1);
    expect(view.views[0]).toMatchObject({ underlying: 'BANKNIFTY', direction: 'DOWN', probability: 0.68, horizonEnd: SETTLE.toISOString() });

    // 3. The desk on Thu 3 Dec 11:00 IST: the view, and the MPC event-risk line inside its window (context only).
    const block = await h.desk.block(ist('2026-12-03T11:00:00'), ['BANKNIFTY', 'NIFTY']);
    expect(block.views).toHaveLength(1);
    expect(block.views[0]).toMatchObject({ threadId: thread.id, underlying: 'BANKNIFTY', direction: 'DOWN', probability: 0.68, kind: 'rates', kindState: 'context', acts: 'context', eventAt: MPC.startsAt.toISOString() });
    expect(block.eventRisk).toEqual(
      expect.arrayContaining([
        { underlying: 'BANKNIFTY', event: 'rbi_mpc: RBI monetary policy decision', startsAt: MPC.startsAt.toISOString(), inWindow: true },
        { underlying: 'NIFTY', event: 'rbi_mpc: RBI monetary policy decision', startsAt: MPC.startsAt.toISOString(), inWindow: true },
      ]),
    );
    expect(block.eventRiskNote).toBeUndefined();
    // Wed 2 Dec: the same event is ahead but not yet in its window.
    expect((await h.desk.block(ist('2026-12-02T11:00:00'), ['BANKNIFTY'])).eventRisk[0]).toMatchObject({ underlying: 'BANKNIFTY', inWindow: false });

    // 4. Grading: held through the MPC day and Monday's session; graded only after the settle (+ the 20 min data lag).
    for (const t of ['2026-12-04T12:00:00', '2026-12-05T12:00:00', '2026-12-07T10:15:00', '2026-12-07T15:30:00', '2026-12-07T15:45:00']) {
      expect((await h.grader.tick(ist(t))).graded).toBe(0);
    }
    expect(h.db.grades).toHaveLength(0);
    const g = await h.grader.tick(ist('2026-12-07T16:00:00'));
    expect(g.graded).toBe(1);
    expect(h.db.grades).toHaveLength(1);
    expect(h.db.grades[0]).toMatchObject({ viewId: view.id, underlying: 'BANKNIFTY', kind: 'rates', direction: 'DOWN', probability: 0.68, directionHit: true, inBand: false, backfilled: false, moveAtr: -2 });
    expect(h.db.grades[0].horizonEnd).toEqual(SETTLE);
    // The reference is the last close known when the view was made (event thread: leak-safe, before the MPC).
    expect(h.gradeMarket.close15mAt).toHaveBeenCalledWith('BANKNIFTY', view.madeAt, new Date(view.madeAt.getTime() - 7 * 86_400_000));

    // 5. Calibration: the kind's row now holds the graded view (Brier of one 0.68 call that came right).
    const status = h.db.kinds.get('rates');
    expect(status).toMatchObject({ stored: true, state: 'context', graded: 1 });
    expect(status!.brier).toBeCloseTo((1 - 0.68) ** 2, 4);
    expect(status!.buckets).toEqual([expect.objectContaining({ lo: 0.6, n: 1, hitRate: 1 })]);
    // A later tick grades nothing twice.
    expect((await h.grader.tick(ist('2026-12-07T16:15:00'))).graded).toBe(0);
  });

  it('NEWS_ENGINE=off: nothing runs — no claim call, no thread, no view, no AI call, no desk block, no grade, no event read', async () => {
    const h = harness('off');
    for (const a of ARTICLES) {
      h.clock.now = new Date(a.publishedAt.getTime() + FETCH_LAG_MS + 60_000);
      expect((await h.threader.tick(h.clock.now)).ran).toBe(false);
    }
    expect((await h.agent.tick(ist('2026-11-29T15:30:00'))).outcome).toBe('off');
    expect(h.desk.enabled()).toBe(false);
    expect(await h.desk.block(ist('2026-12-03T11:00:00'), ['BANKNIFTY'])).toEqual({ views: [], eventRisk: [] });
    expect(await h.desk.leads(new Date(0), ist('2026-12-03T11:00:00'))).toEqual([]);
    expect((await h.grader.tick(ist('2026-12-07T16:00:00'))).skipped).toBe('off');
    expect(h.claimKey).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.highImpactEvents).not.toHaveBeenCalled();
    expect(h.gradeMarket.close15mAt).not.toHaveBeenCalled();
    expect({ threads: h.db.threads, members: h.db.members, views: h.db.views, grades: h.db.grades, kinds: [...h.db.kinds.keys()], sources: h.db.sources }).toEqual({
      threads: [],
      members: [],
      views: [],
      grades: [],
      kinds: [],
      sources: [],
    });
  });
});
