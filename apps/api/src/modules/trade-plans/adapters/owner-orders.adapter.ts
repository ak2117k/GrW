import { Inject, Injectable, Logger } from '@nestjs/common';
import { hasOpenOrderFor } from '../../sentinel-executor/domain/exit-order';
import { OwnerBrokerSessionProvider } from '../../sentinel-executor/services/owner-broker-session.provider';
import { answeredPositions } from '../../trade-tracker/services/trade-tracker.service';
import type { OwnerOrdersPort } from '../trade-plans.tokens';

type Sessions = Pick<OwnerBrokerSessionProvider, 'withOwnerSession'>;

/** One warning per (user, reason) per process at most every 10 min: a dead book read is logged, not spammed. */
const WARN_EVERY_MS = 10 * 60_000;

/**
 * Does the owner have a resting order on a contract? (spec §9a.1 owner-wins; M1 Task 17.)
 * Reads the owner's Angel order book over the owner's EXISTING feed session (never an ephemeral login: a second
 * Angel login on the same client code kills the feed). The SmartAPI SDK never rejects — a failed read resolves to
 * `{}` — so only an answered envelope (`answeredPositions`) counts:
 *  - answered, an order on the contract that is not complete / rejected / cancelled (unknown status = open) → true;
 *  - answered, none → false;
 *  - unanswered book, no session, any error, blank exchange/token → null ("could not tell"). Callers treat null as
 *    resting (ownerBlocks: MOVE_SL / ADD / RE_ENTER blocked); exits never consult this.
 * Any open order counts, the app's own included — fail closed (a working app order is also exposure in flight).
 */
@Injectable()
export class OwnerOrdersAdapter implements OwnerOrdersPort {
  private readonly logger = new Logger(OwnerOrdersAdapter.name);
  private readonly warnedAt = new Map<string, number>();

  constructor(@Inject(OwnerBrokerSessionProvider) private readonly sessions: OwnerBrokerSessionProvider | Sessions) {}

  async restingOn(userId: string, exchange: string, token: string): Promise<boolean | null> {
    const ex = String(exchange ?? '').trim();
    const tk = String(token ?? '').trim();
    if (!ex || !tk) return null;
    try {
      const rows = await this.sessions.withOwnerSession(userId, async (s) => answeredPositions(await s.getOrderBookEnvelope()));
      if (rows === null) {
        this.warn(userId, 'unanswered', `[trade-plans] owner order book unanswered for ${userId} — resting order unknown (blocks MOVE_SL/ADD/RE_ENTER)`);
        return null;
      }
      return hasOpenOrderFor(rows, ex, tk);
    } catch (err) {
      this.warn(userId, 'error', `[trade-plans] owner order book read failed for ${userId}: ${(err as Error)?.message ?? String(err)} — resting order unknown`);
      return null;
    }
  }

  private warn(userId: string, why: string, text: string): void {
    const key = `${userId}:${why}`;
    const now = Date.now();
    const last = this.warnedAt.get(key) ?? 0;
    if (now - last < WARN_EVERY_MS) return;
    this.warnedAt.set(key, now);
    this.logger.warn(text);
  }
}
