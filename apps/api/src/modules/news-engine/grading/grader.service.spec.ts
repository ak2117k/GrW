import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';
import { SessionClock } from '../../market-hub/session-clock';
import { makeSentinelClock } from '../../trade-sentinel/overnight/overnight-calendar';
import { NEWS_KINDS, type NewsThreadRow, type NewsThreadViewRow, type NewsViewGradeInput, type NewsViewGradeRow, type ThreadView } from '../domain/news-engine.types';
import {
  exchangeOfUnderlying,
  GraderService,
  gradeMove,
  nextBarCloseAfter,
  settleEndFor,
  type GradeEvent,
  type GradeMarket,
  type GradeSources,
} from './grader.service';

/** IST wall time → Date. */
const ist = (s: string) => new Date(`${s}+05:30`);
const clock = makeSentinelClock('');

describe('calendar helpers', () => {
  it('exchange of an underlying', () => {
    expect(exchangeOfUnderlying('BANKNIFTY')).toBe('NSE');
    expect(exchangeOfUnderlying('SENSEX')).toBe('BSE');
    expect(exchangeOfUnderlying('CRUDEOILM')).toBe('MCX');
    expect(exchangeOfUnderlying('SBIN')).toBe('NSE');
  });

  it('next 15m bar close: inside the session, before the open, after the close / weekend', () => {
    expect(nextBarCloseAfter(clock, 'NSE', ist('2026-12-01T10:07:00'))).toEqual(ist('2026-12-01T10:15:00'));
    expect(nextBarCloseAfter(clock, 'NSE', ist('2026-12-01T10:15:00'))).toEqual(ist('2026-12-01T10:30:00'));
    expect(nextBarCloseAfter(clock, 'NSE', ist('2026-12-01T08:00:00'))).toEqual(ist('2026-12-01T09:30:00'));
    // Sunday 29 Nov 15:04 (the SBI Research story) → Monday's first bar
    expect(nextBarCloseAfter(clock, 'NSE', ist('2026-11-29T15:04:00'))).toEqual(ist('2026-11-30T09:30:00'));
    // last bar of the day ends at the close (15:15 → 15:30)
    expect(nextBarCloseAfter(clock, 'NSE', ist('2026-12-01T15:20:00'))).toEqual(ist('2026-12-01T15:30:00'));
  });

  it('+1 trading day settle: same IST time on the next trading day', () => {
    const mpc: GradeEvent = { kind: 'rbi_mpc', startsAt: ist('2026-12-04T10:00:00'), allDay: false };
    expect(settleEndFor(clock, 'NSE', mpc)).toEqual(ist('2026-12-07T10:00:00')); // Fri → Mon
  });

  it('Review Focus 4: a Friday event before a Monday holiday settles on Tuesday', () => {
    const withHoliday = new SessionClock({
      holidays: { ...MARKET_HOLIDAYS, 2026: [...(MARKET_HOLIDAYS[2026] ?? []), { date: '2026-12-07', name: 'test holiday', exchanges: ['NSE', 'BSE', 'NFO'] }] },
    });
    const mpc: GradeEvent = { kind: 'rbi_mpc', startsAt: ist('2026-12-04T10:00:00'), allDay: false };
    expect(settleEndFor(withHoliday, 'NSE', mpc)).toEqual(ist('2026-12-08T10:00:00'));
  });

  it('results on the day before Christmas (Fri holiday) settle at Monday close; all-day row → the close', () => {
    const res: GradeEvent = { kind: 'results', startsAt: ist('2026-12-24T00:00:00'), allDay: true };
    expect(settleEndFor(clock, 'NSE', res)).toEqual(ist('2026-12-28T15:30:00'));
  });

  it('+2 h settle outside the NSE session moves to the next session first bar; on MCX it stays', () => {
    const cpi: GradeEvent = { kind: 'us_cpi', startsAt: ist('2026-12-11T19:00:00'), allDay: false };
    expect(settleEndFor(clock, 'NSE', cpi)).toEqual(ist('2026-12-14T09:30:00'));
    expect(settleEndFor(clock, 'MCX', cpi)).toEqual(ist('2026-12-11T21:00:00'));
  });

  it('a timed +1-day settle after the close clamps to that day close', () => {
    const r: GradeEvent = { kind: 'results', startsAt: ist('2026-12-01T17:00:00'), allDay: false };
    expect(settleEndFor(clock, 'NSE', r)).toEqual(ist('2026-12-02T15:30:00'));
  });
});

describe('gradeMove', () => {
  it('±0.3 ATR band; hit by sign', () => {
    expect(gradeMove('UP', 100, 103, 5)).toEqual({ moveAtr: 0.6, inBand: false, directionHit: true });
    expect(gradeMove('UP', 100, 101, 5)).toEqual({ moveAtr: 0.2, inBand: true, directionHit: null });
    expect(gradeMove('UP', 100, 98.5, 5)).toEqual({ moveAtr: -0.3, inBand: true, directionHit: null });
    expect(gradeMove('DOWN', 100, 103, 5)).toEqual({ moveAtr: 0.6, inBand: false, directionHit: false });
    expect(gradeMove('DOWN', 100, 96, 5)).toEqual({ moveAtr: -0.8, inBand: false, directionHit: true });
  });
});

// ─── GraderService with an in-memory repository ─────────────────────────────────────────────────────────────

const tv = (underlying: string, horizonEnd: string, o: Partial<ThreadView> = {}): ThreadView => ({
  underlying,
  direction: 'UP',
  probability: 0.7,
  moveBand: 'MEDIUM',
  horizonEnd,
  pricedIn: 0.2,
  reasons: ['r'],
  ...o,
});

function harness(opts: { threads: NewsThreadRow[]; views: Array<Partial<NewsThreadViewRow> & { id: string; threadId: string; madeAt: Date; views: ThreadView[] }>; clock?: SessionClock; mode?: 'off' | 'shadow' | 'on' }) {
  const views: NewsThreadViewRow[] = opts.views.map((v, i) => ({
    revision: i + 1,
    trigger: 'test',
    model: 'm',
    backfilled: false,
    corroboration: { independent: 1, sources: [], official: false, score: 0 },
    market: [],
    history: [],
    raw: null,
    firstDueAt: null,
    gradesComplete: false,
    gradesNote: null,
    ...v,
  }));
  const grades: NewsViewGradeRow[] = [];
  const repo = {
    getThread: jest.fn(async (id: string) => opts.threads.find((t) => t.id === id) ?? null),
    viewsOf: jest.fn(async (threadId: string) => views.filter((v) => v.threadId === threadId).sort((a, b) => b.revision - a.revision)),
    viewsDue: jest.fn(async (now: Date) =>
      views
        .filter((v) => !v.gradesComplete)
        .map((view) => ({
          view,
          due: view.views.filter((x) => Date.parse(x.horizonEnd) <= now.getTime() && !grades.some((g) => g.viewId === view.id && g.underlying === x.underlying)),
        }))
        .filter((d) => d.due.length > 0),
    ),
    createGrade: jest.fn(async (input: NewsViewGradeInput) => {
      const row: NewsViewGradeRow = { id: `g${grades.length + 1}`, tradePnl: null, paperTradeId: null, backfilled: false, ...input } as NewsViewGradeRow;
      grades.push(row);
      const v = views.find((x) => x.id === input.viewId)!;
      if (v.views.every((x) => grades.some((g) => g.viewId === v.id && g.underlying === x.underlying))) v.gradesComplete = true;
      return row;
    }),
    markGradesComplete: jest.fn(async (viewId: string, reason: string) => {
      const v = views.find((x) => x.id === viewId)!;
      v.gradesComplete = true;
      v.gradesNote = reason;
    }),
    listGrades: jest.fn(async () => [...grades].reverse()),
    updateGrade: jest.fn(async (id: string, patch: Partial<NewsViewGradeRow>) => Object.assign(grades.find((g) => g.id === id)!, patch)),
  };
  const market = {
    close15mAt: jest.fn<Promise<number | null>, [string, Date]>(async (_u, at) => (at.getTime() < Date.parse('2026-12-02T00:00:00Z') ? 50_000 : 50_600)),
    dailyAtr: jest.fn<Promise<number | null>, [string, Date]>(async () => 500),
  } satisfies GradeMarket;
  const events: Record<string, GradeEvent> = {
    mpc: { kind: 'rbi_mpc', startsAt: ist('2026-12-04T10:00:00'), allDay: false },
  };
  const sources = {
    eventById: jest.fn(async (id: string) => events[id] ?? null),
    newsLeadTrade: jest.fn<ReturnType<GradeSources['newsLeadTrade']>, Parameters<GradeSources['newsLeadTrade']>>(async () => null),
    tradeById: jest.fn<ReturnType<GradeSources['tradeById']>, Parameters<GradeSources['tradeById']>>(async () => null),
  };
  const promotion = { evaluate: jest.fn(async () => ({})) };
  const svc = new GraderService(repo as never, opts.mode ?? 'shadow', market, sources, promotion as never, opts.clock ?? clock);
  return { svc, repo, market, sources, promotion, grades, views };
}

const thread = (o: Partial<NewsThreadRow> = {}): NewsThreadRow => ({
  id: 't1',
  claimKey: 'RBI|DEC-MPC|HIKE',
  kind: 'rates',
  title: 'SBI Research: near-certain 50 bps RBI hike in December',
  status: 'OPEN',
  eventId: null,
  horizonEnd: null,
  firstSeen: ist('2026-11-29T15:04:00'),
  lastSeen: ist('2026-11-29T15:04:00'),
  importance: 80,
  ...o,
});

describe('GraderService.tick', () => {
  it('Review Focus 2: a DAYS view linked to the MPC 4 days out is not graded before event + settle (SBI/RBI case)', async () => {
    const h = harness({
      threads: [thread({ eventId: 'mpc', horizonEnd: ist('2026-12-07T10:00:00') })],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-11-29T15:20:00'), views: [tv('BANKNIFTY', ist('2026-12-01T15:30:00').toISOString())] }],
    });
    for (const at of ['2026-12-01T16:00:00', '2026-12-04T10:30:00', '2026-12-05T12:00:00', '2026-12-07T10:15:00']) {
      const r = await h.svc.tick(ist(at));
      expect(r.graded).toBe(0);
      expect(r.held).toBe(1);
    }
    expect(h.repo.createGrade).not.toHaveBeenCalled();

    const r = await h.svc.tick(ist('2026-12-07T10:30:00'));
    expect(r.graded).toBe(1);
    expect(h.grades[0]).toMatchObject({
      viewId: 'v1',
      underlying: 'BANKNIFTY',
      kind: 'rates',
      horizonEnd: ist('2026-12-07T10:00:00'),
      moveAtr: 1.2,
      inBand: false,
      directionHit: true,
      backfilled: false,
    });
    // graded_at = when the row is written, never the horizon end
    expect(h.grades[0].gradedAt).toEqual(ist('2026-12-07T10:30:00'));
    // reference = the first 15m bar after the Sunday view: Monday 09:30; daily ATR from sessions before the story's day
    expect(h.market.close15mAt).toHaveBeenCalledWith('BANKNIFTY', ist('2026-11-30T09:30:00'));
    expect(h.market.dailyAtr).toHaveBeenCalledWith('BANKNIFTY', ist('2026-11-29T00:00:00'));
    expect(h.market.close15mAt).toHaveBeenCalledWith('BANKNIFTY', ist('2026-12-07T10:00:00'));
  });

  it('Review Focus 4: the event settle on a Friday before a Monday holiday holds through Tuesday', async () => {
    const withHoliday = new SessionClock({
      holidays: { ...MARKET_HOLIDAYS, 2026: [...(MARKET_HOLIDAYS[2026] ?? []), { date: '2026-12-07', name: 'test holiday', exchanges: ['NSE', 'BSE', 'NFO'] }] },
    });
    const h = harness({
      clock: withHoliday,
      threads: [thread({ eventId: 'mpc', horizonEnd: null })],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-02T11:00:00'), views: [tv('BANKNIFTY', ist('2026-12-04T15:30:00').toISOString())] }],
    });
    expect((await h.svc.tick(ist('2026-12-07T12:00:00'))).graded).toBe(0);
    expect((await h.svc.tick(ist('2026-12-08T10:10:00'))).graded).toBe(0); // data lag
    expect((await h.svc.tick(ist('2026-12-08T10:30:00'))).graded).toBe(1);
    expect(h.grades[0].horizonEnd).toEqual(ist('2026-12-08T10:00:00'));
  });

  it('a horizon over the weekend with no session after the view rolls to the first bar after the reference', async () => {
    const h = harness({
      threads: [thread()],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-04T16:00:00'), views: [tv('NIFTY', ist('2026-12-05T12:00:00').toISOString())] }],
    });
    expect((await h.svc.tick(ist('2026-12-05T13:00:00'))).graded).toBe(0);
    expect((await h.svc.tick(ist('2026-12-07T10:10:00'))).graded).toBe(1);
    expect(h.grades[0].horizonEnd).toEqual(ist('2026-12-07T09:45:00'));
    expect(h.market.close15mAt).toHaveBeenCalledWith('NIFTY', ist('2026-12-07T09:30:00'));
  });

  it('only the revision in force at gradeAt is graded; the superseded one is closed', async () => {
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('BANKNIFTY', ist('2026-12-02T15:30:00').toISOString())] },
        { id: 'v2', threadId: 't1', madeAt: ist('2026-12-02T11:00:00'), views: [tv('BANKNIFTY', ist('2026-12-03T15:30:00').toISOString(), { probability: 0.8 })] },
      ],
    });
    const r = await h.svc.tick(ist('2026-12-03T16:00:00'));
    expect(r.graded).toBe(1);
    expect(h.grades.map((g) => [g.viewId, g.probability])).toEqual([['v2', 0.8]]);
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'superseded');
  });

  it('a revision made after the older one’s gradeAt does not supersede it', async () => {
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('BANKNIFTY', ist('2026-12-02T11:00:00').toISOString())] },
        { id: 'v2', threadId: 't1', madeAt: ist('2026-12-02T14:00:00'), views: [tv('BANKNIFTY', ist('2026-12-03T15:30:00').toISOString())] },
      ],
    });
    await h.svc.tick(ist('2026-12-02T12:00:00'));
    expect(h.grades.map((g) => g.viewId)).toEqual(['v1']);
    expect(h.repo.markGradesComplete).not.toHaveBeenCalled();
  });

  it('an unparseable horizonEnd is closed bad-horizon once the rest is graded', async () => {
    const h = harness({
      threads: [thread()],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00').toISOString()), tv('BANKNIFTY', 'next week')] }],
    });
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.grades.map((g) => g.underlying)).toEqual(['NIFTY']);
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'bad-horizon');
  });

  it('missing prices hold the grade, then close it no-data after 5 days', async () => {
    const h = harness({
      threads: [thread()],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00').toISOString())] }],
    });
    h.market.dailyAtr.mockResolvedValue(null);
    expect(await h.svc.tick(ist('2026-12-02T16:00:00'))).toMatchObject({ graded: 0, held: 1, closed: 0 });
    expect(h.repo.markGradesComplete).not.toHaveBeenCalled();
    expect(await h.svc.tick(ist('2026-12-08T16:00:00'))).toMatchObject({ graded: 0, closed: 1 });
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'no-data');
  });

  it('trade P&L from the linked NEWS_LEAD paper trade; an open trade is filled in on a later tick', async () => {
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00').toISOString())] },
        { id: 'v2', threadId: 't2', madeAt: ist('2026-12-01T10:00:00'), views: [tv('BANKNIFTY', ist('2026-12-02T15:30:00').toISOString())] },
      ],
      // second thread for the open trade
    });
    (h.repo.getThread as jest.Mock).mockImplementation(async (id: string) => thread({ id }));
    h.sources.newsLeadTrade.mockImplementation(async (threadId) =>
      threadId === 't1' ? { id: 'tr1', netPnl: 1234.5, closed: true } : { id: 'tr2', netPnl: null, closed: false },
    );
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.sources.newsLeadTrade).toHaveBeenCalledWith('t1', 'NIFTY', ist('2026-12-01T10:00:00'), ist('2026-12-02T15:30:00'));
    expect(h.grades.find((g) => g.viewId === 'v1')).toMatchObject({ tradePnl: 1234.5, paperTradeId: 'tr1' });
    expect(h.grades.find((g) => g.viewId === 'v2')).toMatchObject({ tradePnl: null, paperTradeId: 'tr2' });

    h.sources.tradeById.mockResolvedValue({ id: 'tr2', netPnl: -800, closed: true });
    const r = await h.svc.tick(ist('2026-12-03T10:00:00'));
    expect(r.tradesRefreshed).toBe(1);
    expect(h.grades.find((g) => g.viewId === 'v2')?.tradePnl).toBe(-800);
  });

  it('a backfilled view is graded as backfilled (never counted by promotion)', async () => {
    const h = harness({
      threads: [thread()],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), backfilled: true, views: [tv('NIFTY', ist('2026-12-02T15:30:00').toISOString())] }],
    });
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.grades[0].backfilled).toBe(true);
  });

  it('evaluates promotion for every kind each tick; mode off does nothing', async () => {
    const h = harness({ threads: [thread()], views: [] });
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.promotion.evaluate).toHaveBeenCalledTimes(NEWS_KINDS.length);

    const off = harness({ threads: [thread()], views: [], mode: 'off' });
    expect(await off.svc.tick(ist('2026-12-02T16:00:00'))).toMatchObject({ skipped: 'off' });
    expect(off.repo.viewsDue).not.toHaveBeenCalled();
    expect(off.promotion.evaluate).not.toHaveBeenCalled();
  });

  it('a view of a deleted thread is closed', async () => {
    const h = harness({
      threads: [],
      views: [{ id: 'v1', threadId: 'gone', madeAt: ist('2026-12-01T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00').toISOString())] }],
    });
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'no-thread');
  });
});
