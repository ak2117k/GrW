import { Prisma } from '@prisma/client';
import { newsEngineModeFrom, isNewsKind, NEWS_KINDS, type ThreadView } from '../domain/news-engine.types';
import { NewsEngineInputError, NewsEngineRepository } from './news-engine.repository';

const NOW = new Date('2026-11-29T05:30:00.000Z'); // 11:00 IST
const H = 3_600_000;

type Row = Record<string, any>;

const unique = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

/** In-memory stand-in for the seven news-engine tables (only the where-shapes the repository uses). */
function fakePrisma() {
  let seq = 0;
  const matches = (r: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (v === undefined) return true;
      if (k === 'OR') return (v as Row[]).some((w) => matches(r, w));
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('in' in v) return (v.in as unknown[]).includes(r[k]);
        if ('not' in v) return r[k] !== v.not;
        if ('gte' in v || 'lte' in v || 'lt' in v || 'gt' in v) {
          if (r[k] === null || r[k] === undefined) return false;
          if ('gt' in v && !(r[k] > v.gt)) return false;
          if ('gte' in v && !(r[k] >= v.gte)) return false;
          if ('lte' in v && !(r[k] <= v.lte)) return false;
          if ('lt' in v && !(r[k] < v.lt)) return false;
          return true;
        }
      }
      return r[k] === v;
    });
  const sortBy = (rows: Row[], orderBy?: Row | Row[]) => {
    const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []).map((o) => Object.entries(o)[0]);
    return [...rows].sort((a, b) => {
      for (const [k, dir] of keys) {
        if (a[k] === b[k]) continue;
        const c = a[k] < b[k] ? -1 : 1;
        return dir === 'desc' ? -c : c;
      }
      return 0;
    });
  };
  const table = (defaults: Row, uniq: (data: Row, rows: Row[]) => boolean, idKey = 'id') => {
    const rows: Row[] = [];
    return {
      rows,
      create: jest.fn(async ({ data }: Row) => {
        if (uniq(data, rows)) throw unique();
        const row = { ...(idKey === 'id' ? { id: `id-${++seq}` } : {}), ...defaults, ...data };
        rows.push(row);
        return row;
      }),
      findUnique: jest.fn(async ({ where }: Row) => rows.find((r) => matches(r, where)) ?? null),
      findFirst: jest.fn(async ({ where, orderBy }: Row) => sortBy(rows.filter((r) => matches(r, where)), orderBy)[0] ?? null),
      findMany: jest.fn(async ({ where, orderBy, take, skip }: Row = {}) =>
        sortBy(rows.filter((r) => matches(r, where)), orderBy).slice(skip ?? 0, (skip ?? 0) + (take ?? Infinity)),
      ),
      count: jest.fn(async ({ where }: Row = {}) => rows.filter((r) => matches(r, where)).length),
      update: jest.fn(async ({ where, data }: Row) => {
        const row = rows.find((r) => matches(r, where));
        if (!row) throw new Error('not found');
        Object.assign(row, data);
        return row;
      }),
      upsert: jest.fn(async ({ where, create, update }: Row) => {
        const row = rows.find((r) => matches(r, where));
        if (row) return Object.assign(row, update);
        const fresh = { ...defaults, ...create };
        rows.push(fresh);
        return fresh;
      }),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const hit = rows.filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
      delete: jest.fn(async ({ where }: Row) => {
        const i = rows.findIndex((r) => matches(r, where));
        return i >= 0 ? rows.splice(i, 1)[0] : null;
      }),
    };
  };
  return {
    newsSource: table({ host: null, reliability: 0.5, graded: 0, updatedAt: NOW }, (d, rows) => rows.some((r) => r.name === d.name)),
    newsThread: table({ status: 'OPEN', eventId: null, horizonEnd: null, importance: 0 }, () => false),
    newsThreadMember: table({ sourceId: null, wireGroup: null }, (d, rows) => rows.some((r) => r.articleId === d.articleId)),
    newsThreadView: table({ backfilled: false, raw: null, gradesComplete: false }, (d, rows) =>
      rows.some((r) => r.threadId === d.threadId && r.revision === d.revision),
    ),
    newsViewGrade: table({ tradePnl: null, paperTradeId: null, backfilled: false }, (d, rows) =>
      rows.some((r) => r.viewId === d.viewId && r.underlying === d.underlying),
    ),
    newsKindStatus: table({ state: 'context', graded: 0, brier: null, paperPnl: new Prisma.Decimal(0), ownerOkAt: null, note: null }, (d, rows) => rows.some((r) => r.kind === d.kind), 'kind'),
    eventRiskShadow: table({ eventId: null, outcomePnl: null, outcomeAt: null }, (d, rows) =>
      rows.some((r) => r.decisionRef === d.decisionRef && r.underlying === d.underlying),
    ),
    $queryRaw: jest.fn(async () => [] as Row[]),
  };
}

const setup = () => {
  const db = fakePrisma();
  const repo = new NewsEngineRepository(db as any);
  return { db, repo };
};

const view = (underlying: string, horizonEnd: Date, over: Partial<ThreadView> = {}): ThreadView => ({
  underlying,
  direction: 'UP',
  probability: 0.62,
  moveBand: 'MEDIUM',
  horizonEnd: horizonEnd.toISOString(),
  pricedIn: 0.3,
  reasons: ['RBI cut expected'],
  ...over,
});

const viewInput = (threadId: string, views: ThreadView[], madeAt = NOW) => ({
  threadId,
  madeAt,
  trigger: 'new-member',
  model: 'claude-opus-5-5',
  corroboration: { independent: 2, sources: [], official: false, score: 0.6 },
  market: [],
  history: [],
  views,
});

const threadInput = (over: Row = {}) => ({
  claimKey: 'RBI|MPC|CUT',
  kind: 'rates' as const,
  title: 'RBI seen cutting repo rate',
  firstSeen: NOW,
  lastSeen: NOW,
  ...over,
});

describe('newsEngineModeFrom', () => {
  it.each([
    [undefined, 'off'],
    [null, 'off'],
    ['', 'off'],
    ['garbage', 'off'],
    ['live', 'off'],
    ['off', 'off'],
    ['shadow', 'shadow'],
    [' Shadow ', 'shadow'],
    ['ON', 'on'],
  ])('%p → %p', (raw, mode) => {
    expect(newsEngineModeFrom(raw as string | undefined)).toBe(mode);
  });
});

describe('NewsKind taxonomy', () => {
  it('has the ten initial kinds and a guard', () => {
    expect(NEWS_KINDS).toHaveLength(10);
    expect(isNewsKind('global-cues')).toBe(true);
    expect(isNewsKind('weather')).toBe(false);
  });
});

describe('NewsEngineRepository', () => {
  describe('sources', () => {
    it('upserts by name and maps the row', async () => {
      const { repo } = setup();
      const a = await repo.upsertSource({ name: 'IANS', type: 'wire', host: 'ians.in' });
      const b = await repo.upsertSource({ name: 'IANS', type: 'wire', reliability: 0.7 });
      expect(b.id).toBe(a.id);
      expect(b.reliability).toBe(0.7);
      expect(await repo.sourceByName('IANS')).toMatchObject({ name: 'IANS', type: 'wire', host: 'ians.in' });
      expect(await repo.listSources()).toHaveLength(1);
    });
  });

  describe('threads', () => {
    it('openThreads returns OPEN threads only, by importance then recency, capped', async () => {
      const { repo } = setup();
      await repo.createThread(threadInput({ title: 'low', importance: 10 }));
      await repo.createThread(threadInput({ title: 'high', importance: 90 }));
      const closed = await repo.createThread(threadInput({ title: 'closed', importance: 99 }));
      await repo.updateThread(closed.id, { status: 'CLOSED' });
      await repo.createThread(threadInput({ title: 'mid', importance: 50 }));
      const open = await repo.openThreads(2);
      expect(open.map((t) => t.title)).toEqual(['high', 'mid']);
    });

    it('final fix M2: openThreadsPage pages through EVERY open thread by id (cursor), whatever its importance', async () => {
      const { repo } = setup();
      for (let i = 0; i < 7; i++) await repo.createThread(threadInput({ title: `t${i}`, importance: i * 10 }));
      const closed = await repo.createThread(threadInput({ title: 'closed', importance: 99 }));
      await repo.updateThread(closed.id, { status: 'CLOSED' });
      const seen: string[] = [];
      let after: string | null = null;
      for (;;) {
        const page = await repo.openThreadsPage(after, 3);
        if (!page.length) break;
        seen.push(...page.map((t) => t.title));
        after = page[page.length - 1].id;
      }
      expect(seen.sort()).toEqual(['t0', 't1', 't2', 't3', 't4', 't5', 't6']);
    });

    it('threadByClaimKey finds the newest open thread with that key inside the window', async () => {
      const { repo } = setup();
      await repo.createThread(threadInput({ lastSeen: new Date(NOW.getTime() - 30 * 24 * H) }));
      const recent = await repo.createThread(threadInput({ lastSeen: new Date(NOW.getTime() - H) }));
      expect((await repo.threadByClaimKey('RBI|MPC|CUT', new Date(NOW.getTime() - 21 * 24 * H)))?.id).toBe(recent.id);
      expect(await repo.threadByClaimKey('OTHER|KEY|X', new Date(0))).toBeNull();
    });

    it('similarThreads runs one trigram query and maps rows', async () => {
      const { db, repo } = setup();
      db.$queryRaw.mockResolvedValueOnce([
        { id: 't1', claimKey: 'K', kind: 'rates', title: 'RBI cut', status: 'OPEN', eventId: null, horizonEnd: null, firstSeen: NOW, lastSeen: NOW, importance: 40, similarity: 0.61 },
      ]);
      const out = await repo.similarThreads({ title: 'RBI to cut', kind: 'rates', since: new Date(0), minSimilarity: 0.45, limit: 5 });
      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
      expect(out).toEqual([expect.objectContaining({ id: 't1', similarity: 0.61, kind: 'rates' })]);
    });
  });

  describe('members', () => {
    it('addMember is idempotent on article_id (an article is in one thread)', async () => {
      const { repo } = setup();
      const t = await repo.createThread(threadInput());
      const a = await repo.addMember({ threadId: t.id, articleId: 'art-1', wireGroup: 'ians-1', addedAt: NOW });
      const b = await repo.addMember({ threadId: 'other', articleId: 'art-1', addedAt: NOW });
      expect(b.id).toBe(a.id);
      expect(b.threadId).toBe(t.id);
      expect(await repo.membersOf(t.id)).toHaveLength(1);
      expect((await repo.memberByArticle('art-1'))?.wireGroup).toBe('ians-1');
    });
  });

  describe('views', () => {
    it('createView assigns revision = latest + 1 and firstDueAt = earliest horizon; latestView returns the newest', async () => {
      const { repo } = setup();
      const t = await repo.createThread(threadInput());
      const v1 = await repo.createView(viewInput(t.id, [view('NIFTY', new Date(NOW.getTime() + 5 * H)), view('BANKNIFTY', new Date(NOW.getTime() + 2 * H))]));
      const v2 = await repo.createView(viewInput(t.id, [view('NIFTY', new Date(NOW.getTime() + 6 * H))], new Date(NOW.getTime() + H)));
      expect(v1.revision).toBe(1);
      expect(v2.revision).toBe(2);
      expect(v1.firstDueAt?.toISOString()).toBe(new Date(NOW.getTime() + 2 * H).toISOString());
      expect((await repo.latestView(t.id))?.id).toBe(v2.id);
      expect(await repo.latestView('none')).toBeNull();
      expect((await repo.viewsOf(t.id)).map((v) => v.revision)).toEqual([2, 1]);
    });

    it('createView whose every horizonEnd fails to parse is closed bad-horizon at once (Task 6 I5)', async () => {
      const { repo } = setup();
      const t = await repo.createThread(threadInput());
      const v = await repo.createView(viewInput(t.id, [{ ...view('NIFTY', NOW), horizonEnd: 'next week' }]));
      expect(v.firstDueAt).toBeNull();
      expect(v.gradesComplete).toBe(true);
      expect(v.gradesNote).toBe('bad-horizon');
    });

    it('deferView pushes an open view past now so it leaves viewsDue until then (Task 6 I4)', async () => {
      const { repo } = setup();
      const t = await repo.createThread(threadInput());
      const v = await repo.createView(viewInput(t.id, [view('NIFTY', new Date(NOW.getTime() - H))]));
      expect(await repo.viewsDue(NOW)).toHaveLength(1);
      await repo.deferView(v.id, new Date(NOW.getTime() + 5 * H));
      expect(await repo.viewsDue(NOW)).toHaveLength(0);
      expect(await repo.viewsDue(new Date(NOW.getTime() + 5 * H))).toHaveLength(1);
      // never pulls a due time earlier
      await repo.deferView(v.id, new Date(NOW.getTime() + H));
      expect((await repo.getView(v.id))?.firstDueAt?.toISOString()).toBe(new Date(NOW.getTime() + 5 * H).toISOString());
    });

    it('createView with no views has no due time', async () => {
      const { repo } = setup();
      const t = await repo.createThread(threadInput());
      const v = await repo.createView(viewInput(t.id, []));
      expect(v.firstDueAt).toBeNull();
      expect(v.gradesComplete).toBe(true);
    });

    it('viewsDue returns only the underlyings past horizon and not yet graded; a full grade set completes the view', async () => {
      const { repo, db } = setup();
      const t = await repo.createThread(threadInput());
      const past = new Date(NOW.getTime() - H);
      const future = new Date(NOW.getTime() + H);
      const v = await repo.createView(viewInput(t.id, [view('NIFTY', past), view('BANKNIFTY', past), view('CRUDEOIL', future)], new Date(NOW.getTime() - 5 * H)));
      await repo.createView(viewInput(t.id, [view('NIFTY', future)])); // not due yet

      let due = await repo.viewsDue(NOW);
      expect(due).toHaveLength(1);
      expect(due[0].view.id).toBe(v.id);
      expect(due[0].due.map((d) => d.underlying).sort()).toEqual(['BANKNIFTY', 'NIFTY']);

      const grade = (underlying: string) => ({
        viewId: v.id,
        underlying,
        kind: 'rates' as const,
        direction: 'UP' as const,
        probability: 0.62,
        gradedAt: NOW,
        horizonEnd: past,
        directionHit: true,
        moveAtr: 0.8,
        inBand: true,
      });
      const g1 = await repo.createGrade(grade('NIFTY'));
      const again = await repo.createGrade(grade('NIFTY'));
      expect(again.id).toBe(g1.id);
      due = await repo.viewsDue(NOW);
      expect(due[0].due.map((d) => d.underlying)).toEqual(['BANKNIFTY']);

      await repo.createGrade(grade('BANKNIFTY'));
      expect(await repo.viewsDue(NOW)).toHaveLength(0); // CRUDEOIL not due yet
      expect((await repo.getView(v.id))?.gradesComplete).toBe(false);

      await repo.createGrade({ ...grade('CRUDEOIL'), horizonEnd: future });
      expect((await repo.getView(v.id))?.gradesComplete).toBe(true);
      expect(db.newsThreadView.rows.find((r) => r.id === v.id)?.gradesComplete).toBe(true);
    });
  });

  describe('viewsDue never stalls (I1)', () => {
    const past = new Date(NOW.getTime() - H);
    const gradeFor = (viewId: string, underlying: string) => ({
      viewId,
      underlying,
      kind: 'rates' as const,
      direction: 'UP' as const,
      probability: 0.6,
      gradedAt: NOW,
      horizonEnd: past,
      directionHit: true,
      moveAtr: 0.5,
      inBand: true,
    });

    it('(a) a duplicate grade insert still completes the view', async () => {
      const { repo, db } = setup();
      const t = await repo.createThread(threadInput());
      const v = await repo.createView(viewInput(t.id, [view('NIFTY', past)]));
      // The first writer's grade row exists but its completion step never ran (crash between the two writes).
      db.newsViewGrade.rows.push({ id: 'g-orphan', ...gradeFor(v.id, 'NIFTY'), tradePnl: null, paperTradeId: null, backfilled: false });
      const g = await repo.createGrade(gradeFor(v.id, 'NIFTY'));
      expect(g.id).toBe('g-orphan');
      expect((await repo.getView(v.id))?.gradesComplete).toBe(true);
      expect(await repo.viewsDue(NOW)).toHaveLength(0);
    });

    it('(b) markGradesComplete closes a view with a reason and drops it from viewsDue', async () => {
      const { repo } = setup();
      const t = await repo.createThread(threadInput());
      const v = await repo.createView(viewInput(t.id, [view('NIFTY', past)]));
      await repo.markGradesComplete(v.id, 'superseded by revision 2');
      const row = await repo.getView(v.id);
      expect(row).toMatchObject({ gradesComplete: true, gradesNote: 'superseded by revision 2' });
      expect(await repo.viewsDue(NOW)).toHaveLength(0);
    });

    it('(c) pages past views with nothing due until `limit` due views are collected', async () => {
      const { repo } = setup();
      const t = await repo.createThread(threadInput());
      // Five early views whose only due-looking underlying is already graded but not completed (a future one keeps them open).
      for (let i = 0; i < 5; i++) {
        const v = await repo.createView(viewInput(t.id, [view('NIFTY', new Date(past.getTime() - (10 - i) * H)), view('CRUDEOIL', new Date(NOW.getTime() + H))]));
        await repo.createGrade(gradeFor(v.id, 'NIFTY'));
      }
      const due1 = await repo.createView(viewInput(t.id, [view('NIFTY', past)]));
      const due2 = await repo.createView(viewInput(t.id, [view('BANKNIFTY', new Date(past.getTime() + 60_000))]));
      const out = await repo.viewsDue(NOW, 2);
      expect(out.map((d) => d.view.id)).toEqual([due1.id, due2.id]);
      expect(await repo.viewsDue(NOW, 1)).toHaveLength(1);
    });
  });

  describe('NOT NULL json fields (M3)', () => {
    it('createView rejects null corroboration / market / history / views with a typed error before Prisma', async () => {
      const { repo, db } = setup();
      for (const field of ['corroboration', 'market', 'history', 'views'] as const) {
        await expect(repo.createView({ ...viewInput('t', []), [field]: null } as any)).rejects.toBeInstanceOf(NewsEngineInputError);
      }
      expect(db.newsThreadView.create).not.toHaveBeenCalled();
    });

    it('upsertKindStatus rejects null buckets', async () => {
      const { repo, db } = setup();
      await expect(repo.upsertKindStatus('rates', { buckets: null } as any, NOW)).rejects.toBeInstanceOf(NewsEngineInputError);
      expect(db.newsKindStatus.upsert).not.toHaveBeenCalled();
    });
  });

  describe('grades', () => {
    it('maps Decimal trade P&L to a number and filters by kind / backfilled', async () => {
      const { repo } = setup();
      const t = await repo.createThread(threadInput());
      const v = await repo.createView(viewInput(t.id, [view('NIFTY', NOW)]));
      const base = { viewId: v.id, kind: 'rates' as const, direction: 'DOWN' as const, probability: 0.7, gradedAt: NOW, horizonEnd: NOW, directionHit: null, moveAtr: 0.1, inBand: true };
      const g = await repo.createGrade({ ...base, underlying: 'NIFTY', tradePnl: -812.5 });
      await repo.createGrade({ ...base, underlying: 'BANKNIFTY', backfilled: true });
      expect(g.tradePnl).toBe(-812.5);
      expect((await repo.listGrades({ kind: 'rates', backfilled: false })).map((x) => x.underlying)).toEqual(['NIFTY']);
      expect(await repo.listGrades({ kind: 'flows' })).toHaveLength(0);
      const u = await repo.updateGrade(g.id, { tradePnl: 120, paperTradeId: 'tr-1' });
      expect(u).toMatchObject({ tradePnl: 120, paperTradeId: 'tr-1' });
    });
  });

  describe('kind status', () => {
    it('kindStatus returns the context default when nothing is stored, then the stored row', async () => {
      const { repo } = setup();
      const d = await repo.kindStatus('rates');
      expect(d).toMatchObject({ kind: 'rates', state: 'context', graded: 0, brier: null, buckets: [], paperPnl: 0, ownerOkAt: null, stored: false });
      await repo.upsertKindStatus('rates', { state: 'paper', graded: 12, brier: 0.21, paperPnl: 1500 }, NOW);
      const s = await repo.kindStatus('rates');
      expect(s).toMatchObject({ state: 'paper', graded: 12, brier: 0.21, paperPnl: 1500, stored: true });
      expect(await repo.listKindStatus()).toHaveLength(1);
    });

    it('casKindStatus writes only when the row still matches what the caller read (Task 6 I1)', async () => {
      const { repo } = setup();
      const fresh = await repo.kindStatus('rates');
      // no row yet: creates it
      const created = await repo.casKindStatus('rates', fresh, { state: 'paper', since: NOW, graded: 10 }, NOW);
      expect(created).toMatchObject({ state: 'paper', graded: 10, stored: true });
      // a second creator loses
      expect(await repo.casKindStatus('rates', fresh, { state: 'paper' }, NOW)).toBeNull();
      const read = await repo.kindStatus('rates');
      // someone else writes in between (owner OK)
      await repo.upsertKindStatus('rates', { ownerOkAt: NOW }, NOW);
      expect(await repo.casKindStatus('rates', read, { graded: 11 }, NOW)).toBeNull();
      const again = await repo.kindStatus('rates');
      expect(await repo.casKindStatus('rates', again, { graded: 11 }, NOW)).toMatchObject({ graded: 11, ownerOkAt: NOW });
    });
  });

  describe('event-risk shadow', () => {
    it('records once per (decision, underlying) and fills the outcome later', async () => {
      const { repo } = setup();
      const a = await repo.recordEventRiskShadow({ at: NOW, underlying: 'NIFTY', eventId: 'ev-1', decisionRef: 'desk:run-1', wouldBlock: true });
      const b = await repo.recordEventRiskShadow({ at: NOW, underlying: 'NIFTY', eventId: 'ev-1', decisionRef: 'desk:run-1', wouldBlock: true });
      expect(b.id).toBe(a.id);
      expect(await repo.listEventRiskShadow({ pendingOutcome: true })).toHaveLength(1);
      const done = await repo.setEventRiskOutcome(a.id, -1999.5, NOW);
      expect(done).toMatchObject({ outcomePnl: -1999.5, outcomeAt: NOW });
      expect(await repo.listEventRiskShadow({ pendingOutcome: true })).toHaveLength(0);
    });
  });
});
