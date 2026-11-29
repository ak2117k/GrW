import { NEWS_IMPACT_HIGH_EVENT, type NewsImpactHighEvent } from '../../news-impact/news-impact.ports';
import type { NewsKindState, NewsKindStatusRow, NewsThreadRow, NewsThreadViewRow, ThreadView } from '../domain/news-engine.types';
import {
  corroboratedEnough,
  exposureOf,
  NEWS_THREAD_WAKE_COOLDOWN_MS,
  NEWS_THREAD_WAKE_MIN_CORROBORATION,
  NEWS_THREAD_WAKE_MIN_PROBABILITY,
  NEWS_THREAD_WAKE_REEMIT_DELTA,
  NewsThreadWakeService,
  TrackerExposureReader,
  wakeMatches,
  type OpenExposure,
} from './news-thread-wake';

const NOW = new Date('2026-12-02T05:00:00.000Z'); // 10:30 IST
const MIN = 60_000;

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
    expect(NEWS_THREAD_WAKE_COOLDOWN_MS).toBe(30 * MIN);
    expect(NEWS_THREAD_WAKE_REEMIT_DELTA).toBe(0.05);
  });

  it('wakes for a live kind, corroboration ≥ 2, p ≥ 0.65 against an open position', () => {
    expect(wakeMatches(view([tv()]), 'live', [longBank], NOW)).toEqual([{ view: tv(), exposures: [longBank] }]);
    expect(wakeMatches(view([tv({ probability: 0.65 })], 2), 'live', [longBank], NOW)).toHaveLength(1);
  });

  it('ruling: a paper kind never wakes a live position; nor does a context kind', () => {
    expect(wakeMatches(view([tv()]), 'paper', [longBank], NOW)).toEqual([]);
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
    expect(wakeMatches(view([tv({ underlying: 'GOLD' })]), 'live', [goldm], NOW)).toHaveLength(1);
  });
});

describe('exposureOf (leg → underlying direction)', () => {
  it('SENSEX weekly option symbols (no DDMMMYY) read CE/PE from the trailing suffix', () => {
    expect(exposureOf('SENSEX26N0574500CE', 20)).toEqual({ underlying: 'SENSEX', direction: 'UP', symbol: 'SENSEX26N0574500CE' });
    expect(exposureOf('SENSEX26N0574500CE', -20)?.direction).toBe('DOWN');
    expect(exposureOf('SENSEX2610298000CE', 20)).toEqual({ underlying: 'SENSEX', direction: 'UP', symbol: 'SENSEX2610298000CE' });
    expect(exposureOf('SENSEX2610298000PE', 20)?.direction).toBe('DOWN');
  });

  it('BANKEX weekly PE: long is DOWN, short is UP', () => {
    expect(exposureOf('BANKEX2610362000PE', 15)).toEqual({ underlying: 'BANKEX', direction: 'DOWN', symbol: 'BANKEX2610362000PE' });
    expect(exposureOf('BANKEX2610362000PE', -15)?.direction).toBe('UP');
  });

  it('NIFTY monthly options and short legs', () => {
    expect(exposureOf('NIFTY30DEC2624500CE', 75)?.direction).toBe('UP');
    expect(exposureOf('NIFTY30DEC2624500CE', -75)?.direction).toBe('DOWN');
    expect(exposureOf('NIFTY30DEC2624500PE', 75)?.direction).toBe('DOWN');
    expect(exposureOf('NIFTY30DEC2624500PE', -75)?.direction).toBe('UP');
    expect(exposureOf('NIFTY30DEC2624500PE', -75)?.underlying).toBe('NIFTY');
  });

  it('MCX futures (minis map to the parent); long UP, short DOWN', () => {
    expect(exposureOf('GOLDM05JAN27FUT', 1)).toEqual({ underlying: 'GOLD', direction: 'UP', symbol: 'GOLDM05JAN27FUT' });
    expect(exposureOf('CRUDEOIL19DEC26FUT', -1)?.direction).toBe('DOWN');
  });

  it('the resolved contract wins over the symbol', () => {
    expect(exposureOf('SENSEX26N0574500CE', 20, { name: 'SENSEX', optionType: 'CE' })?.direction).toBe('UP');
    // A token resolving to a PE flips a misleading symbol.
    expect(exposureOf('ODDSYMBOL', 20, { name: 'BANKEX', optionType: 'PE' })).toEqual({ underlying: 'BANKEX', direction: 'DOWN', symbol: 'ODDSYMBOL' });
    expect(exposureOf('GOLDM05JAN27FUT', -1, { name: 'GOLDM', optionType: null })).toEqual({ underlying: 'GOLD', direction: 'DOWN', symbol: 'GOLDM05JAN27FUT' });
  });

  it('a symbol ending CE/PE that cannot be read as an option is skipped, never treated as a future', () => {
    expect(exposureOf('WEIRDCE', 10)).toBeNull();
    expect(exposureOf('ABCPE', -10)).toBeNull();
  });

  it('flat or unreadable → null', () => {
    expect(exposureOf('NIFTY30DEC2624500CE', 0)).toBeNull();
    expect(exposureOf('', 5)).toBeNull();
  });
});

describe('TrackerExposureReader', () => {
  it('reads OPEN POSITION trackers only and resolves each leg token → contract', async () => {
    const prisma = {
      tradeTracker: {
        findMany: jest.fn(async () => [
          { symbol: 'SENSEX26N0574500CE', qty: -20, exchange: 'BFO', token: '111' },
          { symbol: 'MYSTERY', qty: 15, exchange: 'BFO', token: '222' },
        ]),
      },
      instrument: {
        findMany: jest.fn(async () => [
          { id: 'i1', symbol: 'SENSEX26N0574500CE', name: 'SENSEX', exchange: 'BFO', token: '111', lotSize: 20, tickSize: 0.05, expiry: new Date('2026-12-05T00:00:00.000Z'), strike: 74500, optionType: 'CE', isActive: true, createdAt: new Date(0), updatedAt: new Date(0) },
          { id: 'i2', symbol: 'BANKEX2610362000PE', name: 'BANKEX', exchange: 'BFO', token: '222', lotSize: 15, tickSize: 0.05, expiry: new Date('2026-12-05T00:00:00.000Z'), strike: 62000, optionType: 'PE', isActive: true, createdAt: new Date(0), updatedAt: new Date(0) },
        ]),
      },
    };
    const out = await new TrackerExposureReader(prisma as never).openExposures();
    expect(prisma.tradeTracker.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'OPEN', kind: 'POSITION' } }));
    expect(out).toEqual([
      { underlying: 'SENSEX', direction: 'DOWN', symbol: 'SENSEX26N0574500CE' },
      { underlying: 'BANKEX', direction: 'DOWN', symbol: 'MYSTERY' },
    ]);
  });
});

/** Boot tick (seeds state) happens here with no threads open, so the tests below start from an empty, booted service. */
const BOOT = new Date(NOW.getTime() - MIN);

async function setup(opts: { mode?: 'off' | 'shadow' | 'on'; state?: NewsKindState; views?: ThreadView[]; exposures?: OpenExposure[]; noEmitter?: boolean } = {}) {
  const t = thread();
  const cur = { v: view(opts.views ?? [tv()]), threads: [] as NewsThreadRow[] };
  const repo = {
    openThreads: jest.fn(async () => cur.threads),
    latestView: jest.fn(async (id: string) => (id === 't1' ? cur.v : null)),
    kindStatus: jest.fn(async () => status(opts.state ?? 'live')),
  };
  const positions = { openExposures: jest.fn(async () => opts.exposures ?? [longBank]) };
  const events = { emit: jest.fn() };
  const svc = new NewsThreadWakeService(repo as never, opts.mode ?? 'on', positions, opts.noEmitter ? undefined : (events as never));
  await svc.tick(BOOT);
  cur.threads = [t];
  repo.openThreads.mockClear();
  repo.kindStatus.mockClear();
  positions.openExposures.mockClear();
  const setView = (views: ThreadView[], revision = 3, madeAt?: Date) => {
    cur.v = view(views, 3, { id: `v${revision}`, revision, ...(madeAt ? { madeAt } : {}) });
  };
  return { svc, repo, positions, events, t, setView, cur };
}

describe('NewsThreadWakeService — restart (ruling I-A)', () => {
  function bootWith(n: number) {
    const threads = Array.from({ length: n }, (_, i) => thread({ id: `t${i + 1}` }));
    const repo = {
      openThreads: jest.fn(async () => threads),
      latestView: jest.fn(async (id: string): Promise<NewsThreadViewRow> => ({ ...view([tv()]), id: `v-${id}`, threadId: id })),
      kindStatus: jest.fn(async () => status('live')),
    };
    const events = { emit: jest.fn() };
    const svc = new NewsThreadWakeService(repo as never, 'on', { openExposures: async () => [longBank] }, events as never);
    return { svc, repo, events, threads };
  }

  it('boot with 3 standing qualifying views → 0 emits, then and on later ticks', async () => {
    const { svc, events } = bootWith(3);
    expect(await svc.tick(NOW)).toEqual({ woke: 0, observed: 0 });
    await svc.tick(new Date(NOW.getTime() + 40 * MIN));
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('a same-probability revision made after boot does NOT emit (seeded = emitted; e.g. the pre-session rerun)', async () => {
    const { svc, events, repo } = bootWith(3);
    await svc.tick(NOW);
    const later = new Date(NOW.getTime() + 5 * MIN);
    repo.latestView.mockImplementation(async (id: string) =>
      id === 't2' ? { ...view([tv({ probability: 0.72 })]), id: 'v-t2-r3', threadId: 't2', revision: 3, madeAt: later } : { ...view([tv()]), id: `v-${id}`, threadId: id },
    );
    await svc.tick(new Date(NOW.getTime() + 6 * MIN));
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('a revision made after boot with Δp ≥ 0.05 or a flip emits, only for that thread', async () => {
    const short: OpenExposure = { underlying: 'BANKNIFTY', direction: 'DOWN', symbol: 'BANKNIFTY30DEC2652000PE' };
    const threads = [thread({ id: 't1' }), thread({ id: 't2' }), thread({ id: 't3' })];
    const later = new Date(NOW.getTime() + 5 * MIN);
    const base = (id: string): NewsThreadViewRow => ({ ...view([tv()]), id: `v-${id}`, threadId: id });
    const repo = {
      openThreads: jest.fn(async () => threads),
      latestView: jest.fn(async (id: string) => base(id)),
      kindStatus: jest.fn(async () => status('live')),
    };
    const events = { emit: jest.fn() };
    const svc = new NewsThreadWakeService(repo as never, 'on', { openExposures: async () => [longBank, short] }, events as never);
    await svc.tick(NOW);
    repo.latestView.mockImplementation(async (id: string) =>
      id === 't2'
        ? { ...base(id), revision: 3, madeAt: later, views: [tv({ probability: 0.75 })] }
        : id === 't3'
          ? { ...base(id), revision: 3, madeAt: later, views: [tv({ direction: 'UP' })] }
          : base(id),
    );
    await svc.tick(new Date(NOW.getTime() + 6 * MIN));
    expect(events.emit.mock.calls.map((c) => (c[1] as NewsImpactHighEvent).clusterId)).toEqual([
      'news-thread:t2:BANKNIFTY:DOWN',
      'news-thread:t3:BANKNIFTY:UP',
    ]);
  });

  it('a seeded call whose probability moves ≥ 0.05 emits', async () => {
    const { svc, events, repo } = bootWith(1);
    await svc.tick(NOW);
    repo.latestView.mockResolvedValue({ ...view([tv({ probability: 0.76 })]), id: 'v-t1', threadId: 't1' });
    await svc.tick(new Date(NOW.getTime() + 5 * MIN));
    expect(events.emit).toHaveBeenCalledTimes(1);
  });

  it('a failed first tick does not count as the seed', async () => {
    const { svc, events } = bootWith(1);
    const positions = (svc as unknown as { positions: { openExposures: () => Promise<OpenExposure[]> } }).positions;
    const orig = positions.openExposures;
    positions.openExposures = async () => {
      throw new Error('db down');
    };
    await svc.tick(NOW);
    positions.openExposures = orig;
    await svc.tick(new Date(NOW.getTime() + MIN));
    expect(events.emit).not.toHaveBeenCalled();
  });
});

describe('NewsThreadWakeService — state keys and pruning', () => {
  it('lastCall is keyed per direction: a flip emits; flipping back at the same p does not', async () => {
    const short: OpenExposure = { underlying: 'BANKNIFTY', direction: 'DOWN', symbol: 'BANKNIFTY30DEC2652000CE' };
    const { svc, events, setView } = await setup({ exposures: [longBank, short] });
    await svc.tick(NOW);
    setView([tv({ direction: 'UP' })], 3);
    await svc.tick(new Date(NOW.getTime() + 31 * MIN));
    setView([tv({ direction: 'DOWN' })], 4);
    await svc.tick(new Date(NOW.getTime() + 62 * MIN));
    expect(events.emit.mock.calls.map((c) => (c[1] as NewsImpactHighEvent).clusterId)).toEqual([
      'news-thread:t1:BANKNIFTY:DOWN',
      'news-thread:t1:BANKNIFTY:UP',
    ]);
  });

  it('state for a thread not seen for 24 h is pruned', async () => {
    const { svc, events, cur } = await setup();
    await svc.tick(NOW);
    expect(events.emit).toHaveBeenCalledTimes(1);
    cur.threads = [];
    await svc.tick(new Date(NOW.getTime() + 25 * 60 * MIN));
    const st = svc as unknown as { lastCall: Map<string, unknown>; lastWake: Map<string, number> };
    expect(st.lastCall.size).toBe(0);
    expect(st.lastWake.size).toBe(0);
  });
});

describe('NewsThreadWakeService.tick', () => {
  it('emits one NEWS_IMPACT_HIGH_EVENT-shaped event keyed on (thread, underlying, direction), stating the view only', async () => {
    const { svc, events } = await setup();
    const r = await svc.tick(NOW);
    expect(r).toEqual({ woke: 1, observed: 0 });
    expect(events.emit).toHaveBeenCalledTimes(1);
    const [name, evt] = events.emit.mock.calls[0] as [string, NewsImpactHighEvent];
    expect(name).toBe(NEWS_IMPACT_HIGH_EVENT);
    expect(evt).toEqual({
      clusterId: 'news-thread:t1:BANKNIFTY:DOWN',
      impactId: 'v1',
      headline: 'RBI seen hiking repo by 25 bp',
      direction: 'BEAR',
      magnitude: 'MED',
      horizon: 'DAYS',
      oneLine: 'BANKNIFTY DOWN p 0.70 until 2026-12-05T10:00:00.000Z — rates news thread',
      targets: ['BANKNIFTY'],
      analysedAt: NOW.toISOString(),
    });
    expect(evt.oneLine).not.toMatch(/position/i);
  });

  it('a new revision with the same call does not re-emit, even after the cooldown', async () => {
    const { svc, events, setView } = await setup();
    await svc.tick(NOW);
    setView([tv({ probability: 0.72 })]);
    await svc.tick(new Date(NOW.getTime() + 60 * MIN));
    expect(events.emit).toHaveBeenCalledTimes(1);
  });

  it('re-emits when the probability moves ≥ 0.05 (after the 30 min cooldown), same id', async () => {
    const { svc, events, setView } = await setup();
    await svc.tick(NOW);
    setView([tv({ probability: 0.75 })]);
    await svc.tick(new Date(NOW.getTime() + 29 * MIN));
    expect(events.emit).toHaveBeenCalledTimes(1);
    await svc.tick(new Date(NOW.getTime() + 30 * MIN));
    expect(events.emit).toHaveBeenCalledTimes(2);
    expect((events.emit.mock.calls[1][1] as NewsImpactHighEvent).clusterId).toBe('news-thread:t1:BANKNIFTY:DOWN');
  });

  it('a direction flip emits under the new id', async () => {
    const short: OpenExposure = { underlying: 'BANKNIFTY', direction: 'DOWN', symbol: 'BANKNIFTY30DEC2652000CE' };
    const { svc, events, setView } = await setup({ exposures: [longBank, short] });
    await svc.tick(NOW);
    setView([tv({ direction: 'UP', probability: 0.7 })]);
    await svc.tick(new Date(NOW.getTime() + 31 * MIN));
    expect(events.emit).toHaveBeenCalledTimes(2);
    expect((events.emit.mock.calls[1][1] as NewsImpactHighEvent).clusterId).toBe('news-thread:t1:BANKNIFTY:UP');
  });

  it('paper and context kinds never emit (no cooldown burned)', async () => {
    for (const state of ['paper', 'context'] as const) {
      const { svc, events, repo } = await setup({ state });
      expect(await svc.tick(NOW)).toEqual({ woke: 0, observed: 0 });
      expect(events.emit).not.toHaveBeenCalled();
      expect(repo.kindStatus).toHaveBeenCalledWith('rates');
    }
  });

  it('mode off: reads nothing, emits nothing', async () => {
    const { svc, events, repo, positions } = await setup({ mode: 'off' });
    expect(await svc.tick(NOW)).toEqual({ woke: 0, observed: 0 });
    expect(repo.openThreads).not.toHaveBeenCalled();
    expect(positions.openExposures).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('mode shadow: logs the wake it would make, emits nothing', async () => {
    const { svc, events } = await setup({ mode: 'shadow' });
    expect(await svc.tick(NOW)).toEqual({ woke: 0, observed: 1 });
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('mode on without an event emitter: warns, does not throw', async () => {
    const { svc } = await setup({ noEmitter: true });
    const warn = jest.spyOn((svc as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    await expect(svc.tick(NOW)).resolves.toEqual({ woke: 0, observed: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no event emitter'));
  });

  it('no open positions: does not read threads', async () => {
    const { svc, repo, events } = await setup({ exposures: [] });
    expect(await svc.tick(NOW)).toEqual({ woke: 0, observed: 0 });
    expect(repo.openThreads).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('targets use the data underlying (e.underlying), not the contract name', async () => {
    const goldm: OpenExposure = { underlying: 'GOLD', direction: 'DOWN', symbol: 'GOLDM05JAN27FUT' };
    const { svc, events } = await setup({ views: [tv({ underlying: 'GOLD', direction: 'UP', moveBand: 'LARGE' })], exposures: [goldm] });
    await svc.tick(NOW);
    const evt = events.emit.mock.calls[0][1] as NewsImpactHighEvent;
    expect(evt.targets).toEqual(['GOLD']);
    expect(evt.direction).toBe('BULL');
    expect(evt.magnitude).toBe('HIGH');
  });

  it('never throws: a failing reader ends the tick quietly', async () => {
    const { svc, positions, events } = await setup();
    positions.openExposures.mockRejectedValueOnce(new Error('db down'));
    await expect(svc.tick(NOW)).resolves.toEqual({ woke: 0, observed: 0 });
    expect(events.emit).not.toHaveBeenCalled();
  });
});
