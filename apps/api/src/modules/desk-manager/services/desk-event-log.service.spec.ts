import { parseDeskManagerConfig } from '../desk-manager.config';
import type { DeskEvent } from '../domain/desk-events';
import { DeskEventLog } from './desk-event-log.service';

const T0 = new Date('2026-12-23T05:00:00Z'); // 10:30 IST
const min = (n: number) => new Date(T0.getTime() + n * 60_000);
const flush = () => new Promise((r) => setImmediate(r));

/** One table shared by several logs: a new log over the same table is a restart. */
function table() {
  const rows: DeskEvent[] = [];
  return {
    rows,
    insert: jest.fn(async (e: DeskEvent) => void rows.push({ ...e })),
    close: jest.fn(async (ids: string[], c: { at: Date; outcome: string; runId: string | null }) => {
      for (const r of rows) if (ids.includes(r.id)) Object.assign(r, { closedAt: c.at, outcome: c.outcome, runId: c.runId });
    }),
    since: jest.fn(async (_u: string, from: Date) => rows.filter((r) => r.at >= from).map((r) => ({ ...r }))),
  };
}
const make = (repo = table(), env: Record<string, string> = {}) => ({
  repo,
  log: new DeskEventLog(repo as never, parseDeskManagerConfig({ DESK_MANAGER: 'live', HUB_OWNER_USER_ID: 'owner', DESK_EVENTS: 'record', ...env })),
});

describe('DeskEventLog', () => {
  it('an event stays open until a run that finished has seen it', async () => {
    const { log, repo } = make();
    log.record('news_high', 'c1', { headline: 'x' }, T0);
    const seen = log.open(min(1));
    expect(seen).toMatchObject([{ kind: 'news_high', key: 'c1', what: { headline: 'x' } }]);
    log.record('sentinel_exit', 't1', {}, min(1)); // arrives while the run works
    log.seenBy('run1', seen.map((e) => e.id), min(2));
    expect(log.open(min(2)).map((e) => e.kind)).toEqual(['sentinel_exit']);
    await flush();
    expect(repo.rows[0]).toMatchObject({ outcome: 'seen', runId: 'run1' });
  });

  it('a restart brings back what no run has seen, and everything already recorded today', async () => {
    const a = make();
    a.log.record('news_high', 'c1', {}, T0);
    a.log.record('sentinel_exit', 't1', {}, T0);
    a.log.seenBy('run1', [a.log.open(T0)[0].id], T0);
    await flush();
    const b = make(a.repo);
    const today = await b.log.restore(min(3));
    expect(today.map((e) => e.kind)).toEqual(['news_high', 'sentinel_exit']);
    expect(b.log.open(min(3)).map((e) => e.kind)).toEqual(['sentinel_exit']);
  });

  it('an old event is marked old, not shown as new: an exit call after 15 minutes, news after an hour', async () => {
    const { log, repo } = make();
    log.record('sentinel_exit', 't1', {}, T0);
    log.record('news_high', 'c1', {}, T0);
    expect(log.open(min(16)).map((e) => e.kind)).toEqual(['news_high']);
    expect(log.open(min(61))).toEqual([]);
    await flush();
    expect(repo.rows.map((r) => r.outcome)).toEqual(['old', 'old']);
  });

  it("yesterday's events are not brought back", async () => {
    const a = make();
    a.log.record('news_high', 'c1', {}, new Date('2026-12-22T18:00:00Z')); // 23:30 IST the day before
    await flush();
    expect(await make(a.repo).log.restore(T0)).toEqual([]);
  });

  it('events that arrive while the restart is still loading are kept, once', async () => {
    const { log } = make();
    log.record('news_high', 'c1', {}, T0);
    await log.restore(T0);
    expect(log.open(T0)).toHaveLength(1);
  });

  it('a database failure never stops the desk: events still work from memory', async () => {
    const repo = table();
    repo.insert.mockRejectedValue(new Error('db down'));
    repo.since.mockRejectedValue(new Error('db down'));
    const { log } = make(repo);
    expect(await log.restore(T0)).toEqual([]);
    log.record('news_high', 'c1', {}, T0);
    await flush();
    expect(log.open(T0)).toHaveLength(1);
  });

  it('DESK_EVENTS unset = off: nothing is kept, stored or read', async () => {
    const { log, repo } = make(table(), { DESK_EVENTS: '' });
    log.record('news_high', 'c1', {}, T0);
    expect(await log.restore(T0)).toEqual([]);
    expect(log.open(T0)).toEqual([]);
    expect(repo.insert).not.toHaveBeenCalled();
    expect(repo.since).not.toHaveBeenCalled();
  });
});
