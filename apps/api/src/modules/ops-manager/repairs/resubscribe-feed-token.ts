import type { RepairContext, RepairOutcome } from '../domain/ops.types';
import type { RepairSpec } from './index';

/** MarketHubService.ensureSubscribed + the hub's stale-line list (status().candles.lines.stale). */
export interface FeedResubscriber {
  /** EXCHANGE:token of pinned lines whose exchange is open and whose newest bar is stale. */
  staleLines(): string[];
  /** 'RESUBSCRIBED' only when re-sent at the Angel session (UserFeedManager.resendToken, shared tokens too). */
  ensureSubscribed(ref: { exchange: string; token: string }): Promise<'RESUBSCRIBED' | 'NOT_LIVE' | 'NOT_SENT' | 'NOT_CONNECTED' | 'NO_HUB'>;
}

const KEY = /^[A-Z]{2,4}:[0-9]{1,12}$/;

/**
 * The tokens a red contract names, as EXCHANGE:token: `numbers.exchange` + `numbers.token`, else the comma list
 * `numbers.stale`, else the hub's own stale lines.
 */
export function feedTargets(numbers: RepairContext['numbers'], hub?: FeedResubscriber): string[] {
  const out: string[] = [];
  const add = (k: string) => {
    const key = k.trim().toUpperCase();
    if (KEY.test(key) && !out.includes(key)) out.push(key);
  };
  if (numbers.exchange != null && numbers.token != null) add(`${numbers.exchange}:${numbers.token}`);
  if (typeof numbers.stale === 'string') numbers.stale.split(',').forEach(add);
  if (out.length === 0 && hub) {
    try {
      hub.staleLines().forEach(add);
    } catch {
      // no hub status: no target
    }
  }
  return out;
}

/** `resubscribe-feed-token`: any time, 6 a day per token (`resubscribe-feed-token:<EXCHANGE:token>`). */
export function resubscribeFeedTokenSpec(deps: { hub?: FeedResubscriber }): RepairSpec {
  return {
    id: 'resubscribe-feed-token',
    window: 'always',
    maxPerDay: 6,
    cooldownMin: 0,
    targets: (ctx: RepairContext) => feedTargets(ctx.numbers, deps.hub),
    async act(_ctx: RepairContext, target: string | null): Promise<RepairOutcome> {
      if (!deps.hub) return { outcome: 'SKIPPED', detail: { reason: 'market hub not wired' } };
      if (!target) return { outcome: 'SKIPPED', detail: { reason: 'no token' } };
      // Never blip a healthy token: re-send only one the hub itself reports stale right now.
      let stale: string[];
      try {
        stale = deps.hub.staleLines().map((k) => k.trim().toUpperCase());
      } catch {
        stale = [];
      }
      if (!stale.includes(target)) return { outcome: 'SKIPPED', detail: { token: target, reason: 'token not stale in the hub: not re-sent' } };
      const [exchange, token] = target.split(':');
      const r = await deps.hub.ensureSubscribed({ exchange, token });
      // DONE only when the resend reached the Angel session; every other answer sent nothing.
      if (r === 'RESUBSCRIBED') return { outcome: 'DONE', detail: { token: target, result: r } };
      const reason =
        r === 'NO_HUB'
          ? 'market hub not running'
          : r === 'NOT_CONNECTED'
            ? 'not-connected — reconnect restore will resend'
            : r === 'NOT_SENT'
              ? 'nothing sent to Angel (no session / token not held)'
              : 'token holds no live slot';
      return { outcome: 'SKIPPED', detail: { token: target, result: r, reason } };
    },
  };
}
