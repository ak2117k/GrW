import type { Prisma } from '@prisma/client';
import { NewsEngineRepository } from './news-engine.repository';

const row = (threadId: string, revision: number) => ({
  id: `v-${threadId}-${revision}`,
  threadId,
  revision,
  madeAt: new Date('2026-12-03T04:00:00Z'),
  trigger: 'member',
  model: 'm',
  backfilled: false,
  corroboration: { independent: 2, sources: [], official: false, score: 2 },
  market: [],
  history: [],
  views: [{ underlying: 'NIFTY', direction: 'UP', probability: 0.6, moveBand: 'SMALL', horizonEnd: '2026-12-04T10:00:00.000Z', pricedIn: 0, reasons: [] }],
  raw: null,
  firstDueAt: null,
  gradesComplete: false,
});

describe('NewsEngineRepository.latestViews (news engine Task 7 I6: one batched read)', () => {
  it('one DISTINCT ON (thread_id) query for every thread, keyed by thread id', async () => {
    const queryRaw = jest.fn(async (_q: Prisma.Sql) => [row('t1', 3), row('t2', 1)]);
    const repo = new NewsEngineRepository({ $queryRaw: queryRaw } as never);
    const out = await repo.latestViews(['t1', 't2', 't3', 't1']);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const q = queryRaw.mock.calls[0][0];
    expect(q.text).toMatch(/SELECT DISTINCT ON \(thread_id\)/);
    expect(q.text).toMatch(/ORDER BY thread_id, revision DESC/);
    expect(q.values).toEqual(['t1', 't2', 't3']);
    expect([...out.keys()]).toEqual(['t1', 't2']);
    expect(out.get('t1')).toMatchObject({ id: 'v-t1-3', revision: 3, threadId: 't1', backfilled: false });
    expect(out.get('t1')?.views[0].underlying).toBe('NIFTY');
  });

  it('no ids: no query', async () => {
    const queryRaw = jest.fn();
    expect((await new NewsEngineRepository({ $queryRaw: queryRaw } as never).latestViews([])).size).toBe(0);
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
