import type { TransportMessage } from '../../ai-gateway/transport.types';
import type { StoredMarketEvent } from '../../news-events/types';
import type { ThreadArticle } from '../agent/thread-agent.service';
import {
  BACKFILL_DEFAULT_MAX_CALLS,
  BACKFILL_LIVE_GAP_MS,
  backfillAsOf,
  backfillSystemPrompt,
  parseBackfillArgs,
  planBackfillThreads,
  runBackfill,
  type BackfillArticle,
  type BackfillDeps,
  type BackfillOptions,
} from './backfill';

const ist = (s: string) => new Date(`${s}+05:30`);
const NOW = ist('2026-11-30T22:00:00');

const art = (id: string, title: string, at: string, p: Partial<BackfillArticle> = {}): BackfillArticle => ({
  id,
  title,
  summary: null,
  source: 'Economic Times',
  publishedAt: ist(at),
  clusterId: null,
  importance: 60,
  fromImpact: false,
  ...p,
});

describe('parseBackfillArgs', () => {
  it('defaults: DRY RUN, 150 calls, the two since dates, until = now − 72 h', () => {
    const o = parseBackfillArgs([], NOW) as BackfillOptions;
    expect(o.write).toBe(false);
    expect(o.maxCalls).toBe(BACKFILL_DEFAULT_MAX_CALLS);
    expect(o.maxCalls).toBe(150);
    expect(o.impactsSince).toEqual(ist('2026-10-24T00:00:00'));
    expect(o.readsSince).toEqual(ist('2026-11-23T00:00:00'));
    expect(o.until).toEqual(new Date(NOW.getTime() - BACKFILL_LIVE_GAP_MS));
    expect(o.model).toBe('claude-sonnet-5-5');
  });

  it('--write writes; --dry-run always wins; --until cannot reach into the live window; bad flags refused', () => {
    expect((parseBackfillArgs(['--write'], NOW) as BackfillOptions).write).toBe(true);
    expect((parseBackfillArgs(['--write', '--dry-run'], NOW) as BackfillOptions).write).toBe(false);
    expect((parseBackfillArgs(['--max-calls', '20'], NOW) as BackfillOptions).maxCalls).toBe(20);
    expect((parseBackfillArgs(['--until', NOW.toISOString()], NOW) as BackfillOptions).until).toEqual(new Date(NOW.getTime() - BACKFILL_LIVE_GAP_MS));
    expect(parseBackfillArgs(['--max-calls', 'lots'], NOW)).toHaveProperty('error');
    expect(parseBackfillArgs(['--prod'], NOW)).toHaveProperty('error');
    expect(parseBackfillArgs(['--impacts-since', '24/10'], NOW)).toHaveProperty('error');
  });
});

describe('planBackfillThreads', () => {
  it('one impact cluster = one thread; copies join by title similarity; importance < 40 outside impacts is left out', () => {
    const threads = planBackfillThreads([
      art('a1', 'RBI may hike repo rate by 25 bps in December policy', '2026-11-26T09:00:00', { clusterId: 'c1', fromImpact: true, importance: null }),
      art('a2', 'Bond yields jump as traders price in RBI move', '2026-11-26T11:00:00', { clusterId: 'c1', fromImpact: true }),
      art('a3', 'RBI may hike repo rate by 25 bps in December policy: economists', '2026-11-27T10:00:00', { importance: 70 }),
      art('a4', 'NSE bond futures volume update', '2026-11-27T12:00:00', { importance: 20 }),
      art('a5', 'Crude oil prices slide on OPEC supply worries', '2026-11-27T13:00:00', { importance: 55 }),
    ]);
    expect(threads.map((t) => t.articles.map((a) => a.id))).toEqual([['a1', 'a2', 'a3'], ['a5']]);
    expect(threads[0]).toMatchObject({ kind: 'rates', importance: 70, firstSeen: ist('2026-11-26T09:00:00'), lastSeen: ist('2026-11-27T10:00:00') });
    expect(threads[1].kind).toBe('commodity-supply');
  });
});

describe('runBackfill', () => {
  const MPC: StoredMarketEvent = { id: 'mpc', scope: 'market', kind: 'rbi_mpc', key: 'IN', title: 'RBI MPC decision', startsAt: ist('2026-12-04T10:00:00'), allDay: false, impact: 'high', source: 'rbi', sourceRef: null, fetchedAt: ist('2026-11-01T00:00:00') } as unknown as StoredMarketEvent;
  const articles = [
    art('a1', 'RBI may hike repo rate by 25 bps in December policy', '2026-11-26T09:00:00', { importance: 80 }),
    art('a2', 'RBI may hike repo rate by 25 bps in December policy: poll', '2026-11-27T09:00:00', { importance: 75 }),
    art('a3', 'Crude oil prices slide on OPEC supply worries', '2026-11-25T13:00:00', { importance: 55 }),
    art('a4', 'Gold rallies as Fed cut bets grow', '2026-11-24T13:00:00', { importance: 50 }),
    art('old', 'Already threaded story about RBI', '2026-11-24T10:00:00', { importance: 90 }),
  ];
  const story = (a: BackfillArticle): ThreadArticle => ({ id: a.id, title: a.title, summary: a.summary, source: a.source, publishedAt: a.publishedAt, instruments: [], indices: ['BANKNIFTY'], sectors: [], read: null });
  const reply = (text: string, stop = 'end_turn'): TransportMessage => ({ content: [{ type: 'text', text }], stop_reason: stop }) as unknown as TransportMessage;
  const good = (h: string) =>
    JSON.stringify({ importance: 72, summary: 'hike priced partly', views: [{ underlying: 'BANKNIFTY', direction: 'DOWN', probability: 0.64, moveBand: 'MEDIUM', horizonEnd: h, pricedIn: 0.3, reasons: ['two sources'] }] });

  function harness(replies: TransportMessage[]) {
    const created: { threads: unknown[]; members: unknown[]; views: Array<Record<string, unknown>> } = { threads: [], members: [], views: [] };
    const requests: Array<{ system: Array<{ text: string }>; messages: Array<{ content: string }> }> = [];
    const history = jest.fn(async () => []);
    const deps: BackfillDeps = {
      articles: jest.fn(async () => articles),
      threaded: jest.fn(async () => new Set(['old'])),
      events: jest.fn(async () => [MPC]),
      tradeable: jest.fn(async () => new Set(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'SENSEX', 'CRUDEOIL', 'GOLD'])),
      stories: jest.fn(async (ids: readonly string[]) => articles.filter((a) => ids.includes(a.id)).map(story)),
      sources: jest.fn(async () => []),
      market: jest.fn(async (u: string, _since: Date, asOf: Date) => ({ underlying: u, moveAtr: 0.2, trend15m: 'FLAT' as const, oiChangeNear: null, vix: null, asOf: asOf.toISOString(), missing: ['trend', 'oi', 'vix'] })),
      history,
      llm: {
        messages: {
          create: jest.fn(async (req: unknown) => {
            requests.push(req as never);
            return replies.shift() ?? reply('{}');
          }),
        },
      },
      repo: {
        createThread: jest.fn(async (t: unknown) => {
          created.threads.push(t);
          return { id: `t${created.threads.length}`, ...(t as object) } as never;
        }),
        addMember: jest.fn(async (m: unknown) => {
          created.members.push(m);
          return m as never;
        }),
        createView: jest.fn(async (v: unknown) => {
          created.views.push(v as Record<string, unknown>);
          return v as never;
        }),
      },
      log: () => undefined,
    };
    return { deps, created, requests, history };
  }

  const opts = (p: Partial<BackfillOptions> = {}): BackfillOptions => ({ ...(parseBackfillArgs([], NOW) as BackfillOptions), ...p });

  it('dry run (the default): reads and plans, makes NO AI call and writes nothing', async () => {
    const h = harness([]);
    const s = await runBackfill(h.deps, opts());
    expect(s).toMatchObject({ dryRun: true, articles: 4, skippedThreaded: 1, threads: 3, selected: 3, calls: 0, written: 0 });
    expect(h.deps.llm.messages.create).not.toHaveBeenCalled();
    expect(h.created).toEqual({ threads: [], members: [], views: [] });
  });

  it('write: CLOSED threads + one backfilled view each, made as of the last story, prompt carries the no-hindsight rule, capped spend', async () => {
    const h = harness([reply(good('2026-12-07T10:00:00.000Z')), reply(good('2026-12-01T10:00:00.000Z'))]);
    const s = await runBackfill(h.deps, opts({ write: true, maxCalls: 2 }));
    expect(s).toMatchObject({ dryRun: false, threads: 3, selected: 2, calls: 2, written: 2 });
    expect(h.deps.llm.messages.create).toHaveBeenCalledTimes(2);
    // The RBI thread goes first (importance 80), linked to the 4 Dec MPC; its view is as of just after 27 Nov 09:00.
    const asOf = backfillAsOf({ lastSeen: ist('2026-11-27T09:00:00') });
    expect(h.requests[0].system[0].text).toBe(backfillSystemPrompt(asOf));
    expect(h.requests[0].system[0].text).toContain(`Do not use knowledge of what happened after ${asOf.toISOString()}`);
    expect(h.requests[0].messages[0].content).toContain(`now ${asOf.toISOString()}`);
    expect(h.created.threads[0]).toMatchObject({ status: 'CLOSED', kind: 'rates', eventId: 'mpc', firstSeen: ist('2026-11-26T09:00:00'), lastSeen: ist('2026-11-27T09:00:00'), importance: 72 });
    expect(h.created.views[0]).toMatchObject({ threadId: 't1', backfilled: true, trigger: 'backfill', madeAt: asOf, model: 'claude-sonnet-5-5' });
    expect((h.created.views[0].views as Array<{ underlying: string }>)[0].underlying).toBe('BANKNIFTY');
    expect(h.created.members.filter((m) => (m as { threadId: string }).threadId === 't1')).toHaveLength(2);
    // History never sees anything decided after the view's own time.
    for (const call of h.history.mock.calls as unknown as Array<[string, string, string | null, Date]>) expect(call[3].getTime()).toBeLessThanOrEqual(asOf.getTime() + 2 * 86_400_000);
    expect((h.history.mock.calls[0] as unknown as [string, string, string | null, Date])[3]).toEqual(asOf);
    // The already-threaded article is never touched.
    expect(h.created.members.map((m) => (m as { articleId: string }).articleId)).not.toContain('old');
  });

  it('a cut-off or invalid reply writes nothing for that thread (no orphan thread rows) and still counts the call', async () => {
    const h = harness([reply(good('2026-12-07T10:00:00.000Z'), 'max_tokens'), reply('not json')]);
    const s = await runBackfill(h.deps, opts({ write: true, maxCalls: 2 }));
    expect(s).toMatchObject({ calls: 2, written: 0, rejected: 1, failed: 1 });
    expect(h.created).toEqual({ threads: [], members: [], views: [] });
  });

  it('--max-calls 0 makes no call even when writing', async () => {
    const h = harness([]);
    const s = await runBackfill(h.deps, opts({ write: true, maxCalls: 0 }));
    expect(s.calls).toBe(0);
    expect(h.deps.llm.messages.create).not.toHaveBeenCalled();
  });
});
