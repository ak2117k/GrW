import { HistoryService, rankHistory, type HistoryCandidate } from './history.service';

const T = (iso: string) => new Date(iso);

function cand(p: Partial<HistoryCandidate> & { threadId: string }): HistoryCandidate {
  return {
    kind: 'rates',
    underlying: 'BANKNIFTY',
    direction: 'UP',
    probability: 0.6,
    moveAtr: 0.8,
    hit: true,
    backfilled: false,
    eventKind: null,
    gradedAt: T('2026-11-20T10:00:00Z'),
    ...p,
  };
}

describe('rankHistory', () => {
  it('graded live-made views first, then backfilled ones (flagged); same event kind first; newest first', () => {
    const rows = [
      cand({ threadId: 'bf-new-same', backfilled: true, eventKind: 'rbi_mpc', gradedAt: T('2026-11-28T10:00:00Z') }),
      cand({ threadId: 'live-old-other', eventKind: 'fomc', gradedAt: T('2026-11-01T10:00:00Z') }),
      cand({ threadId: 'live-new-other', eventKind: null, gradedAt: T('2026-11-25T10:00:00Z') }),
      cand({ threadId: 'live-old-same', eventKind: 'rbi_mpc', gradedAt: T('2026-11-02T10:00:00Z') }),
      cand({ threadId: 'bf-old-other', backfilled: true, eventKind: null, gradedAt: T('2026-10-25T10:00:00Z') }),
      cand({ threadId: 'live-new-same', eventKind: 'rbi_mpc', gradedAt: T('2026-11-27T10:00:00Z') }),
    ];
    const out = rankHistory(rows, 'rbi_mpc', 8);
    expect(out.map((c) => c.threadId)).toEqual(['live-new-same', 'live-old-same', 'live-new-other', 'live-old-other', 'bf-new-same', 'bf-old-other']);
    expect(out.map((c) => c.backfilled)).toEqual([false, false, false, false, true, true]);
    expect(out[0]).toEqual({
      threadId: 'live-new-same',
      kind: 'rates',
      underlying: 'BANKNIFTY',
      direction: 'UP',
      probability: 0.6,
      moveAtr: 0.8,
      hit: true,
      backfilled: false,
      eventKind: 'rbi_mpc',
      gradedAt: '2026-11-27T10:00:00.000Z',
    });
  });

  it('limit cuts after ordering (a backfilled case never displaces a live one); one case per thread', () => {
    const rows = [
      cand({ threadId: 'bf', backfilled: true, gradedAt: T('2026-11-28T10:00:00Z') }),
      cand({ threadId: 'a', gradedAt: T('2026-11-10T10:00:00Z') }),
      cand({ threadId: 'a', gradedAt: T('2026-11-11T10:00:00Z'), probability: 0.7 }),
      cand({ threadId: 'b', gradedAt: T('2026-11-09T10:00:00Z') }),
    ];
    const out = rankHistory(rows, null, 2);
    expect(out.map((c) => c.threadId)).toEqual(['a', 'b']);
    expect(out[0].probability).toBe(0.7);
  });

  it('no event kind asked: no event-kind preference (pure recency within live / backfilled)', () => {
    const rows = [cand({ threadId: 'x', eventKind: 'fomc', gradedAt: T('2026-11-20T10:00:00Z') }), cand({ threadId: 'y', eventKind: null, gradedAt: T('2026-11-21T10:00:00Z') })];
    expect(rankHistory(rows, null, 8).map((c) => c.threadId)).toEqual(['y', 'x']);
  });

  it('drops malformed rows', () => {
    const rows = [cand({ threadId: 'ok' }), cand({ threadId: 'bad-dir', direction: 'SIDEWAYS' as any }), cand({ threadId: 'bad-p', probability: NaN }), cand({ threadId: '' })];
    expect(rankHistory(rows, null, 8).map((c) => c.threadId)).toEqual(['ok']);
  });
});

describe('HistoryService.similar', () => {
  const dbRow = (p: Record<string, unknown>) => ({
    thread_id: 't1',
    kind: 'rates',
    underlying: 'BANKNIFTY',
    direction: 'DOWN',
    probability: 0.65,
    move_atr: -1.2,
    direction_hit: null,
    backfilled: false,
    event_kind: 'rbi_mpc',
    graded_at: new Date('2026-11-20T10:00:00Z'),
    ...p,
  });

  it('reads graded views of the same kind + underlying and ranks them', async () => {
    const queryRaw = jest.fn(async () => [dbRow({ thread_id: 'bf', backfilled: true, graded_at: new Date('2026-11-28T10:00:00Z') }), dbRow({ thread_id: 'live' })]);
    const svc = new HistoryService({ $queryRaw: queryRaw } as any);
    const out = await svc.similar('rates', 'banknifty', 'rbi_mpc');
    expect(out.map((c) => [c.threadId, c.backfilled])).toEqual([
      ['live', false],
      ['bf', true],
    ]);
    expect(out[0]).toMatchObject({ direction: 'DOWN', probability: 0.65, moveAtr: -1.2, hit: null, kind: 'rates', underlying: 'BANKNIFTY' });
    const values = (queryRaw.mock.calls[0] as unknown[]).slice(1);
    expect(values).toEqual(expect.arrayContaining(['rates', 'BANKNIFTY']));
  });

  it('excludes the asking thread and only sees grades made before `before` (no outcome knowledge in a backfill)', async () => {
    const queryRaw = jest.fn(async () => []);
    const svc = new HistoryService({ $queryRaw: queryRaw } as any);
    const before = new Date('2026-11-01T00:00:00Z');
    await svc.similar('rates', 'NIFTY', null, 8, { excludeThreadId: 'me', before });
    const flat = JSON.stringify(queryRaw.mock.calls[0]);
    expect(flat).toContain('me');
    expect(flat).toContain(before.toISOString());
  });

  it('never throws: database error → [] ; unknown kind / bad limit → []', async () => {
    const svc = new HistoryService({ $queryRaw: jest.fn(async () => Promise.reject(new Error('down'))) } as any);
    await expect(svc.similar('rates', 'NIFTY', null)).resolves.toEqual([]);
    const q = jest.fn(async () => []);
    const svc2 = new HistoryService({ $queryRaw: q } as any);
    await expect(svc2.similar('nope' as any, 'NIFTY', null)).resolves.toEqual([]);
    await expect(svc2.similar('rates', 'NIFTY', null, 0)).resolves.toEqual([]);
    expect(q).not.toHaveBeenCalled();
  });
});

describe('HistoryService.similar — review round 1 (I2)', () => {
  it('one row per thread in SQL (DISTINCT ON thread, live first, newest), then order + limit in SQL — busy threads cannot crowd out others', async () => {
    const queryRaw = jest.fn(async () => []);
    const svc = new HistoryService({ $queryRaw: queryRaw } as any);
    await svc.similar('rates', 'NIFTY', 'rbi_mpc', 5);
    const [strings, ...values] = queryRaw.mock.calls[0] as unknown as [string[], ...unknown[]];
    const sql = strings.join('?').replace(/\s+/g, ' ');
    expect(sql).toMatch(/DISTINCT ON \(v\.thread_id\)/);
    expect(sql).toMatch(/ORDER BY v\.thread_id, g\.backfilled ASC, g\.graded_at DESC/);
    expect(sql).toMatch(/LIMIT \?$/);
    expect(values[values.length - 1]).toBe(5);
    expect(values).toContain('rbi_mpc');
  });
});
