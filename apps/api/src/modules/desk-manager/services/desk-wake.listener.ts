import { Inject, Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  DESK_GUARD_BLOCKED_EVENT,
  SENTINEL_VERDICT_STORED_EVENT,
  SIGNAL_TAKE_SKIPPED_EVENT,
  type DeskGuardBlockedEvent,
  type SentinelVerdictStoredEvent,
  type SignalTakeSkippedEvent,
} from '../../../common/events/desk-facts';
import { istYmd } from '../../trade-sentinel/overnight/overnight-calendar';
import { READER_READING_STORED_EVENT, type ReadingStoredEvent } from '../../message-reader/services/message-reader.service';
import { NEWS_IMPACT_HIGH_EVENT, type NewsImpactHighEvent } from '../../news-impact/news-impact.ports';
import { TradeTrackerService } from '../../trade-tracker/services/trade-tracker.service';
import { DESK_MANAGER_CONFIG, type DeskManagerConfig } from '../desk-manager.config';
import type { WakeReason } from '../domain/desk.types';
import { DeskStateRepository } from '../repositories/desk-state.repository';
import { ManagerRunnerService } from './manager-runner.service';

/** The app-wide event other modules emit to wake the manager early (no module imports the manager). */
export const DESK_WAKE_EVENT = 'desk.wake';
export interface DeskWakeEvent {
  reason: WakeReason;
}

const REASONS: ReadonlySet<string> = new Set<WakeReason>([
  'cadence', 'reading_call', 'claim_on_open', 'tracker_opened', 'tracker_closed', 'sentinel_exit', 'sentinel_hold_loss',
  'judge_take_skipped', 'guard_change', 'news_high', 'target_crossed', 'watch_recheck', 'manual',
  // M1 Task 15: a plan agent / code report (trade-plans PlanStore emits it); the runner throttles report-only wakes.
  'plan_report',
]);

/** Channel claims may use at most this share of the day's event wakes: posts must not crowd out trades and exits. */
const CLAIM_SHARE = 0.25;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Turns what happens in the app into early manager runs (spec §5.1 "Wake"). Sources announce facts; every rule on
 * whether a fact deserves a run is here:
 * - the owner's desk only;
 * - a repeated fact (EXIT_NOW is re-recorded on every look) wakes once per trade / limit / story per IST day;
 * - at most `maxEventWakes` a day, because at DESK_MANAGER_MAX_CALLS the manager stops for the day. Past the
 *   allowance an event simply waits for the next timed run. Calls, target crossings and rechecks are not counted.
 */
@Injectable()
export class DeskWakeListener implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DeskWakeListener.name);

  /** Overridable in tests. */
  now: () => Date = () => new Date();

  private day: { ymd: string; used: number; claims: number; seen: Set<string>; capLogged: boolean } | null = null;
  private off: (() => void) | null = null;

  constructor(
    private readonly runner: ManagerRunnerService,
    @Inject(DESK_MANAGER_CONFIG) private readonly cfg: DeskManagerConfig,
    private readonly state: DeskStateRepository,
    @Optional() private readonly trackers?: TradeTrackerService,
  ) {}

  onModuleInit(): void {
    if (this.cfg.mode === 'off' || this.cfg.maxEventWakes <= 0) return;
    if (!this.trackers) return void this.logger.warn('[desk-manager] TradeTrackerService not wired: a trade opening / closing will not wake the manager');
    this.off = this.trackers.onOpenSetChanged((userId, change) => {
      if (!this.isOwner(userId)) return;
      if (change.opened > 0) this.wakeOn('tracker_opened');
      if (change.closed > 0) this.wakeOn('tracker_closed');
    });
  }

  onModuleDestroy(): void {
    this.off?.();
    this.off = null;
  }

  /**
   * A fresh channel CALL / UPDATE reading wakes the manager at once (the 2026-11-26 BSE post was a CALL the
   * rules missed). Of the other readings, only a claim the live data confirmed or contradicted about an
   * underlying we hold does; the rest wait for the cadence. Never throws.
   */
  @OnEvent(READER_READING_STORED_EVENT)
  async onReading(e: ReadingStoredEvent): Promise<void> {
    if (!e) return;
    if (e.kind === 'CALL' || e.kind === 'UPDATE') return this.runner.wake('reading_call');
    const owner = this.cfg.ownerUserId;
    if (this.cfg.mode === 'off' || this.cfg.maxEventWakes <= 0 || !owner) return;
    const claims = (e.claims ?? []).filter((c) => (c.verdict === 'CONFIRMED' || c.verdict === 'CONTRADICTED') && c.subject !== 'MARKET');
    if (!claims.length) return;
    try {
      const open = new Set((await this.state.openPositions(owner, this.now())).map((p) => p.underlying));
      for (const c of claims) if (open.has(c.subject)) this.wakeOn('claim_on_open', `${c.subject}:${c.bias}:${c.verdict}`);
    } catch (err) {
      this.logger.warn(`[desk-manager] claim check for ${e.messageId} failed: ${errText(err)}`);
    }
  }

  @OnEvent(SENTINEL_VERDICT_STORED_EVENT)
  onVerdict(e: SentinelVerdictStoredEvent): void {
    if (!this.isOwner(e?.userId)) return;
    if (e.verdict === 'EXIT_NOW') this.wakeOn('sentinel_exit', e.trackerId);
    else if (e.verdict === 'HOLD' && e.netPnl < 0) this.wakeOn('sentinel_hold_loss', e.trackerId);
  }

  @OnEvent(SIGNAL_TAKE_SKIPPED_EVENT)
  onTakeSkipped(e: SignalTakeSkippedEvent): void {
    if (this.isOwner(e?.userId)) this.wakeOn('judge_take_skipped', e.decisionId);
  }

  /** The manager's own refused OPEN is in its run result, and whoever set a pause already announced it. */
  @OnEvent(DESK_GUARD_BLOCKED_EVENT)
  onGuardBlocked(e: DeskGuardBlockedEvent): void {
    if (!this.isOwner(e?.userId) || e.source === 'manager') return;
    for (const r of e.reasons) if (!r.startsWith('paused')) this.wakeOn('guard_change', r.replace(/[\d.,-]+/g, '#'));
  }

  @OnEvent(NEWS_IMPACT_HIGH_EVENT)
  onHighNews(e: NewsImpactHighEvent): void {
    if (e?.clusterId) this.wakeOn('news_high', e.clusterId);
  }

  @OnEvent(DESK_WAKE_EVENT)
  onWake(e: DeskWakeEvent): void {
    const reason = e && typeof e.reason === 'string' && REASONS.has(e.reason) ? e.reason : null;
    if (!reason) return void this.logger.warn(`[desk-manager] ignored wake event ${JSON.stringify(e)}`);
    this.runner.wake(reason);
  }

  private isOwner(userId: string | undefined): boolean {
    return !!userId && userId === this.cfg.ownerUserId;
  }

  /** One early run for this fact, unless it already caused one today (`key`) or the day's allowance is used. */
  private wakeOn(reason: WakeReason, key?: string): void {
    const max = this.cfg.maxEventWakes;
    if (this.cfg.mode === 'off' || max <= 0) return;
    const ymd = istYmd(this.now());
    if (this.day?.ymd !== ymd) this.day = { ymd, used: 0, claims: 0, seen: new Set(), capLogged: false };
    const day = this.day;
    const id = `${reason}:${key}`;
    if (key !== undefined && day.seen.has(id)) return;
    if (reason === 'claim_on_open' && day.claims >= max * CLAIM_SHARE) return;
    if (day.used >= max) {
      if (!day.capLogged) this.logger.warn(`[desk-manager] ${max} event wakes used on ${ymd}: further events wait for the timed runs`);
      day.capLogged = true;
      return;
    }
    if (key !== undefined) day.seen.add(id);
    if (reason === 'claim_on_open') day.claims++;
    day.used++;
    this.runner.wake(reason);
  }
}
