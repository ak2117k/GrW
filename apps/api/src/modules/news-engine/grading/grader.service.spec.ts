import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';
import { SessionClock } from '../../market-hub/session-clock';
import { makeSentinelClock } from '../../trade-sentinel/overnight/overnight-calendar';
import { NEWS_KINDS, type NewsThreadRow, type NewsThreadViewRow, type NewsViewGradeInput, type NewsViewGradeRow, type ThreadView } from '../domain/news-engine.types';
import {
  exchangeOfUnderlying,
  GraderService,
  gradeMove,
  liveLeadTradeOf,
  nextBarCloseAfter,
  oneSessionBefore,
  settleEndFor,
  type GradeEvent,
  type GradeMarket,
  type GradeSources,
} from './grader.service';

/** IST wall time → Date. */
const ist = (s: string) => new Date(`${s}+05:30`);
const clock = makeSentinelClock('');
const withMondayHoliday = () =>
  new SessionClock({
    holidays: { ...MARKET_HOLIDAYS, 2026: [...(MARKET_HOLIDAYS[2026] ?? []), { date: '2026-12-07', name: 'test holiday', exchanges: ['NSE', 'BSE', 'NFO'] }] },
  });

describe('calendar helpers', () => {
  it('exchange of an underlying', () => {
    expect(exchangeOfUnderlying('BANKNIFTY')).toBe('NSE');
    expect(exchangeOfUnderlying('SENSEX')).toBe('BSE');
    expect(exchangeOfUnderlying('CRUDEOILM')).toBe('MCX');
    expect(exchangeOfUnderlying('SBIN')).toBe('NSE');
  });

  it('next 15m bar close (M1: always a bar ending after the view, never before)', () => {
    expect(nextBarCloseAfter(clock, 'NSE', ist('2026-12-01T10:07:00'))).toEqual(ist('2026-12-01T10:15:00'));
    expect(nextBarCloseAfter(clock, 'NSE', ist('2026-12-01T10:15:00'))).toEqual(ist('2026-12-01T10:30:00'));
    expect(nextBarCloseAfter(clock, 'NSE', ist('2026-12-01T08:00:00'))).toEqual(ist('2026-12-01T09:30:00'));
    expect(nextBarCloseAfter(clock, 'NSE', ist('2026-11-29T15:04:00'))).toEqual(ist('2026-11-30T09:30:00'));
    expect(nextBarCloseAfter(clock, 'NSE', ist('2026-12-01T15:20:00'))).toEqual(ist('2026-12-01T15:30:00'));
  });

  it('one trading session before, in session time', () => {
    expect(oneSessionBefore(clock, 'NSE', ist('2026-12-02T15:30:00'))).toEqual(ist('2026-12-02T09:15:00'));
    expect(oneSessionBefore(clock, 'NSE', ist('2026-12-02T09:45:00'))).toEqual(ist('2026-12-01T09:45:00'));
    expect(oneSessionBefore(clock, 'NSE', ist('2026-12-05T12:00:00'))).toEqual(ist('2026-12-04T09:15:00')); // Saturday → Fri open
    expect(oneSessionBefore(clock, 'NSE', ist('2026-12-28T10:15:00'))).toEqual(ist('2026-12-24T10:15:00')); // over Christmas + weekend
  });

  it('settle (shared settleEndOf): the close of the next trading session after the event', () => {
    expect(settleEndFor(clock, 'NSE', { kind: 'rbi_mpc', startsAt: ist('2026-12-04T10:00:00'), allDay: false })).toEqual(ist('2026-12-07T15:30:00'));
  });

  it('Review Focus 4: a Friday event before a Monday holiday settles on Tuesday', () => {
    expect(settleEndFor(withMondayHoliday(), 'NSE', { kind: 'rbi_mpc', startsAt: ist('2026-12-04T10:00:00'), allDay: false })).toEqual(ist('2026-12-08T15:30:00'));
  });

  it('N3: results dated 24 Dec (all-day) settle at the close of the session after the event day: Mon 28 Dec (Christmas Friday)', () => {
    expect(settleEndFor(clock, 'NSE', { kind: 'results', startsAt: ist('2026-12-24T00:00:00'), allDay: true })).toEqual(ist('2026-12-28T15:30:00'));
  });

  it('+2 h settle outside the NSE session moves to the next session close; on MCX it stays', () => {
    const cpi: GradeEvent = { kind: 'us_cpi', startsAt: ist('2026-12-11T19:00:00'), allDay: false };
    expect(settleEndFor(clock, 'NSE', cpi)).toEqual(ist('2026-12-14T15:30:00'));
    expect(settleEndFor(clock, 'MCX', cpi)).toEqual(ist('2026-12-11T21:00:00'));
  });

  it('an event after the close settles at the next day close', () => {
    expect(settleEndFor(clock, 'NSE', { kind: 'results', startsAt: ist('2026-12-01T17:00:00'), allDay: false })).toEqual(ist('2026-12-02T15:30:00'));
  });
});

describe('gradeMove', () => {
  it('±0.3 daily-ATR band; hit by sign', () => {
    expect(gradeMove('UP', 100, 103, 5)).toEqual({ moveAtr: 0.6, inBand: false, directionHit: true });
    expect(gradeMove('UP', 100, 101, 5)).toEqual({ moveAtr: 0.2, inBand: true, directionHit: null });
    expect(gradeMove('UP', 100, 98.5, 5)).toEqual({ moveAtr: -0.3, inBand: true, directionHit: null });
    expect(gradeMove('DOWN', 100, 103, 5)).toEqual({ moveAtr: 0.6, inBand: false, directionHit: false });
    expect(gradeMove('DOWN', 100, 96, 5)).toEqual({ moveAtr: -0.8, inBand: false, directionHit: true });
  });
});

// ─── GraderService with an in-memory repository ─────────────────────────────────────────────────────────────

const tv = (underlying: string, horizonEnd: Date | string, o: Partial<ThreadView> = {}): ThreadView => ({
  underlying,
  direction: 'UP',
  probability: 0.7,
  moveBand: 'MEDIUM',
  horizonEnd: typeof horizonEnd === 'string' ? horizonEnd : horizonEnd.toISOString(),
  pricedIn: 0.2,
  reasons: ['r'],
  ...o,
});

type ViewSeed = Partial<NewsThreadViewRow> & { id: string; threadId: string; madeAt: Date; views: ThreadView[] };

function harness(opts: { threads: NewsThreadRow[]; views: ViewSeed[]; clock?: SessionClock; mode?: 'off' | 'shadow' | 'on'; events?: Record<string, GradeEvent> }) {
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
  const dueAt = new Map<string, number>();
  const repo = {
    getThread: jest.fn(async (id: string) => opts.threads.find((t) => t.id === id) ?? null),
    viewsOf: jest.fn(async (threadId: string) => views.filter((v) => v.threadId === threadId).sort((a, b) => b.revision - a.revision)),
    gradesOf: jest.fn(async (viewId: string) => grades.filter((g) => g.viewId === viewId)),
    viewsDue: jest.fn(async (now: Date) =>
      views
        .filter((v) => !v.gradesComplete && (dueAt.get(v.id) ?? -Infinity) <= now.getTime())
        .map((view) => ({
          view,
          due: view.views.filter((x) => Date.parse(x.horizonEnd) <= now.getTime() && !grades.some((g) => g.viewId === view.id && g.underlying === x.underlying)),
        }))
        .filter((d) => d.due.length > 0),
    ),
    deferView: jest.fn(async (viewId: string, until: Date) => {
      dueAt.set(viewId, Math.max(dueAt.get(viewId) ?? -Infinity, until.getTime()));
    }),
    createGrade: jest.fn(async (input: NewsViewGradeInput) => {
      const row = { id: `g${grades.length + 1}`, tradePnl: null, paperTradeId: null, backfilled: false, ...input } as NewsViewGradeRow;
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
    close15mAt: jest.fn<Promise<number | null>, [string, Date, Date]>(async (_u, at) => (at.getTime() < Date.parse('2026-12-02T00:00:00Z') ? 50_000 : 50_600)),
    dailyAtr: jest.fn<Promise<number | null>, [string, Date]>(async () => 500),
  } satisfies GradeMarket;
  const events: Record<string, GradeEvent> = opts.events ?? { mpc: { kind: 'rbi_mpc', startsAt: ist('2026-12-04T10:00:00'), allDay: false } };
  const sources = {
    eventById: jest.fn<ReturnType<GradeSources['eventById']>, Parameters<GradeSources['eventById']>>(async (id) => events[id] ?? null),
    newsLeadTrades: jest.fn<ReturnType<GradeSources['newsLeadTrades']>, Parameters<GradeSources['newsLeadTrades']>>(async () => null),
    tradesByIds: jest.fn<ReturnType<GradeSources['tradesByIds']>, Parameters<GradeSources['tradesByIds']>>(async () => null),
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
      threads: [thread({ eventId: 'mpc', horizonEnd: ist('2026-12-07T15:30:00') })],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-11-29T15:20:00'), views: [tv('BANKNIFTY', ist('2026-12-01T15:30:00'))] }],
    });
    for (const at of ['2026-12-01T16:00:00', '2026-12-04T10:30:00', '2026-12-05T12:00:00', '2026-12-07T15:40:00']) {
      expect((await h.svc.tick(ist(at))).graded).toBe(0);
    }
    expect(h.repo.createGrade).not.toHaveBeenCalled();
    // I4: the held view is pushed out of the due page until it can be graded
    expect(h.repo.deferView).toHaveBeenCalledWith('v1', ist('2026-12-07T15:50:00'));

    const r = await h.svc.tick(ist('2026-12-07T16:00:00'));
    expect(r.graded).toBe(1);
    expect(h.grades[0]).toMatchObject({ viewId: 'v1', underlying: 'BANKNIFTY', kind: 'rates', horizonEnd: ist('2026-12-07T15:30:00'), moveAtr: 1.2, directionHit: true, backfilled: false });
    expect(h.grades[0].gradedAt).toEqual(ist('2026-12-07T16:00:00')); // graded_at = write time
    // N2: event-linked → the reference is the last close at or before the view (Friday close for a Sunday view), leak-safe
    expect(h.market.close15mAt).toHaveBeenCalledWith('BANKNIFTY', ist('2026-11-29T15:20:00'), ist('2026-11-22T15:20:00'));
    // daily ATR from the sessions before the story's IST day
    expect(h.market.dailyAtr).toHaveBeenCalledWith('BANKNIFTY', ist('2026-11-29T00:00:00'));
  });

  it('Review Focus 4: the event settle on a Friday before a Monday holiday holds through Tuesday', async () => {
    const h = harness({
      clock: withMondayHoliday(),
      threads: [thread({ eventId: 'mpc' })],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-02T11:00:00'), views: [tv('BANKNIFTY', ist('2026-12-04T15:30:00'))] }],
    });
    expect((await h.svc.tick(ist('2026-12-07T12:00:00'))).graded).toBe(0);
    expect((await h.svc.tick(ist('2026-12-08T15:40:00'))).graded).toBe(0);
    expect((await h.svc.tick(ist('2026-12-08T16:00:00'))).graded).toBe(1);
    expect(h.grades[0].horizonEnd).toEqual(ist('2026-12-08T15:30:00'));
  });

  it('a horizon over the weekend with no session after the view rolls to the first bar after the reference', async () => {
    const h = harness({
      threads: [thread()],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-04T16:00:00'), views: [tv('NIFTY', ist('2026-12-05T12:00:00'))] }],
    });
    expect((await h.svc.tick(ist('2026-12-05T13:00:00'))).graded).toBe(0);
    expect((await h.svc.tick(ist('2026-12-07T10:10:00'))).graded).toBe(1);
    expect(h.grades[0].horizonEnd).toEqual(ist('2026-12-07T09:45:00'));
  });

  it('C1: daily pre-session revisions + a post-move revision → the pre-move call (newest ≥ 1 session before gradeAt) is graded', async () => {
    const horizon = ist('2026-12-02T15:30:00');
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'mon', threadId: 't1', madeAt: ist('2026-11-30T08:45:00'), views: [tv('BANKNIFTY', horizon, { probability: 0.6 })] },
        { id: 'tue', threadId: 't1', madeAt: ist('2026-12-01T08:45:00'), views: [tv('BANKNIFTY', horizon, { probability: 0.62 })] },
        { id: 'wed', threadId: 't1', madeAt: ist('2026-12-02T08:45:00'), views: [tv('BANKNIFTY', horizon, { probability: 0.65 })] },
        // the market moved at 11:00; the agent re-read it at 12:00
        { id: 'post', threadId: 't1', madeAt: ist('2026-12-02T12:00:00'), views: [tv('BANKNIFTY', horizon, { probability: 0.9 })] },
      ],
    });
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.grades.map((g) => [g.viewId, g.probability])).toEqual([['wed', 0.65]]);
    for (const id of ['mon', 'tue', 'post']) expect(h.repo.markGradesComplete).toHaveBeenCalledWith(id, 'superseded');
  });

  it('C1: event-linked — the newest revision made before the event is graded; one made after the event start is closed post-event', async () => {
    const settleHorizon = ist('2026-12-07T15:30:00');
    const h = harness({
      threads: [thread({ eventId: 'mpc', horizonEnd: settleHorizon })],
      views: [
        { id: 'r1', threadId: 't1', madeAt: ist('2026-11-30T08:45:00'), views: [tv('BANKNIFTY', settleHorizon)] },
        { id: 'r2', threadId: 't1', madeAt: ist('2026-12-03T08:45:00'), views: [tv('BANKNIFTY', settleHorizon, { probability: 0.75 })] },
        { id: 'r3', threadId: 't1', madeAt: ist('2026-12-04T11:00:00'), views: [tv('BANKNIFTY', settleHorizon, { probability: 0.93 })] },
      ],
    });
    await h.svc.tick(ist('2026-12-07T16:00:00'));
    expect(h.grades.map((g) => [g.viewId, g.probability])).toEqual([['r2', 0.75]]);
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('r1', 'superseded');
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('r3', 'post-event');
  });

  it('I4: a superseded revision is closed as soon as that is certain, before its event hold ends', async () => {
    const h = harness({
      threads: [thread({ eventId: 'mpc', horizonEnd: ist('2026-12-07T15:30:00') })],
      views: [
        { id: 'v1', threadId: 't1', madeAt: ist('2026-11-30T10:00:00'), views: [tv('BANKNIFTY', ist('2026-12-01T15:30:00'))] },
        { id: 'v2', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('BANKNIFTY', ist('2026-12-01T15:30:00'))] },
      ],
    });
    await h.svc.tick(ist('2026-12-01T16:00:00'));
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'superseded');
    expect(h.repo.markGradesComplete).not.toHaveBeenCalledWith('v2', expect.anything());
    expect(h.repo.deferView).toHaveBeenCalledWith('v2', ist('2026-12-07T15:50:00'));
  });

  it('a revision made after the older one’s gradeAt does not supersede it', async () => {
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('BANKNIFTY', ist('2026-12-02T11:00:00'))] },
        { id: 'v2', threadId: 't1', madeAt: ist('2026-12-02T14:00:00'), views: [tv('BANKNIFTY', ist('2026-12-03T15:30:00'))] },
      ],
    });
    await h.svc.tick(ist('2026-12-02T12:00:00'));
    expect(h.grades.map((g) => g.viewId)).toEqual(['v1']);
    expect(h.repo.markGradesComplete).not.toHaveBeenCalled();
  });

  it('I2: an event-linked thread whose event cannot be read is held, then closed no-event after 5 days', async () => {
    const h = harness({
      threads: [thread({ eventId: 'gone' })],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00'))] }],
    });
    h.sources.eventById.mockRejectedValueOnce(new Error('db down'));
    expect(await h.svc.tick(ist('2026-12-02T16:00:00'))).toMatchObject({ graded: 0, held: 1 });
    expect(await h.svc.tick(ist('2026-12-03T16:00:00'))).toMatchObject({ graded: 0, held: 1 }); // missing row
    expect(h.repo.createGrade).not.toHaveBeenCalled();
    expect(await h.svc.tick(ist('2026-12-08T16:00:00'))).toMatchObject({ closed: 1 });
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'no-event');
  });

  it('an unparseable horizonEnd is closed bad-horizon once the rest is graded', async () => {
    const h = harness({
      threads: [thread()],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00')), tv('BANKNIFTY', 'next week')] }],
    });
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.grades.map((g) => g.underlying)).toEqual(['NIFTY']);
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'bad-horizon');
  });

  it('missing prices hold the grade, then close it no-data after 5 days', async () => {
    const h = harness({
      threads: [thread()],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00'))] }],
    });
    h.market.dailyAtr.mockResolvedValue(null);
    expect(await h.svc.tick(ist('2026-12-02T16:00:00'))).toMatchObject({ graded: 0, held: 1, closed: 0 });
    expect(await h.svc.tick(ist('2026-12-08T16:00:00'))).toMatchObject({ graded: 0, closed: 1 });
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'no-data');
  });

  it('M5: no trading session found (calendar gap) holds, then closes calendar-gap after 10 days', async () => {
    const shut = { tradingWindow: () => null, isOpen: () => false, isTradingDay: () => false } as unknown as SessionClock;
    const h = harness({
      clock: shut,
      threads: [thread()],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00'))] }],
    });
    expect(await h.svc.tick(ist('2026-12-03T16:00:00'))).toMatchObject({ held: 1, closed: 0 });
    expect(await h.svc.tick(ist('2026-12-13T16:00:00'))).toMatchObject({ closed: 1 });
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'calendar-gap');
  });

  it('I3: NEWS_LEAD trades over the whole thread, each attributed once; ids stored; open ones filled in later', async () => {
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'v1', threadId: 't1', madeAt: ist('2026-11-30T10:00:00'), views: [tv('NIFTY', ist('2026-12-01T15:30:00'))] },
        { id: 'v2', threadId: 't1', madeAt: ist('2026-12-02T10:00:00'), views: [tv('NIFTY', ist('2026-12-03T15:30:00'))] },
      ],
    });
    h.sources.newsLeadTrades.mockResolvedValueOnce({ ids: ['a', 'b'], netPnl: 900, closed: true });
    await h.svc.tick(ist('2026-12-01T16:00:00'));
    // from the thread's first sighting (whole thread), not from the view
    expect(h.sources.newsLeadTrades).toHaveBeenLastCalledWith('t1', 'NIFTY', new Date(thread().firstSeen.getTime() - 1), ist('2026-12-01T15:30:00'), []);
    expect(h.grades[0]).toMatchObject({ viewId: 'v1', paperTradeId: 'a,b', tradePnl: 900 });

    h.sources.newsLeadTrades.mockResolvedValueOnce({ ids: ['c'], netPnl: null, closed: false });
    await h.svc.tick(ist('2026-12-03T16:00:00'));
    // the next grade starts where the previous one ended and never re-counts its trades
    expect(h.sources.newsLeadTrades).toHaveBeenLastCalledWith('t1', 'NIFTY', ist('2026-12-01T15:30:00'), ist('2026-12-03T15:30:00'), ['a', 'b']);
    expect(h.grades[1]).toMatchObject({ viewId: 'v2', paperTradeId: 'c', tradePnl: null });

    h.sources.tradesByIds.mockResolvedValueOnce({ ids: ['c'], netPnl: -800, closed: true });
    const r = await h.svc.tick(ist('2026-12-04T10:00:00'));
    expect(h.sources.tradesByIds).toHaveBeenCalledWith(['c']);
    expect(r.tradesRefreshed).toBe(1);
    expect(h.grades[1].tradePnl).toBe(-800);
  });

  it('N2: a non-event view keeps the next-bar reference (never a bar before the view)', async () => {
    const h = harness({
      threads: [thread()],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:07:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00'))] }],
    });
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.market.close15mAt).toHaveBeenCalledWith('NIFTY', ist('2026-12-01T10:15:00'), ist('2026-12-01T10:07:00'));
    expect(h.market.close15mAt).toHaveBeenCalledWith('NIFTY', ist('2026-12-02T15:30:00'), ist('2026-12-01T10:30:00'));
  });

  it('session grouping: horizons 15:15 and 15:30 on the same session are ONE call — the in-force one, graded at the later gradeAt', async () => {
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'early', threadId: 't1', madeAt: ist('2026-12-01T09:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:15:00'), { probability: 0.6 })] },
        { id: 'late', threadId: 't1', madeAt: ist('2026-12-01T11:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00'), { probability: 0.7 })] },
      ],
    });
    // 15:40: the 15:15 one is past its lag but the session's later gradeAt (15:30) is not → nothing graded yet
    expect((await h.svc.tick(ist('2026-12-02T15:40:00'))).graded).toBe(0);
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('early', 'superseded');
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.grades.map((g) => [g.viewId, g.horizonEnd])).toEqual([['late', ist('2026-12-02T15:30:00')]]);
  });

  it('round 4 I1: the session choice does not depend on tick timing (V1/V2/V3, one tick vs split ticks → same grade)', async () => {
    // V3 has the session's latest gradeAt (15:45, after the close) and is made in-session (too young);
    // V1 is old but superseded by V2. G* = 15:45 → cutoff Wed 09:15 → V2 in force, graded at 15:45.
    const seeds = () => [
      { id: 'V1', threadId: 't1', madeAt: ist('2026-11-30T09:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:15:00'), { probability: 0.6 })] },
      { id: 'V2', threadId: 't1', madeAt: ist('2026-12-01T09:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00'), { probability: 0.65 })] },
      { id: 'V3', threadId: 't1', madeAt: ist('2026-12-02T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:45:00'), { probability: 0.9 })] },
    ];
    const one = harness({ threads: [thread()], views: seeds() });
    await one.svc.tick(ist('2026-12-02T16:10:00'));

    const split = harness({ threads: [thread()], views: seeds() });
    for (const at of ['2026-12-02T15:40:00', '2026-12-02T15:55:00', '2026-12-02T16:10:00']) await split.svc.tick(ist(at));

    for (const h of [one, split]) {
      expect(h.grades.map((g) => [g.viewId, g.horizonEnd])).toEqual([['V2', ist('2026-12-02T15:45:00')]]);
      expect(h.repo.markGradesComplete).toHaveBeenCalledWith('V1', 'superseded');
      expect(h.repo.markGradesComplete).toHaveBeenCalledWith('V3', 'superseded');
    }
  });

  it('round 4 I1: a revision already closed superseded still counts for G* (the later gradeAt) on a later tick', async () => {
    // V1 (old, 15:30) is closed early because V2 (newer, eligible) exists; V2's own gradeAt is 15:15 — the session's
    // G* must stay 15:30 (from the closed V1), so V2 is graded at 15:30 and not before.
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'V1', threadId: 't1', madeAt: ist('2026-11-30T09:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00'))] },
        { id: 'V2', threadId: 't1', madeAt: ist('2026-12-01T09:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:15:00'))] },
      ],
    });
    await h.svc.tick(ist('2026-12-02T15:40:00'));
    expect(h.repo.createGrade).not.toHaveBeenCalled();
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.grades.map((g) => [g.viewId, g.horizonEnd])).toEqual([['V2', ist('2026-12-02T15:30:00')]]);
  });

  it('session grouping: when the older call is the one in force, it is graded at the later gradeAt of the session', async () => {
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'old', threadId: 't1', madeAt: ist('2026-11-30T09:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00'))] },
        // made inside the grading session: too young to be in force at 15:30
        { id: 'young', threadId: 't1', madeAt: ist('2026-12-02T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:15:00'))] },
      ],
    });
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.grades.map((g) => [g.viewId, g.horizonEnd])).toEqual([['old', ist('2026-12-02T15:30:00')]]);
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('young', 'superseded');
  });

  it('N1: a shrunk horizon is decided at its own gradeAt — both revisions graded, neither closed', async () => {
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'long', threadId: 't1', madeAt: ist('2026-11-30T08:45:00'), views: [tv('BANKNIFTY', ist('2026-12-04T15:30:00'))] },
        { id: 'short', threadId: 't1', madeAt: ist('2026-12-02T10:00:00'), views: [tv('BANKNIFTY', ist('2026-12-02T15:30:00'))] },
      ],
    });
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.grades.map((g) => g.viewId)).toEqual(['short']);
    await h.svc.tick(ist('2026-12-04T16:00:00'));
    expect(h.grades.map((g) => g.viewId)).toEqual(['short', 'long']);
    expect(h.repo.markGradesComplete).not.toHaveBeenCalled();
  });

  it('N5: three revisions graded in one tick (gradeAt order, grades read fresh) — each trade attributed once', async () => {
    const h = harness({
      threads: [thread()],
      views: [
        { id: 'a', threadId: 't1', madeAt: ist('2026-11-30T09:00:00'), views: [tv('NIFTY', ist('2026-12-01T15:30:00'))] },
        { id: 'c', threadId: 't1', madeAt: ist('2026-12-01T09:00:00'), views: [tv('NIFTY', ist('2026-12-03T15:30:00'))] },
        { id: 'b', threadId: 't1', madeAt: ist('2026-12-01T08:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00'))] },
      ],
    });
    const trades = [
      { id: 'tA', at: ist('2026-11-30T11:00:00') },
      { id: 'tB', at: ist('2026-12-02T11:00:00') },
      { id: 'tC', at: ist('2026-12-03T11:00:00') },
      { id: 'tLate', at: ist('2026-12-03T16:00:00') }, // after the last gradeAt: waits for a later grade
    ];
    h.sources.newsLeadTrades.mockImplementation(async (_t, _u, from, to, exclude) => {
      const ids = trades.filter((x) => x.at > from && x.at <= to && !exclude.includes(x.id)).map((x) => x.id);
      return ids.length ? { ids, netPnl: 100 * ids.length, closed: true } : null;
    });
    const r = await h.svc.tick(ist('2026-12-04T10:00:00'));
    expect(r.graded).toBe(3);
    const byView = Object.fromEntries(h.grades.map((g) => [g.viewId, g.paperTradeId]));
    expect(byView).toEqual({ a: 'tA', b: 'tB', c: 'tC' });
    const all = h.grades.flatMap((g) => (g.paperTradeId ?? '').split(',').filter(Boolean));
    expect(new Set(all).size).toBe(all.length);
    expect(all).not.toContain('tLate');
  });

  it('a thread whose only revisions are post-event closes them post-event (intended: nothing was called before it)', async () => {
    const h = harness({
      threads: [thread({ eventId: 'mpc', horizonEnd: ist('2026-12-07T15:30:00') })],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-04T10:30:00'), views: [tv('BANKNIFTY', ist('2026-12-07T15:30:00'))] }],
    });
    await h.svc.tick(ist('2026-12-07T16:00:00'));
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'post-event');
    expect(h.repo.createGrade).not.toHaveBeenCalled();
  });

  it('a backfilled view is graded as backfilled (never counted by promotion)', async () => {
    const h = harness({
      threads: [thread()],
      views: [{ id: 'v1', threadId: 't1', madeAt: ist('2026-12-01T10:00:00'), backfilled: true, views: [tv('NIFTY', ist('2026-12-02T15:30:00'))] }],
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
      views: [{ id: 'v1', threadId: 'gone', madeAt: ist('2026-12-01T10:00:00'), views: [tv('NIFTY', ist('2026-12-02T15:30:00'))] }],
    });
    await h.svc.tick(ist('2026-12-02T16:00:00'));
    expect(h.repo.markGradesComplete).toHaveBeenCalledWith('v1', 'no-thread');
  });
});

describe('live news-lead trades (round 4 C1: real-money P&L of live kinds)', () => {
  const row = (o: Record<string, unknown> = {}) => ({
    id: 'e1',
    order_status: 'FILLED',
    t_status: 'CLOSED',
    pnl: 2000,
    symbol: 'NIFTY08DEC2626000CE',
    exchange: 'NFO',
    kind: 'POSITION',
    entry: 100,
    exit: 140,
    qty: 50,
    ...o,
  });

  it('a closed tracker nets pnl minus estimated charges', () => {
    const t = liveLeadTradeOf(row());
    expect(t).toMatchObject({ id: 'e1', closed: true });
    expect(t!.netPnl).toBeLessThan(2000);
    expect(t!.netPnl).toBeGreaterThan(1900);
  });

  it('an order still working or a tracker still open is open; a rejected / never-filled order is not a trade', () => {
    expect(liveLeadTradeOf(row({ t_status: 'OPEN', exit: null, pnl: null }))).toMatchObject({ closed: false, netPnl: null });
    expect(liveLeadTradeOf(row({ t_status: null, pnl: null, exit: null, order_status: 'PLACED' }))).toMatchObject({ closed: false });
    expect(liveLeadTradeOf(row({ t_status: null, order_status: 'REJECTED' }))).toBeNull();
    expect(liveLeadTradeOf(row({ t_status: null, order_status: null }))).toBeNull();
  });
});
