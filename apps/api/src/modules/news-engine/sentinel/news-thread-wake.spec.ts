import { NEWS_IMPACT_HIGH_EVENT, type NewsImpactHighEvent } from '../../news-impact/news-impact.ports';
import type { NewsKindState, NewsKindStatusRow, NewsThreadRow, NewsThreadViewRow, ThreadView } from '../domain/news-engine.types';
import {
  corroboratedEnough,
  exposureOf,
  NEWS_THREAD_WAKE_COOLDOWN_MS,
  NEWS_THREAD_WAKE_MIN_CORROBORATION,
  NEWS_THREAD_WAKE_MIN_PROBABILITY,
  NewsThreadWakeService,
  wakeMatches,
  type OpenExposure,
} from './news-thread-wake';

const NOW = new Date('2026-12-02T05:00:00.000Z'); // 10:30 IST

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

const tv = (over: Partial<ThreadView> = {}): ThreadView => ({
  underlying: 'BANKNIFTY',
  direction: 'DOWN',
  probability: 0.7,
  moveBand: 'MEDIUM',
  horizonEnd: '2026-12-05T10:00:00.000Z',
  pricedIn: 0.2,
  reasons: ['hike is not priced'],
  ...over,
});

const view = (views: ThreadView[], independent = 3, over: Partial<NewsThreadViewRow> = {}): NewsThreadViewRow => ({
  id: 'v1',
  threadId: 't1',
  revision: 2,
  madeAt: new Date('2026-12-02T04:30:00.000Z'),
  trigger: 'member',
  model: 'claude-opus-5-5',
  backfilled: false,
  corroboration: { independent, sources: [], official: false, score: 0.8 },
  market: [],
  history: [],
  views,
  raw: null,
  firstDueAt: new Date('2026-12-05T10:00:00.000Z'),
  gradesComplete: false,
  ...over,
});

const status = (state: NewsKindState): NewsKindStatusRow => ({
  kind: 'rates',
  state,
  since: new Date(0),
  graded: 12,
  brier: 0.2,
  buckets: [],
  paperPnl: 0,
  ownerOkAt: null,
  note: null,
  stored: true,
});

const longBank: OpenExposure = { underlying: 'BANKNIFTY', direction: 'UP', symbol: 'BANKNIFTY30DEC2652000CE' };

describe('news thread wake — the stated conditions', () => {
  it('uses the brief values', () => {
    expect(NEWS_THREAD_WAKE_MIN_PROBABILITY).toBe(0.65);
    expect(NEWS_THREAD_WAKE_MIN_CORROBORATION).toBe(2);
    expect(NEWS_THREAD_WAKE_COOLDOWN_MS).toBe(30 * 60_000);
  });

  it('wakes for a promoted kind, corroboration ≥ 2, p ≥ 0.65 against an open position', () => {
    const m = wakeMatches(view([tv()]), 'paper', [longBank], NOW);
    expect(m).toEqual([{ view: tv(), exposures: [longBank] }]);
    expect(wakeMatches(view([tv()]), 'live', [longBank], NOW)).toHaveLength(1);
    expect(wakeMatches(view([tv({ probability: 0.65 })], 2), 'paper', [longBank], NOW)).toHaveLength(1);
  });

  it('never wakes for a context kind', () => {
    expect(wakeMatches(view([tv()]), 'context', [longBank], NOW)).toEqual([]);
  });

  it('never wakes under 2 independent sources', () => {
    expect(wakeMatches(view([tv()], 1), 'live', [longBank], NOW)).toEqual([]);
  });

  it('corroboration = official || nonDerivative ≥ 2 (a filing + its newspaper rewrite is one)', () => {
    const withCorr = (c: Record<string, unknown>) => {
      const v = view([tv()]);
      return { ...v, corroboration: { ...v.corroboration, ...c } } as NewsThreadViewRow;
    };
    expect(wakeMatches(withCorr({ independent: 2, nonDerivative: 1, official: false }), 'live', [longBank], NOW)).toEqual([]);
    expect(wakeMatches(withCorr({ independent: 1, nonDerivative: 1, official: true }), 'live', [longBank], NOW)).toHaveLength(1);
    expect(wakeMatches(withCorr({ independent: 3, nonDerivative: 2, official: false }), 'live', [longBank], NOW)).toHaveLength(1);
    expect(corroboratedEnough(null)).toBe(false);
    expect(corroboratedEnough({ independent: 2, sources: [], official: false, score: 0 })).toBe(true);
  });

  it('never wakes under p 0.65', () => {
    expect(wakeMatches(view([tv({ probability: 0.649 })]), 'live', [longBank], NOW)).toEqual([]);
  });

  it('never wakes when the view agrees with the position, or no position is on that underlying', () => {
    expect(wakeMatches(view([tv({ direction: 'UP' })]), 'live', [longBank], NOW)).toEqual([]);
    expect(wakeMatches(view([tv({ underlying: 'NIFTY' })]), 'live', [longBank], NOW)).toEqual([]);
    expect(wakeMatches(view([tv()]), 'live', [], NOW)).toEqual([]);
  });

  it('never wakes once the view horizon has passed', () => {
    expect(wakeMatches(view([tv({ horizonEnd: '2026-12-02T04:59:00.000Z' })]), 'live', [longBank], NOW)).toEqual([]);
  });

  it('maps an MCX mini position to its data underlying', () => {
    const goldm: OpenExposure = { underlying: 'GOLD', direction: 'UP', symbol: 'GOLDM05JAN27FUT' };
    expect(wakeMatches(view([tv({ underlying: 'GOLD' })]), 'paper', [goldm], NOW)).toHaveLength(1);
  });
});

describe('exposureOf (tracker → underlying direction)', () => {
  it('long CE / short PE / long future / holding are UP; long PE / short CE / short future are DOWN', () => {
    expect(exposureOf('BANKNIFTY30DEC2652000CE', 15)).toEqual({ underlying: 'BANKNIFTY', direction: 'UP', symbol: 'BANKNIFTY30DEC2652000CE' });
    expect(exposureOf('NIFTY02DEC2624500PE', -75)?.direction).toBe('UP');
    expect(exposureOf('NIFTY02DEC2624500PE', 75)?.direction).toBe('DOWN');
    expect(exposureOf('NIFTY02DEC2624500CE', -75)?.direction).toBe('DOWN');
    expect(exposureOf('GOLDM05JAN27FUT', 1)).toEqual({ underlying: 'GOLD', direction: 'UP', symbol: 'GOLDM05JAN27FUT' });
    expect(exposureOf('CRUDEOIL19DEC26FUT', -1)?.direction).toBe('DOWN');
    expect(exposureOf('RELIANCE-EQ', 10)).toEqual({ underlying: 'RELIANCE', direction: 'UP', symbol: 'RELIANCE-EQ' });
  });

  it('flat or unreadable → null', () => {
    expect(exposureOf('NIFTY02DEC2624500CE', 0)).toBeNull();
    expect(exposureOf('', 5)).toBeNull();
  });
});

function setup(opts: { mode?: 'off' | 'shadow' | 'on'; state?: NewsKindState; views?: ThreadView[]; exposures?: OpenExposure[] } = {}) {
  const t = thread();
  const v = view(opts.views ?? [tv()]);
  const repo = {
    openThreads: jest.fn(async () => [t]),
    latestView: jest.fn(async () => v),
    kindStatus: jest.fn(async () => status(opts.state ?? 'paper')),
  };
  const positions = { openExposures: jest.fn(async () => opts.exposures ?? [longBank]) };
  const events = { emit: jest.fn() };
  const svc = new NewsThreadWakeService(repo as never, opts.mode ?? 'on', positions, events as never);
  return { svc, repo, positions, events, t, v };
}

describe('NewsThreadWakeService.tick', () => {
  it('emits one NEWS_IMPACT_HIGH_EVENT-shaped event for a matching view', async () => {
    const { svc, events } = setup();
    const r = await svc.tick(NOW);
    expect(r).toEqual({ woke: 1, observed: 0 });
    expect(events.emit).toHaveBeenCalledTimes(1);
    const [name, evt] = events.emit.mock.calls[0] as [string, NewsImpactHighEvent];
    expect(name).toBe(NEWS_IMPACT_HIGH_EVENT);
    expect(evt).toEqual({
      clusterId: 'news-thread:t1:r2',
      impactId: 'v1',
      headline: 'RBI seen hiking repo by 25 bp',
      direction: 'BEAR',
      magnitude: 'MED',
      horizon: 'DAYS',
      oneLine: expect.stringContaining('p 0.70'),
      targets: ['BANKNIFTY'],
      analysedAt: NOW.toISOString(),
    });
    expect(evt.oneLine).toContain('3 independent sources');
    expect(evt.oneLine).toContain('rates (paper)');
  });

  it('cooldown: at most one wake per thread per 30 min', async () => {
    const { svc, events } = setup();
    await svc.tick(NOW);
    await svc.tick(new Date(NOW.getTime() + 29 * 60_000));
    expect(events.emit).toHaveBeenCalledTimes(1);
    await svc.tick(new Date(NOW.getTime() + 30 * 60_000));
    expect(events.emit).toHaveBeenCalledTimes(2);
  });

  it('does nothing for a context kind (no emit, no cooldown burned)', async () => {
    const { svc, events, repo } = setup({ state: 'context' });
    expect(await svc.tick(NOW)).toEqual({ woke: 0, observed: 0 });
    expect(events.emit).not.toHaveBeenCalled();
    expect(repo.kindStatus).toHaveBeenCalledWith('rates');
  });

  it('mode off: reads nothing, emits nothing', async () => {
    const { svc, events, repo, positions } = setup({ mode: 'off' });
    expect(await svc.tick(NOW)).toEqual({ woke: 0, observed: 0 });
    expect(repo.openThreads).not.toHaveBeenCalled();
    expect(positions.openExposures).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('mode shadow: logs the wake it would make, emits nothing', async () => {
    const { svc, events } = setup({ mode: 'shadow' });
    expect(await svc.tick(NOW)).toEqual({ woke: 0, observed: 1 });
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('no open positions: does not read threads', async () => {
    const { svc, repo, events } = setup({ exposures: [] });
    expect(await svc.tick(NOW)).toEqual({ woke: 0, observed: 0 });
    expect(repo.openThreads).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('targets carry both the view underlying and the position underlying names, deduped', async () => {
    const goldm: OpenExposure = { underlying: 'GOLD', direction: 'DOWN', symbol: 'GOLDM05JAN27FUT' };
    const { svc, events } = setup({ views: [tv({ underlying: 'GOLD', direction: 'UP', moveBand: 'LARGE' })], exposures: [goldm] });
    await svc.tick(NOW);
    const evt = events.emit.mock.calls[0][1] as NewsImpactHighEvent;
    expect(evt.targets).toEqual(['GOLD', 'GOLDM']);
    expect(evt.direction).toBe('BULL');
    expect(evt.magnitude).toBe('HIGH');
  });

  it('never throws: a failing reader ends the tick quietly', async () => {
    const { svc, positions, events } = setup();
    positions.openExposures.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.tick(NOW)).resolves.toEqual({ woke: 0, observed: 0 });
    expect(events.emit).not.toHaveBeenCalled();
  });
});
