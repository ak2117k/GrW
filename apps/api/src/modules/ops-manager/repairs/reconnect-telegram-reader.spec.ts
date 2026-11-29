import { buildRepairs } from './index';
import type { TelegramReconnector } from './reconnect-telegram-reader';
import type { RepairContext } from '../domain/ops.types';

const NOW = new Date('2026-11-29T10:00:00Z');
const ctx: RepairContext = { incidentId: 'i', contractId: 'c', numbers: {}, now: NOW };

function tg(states: string[], opts: { lastError?: string | null; listenable?: boolean; restart?: () => Promise<void> } = {}): TelegramReconnector & { restart: jest.Mock } {
  let i = 0;
  return {
    status: () => ({ state: states[Math.min(i, states.length - 1)], lastError: opts.lastError ?? null, lastMessageAt: null, channels: 8 }),
    restart: jest.fn(
      opts.restart ??
        (async () => {
          i++;
        }),
    ),
    hasListenableSession: jest.fn(async () => opts.listenable ?? true),
  };
}
const repairOf = (t: TelegramReconnector, last: Date | null = null, restartWaitMs?: number) =>
  buildRepairs({
    repo: { actionsToday: async () => 0, lastAction: async () => (last ? { id: 'a', incidentId: null, repairId: 'reconnect-telegram-reader', at: last, outcome: 'DONE' as const, detail: {} } : null) },
    telegram: t,
    restartWaitMs,
  }).find((r) => r.id === 'reconnect-telegram-reader')!;

describe('reconnect-telegram-reader', () => {
  it('backoff (not FLOOD_WAIT) → restarts; listening afterwards → DONE with before/after', async () => {
    const t = tg(['backoff', 'listening'], { lastError: 'connection lost' });
    const out = await repairOf(t).run(ctx);
    expect(t.restart).toHaveBeenCalledTimes(1);
    expect(out.outcome).toBe('DONE');
    expect(out.detail).toMatchObject({ before: { state: 'backoff' }, after: { state: 'listening' } });
  });

  it('idle WITH a listenable session → restarts', async () => {
    const t = tg(['idle', 'listening'], { listenable: true });
    expect((await repairOf(t).run(ctx)).outcome).toBe('DONE');
    expect(t.restart).toHaveBeenCalledTimes(1);
  });

  it('idle with NO listenable session → SKIPPED (owner action), no restart', async () => {
    const t = tg(['idle'], { listenable: false });
    const out = await repairOf(t).run(ctx);
    expect(out).toMatchObject({ outcome: 'SKIPPED', detail: { reason: 'idle with no listenable session (owner action)' } });
    expect(t.restart).not.toHaveBeenCalled();
  });

  it('backoff on a FLOOD_WAIT → SKIPPED, no restart', async () => {
    const t = tg(['backoff'], { lastError: 'FLOOD_WAIT' });
    const out = await repairOf(t).run(ctx);
    expect(out.outcome).toBe('SKIPPED');
    expect(out.detail.reason).toMatch(/FLOOD_WAIT/);
    expect(t.restart).not.toHaveBeenCalled();
  });

  it.each(['connecting', 'listening', 'revoked', 'off'])('state %s → SKIPPED with the reason, no restart', async (s) => {
    const t = tg([s]);
    const out = await repairOf(t).run(ctx);
    expect(out.outcome).toBe('SKIPPED');
    expect(typeof out.detail.reason).toBe('string');
    expect(t.restart).not.toHaveBeenCalled();
  });

  it('a restart slower than the bound → DONE pending restart-slow (left running, counted)', async () => {
    const t = tg(['backoff'], { restart: () => new Promise(() => undefined) });
    const out = await repairOf(t, null, 5).run(ctx);
    expect(out).toMatchObject({ outcome: 'DONE', detail: { reason: 'restart-slow', pending: true } });
  });

  it('slow restarts count: the 10-min cool-down and the 6/day cap apply to them', async () => {
    const rows: Array<{ repairId: string; at: Date; outcome: 'DONE' | 'FAILED' | 'SKIPPED' }> = [];
    const repo = {
      actionsToday: async (id: string) => rows.filter((r) => r.repairId === id && r.outcome !== 'SKIPPED').length,
      lastAction: async (id: string) => {
        const m = rows.filter((r) => r.repairId === id && r.outcome !== 'SKIPPED').sort((a, b) => b.at.getTime() - a.at.getTime())[0];
        return m ? { id: 'x', incidentId: null, detail: {}, ...m } : null;
      },
    };
    const t = tg(['backoff'], { restart: () => new Promise(() => undefined) });
    const r = buildRepairs({ repo, telegram: t, restartWaitMs: 5 }).find((x) => x.id === 'reconnect-telegram-reader')!;
    const runAt = async (min: number) => {
      const at = new Date(NOW.getTime() + min * 60_000);
      const out = await r.run({ ...ctx, now: at });
      rows.push({ repairId: String(out.detail.actionKey ?? r.id), at, outcome: out.outcome }); // what the loop records
      return out;
    };
    for (const m of [0, 11, 22]) expect((await runAt(m)).outcome).toBe('DONE'); // 3 slow restarts in a row
    const tooSoon = await runAt(25);
    expect(tooSoon.outcome).toBe('SKIPPED');
    expect(tooSoon.detail.reason).toMatch(/cooldown 10 min/);
    for (const m of [33, 44, 55]) expect((await runAt(m)).outcome).toBe('DONE');
    const capped = await runAt(70);
    expect(capped.outcome).toBe('SKIPPED');
    expect(capped.detail.reason).toMatch(/maxPerDay 6 reached \(6 today\)/);
    expect(t.restart).toHaveBeenCalledTimes(6);
  });

  it('10 min cool-down between restarts', async () => {
    const t = tg(['backoff']);
    const out = await repairOf(t, new Date(NOW.getTime() - 5 * 60_000)).run(ctx);
    expect(out.outcome).toBe('SKIPPED');
    expect(t.restart).not.toHaveBeenCalled();
  });

  it('still not listening after the restart → FAILED', async () => {
    expect((await repairOf(tg(['backoff', 'idle'])).run(ctx)).outcome).toBe('FAILED');
  });
});
