import type { RepairContext, RepairOutcome } from '../domain/ops.types';
import type { RepairSpec } from './index';
import { settleWithin } from './rerun-job';

/** TelegramListenerService.status / restart / hasListenableSession. */
export interface TelegramReconnector {
  status(): { state: string; lastError: string | null; lastMessageAt: Date | null; channels: number };
  restart(): Promise<void>;
  hasListenableSession(): Promise<boolean>;
}

/** A restart slower than this is left running and reported DONE pending 'restart-slow' (the loop keeps its heartbeat). */
export const TELEGRAM_RESTART_WAIT_MS = 30_000;

const FLOOD = /FLOOD/i;

/**
 * `reconnect-telegram-reader`: any time, 6 a day, 10 min apart. Restarts the listener client from the stored
 * session ONLY when it is `idle` with a listenable session, or in `backoff` for a reason other than FLOOD_WAIT
 * (Telegram asked us to wait; a restart would only extend it). `connecting` / `listening` are left alone, as are
 * `off` and `revoked` (only the owner can reconnect a revoked session).
 */
export function reconnectTelegramReaderSpec(deps: { telegram?: TelegramReconnector; restartWaitMs?: number }): RepairSpec {
  return {
    id: 'reconnect-telegram-reader',
    window: 'always',
    maxPerDay: 6,
    cooldownMin: 10,
    async act(_ctx: RepairContext): Promise<RepairOutcome> {
      const t = deps.telegram;
      if (!t) return { outcome: 'SKIPPED', detail: { reason: 'telegram listener not wired' } };
      const before = t.status();
      const skip = (reason: string): RepairOutcome => ({ outcome: 'SKIPPED', detail: { reason, before } });
      switch (before.state) {
        case 'off':
          return skip('TELEGRAM_READER=off');
        case 'revoked':
          return skip('session revoked: the owner must reconnect it in Settings');
        case 'connecting':
        case 'listening':
          return skip(`state ${before.state}: nothing to reconnect`);
        case 'idle':
          if (!(await t.hasListenableSession())) return skip('idle with no listenable session (owner action)');
          break;
        case 'backoff':
          if (before.lastError && FLOOD.test(before.lastError)) return skip(`backoff on ${before.lastError}: Telegram asked to wait`);
          break;
        default:
          return skip(`state ${before.state}: not a reconnectable state`);
      }
      const work = t.restart();
      void work.catch(() => undefined);
      const r = await settleWithin(work, deps.restartWaitMs ?? TELEGRAM_RESTART_WAIT_MS);
      // DONE + pending (still running): a slow restart counts toward maxPerDay / the cool-down (SKIPPED would not).
      if (r.pending) return { outcome: 'DONE', detail: { reason: 'restart-slow', before, pending: true } };
      const after = t.status();
      const ok = after.state === 'listening' || after.state === 'connecting';
      return { outcome: ok ? 'DONE' : 'FAILED', detail: { before, after } };
    },
  };
}
