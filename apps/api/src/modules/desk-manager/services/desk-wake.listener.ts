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
import { DeskEventLog } from './desk-event-log.service';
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

/** Reasons that go through wakeOn: they count toward the day's allowance. */
const COUNTED: ReadonlySet<WakeReason> = new Set<WakeReason>(['claim_on_open', 'tracker_opened', 'tracker_closed', 'sentinel_exit', 'sentinel_hold_loss', 'judge_take_skipped', 'guard_change', 'news_high']);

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
    @Optional() private readonly events?: DeskEventLog,
  ) {}

  onModuleInit(): void {
    if (this.cfg.mode === 'off' || this.cfg.maxEventWakes <= 0) return;
    void this.restoreDay();
    if (!this.trackers) return void this.logger.warn('[desk-manager] TradeTrackerService not wired: a trade opening / closing will not wake the manager');
    this.off = this.trackers.onOpenSetChanged((userId, change) => {
      if (!this.isOwner(userId)) return;
      if (change.opened > 0) this.wakeOn('tracker_opened', undefined, { opened: change.opened });
      if (change.closed > 0) this.wakeOn('tracker_closed', undefined, { closed: change.closed });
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
    if (e.kind === 'CALL' || e.kind === 'UPDATE') {
      this.events?.record('reading_call', e.messageId, { kind: e.kind, channelId: e.channelId, postedAt: e.postedAt, summary: e.summary }, this.now());
      return this.runner.wake('reading_call');
    }
    const owner = this.cfg.ownerUserId;
    if (this.cfg.mode === 'off' || this.cfg.maxEventWakes <= 0 || !owner) return;
    const claims = (e.claims ?? []).filter((c) => (c.verdict === 'CONFIRMED' || c.verdict === 'CONTRADICTED') && c.subject !== 'MARKET');
    if (!claims.length) return;
    try {
      const open = new Set((await this.state.openPositions(owner, this.now())).map((p) => p.underlying));
      for (const c of claims) if (open.has(c.subject)) this.wakeOn('claim_on_open', `${c.subject}:${c.bias}:${c.verdict}`, { subject: c.subject, bias: c.bias, verdict: c.verdict, text: c.text, channelId: e.channelId, messageId: e.messageId });
    } catch (err) {
      this.logger.warn(`[desk-manager] claim check for ${e.messageId} failed: ${errText(err)}`);
    }
  }

  @OnEvent(SENTINEL_VERDICT_STORED_EVENT)
  onVerdict(e: SentinelVerdictStoredEvent): void {
    if (!this.isOwner(e?.userId)) return;
    if (e.verdict === 'EXIT_NOW') this.wakeOn('sentinel_exit', e.trackerId, { symbol: e.symbol, netPnl: e.netPnl });
    else if (e.verdict === 'HOLD' && e.netPnl < 0) this.wakeOn('sentinel_hold_loss', e.trackerId, { symbol: e.symbol, netPnl: e.netPnl });
  }

  @OnEvent(SIGNAL_TAKE_SKIPPED_EVENT)
  onTakeSkipped(e: SignalTakeSkippedEvent): void {
    if (this.isOwner(e?.userId)) this.wakeOn('judge_take_skipped', e.decisionId, { reason: e.reason });
  }

  /** The manager's own refused OPEN is in its run result, and whoever set a pause already announced it. */
  @OnEvent(DESK_GUARD_BLOCKED_EVENT)
  onGuardBlocked(e: DeskGuardBlockedEvent): void {
    if (!this.isOwner(e?.userId) || e.source === 'manager') return;
    for (const r of e.reasons) if (!r.startsWith('paused')) this.wakeOn('guard_change', r.replace(/[\d.,-]+/g, '#'), { source: e.source, reason: r });
  }

  @OnEvent(NEWS_IMPACT_HIGH_EVENT)
  onHighNews(e: NewsImpactHighEvent): void {
    if (e?.clusterId) this.wakeOn('news_high', e.clusterId, { headline: e.headline, oneLine: e.oneLine, direction: e.direction, magnitude: e.magnitude, horizon: e.horizon, targets: e.targets });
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

  /** After a restart: what already woke the manager today does not wake it again, and the day's allowance continues. */
  private async restoreDay(): Promise<void> {
    const now = this.now();
    for (const e of (await this.events?.restore(now)) ?? []) {
      if (!COUNTED.has(e.kind)) continue;
      const day = this.today(now);
      if (e.key !== null) day.seen.add(`${e.kind}:${e.key}`);
      // A claim past its share was recorded but never woke the manager.
      if (e.kind === 'claim_on_open' && day.claims >= this.cfg.maxEventWakes * CLAIM_SHARE) continue;
      if (e.kind === 'claim_on_open') day.claims++;
      day.used++;
    }
  }

  private today(now: Date) {
    const ymd = istYmd(now);
    if (this.day?.ymd !== ymd) this.day = { ymd, used: 0, claims: 0, seen: new Set(), capLogged: false };
    return this.day;
  }

  /**
   * One early run for this fact, unless it already happened today (`key`) or the day's allowance is used. Past the
   * allowance the fact is still recorded: the next timed run gets it.
   */
  private wakeOn(reason: WakeReason, key?: string, what: Record<string, unknown> = {}): void {
    const max = this.cfg.maxEventWakes;
    if (this.cfg.mode === 'off' || max <= 0) return;
    const now = this.now();
    const day = this.today(now);
    const id = `${reason}:${key}`;
    if (key !== undefined && day.seen.has(id)) return;
    if (key !== undefined) day.seen.add(id);
    this.events?.record(reason, key ?? null, what, now);
    if (reason === 'claim_on_open' && day.claims >= max * CLAIM_SHARE) return;
    if (day.used >= max) {
      if (!day.capLogged) this.logger.warn(`[desk-manager] ${max} event wakes used on ${day.ymd}: further events wait for the timed runs`);
      day.capLogged = true;
      return;
    }
    if (reason === 'claim_on_open') day.claims++;
    day.used++;
    this.runner.wake(reason);
  }
}
