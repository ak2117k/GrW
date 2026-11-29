import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { retentionCutoff, retentionDaysFromEnv } from '../../../common/utils/retention';
import { SentinelCycleService, type CycleReport } from './sentinel-cycle.service';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { SENTINEL_BLIND_ALERT_MS } from './blind-watch';
import { isExchangeOpen } from '../market-sessions';
import type { SessionClock } from '../../market-hub/session-clock';
import { isAnyHeldVenueOpen, isAnyVenueOpen, makeSentinelClock } from '../overnight/overnight-calendar';
import type { TrackerWakePort } from '../../exit-authority/exit-authority.tokens';
import { TRACKER_WAKE_MIN_GAP_MS } from '../../exit-authority/domain/timings';

/**
 * THE TICK CADENCE. Every-30-seconds, weekdays, 09:15–15:29 IST.
 *
 * It is a deliberate choice and not the smallest number that would work, so
 * here is what it is bounded by on each side.
 *
 * FASTER IS NOT BETTER. The tick rate is NOT the rate the agent is called: the
 * tripwires gate that, and their inputs mostly do not move faster than this
 * anyway. `OI_CAPTURE_INTERVAL_MS` is 60s, so wall readings are reused across
 * two ticks either way. `HEARTBEAT_INTERVAL_MS` is 15 minutes. What a faster
 * poll would actually multiply is the per-tick floor cost — one Prisma read and
 * a level-book lookup per watched position — and, when a sensor is genuinely
 * held down, the number of agent calls before the backoff engages.
 *
 * SLOWER IS NOT SAFER. 30s is the worst-case latency between a support breaking
 * and the sentinel noticing. Stage 0 is measuring judgement quality, and a
 * verdict that is right but arrives two minutes after the level broke is not
 * the same verdict.
 *
 * 30s also lines up with `AGENT_RETRY_BASE_MS`: the first retry after a single
 * bad reply lands on the very next tick rather than idling until the one after.
 *
 * Session-bounded on purpose. Nothing moves out of hours, so an all-day poll
 * would spend the floor cost 24/7 to observe frozen prices. The last tick
 * before 15:30 is the one that matters, and the range ends at 15:29 so it fires.
 */
export const SENTINEL_TICK_CRON = '*/30 * * * * *';

/**
 * How long an `OiWallSnapshot` row is kept.
 *
 * The table had NO retention and NO cleanup anywhere, which for a
 * per-symbol-per-expiry capture running every minute of every session is
 * unbounded growth on a free-tier Postgres. It is kept at all because the shift
 * sensor's `prev` is the last STORED row and because Task 13's replay reads the
 * series — but neither needs history beyond a couple of expiry cycles.
 *
 * 45 days covered two monthly rollovers. `daily-housekeeping` does NOT exist in
 * this repo despite CLAUDE.md §4 listing it, so the cron lives here; when that
 * queue is built, this method is what moves into it.
 *
 * OWNER DECISION 2026-10-21: keep all market / analysis data until the models
 * and the agent are trained, so the retention is now
 * `OI_WALL_SNAPSHOT_RETENTION_DAYS` and unset / 0 (the default) keeps every
 * row. Set it to e.g. 45 to restore the old bound.
 */
export function oiWallSnapshotRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  return retentionDaysFromEnv(env.OI_WALL_SNAPSHOT_RETENTION_DAYS);
}

/** Nightly, well after the session and before the pre-market crons. */
export const OI_SNAPSHOT_CLEANUP_CRON = '0 30 2 * * *';

/**
 * Env flag. DEFAULT OFF, deliberately.
 *
 * Every tick of this loop can spend real money — the thesis inference and the
 * verdict both call the Anthropic API — and this code has never run against a
 * live account. A paid polling loop that switches itself on the first time it is
 * deployed is not a safe default, so enabling it is an explicit act. It is
 * config rather than code so turning it on needs no deploy.
 */
export const SENTINEL_ENABLED_KEY = 'SENTINEL_SHADOW_ENABLED';

/**
 * Weekday, and inside the EQUITY session. NSE holidays are NOT modelled.
 *
 * KEPT AND DEPRECATED FOR CALLERS THAT MEAN "is the equity market open" — it is
 * no longer what gates the tick. The runner now asks per user whether any
 * exchange THEY hold is trading, because 15:30 is the NSE close and MCX runs
 * until 23:30: gating everything on the equity window left every commodity
 * position unwatched for eight hours of its own trading day, silently. See
 * `market-sessions.ts`.
 */
export function isWithinSession(now: Date = new Date()): boolean {
  return isExchangeOpen('NSE', now);
}

/**
 * Drives {@link SentinelCycleService} on a clock, and owns the three things a
 * scheduler owns that the cycle deliberately does not.
 */
@Injectable()
export class SentinelRunnerService implements TrackerWakePort {
  private readonly logger = new Logger(SentinelRunnerService.name);

  /**
   * Users with a cycle in flight.
   *
   * `SentinelCycleService` keeps its carry-over in a single `this.state` map
   * keyed by trackerId — the green-floor latch, the thesis cooldown, the agent
   * backoff deadline and the OI capture window all live there. Two concurrent
   * runs for one user read and write those entries interleaved: both would pass
   * the same `agentRetryAt` gate, both would call `judge` on the same packet,
   * and both would write a verdict row — doubling the API spend and putting two
   * verdicts at the same instant into the record Task 13 scores. The OI capture
   * is worse: both would miss the same cache window and write two snapshot rows,
   * so the second run's `prev` is the first run's `now` and the shift sensor
   * compares a reading against itself.
   *
   * WHAT THE GUARD NOW SPANS: THE SENSOR PASS ONLY. It used to span the whole
   * cycle, judgements included, and judgements were awaited one by one inside
   * it — so under `SENTINEL_JUDGE=cli`, where one `claude` CLI call takes
   * minutes, a single user's cycle ran 21:54:30 → past 22:07 IST on 2026-10-09
   * and this guard skipped every tick in between: no sensor pass, no latch, no
   * OI capture for ANY of that user's positions. The cycle now dispatches
   * judgements detached ({@link SentinelCycleService.startForUser}) and itself
   * owns the invariants the judgements need — at most one in flight per
   * position, a global cap, and a split of the carry-over fields so the sensor
   * pass and a judgement never write the same one. What this guard still
   * prevents is two SENSOR PASSES for one user interleaving (two OI captures in
   * one window, two latch updates), and a pass is seconds, so a skip here is now
   * rare and genuinely worth the warning.
   */
  private readonly inFlight = new Set<string>();
  /** When each in-flight cycle started: one stuck past SENTINEL_BLIND_ALERT_MS alerts the owner (16 Nov). */
  private readonly inFlightSince = new Map<string, number>();

  /**
   * The session clock the tick gates on: the exchange holiday calendar AND the
   * MCX late-close season (`hub.mcxLateClose` = HUB_MCX_LATE_CLOSE, the hub's own
   * setting). The pure `market-sessions.ts` windows know neither, so from
   * 2026-11-02 they stopped watching a live MCX position at 23:30 while MCX
   * traded to 23:55, and polled on every holiday.
   */
  private readonly clock: SessionClock;

  constructor(
    private readonly cycle: SentinelCycleService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    this.clock = makeSentinelClock(this.config.get<string>('hub.mcxLateClose'));
  }

  private get enabled(): boolean {
    return this.config.get<string>(SENTINEL_ENABLED_KEY) === 'true';
  }

  @Cron(SENTINEL_TICK_CRON, { name: 'SentinelRunnerService.tick', timeZone: 'Asia/Kolkata' })
  async tick(): Promise<void> {
    // A CHEAP CLOCK-ONLY PRE-GATE, BEFORE ANY QUERY. Gating per user needs to
    // know what each user holds, which needs a database round trip — so a naive
    // per-user gate would put one on every 30-second tick at 03:00, forever.
    // That is exactly the constant background load just removed from the
    // tracker's quote sweep, reintroduced one module over. Outside the widest
    // window any venue keeps, nothing can be open and there is nothing to ask.
    // The clock models holidays and the MCX late close (see `clock`).
    if (!this.enabled) return;
    const now = new Date();
    if (!isAnyVenueOpen(this.clock, now)) return;

    let book: Array<{ userId: string; exchange: string }>;
    try {
      book = await this.openTradeVenues();
    } catch (err) {
      this.logger.error(`sentinel tick could not list users: ${describe(err)}`);
      return;
    }

    // THE SESSION GATE IS PER USER, AND IT IS KEYED ON WHAT THEY HOLD.
    //
    // It used to be one global `isWithinSession()` — 09:15 to 15:30 — applied to
    // every position on the platform. Correct for NSE, wrong for MCX, which
    // trades until 23:30, so a commodity position was unwatched for eight hours
    // of its own trading day while the runner returned early on every tick.
    //
    // Per user rather than globally, because the alternative fails the other
    // way: one tenant holding a commodity would keep every other tenant's equity
    // positions being polled all evening, spending real money to re-read prices
    // that stopped moving at 15:30.
    const venuesByUser = new Map<string, string[]>();
    for (const row of book) {
      const list = venuesByUser.get(row.userId);
      if (list) list.push(row.exchange);
      else venuesByUser.set(row.userId, [row.exchange]);
    }

    // Sequential, not `Promise.all`: five positions per user against one
    // Anthropic account, and a fan-out across every user would turn the rate
    // limiter into the thing that decides which positions get watched.
    for (const [userId, exchanges] of venuesByUser) {
      if (!isAnyHeldVenueOpen(this.clock, exchanges, now)) continue;
      await this.runForUser(userId);
    }
  }

  /**
   * One user's cycle, guarded and never allowed to throw.
   *
   * `SentinelCycleService.runForUser` REJECTS on a roster failure — it is the
   * one throwing path, and it throws precisely so that a cycle which saw no
   * positions because the query failed is not indistinguishable from a cycle
   * that saw none because there were none. That distinction is worth nothing if
   * the rejection escapes into a bare scheduler tick, where it becomes an
   * unhandled rejection with no symbol, no user and no cause; so it is caught
   * HERE, logged at `error` with the tenant, and explicitly NOT counted as a
   * completed run.
   *
   * Returns the SENSOR PASS's report (judgements it dispatched are still
   * running and are not counted in it), or null when the run was skipped or
   * failed — so a caller can tell "did not run" from "ran and found nothing",
   * which is the same distinction one layer up.
   */
  async runForUser(userId: string): Promise<CycleReport | null> {
    if (this.inFlight.has(userId)) {
      const stuckMs = Date.now() - (this.inFlightSince.get(userId) ?? Date.now());
      this.logger.warn(
        `sentinel cycle for user ${userId} is still running (${Math.round(stuckMs / 1000)} s); skipping this tick rather than ` +
          'running two cycles over the same carry-over state',
      );
      // 2026-11-16 the cycle sat here 09:27–13:15 IST and only this WARN line knew. Tell the owner.
      if (stuckMs >= SENTINEL_BLIND_ALERT_MS) {
        void sendOpsAlert(
          `sentinel-cycle-stuck:${userId}`,
          `GrW sentinel STUCK: the exit cycle has been running for ${Math.floor(stuckMs / 60_000)} min and every tick is skipped — ` +
            'open F&O positions are NOT being judged (only the fast ₹ hard-loss guard may act). Check positions yourself.',
        );
      }
      return null;
    }

    this.inFlight.add(userId);
    this.inFlightSince.set(userId, Date.now());
    try {
      const { report, settled } = await this.cycle.startForUser(userId);
      // Judgements finish on their own; `settled` never rejects. Watched only so
      // a failure count is visible at the moment it is known, not swallowed.
      void settled.then((final) => {
        if (final.failed > report.failed) {
          this.logger.warn(
            `sentinel: ${final.failed - report.failed} judgement(s) for user ${userId} failed ` +
              '(see the per-position errors above)',
          );
        }
      });
      return report;
    } catch (err) {
      this.logger.error(`sentinel cycle aborted for user ${userId}: ${describe(err)}`);
      return null;
    } finally {
      // `finally`, so a throw cannot leave the user permanently marked
      // in-flight and silently unwatched for the rest of the process's life.
      this.inFlight.delete(userId);
      this.inFlightSince.delete(userId);
    }
  }

  /**
   * Part B (price-triggers plan R14): a hub tick fired a price sensor, so run
   * this user's ordinary sensor pass now instead of at the next 30-s tick. All
   * the usual caps apply inside the pass. Never throws; a pass already in
   * flight will see the move itself (or the next tick will).
   *
   * Same session gate as the cron: a tick for a position whose exchange is
   * closed (a late print after the close, a holiday) wakes nothing.
   */
  wakeForTick(userId: string, why: string, exchange: string, now: Date = new Date()): void {
    if (!this.enabled) return;
    if (!isAnyHeldVenueOpen(this.clock, [exchange], now)) return;
    if (this.inFlight.has(userId)) return;
    this.logger.log(`[sentinel-tick] waking ${userId}: ${why}`);
    void this.runForUser(userId);
  }

  /** Exit authority: when each tracker was last woken by an alarm (TRACKER_WAKE_MIN_GAP_MS apart). */
  private readonly trackerWokenAt = new Map<string, number>();

  /**
   * TRADE AGENT EXIT AUTHORITY (TrackerWakePort, exit-authority.tokens.ts): an alarm was raised on this tracker,
   * so run its user's ordinary sensor pass now — where the open alarm forces the agent's look — instead of at
   * the next 30-s tick. Marks the tracker (logged with the forced look), then the same path as
   * {@link wakeForTick}: the same session gate on the tracker's exchange, and nothing while that user's pass
   * is in flight (the next tick reads the alarm from the database anyway). At most one wake per tracker per
   * TRACKER_WAKE_MIN_GAP_MS. Never throws.
   */
  wakeTracker(userId: string, trackerId: string, why: string, now: Date = new Date()): void {
    if (!this.enabled) return;
    const last = this.trackerWokenAt.get(trackerId);
    if (last !== undefined && now.getTime() - last < TRACKER_WAKE_MIN_GAP_MS) return;
    void this.trackerExchange(trackerId)
      .then((exchange) => {
        if (!exchange || !isAnyHeldVenueOpen(this.clock, [exchange], now)) return;
        if (this.inFlight.has(userId)) return;
        this.trackerWokenAt.set(trackerId, now.getTime());
        this.cycle.markAlarmWake(trackerId, why);
        this.logger.log(`[exit-authority] waking ${userId} for tracker ${trackerId}: ${why}`);
        void this.runForUser(userId);
      })
      .catch((err) => this.logger.warn(`[exit-authority] tracker wake failed for ${trackerId}: ${describe(err)}`));
  }

  /** The tracker's exchange (for the session gate), or null when it is unknown. */
  private async trackerExchange(trackerId: string): Promise<string | null> {
    const row = await this.prisma.tradeTracker.findUnique({ where: { id: trackerId }, select: { exchange: true } });
    return row?.exchange ?? null;
  }

  /**
   * Tenants with something to watch, AND the exchanges they hold it on. Nobody
   * else costs a roster query.
   *
   * `exchange` is what makes the session gate decidable per user — see `tick`.
   * `distinct` on the PAIR, not on userId alone: a user holding both an NFO
   * option and an MCX future must yield both venues, or the evening half of
   * their book silently stops being watched at 15:30.
   */
  private async openTradeVenues(): Promise<Array<{ userId: string; exchange: string }>> {
    return this.prisma.tradeTracker.findMany({
      where: { status: 'OPEN' },
      select: { userId: true, exchange: true },
      distinct: ['userId', 'exchange'],
    });
  }

  /** See {@link oiWallSnapshotRetentionDays}. Runs regardless of the enable flag; 0 days = keep all. */
  @Cron(OI_SNAPSHOT_CLEANUP_CRON, { name: 'SentinelRunnerService.pruneOiSnapshots', timeZone: 'Asia/Kolkata' })
  async pruneOiSnapshots(): Promise<number> {
    const days = oiWallSnapshotRetentionDays();
    const cutoff = retentionCutoff(days);
    if (!cutoff) return 0;
    try {
      const { count } = await this.prisma.oiWallSnapshot.deleteMany({
        where: { capturedAt: { lt: cutoff } },
      });
      if (count > 0) {
        this.logger.log(`pruned ${count} OI wall snapshots older than ${days} days`);
      }
      return count;
    } catch (err) {
      // Never throws out of a scheduled method: a housekeeping failure must not
      // become an unhandled rejection, and the next night retries it anyway.
      this.logger.error(`OI snapshot prune failed: ${describe(err)}`);
      return 0;
    }
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
}
