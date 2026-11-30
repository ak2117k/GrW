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
    upsertSource: async (i: { name: string; host?: string | null; type: NewsSourceRow['type'] }) => {
      const s: NewsSourceRow = { id: `src-${sources.length + 1}`, name: i.name, host: i.host ?? null, type: i.type, reliability: 0.5, graded: 0, updatedAt: new Date(0) };
      sources.push(s);
      return s;
    },
    listThreads: async (f: { status?: string; limit?: number } = {}) =>
      threads
        .filter((t) => !f.status || t.status === f.status)
        .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime())
        .slice(0, f.limit ?? 500),
    // Keyset page of OPEN threads by id (the real repo's openThreadsPage); capped at 500 like the real one.
    openThreadsPage: async (afterId: string | null, take = 500) =>
      threads
        .filter((t) => t.status === 'OPEN' && (afterId === null || t.id > afterId))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, Math.min(take, 500))
        .map((t) => ({ ...t })),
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
    candidates: async (q) =>
      unthreaded(q.fetchedSince)
        .filter((r) => r.importance !== null && r.importance >= q.minImportance)
        .filter((r) => r.publishedAt >= q.publishedSince && !q.excludeIds.includes(r.id))
        .sort((a, b) => a.publishedAt.getTime() - b.publishedAt.getTime())
        .slice(0, q.limit),
    articleTexts: async (ids) => rows.filter((r) => ids.includes(r.id)).map((r) => ({ id: r.id, title: r.title, summary: r.summary })),
    events: async (kind, from, to) =>
      RBI_MPC_EVENTS.filter((e) => e.kind === kind)
        .map((e) => ({ ...e, startsAt: new Date(e.startsAt) }))
        .filter((e) => e.startsAt >= from && e.startsAt <= to),
  };
}

/** The claims a model plausibly returns: the same claim worded differently on different days. */
const HIKE_CLAIMS: Record<string, ClaimKey> = {
  cmvj62ikm019tut01ggcfftnm: { key: 'RBI|DEC-MPC|HIKE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'POLICY-RATE' },
  cmvjiqzti08pyob011p7iwkev: { key: 'RBI|MPC-MINUTES|HIKE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'REPO-RATE' },
  cmvq2illj0ed5la01zzc4us5y: { key: 'RESERVE-BANK|DECEMBER-POLICY|50BPS-HIKE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'POLICY-RATE' },
  // bonds tumble on RBI's food-inflation warning: the claim is still the hike (kind differs, the key decides)
  cmwx4bw363z2xlp01l1t764n2: { key: 'RBI|FOOD-INFLATION|HAWKISH', kind: 'inflation', eventKind: 'rbi_mpc', topic: 'POLICY-RATE' },
  // the model reused the key it was offered
  cmwx4v6lv44jilp01nolp7ic7: { key: 'RBI|RBI_MPC-20261204|HIKE', kind: 'rates', eventKind: 'rbi_mpc', topic: null },
  cmwyy254y030gn401qo5rnvhp: { key: 'RBI|DEC-MPC|HIKE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'MPC' },
  cmwzto90i1ocgn401phgay4k2: { key: 'RBI|DEC-POLICY|RAISE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'POLICY-RATE' },
  cmx1o487p1rl3tf01rnnfxk3l: { key: 'RBI|DEC-MPC|HIKE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'POLICY-RATE' },
  // the CRR step, even when the model ties it to the same MPC, keeps its own topic
  cmwyzb5sr07qtn401ps5b08xw: { key: 'RBI|CRR|EASE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'CRR' },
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
    expect(threads.find((t) => t.id === crr)!.claimKey).toBe('RBI|RBI_MPC-20261204|CRR|CUT');

    // importance 20 (stored read): never keyed, never threaded
    expect(claimKey.mock.calls.map((c) => c[0].id)).not.toContain(LOW_IMPORTANCE_ARTICLE.id);
    expect(threadOf(LOW_IMPORTANCE_ARTICLE.id)).toBeUndefined();

    // the open thread's key is offered to the model for reuse
    const offered = claimKey.mock.calls.find((c) => c[0].id === 'cmwx4v6lv44jilp01nolp7ic7')![1];
    expect(offered.map((k) => k.key)).toContain('RBI|RBI_MPC-20261204|HIKE');

    // source registry id on the member; unregistered sources are registered (sourceIdFor), never null
    expect(members.find((m) => m.articleId === hikeIds[0])!.sourceId).toBe('src-et');
    expect(members.every((m) => !!m.sourceId)).toBe(true);
  });

  it('negated / doubted stances on the same meeting stay out of the hike thread', async () => {
    const extra: FixtureArticle[] = [
      { id: 'x-nohike', publishedAt: '2026-11-29T11:00:00Z', source: 'Economic Times', title: 'RBI unlikely to hike in December as growth slows', importance: 60 },
      { id: 'x-hold', publishedAt: '2026-11-29T11:10:00Z', source: 'Economic Times', title: 'RBI seen holding with a hawkish tone in December', importance: 60 },
    ];
    const keyed: Record<string, ClaimKey> = {
      ...HIKE_CLAIMS,
      'x-nohike': { key: 'RBI|DEC-MPC|HIKE-UNLIKELY', kind: 'rates', eventKind: 'rbi_mpc', topic: 'POLICY-RATE' },
      'x-hold': { key: 'RBI|DEC-MPC|HAWKISH-HOLD', kind: 'rates', eventKind: 'rbi_mpc', topic: 'POLICY-RATE' },
    };
    const { repo, members } = fakeRepo();
    const { claims } = fakeClaims(async (a) => keyed[a.id]);
    const arts = [...RBI_HIKE_ARTICLES, ...extra];
    await replay(new ThreaderService(repo, claims, fakeStore(arts, members), 'shadow'), arts);
    const threadOf = (id: string) => members.find((m) => m.articleId === id)?.threadId;
    const hike = threadOf(RBI_HIKE_ARTICLES[0].id);
    expect(threadOf('x-nohike')).not.toBe(hike);
    expect(threadOf('x-hold')).not.toBe(hike);
    expect(threadOf('x-nohike')).not.toBe(threadOf('x-hold'));
  });

  it('AI busy: the article waits — no fallback key, even past CLAIM_WAIT_MS', async () => {
    const one = [RBI_HIKE_ARTICLES[5]];
    const { repo, members } = fakeRepo();
    const { claims, claimKey } = fakeClaims(async () => {
      throw Object.assign(new Error('agent busy'), { name: 'AgentBusyError' });
    });
    const r = await replay(new ThreaderService(repo, claims, fakeStore(one, members), 'shadow'), one, 3_600_000);
    expect(claimKey).toHaveBeenCalledTimes(1);
    expect(r[0]).toMatchObject({ waiting: 1, fallback: 0 });
    expect(r[0].providerError).toBeUndefined();
    expect(members).toHaveLength(0);
  });

  it('candidates are asked only for articles published in the last 21 days', async () => {
    const { repo, members } = fakeRepo();
    const { claims } = fakeClaims();
    const store = fakeStore([], members);
    const spy = jest.spyOn(store, 'candidates');
    clock.now = new Date('2026-11-29T10:00:00Z');
    await new ThreaderService(repo, claims, store, 'shadow').tick(clock.now);
    expect(spy.mock.calls[0][0].publishedSince.toISOString()).toBe('2026-11-08T10:00:00.000Z');
    expect(spy.mock.calls[0][0].minImportance).toBe(40);
  });

  it('a stale article that still comes back (clock skew): no AI call, no thread, never re-picked', async () => {
    const old: FixtureArticle = { ...RBI_HIKE_ARTICLES[0], id: 'old1' };
    const { repo, members, threads } = fakeRepo();
    const { claims, claimKey } = fakeClaims();
    clock.now = new Date('2026-11-21T06:17:30Z');
    const row = (await fakeStore([{ ...old }], members).candidates({ fetchedSince: new Date(0), publishedSince: new Date(0), minImportance: 40, limit: 20, excludeIds: [] }))[0];
    row.fetchedAt = clock.now;
    const candidates = jest.fn(async (q: { excludeIds: string[] }) => (q.excludeIds.includes(row.id) ? [] : [row]));
    const svc = new ThreaderService(repo, claims, { ...fakeStore([], members), candidates }, 'shadow');
    const r = await svc.tick(clock.now);
    expect(r).toMatchObject({ stale: 1, created: 0 });
    const r2 = await svc.tick(new Date(clock.now.getTime() + 120_000));
    expect(candidates.mock.calls[1][0].excludeIds).toContain('old1');
    expect(r2).toMatchObject({ picked: 0, stale: 0 });
    expect(claimKey).not.toHaveBeenCalled();
    expect(threads).toHaveLength(0);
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

  it('final fix M2: closeStale sees ALL open threads (700: 500 fresh + 200 old past their window), not only the newest 500', async () => {
    const { repo, threads, members } = fakeRepo();
    const now = new Date('2026-11-29T10:00:00Z');
    const day = 86_400_000;
    for (let i = 0; i < 500; i++) threads.push({ id: `f${String(i).padStart(4, '0')}`, claimKey: `F${i}|X|Y`, kind: 'other', title: `fresh ${i}`, status: 'OPEN', eventId: null, horizonEnd: null, firstSeen: new Date(now.getTime() - day), lastSeen: new Date(now.getTime() - day), importance: 50 });
    for (let i = 0; i < 200; i++) threads.push({ id: `o${String(i).padStart(4, '0')}`, claimKey: `O${i}|X|Y`, kind: 'other', title: `old ${i}`, status: 'OPEN', eventId: null, horizonEnd: null, firstSeen: new Date(now.getTime() - 40 * day), lastSeen: new Date(now.getTime() - 30 * day), importance: 1 });
    const { claims } = fakeClaims();
    const svc = new ThreaderService(repo, claims, fakeStore([], members), 'shadow');
    clock.now = now;
    const r = await svc.tick(now);
    expect(r.closed).toBe(200);
    expect(threads.filter((t) => t.title.startsWith('old') && t.status === 'OPEN')).toHaveLength(0);
    expect(threads.filter((t) => t.title.startsWith('fresh') && t.status === 'CLOSED')).toHaveLength(0);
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
    clock.now = new Date('2026-11-29T10:00:00Z');
    const r = await new ThreaderService(repo, claims, fakeStore(ALL, members), 'off').tick(clock.now);
    expect(r).toEqual({ ran: false, reason: 'NEWS_ENGINE off' });
    expect(claimKey).not.toHaveBeenCalled();
    expect(members).toHaveLength(0);
  });

  it('regulator/exchange sources need importance >= 40 too (unread or low filings are not threaded)', async () => {
    const base = { publishedAt: '2026-11-27T12:00:00Z', source: 'NSE Announcements', title: 'RELIANCE: Board meeting intimation for fund raising' };
    const filings: FixtureArticle[] = [
      { ...base, id: 'nse-unread', importance: null as unknown as number },
      { ...base, id: 'nse-low', importance: 25 },
      { ...base, id: 'nse-ok', importance: 50, title: 'RELIANCE: Board approves Rs 20,000 crore QIP' },
    ];
    const { repo, members } = fakeRepo();
    const { claims, claimKey } = fakeClaims(async () => ({ key: 'RELIANCE|FUND-RAISE|NEUTRAL', kind: 'corporate-action', eventKind: null }));
    await replay(new ThreaderService(repo, claims, fakeStore(filings, members), 'shadow'), [filings[0]]);
    expect(members.map((m) => m.articleId)).toEqual(['nse-ok']);
    expect(claimKey.mock.calls.map((c) => c[0].id)).toEqual(['nse-ok']);
  });
});
