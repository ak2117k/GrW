import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY, ROLES_KEY } from '../../../common/decorators';
import { NEWS_KINDS, type NewsKind, type NewsKindStatusRow, type NewsThreadRow, type NewsThreadViewRow } from '../domain/news-engine.types';
import { hitRateOf, NewsEngineController } from './news-engine.controller';

const reflector = new Reflector();

const thread = (over: Partial<NewsThreadRow> = {}): NewsThreadRow => ({
  id: 't1',
  claimKey: 'rbi-hike',
  kind: 'rates',
  title: 'RBI seen hiking repo by 25 bp',
  status: 'OPEN',
  eventId: 'ev1',
  horizonEnd: new Date('2026-12-05T10:00:00.000Z'),
  firstSeen: new Date('2026-11-30T09:00:00.000Z'),
  lastSeen: new Date('2026-12-02T04:00:00.000Z'),
  importance: 80,
  ...over,
});

const view = (revision: number): NewsThreadViewRow => ({
  id: `v${revision}`,
  threadId: 't1',
  revision,
  madeAt: new Date(`2026-12-0${revision}T04:30:00.000Z`),
  trigger: 'member',
  model: 'claude-opus-5-5',
  backfilled: false,
  corroboration: { independent: 2, sources: [{ name: 'Reuters', type: 'wire', reliability: 0.7 }], official: false, score: 0.7 },
  market: [{ underlying: 'BANKNIFTY', moveAtr: -0.4, trend15m: 'DOWN', oiChangeNear: null, vix: 14, asOf: '2026-12-02T04:30:00.000Z' }],
  history: [],
  views: [{ underlying: 'BANKNIFTY', direction: 'DOWN', probability: 0.68, moveBand: 'MEDIUM', horizonEnd: '2026-12-05T10:00:00.000Z', pricedIn: 0.3, reasons: ['not priced'] }],
  raw: { secret: 'model transcript' },
  firstDueAt: new Date('2026-12-05T10:00:00.000Z'),
  gradesComplete: false,
});

const status = (kind: NewsKind, over: Partial<NewsKindStatusRow> = {}): NewsKindStatusRow => ({
  kind,
  state: 'context',
  since: new Date(0),
  graded: 0,
  brier: null,
  buckets: [],
  paperPnl: 0,
  ownerOkAt: null,
  note: null,
  stored: false,
  ...over,
});

function setup() {
  const repo = {
    listThreads: jest.fn(async () => [thread()]),
    getThread: jest.fn(async (id: string) => (id === 't1' ? thread() : null)),
    latestView: jest.fn(async () => view(2)),
    viewsOf: jest.fn(async () => [view(1), view(2)]),
    membersOf: jest.fn(async () => [
      { id: 'm1', threadId: 't1', articleId: 'a1', sourceId: 's1', wireGroup: 'reuters', addedAt: new Date('2026-11-30T09:00:00.000Z') },
      { id: 'm2', threadId: 't1', articleId: 'gone', sourceId: null, wireGroup: null, addedAt: new Date('2026-11-30T10:00:00.000Z') },
    ]),
    listSources: jest.fn(async () => [{ id: 's1', name: 'Reuters', host: 'reuters.com', type: 'wire', reliability: 0.7, graded: 20, updatedAt: new Date() }]),
    kindStatus: jest.fn(async (kind: NewsKind) =>
      kind === 'rates'
        ? status('rates', { state: 'paper', graded: 14, brier: 0.21, stored: true, buckets: [{ lo: 0.6, hi: 0.7, n: 10, hitRate: 0.6 }, { lo: 0.7, hi: 0.8, n: 4, hitRate: 0.75 }], paperPnl: 1234.5 })
        : status(kind),
    ),
  };
  const prisma = {
    newsArticle: {
      findMany: jest.fn(async () => [{ id: 'a1', title: 'RBI may hike', url: 'https://x/a1', source: 'Reuters', publishedAt: new Date('2026-11-30T08:55:00.000Z') }]),
    },
    marketEvent: {
      findMany: jest.fn(async () => [{ id: 'ev1', kind: 'rbi_mpc', title: 'RBI MPC decision', startsAt: new Date('2026-12-04T04:30:00.000Z'), impact: 'high' }]),
    },
  };
  const ctl = new NewsEngineController(repo as never, prisma as never, 'shadow');
  return { ctl, repo, prisma };
}

describe('NewsEngineController auth', () => {
  it.each(['threads', 'thread', 'kinds'] as const)('%s needs the signed-in JWT (no @Public, no role override)', (m) => {
    expect(reflector.getAllAndOverride(IS_PUBLIC_KEY, [NewsEngineController.prototype[m], NewsEngineController])).toBeUndefined();
    expect(reflector.getAllAndOverride(ROLES_KEY, [NewsEngineController.prototype[m], NewsEngineController])).toBeUndefined();
  });

  it('is mounted at api/news-engine', () => {
    expect(Reflect.getMetadata('path', NewsEngineController)).toBe('api/news-engine');
  });
});

describe('GET /api/news-engine/threads', () => {
  it('returns summaries: event, latest view (no raw), kind track record', async () => {
    const { ctl, repo } = setup();
    const res = await ctl.threads();
    expect(repo.listThreads).toHaveBeenCalledWith({ status: 'OPEN', kind: undefined, limit: 50 });
    expect(res.mode).toBe('shadow');
    expect(res.threads).toHaveLength(1);
    const t = res.threads[0];
    expect(t).toMatchObject({
      id: 't1',
      kind: 'rates',
      title: 'RBI seen hiking repo by 25 bp',
      status: 'OPEN',
      importance: 80,
      firstSeen: '2026-11-30T09:00:00.000Z',
      horizonEnd: '2026-12-05T10:00:00.000Z',
      event: { id: 'ev1', kind: 'rbi_mpc', title: 'RBI MPC decision', startsAt: '2026-12-04T04:30:00.000Z', impact: 'high' },
      kindTrack: { kind: 'rates', state: 'paper', graded: 14, brier: 0.21, paperPnl: 1234.5, ownerOkAt: null },
    });
    expect(t.kindTrack.hitRate).toBeCloseTo((10 * 0.6 + 4 * 0.75) / 14, 6);
    expect(t.latestView).toMatchObject({ id: 'v2', revision: 2, madeAt: '2026-12-02T04:30:00.000Z', corroboration: { independent: 2 } });
    expect(t.latestView?.views[0]).toMatchObject({ underlying: 'BANKNIFTY', direction: 'DOWN', probability: 0.68 });
    expect(t.latestView).not.toHaveProperty('raw');
    expect(JSON.parse(JSON.stringify(res))).toEqual(res);
  });

  it('status / kind / limit query: validated and clamped', async () => {
    const { ctl, repo } = setup();
    await ctl.threads('CLOSED', 'results', '500');
    expect(repo.listThreads).toHaveBeenLastCalledWith({ status: 'CLOSED', kind: 'results', limit: 100 });
    await ctl.threads('all', undefined, '0');
    expect(repo.listThreads).toHaveBeenLastCalledWith({ status: undefined, kind: undefined, limit: 1 });
    await expect(ctl.threads('OPEN', 'nonsense')).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctl.threads('MAYBE')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a thread without an event or a view still lists', async () => {
    const { ctl, repo, prisma } = setup();
    repo.listThreads.mockResolvedValueOnce([thread({ eventId: null, horizonEnd: null })]);
    repo.latestView.mockResolvedValueOnce(null as never);
    const res = await ctl.threads();
    expect(res.threads[0]).toMatchObject({ event: null, latestView: null, horizonEnd: null });
    expect(prisma.marketEvent.findMany).not.toHaveBeenCalled();
  });
});

describe('GET /api/news-engine/threads/:id', () => {
  it('detail: members with article + source, every view revision newest first', async () => {
    const { ctl } = setup();
    const d = await ctl.thread('t1');
    expect(d.members).toEqual([
      {
        articleId: 'a1',
        title: 'RBI may hike',
        url: 'https://x/a1',
        publishedAt: '2026-11-30T08:55:00.000Z',
        source: 'Reuters',
        sourceType: 'wire',
        reliability: 0.7,
        wireGroup: 'reuters',
        addedAt: '2026-11-30T09:00:00.000Z',
      },
      {
        articleId: 'gone',
        title: null,
        url: null,
        publishedAt: null,
        source: null,
        sourceType: null,
        reliability: null,
        wireGroup: null,
        addedAt: '2026-11-30T10:00:00.000Z',
      },
    ]);
    expect(d.views.map((v) => v.revision)).toEqual([2, 1]);
    expect(d.views[0].market[0]).toMatchObject({ underlying: 'BANKNIFTY', trend15m: 'DOWN' });
    expect(d.latestView?.revision).toBe(2);
    expect(d.event?.id).toBe('ev1');
  });

  it('unknown thread → 404', async () => {
    const { ctl } = setup();
    await expect(ctl.thread('nope')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('GET /api/news-engine/kinds', () => {
  it('lists every kind with its track record (defaults included)', async () => {
    const { ctl } = setup();
    const res = await ctl.kinds();
    expect(res.mode).toBe('shadow');
    expect(res.kinds.map((k) => k.kind)).toEqual([...NEWS_KINDS]);
    expect(res.kinds.find((k) => k.kind === 'flows')).toMatchObject({ state: 'context', graded: 0, brier: null, hitRate: null, stored: false, since: new Date(0).toISOString() });
    expect(res.kinds.find((k) => k.kind === 'rates')?.buckets).toHaveLength(2);
    // Task 6 I7: the promotion note (awaiting owner OK / who approved / why demoted) is exposed
    expect(res.kinds.find((k) => k.kind === 'flows')).toHaveProperty('note', null);
  });
});

describe('hitRateOf', () => {
  it('weights buckets by n; null with no graded views', () => {
    expect(hitRateOf([])).toBeNull();
    expect(hitRateOf([{ lo: 0.5, hi: 0.6, n: 0, hitRate: 0 }])).toBeNull();
    expect(hitRateOf([{ lo: 0.5, hi: 0.6, n: 2, hitRate: 0.5 }, { lo: 0.6, hi: 0.7, n: 2, hitRate: 1 }])).toBe(0.75);
  });
});
