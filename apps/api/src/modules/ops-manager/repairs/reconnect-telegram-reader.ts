import type { RepairContext, RepairOutcome } from '../domain/ops.types';
import type { RepairSpec } from './index';

/** TelegramListenerService.status / restart (both already public). */
export interface TelegramReconnector {
  status(): { state: string; lastError: string | null; lastMessageAt: Date | null; channels: number };
  restart(): Promise<void>;
}

/**
 * `reconnect-telegram-reader`: any time, 6 a day, 10 min apart. Restarts the listener client from the stored
 * session. Not when the reader is off, nor when the session was revoked (only the owner can reconnect that).
 */
export function reconnectTelegramReaderSpec(deps: { telegram?: TelegramReconnector }): RepairSpec {
  return {
    id: 'reconnect-telegram-reader',
    window: 'always',
    maxPerDay: 6,
    cooldownMin: 10,
    async act(_ctx: RepairContext): Promise<RepairOutcome> {
      const t = deps.telegram;
      if (!t) return { outcome: 'SKIPPED', detail: { reason: 'telegram listener not wired' } };
      const before = t.status();
      if (before.state === 'off') return { outcome: 'SKIPPED', detail: { reason: 'TELEGRAM_READER=off', before } };
      if (before.state === 'revoked') return { outcome: 'SKIPPED', detail: { reason: 'session revoked: the owner must reconnect it in Settings', before } };
      await t.restart();
      const after = t.status();
      const ok = after.state === 'listening' || after.state === 'connecting';
      return { outcome: ok ? 'DONE' : 'FAILED', detail: { before, after } };
    },
  };
}
