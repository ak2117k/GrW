import type { EodRow, Rename, SwingStore } from '../domain/plan.types';
import { MemoryStore } from '../testing/memory-store';
import type { DayFile } from './nse-eod.client';
import { SwingPlanNightlyService } from './swing-plan-nightly.service';

const row = (symbol: string): EodRow => ({ symbol, o: 100, h: 100, l: 100, c: 100, avg: 100, v: 1000 });
const at = (ist: string) => new Date(`${ist}+05:30`);

/** Rolls back like a database: a failed transaction leaves the old contents. */
class MemoryRepo {
  store = new MemoryStore();
  failOn: string | null = null;
  async lastDay() { return this.store.lastDay(); }
  async report(day: string) { return this.store.report(day); }
  async inTransaction<T>(fn: (s: SwingStore) => Promise<T>): Promise<T> {
    const copy = new MemoryStore();
    Object.assign(copy, structuredClone({ ...this.store }));
    if (this.failOn) {
      const bad = this.failOn;
      const addDay = copy.addDay.bind(copy);
      copy.addDay = async (d) => { if (d.day === bad) throw new Error('crash'); return addDay(d); };
    }
    const out = await fn(copy);
    this.store = copy;
    return out;
  }
}

function setup(files: Record<string, DayFile | Error>, last: string | null = '20261211', mode = 'paper', allowed = true) {
  const sent: string[] = [];
  const repo = new MemoryRepo();
  if (last) repo.store.days.push({ day: last, above: 0, total: 0, signals: 0 });
  const asked: string[] = [];
  const nse = {
    dayFile: async (d: string) => {
      asked.push(d);
      const f = files[d] ?? { status: 'NOT_READY' as const };
      if (f instanceof Error) throw f;
      return f;
    },
    renames: async (): Promise<Rename[]> => [],
    shares: jest.fn(async () => new Map([['ABC', 7]])),
  };
  const live = { evening: jest.fn(async () => undefined), morning: jest.fn(async () => undefined), killSwitch: async () => ({ attempted: 0, sent: 0 }) };
  const job = new SwingPlanNightlyService(repo as never, nse as never, { SWING_PLAN: mode }, {
    send: async (_key, text) => { sent.push(text); return true; },
    entryAllowed: async () => allowed,
  }, live);
  return { repo, nse, asked, sent, job, live };
}
const ok = (...symbols: string[]): DayFile => ({ status: 'OK', rows: symbols.map(row) });

describe('SwingPlanNightlyService', () => {
  it('processes missed days oldest first and skips weekends', async () => {
    const { job, asked } = setup({ '20261214': ok('ABC'), '20261215': ok('ABC') });
    expect(await job.run(at('2026-12-15T19:00'))).toEqual({ processed: ['20261214', '20261215'] });
    expect(asked).toEqual(['20261214', '20261215']);
  });
  it('does nothing the second time on the same day', async () => {
    const { job, repo } = setup({ '20261214': ok('ABC') });
    await job.run(at('2026-12-14T19:00'));
    expect(await job.run(at('2026-12-14T19:30'))).toEqual({ processed: [] });
    expect(repo.store.series.get('ABC')?.bars).toBe(1);
  });
  it('passes over a holiday, when NSE serves the old file, and changes nothing for it', async () => {
    const { job, repo } = setup({ '20261214': { status: 'WRONG_DATE' }, '20261215': ok('ABC') });
    expect(await job.run(at('2026-12-15T19:00'))).toEqual({ processed: ['20261215'] });
    expect(repo.store.days.map((d) => d.day)).toEqual(['20261211', '20261215']);
  });
  it('stops at a failed download instead of skipping that day', async () => {
    const { job, repo } = setup({ '20261214': new Error('HTTP 503'), '20261215': ok('ABC') });
    await expect(job.run(at('2026-12-15T19:00'))).rejects.toThrow('503');
    expect(repo.store.days).toHaveLength(1);
  });
  it('saves nothing for a day that crashes, then completes it on the next run', async () => {
    const { job, repo } = setup({ '20261214': ok('ABC') });
    repo.failOn = '20261214';
    await expect(job.run(at('2026-12-14T19:00'))).rejects.toThrow('crash');
    expect(repo.store.series.size).toBe(0);
    repo.failOn = null;
    expect(await job.run(at('2026-12-14T19:30'))).toEqual({ processed: ['20261214'] });
  });
  it('reads share counts only on the first trading day of a month', async () => {
    const { job, repo, nse } = setup({ '20261130': ok('ABC'), '20261201': ok('ABC'), '20261202': ok('ABC') }, '20261127');
    await job.run(at('2026-12-02T19:00'));
    expect(nse.shares.mock.calls).toEqual([['20261201']]);
    expect(repo.store.series.get('ABC')?.shares).toBe(7);
  });
  it('carries on with the old share counts when the new ones cannot be read', async () => {
    const { job, nse } = setup({ '20261201': ok('ABC') }, '20261130');
    nse.shares.mockRejectedValue(new Error('no zip'));
    expect(await job.run(at('2026-12-01T19:00'))).toEqual({ processed: ['20261201'] });
  });
  it.each([['off'], ['']])('does nothing when SWING_PLAN is "%s"', async (mode) => {
    const { job, asked } = setup({ '20261214': ok('ABC') }, '20261211', mode);
    expect(await job.run(at('2026-12-14T19:00'))).toEqual({ processed: [] });
    expect(asked).toEqual([]);
  });
  it('does nothing until the starting data is loaded', async () => {
    const { job, asked } = setup({ '20261214': ok('ABC') }, null);
    expect(await job.run(at('2026-12-14T19:00'))).toEqual({ processed: [] });
    expect(asked).toEqual([]);
  });
  it('sends one message for each processed day', async () => {
    const { job, sent } = setup({ '20261214': ok('ABC'), '20261215': ok('ABC') });
    await job.run(at('2026-12-15T19:00'));
    expect(sent.map((t) => t.split('\n')[0])).toEqual(['SWING PLAN (PAPER) - 14 Dec 2026', 'SWING PLAN (PAPER) - 15 Dec 2026']);
  });
  it('hands the signals to real buying after the message', async () => {
    const { job, repo, sent, live } = setup({ '20261214': ok('ABC') });
    live.evening.mockImplementation(async () => { expect(sent).toHaveLength(1); });
    const now = at('2026-12-14T19:00');
    await job.run(now);
    expect(live.evening.mock.calls).toEqual([[(await repo.report('20261214')).signals, now]]);
  });
  it('offers no real buying while the kill switch is on', async () => {
    const { job, live } = setup({ '20261214': ok('ABC') }, '20261211', 'paper', false);
    await job.run(at('2026-12-14T19:00'));
    expect(live.evening).not.toHaveBeenCalled();
  });
  it('opens no paper trade while the kill switch is on', async () => {
    const { job, repo, sent } = setup({ '20261214': ok('ABC') }, '20261211', 'paper', false);
    await repo.store.addSignal({ day: '20261211', symbol: 'ABC', close: 100, result: 'BUY', settled: false });
    await job.run(at('2026-12-14T19:00'));
    expect(repo.store.trades).toEqual([]);
    expect(sent[0]).toContain('The kill switch is on. Do not buy.');
    expect(repo.store.signals[0]).toMatchObject({ result: 'NOT_TRADED', settled: true });
  });
  it('warns once late in the evening when a trading day has no file', async () => {
    const { job, sent } = setup({});
    await job.run(at('2026-12-14T22:30'));
    expect(sent).toEqual([]);
    await job.run(at('2026-12-14T23:00'));
    expect(sent).toEqual(['SWING PLAN (PAPER) - NSE has no price file for 14 Dec 2026 yet. The app will try again at 07:30.']);
  });
  it('also warns when the download fails', async () => {
    const { job, nse, sent } = setup({});
    nse.dayFile = async () => { throw new Error('NSE refused'); };
    await expect(job.run(at('2026-12-14T23:00'))).rejects.toThrow('NSE refused');
    expect(sent).toHaveLength(1);
  });
  it('does not warn on a holiday', async () => {
    const { job, sent } = setup({}, '20261224');
    await job.run(at('2026-12-25T23:00'));
    expect(sent).toEqual([]);
  });
});
