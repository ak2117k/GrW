import { newsDeskModeFrom, type NewsDeskMode, type NewsKindStatusRow, type NewsThreadRow, type NewsThreadViewRow, type ThreadView } from '../domain/news-engine.types';
import { DESK_NEWS_VIEW_CAP, NewsDeskProvider, newsLeadAct, newsViewScore } from './news-desk.provider';

const NOW = new Date('2026-12-03T05:00:00Z'); // 10:30 IST
const later = (h: number) => new Date(NOW.getTime() + h * 3600_000).toISOString();

const thread = (i: number, over: Partial<NewsThreadRow> = {}): NewsThreadRow => ({
  id: `t${i}`,
  claimKey: `K${i}`,
  kind: 'rates',
  title: `Thread ${i} RBI hike talk`,
  status: 'OPEN',
  eventId: null,
  horizonEnd: null,
  firstSeen: new Date(NOW.getTime() - 86_400_000),
  lastSeen: NOW,
  importance: 50,
  ...over,
});

const tv = (over: Partial<ThreadView> = {}): ThreadView => ({
  underlying: 'BANKNIFTY',
  direction: 'DOWN',
  probability: 0.7,
  moveBand: 'MEDIUM',
  horizonEnd: later(48),
  pricedIn: 0.3,
  reasons: ['r1', 'r2'],
  ...over,
});

const view = (threadId: string, views: ThreadView[], over: Partial<NewsThreadViewRow> = {}): NewsThreadViewRow => ({
  id: `v-${threadId}`,
  threadId,
  revision: 1,
  madeAt: new Date(NOW.getTime() - 30 * 60_000),
  trigger: 'member',
  model: 'm',
  backfilled: false,
  corroboration: { independent: 3, sources: [], official: false, score: 3 },
  market: [],
  history: [],
  views,
  raw: null,
  firstDueAt: null,
  gradesComplete: false,
  ...over,
});

const status = (kind: NewsKindStatusRow['kind'], state: NewsKindStatusRow['state']): NewsKindStatusRow => ({
  kind, state, since: NOW, graded: 0, brier: null, buckets: [], paperPnl: 0, ownerOkAt: null, note: null, stored: true,
});

function repoOf(threads: NewsThreadRow[], views: Map<string, NewsThreadViewRow>, statuses: NewsKindStatusRow[] = []) {
  return {
    openThreads: jest.fn(async () => threads),
    latestViews: jest.fn(async (ids: readonly string[]) => new Map(ids.filter((id) => views.has(id)).map((id) => [id, views.get(id) as NewsThreadViewRow] as const))),
    latestView: jest.fn(async () => {
      throw new Error('per-thread read: use latestViews');
    }),
    listKindStatus: jest.fn(async () => statuses),
    getView: jest.fn(async (id: string) => [...views.values()].find((v) => v.id === id) ?? null),
    getThread: jest.fn(async (id: string) => threads.find((t) => t.id === id) ?? null),
    kindStatus: jest.fn(async (kind: NewsKindStatusRow['kind']) => statuses.find((s) => s.kind === kind) ?? { ...status(kind, 'context'), stored: false }),
  };
}

// NEWS_DESK=on unless a test says otherwise (final fix I1: the desk sees news only with NEWS_DESK=on).
const make = (mode: 'off' | 'shadow' | 'on', repo: ReturnType<typeof repoOf>, prisma?: unknown, eventRisk?: unknown, desk: NewsDeskMode | undefined = 'on') =>
  new NewsDeskProvider(mode, repo as never, prisma as never, eventRisk as never, desk);

describe('NEWS_DESK flag (final fix I1)', () => {
  it('parses on; unset / unknown / anything else → off', () => {
    expect(newsDeskModeFrom('on')).toBe('on');
    expect(newsDeskModeFrom(' ON ')).toBe('on');
    for (const raw of [undefined, null, '', 'off', 'shadow', 'true', 'yes', '1']) expect(newsDeskModeFrom(raw)).toBe('off');
  });

  it.each(['shadow', 'on'] as const)('NEWS_ENGINE %s with NEWS_DESK off (or absent): disabled, no block, no leads, no reads', async (mode) => {
    const repo = repoOf([thread(1)], new Map([['t1', view('t1', [tv()])]]));
    for (const p of [make(mode, repo, undefined, undefined, 'off'), make(mode, repo, undefined, undefined, null as never), new NewsDeskProvider(mode, repo as never)]) {
      expect(p.enabled()).toBe(false);
      expect(await p.leads(new Date(0), NOW)).toEqual([]);
      expect(await p.block(NOW, ['NIFTY'])).toEqual({ views: [], eventRisk: [] });
      expect(await p.actsNow('v-t1')).toBe('context');
    }
    expect(repo.openThreads).not.toHaveBeenCalled();
    expect(repo.getView).not.toHaveBeenCalled();
  });

  it('NEWS_ENGINE off with NEWS_DESK on: still disabled', () => {
    const repo = repoOf([], new Map());
    expect(make('off', repo, undefined, undefined, 'on').enabled()).toBe(false);
  });

  it.each(['shadow', 'on'] as const)('NEWS_ENGINE %s with NEWS_DESK on: enabled', (mode) => {
    expect(make(mode, repoOf([], new Map()), undefined, undefined, 'on').enabled()).toBe(true);
  });
});

describe('NewsDeskProvider', () => {
  it('mode off: disabled, no block content, no leads, no reads', async () => {
    const repo = repoOf([thread(1)], new Map([['t1', view('t1', [tv()])]]));
    const p = make('off', repo);
    expect(p.enabled()).toBe(false);
    expect(await p.leads(new Date(0), NOW)).toEqual([]);
    expect(await p.block(NOW, [])).toEqual({ views: [], eventRisk: [] });
    expect(repo.openThreads).not.toHaveBeenCalled();
  });

  it('acts: shadow = context for every kind; on = the kind state', () => {
    expect(newsLeadAct('shadow', 'live')).toBe('context');
    expect(newsLeadAct('on', 'paper')).toBe('paper');
    expect(newsLeadAct('on', 'context')).toBe('context');
    expect(newsViewScore(80, 0.9)).toBeCloseTo(32);
    expect(newsViewScore(80, 0.1)).toBeCloseTo(32);
  });

  it('Review Focus 5: 40 open threads → top 8 by importance × |p − 0.5|, text cut, one read per packet time', async () => {
    const threads = Array.from({ length: 40 }, (_, i) => thread(i, { importance: i, title: 'T'.repeat(500) }));
    const views = new Map(threads.map((t, i) => [t.id, view(t.id, [tv({ probability: 0.6 + (i % 4) * 0.1, reasons: ['x'.repeat(900), 'y', 'z', 'w', 'v'] }), tv({ underlying: 'NIFTY', probability: 0.55 })])] as const));
    const repo = repoOf(threads, views);
    const p = make('shadow', repo);
    const started = Date.now();
    const b = await p.block(NOW, ['NIFTY']);
    await p.leads(new Date(NOW.getTime() - 7200_000), NOW);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(b.views).toHaveLength(DESK_NEWS_VIEW_CAP);
    const scores = b.views.map((v) => {
      const t = threads.find((x) => x.id === v.threadId) as NewsThreadRow;
      return newsViewScore(t.importance, v.probability);
    });
    expect([...scores].sort((a, c) => c - a)).toEqual(scores);
    expect(b.views[0].threadId).toBe('t39');
    for (const v of b.views) {
      expect(v.reasons.length).toBeLessThanOrEqual(3);
      expect(v.reasons[0].length).toBeLessThanOrEqual(200);
      expect((v.title ?? '').length).toBeLessThanOrEqual(160);
      expect(v.corroboration).toBe(3);
      expect(v.kindState).toBe('context');
    }
    expect(JSON.stringify(b).length).toBeLessThan(15_000);
    expect(repo.openThreads).toHaveBeenCalledTimes(1);
    // I6: one batched latest-view read for the 40 threads, never one per thread.
    expect(repo.latestViews).toHaveBeenCalledTimes(1);
    expect((repo.latestViews.mock.calls[0] as unknown as [string[]])[0]).toHaveLength(40);
    expect(repo.latestView).not.toHaveBeenCalled();
    expect(b.views.every((v) => v.acts === 'context')).toBe(true);
    expect(b.eventRiskNote).toMatch(/not wired/);
  });

  it('backfilled views and views past their horizon are never shown or proposed', async () => {
    const repo = repoOf(
      [thread(1), thread(2), thread(3)],
      new Map([
        ['t1', view('t1', [tv()], { backfilled: true })],
        ['t2', view('t2', [tv({ horizonEnd: new Date(NOW.getTime() - 60_000).toISOString() })])],
        ['t3', view('t3', [tv({ underlying: 'NIFTY' })])],
      ]),
    );
    const p = make('on', repo);
    expect((await p.block(NOW, [])).views.map((v) => v.threadId)).toEqual(['t3']);
    expect((await p.leads(new Date(0), NOW)).map((l) => l.ref)).toEqual(['news:v-t3:NIFTY']);
  });

  it('leads: kind news, one per (view, underlying) made since the window; acts from mode × kind state; eventAt from market_events', async () => {
    const repo = repoOf(
      [thread(1, { kind: 'rates', eventId: 'ev1' }), thread(2, { kind: 'results' }), thread(3, { kind: 'flows' })],
      new Map([
        ['t1', view('t1', [tv(), tv({ underlying: 'FINNIFTY' })])],
        ['t2', view('t2', [tv({ underlying: 'RELIANCE', direction: 'UP' })])],
        ['t3', view('t3', [tv({ underlying: 'NIFTY' })], { madeAt: new Date(NOW.getTime() - 3 * 3600_000) })],
      ]),
      [status('rates', 'paper'), status('results', 'live')],
    );
    const prisma = { marketEvent: { findMany: jest.fn(async () => [{ id: 'ev1', startsAt: new Date('2026-12-04T04:30:00Z') }]) } };
    const leads = await make('on', repo, prisma).leads(new Date(NOW.getTime() - 7200_000), NOW);
    expect(leads.map((l) => l.ref).sort()).toEqual(['news:v-t1:BANKNIFTY', 'news:v-t1:FINNIFTY', 'news:v-t2:RELIANCE']);
    const bn = leads.find((l) => l.ref === 'news:v-t1:BANKNIFTY');
    expect(bn).toMatchObject({ kind: 'news', underlying: 'BANKNIFTY', detail: { threadId: 't1', kind: 'rates', kindState: 'paper', acts: 'paper', probability: 0.7, eventAt: '2026-12-04T04:30:00.000Z', corroboration: 3 } });
    expect(leads.find((l) => l.ref === 'news:v-t2:RELIANCE')?.detail.acts).toBe('live');
    const shadow = await make('shadow', repo, prisma).leads(new Date(NOW.getTime() - 7200_000), NOW);
    expect(shadow.every((l) => l.detail.acts === 'context')).toBe(true);
  });

  it('I3 actsNow: re-reads the kind state and the mode now (on: the state; shadow / off / unknown view: context)', async () => {
    const statuses = [status('rates', 'live')];
    const repo = repoOf([thread(1, { kind: 'rates' })], new Map([['t1', view('t1', [tv()])]]), statuses);
    expect(await make('on', repo).actsNow('v-t1')).toBe('live');
    statuses[0] = status('rates', 'paper');
    expect(await make('on', repo).actsNow('v-t1')).toBe('paper');
    expect(await make('shadow', repo).actsNow('v-t1')).toBe('context');
    expect(await make('off', repo).actsNow('v-t1')).toBe('context');
    expect(await make('on', repo).actsNow('nope')).toBe('context');
  });

  it('event-risk lines come from the port (packet underlyings + view underlyings); a slow port costs only the lines', async () => {
    const repo = repoOf([thread(1)], new Map([['t1', view('t1', [tv()])]]));
    const lines = jest.fn(async () => [{ underlying: 'BANKNIFTY', event: 'RBI MPC', startsAt: '2026-12-04T04:30:00.000Z', inWindow: true }]);
    const b = await make('shadow', repo, undefined, { lines }).block(NOW, ['nifty']);
    expect(lines).toHaveBeenCalledWith(['NIFTY', 'BANKNIFTY'], NOW);
    expect(b.eventRisk).toEqual([{ underlying: 'BANKNIFTY', event: 'RBI MPC', startsAt: '2026-12-04T04:30:00.000Z', inWindow: true }]);
    expect(b.eventRiskNote).toBeUndefined();

    const slow = { lines: () => new Promise<never>(() => undefined) };
    const s = await make('shadow', repo, undefined, slow).block(new Date(NOW.getTime() + 1), []);
    expect(s.views).toHaveLength(1);
    expect(s.eventRisk).toEqual([]);
    expect(s.eventRiskNote).toMatch(/timed out after 1500 ms/);
  });
});
