import { buildRepairs } from './index';
import type { TelegramReconnector } from './reconnect-telegram-reader';
import type { RepairContext } from '../domain/ops.types';

const NOW = new Date('2026-11-29T10:00:00Z');
const ctx: RepairContext = { incidentId: 'i', contractId: 'c', numbers: {}, now: NOW };

function tg(states: string[]): TelegramReconnector & { restart: jest.Mock } {
  let i = 0;
  return {
    status: () => ({ state: states[Math.min(i, states.length - 1)], lastError: null, lastMessageAt: null, channels: 8 }),
    restart: jest.fn(async () => {
      i++;
    }),
  };
}
const repairOf = (t: TelegramReconnector, last: Date | null = null) =>
  buildRepairs({
    repo: { actionsToday: async () => 0, lastAction: async () => (last ? { id: 'a', incidentId: null, repairId: 'reconnect-telegram-reader', at: last, outcome: 'DONE' as const, detail: {} } : null) },
    telegram: t,
  }).find((r) => r.id === 'reconnect-telegram-reader')!;

describe('reconnect-telegram-reader', () => {
  it('restarts the listener; listening afterwards → DONE with before/after', async () => {
    const t = tg(['backoff', 'listening']);
    const out = await repairOf(t).run(ctx);
    expect(t.restart).toHaveBeenCalledTimes(1);
    expect(out.outcome).toBe('DONE');
    expect(out.detail).toMatchObject({ before: { state: 'backoff' }, after: { state: 'listening' } });
  });

  it('a revoked session or TELEGRAM_READER=off is not restarted (owner action / off)', async () => {
    for (const s of ['revoked', 'off']) {
      const t = tg([s]);
      const out = await repairOf(t).run(ctx);
      expect(out.outcome).toBe('SKIPPED');
      expect(t.restart).not.toHaveBeenCalled();
    }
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
