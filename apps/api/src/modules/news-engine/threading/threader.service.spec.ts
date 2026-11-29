import type { NewsSourceRow, NewsThreadInput, NewsThreadMemberInput, NewsThreadMemberRow, NewsThreadPatch, NewsThreadRow, SimilarThread } from '../domain/news-engine.types';
import type { NewsEngineRepository } from '../repositories/news-engine.repository';
import { NewsClaimBudgetError, type ClaimExtractorService } from './claim-extractor.service';
import type { KnownThreadKey } from './claim.prompt';
import { isFallbackKey, trigramSimilarity, type ClaimKey, type ThreadArticle } from './threader.domain';
import { LOW_IMPORTANCE_ARTICLE, RBI_HIKE_ARTICLES, RBI_LIQUIDITY_ARTICLE, RBI_MPC_EVENTS, type FixtureArticle } from './threader.fixture';
import { ThreaderService, type CandidateArticle, type ThreaderRunSummary, type ThreadingStore } from './threader.service';

const FETCH_LAG_MS = 5 * 60_000;

/** In-memory NewsEngineRepository (threads, members, sources) with pg_trgm-equivalent similarThreads. */
function fakeRepo(sources: NewsSourceRow[] = []) {
  const threads: NewsThreadRow[] = [];
  const members: NewsThreadMemberRow[] = [];
  let seq = 0;
  const repo = {
    listSources: async () => sources,
    sourceByName: async (name: string) => sources.find((s) => s.name === name) ?? null,
    listThreads: async (f: { status?: string; limit?: number } = {}) =>
      threads
        .filter((t) => !f.status || t.status === f.status)
        .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime())
        .slice(0, f.limit ?? 500),
    threadByClaimKey: async (key: string, since: Date) =>
      threads.filter((t) => t.claimKey === key && t.status === 'OPEN' && t.lastSeen >= since).sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime())[0] ?? null,
    similarThreads: async (q: { title: string; kind?: string; since: Date; minSimilarity: number }): Promise<SimilarThread[]> =>
      threads
        .filter((t) => t.status === 'OPEN' && t.lastSeen >= q.since && (!q.kind || t.kind === q.kind))
        .map((t) => ({ ...t, similarity: trigramSimilarity(t.title, q.title) }))
        .filter((t) => t.similarity >= q.minSimilarity)
        .sort((a, b) => b.similarity - a.similarity),
    createThread: async (i: NewsThreadInput) => {
      const t: NewsThreadRow = { id: `t${++seq}`, status: 'OPEN', eventId: null, horizonEnd: null, importance: 0, ...i } as NewsThreadRow;
      threads.push(t);
      return { ...t };
    },
    updateThread: async (id: string, p: NewsThreadPatch) => {
      const t = threads.find((x) => x.id === id)!;
      Object.assign(t, Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)));
      return { ...t };
    },
    addMember: async (i: NewsThreadMemberInput) => {
      const m: NewsThreadMemberRow = { id: `m${members.length + 1}`, sourceId: null, wireGroup: null, ...i } as NewsThreadMemberRow;
      members.push(m);
      return m;
    },
    membersOf: async (threadId: string) => members.filter((m) => m.threadId === threadId),
  };
  return { repo: repo as unknown as NewsEngineRepository, threads, members };
}

/** `clock.now` hides rows not fetched yet (a real table has no future rows). */
const clock = { now: new Date(8.64e15) };

function fakeStore(articles: FixtureArticle[], members: NewsThreadMemberRow[]): ThreadingStore {
  const rows: CandidateArticle[] = articles.map((f) => ({
    id: f.id,
    title: f.title,
    summary: null,
    source: f.source,
    publishedAt: new Date(f.publishedAt),
    fetchedAt: new Date(Date.parse(f.publishedAt) + FETCH_LAG_MS),
    importance: f.importance,
    takeaway: null,
  }));
  const unthreaded = (since: Date) => rows.filter((r) => r.fetchedAt >= since && r.fetchedAt <= clock.now && !members.some((m) => m.articleId === r.id));
  return {
    unthreadedSources: async (since) => [...new Set(unthreaded(since).map((r) => r.source))],
    candidates: async (since, min, official, limit) =>
      unthreaded(since)
        .filter((r) => (r.importance ?? -1) >= min || official.includes(r.source))
        .sort((a, b) => a.publishedAt.getTime() - b.publishedAt.getTime())
        .slice(0, limit),
    articleTexts: async (ids) => rows.filter((r) => ids.includes(r.id)).map((r) => ({ id: r.id, title: r.title, summary: r.summary })),
    events: async (kind, from, to) =>
      RBI_MPC_EVENTS.filter((e) => e.kind === kind)
        .map((e) => ({ ...e, startsAt: new Date(e.startsAt) }))
        .filter((e) => e.startsAt >= from && e.startsAt <= to),
  };
}

/** The claims a model plausibly returns: the same claim worded differently on different days. */
const HIKE_CLAIMS: Record<string, ClaimKey> = {
  cmvj62ikm019tut01ggcfftnm: { key: 'RBI|DEC-MPC|HIKE', kind: 'rates', eventKind: 'rbi_mpc' },
  cmvjiqzti08pyob011p7iwkev: { key: 'RBI|MPC-MINUTES|RATE-HIKE', kind: 'rates', eventKind: 'rbi_mpc' },
  cmvq2illj0ed5la01zzc4us5y: { key: 'RBI|DECEMBER-POLICY|50BPS-HIKE', kind: 'rates', eventKind: 'rbi_mpc' },
  cmwx4bw363z2xlp01l1t764n2: { key: 'RBI|FOOD-INFLATION|HAWKISH', kind: 'inflation', eventKind: 'rbi_mpc' },
  // the model reused the key it was offered
  cmwx4v6lv44jilp01nolp7ic7: { key: 'RBI|RBI_MPC-20261204|HIKE', kind: 'rates', eventKind: 'rbi_mpc' },
  cmwyy254y030gn401qo5rnvhp: { key: 'RBI|DEC-MPC|HIKE-BETS', kind: 'rates', eventKind: 'rbi_mpc' },
  cmwzto90i1ocgn401phgay4k2: { key: 'RBI|DEC-POLICY|RAISE', kind: 'rates', eventKind: 'rbi_mpc' },
  cmx1o487p1rl3tf01rnnfxk3l: { key: 'RBI|DEC-MPC|HIKE', kind: 'rates', eventKind: 'rbi_mpc' },
  cmwyzb5sr07qtn401ps5b08xw: { key: 'RBI|CRR|EASE', kind: 'rates', eventKind: null },
};

function fakeClaims(impl?: (a: ThreadArticle, known: readonly KnownThreadKey[]) => Promise<ClaimKey>) {
  const claimKey = jest.fn(impl ?? (async (a: ThreadArticle) => HIKE_CLAIMS[a.id]));
  return { claims: { claimKey } as unknown as ClaimExtractorService, claimKey };
}

const ALL = [...RBI_HIKE_ARTICLES, RBI_LIQUIDITY_ARTICLE, LOW_IMPORTANCE_ARTICLE].sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt));
const ET: NewsSourceRow = { id: 'src-et', name: 'Economic Times', host: 'economictimes.indiatimes.com', type: 'newspaper', reliability: 0.6, graded: 0, updatedAt: new Date(0) };

/** One tick per article, a minute after it was fetched (the cron runs every 2 min). */
async function replay(svc: ThreaderService, articles: FixtureArticle[], lagMs = FETCH_LAG_MS + 60_000) {
  const out: ThreaderRunSummary[] = [];
  for (const a of articles) {
    clock.now = new Date(Date.parse(a.publishedAt) + lagMs);
    out.push(await svc.tick(clock.now));
  }
  return out;
}

describe('ThreaderService.tick', () => {
  it('the RBI December-hike headlines of 22 Oct, 26 Oct, 26–27 Nov and 29 Nov land in ONE thread; the CRR liquidity story does not', async () => {
    const { repo, threads, members } = fakeRepo([ET]);
    const { claims, claimKey } = fakeClaims();
    const svc = new ThreaderService(repo, claims, fakeStore(ALL, members), 'shadow');
    await replay(svc, ALL);

    const hikeIds = RBI_HIKE_ARTICLES.map((a) => a.id);
    const threadOf = (id: string) => members.find((m) => m.articleId === id)?.threadId;
    const hikeThreads = new Set(hikeIds.map(threadOf));
    expect(hikeThreads.size).toBe(1);
    expect([...hikeThreads][0]).toBeDefined();

    const hike = threads.find((t) => t.id === threadOf(hikeIds[0]))!;
    expect(hike.claimKey).toBe('RBI|RBI_MPC-20261204|HIKE');
    expect(hike.eventId).toBe('cmvauexmu000aqo01c0fpeuqq');
    // MPC Fri 4 Dec 10:00 IST + 1 trading day → Mon 7 Dec 15:30 IST
    expect(hike.horizonEnd?.toISOString()).toBe('2026-12-07T10:00:00.000Z');
    expect(hike.title).toBe('Indian bonds steady after RBI minutes signal more rate hikes');
    expect(hike.firstSeen.toISOString()).toBe('2026-10-22T06:17:30.000Z');
    expect(hike.lastSeen.toISOString()).toBe('2026-11-29T09:34:44.000Z');
    expect(hike.importance).toBe(80);
    expect(hike.status).toBe('OPEN');

    const crr = threadOf(RBI_LIQUIDITY_ARTICLE.id);
    expect(crr).toBeDefined();
    expect(crr).not.toBe(hike.id);
    expect(threads.find((t) => t.id === crr)!.claimKey).toBe('RBI|CRR|EASE');

    // importance 20 (stored read): never keyed, never threaded
    expect(claimKey.mock.calls.map((c) => c[0].id)).not.toContain(LOW_IMPORTANCE_ARTICLE.id);
    expect(threadOf(LOW_IMPORTANCE_ARTICLE.id)).toBeUndefined();

    // the open thread's key is offered to the model for reuse
    const offered = claimKey.mock.calls.find((c) => c[0].id === 'cmwx4v6lv44jilp01nolp7ic7')![1];
    expect(offered.map((k) => k.key)).toContain('RBI|RBI_MPC-20261204|HIKE');

    // source registry id on the member
    expect(members.find((m) => m.articleId === hikeIds[0])!.sourceId).toBe('src-et');
  });

  it('without the event link the 31-day gap (26 Oct → 26 Nov) is past the 21-day window: a new thread, the old one closed', async () => {
    const { repo, threads, members } = fakeRepo();
    const { claims } = fakeClaims(async (a) => ({ ...HIKE_CLAIMS[a.id], key: 'RBI|DEC-MPC|HIKE', eventKind: null }));
    const svc = new ThreaderService(repo, claims, fakeStore(RBI_HIKE_ARTICLES, members), 'shadow');
    const runs = await replay(svc, RBI_HIKE_ARTICLES);
    expect(new Set(members.map((m) => m.threadId)).size).toBe(2);
    expect(threads[0].status).toBe('CLOSED');
    expect(runs.reduce((n, r) => n + (r.closed ?? 0), 0)).toBe(1);
  });

  it('budget spent: articles are keyed by the fallback and a copied headline still joins by title similarity', async () => {
    const pair = RBI_HIKE_ARTICLES.slice(3, 5);
    const { repo, threads, members } = fakeRepo();
    const { claims } = fakeClaims(async () => {
      throw new NewsClaimBudgetError(400);
    });
    const svc = new ThreaderService(repo, claims, fakeStore(pair, members), 'shadow');
    const runs = await replay(svc, pair);
    expect(runs.map((r) => r.fallback)).toEqual([1, 1]);
    expect(threads).toHaveLength(1);
    expect(isFallbackKey(threads[0].claimKey)).toBe(true);
    expect(threads[0].kind).toBe('rates');
    expect(members.map((m) => m.threadId)).toEqual([threads[0].id, threads[0].id]);
  });

  it('AI down: no more AI calls that tick; a fresh article waits, one past CLAIM_WAIT_MS is keyed by the fallback', async () => {
    const pair = [RBI_HIKE_ARTICLES[5], RBI_HIKE_ARTICLES[6]];
    const { repo, members } = fakeRepo();
    const { claims, claimKey } = fakeClaims(async () => {
      throw new Error('529 overloaded');
    });
    const svc = new ThreaderService(repo, claims, fakeStore(pair, members), 'shadow');
    // 28 Nov 00:43: the 27 Nov article is 12 h old (fallback), the 28 Nov 00:33 one is 5 min old (waits)
    clock.now = new Date('2026-11-28T00:43:02Z');
    const r = await svc.tick(clock.now);
    expect(claimKey).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ picked: 2, fallback: 1, waiting: 1, providerError: '529 overloaded' });
    expect(members.map((m) => m.articleId)).toEqual([RBI_HIKE_ARTICLES[5].id]);
  });

  it('NEWS_ENGINE=off: nothing runs', async () => {
    const { repo, members } = fakeRepo();
    const { claims, claimKey } = fakeClaims();
    const r = await new ThreaderService(repo, claims, fakeStore(ALL, members), 'off').tick(new Date('2026-11-29T10:00:00Z'));
    expect(r).toEqual({ ran: false, reason: 'NEWS_ENGINE off' });
    expect(claimKey).not.toHaveBeenCalled();
    expect(members).toHaveLength(0);
  });

  it('a regulator/exchange source is threaded without a read', async () => {
    const filing: FixtureArticle = { id: 'nse1', publishedAt: '2026-11-27T12:00:00Z', source: 'NSE Announcements', title: 'RELIANCE: Board meeting intimation for fund raising', importance: null as unknown as number };
    const { repo, members } = fakeRepo();
    const { claims } = fakeClaims(async () => ({ key: 'RELIANCE|FUND-RAISE|NEUTRAL', kind: 'corporate-action', eventKind: null }));
    await replay(new ThreaderService(repo, claims, fakeStore([filing], members), 'shadow'), [filing]);
    expect(members.map((m) => m.articleId)).toEqual(['nse1']);
  });
});
