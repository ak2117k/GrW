import { asLive } from '../../../common/utils/historical-priority';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { contractValueFactor } from '@td/shared';
import { computeGreenFloor, isDerivativeSegment } from '../charges';
import { isPaperTracker } from '../paper/paper-tracker';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { BlindWatch } from './blind-watch';
import { RosterService, type RosterEntry } from './roster.service';
import {
  TripwireService,
  heartbeatDue,
  type HeartbeatContext,
  type LastJudged,
  type TripwireResult,
} from './tripwire.service';
import type { TripwireFire } from '../tripwires/types';
import {
  ContextPacketService,
  SPOT_SOURCE_CASH,
  istWallClock,
  minutesToSessionClose,
  packetAsJson,
  type ContextPacket,
  type PacketReview,
  type TickSnapshot,
} from './context-packet.service';
import {
  JUDGE_GATE_CONFIG,
  SQUARE_OFF_DUE,
  advisoryVerdict,
  hardRiskWindow,
  isAdverseMove,
  exitTriggerCrossed,
  gateJudgement,
  liveGapDecision,
  liveLookOwed,
  minutesToDeadline,
  type CapBypass,
  type GateFacts,
  type JudgeGateConfig,
} from './judge-gate';
import { DRILL_ADVISORY_WHY, isDrillAlarm, isDrillReason } from '../../exit-authority/domain/drill';
import { squareOffLook, type SquareOffDecision, type SquareOffLook } from './square-off-look';
import { ALARM_FIRE, alarmLookFire, isAgentLookRow, lastAgentVerdictMs, leadAlarm, packetAlarm, type AlarmFire } from './alarm-look';
import { ALARM_CHART_READER, ALARM_CHART_TIMEOUT_MS, alarmChartBlock, type AlarmChartReader, type PacketAlarmChart } from './alarm-chart';
import { cutLossK15 } from '../../exit-discipline/cut-loss-yardstick';
import {
  AUTHORITY_STATE,
  TRADE_ALARMS,
  TRADE_BRIEFS,
  type AlarmRow,
  type AuthorityStatePort,
  type RaiseAlarm,
  type TradeAlarmsPort,
  type TradeBriefsPort,
} from '../../exit-authority/exit-authority.tokens';
import { OWNER_ALERTS, type OwnerAlert, type OwnerAlertPort } from '../ports/owner-alerts.port';
import { CLOSE_PRODUCTS, NO_CLOSE_CONTEXT, type CloseContext, type CloseProductLookup } from '../ports/close-products.port';
import { MANAGER_TRACKERS, type ManagerTrackerLookup } from '../ports/manager-trackers.port';
import type { Verdict as SentinelVerdict } from './sentinel-agent.service';
import { ThesisService, isRetryable as isRetryableThesis, type EnsuredThesis } from './thesis.service';
import { SentinelAgentService } from './sentinel-agent.service';
import { SentinelVerdictRepository, type RecordVerdictInput } from '../repositories/sentinel-verdict.repository';
import { exitTriggerRecord } from './exit-trigger-proposal';
import { shadowSummary } from './news-events-blocks';
import { TickSensorBook, sensorSeed } from './tick-sensor-book';
import type { Prisma } from '@prisma/client';
import { OiWallSnapshotService, type WallPair } from './oi-wall-snapshot.service';
import {
  EXIT_CONFIRM_MAX_RELOOKS,
  EXIT_DISCIPLINE_CONFIG,
  FLOOR_HARD_REFIRE_SEC,
  floorConfirmBasisOf,
  parseExitDisciplineConfig,
  type ExitDisciplineConfig,
} from '../../exit-discipline/config';
import { exitConfirmFire } from '../tripwires/exit-confirm';
import { floorNoiseUnit, solveCycleFloor } from './cycle-floor';
import { EMPTY_ANCHORS, solveCycleAnchors, type AnchorMemory } from './cycle-anchors';
import { confirmHardFloor, hardFloorReading, hardLossConfig, hardLossReading, widenExitTrigger, type HardFloorInput, type HardFloorMemo, type HardFloorReading, type HardLossConfig } from '../../exit-discipline/hard-floor';
import {
  EXEC_REST_TIMEOUT_MS, describeExecCheck, execConfirm, execHolds, execPriceOf, floorReadingAtExec, freshHubBook, ladderTrailTripsAt, parseExecConfirmMode,
  type ContractBook, type ExecCheck, type ExecConfirmMode,
} from '../../exit-discipline/exec-price-confirm';
import { EMPTY_SPIKE, solveCycleSpike, type SpikeMemory } from './cycle-spike';
import { exposureOf } from '../../exit-discipline/exposure';
import { ZONE_FIRE, ZoneWatchService } from '../zones/zone-watch.service';
import { classCeilingFor, hardLossNoiseUnit, lossLimitForTrade, usesN15Band } from '../../../common/utils/loss-limit';
import { defaultLadderStop, ladderReading, ladderTargets, parseProfitLockConfig, profitLockMinMove, type LadderReading, type LadderUnderlyingConfirm, type PacketLadder } from '../../exit-discipline/target-ladder';
import { LADDER_PLANS, type LadderPlan, type LadderPlanReader } from '../ports/ladder-plans.port';
import { NEWS_EVENTS_CONFIG, type NewsEventsConfig } from '../../news-events/config';
import { instrumentKeysOf, newsPositionOf } from '../../news-events/keys';
import { MARKET_EVENTS, type EventsReader } from '../ports/events.port';
import type { TripwireInput } from '../tripwires/types';
import { NewsWatchBook } from './news-watch-book';
import { FLOOR_STATE_BOARD } from '../../floor-board/floor-state.board';
import { withAiCallContext } from '../../ai-gateway/audit/ai-call-context';
import { sentinelJudgeConcurrency } from '../../ai-gateway/agents/agent-registry';
import {
  REJUDGE_CONFIG,
  SUPPRESSIBLE_FIRES,
  rejudgeSnapshot,
  suppressRepeatJudgements,
  type RejudgeConfig,
  type RejudgeSnapshot,
} from './rejudge-suppression';
import {
  EXIT_ATTEMPTS,
  FUTILE_REJUDGE_CONFIG,
  HELD_LOG_EVERY_MS,
  exitBlocked,
  observeOnlyExit,
  isHeldPosition,
  suppressFutileJudgements,
  type BlockedExitMemo,
  type ExitAttempt,
  type ExitAttemptReader,
  type FutileCause,
  type FutileRejudgeConfig,
} from './futile-rejudge';

/** MCX rupee factor for a roster entry (rupees = Δprice × qty × factor); 1 outside MCX. */
const valueFactorOf = (e: { exchange: string; symbol: string }): number => contractValueFactor(e.exchange, e.symbol);

/** What the cycle reads from its roster. */
export type CycleRoster = Pick<RosterService, 'build'>;
/** What the cycle reads and writes of its verdict store. */
export type CycleVerdicts = Pick<SentinelVerdictRepository, 'record' | 'recentForTracker'>;

export interface CycleReport {
  evaluated: number;
  /**
   * Watched, but not evaluated on this tick. Three causes, all logged and all
   * deliberate: no sensor fired and the heartbeat was not due; the agent is in
   * its failure backoff; the position is waiting out neither and simply had
   * nothing to say. "Skipped" is the absence of a verdict, never the absence of
   * attention — the ratchet and the OI series keep running underneath it.
   */
  skipped: number;
  failed: number;
  unwatched: number;
}

/**
 * How long a position whose thesis is the honest-unknown placeholder must wait
 * before inference is attempted again.
 *
 * `ThesisService.ensureFor` re-infers on EVERY call while the stored thesis is
 * that placeholder — one Anthropic call per call, with no cooldown of its own
 * (it says so, and it is the right default for a service that must never let a
 * failed thesis blind the watch). The cadence therefore has to be owned here,
 * because only the cycle knows how often it ticks. While the API is down a
 * placeholder position costs at most one inference attempt per fifteen minutes
 * rather than one per tick.
 *
 * Held at or above `HEARTBEAT_INTERVAL_MS` rather than pinned equal to it: the
 * safe invariant is one-sided. Lowering the heartbeat must never drag the retry
 * cooldown down with it and multiply the cost of an outage.
 *
 * The cooldown applies ONLY to a placeholder — a real thesis goes through
 * `ensureFor` on every evaluation, which is one row read and no API call. For
 * the staleness this DOES impose on a correction, and why that is accepted
 * rather than fixed here, see `TrackerState.thesis`.
 */
export const THESIS_RETRY_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * The agent-failure backoff: `AGENT_RETRY_BASE_MS * 2^(consecutive failures - 1)`,
 * capped at `AGENT_RETRY_MAX_MS`. So 30s, 1m, 2m, 4m, 8m, then 15m forever.
 *
 * `SentinelAgentService.judge` throws on a refusal, an unparseable reply, a
 * truncated one, a verdict citing evidence that is not in the packet, an
 * `EXIT_NOW` below high confidence, and a non-positive `reviewIn`. Every one of
 * those aborts the position's evaluation, so NO VERDICT ROW IS WRITTEN — and a
 * position with no verdict row has `lastVerdictAt === null`, which makes the
 * heartbeat permanently due. Without this the next tick calls `judge` again
 * immediately: at a 5-second poll that is ~720 failed agent calls per hour per
 * position, each preceded by a packet build, for as long as the failure lasts.
 * It is the same amplification `THESIS_RETRY_COOLDOWN_MS` exists for, on the
 * call that costs roughly a hundred times more.
 *
 * EXPONENTIAL rather than the thesis path's flat interval, because the failure
 * distribution is different. A thesis placeholder means inference has already
 * failed and is being retried on a schedule. An agent throw is more often a
 * one-off — one malformed reply, one rate-limit spike — and making a position
 * wait a full heartbeat to recover from a single bad reply would be its own
 * kind of blindness. So the first retry is quick (30s) and only a genuinely
 * SYSTEMATIC failure decays to the heartbeat rate. No jitter: five positions per
 * user is far too few for a thundering herd to matter, and determinism is worth
 * more here because these intervals are what a replay has to reproduce.
 */
export const AGENT_RETRY_BASE_MS = 30 * 1000;
export const AGENT_RETRY_MAX_MS = 15 * 60 * 1000;

/**
 * How often the OI walls are actually captured, independent of the poll rate.
 *
 * `OiWallSnapshotService` reads `prev` as the immediately preceding STORED row,
 * and the table is durable — so skipping a capture never makes a shift
 * invisible, it makes `prev` OLDER and the comparison window WIDER. Capturing
 * every tick therefore does the opposite of protecting the sensor: it pins
 * `oiWallPrev` to the reading from a few seconds ago, so `oiWallShift` can only
 * ever see a single-tick strike flip. Its threshold is 0.2%, and one Nifty
 * strike step at 24000 is 0.208% — just over — so a wall flapping between two
 * near-equal-OI strikes would fire the sensor on roughly every other tick and
 * wake the agent continuously.
 *
 * A minute is ample at strike granularity, and it puts the OI baseline on the
 * same footing as `prevFactorValues`: both answer "what has changed since a
 * meaningful earlier look", not "since the last few seconds".
 */
export const OI_CAPTURE_INTERVAL_MS = 60 * 1000;

/**
 * How many judgements (thesis + packet + `judge` + verdict write) may be in
 * flight at once, across every user and position this process watches.
 *
 * WHY JUDGEMENTS ARE DETACHED AT ALL. They used to be awaited inside the
 * per-position loop, so one `judge` call bounded the whole user's cycle. Under
 * `SENTINEL_JUDGE=cli` a call spawns the `claude` CLI and routinely takes
 * minutes (its timeout is 180 s, per attempt); on 2026-10-09 one user's cycle
 * ran from 21:54:30 to past 22:07 IST, and for all of it the runner's overlap
 * guard skipped every 30-second tick — so every OTHER watched position lost
 * even its cheap sensor pass, the green-floor latch and the OI capture, while
 * one position waited on a model.
 *
 * Small on purpose: two CLI processes is what a local subscription tolerates,
 * and with the API transport it still beats the old effective rate of one at a
 * time per user. A position that wants a judgement while the cap is full is
 * SKIPPED, not queued — its packet would be stale by the time a slot freed, and
 * the next tick re-reads the market and asks again.
 *
 * AI AGENTS (design 2026-11-22-ai-agents-design.md §4.5): this constant is the cap with agents OFF (and
 * always on `SENTINEL_JUDGE=cli`). With `AI_AGENTS=on` + `SENTINEL_JUDGE=vertex` the service takes its cap
 * from the agent registry's `sentinel.judge` concurrency instead (`sentinelJudgeConcurrency`, target 6),
 * fixed at construction. {@link LIVE_RESERVED_SLOTS} and the skip-not-queue rule are unchanged.
 */
export const JUDGE_CONCURRENCY = 2;

/**
 * Slots of {@link JUDGE_CONCURRENCY} that overnight-review work may never take.
 *
 * LIVE ALWAYS GOES FIRST, by reservation rather than by priority. Live
 * judgements are dispatched only on the 30-second tick, while a queued review is
 * woken the instant a slot frees — so without a reservation a 15:45 queue of
 * two dozen equity reviews would refill every freed slot first and keep MCX's
 * live judgements (tripwire fires included) waiting for many minutes. A priority
 * scheme would instead have to hold freed slots idle until the next tick;
 * reserving is stateless and guarantees every tick finds a free slot unless LIVE
 * work fills it. The price is that reviews run one at a time.
 */
export const LIVE_RESERVED_SLOTS = 1;

/**
 * BULKHEADS (2026-11-16 incident). On 16 Nov one stuck job held the shared slots from ~09:20 to 13:15
 * IST and froze EVERY Claude caller with them: live exits, the signal judge, the Telegram text parser,
 * the image reader. So:
 *   - the signal pipeline (`lane: 'signals'`) gets its OWN slot, outside {@link JUDGE_CONCURRENCY}: it
 *     never waits on exit work and exit work never waits on it (one more CLI process at most);
 *   - every shared/lane job and every live judgement has a hard time limit; when it is hit the slot is
 *     freed and the overrun logged loudly (the late result, if any, is discarded);
 *   - each position's per-tick sensor pass is bounded too, and a position whose previous pass is still
 *     stuck is skipped (not started twice), so one hung broker/data call can no longer stall the cycle.
 */
export const SIGNAL_LANE_SLOTS = 1;
/** A shared or lane job (CLI transport alone is 180 s) — freed after this. */
export const SHARED_JOB_TIMEOUT_MS = 240_000;
/** A live judgement (thesis + packet + judge + write) — its slot is freed after this. */
export const JUDGE_JOB_TIMEOUT_MS = 300_000;
/** One position's per-tick sensor pass (tick, walls, sensors). */
export const SENSOR_PASS_TIMEOUT_MS = 45_000;

/** Thrown by {@link SentinelCycleService.runShared} when a started job overran {@link SHARED_JOB_TIMEOUT_MS}. */
export class SharedJobTimeout extends Error {
  constructor(ms: number) {
    super(`shared judgement overran ${Math.round(ms / 1000)} s — slot freed, result discarded`);
  }
}

/** Resolves/rejects with `p`, or rejects with `make()` after `ms`. The timer never keeps the process alive. */
function withTimeout<T>(p: Promise<T>, ms: number, make: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(make()), ms);
    timer.unref?.();
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Thrown by {@link SentinelCycleService.runShared} for a queued job whose moment has passed. */
export class SharedJobExpired extends Error {
  constructor() {
    super('shared judgement expired before it got a slot (its venue opened) — not run');
  }
}

/**
 * DI token for {@link TickSource}. It is an interface, so `design:paramtypes`
 * emits `Object` for it and Nest cannot resolve the parameter by type — without
 * an explicit token, Task 12 could not register the adapter without editing this
 * file.
 */
export const TICK_SOURCE = 'SENTINEL_TICK_SOURCE';

/**
 * What the tick source supplies: every field of the packet's `TickSnapshot`
 * EXCEPT the green-floor latch.
 *
 * The latch is deliberately not askable of a tick source. `computeGreenFloor`
 * documents that `armed` is read off the current ltp only and that the caller
 * owns the ratchet; a per-tick reading is by definition not a ratchet. The cycle
 * is the only component that sees the same position across ticks, so the cycle
 * owns it — see {@link SentinelCycleService.armedLatch}.
 *
 * The OI wall fields are omitted as well as the latch: the cycle captures walls
 * on its own cadence and owns their provenance, so a tick source that tried to
 * supply them would be silently overwritten.
 *
 * CASH SEGMENTS: `underlyingLtp` must equal `ltp` for `EQ_DELIVERY`/`EQ_INTRADAY`,
 * because for cash the contract IS the underlying. A null there silences every
 * level-comparing sensor on every equity position — silently, since a sensor that
 * cannot see the underlying is required to stay quiet. The cycle repairs that one
 * case defensively (see `withCashUnderlying`) rather than trusting each adapter to
 * remember, but the adapter should still set it.
 */
export type TickReading = Omit<
  TickSnapshot,
  'greenFloorArmedLatched' | 'oiWallNow' | 'oiWallPrev' | 'oiWallsAt'
>;

/**
 * `closedSession`: the overnight review is reading a market that has CLOSED, so
 * the live staleness refusal must not apply — the last print is returned with
 * its time in `ltpAt`. A missing price is still refused.
 */
/** The tracker columns a tick reading is built from (see SentinelTickSource.tickForRow). */
export interface TickRow {
  userId: string;
  symbol: string;
  exchange: string;
  token: string;
  kind: string;
  entryPrice: number;
  /** Signed: negative is a short. */
  qty: number;
  entryTime: Date;
  holdingHigh: number | null;
  holdingLow: number | null;
  lastLtp: number | null;
  /** The age of `lastLtp` (see the note on the tracker read). */
  updatedAt: Date;
}

export interface TickOptions {
  closedSession?: boolean;
}

/** Supplies the per-tick numbers a tripwire needs. Implemented over trade-tracker + market-data. */
export interface TickSource {
  tickFor(trackerId: string, opts?: TickOptions): Promise<TickReading>;
  /** Fast price-only read for the hard-loss guard (optional: a source without it gets no fast guard). */
  quickPrice?(trackerId: string): Promise<QuickPrice>;
  /**
   * EXECUTABLE-PRICE CONFIRM: ONE REST FULL quote's best bid / ask and day volume for the contract, over the
   * user's own session (cached EXEC_REST_CACHE_MS). Resolves null on any failure. Optional: a source without
   * it has the hub book and the volume fallback only.
   */
  restBook?(userId: string, ref: { exchange: string; token: string }): Promise<ContractBook | null>;
}

/** {@link TickSource.quickPrice}: the contract price and the position's shape, nothing slow. */
export interface QuickPrice {
  segment: TickReading['segment'];
  side: TickReading['side'];
  entryPrice: number;
  qty: number;
  ltp: number;
  source: 'hub' | 'tracker';
}

/** The fast hard-loss guard's own price read is bounded by this. */
export const QUICK_PRICE_TIMEOUT_MS = 5_000;

/**
 * The factor readings the agent saw when it last looked at this trade, pulled
 * back out of the packet stored with that verdict.
 *
 * Returns `{}` when there is no previous verdict, or when the previous packet
 * marked the factors unavailable — in both cases `contextFactorFlip` correctly
 * cannot fire, because there is no earlier reading to have flipped away from.
 * Never throws: a malformed stored packet degrades to "no baseline", never to a
 * fabricated one.
 */
export function previousFactorValues(
  last: { packet?: unknown } | undefined | null,
): Record<string, number> {
  const macro = (last?.packet as { macro?: { realFactors?: unknown } } | undefined)?.macro;
  const block = macro?.realFactors as { available?: boolean; value?: unknown } | undefined;
  if (!block || block.available !== true) return {};

  const value = block.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};

  // Only finite numbers survive: a NaN baseline would manufacture a sign flip
  // on the next evaluation, which is the hazard Task 6 hardened its sensors
  // against. Absent data must not become signal on either side of the diff.
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/** Live rows read per pass: enough that desk-manager / rule rows cannot crowd out the agent's own last look. */
export const RECENT_LOOK_WINDOW = 10;

/** The trade agent's own look — one predicate, shared with the forced alarm look (alarm-look.ts). */
export { isAgentLookRow };

/**
 * What the agent actually saw the last time it judged this position, for the
 * material-change gate. Null when there is no prior verdict, or when the stored
 * packet does not carry the three fields — both of which correctly mean "no
 * usable baseline", and `materiallyChanged` treats that as material.
 *
 * Read from the STORED PACKET rather than from cycle state on purpose: the
 * packet is what the agent genuinely saw, it is already persisted, and it
 * survives a restart. An in-memory baseline would reset on every deploy and
 * silently degrade the gate to "always evaluate" — which is the spend it exists
 * to remove, disappearing exactly when nobody is watching for it.
 */
export function previousJudged(
  last: { packet?: unknown } | undefined | null,
): LastJudged | null {
  const packet = last?.packet as
    | { position?: { ltp?: unknown; qty?: unknown }; money?: { greenFloorArmed?: unknown } }
    | undefined;
  const ltp = packet?.position?.ltp;
  const qty = packet?.position?.qty;
  const armed = packet?.money?.greenFloorArmed;
  if (typeof ltp !== 'number' || !Number.isFinite(ltp)) return null;
  if (typeof qty !== 'number' || !Number.isFinite(qty)) return null;
  return { ltp, qty, greenFloorArmed: armed === true };
}

/**
 * Whether the packet stored with the previous verdict already reported the green
 * floor as armed. This is the DURABLE half of the latch — it is what survives a
 * process restart. Never throws; anything unreadable means "no evidence it ever
 * armed", which is the safe direction (the floor re-arms as soon as the position
 * clears the margin again).
 *
 * Reading only the most recent verdict is sufficient because the flag is
 * self-propagating: every packet is written with `latched || floor.armed`, so
 * once one verdict records it armed, so does every verdict after it.
 *
 * Given `entryPrice`, a packet that recorded a DIFFERENT entry price is not
 * evidence: its floor was solved from another cost basis. This is what voids a
 * latch armed while the tracker carried entry 0 (an overnight F&O position
 * whose cost the tracker had not read) once that entry is repaired. A packet
 * that recorded no entry price is read as before.
 */
export function storedFloorArmed(last: { packet?: unknown } | undefined | null, entryPrice?: number): boolean {
  const packet = last?.packet as
    | { position?: { entryPrice?: unknown }; money?: { greenFloorArmed?: unknown; floorBasis?: unknown } }
    | undefined;
  const storedEntry = packet?.position?.entryPrice;
  if (entryPrice !== undefined && typeof storedEntry === 'number' && storedEntry !== entryPrice) return false;
  // Exit discipline: with floorBasis 'noise' the flag is the NOISE floor's arming, not
  // the ₹150 latch's — never evidence for the fixed floor (the mirror of storedNoiseFloor).
  if (packet?.money?.floorBasis === 'noise') return false;
  return packet?.money?.greenFloorArmed === true;
}

/**
 * The per-position state the cycle carries between ticks. Small and derived —
 * everything here can be rebuilt from the verdict log after a restart, which is
 * why none of it needs a table of its own.
 */
interface TrackerState {
  /** Which tenant this tracker belongs to, so the map can be pruned per user. */
  userId: string;
  /** The in-process half of the green-floor ratchet. */
  greenFloorArmed: boolean;
  /**
   * The entry price the ratchet was armed against. A change (a tracker whose
   * zero entry was repaired from the broker's cost) voids the latch: a floor
   * solved from another cost basis is not this position's floor.
   */
  greenFloorEntry?: number;
  /**
   * The last thesis obtained, and when.
   *
   * STALENESS BOUND — read this before trusting a thesis downstream. While the
   * cached thesis is the honest-unknown placeholder, the cycle holds off calling
   * `ensureFor` for up to {@link THESIS_RETRY_COOLDOWN_MS}. A USER correction
   * made during that window is therefore NOT seen until the window lapses: the
   * gate reads the CACHED value, and the cache cannot know a row it did not
   * read has changed. So the guarantee is narrower than "corrections land at
   * once" — it is:
   *
   *   - thesis on record is real  -> `ensureFor` runs on every look (one row
   *     read, no API call), so a correction lands on the very next look;
   *   - thesis on record is the placeholder -> a correction lands within
   *     {@link THESIS_RETRY_COOLDOWN_MS}.
   *
   * Accepted rather than fixed, because the only correct fix is invalidation at
   * the WRITE — `ThesisService.correct` telling the cycle to drop this entry —
   * and wiring a controller-driven write back into a polling service is Task
   * 12's composition problem, not something to hard-code here. The delay is
   * bounded, it only affects a position whose thesis was already unknown, and
   * the stale value it serves is the placeholder, which explicitly says it is
   * unknown. Worth doing properly in Stage 1; not worth a back-channel now.
   */
  thesis: { value: EnsuredThesis; at: number } | null;
  /** Consecutive `judge` failures, driving the exponential backoff. */
  agentFailures: number;
  /** Epoch ms before which the agent must not be called again. 0 when clear. */
  agentRetryAt: number;
  /** The last OI capture and when, so capture is decoupled from the poll rate. */
  oi: { at: number; walls: { now: WallPair | null; prev: WallPair | null } } | null;
  /**
   * The wall pair the agent has already been woken for, as a comparable key.
   *
   * Tripwires are pure and stateless, and `wallsFor` now serves the SAME pair
   * for up to a minute — so a genuine shift re-fires `oi-wall-shift` on every
   * tick of that window (~12 wakes at a 5s poll where the old per-tick capture
   * produced one). Suppressing the repeat is the other half of the capture-
   * cadence change; without it the fix trades a flapping cost for a sticking one.
   */
  oiEvaluatedKey: string | null;
  /**
   * Sensor fires that were never put in front of the agent: they fired while
   * this position's judgement was already in flight (and were not part of it),
   * or while the concurrency cap was full. Merged into the NEXT judgement this
   * position gets — and they make it want one — so a fire is delayed, never lost.
   * Written only by the sensor pass, which is also where judgements are dispatched.
   */
  carriedFires: TripwireFire[];
  /**
   * Epoch ms of the cycle `now` at which this position first wanted a judgement
   * and was refused a slot; null when it is not waiting. The fairness tie-break
   * after "last judged" — see {@link SentinelCycleService.startForUser}.
   */
  wantedSince: number | null;
  /**
   * Exit discipline §4: the in-process half of the noise-floor ratchet (armed,
   * the last armed level, the entry it was armed against). The durable half is
   * the last live packet — see `storedNoiseFloor`.
   */
  noiseFloor: { armed: boolean; level: number | null; entry: number | null };
  /**
   * FLOOR_HARD_EXIT: the in-process half of the position's fixed references (best point, floor arm
   * point); the durable half is the last live packet's money.anchors — see cycle-anchors.ts.
   */
  anchors?: AnchorMemory;
  /** FLOOR_HARD_EXIT: the hard-floor confirmation run and the last fire (hard-floor.ts). Memory only. */
  hardFloor?: HardFloorMemo;
  /**
   * EXECUTABLE-PRICE CONFIRM: the contract's day volume (hub) at the FIRST read of the current hard-floor
   * confirmation run — the volume fallback's "before". Memory only.
   */
  hardFloorExecVol?: number | null;
  /** HARD_LOSS_EXIT confirmation memo (hardLossFor). */
  hardLoss?: HardFloorMemo;
  /** HARD_LOSS_EXIT: epoch ms a loss held inside the noise band was last logged (once per 5 min). */
  hardLossHeldLoggedAt?: number;
  /** SPIKE BANK (cycle-spike.ts): the in-process half of the latch (previous best, window prices). */
  spike?: SpikeMemory;
  /** FLOOR_HARD_EXIT: epoch ms a held position's suppressed trip was last logged (once per 30 min). */
  hardFloorHeldLoggedAt?: number;
  /** Last time a floor break held as noise (FLOOR_NOISE_CONFIRM_N) was logged — rate-limited like the HELD log. */
  hardFloorNoiseLoggedAt?: number;
  /**
   * TARGET_LADDER (exit-discipline/target-ladder.ts): the position's targets — FROZEN once set, so a manual
   * trade's R never drifts with a later stop — the ratcheted ladder stop, and the exit's confirmation run.
   * Durable halves: the targets and the stop ride on every packet's money.ladder (restored from the last live
   * verdict after a restart), and the stage is read from the tracker's holdingHigh / holdingLow.
   */
  ladder?: LadderMemo;
  /** News & events v2 edge-trigger memory (R4): fresh own-instrument article ids already fired on. */
  newsSeen?: Set<string>;
  /** News & events v2 edge-trigger memory (R4): event ids already fired (or, in observe, logged) as event-near. */
  eventsFired?: Set<string>;
  /** News & events v2 edge-trigger memory (R4): epoch ms of the last news-hit fire, for the cooldown. */
  lastNewsFireAt?: number;
  /**
   * Re-judge suppression: per suppressible fire name, the state when a judgement
   * on that fire was last RECORDED. See rejudge-suppression.ts.
   */
  rejudge?: Record<string, RejudgeSnapshot>;
  /** Futile re-judge: the blocking exit attempt last seen and the qty then. See futile-rejudge.ts. */
  blockedExit?: BlockedExitMemo;
  /** Futile re-judge: epoch ms the held-position line was last logged (once per 30 min). */
  heldLoggedAt?: number;
  /**
   * Judge gate: fresh headline ids already put in front of the judge (recorded
   * once a judgement is RECORDED). Pruned to the currently fresh ids each pass, so
   * it stays small. Memory only: a restart costs at most one repeat look.
   */
  newsJudged?: Set<string>;
  /**
   * Judge gate, green-to-red (judge-gate.ts): for the peak `peak`, whether a judgement has already
   * been RECORDED on the red state (`red`) and on a giveback from that green peak (`giveback`).
   * A new peak starts a fresh episode. Memory only: a restart costs at most one repeat look.
   */
  g2r?: { peak: number; red: boolean; giveback: boolean };
  /** Owner alerts: epoch ms (cycle clock) of the last observe-only EXIT_NOW alert — at most one per 30 min. */
  ownerExitAlertAt?: number;
  /** Exit authority: cycle-clock ms the last forced alarm look was dispatched (TRACKER_WAKE_MIN_GAP_MS apart). Memory only. */
  alarmLookAt?: number;
  /** Authority drill: the id of the drill alarm the last forced look answered — that look's EXIT_NOW is advisory. Memory only. */
  drillAlarmId?: string;
}

/**
 * FLOOR_CONFIRM_BASIS (M0 F8): the unit the hard floor's underlying confirm is read in. `1m` (default): the
 * underlying's 1-minute N, exactly as before. `n15`: the underlying's N15 (tick.underlyingN15 — the source the hard
 * loss band reads); a tick without one keeps the 1-minute unit, so the flag can never fall back to the price-only rule.
 */
export function floorConfirmUnit(cfg: ExitDisciplineConfig | null | undefined, tick: Pick<TickReading, 'noise' | 'underlyingN15'>): { n: number | null; label: 'N' | 'N15' } {
  const n1 = tick.noise?.underlying1m?.n ?? null;
  if (floorConfirmBasisOf(cfg) !== 'n15') return { n: n1, label: 'N' };
  const n15 = tick.underlyingN15;
  return typeof n15 === 'number' && Number.isFinite(n15) && n15 > 0 ? { n: n15, label: 'N15' } : { n: n1, label: 'N' };
}

/** TARGET_LADDER: the per-position memory (see `TrackerState.ladder`). */
interface LadderMemo {
  /** The entry the plan was set against: a repaired cost basis voids it (targets are re-set). */
  entry: number;
  plan: LadderPlan | null;
  /** Cycle-clock ms before which a missing plan is not asked for again. */
  retryAt: number;
  stop: number | null;
  confirm?: HardFloorMemo;
  heldLoggedAt?: number;
  /** FLOOR_CONFIRM_BASIS=n15: cycle-clock ms the profit lock's noise hold was last logged. */
  noiseLoggedAt?: number;
  /** EXECUTABLE-PRICE CONFIRM: the contract's day volume at the first read of the current confirmation run. */
  execVol?: number | null;
  /** EXECUTABLE-PRICE CONFIRM: `confirm.firedAt` before the latest fire — restored when the fire is held. */
  execPrevFiredAt?: number | null;
}

/** A confirmed hard-floor / hard-loss exit (hardFloorFor / hardLossFor → recordHardFloorExit). */
interface HardExit {
  reading: HardFloorReading;
  floor: number;
  netPnl: number;
  /**
   * EXECUTABLE-PRICE CONFIRM context — set only for a REAL position's floor rule (never MAX_LOSS, never paper):
   * the reading's input (re-read at the bid / ask), the memo's firedAt before this fire (restored on a hold),
   * and the day volume at the confirmation run's first read.
   */
  exec?: { input: HardFloorInput; prevFiredAt: number | null; volumeBefore: number | null };
}

/** TARGET_LADDER: a position whose targets cannot be set yet is asked again this often. */
export const LADDER_RETRY_MS = 60_000;
/** TARGET_LADDER: the rule's fire name (packet trigger, verdict triggeredBy). */
export const TARGET_LADDER_FIRE = 'target-ladder';
/** TARGET_LADDER: the promptVersion of a rule verdict (no prompt wrote it). */
export const TARGET_LADDER_STAMP = 'rule:target-ladder/1';
/** TARGET_LADDER: every rule verdict's reason starts with this (the executor row's verdictReason). */
export const TARGET_LADDER_REASON_PREFIX = 'TARGET_LADDER (code rule, not a judgement)';

/** The last live packet's `money.ladder` (restart memory), or null. Never throws on odd JSON. */
export function storedLadder(last: { packet?: unknown } | undefined | null): PacketLadder | null {
  const l = (last?.packet as { money?: { ladder?: unknown } } | undefined)?.money?.ladder as Partial<PacketLadder> | undefined;
  if (!l || typeof l !== 'object' || l.v !== 1 || !Array.isArray(l.targets) || typeof l.entry !== 'number') return null;
  return l as PacketLadder;
}

/** Owner alerts: an observe-only EXIT_NOW is re-sent at most this often per position. */
export const OWNER_EXIT_ALERT_EVERY_MS = 30 * 60_000;

/** Judge gate: no new judgement on a position this soon after its latest recorded verdict (see evaluateOne). */
export const MIN_REJUDGE_GAP_MS = 60_000;
/** The looks {@link MIN_REJUDGE_GAP_MS} never delays: the EXIT_NOW confirmation, the deadline look and the alarm look. */
const GAP_EXEMPT_FIRES: ReadonlySet<string> = new Set(['exit-confirm', SQUARE_OFF_DUE, ALARM_FIRE]);

/** FLOOR_HARD_EXIT: the rule's fire name (packet trigger, verdict triggeredBy). */
export const FLOOR_HARD_EXIT_FIRE = 'floor-hard-exit';
/**
 * FLOOR_HARD_EXIT: the promptVersion of a rule verdict — no prompt wrote it, and a stamp that looked
 * like a judge's would let the replay and the scorecards blame the prompt for a code rule.
 */
export const FLOOR_HARD_EXIT_STAMP = 'rule:floor-hard/1';
/** FLOOR_HARD_EXIT: every rule verdict's reason starts with this (the executor row's verdictReason). */
export const FLOOR_HARD_EXIT_REASON_PREFIX = 'FLOOR_HARD_EXIT (code rule, not a judgement)';
/** HARD_LOSS_EXIT: a loss held inside the ₹limit–₹cap noise band is logged at most this often per position. */
export const HARD_LOSS_HELD_LOG_MS = 5 * 60_000;

/** Discipline off: used when no EXIT_DISCIPLINE_CONFIG is bound, so the cycle behaves exactly as before. */
const DISCIPLINE_OFF = parseExitDisciplineConfig({ EXIT_DISCIPLINE_ENABLED: 'false' });

/** Futile re-judge, per pass: the latest exit attempt per tracker (one read) and what was suppressed. */
interface FutilePass {
  attempts: Map<string, ExitAttempt>;
  tally: Partial<Record<FutileCause, number>>;
}

/** A position the sensor pass decided to judge, waiting for the dispatch phase. */
interface JudgeCandidate {
  index: number;
  entry: RosterEntry;
  state: TrackerState;
  tick: TickReading;
  walls: { now: WallPair | null; prev: WallPair | null };
  wallsAt: string | null;
  greenFloorArmedLatched: boolean;
  decision: TripwireResult;
  /** When the agent last judged it (its latest verdict row), or null if never. */
  lastJudgedAt: number | null;
  /** This pass's re-judge baseline, stored for the fires judged once the verdict is recorded. */
  rejudgeSnap: RejudgeSnapshot;
  /** Judge gate: the packet's held marker / sinceLastVerdict delta (undefined ⇒ the build call is unchanged). */
  review?: PacketReview;
  /** Judge gate: the fresh headline ids this judgement shows, marked judged once it is recorded. */
  newsIds?: string[];
  /** Judge gate, green-to-red: the episode state this judgement answers, marked spent once it is recorded. */
  g2r?: { peak: number; greenToRed: boolean; peakGreen: boolean };
}

/** One judgement in flight: its promise, and the fire names it was asked about. */
interface InFlight {
  job: Promise<JudgeOutcome>;
  fires: Set<string>;
}

/**
 * Stage 0 orchestration: roster -> tripwires -> packet -> agent -> record.
 *
 * There is deliberately no executor here and no import of TradeExecutionService.
 * Shadow mode is the full system with the last wire cut, and the cut is
 * STRUCTURAL: not a `dryRun` flag, not a config key, not a boolean that a future
 * change could flip by accident or that a bug could flip by surprise. Nothing in
 * this file's dependency graph can place an order, so no code path through it
 * can either. Turning shadow mode off in Stage 1 must be a deliberate edit that
 * adds an executor and shows up in review as one.
 */
@Injectable()
export class SentinelCycleService {
  private readonly logger = new Logger(SentinelCycleService.name);
  /** FLOOR_EXEC_PRICE_CONFIRM typo warned once. */
  private execModeWarned = false;

  /**
   * Per-tracker carry-over, keyed by trackerId. Pruned to the live roster at the
   * end of every run, so a closed position's state does not accumulate.
   */
  private readonly state = new Map<string, TrackerState>();
  /** PROFIT LOCK on every real ladder (target-ladder.ts); read once at boot. Null = off. */
  private readonly profitLock = parseProfitLockConfig(process.env);

  /** Trackers already warned about a missing cash underlying — warn once, not per tick. */
  private readonly warnedMissingUnderlying = new Set<string>();

  /**
   * Judgements in flight, keyed by trackerId — AT MOST ONE PER POSITION.
   *
   * Deliberately NOT part of `TrackerState`: `prune` drops a tracker's state when
   * it leaves the roster, and a position that left and came back while its old
   * judgement was still running must not get a second one beside it. An entry
   * is removed only when its own job settles. Its size is the global count
   * {@link JUDGE_CONCURRENCY} caps.
   *
   * THE STATE-OWNERSHIP SPLIT that makes detaching safe. While a job is in flight
   * it is the ONLY writer of its position's `thesis`, `agentFailures` and
   * `agentRetryAt`; the per-tick sensor pass writes only `greenFloorArmed`, `oi`
   * and `oiEvaluatedKey`, and merely READS `agentRetryAt`. The two never write the
   * same field, and one-in-flight-per-position means two jobs never do either.
   */
  private readonly judging = new Map<string, InFlight>();

  /**
   * The cap `judging.size` is held to: {@link JUDGE_CONCURRENCY} (2) unless AI agents are on, then the
   * registry's `sentinel.judge` concurrency. Overnight work gets this minus {@link LIVE_RESERVED_SLOTS}.
   */
  private readonly judgeCap: number = sentinelJudgeConcurrency(process.env);

  /** Overnight reviews waiting for a slot — see {@link runShared}. */
  private readonly slotWaiters: Array<() => void> = [];

  /** Bulkhead: jobs in the signal lane (own cap {@link SIGNAL_LANE_SLOTS}), and their waiters. */
  private readonly signalLane = new Set<string>();
  private readonly signalWaiters: Array<() => void> = [];

  /** Real positions' last completed sensor pass, for the owner's "sentinel blind" alert. */
  private readonly blind = new BlindWatch();
  /** Per-position sensor passes still running (started at, ms) — a stuck one is skipped, never doubled. */
  private readonly sensorRunning = new Map<string, number>();
  /**
   * The desk manager's real positions as of the latest pass (ports/manager-trackers.port.ts): the flat
   * HARD_LOSS_EXIT_RUPEES does not cut them, the class ceiling still does. Refreshed every pass; a failed
   * read is an empty set (the flat rule applies). Keyed by user.
   */
  private readonly managerTracked = new Map<string, ReadonlySet<string>>();

  /** The latest roster entry per tracker (refreshed every user pass), for the exit authority's HARD_LOSS_PROBE. */
  private readonly rosterEntries = new Map<string, RosterEntry>();

  /** When the concurrency cap was last reported, so a full cap logs once a minute, not per tick. */
  private capReportedAt = 0;

  constructor(
    // Narrowed to what the cycle calls, with the class as the DI token, so the paper
    // sentinel (paper/paper-sentinel.service.ts) can run this SAME cycle over its own
    // roster and its own look table — never sentinel_verdicts.
    @Inject(RosterService) private readonly roster: CycleRoster,
    private readonly tripwires: TripwireService,
    private readonly packets: ContextPacketService,
    private readonly thesis: ThesisService,
    private readonly agent: SentinelAgentService,
    @Inject(SentinelVerdictRepository) private readonly verdicts: CycleVerdicts,
    private readonly oiWalls: OiWallSnapshotService,
    @Inject(TICK_SOURCE) private readonly ticks: TickSource,
    // Part B (price triggers, R14): per-tracker context for price-only sensors on
    // hub ticks between passes. Optional so specs and a module without it are unaffected.
    @Optional() private readonly sensorBook?: TickSensorBook,
    // Exit discipline (docs/superpowers/specs/2026-10-14-exit-discipline-design.md).
    // Optional: absent ⇒ discipline off, the fixed floor and the 40 % giveback as before.
    @Optional() @Inject(EXIT_DISCIPLINE_CONFIG) private readonly discipline?: ExitDisciplineConfig,
    // News & events v2 (docs/superpowers/specs/2026-10-16-news-events-design.md). All
    // optional: absent ⇒ the sensor input is exactly today's (no new keys).
    @Optional() private readonly newsWatch?: NewsWatchBook,
    @Optional() @Inject(NEWS_EVENTS_CONFIG) private readonly newsCfg?: NewsEventsConfig,
    @Optional() @Inject(MARKET_EVENTS) private readonly events?: EventsReader,
    // Re-judge suppression. Optional: absent ⇒ off, every repeat fire wakes the judge as before.
    @Optional() @Inject(REJUDGE_CONFIG) private readonly rejudgeCfg?: RejudgeConfig,
    // Futile re-judge suppression (held positions, exits that cannot run). Optional:
    // absent ⇒ off. The reader is a READ-ONLY view of ai_exit_executions.
    @Optional() @Inject(FUTILE_REJUDGE_CONFIG) private readonly futileCfg?: FutileRejudgeConfig,
    @Optional() @Inject(EXIT_ATTEMPTS) private readonly exitAttempts?: ExitAttemptReader,
    // Judge gate (held heartbeat-only, the 15-min rate cap + its bypasses, tier
    // upgrade, the packet delta). Optional: absent ⇒ off, exactly as before.
    @Optional() @Inject(JUDGE_GATE_CONFIG) private readonly gateCfg?: JudgeGateConfig,
    // Owner alerts (ports/owner-alerts.port.ts): a LIVE cash position's square-off decision or
    // EXIT_NOW, which nothing automatic carries out. Optional: absent ⇒ no alerts (the paper
    // cycle is built without one). Fire-and-forget — it can never fail a judgement.
    @Optional() @Inject(OWNER_ALERTS) private readonly ownerAlerts?: OwnerAlertPort,
    // Target ladder for real positions (ports/ladder-plans.port.ts). Optional: absent or null (the paper
    // cycle, TARGET_LADDER=off) ⇒ no ladder — every packet and exit exactly as before.
    @Optional() @Inject(LADDER_PLANS) private readonly ladderPlans?: LadderPlanReader | null,
    // Intraday carry (2026-11-04, ports/close-products.port.ts): the position's product and its
    // CARRY/EXIT close window. Optional: absent ⇒ product unknown, every look exactly as before.
    @Optional() @Inject(CLOSE_PRODUCTS) private readonly closeProducts?: CloseProductLookup | null,
    // Desk manager (2026-11-26, ports/manager-trackers.port.ts): its positions skip the flat ₹ hard-loss exit,
    // never the class ceiling. Optional: absent ⇒ every position exactly as before.
    @Optional() @Inject(MANAGER_TRACKERS) private readonly managerTrackers?: ManagerTrackerLookup | null,
    // Trade agent exit authority (2026-11-27, exit-authority.tokens.ts): with the authority live, a code rule that would
    // have sold a LIVE trade raises an alarm instead of an EXIT_NOW, the alarm forces the agent's look, and the packet
    // carries the alarm and the supreme's brief. Optional: absent (the paper cycle) or not live ⇒ exactly as before.
    @Optional() @Inject(TRADE_ALARMS) private readonly alarms?: TradeAlarmsPort | null,
    @Optional() @Inject(AUTHORITY_STATE) private readonly authority?: AuthorityStatePort | null,
    @Optional() @Inject(TRADE_BRIEFS) private readonly briefs?: TradeBriefsPort | null,
    // The alarm look's fresh chart read (alarm-chart.ts): closed 5m / 15m bars + N15 of the underlying, a DB read.
    // Absent ⇒ the packet's alarm.chart says unavailable; never read with the authority off.
    @Optional() @Inject(ALARM_CHART_READER) private readonly alarmChart?: AlarmChartReader | null,
    // Zone watch (2026-12-04): reads memory only, never waits. The agent is woken and shown what forAgent allows.
    @Optional() private readonly zoneWatch?: ZoneWatchService,
  ) {}

  /**
   * Exit authority: `alarm.chart` for a live alarm look — readChart on the underlying's closed bars, bounded by
   * ALARM_CHART_TIMEOUT_MS. Never throws: any failure is `{ unavailable: '<why>' }`.
   */
  private async alarmChartFor(entry: RosterEntry, tick: TickReading, thesis: EnsuredThesis | null, now: Date): Promise<PacketAlarmChart> {
    if (!this.alarmChart) return { unavailable: 'no chart reader is bound in this process' };
    try {
      const data = await withTimeout(
        this.alarmChart.read(entry.trackerId, now),
        ALARM_CHART_TIMEOUT_MS,
        () => new Error(`the chart read timed out after ${ALARM_CHART_TIMEOUT_MS / 1000} s`),
      );
      if (!data) return { unavailable: "the position's underlying could not be resolved or its bars could not be read" };
      if (data.bars5.length === 0 && data.bars15.length === 0) return { unavailable: `no closed 5m / 15m session bars stored for ${data.ref.symbol}` };
      return alarmChartBlock(data, {
        bull: exposureOf(entry.symbol, tick.side) === 'BULLISH',
        underlyingNow: tick.underlyingLtp,
        invalidation: thesis?.invalidation ?? null,
        bestUnderlying: tick.anchors?.best?.underlying ?? null,
        k15: cutLossK15(process.env) ?? 1.5,
        now,
      });
    } catch (err) {
      return { unavailable: `chart read failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300) };
    }
  }

  /** Trade agent exit authority applies to this trade: ports bound, the authority live, a LIVE (never paper) tracker. */
  private authorityLive(entry: { trackerId: string }): boolean {
    return !!this.alarms && !isPaperTracker(entry.trackerId) && this.authority?.isLive() === true;
  }

  /**
   * Trade agent exit authority: the ONE place a code rule's sell is decided. Not live (or paper) ⇒ `recordToday`,
   * the rule's EXIT_NOW exactly as before. Live ⇒ the alarm instead: no EXIT_NOW is written, the trade's agent is
   * woken and must look (the forced alarm look). Every confirmation and exec-confirm check runs BEFORE this call,
   * unchanged. A rejection is the caller's to handle, exactly like a failed verdict write.
   */
  private async ruleExit(
    entry: RosterEntry,
    kind: RaiseAlarm['rule'],
    recordToday: () => Promise<unknown>,
    alarm: () => RaiseAlarm,
    now: Date,
  ): Promise<'recorded' | 'alarmed'> {
    if (!this.authorityLive(entry)) {
      await recordToday();
      return 'recorded';
    }
    const a = alarm();
    const row = await this.alarms!.raise(a, now);
    this.logger.warn(
      `[exit-authority] ${kind} alarm ${row ? `raised (${row.id})` : 'deduped (an open alarm already covers it)'} — ${entry.symbol} ` +
        `(tracker ${entry.trackerId}): no EXIT_NOW written, the trade agent decides; would have: ${a.wouldHave.slice(0, 200)}`,
    );
    return 'alarmed';
  }

  /** Exit authority: this pass's open alarms for the user's LIVE trackers — ONE read per pass. Never throws (a failed read is none). */
  private async openAlarmsFor(entries: readonly RosterEntry[]): Promise<Map<string, AlarmRow[]>> {
    const out = new Map<string, AlarmRow[]>();
    if (!this.alarms || this.authority?.isLive() !== true) return out;
    const ids = entries.filter((e) => e.watched && !isPaperTracker(e.trackerId)).map((e) => e.trackerId);
    if (ids.length === 0) return out;
    try {
      for (const a of await this.alarms.openForTrackers(ids)) out.set(a.trackerId, [...(out.get(a.trackerId) ?? []), a]);
    } catch (err) {
      this.logger.warn(`[exit-authority] open-alarm read failed — no forced alarm look this pass: ${err instanceof Error ? err.message : String(err)}`);
    }
    return out;
  }

  /** Exit authority: the supreme's brief for this trade, or null. Never throws (a failed read is "no brief"). */
  private async briefFor(entry: RosterEntry): Promise<string | null> {
    if (!this.briefs) return null;
    try {
      return (await this.briefs.briefFor(entry.trackerId)) ?? null;
    } catch (err) {
      this.logger.warn(`[exit-authority] brief read failed for ${entry.symbol} (tracker ${entry.trackerId}) — judged without it: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** Woken trackers (SentinelRunnerService.wakeTracker): logged on their next pass. Memory only. */
  private readonly alarmWakes = new Map<string, string>();

  /** Exit authority (TrackerWakePort, via the runner): mark a tracker woken by an alarm; its next pass forces the look if owed. */
  markAlarmWake(trackerId: string, why: string): void {
    this.alarmWakes.set(trackerId, why);
  }

  /**
   * Which of this pass's real positions the desk manager opened. Never throws: a failed lookup is an empty
   * set, so the flat hard-loss rule keeps applying (fail safe).
   */
  private async refreshManagerTracked(userId: string, entries: readonly RosterEntry[]): Promise<void> {
    if (!this.managerTrackers) return;
    const ids = entries.filter((e) => !isPaperTracker(e.trackerId)).map((e) => e.trackerId);
    if (ids.length === 0) {
      this.managerTracked.set(userId, new Set());
      return;
    }
    try {
      this.managerTracked.set(userId, new Set(await this.managerTrackers.managerTrackerIds(ids)));
    } catch (err) {
      this.managerTracked.set(userId, new Set());
      this.logger.warn(
        `[hard-loss] manager-tracker lookup failed — the flat hard-loss exit applies to every position this pass: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * HARD_LOSS for a desk-manager position: the flat ₹limit and its noise band are dropped and only the cap (the
   * class catastrophe floor) is left, as a plain rule. Without a cap the config is unchanged (never uncapped).
   */
  private hardLossCfgFor(entry: RosterEntry, cfg: HardLossConfig): HardLossConfig {
    if (!this.managerTracked.get(entry.userId)?.has(entry.trackerId) || cfg.limit === null || cfg.cap === null) return cfg;
    return { limit: cfg.cap, cap: cfg.cap, noiseN: null };
  }

  /** A desk-manager position trips only at the cap, so its trip is labelled CAP (the class ceiling), not the ₹ exit. */
  private managerCapBand<R extends { trip: boolean; band: string | null; limit: number | null; cap: number | null }>(entry: RosterEntry, r: R): R {
    const capOnly = r.cap !== null && r.limit === r.cap && this.managerTracked.get(entry.userId)?.has(entry.trackerId) === true;
    return r.trip && capOnly ? { ...r, band: 'CAP' } : r;
  }

  /** The position's close context (product + carry window). Never throws: a faulty lookup is "unknown". */
  private closeContextFor(entry: RosterEntry): CloseContext {
    try {
      return this.closeProducts?.closeContextFor(entry) ?? NO_CLOSE_CONTEXT;
    } catch {
      return NO_CLOSE_CONTEXT;
    }
  }

  /**
   * One full cycle, judgements included: resolves only once every judgement this
   * pass started has been recorded (or has failed), with them counted in the
   * report. Kept for callers that want a finished cycle — tests, a manual run.
   * The scheduler uses {@link startForUser} so a slow judgement cannot hold up
   * the next tick.
   */
  async runForUser(userId: string, now: Date = new Date()): Promise<CycleReport> {
    return (await this.startForUser(userId, now)).settled;
  }

  /**
   * The cheap per-tick pass — roster, tick, latch, OI capture, sensors — with
   * every judgement it decides on DISPATCHED rather than awaited.
   *
   * Resolves as soon as the sensor pass is done. `report` counts what that pass
   * settled (skipped, unwatched, failed ticks); `pending` judgements were started
   * and are counted into `settled`'s report — evaluated or failed — when they
   * finish. `settled` never rejects. Rejects only when the roster cannot be read,
   * exactly like {@link runForUser}.
   */
  async startForUser(
    userId: string,
    now: Date = new Date(),
  ): Promise<{ report: CycleReport; pending: number; settled: Promise<CycleReport> }> {
    const entries = await this.roster.build(userId);
    this.rememberRoster(userId, entries);
    await this.refreshManagerTracked(userId, entries);
    const report: CycleReport = { evaluated: 0, skipped: 0, failed: 0, unwatched: 0 };
    const jobs: Array<Promise<JudgeOutcome>> = [];
    const candidates: JudgeCandidate[] = [];
    const suppressed: Record<string, number> = {};
    const futile: FutilePass = { attempts: await this.exitAttemptsFor(entries, now), tally: {} };
    // Exit authority: the open alarms for this pass (an empty map when the authority is off — no read at all).
    const openAlarms = await this.openAlarmsFor(entries);

    for (const [index, entry] of entries.entries()) {
      if (!entry.watched) {
        report.unwatched += 1;
        this.logger.warn(`UNWATCHED: ${entry.symbol} (${entry.reason})`);
        continue;
      }

      // One bad position must not blind the sentinel to the other four. The
      // runner's per-sensor isolation is the inner layer of this; the whole of a
      // position's work — tick, walls, packet, agent, write — is the outer one.
      // Bulkhead: a position whose previous pass is still stuck is skipped (loudly), never run twice.
      const stuckSince = this.sensorRunning.get(entry.trackerId);
      if (stuckSince !== undefined) {
        report.failed += 1;
        this.logger.error(
          `sentinel pass for ${entry.symbol} skipped: its previous pass started ${Math.round((Date.now() - stuckSince) / 1000)} s ago and has not finished (a broker or data call is not answering)`,
        );
        void this.rescueHardLoss(entry, now); // the stuck pass cannot run its hard-loss check: the fast guard does
        this.noteBlind(entry, false);
        continue;
      }
      let passOk = false;
      try {
        // A hard-floor exit (FLOOR_HARD_EXIT) is recorded detached into `jobs` beside the judgements.
        const started = Date.now();
        this.sensorRunning.set(entry.trackerId, started);
        // Live positions: their broker history calls go ahead of background work (historical-priority).
        const run = () => this.evaluateOne(entry, index, now, report, suppressed, futile, jobs, openAlarms);
        const pass = isPaperTracker(entry.trackerId) ? run() : asLive(run);
        void pass.then(
          () => this.sensorRunning.get(entry.trackerId) === started && this.sensorRunning.delete(entry.trackerId),
          () => this.sensorRunning.get(entry.trackerId) === started && this.sensorRunning.delete(entry.trackerId),
        );
        const candidate = await withTimeout(
          pass,
          SENSOR_PASS_TIMEOUT_MS,
          () => new Error(`sensor pass timed out after ${SENSOR_PASS_TIMEOUT_MS / 1000} s (a broker or data call did not answer) — the cycle moved on`),
        );
        if (candidate) candidates.push(candidate);
        passOk = true;
      } catch (err) {
        report.failed += 1;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`sentinel cycle failed for ${entry.symbol}: ${message}`);
        // The full pass never reached its hard-loss check: the fast guard runs it on the contract price alone.
        if (message.startsWith('sensor pass timed out')) void this.rescueHardLoss(entry, now);
      }
      this.noteBlind(entry, passOk);
    }
    this.blind.keepOnly(new Set(entries.map((e) => e.trackerId)));

    // Re-judge suppression: ONE aggregated line per pass, never one per position.
    const suppressedTotal = Object.values(suppressed).reduce((a, b) => a + b, 0);
    if (suppressedTotal > 0) {
      const by = Object.entries(suppressed).map(([k, v]) => `${k}=${v}`).join(', ');
      this.logger.log(`[rejudge] suppressed ${suppressedTotal} unchanged repeat wake(s) for user ${userId} (${by})`);
    }
    const futileTotal = Object.values(futile.tally).reduce((a, b) => a + b, 0);
    if (futileTotal > 0) {
      const by = Object.entries(futile.tally).map(([k, v]) => `${k}=${v}`).join(', ');
      this.logger.log(`[rejudge] suppressed ${futileTotal} futile wake(s) for user ${userId} (${by})`);
    }

    this.prune(
      // Prune on the tenants the ENTRIES claim, not only on the argument: an
      // entry whose userId differs from the argument stores its state under that
      // userId, and pruning on the argument alone would never reach it. The
      // argument is included so that an EMPTY roster — every position closed —
      // still clears this user's state.
      new Set([userId, ...entries.map((e) => e.userId)]),
      new Set(entries.map((e) => e.trackerId)),
      // Part B: only WATCHED entries keep a tick-sensor context — an unwatched one
      // is skipped by every pass, so a tick wake for it would be a wasted pass.
      new Set(entries.filter((e) => e.watched).map((e) => e.trackerId)),
    );

    // DISPATCH, MOST URGENT AND LONGEST-WAITING FIRST. Slots are scarce
    // (JUDGE_CONCURRENCY) and skipped rather than queued, so whoever is offered a
    // free slot first wins it. Offered in roster order, the first rows would take
    // every slot freed and a later position could wait indefinitely. So: a
    // position with a FIRE (fresh or carried) ahead of heartbeat-only ones — a
    // broken level outranks a routine look — and within each group never judged
    // first, then the oldest last verdict, then whoever has been refused a slot
    // the longest; roster order only breaks a full tie.
    // The deadline look first of all: it is the one judgement that cannot wait for a later tick (the forced
    // alarm look ranks with it: a code rule wanted this trade sold and nothing sells it without the agent).
    const fired = (c: JudgeCandidate) =>
      c.decision.fires.some((f) => f.name === SQUARE_OFF_DUE || f.name === ALARM_FIRE) ? 0 : c.decision.fires.length > 0 ? 1 : 2;
    candidates.sort(
      (a, b) =>
        fired(a) - fired(b) ||
        (a.lastJudgedAt ?? -Infinity) - (b.lastJudgedAt ?? -Infinity) ||
        (a.state.wantedSince ?? now.getTime()) - (b.state.wantedSince ?? now.getTime()) ||
        a.index - b.index,
    );
    for (const c of candidates) {
      if (this.judging.size >= this.judgeCap) {
        // Skipped, not queued: see JUDGE_CONCURRENCY. `oiEvaluatedKey` is NOT
        // recorded — the agent was not woken, so an unseen wall shift can still
        // wake it — and the fires are carried so the next judgement includes them.
        report.skipped += 1;
        c.state.carriedFires = mergeFires(c.state.carriedFires, c.decision.fires);
        c.state.wantedSince ??= now.getTime();
        this.reportCapFull(c.entry);
        continue;
      }
      jobs.push(this.dispatch(c, now));
    }

    const sensed: CycleReport = { ...report };
    const settled = Promise.all(jobs).then((outcomes) => {
      const final: CycleReport = { ...sensed };
      for (const outcome of outcomes) final[outcome] += 1;
      return final;
    });
    return { report, pending: jobs.length, settled };
  }

  /**
   * OWNERSHIP IS NOT A GATE HERE, DELIBERATELY. An `OBSERVE_ONLY` entry — a
   * holding, or a position another engine already manages — is evaluated and its
   * verdict recorded exactly like a `SENTINEL` one. Stage 0 exists to measure the
   * quality of the judgement, and discarding the judgements on a third of the
   * roster would measure it on a biased sample.
   *
   * What that costs is that the agent can return `EXIT_NOW` on a holding the
   * roster describes as "observed, never closed". Harmless while nothing can
   * execute — but it is only harmless because of that, so the packet carries
   * `position.ownership` and every verdict is attributable to it. Two readers
   * depend on that: Task 13 must be able to score acted-upon and never-actionable
   * verdicts separately, and STAGE 1 MUST KEY ITS EXECUTOR OFF `ownership`, NOT
   * OFF `watched` — watched means "worth looking at", never "ours to close".
   */
  private async evaluateOne(
    entry: RosterEntry,
    index: number,
    now: Date,
    report: CycleReport,
    suppressedTally: Record<string, number> = {},
    futile: FutilePass = { attempts: new Map(), tally: {} },
    ruleJobs: Array<Promise<JudgeOutcome>> = [],
    openAlarms: ReadonlyMap<string, AlarmRow[]> = NO_ALARMS,
  ): Promise<JudgeCandidate | null> {
    const raw = await this.ticks.tickFor(entry.trackerId);
    const tick = withCashUnderlying(raw);
    // Identity, not value: `withCashUnderlying` returns the same object when it
    // had nothing to repair. A tick source that never sets `underlyingLtp` would
    // otherwise look permanently healthy behind the repair.
    if (tick !== raw) this.warnMissingUnderlying(entry);

    // Exit discipline §5: the giveback sensor's noise rule, for this pass AND the
    // hub-tick sensors. Null when off or unmeasured (⇒ the 40 % rule, as before).
    const noiseInput =
      this.discipline?.enabled && tick.noise?.contract
        ? { n: tick.noise.contract.n, armN: this.discipline.floorArmN, givebackN: this.discipline.givebackN }
        : null;

    // Part B: the price-only sensors' context for hub ticks between passes. Memory only.
    const seed = this.sensorBook ? sensorSeed(entry, tick, noiseInput) : null;
    if (seed) this.sensorBook!.upsert(seed);

    // News & events v2: which open positions the push-wake service may wake (memory only).
    if (this.newsWatch && this.newsCfg?.computing && tick.structureSymbol) {
      const p = newsPositionOf(tick.structureSymbol, entry.exchange, tick.expiry);
      if (!('unresolved' in p)) {
        this.newsWatch.upsert({
          trackerId: entry.trackerId,
          userId: entry.userId,
          symbol: entry.symbol,
          exchange: String(entry.exchange).toUpperCase(),
          instrumentKeys: instrumentKeysOf(p),
        });
      }
    }

    // LIVE-ONLY: an overnight-review row is not a live look (see recentForTracker).
    // With exit discipline on, enough rows to count a run of EXIT_NOWs for the
    // exit-confirm re-look (§7); otherwise exactly the one row, as before.
    // 2026-11-28: a window of RECENT_LOOK_WINDOW rows, so desk-manager / rule rows cannot crowd the agent's own
    // last look out of it (`lastAgent` below); the exit-confirm run still reads only its first N rows.
    const confirmRows = this.discipline?.enabled ? EXIT_CONFIRM_MAX_RELOOKS + 1 : 1;
    const recent = await this.verdicts.recentForTracker(
      entry.trackerId,
      Math.max(confirmRows, RECENT_LOOK_WINDOW),
      { liveOnly: true },
    );
    const last = recent[0];
    // The AGENT's last look (supreme fixes 2026-11-28): the heartbeat clock, the judge gate's rate cap / held clock /
    // review time and the 1-min re-judge gap measure from it, so a desk-manager HOLD/TIGHTEN row or a code-rule row
    // never resets them (prod CRUDEOIL 2026-11-27: the 15:24 desk row pushed the next look to 15:40).
    const lastAgent = recent.find(isAgentLookRow);

    // The ratchet is updated BEFORE the skip decision, deliberately: a floor that
    // arms on a quiet tick and pulls back before the next evaluation has still
    // armed, and the agent must not be shown it un-arming.
    // Final review item 10: from the AGENT's last row — a desk-manager / rule row's packet is not the agent's money block.
    const greenFloorArmedLatched = this.armedLatch(entry, tick, lastAgent);

    // Exit discipline §4: the noise-aware floor, ratcheted like the latch above
    // (in-process memory + the last live packet). Null when discipline is off or
    // N is unknown — the fixed floor then stays in charge, exactly as before.
    // SPIKE BANK (cycle-spike.ts): a fast new best latches the tighter trail BEFORE the floor is solved,
    // so the floor this pass already trails by it. Durable half: the last live packet's money.spike.
    const spikeSolve = solveCycleSpike({
      cfg: this.discipline ?? DISCIPLINE_OFF,
      side: tick.side,
      entryPrice: tick.entryPrice,
      ltp: tick.ltp,
      peak: tick.side === 'LONG' ? tick.holdingHigh : tick.holdingLow,
      nContract: tick.noise?.contract?.n ?? null,
      bars: tick.contractBars ?? null,
      now,
      memory: this.stateFor(entry).spike ?? EMPTY_SPIKE,
      last,
      // The classifier plug (NoiseOpinion): nothing supplies one yet.
      noise: null,
    });
    this.stateFor(entry).spike = spikeSolve.memory;
    if (spikeSolve.block?.latched && spikeSolve.block.at === now.toISOString()) {
      this.logger.log(
        `[spike-bank] latched — ${entry.symbol} (tracker ${entry.trackerId}): ${spikeSolve.block.from} → ${spikeSolve.block.to} ` +
          `(${spikeSolve.block.riseN} N of ${spikeSolve.block.n}) inside ${spikeSolve.block.windowMin} min; the floor now trails by ${spikeSolve.trailN} N`,
      );
    }
    const floorSolve = solveCycleFloor({
      cfg: this.discipline ?? DISCIPLINE_OFF,
      trailN: spikeSolve.trailN,
      segment: tick.segment,
      side: tick.side,
      entryPrice: tick.entryPrice,
      qty: tick.qty,
      valueFactor: valueFactorOf(entry),
      holdingHigh: tick.holdingHigh,
      holdingLow: tick.holdingLow,
      // 2026-11-04: an unmeasured contract unit no longer drops the floor to the fixed ₹150 (cycle-floor.ts floorNoiseUnit).
      nContract: floorNoiseUnit(tick.noise?.contract?.n, tick.noise?.underlying1m?.n, entry.symbol).n,
      memory: this.stateFor(entry).noiseFloor,
      last,
    });
    this.stateFor(entry).noiseFloor = floorSolve.memory;
    // FLOOR_BROKER_SL (sentinel-executor reads it): this pass's noise floor. Memory only; publish never throws.
    FLOOR_STATE_BOARD.publish({
      trackerId: entry.trackerId, userId: entry.userId, symbol: entry.symbol, exchange: String(entry.exchange).toUpperCase(),
      ownership: entry.ownership, side: tick.side, entryPrice: tick.entryPrice, ltp: tick.ltp,
      floor: floorSolve.noiseFloor ? { basis: 'noise', armed: floorSolve.noiseFloor.armed, level: floorSolve.noiseFloor.level } : null,
      at: now.getTime(),
    });
    // What the heartbeat cadence reads: the noise floor's latch when it is in
    // charge, else the fixed one.
    const armedForCadence = floorSolve.noiseFloor ? floorSolve.noiseFloor.armed : greenFloorArmedLatched;
    // FLOOR_HARD_EXIT: the fixed references (best point, floor arm point), ratcheted like the floor —
    // updated every pass, so the packet and the hard-floor rule never measure from a verdict's price.
    const hardOn = !!this.discipline?.enabled && this.discipline.floorHardExit === true;
    const anchorSolve = hardOn
      ? solveCycleAnchors({
          side: tick.side,
          entryPrice: tick.entryPrice,
          ltp: tick.ltp,
          peak: tick.side === 'LONG' ? tick.holdingHigh : tick.holdingLow,
          underlying: tick.underlyingLtp,
          floorArmed: armedForCadence,
          now,
          memory: this.stateFor(entry).anchors ?? EMPTY_ANCHORS,
          last,
        })
      : null;
    if (anchorSolve) this.stateFor(entry).anchors = anchorSolve.memory;
    // TARGET_LADDER: the position's targets, stage and ladder stop — on the packet (display, the exit gate,
    // restart memory) and read by the ladder exit below. Null when no ladder applies (paper, observe-only…).
    const ladder = await this.ladderFor(entry, this.stateFor(entry), tick, last, now, anchorSolve?.anchors.best?.underlying ?? null);
    const tickF: TickReading = {
      ...tick,
      noiseFloor: floorSolve.noiseFloor,
      ...(anchorSolve ? { anchors: { ...anchorSolve.anchors, hardExitN: this.discipline!.floorHardExitN } } : {}),
      ...(ladder ? { ladder: ladder.block } : {}),
      ...(spikeSolve.block ? { spike: spikeSolve.block } : {}),
    };

    const zones = this.zoneWatch?.check(entry, tick, now) ?? null;
    const shown = this.zoneWatch?.forAgent(entry.trackerId, zones);
    if (shown) tickF.zones = shown as unknown as TickReading['zones'];

    const capture = await this.wallsFor(entry, tick, now);
    const walls = capture.walls;

    // News & events v2 sensor inputs: {} unless NEWS_EVENTS_V2_ENABLED=true.
    const newsIn = this.newsInputs(entry, tick, this.stateFor(entry), now);
    const tripwireIn: TripwireInput = {
        trackerId: entry.trackerId,
        symbol: entry.symbol,
        segment: tick.segment,
        side: tick.side,
        entryPrice: tick.entryPrice,
        qty: tick.qty,
        ltp: tick.ltp,
        underlyingLtp: tick.underlyingLtp,
        holdingHigh: tick.holdingHigh,
        holdingLow: tick.holdingLow,
        nearestSupport: tick.nearestSupport,
        nearestResistance: tick.nearestResistance,
        volumeRatio: tick.volumeRatio,
        oiWallNow: walls.now,
        oiWallPrev: walls.prev,
        freshNewsCount: tick.freshNewsCount,
        factorValues: tick.factorValues,
        // "Changed since I last LOOKED at this trade" — not since the last tick.
        // The previous verdict's stored packet already holds the factor readings
        // the agent last saw, so it is the correct baseline and needs no extra
        // state. Empty on first sight, which correctly means contextFactorFlip
        // cannot fire until there is something to compare against.
        prevFactorValues: previousFactorValues(last),
        // Exit discipline §5: the giveback sensor's noise rule. Spread only when
        // on and measured, so with discipline off the input is exactly today's
        // (absent ⇒ the 40 % rule).
        ...(noiseInput ? { noise: noiseInput } : {}),
        // News & events v2: present only with the flag `true` (edge-triggered
        // news-hit, event-near); otherwise no key — exactly today's input.
        ...newsIn,
      };
    // The agent's last look (not a desk / rule row): the heartbeat clock and its material-change baseline.
    const lastVerdictAt = lastAgent ? lastAgent.createdAt : null;
    const heartbeatContext: HeartbeatContext = {
        // The LATCHED value, not `computeGreenFloor`'s per-tick snapshot — a
        // cadence that read the snapshot would oscillate with the market.
        greenFloorArmed: armedForCadence,
        lastJudged: previousJudged(lastAgent),
        current: {
          ltp: tick.ltp,
          qty: tick.qty,
          greenFloorArmed: armedForCadence,
        },
      };
    const rawDecision = this.tripwires.evaluate(tripwireIn, lastVerdictAt, now, heartbeatContext);

    // Edge-triggered fires are spent only when they can reach the judge: inside the
    // agent-failure backoff (checked below) this pass is dropped, not carried, so the
    // headline / event must stay unseen and fire again once the backoff ends.
    if (now.getTime() >= this.stateFor(entry).agentRetryAt) this.markNewsFired(this.stateFor(entry), rawDecision.fires, newsIn, now);

    const state = this.stateFor(entry);
    // Exit discipline §7: an EXIT_NOW executes only once confirmed by a second
    // verdict, and nothing else guarantees one soon — so while the latest live
    // verdict is EXIT_NOW, ask again after PERSIST_MIN_SEC (at most 3 in a row).
    const confirm = this.discipline?.enabled
      ? exitConfirmFire({ recent: recent.slice(0, confirmRows), now, relookMs: this.discipline.persistMinSec * 1000, maxRelooks: EXIT_CONFIRM_MAX_RELOOKS })
      : null;
    // Re-judge suppression sits BEFORE carried fires and exit-confirm: a carried
    // fire never reached the judge and an exit-confirm re-look is the EXIT_NOW
    // confirmation path, so neither may be dropped here.
    // Judge gate facts (null when the gate is off ⇒ every input below is exactly as before).
    const gate = this.gateCfg?.enabled
      ? this.gateFactsFor(entry, state, tickF, floorSolve.noiseFloor, greenFloorArmedLatched, lastAgent, now, last)
      : null;
    const rejudgeSnap: RejudgeSnapshot = {
      ...rejudgeSnapshot(tick, noiseInput?.n ?? null, now.getTime()),
      ...(gate ? gate.snap : {}),
    };
    const deduped = suppressRepeatWallShift(rawDecision, wallKey(walls), state.oiEvaluatedKey);
    const rejudged = this.rejudgeCfg
      ? suppressRepeatJudgements(deduped, state.rejudge ?? {}, rejudgeSnap, this.rejudgeCfg, gate?.reviewDue)
      : { decision: deduped, suppressed: [] as string[] };
    for (const name of rejudged.suppressed) suppressedTally[name] = (suppressedTally[name] ?? 0) + 1;
    // Futile re-judge suppression (futile-rejudge.ts): on a HELD position, or one
    // whose last exit attempt hit a broker-auth/read wall or OWNER_HOLD, drop the
    // fires and the exit-confirm re-look — unless a NEW-risk sensor fired — and
    // keep only the heartbeat, at its normal cadence.
    const cause = this.futileCause(entry, state, tick.qty, futile.attempts.get(entry.trackerId), now, tick.segment, last ? String(last.verdict) : null);
    // The deadline look (square-off-look.ts): inside the hard-risk window and not judged since it
    // opened (or due its one final re-look) ⇒ a `square-off-due` fire, merged like a carried fire —
    // a NEW-risk fire the futile rule passes and a cap bypass. Null outside the window / when off.
    const sq = this.deadlineLookFor(entry, tick, last, now);
    // Exit authority: an alarm fire is never carried — whether the forced look is owed is re-read every pass.
    const carried = state.carriedFires.filter((f) => f.name !== ALARM_FIRE);
    const futiled = suppressFutileJudgements(
      withCarriedFires(rejudged.decision, sq?.fire ? mergeFires(carried, [sq.fire]) : carried),
      confirm,
      cause,
      this.futileCfg,
      () => heartbeatDue(tripwireIn, lastVerdictAt, now, heartbeatContext),
    );
    if (cause && futiled.suppressed.length > 0) {
      futile.tally[cause] = (futile.tally[cause] ?? 0) + 1;
      if (cause === 'held' && now.getTime() - (state.heldLoggedAt ?? Number.NEGATIVE_INFINITY) >= HELD_LOG_EVERY_MS) {
        state.heldLoggedAt = now.getTime();
        this.logger.log(`[rejudge] held position — fires suppressed: ${entry.symbol} (tracker ${entry.trackerId}; ${futiled.suppressed.join(', ')}); heartbeat kept`);
      }
    }
    // Judge gate (judge-gate.ts): held ⇒ heartbeat only, one clock look per 60 min; the rate
    // cap with its safety bypasses; a routine wake on an exit candidate or under
    // risk is raised to the strong tier.
    const gated = gate
      ? gateJudgement(
          futiled.decision,
          { ...gate.facts, carried: new Set(state.carriedFires.map((f) => f.name)) },
          this.gateCfg,
        )
      : null;
    if (gated?.dropped) {
      const key = gated.dropped === 'cap' ? 'rate-cap' : 'held-gate';
      suppressedTally[key] = (suppressedTally[key] ?? 0) + 1;
      // Carried fires were merged into this wake; what is still owed the judge stays carried.
      state.carriedFires = gated.carry;
      this.logger.debug(
        `[judge-gate] ${gated.dropped} — ${entry.symbol} (tracker ${entry.trackerId}): dropped ${gated.suppressed.join(', ')}` +
          (gated.carry.length > 0 ? `; carried ${gated.carry.map((f) => f.name).join(', ')}` : '') +
          (gate?.facts.greenToRed ? ' (greenToRed: judged on it already this peak)' : ''),
      );
    } else if (gated?.bypass && LOGGED_BYPASSES.has(gated.bypass)) {
      this.logger.log(
        `[judge-gate] bypass ${gated.bypass} — ${entry.symbol} (tracker ${entry.trackerId}): ` +
          `${gated.decision.fires.map((f) => f.name).join(', ') || 'heartbeat'}` +
          (gate?.facts.greenToRed ? '; greenToRed (peak was net-green, now at or below breakeven)' : ''),
      );
    }
    // `let` only for the exit authority's forced alarm look below; otherwise assigned once, exactly as before.
    let decision = gated ? gated.decision : futiled.decision;

    // FLOOR_HARD_EXIT (hard-floor.ts): a broken armed floor that has turned red, or with the underlying
    // K·N against the position from its best point, is an exit the judge is not asked about. Read on
    // EVERY pass (the confirmation needs consecutive reads) and ahead of the judge's own gates — the
    // agent backoff, the in-flight lock — so an outage or a slow judgement cannot hold it.
    // HARD_LOSS_EXIT (hard-floor.ts): a real position at −₹HARD_LOSS_EXIT_RUPEES net exits by rule, ahead of the floor.
    const loss = this.hardLossFor(entry, state, tickF, now);
    if (loss) {
      ruleJobs.push(this.recordHardFloorExit(entry, state, tickF, walls, capture.at, greenFloorArmedLatched, loss, now));
      return null;
    }
    // TARGET_LADDER: the last target reached, or the ladder's moved stop crossed — an exit by rule, confirmed
    // like the hard floor, through the same verdict → executor → exit-gate path.
    const ladderExit = ladder ? this.ladderExitFor(entry, state, tickF, ladder.block, ladder.reading, now) : null;
    if (ladderExit) {
      ruleJobs.push(this.recordLadderExit(entry, state, tickF, walls, capture.at, greenFloorArmedLatched, ladderExit, now));
      return null;
    }
    const hard =this.hardFloorFor(entry, state, tickF, floorSolve.noiseFloor, greenFloorArmedLatched, now);
    if (hard) {
      ruleJobs.push(this.recordHardFloorExit(entry, state, tickF, walls, capture.at, greenFloorArmedLatched, hard, now));
      return null;
    }

    // Exit authority — the FORCED ALARM LOOK (alarm-look.ts), modelled on the deadline look but injected AFTER
    // every wake gate (re-judge, futile, the judge gate's rate cap), so none of them can drop it. Owed when the
    // trade's lead open alarm was raised after the agent's last verdict, at most once per TRACKER_WAKE_MIN_GAP_MS
    // (and one judgement in flight per position, below). The agent backoff still applies. The owner's hold list
    // is untouched. Off / paper / no open alarm ⇒ no alarm row, and `decision` is exactly as before.
    // Authority drill: a real alarm always speaks for the trade before a drill one (a drill look is advisory-only).
    const tradeAlarms = openAlarms.get(entry.trackerId);
    const alarmRow = this.authorityLive(entry)
      ? leadAlarm(tradeAlarms?.filter((a) => !isDrillAlarm(a)), now.getTime()) ?? leadAlarm(tradeAlarms, now.getTime())
      : null;
    const holdList = this.gateCfg?.hold ?? this.futileCfg?.hold;
    const held = !!holdList && isHeldPosition(holdList, entry);
    const alarmFire =
      alarmRow && !held
        ? alarmLookFire(
            alarmRow,
            // A drill look's row (reason carries the drill tag) never counts as the answer to a REAL alarm.
            lastAgentVerdictMs(isDrillAlarm(alarmRow) ? recent : recent.filter((r) => !isDrillReason(r.reason))),
            state.alarmLookAt ?? null,
            now.getTime(),
          )
        : null;
    if (alarmFire) {
      decision = withAlarmFire(decision, alarmFire);
      const drill = isDrillAlarm(alarmRow);
      state.drillAlarmId = drill ? alarmRow!.id : undefined;
      const woke = this.alarmWakes.get(entry.trackerId);
      this.alarmWakes.delete(entry.trackerId);
      this.logger.log(
        `[exit-authority] ${drill ? 'DRILL ' : ''}forced look owed — ${entry.symbol} (tracker ${entry.trackerId}): ${alarmFire.rule} alarm ${alarmFire.alarmId} is unanswered` +
          (woke ? ` (woken: ${woke})` : '') + (drill ? ' (drill: the verdict is advisory, nothing is sold)' : ''),
      );
    }

    // LIVE MAX GAP (judge-gate liveLookOwed, supreme fixes 2026-11-28): a live, not-held position is looked at at
    // least every SENTINEL_LIVE_MAX_GAP_MIN (10) while its venue is open — injected after every wake gate (the
    // material-change heartbeat, the rate cap, re-judge / futile suppression), like the alarm look. Measured from the
    // AGENT's last verdict: a desk-manager or rule row is not a look. The agent backoff and the in-flight lock below
    // still apply. Prod 2026-11-27 CRUDEOIL16DEC268350CE (live MCX): 19 min between looks.
    if (!decision.shouldEvaluate) {
      const lastAgentMs = lastAgent ? new Date(lastAgent.createdAt).getTime() : null;
      const owed = liveLookOwed({
        cfg: this.gateCfg,
        held,
        paper: isPaperTracker(entry.trackerId),
        segment: tick.segment,
        venueOpen: minutesToSessionClose(now, entry.exchange).available,
        lastAgentMs,
        nowMs: now.getTime(),
      });
      if (owed) {
        decision = liveGapDecision(lastAgentMs, now.getTime());
        this.logger.log(`[judge-gate] live-gap look — ${entry.symbol} (tracker ${entry.trackerId}): ${decision.fires[0].detail}`);
      }
    }

    // Zone watch: injected after every wake gate, and owed until a look is dispatched.
    const zoneFire = this.zoneWatch?.fireFor(entry.trackerId) ?? null;
    if (zoneFire) decision = { fires: mergeFires(decision.fires, [zoneFire]), heartbeat: false, shouldEvaluate: true, trigger: 'FIRE' };

    // DRILL TEXT NEVER REACHES A LOOK THAT CAN SELL (final review 2026-11-28, item 1): when the lead alarm is a drill
    // alarm and this pass is NOT drill-only (a real fire, a due heartbeat, the live gap), the drill alarm is left OUT of
    // the fires and of the packet — the agent never reads "nothing is sold" on a look whose EXIT_NOW is real. The drill
    // alarm waits for a drill-only pass, or is answered (observe-only, by the escalation runner) from this real look.
    // Stripped BEFORE the gates below (re-review): a dropped drill fire must not make a real look gap-exempt (the 1-min
    // re-judge gap) or count as delivered to an in-flight judgement.
    let packetAlarmRow = alarmRow;
    if (alarmRow && isDrillAlarm(alarmRow)) {
      const isThisDrill = (f: TripwireResult['fires'][number]) =>
        f.name === ALARM_FIRE && (f as Partial<AlarmFire>).alarmId === alarmRow.id;
      const drillOnly = !decision.heartbeat && decision.fires.length > 0 && decision.fires.every(isThisDrill);
      if (!drillOnly) {
        packetAlarmRow = null;
        if (decision.fires.some(isThisDrill)) decision = { ...decision, fires: decision.fires.filter((f) => !isThisDrill(f)) };
      }
    }

    if (!decision.shouldEvaluate) {
      report.skipped += 1;
      return null;
    }

    // ZONES BEFORE A LOOK (owner 8 Dec): a new trade or a restart has no zones loaded yet, and the agent then decided
    // without them (8 Dec 09:15-10:05: 4 of 7 live looks had none). A look that is going out waits up to 5 s for them.
    if (this.zoneWatch && !tickF.zones) {
      const ready = await this.zoneWatch.ready(entry, tick, now).catch(() => null);
      const shownNow = this.zoneWatch.forAgent(entry.trackerId, ready);
      if (shownNow) tickF.zones = shownNow as unknown as TickReading['zones'];
    }

    // Placed AFTER the sensors and the OI capture, not before: those are free (or
    // already rate-limited) and keeping them running means the ratchet, the wall
    // series and the fire log stay continuous through an agent outage. What the
    // backoff suppresses is the expensive tail — thesis, packet, judge.
    //
    // Silent per tick: the window is announced once, when it is opened, in the
    // catch below. Logging here would emit ~720 lines/hour/position through an
    // outage, which buries the one line that says what actually broke.
    if (now.getTime() < state.agentRetryAt) {
      report.skipped += 1;
      return null;
    }

    // ONE JUDGEMENT PER POSITION. The one in flight was asked about this
    // position already; a second beside it would judge an overlapping packet,
    // write a second verdict row and race the first for the backoff counters.
    // Its verdict lands when it lands, and the next tick re-reads it as `last`.
    // A fire the running judgement was NOT asked about is carried, not dropped.
    const inFlight = this.judging.get(entry.trackerId);
    if (inFlight) {
      report.skipped += 1;
      state.carriedFires = mergeFires(
        state.carriedFires,
        decision.fires.filter((f) => !inFlight.fires.has(f.name)),
      );
      return null;
    }

    // AT MOST ONE JUDGEMENT A MINUTE PER POSITION (judge gate on). Prod 2026-10-29: six pairs of
    // verdicts on one tracker inside the same minute, confidence flipping between them. The lock above
    // only stops two at once; the next one started the moment the first was written — a pass or a
    // hub-tick wake seconds later, its repeat fire judged "material" against the baseline taken at the
    // previous DISPATCH (a CLI judgement takes 30–60 s, so the price has moved by then), with the cap
    // bypassed because the armed floor was breached. Too soon after a recorded verdict the wake waits:
    // edge-triggered fires are carried, level-triggered ones (SUPPRESSIBLE_FIRES) fire again by
    // themselves. Never delayed: the exit-confirm re-look and the deadline look. The money is not left
    // waiting on it — the hard floor (FLOOR_HARD_EXIT) above does not ask the judge.
    if (
      this.gateCfg?.enabled &&
      lastVerdictAt !== null &&
      now.getTime() - new Date(lastVerdictAt).getTime() < MIN_REJUDGE_GAP_MS &&
      !decision.fires.some((f) => GAP_EXEMPT_FIRES.has(f.name))
    ) {
      report.skipped += 1;
      suppressedTally['rejudge-gap'] = (suppressedTally['rejudge-gap'] ?? 0) + 1;
      state.carriedFires = mergeFires(state.carriedFires, decision.fires.filter((f) => !SUPPRESSIBLE_FIRES.has(f.name)));
      return null;
    }

    const authorityReview: Pick<PacketReview, 'authority'> | null = this.authorityLive(entry)
      ? { authority: { alarm: packetAlarmRow ? packetAlarm(packetAlarmRow) : null, brief: null } }
      : null;
    return {
      index,
      entry,
      state,
      // Carries the noise floor, so the packet's money block IS that floor.
      tick: tickF,
      walls,
      wallsAt: capture.at,
      greenFloorArmedLatched,
      decision,
      // The AGENT's last look (final review item 10): a newer desk / rule row must not push it back in the slot queue.
      lastJudgedAt: lastAgent ? new Date(lastAgent.createdAt).getTime() : null,
      rejudgeSnap,
      ...(gate ? { newsIds: gate.newsIds, g2r: gate.g2r } : {}),
      // The packet's held marker / delta (gate on) and the deadline framing (inside the window); with the exit
      // authority live, the alarm (or null) — the brief is read at judgement time (judgeAndRecord).
      ...(gate?.review || sq || authorityReview
        ? { review: { ...(gate?.review ?? {}), ...(sq ? { deadline: sq.decision } : {}), ...(authorityReview ?? {}) } }
        : {}),
    };
  }

  /**
   * FLOOR_HARD_EXIT: this pass's hard-floor read, folded into the position's confirmation run. Returns
   * the read when it CONFIRMS a trip (and the rule is not inside its refire quiet time), else null.
   *
   * Only where an exit is ours and is carried out: a SENTINEL-owned derivative (the executor acts on
   * NFO/BFO/MCX only) or a paper trade (the paper sentinel closes it). Never on a position another
   * engine manages. A HELD position (AI_AUTO_EXIT_HOLD) is read but never fired — the executor would
   * refuse it as OWNER_HOLD anyway; the suppressed trip is logged once per 30 min.
   */
  /** HARD_LOSS_EXIT: REAL derivative positions only (never paper); the owner's HOLD list is respected like the floor. */
  /**
   * NOISE-AWARE (2026-11-04, hard-floor.ts hardLossReading): at −HARD_LOSS_CAP_RUPEES it exits outright; between
   * −HARD_LOSS_EXIT_RUPEES and the cap only once the underlying is HARD_LOSS_NOISE_N of its noise units against
   * the position from its entry (else its best point). An unmeasurable move is the plain ₹limit rule (fail safe).
   */
  private hardLossFor(entry: RosterEntry, state: TrackerState, tick: TickReading, now: Date): { reading: HardFloorReading; floor: number; netPnl: number } | null {
    // Per-underlying limit (2026-11-04 owner: GOLD ₹7,500) — the same source the exit gate's HARD_MAX_LOSS reads.
    // Catastrophe floor (2026-11-25): with HARD_LOSS_CEILING_BY_CLASS on, a listed class gets its ceiling as the cap.
    // Desk manager positions (2026-11-26): only the cap — their stop is the manager's own armed trigger.
    const cfg = this.hardLossCfgFor(entry, hardLossConfig(process.env, lossLimitForTrade(entry.symbol, tick.entryPrice * Math.abs(tick.qty) * valueFactorOf(entry), entry.exchange)));
    if (cfg.limit === null || entry.ownership !== 'SENTINEL' || isPaperTracker(entry.trackerId) || !isDerivativeSegment(tick.segment)) return null;
    const green = computeGreenFloor({ segment: tick.segment, entryPrice: tick.entryPrice, ltp: tick.ltp, qty: tick.qty, side: tick.side, valueFactor: valueFactorOf(entry) });
    const hold = this.gateCfg?.hold ?? this.futileCfg?.hold;
    // The band's unit: N1 today; N15 with the table on (a missing N15 ⇒ BAND_UNMEASURED, never N1).
    const nUnit = usesN15Band(entry.symbol, entry.exchange, process.env) ? 'N15' : 'N';
    const loss = this.managerCapBand(entry, hardLossReading({
      netPnl: green.netPnl,
      cfg,
      exposure: exposureOf(entry.symbol, tick.side),
      underlying: tick.underlyingLtp,
      entryUnderlying: tick.entryUnderlying ?? null,
      bestUnderlying: tick.anchors?.best?.underlying ?? null,
      nUnderlying: hardLossNoiseUnit(process.env, entry.symbol, entry.exchange, tick.noise?.underlying1m?.n, tick.underlyingN15),
      // The classifier plug (NoiseOpinion): nothing supplies one yet ⇒ the N test.
      noise: null,
    }));
    if (!loss.trip && (loss.band === 'HOLD_UNDER_N' || loss.band === 'HOLD_NOISE')) {
      if (now.getTime() - (state.hardLossHeldLoggedAt ?? Number.NEGATIVE_INFINITY) >= HARD_LOSS_HELD_LOG_MS) {
        state.hardLossHeldLoggedAt = now.getTime();
        this.logger.warn(
          `[hard-loss] HELD in the noise band — ${entry.symbol} (tracker ${entry.trackerId}): net ₹${Math.round(green.netPnl)} ≤ −₹${cfg.limit} ` +
            `but the underlying is ${loss.adverse} (${loss.adverseN} ${nUnit}) against from ${loss.ref === 'ENTRY' ? 'entry' : 'the best point'} ` +
            `(< ${cfg.noiseN} ${nUnit}); exits at −₹${cfg.cap} regardless`,
        );
      }
    }
    const trip = loss.trip && !(hold && isHeldPosition(hold, entry));
    const c = confirmHardFloor(state.hardLoss, trip, now.getTime());
    state.hardLoss = c.memo;
    if (!c.fire) return null;
    const reading: HardFloorReading = { trip: true, rule: 'MAX_LOSS', belowFloor: false, netRed: true, adverseFromBest: null, adverseFromBestN: null, loss };
    return { reading, floor: loss.band === 'CAP' && cfg.cap !== null ? -cfg.cap : -cfg.limit, netPnl: green.netPnl };
  }

  /**
   * FAST HARD-LOSS GUARD (2026-11-16). On 16 Nov a newly opened real position (ADANIGREEN 09:26, ITC 14:42)
   * sat minutes-to-hours with no hard-loss check because its full look was stuck on throttled data loads.
   * When a real position's pass is stuck or timed out, this reads ONLY the contract price
   * (TickSource.quickPrice, bounded) and applies HARD_LOSS_EXIT with the underlying unmeasured — i.e. the
   * plain ₹limit rule, the documented fail-safe — confirmed over consecutive reads with the same memo as
   * the full path, and records the rule EXIT_NOW without building a packet (the executor needs only the
   * verdict row). Same scope as hardLossFor: SENTINEL-owned real derivatives, never paper, HOLD list
   * respected. Never rejects.
   */
  private rememberRoster(userId: string, entries: RosterEntry[]): void {
    const ids = new Set(entries.map((e) => e.trackerId));
    for (const [id, e] of this.rosterEntries) if (e.userId === userId && !ids.has(id)) this.rosterEntries.delete(id);
    for (const e of entries) this.rosterEntries.set(e.trackerId, e);
  }

  /**
   * HARD_LOSS_PROBE for the exit authority's hard-loss backstop (bound in TradeSentinelModule): is this REAL
   * position STILL past today's hard-loss limit, read NOW from the contract price alone — the fast guard's reading
   * (rescueHardLoss: per-underlying limit, class ceiling, desk-manager cap, the underlying unmeasured ⇒ the plain
   * ₹limit rule) without its confirmation memo, verdict or alarm. Paper / not sentinel-owned / no limit ⇒ false.
   * THROWS when it cannot read (tracker not on this process's roster yet, no quick price, timeout): the backstop
   * then does not sell on a guess.
   */
  async hardLossStillPast(trackerId: string): Promise<boolean> {
    const entry = this.rosterEntries.get(trackerId);
    if (!entry) throw new Error(`tracker ${trackerId} is not on the sentinel roster in this process`);
    if (entry.ownership !== 'SENTINEL' || isPaperTracker(trackerId)) return false;
    // The owner hold list (AI_AUTO_EXIT_HOLD) is untouched, exactly as in rescueHardLoss: never "past the limit".
    const hold = this.gateCfg?.hold ?? this.futileCfg?.hold;
    if (hold && isHeldPosition(hold, entry)) return false;
    if (!this.ticks.quickPrice) throw new Error('the tick source has no quick price read');
    const q = await withTimeout(this.ticks.quickPrice(trackerId), QUICK_PRICE_TIMEOUT_MS, () => new Error('quick price read timed out'));
    if (!isDerivativeSegment(q.segment)) return false;
    const vf = valueFactorOf(entry);
    const cfg = this.hardLossCfgFor(entry, hardLossConfig(process.env, lossLimitForTrade(entry.symbol, q.entryPrice * Math.abs(q.qty) * vf, entry.exchange)));
    if (cfg.limit === null) return false;
    const green = computeGreenFloor({ segment: q.segment, entryPrice: q.entryPrice, ltp: q.ltp, qty: q.qty, side: q.side, valueFactor: vf });
    const loss = hardLossReading({
      netPnl: green.netPnl,
      cfg,
      exposure: exposureOf(entry.symbol, q.side),
      underlying: null,
      entryUnderlying: null,
      bestUnderlying: null,
      nUnderlying: null,
      noise: null,
    });
    return loss.trip;
  }

  private async rescueHardLoss(entry: RosterEntry, now: Date): Promise<void> {
    try {
      if (entry.ownership !== 'SENTINEL' || isPaperTracker(entry.trackerId) || !this.ticks.quickPrice) return;
      const hold = this.gateCfg?.hold ?? this.futileCfg?.hold;
      if (hold && isHeldPosition(hold, entry)) return;
      const q = await withTimeout(this.ticks.quickPrice(entry.trackerId), QUICK_PRICE_TIMEOUT_MS, () => new Error('quick price read timed out'));
      if (!isDerivativeSegment(q.segment)) return;
      const vf = valueFactorOf(entry);
      const cfg = this.hardLossCfgFor(entry, hardLossConfig(process.env, lossLimitForTrade(entry.symbol, q.entryPrice * Math.abs(q.qty) * vf, entry.exchange)));
      if (cfg.limit === null) return;
      const green = computeGreenFloor({ segment: q.segment, entryPrice: q.entryPrice, ltp: q.ltp, qty: q.qty, side: q.side, valueFactor: vf });
      const loss = this.managerCapBand(entry, hardLossReading({
        netPnl: green.netPnl,
        cfg,
        exposure: exposureOf(entry.symbol, q.side),
        underlying: null,
        entryUnderlying: null,
        bestUnderlying: null,
        nUnderlying: null,
        noise: null,
      }));
      const state = this.stateFor(entry);
      const c = confirmHardFloor(state.hardLoss, loss.trip, now.getTime());
      state.hardLoss = c.memo;
      if (!loss.trip) return;
      this.logger.warn(`[hard-loss/fast] ${entry.symbol}: net ₹${Math.round(green.netPnl)} at LTP ${q.ltp} (${q.source}) — past −₹${cfg.limit}${c.fire ? ' — EXIT' : ' — confirming'}`);
      if (!c.fire) return;
      const floor = loss.band === 'CAP' && cfg.cap !== null ? -cfg.cap : -cfg.limit;
      const detail = `net ₹${Math.round(green.netPnl)} reached the hard loss exit of ₹${-floor} at LTP ${q.ltp} — fast guard: the full look was stuck on a slow data call, so the underlying's move is unmeasured and the plain rule applies`;
      const reason = `${FLOOR_HARD_EXIT_REASON_PREFIX} MAX_LOSS: ${detail}`.slice(0, 500);
      const outcome = await this.ruleExit(
        entry,
        'HARD_LOSS_FAST',
        () =>
          this.verdicts.record({
            userId: entry.userId,
            trackerId: entry.trackerId,
            symbol: entry.symbol,
            verdict: 'EXIT_NOW',
            confidence: 'high',
            thesisStatus: 'WEAKENING',
            recoveryAvailable: true,
            reason,
            evidence: ['position.ltp', 'money.netPnl'],
            invalidationPoint: null,
            reviewInSec: FLOOR_HARD_REFIRE_SEC,
            packet: { fastGuard: { ltp: q.ltp, priceSource: q.source, entryPrice: q.entryPrice, qty: q.qty, side: q.side, netPnl: green.netPnl, limit: cfg.limit, at: now.toISOString() } } as never,
            promptVersion: FLOOR_HARD_EXIT_STAMP,
            triggeredBy: [FLOOR_HARD_EXIT_FIRE],
            netPnl: green.netPnl,
            greenFloor: null,
          }),
        () => ({
          userId: entry.userId,
          trackerId: entry.trackerId,
          symbol: entry.symbol,
          rule: 'HARD_LOSS_FAST',
          urgency: 'urgent',
          reason: `MAX_LOSS: ${detail}`.slice(0, 500),
          wouldHave: `EXIT_NOW ${reason}`.slice(0, 500),
          severityN: null,
          sourceRef: null,
          payload: { limit: -floor, netPnl: green.netPnl, ltp: q.ltp, priceSource: q.source, band: loss.band ?? null },
        }),
        now,
      );
      if (outcome === 'recorded') this.logger.warn(`[floor-hard-exit] EXIT_NOW recorded (fast guard) — ${entry.symbol} (tracker ${entry.trackerId}): MAX_LOSS: ${detail}`);
    } catch (err) {
      this.logger.error(`[hard-loss/fast] ${entry.symbol}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private hardFloorFor(
    entry: RosterEntry,
    state: TrackerState,
    tick: TickReading,
    noiseFloor: TickSnapshot['noiseFloor'] | null | undefined,
    greenFloorArmedLatched: boolean,
    now: Date,
  ): HardExit | null {
    const cfg = this.discipline;
    if (!cfg?.enabled || !cfg.floorHardExit || !tick.anchors) return null;
    if (entry.ownership !== 'SENTINEL' || !(isDerivativeSegment(tick.segment) || isPaperTracker(entry.trackerId))) return null;
    const green = computeGreenFloor({ segment: tick.segment, entryPrice: tick.entryPrice, ltp: tick.ltp, qty: tick.qty, side: tick.side, valueFactor: valueFactorOf(entry) });
    // The floor in charge, exactly as the packet and the judge gate read it.
    const floor = noiseFloor
      ? { price: noiseFloor.armed ? noiseFloor.level : null, armed: noiseFloor.armed }
      : { price: greenFloorArmedLatched ? green.floorPrice : null, armed: greenFloorArmedLatched };
    const unit = floorConfirmUnit(cfg, tick);
    const input: HardFloorInput = {
      side: tick.side,
      exposure: exposureOf(entry.symbol, tick.side),
      ltp: tick.ltp,
      floor,
      netPnl: green.netPnl,
      underlying: tick.underlyingLtp,
      bestUnderlying: tick.anchors.best?.underlying ?? null,
      // FLOOR_CONFIRM_BASIS: the 1-minute unit today; the underlying's N15 with `n15` (M0 F8).
      nUnderlying: unit.n,
      k: cfg.floorHardExitN,
      lockGreen: cfg.floorLockGreen,
      // The classifier plug (NoiseOpinion): nothing supplies one yet ⇒ the green lock trips.
      noise: null,
      // 2026-11-05: a floor break the underlying has not confirmed is noise (FLOOR_NOISE_CONFIRM_N).
      noiseConfirmN: cfg.floorNoiseConfirmN,
    };
    const reading = hardFloorReading(input);
    if (reading.noiseHeld && now.getTime() - (state.hardFloorNoiseLoggedAt ?? Number.NEGATIVE_INFINITY) >= HELD_LOG_EVERY_MS) {
      state.hardFloorNoiseLoggedAt = now.getTime();
      this.logger.log(
        `[floor-hard-exit] NOISE — ${entry.symbol} (tracker ${entry.trackerId}): ltp ${tick.ltp} below the floor ${floor.price}, ` +
          `but the underlying is only ${reading.adverseFromBest} pts (${reading.adverseFromBestN} ${unit.label}) against from its best — held, not sold`,
      );
    }
    const hold = this.gateCfg?.hold ?? this.futileCfg?.hold;
    if (reading.trip && hold && isHeldPosition(hold, entry)) {
      if (now.getTime() - (state.hardFloorHeldLoggedAt ?? Number.NEGATIVE_INFINITY) >= HELD_LOG_EVERY_MS) {
        state.hardFloorHeldLoggedAt = now.getTime();
        this.logger.warn(`[floor-hard-exit] HELD — ${reading.rule} on ${entry.symbol} (tracker ${entry.trackerId}) not fired: the owner holds it (AI_AUTO_EXIT_HOLD)`);
      }
      state.hardFloor = confirmHardFloor(state.hardFloor, false, now.getTime()).memo;
      return null;
    }
    const prevFiredAt = state.hardFloor?.firedAt ?? null;
    const c = confirmHardFloor(state.hardFloor, reading.trip, now.getTime());
    state.hardFloor = c.memo;
    // EXECUTABLE-PRICE CONFIRM: the volume fallback's "before" is the confirmation run's first read.
    if (reading.trip && c.memo.reads === 1) state.hardFloorExecVol = tick.contractBook?.volume ?? null;
    if (!c.fire || floor.price === null) return null;
    // Real positions only: a paper trade's exit is simulated at the print, so paper stays exactly as before.
    const exec = isPaperTracker(entry.trackerId) ? undefined : { input, prevFiredAt, volumeBefore: state.hardFloorExecVol ?? null };
    return { reading, floor: floor.price, netPnl: green.netPnl, ...(exec ? { exec } : {}) };
  }

  /**
   * FLOOR_HARD_EXIT: record the rule's EXIT_NOW — no judge call — so it reaches the SAME path as an AI
   * EXIT_NOW: the executor's poll and every guard (owner HOLD, F&O only, the daily cap, an exit in
   * flight), then the exit gate, whose FLOOR_HARD_* clauses re-check it on the packet AND the fresh
   * LTP; on paper, the paper sentinel's replay of that gate. The packet is the ordinary one (the
   * cached thesis, never a new inference), so the gate, the audit and the next judge all read it.
   * Never rejects. A failed write clears the fire, so the next confirming pass retries.
   */
  private async recordHardFloorExit(
    entry: RosterEntry,
    state: TrackerState,
    tick: TickReading,
    walls: { now: WallPair | null; prev: WallPair | null },
    wallsAt: string | null,
    greenFloorArmedLatched: boolean,
    hard: HardExit,
    now: Date,
  ): Promise<JudgeOutcome> {
    const r = hard.reading;
    // EXECUTABLE-PRICE CONFIRM (exec-price-confirm.ts): the floor rules only (hard.exec is never set for MAX_LOSS
    // or paper), re-priced at the bid (ask for a short), run beside the packet build so observe adds no wait.
    const exec = hard.exec;
    const execMode: ExecConfirmMode = exec ? this.execMode() : 'off';
    const execJob: Promise<ExecCheck | null> =
      exec && execMode !== 'off'
        ? this.execCheck(entry, tick, now, exec.volumeBefore, (px) => {
            const net = computeGreenFloor({ segment: tick.segment, entryPrice: tick.entryPrice, ltp: px, qty: tick.qty, side: tick.side, valueFactor: valueFactorOf(entry) }).netPnl;
            return floorReadingAtExec(exec.input, px, net).trip;
          })
        : Promise.resolve(null);
    const from = tick.anchors?.best;
    const loss = r.loss;
    const nUnit = usesN15Band(entry.symbol, entry.exchange, process.env) ? 'N15' : 'N';
    const detail =
      r.rule === 'MAX_LOSS'
        ? loss?.band === 'CAP'
          ? `net ₹${Math.round(hard.netPnl)} reached the absolute hard loss cap of ₹${-hard.floor} (${classCeilingFor(entry.symbol, entry.exchange, process.env) !== null ? 'HARD_LOSS_CEILING_BY_CLASS' : 'HARD_LOSS_CAP_RUPEES'})`
          : loss?.band === 'BAND_UNDERLYING'
          ? `net ₹${Math.round(hard.netPnl)} is past the hard loss exit of ₹${-hard.floor} and the underlying ${tick.underlyingLtp} is ${loss.adverse} (${loss.adverseN} ${nUnit}) against the position from ${loss.ref === 'ENTRY' ? 'entry' : 'its best point'} (≥ ${loss.noiseN} ${nUnit}, HARD_LOSS_NOISE_N)`
          : loss?.band === 'BAND_UNMEASURED'
          ? `net ₹${Math.round(hard.netPnl)} reached the hard loss exit of ₹${-hard.floor} (HARD_LOSS_EXIT_RUPEES; the underlying's move is unmeasurable, so the plain rule applies)`
          : `net ₹${Math.round(hard.netPnl)} reached the hard loss exit of ₹${-hard.floor} (HARD_LOSS_EXIT_RUPEES)`
        : r.rule === 'FLOOR_BREAK_GREEN'
        ? `premium ${tick.ltp} below the armed floor ${hard.floor} while net ₹${Math.round(hard.netPnl)} is still green — locking the green in (FLOOR_LOCK_GREEN)`
        : r.rule === 'GREEN_TO_RED'
        ? `premium ${tick.ltp} below the armed floor ${hard.floor} and net ₹${Math.round(hard.netPnl)} — the trade turned red`
        : `premium ${tick.ltp} below the armed floor ${hard.floor}; underlying ${tick.underlyingLtp} is ${r.adverseFromBest} (${r.adverseFromBestN} N) against the position from ${from?.underlying} at its best point ${from?.ltp}`;
    const fire: TripwireFire = { name: FLOOR_HARD_EXIT_FIRE, detail };
    try {
      const [check, packet] = await Promise.all([
        execJob,
        this.packets.build(
          entry,
          { ...tick, oiWallNow: walls.now, oiWallPrev: walls.prev, oiWallsAt: wallsAt, greenFloorArmedLatched },
          state.thesis?.value ?? null,
          [fire],
        ),
      ]);
      const execNote = check ? describeExecCheck(check, tick.ltp, hard.floor, 'floor') : null;
      if (exec && check && execHolds(execMode, check)) {
        // HOLD: the run starts over (two fresh reads, ≥ FLOOR_HARD_CONFIRM_SEC) and the fire never happened.
        state.hardFloor = { since: null, reads: 0, firedAt: exec.prevFiredAt };
        this.logger.warn(
          `[floor-hard-exit] STALE_PRINT_HELD — ${entry.symbol} (tracker ${entry.trackerId}): ${r.rule} not fired: ltp ${tick.ltp}, ` +
            `${tick.side === 'LONG' ? 'bid' : 'ask'} ${check.execPrice ?? 'n/a'}, floor ${hard.floor} — ${execNote}`,
        );
        return 'skipped';
      }
      if (check) {
        this.logger.log(
          `[floor-hard-exit] exec-confirm(${execMode}) ${check.fire ? 'CONFIRMS' : 'WOULD HOLD (STALE_PRINT_HELD, observe — fired anyway)'} — ` +
            `${entry.symbol} (tracker ${entry.trackerId}): ${r.rule}: ltp ${tick.ltp}, ${tick.side === 'LONG' ? 'bid' : 'ask'} ${check.execPrice ?? 'n/a'}, floor ${hard.floor} — ${execNote}`,
        );
      }
      // Observe: a hold it WOULD have made is written on the verdict (the durable record); otherwise the reason is unchanged.
      const observed = check && !check.fire ? ` [exec-confirm observe: WOULD HOLD — ${execNote}]` : '';
      const reason = `${FLOOR_HARD_EXIT_REASON_PREFIX} ${r.rule}: ${detail}${observed}`.slice(0, 500);
      // Exit authority: MAX_LOSS is the hard loss (urgent); every other floor rule is FLOOR (normal).
      const hardLoss = r.rule === 'MAX_LOSS';
      const outcome = await this.ruleExit(
        entry,
        hardLoss ? 'HARD_LOSS' : 'FLOOR',
        () =>
          this.verdicts.record({
            userId: entry.userId,
            trackerId: entry.trackerId,
            symbol: entry.symbol,
            verdict: 'EXIT_NOW',
            confidence: 'high',
            thesisStatus: 'WEAKENING',
            recoveryAvailable: true,
            reason,
            evidence: ['position.ltp', 'money.greenFloorPrice', 'money.greenFloorArmed', 'money.netPnl', 'money.anchors'],
            invalidationPoint: null,
            reviewInSec: FLOOR_HARD_REFIRE_SEC,
            packet: packetAsJson(packet),
            promptVersion: FLOOR_HARD_EXIT_STAMP,
            triggeredBy: [FLOOR_HARD_EXIT_FIRE],
            netPnl: packet.money.netPnl,
            greenFloor: packet.money.greenFloorPrice,
          }),
        () => ({
          userId: entry.userId,
          trackerId: entry.trackerId,
          symbol: entry.symbol,
          rule: hardLoss ? 'HARD_LOSS' : 'FLOOR',
          urgency: hardLoss ? 'urgent' : 'normal',
          reason: `${r.rule}: ${detail}${observed}`.slice(0, 500),
          wouldHave: `EXIT_NOW ${reason}`.slice(0, 500),
          severityN: finiteOrNull(hardLoss ? loss?.adverseN : r.adverseFromBestN),
          sourceRef: null,
          payload: {
            ruleDetail: r.rule,
            netPnl: hard.netPnl,
            ...(hardLoss ? { limit: -hard.floor, band: loss?.band ?? null } : { floor: hard.floor }),
            ltp: tick.ltp,
            underlyingLtp: tick.underlyingLtp,
          },
        }),
        now,
      );
      if (outcome === 'recorded') this.logger.warn(`[floor-hard-exit] EXIT_NOW recorded — ${entry.symbol} (tracker ${entry.trackerId}): ${r.rule}: ${detail}`);
      return 'evaluated';
    } catch (err) {
      if (state.hardFloor) state.hardFloor = { ...state.hardFloor, firedAt: null };
      this.logger.error(`[floor-hard-exit] could not record the EXIT_NOW for ${entry.symbol}: ${err instanceof Error ? err.message : String(err)} — retried next pass`);
      return 'failed';
    }
  }

  /**
   * TARGET_LADDER: this pass's ladder for a REAL position the sentinel owns (live signal trades and the owner's
   * manual trades; never paper, never a holding or another engine's position). The targets are set once —
   * the signal plan, else engine targets on the position's known stop or the default 1× daily ATR stop
   * (ports/ladder-plans.port.ts) — and frozen; the stage and stop are read every pass. Cash equity gets the
   * targets on its packet for display but `enforced` false (nothing automatic exits cash). Never throws.
   */
  private async ladderFor(
    entry: RosterEntry,
    state: TrackerState,
    tick: TickReading,
    last: SentinelVerdictLike | undefined,
    now: Date,
    /** The underlying at the position's best point (this pass's anchors); null when the hard floor is off. */
    bestUnderlying: number | null = null,
  ): Promise<{ block: PacketLadder; reading: LadderReading } | null> {
    const reader = this.ladderPlans;
    // Paper too (2026-11-16, F4): the paper cycle passes its own reader (paper-ladder.reader.ts); the live
    // cycle's reader never sees a paper tracker. Holdings and other engines' positions stay out.
    if (!reader || entry.ownership !== 'SENTINEL' || entry.kind !== 'POSITION') return null;
    const entryPrice = tick.entryPrice;
    if (!(entryPrice > 0) || !Number.isFinite(tick.ltp) || !(tick.ltp > 0)) return null;
    try {
      if (!state.ladder || state.ladder.entry !== entryPrice) state.ladder = { entry: entryPrice, plan: null, retryAt: 0, stop: null };
      const memo = state.ladder;
      const stored = storedLadder(last);
      const same = stored !== null && stored.entry === entryPrice;
      if (!memo.plan && same) {
        memo.plan = { targets: [...stored!.targets], riskStop: stored!.riskStop ?? null, source: stored!.source, detail: stored!.detail };
      }
      if (!memo.plan && now.getTime() >= memo.retryAt) {
        memo.retryAt = now.getTime() + LADDER_RETRY_MS;
        const levels = [tick.nearestSupport, tick.nearestResistance].filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0);
        memo.plan = await reader.planFor({
          trackerId: entry.trackerId,
          userId: entry.userId,
          symbol: entry.symbol,
          side: tick.side,
          entry: entryPrice,
          spot: tick.underlyingLtp,
          levels,
          fallbackStop: defaultLadderStop(tick.side, entryPrice, tick.noise?.contract?.n ?? null),
        });
        if (memo.plan) this.logger.log(`[target-ladder] ${entry.symbol} (tracker ${entry.trackerId}): targets ${memo.plan.targets.join(' / ') || 'none'} — ${memo.plan.source}: ${memo.plan.detail}`);
      }
      const plan = memo.plan;
      if (!plan || plan.targets.length === 0) return null;
      // Only a stop the ladder reached at a target is restored: a pre-T1 stop is the profit lock's, recomputed every
      // pass from the durable best price (and a lock armed before the minimum move existed must not come back).
      if (memo.stop === null && same && typeof stored!.stop === 'number' && (stored!.stage ?? 0) >= 1) memo.stop = stored!.stop;
      const reading = ladderReading({
        side: tick.side,
        entry: entryPrice,
        targets: plan.targets,
        best: tick.side === 'LONG' ? tick.holdingHigh : tick.holdingLow,
        ltp: tick.ltp,
        nContract: tick.noise?.contract?.n ?? null,
        trailN: (this.discipline ?? DISCIPLINE_OFF).floorTrailN,
        prevStop: memo.stop,
        lock: this.profitLock
          ? {
              ...this.profitLock,
              rupeesPerPoint: Math.abs(tick.qty) * valueFactorOf(entry),
              minMove: profitLockMinMove(entryPrice, floorNoiseUnit(tick.noise?.contract?.n, tick.noise?.underlying1m?.n, entry.symbol).n),
            }
          : null,
        confirm: this.ladderConfirm(entry, tick, bestUnderlying),
      });
      if (reading.noiseHeld && now.getTime() - (memo.noiseLoggedAt ?? Number.NEGATIVE_INFINITY) >= HELD_LOG_EVERY_MS) {
        memo.noiseLoggedAt = now.getTime();
        this.logger.log(`[target-ladder] NOISE — ${entry.symbol} (tracker ${entry.trackerId}): ${reading.detail}`);
      }
      if (reading.stop !== memo.stop && reading.stop !== null) {
        this.logger.log(`[target-ladder] ${entry.symbol} (tracker ${entry.trackerId}): stop ${memo.stop ?? 'none'} → ${reading.stop} — ${reading.detail}`);
      }
      memo.stop = reading.stop;
      const block: PacketLadder = {
        v: 1,
        source: plan.source,
        detail: plan.detail,
        entry: entryPrice,
        riskStop: plan.riskStop,
        targets: ladderTargets(tick.side, entryPrice, plan.targets),
        stage: reading.stage,
        stop: reading.stop,
        best: reading.best,
        lastHit: reading.lastHit,
        trailing: reading.trailing,
        // Exits only where the executor acts (NFO/BFO/MCX derivatives) and with TARGET_LADDER=on.
        enforced: reader.mode === 'on' && isDerivativeSegment(tick.segment),
      };
      return { block, reading };
    } catch (err) {
      this.logger.warn(`[target-ladder] ${entry.symbol} (tracker ${entry.trackerId}) skipped this pass: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * FLOOR_CONFIRM_BASIS=n15 (M0 F8): the profit lock's underlying confirm — the hard floor's own test (confirmN × N15
   * against from the best point). Null (today's premium-only lock) with the basis 1m, discipline off, no N15 on the
   * tick, or no best point.
   */
  private ladderConfirm(entry: RosterEntry, tick: TickReading, bestUnderlying: number | null): LadderUnderlyingConfirm | null {
    const cfg = this.discipline;
    if (!cfg?.enabled || floorConfirmBasisOf(cfg) !== 'n15') return null;
    const unit = floorConfirmUnit(cfg, tick);
    if (unit.label !== 'N15' || bestUnderlying === null) return null;
    return { exposure: exposureOf(entry.symbol, tick.side), underlying: tick.underlyingLtp, bestUnderlying, nUnderlying: unit.n, confirmN: cfg.floorNoiseConfirmN, unit: 'N15' };
  }

  /**
   * TARGET_LADDER: the ladder's trip folded into the position's confirmation run (two reads ≥
   * FLOOR_HARD_CONFIRM_SEC apart, one fire per FLOOR_HARD_REFIRE_SEC — the hard floor's rule). A HELD position
   * (AI_AUTO_EXIT_HOLD) is read but never fired; the suppressed trip is logged once per 30 min.
   */
  private ladderExitFor(entry: RosterEntry, state: TrackerState, tick: TickReading, block: PacketLadder, reading: LadderReading, now: Date): LadderReading | null {
    const memo = state.ladder;
    if (!memo) return null;
    const trip = block.enforced && reading.trip !== null;
    const hold = this.gateCfg?.hold ?? this.futileCfg?.hold;
    if (trip && hold && isHeldPosition(hold, entry)) {
      if (now.getTime() - (memo.heldLoggedAt ?? Number.NEGATIVE_INFINITY) >= HELD_LOG_EVERY_MS) {
        memo.heldLoggedAt = now.getTime();
        this.logger.warn(`[target-ladder] HELD — ${reading.trip} on ${entry.symbol} (tracker ${entry.trackerId}) not fired: the owner holds it (AI_AUTO_EXIT_HOLD)`);
      }
      memo.confirm = confirmHardFloor(memo.confirm, false, now.getTime()).memo;
      return null;
    }
    const prevFiredAt = memo.confirm?.firedAt ?? null;
    const c = confirmHardFloor(memo.confirm, trip, now.getTime());
    memo.confirm = c.memo;
    // EXECUTABLE-PRICE CONFIRM: the volume fallback's "before" (the run's first read) and the fire to undo on a hold.
    if (trip && c.memo.reads === 1) memo.execVol = tick.contractBook?.volume ?? null;
    if (c.fire) memo.execPrevFiredAt = prevFiredAt;
    return c.fire ? reading : null;
  }

  /**
   * TARGET_LADDER: record the rule's EXIT_NOW — no judge call — exactly like the hard floor's
   * (recordHardFloorExit): the executor's poll and every guard (owner HOLD, F&O only, the daily cap, an exit
   * in flight), then the exit gate, whose TARGET_LADDER clause re-checks it on the packet AND the fresh LTP.
   * Never rejects. A failed write clears the fire, so the next confirming pass retries.
   */
  private async recordLadderExit(
    entry: RosterEntry,
    state: TrackerState,
    tick: TickReading,
    walls: { now: WallPair | null; prev: WallPair | null },
    wallsAt: string | null,
    greenFloorArmedLatched: boolean,
    reading: LadderReading,
    now: Date,
  ): Promise<JudgeOutcome> {
    const rule = reading.trip as NonNullable<LadderReading['trip']>;
    const fire: TripwireFire = { name: TARGET_LADDER_FIRE, detail: reading.detail };
    // EXECUTABLE-PRICE CONFIRM: the trail stop only (TARGET_TRAIL; the last target reached is a take-profit, not a
    // stop), REAL positions only, re-priced at the bid (ask for a short) beside the packet build.
    const memo = state.ladder;
    const stop = reading.stop;
    const execOn = rule === 'TARGET_TRAIL' && stop !== null && !!memo && !isPaperTracker(entry.trackerId);
    const execMode: ExecConfirmMode = execOn ? this.execMode() : 'off';
    const execJob: Promise<ExecCheck | null> =
      execOn && execMode !== 'off'
        ? this.execCheck(entry, tick, now, memo!.execVol ?? null, (px) => ladderTrailTripsAt(tick.side, stop as number, px))
        : Promise.resolve(null);
    try {
      const [check, packet] = await Promise.all([
        execJob,
        this.packets.build(
          entry,
          { ...tick, oiWallNow: walls.now, oiWallPrev: walls.prev, oiWallsAt: wallsAt, greenFloorArmedLatched },
          state.thesis?.value ?? null,
          [fire],
        ),
      ]);
      const execNote = check ? describeExecCheck(check, tick.ltp, stop as number, 'ladder stop') : null;
      if (check && memo && execHolds(execMode, check)) {
        memo.confirm = { since: null, reads: 0, firedAt: memo.execPrevFiredAt ?? null };
        this.logger.warn(
          `[target-ladder] STALE_PRINT_HELD — ${entry.symbol} (tracker ${entry.trackerId}): ${rule} not fired: ltp ${tick.ltp}, ` +
            `${tick.side === 'LONG' ? 'bid' : 'ask'} ${check.execPrice ?? 'n/a'}, ladder stop ${stop} — ${execNote}`,
        );
        return 'skipped';
      }
      if (check) {
        this.logger.log(
          `[target-ladder] exec-confirm(${execMode}) ${check.fire ? 'CONFIRMS' : 'WOULD HOLD (STALE_PRINT_HELD, observe — fired anyway)'} — ` +
            `${entry.symbol} (tracker ${entry.trackerId}): ${rule}: ltp ${tick.ltp}, ${tick.side === 'LONG' ? 'bid' : 'ask'} ${check.execPrice ?? 'n/a'}, ladder stop ${stop} — ${execNote}`,
        );
      }
      const observed = check && !check.fire ? ` [exec-confirm observe: WOULD HOLD — ${execNote}]` : '';
      const reason = `${TARGET_LADDER_REASON_PREFIX} ${rule}: ${reading.detail}${observed}`.slice(0, 500);
      const outcome = await this.ruleExit(
        entry,
        'LADDER',
        () =>
          this.verdicts.record({
            userId: entry.userId,
            trackerId: entry.trackerId,
            symbol: entry.symbol,
            verdict: 'EXIT_NOW',
            confidence: 'high',
            thesisStatus: 'INTACT',
            recoveryAvailable: false,
            reason,
            evidence: ['position.ltp', 'money.ladder'],
            invalidationPoint: null,
            reviewInSec: FLOOR_HARD_REFIRE_SEC,
            packet: packetAsJson(packet),
            promptVersion: TARGET_LADDER_STAMP,
            triggeredBy: [TARGET_LADDER_FIRE],
            netPnl: packet.money.netPnl,
            greenFloor: packet.money.greenFloorPrice,
          }),
        () => ({
          userId: entry.userId,
          trackerId: entry.trackerId,
          symbol: entry.symbol,
          rule: 'LADDER',
          urgency: 'normal',
          reason: `${rule}: ${reading.detail}${observed}`.slice(0, 500),
          wouldHave: `EXIT_NOW ${reason}`.slice(0, 500),
          severityN: null,
          sourceRef: null,
          payload: { ruleDetail: rule, stop, stage: reading.stage, netPnl: packet.money.netPnl, ltp: tick.ltp },
        }),
        now,
      );
      if (outcome === 'recorded') this.logger.warn(`[target-ladder] EXIT_NOW recorded — ${entry.symbol} (tracker ${entry.trackerId}): ${rule}: ${reading.detail}`);
      return 'evaluated';
    } catch (err) {
      if (state.ladder?.confirm) state.ladder.confirm = { ...state.ladder.confirm, firedAt: null };
      this.logger.error(`[target-ladder] could not record the EXIT_NOW for ${entry.symbol}: ${err instanceof Error ? err.message : String(err)} — retried next pass`);
      return 'failed';
    }
  }

  /** FLOOR_EXEC_PRICE_CONFIRM, read at use like HARD_LOSS_EXIT_RUPEES (default observe; a typo is observe, warned once). */
  private execMode(): ExecConfirmMode {
    const { mode, problem } = parseExecConfirmMode(process.env.FLOOR_EXEC_PRICE_CONFIRM);
    if (problem && !this.execModeWarned) {
      this.execModeWarned = true;
      this.logger.warn(`[exec-confirm] ${problem}`);
    }
    return mode;
  }

  /**
   * EXECUTABLE-PRICE CONFIRM (exec-price-confirm.ts): the book from the hub price this pass read (≤ 3 s old),
   * else ONE REST FULL quote (TickSource.restBook, bounded by EXEC_REST_TIMEOUT_MS); the trip re-read at the
   * bid (ask for a short); with no book, the day volume between the run's first read and now. Never rejects:
   * any failure is "no book".
   */
  private async execCheck(
    entry: RosterEntry,
    tick: TickReading,
    now: Date,
    volumeBefore: number | null,
    tripsAt: (execPrice: number) => boolean,
  ): Promise<ExecCheck> {
    let book: ContractBook | null = freshHubBook(tick.side, tick.contractBook ?? null, now.getTime());
    if (!book && this.ticks.restBook && tick.contractRef) {
      try {
        book = await withTimeout(this.ticks.restBook(entry.userId, tick.contractRef), EXEC_REST_TIMEOUT_MS, () => new Error('REST book read timed out'));
      } catch (err) {
        this.logger.warn(`[exec-confirm] ${entry.symbol}: no REST book (${err instanceof Error ? err.message : String(err)}) — volume fallback`);
        book = null;
      }
    }
    const execPrice = execPriceOf(tick.side, book);
    const volOk = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
    const volumeNow = volOk(book?.volume) ? book!.volume : (tick.contractBook?.volume ?? null);
    return execConfirm({
      execPrice,
      source: book?.source ?? null,
      tripsAtExec: execPrice !== null ? tripsAt(execPrice) : null,
      volumeBefore,
      volumeNow,
    });
  }

  /** The deadline look for this pass (square-off-look.ts), or null when off / outside the window. Never throws. */
  private deadlineLookFor(entry: RosterEntry, tick: TickReading, last: SentinelVerdictLike | undefined, now: Date): SquareOffLook | null {
    const cfg = this.gateCfg;
    if (!cfg?.squareOffLook) return null;
    const mtc = minutesToSessionClose(now, entry.exchange);
    const close = this.closeContextFor(entry);
    return squareOffLook({
      cfg,
      segment: tick.segment,
      kind: entry.kind,
      exchange: entry.exchange,
      minutesToClose: mtc.available ? mtc.value : null,
      expiryToday: tick.expiry !== null && tick.expiry === istWallClock(now).slice(0, 10),
      nowMs: now.getTime(),
      last: last ? { verdict: String(last.verdict), createdAt: new Date(last.createdAt) } : null,
      productType: close.productType,
      carry: close.carry,
    });
  }

  /**
   * The judge gate's view of this position on this pass: the cap's bypass facts,
   * the extra material-change fields for the re-judge snapshot, the verdict's
   * review time, and the packet's held marker / delta. Never throws on odd data —
   * an unreadable stored packet or trigger simply contributes nothing.
   */
  private gateFactsFor(
    entry: RosterEntry,
    state: TrackerState,
    tick: TickReading,
    noiseFloor: TickSnapshot['noiseFloor'] | null | undefined,
    greenFloorArmedLatched: boolean,
    last: SentinelVerdictLike | undefined,
    now: Date,
    /** The latest live row of ANY writer (a desk TIGHTEN row carries an exitTrigger): only the trigger-crossed read. */
    lastAny: SentinelVerdictLike | undefined = last,
  ): {
    facts: Omit<GateFacts, 'carried'>;
    snap: Partial<RejudgeSnapshot>;
    reviewDue: boolean | undefined;
    review: PacketReview | undefined;
    newsIds: string[];
    g2r: { peak: number; greenToRed: boolean; peakGreen: boolean } | undefined;
  } {
    const cfg = this.gateCfg!;
    const nowMs = now.getTime();
    const dir = tick.side === 'LONG' ? 1 : -1;
    const green = computeGreenFloor({ segment: tick.segment, entryPrice: tick.entryPrice, ltp: tick.ltp, qty: tick.qty, side: tick.side, valueFactor: valueFactorOf(entry) });

    // Armed floor breached: the noise floor when it is in charge, else the latched fixed floor.
    const floorLevel = noiseFloor ? (noiseFloor.armed ? noiseFloor.level : null) : greenFloorArmedLatched ? green.floorPrice : null;
    const floorBreached =
      floorLevel !== null && Number.isFinite(floorLevel) && Number.isFinite(tick.ltp) && (tick.ltp - floorLevel) * dir < 0;

    // The latest live verdict's machine-readable exit level.
    const triggerCrossed = exitTriggerCrossed(lastAny?.exitTrigger, tick);

    // Hard-risk windows the cycle can see: the last minutes of the session (not for
    // delivery holdings; for intraday cash, counted to the broker's MIS square-off)
    // and of expiry day. Max-loss and the daily-loss latch live in the executor's
    // gate and the core risk manager, mechanically.
    const mtc = minutesToSessionClose(now, entry.exchange);
    const left = mtc.available ? mtc.value : null;
    const expiryToday = tick.expiry !== null && tick.expiry === istWallClock(now).slice(0, 10);
    const hardRisk = hardRiskWindow(cfg, tick.segment, left, expiryToday, this.closeContextFor(entry).productType);

    // An adverse move since the last judgement, while losing. Segment-aware: cash
    // equity is measured in its own noise units (see isAdverseMove).
    const prev = previousJudged(last);
    const adverseMove =
      prev !== null && green.netPnl < 0 &&
      isAdverseMove(cfg, { segment: tick.segment, prevLtp: prev.ltp, ltp: tick.ltp, dir, noiseN: tick.noise?.contract?.n });

    // News: which fresh headline ids the judge has not been shown yet.
    const items = tick.freshNews ?? tick.freshNewsItems ?? null;
    const judged = (state.newsJudged ??= new Set<string>());
    if (items) {
      const live = new Set(items.map((i) => i.id));
      for (const id of [...judged]) if (!live.has(id)) judged.delete(id);
    }
    const unjudged = items ? items.filter((i) => !judged.has(i.id)) : [];

    // level-break: the level the underlying is beyond.
    const u = tick.underlyingLtp;
    const lvl = tick.side === 'LONG' ? tick.nearestSupport : tick.nearestResistance;
    const level = u !== null && lvl !== null && Number.isFinite(u) && Number.isFinite(lvl) && (u - lvl) * dir < 0 ? lvl : null;

    const lastAt = last ? new Date(last.createdAt) : null;
    const reviewInSec = typeof last?.reviewInSec === 'number' && last.reviewInSec > 0 ? last.reviewInSec : null;
    const reviewDue = lastAt && reviewInSec !== null ? nowMs - lastAt.getTime() >= reviewInSec * 1000 : undefined;

    // Green-to-red (2026-10-29): was the favourable extreme in profit NET of charges, and is the
    // position now at or below breakeven? Charges as computeGreenFloor counts them, at the peak.
    const rawPeak = tick.side === 'LONG' ? tick.holdingHigh : tick.holdingLow;
    const peak = rawPeak !== null && Number.isFinite(rawPeak) && rawPeak > 0 ? rawPeak : null;
    const peakGreen =
      cfg.greenToRed && peak !== null &&
      computeGreenFloor({ segment: tick.segment, entryPrice: tick.entryPrice, ltp: peak, qty: tick.qty, side: tick.side, valueFactor: valueFactorOf(entry) }).netPnl > 0;
    const greenToRed = peakGreen && green.netPnl <= 0;
    const memo = peak !== null && state.g2r?.peak === peak ? state.g2r : undefined;
    const g2r = peak !== null && peakGreen ? { peak, greenToRed, peakGreen } : undefined;

    const held = isHeldPosition(cfg.hold, entry);
    const stored = last?.packet as
      | { position?: { ltp?: unknown; underlyingLtp?: { available?: unknown; value?: unknown } } }
      | undefined;
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
    const since =
      cfg.packetDelta && last && lastAt
        ? {
            verdict: String(last.verdict),
            at: lastAt,
            reviewInSec,
            ltp: num(stored?.position?.ltp),
            underlyingLtp: stored?.position?.underlyingLtp?.available === true ? num(stored.position.underlyingLtp.value) : null,
            netPnl: num(last.netPnl),
            triggersThen: Array.isArray(last.triggeredBy) ? (last.triggeredBy as unknown[]).map(String) : [],
            newHeadlines: unjudged.map((i) => i.title),
          }
        : null;
    const review: PacketReview | undefined =
      held || since ? { ...(held ? { held: true } : {}), ...(since ? { since } : {}) } : undefined;

    return {
      facts: {
        nowMs,
        last: last && lastAt ? { verdict: String(last.verdict), createdAt: lastAt } : null,
        held,
        hardRisk,
        floorBreached,
        triggerCrossed,
        adverseMove,
        greenToRed,
        greenToRedOwed: greenToRed && !memo?.red,
        givebackGreenOwed: peakGreen && !memo?.giveback,
      },
      snap: {
        level,
        newsUnjudged: items ? unjudged.length : null,
        newsCount: tick.freshNewsCount,
        floorBreached,
        triggerCrossed,
        hardRisk,
        greenToRed,
      },
      reviewDue,
      review,
      newsIds: unjudged.map((i) => i.id),
      g2r,
    };
  }

  /**
   * Futile re-judge: the latest exit attempt per open tracker, in ONE read per
   * pass. Empty (⇒ no exit-blocked suppression) when the rule is off, no reader
   * is bound, or the read fails — fails OPEN, never blocks the pass.
   */
  private async exitAttemptsFor(entries: RosterEntry[], now: Date): Promise<Map<string, ExitAttempt>> {
    const watchedEntries = entries.filter((e) => e.watched);
    if (!this.futileCfg?.enabled || !this.exitAttempts || watchedEntries.length === 0) return new Map();
    try {
      return await this.exitAttempts.latestSince(
        [...new Set(watchedEntries.map((e) => e.userId))],
        watchedEntries.map((e) => e.trackerId),
        new Date(now.getTime() - this.futileCfg.cooldownMs),
      );
    } catch (err) {
      this.logger.warn(`[rejudge] exit-attempt read failed; no exit-blocked suppression this pass: ${err instanceof Error ? err.message : String(err)}`);
      return new Map();
    }
  }

  /** Why judging this position again cannot change anything right now, or null. Updates the qty memo. */
  private futileCause(
    entry: RosterEntry,
    state: TrackerState,
    qty: number,
    attempt: ExitAttempt | undefined,
    now: Date,
    segment?: string,
    lastVerdict?: string | null,
  ): FutileCause | null {
    const cfg = this.futileCfg;
    if (!cfg?.enabled) return null;
    if (isHeldPosition(cfg.hold, entry)) return 'held';
    const blocked = exitBlocked(attempt, state.blockedExit, qty, now.getTime(), cfg);
    state.blockedExit = blocked.memo;
    if (blocked.blocked) return 'exit-blocked';
    // Paper positions are excluded: their AI exit IS carried out (the paper close), so the exit-confirm re-look matters there.
    if (segment && !isPaperTracker(entry.trackerId) && observeOnlyExit(segment, lastVerdict)) return 'observe-only';
    return null;
  }

  /** Start one candidate's judgement detached, and register it as in flight. */
  private dispatch(c: JudgeCandidate, now: Date): Promise<JudgeOutcome> {
    const { entry, state } = c;
    // Committed to looking at this wall pair. Recorded BEFORE the work rather
    // than after it, so a transient packet or agent failure does not re-wake on
    // the identical unchanged transition — the backoff owns retries, and the
    // heartbeat still guarantees a look within HEARTBEAT_INTERVAL_MS.
    state.oiEvaluatedKey = wallKey(c.walls);
    // Whatever was carried is in `c.decision.fires` now; it has been delivered.
    state.carriedFires = [];
    if (c.decision.fires.some((f) => f.name === ZONE_FIRE)) this.zoneWatch?.delivered(entry.trackerId);
    state.wantedSince = null;
    // Exit authority: the forced alarm look is dispatched — the next one waits TRACKER_WAKE_MIN_GAP_MS.
    if (c.decision.fires.some((f) => f.name === ALARM_FIRE)) state.alarmLookAt = now.getTime();

    const job = this.judgeDetached(
      entry,
      state,
      c.tick,
      c.walls,
      c.wallsAt,
      c.greenFloorArmedLatched,
      c.decision,
      now,
      c.review,
    );
    const inFlight: InFlight = { job, fires: new Set(c.decision.fires.map((f) => f.name)) };
    this.judging.set(entry.trackerId, inFlight);
    // `job` never rejects (see judgeDetached), so this cannot leave an
    // unhandled rejection behind; the entry is freed only by ITS OWN job.
    void job.then((outcome) => {
      // Re-judge baseline: only a RECORDED judgement counts as "the judge was
      // asked" — a failed one leaves the fire free to wake it after the backoff.
      if (outcome === 'evaluated') {
        for (const f of c.decision.fires) {
          if (SUPPRESSIBLE_FIRES.has(f.name)) (state.rejudge ??= {})[f.name] = c.rejudgeSnap;
        }
        // Judge gate: these headlines have now been in front of the judge.
        if (c.newsIds?.length) for (const id of c.newsIds) (state.newsJudged ??= new Set<string>()).add(id);
        // Green-to-red: the judge has now seen this episode's state — once per transition per peak.
        if (c.g2r) {
          const m = state.g2r?.peak === c.g2r.peak ? state.g2r : { peak: c.g2r.peak, red: false, giveback: false };
          state.g2r = {
            peak: c.g2r.peak,
            red: m.red || c.g2r.greenToRed,
            giveback: m.giveback || c.decision.fires.some((f) => f.name === 'giveback-off-peak'),
          };
        }
      }
      if (this.judging.get(entry.trackerId) === inFlight) this.judging.delete(entry.trackerId);
      this.wakeSlotWaiters();
    });
    // Bulkhead watchdog: a judgement that never settles must not hold its slot forever.
    const watchdog = setTimeout(() => {
      if (this.judging.get(entry.trackerId) !== inFlight) return;
      this.judging.delete(entry.trackerId);
      this.logger.error(
        `sentinel judgement for ${entry.symbol} overran ${JUDGE_JOB_TIMEOUT_MS / 1000} s — its slot is freed; the position will be judged again on a later tick`,
      );
      this.wakeSlotWaiters();
    }, JUDGE_JOB_TIMEOUT_MS);
    watchdog.unref?.();
    void job.finally(() => clearTimeout(watchdog));
    return job;
  }

  /**
   * Run `work` — an overnight-review judgement — under the SAME cap and the SAME
   * one-in-flight-per-position rule as the live judgements.
   *
   * It QUEUES rather than skips, which is the one deliberate difference. A live
   * judgement refused a slot is asked again 30 seconds later with a fresher
   * packet; an overnight window that skipped would lose the position's review
   * for the night. So a review that arrives while the cap is full (or while a
   * live judgement on that position is running) waits until a slot frees, then
   * registers itself in `judging` — where a live tick sees it, counts it against
   * {@link JUDGE_CONCURRENCY}, and skips that position (carrying any fire) just
   * as it would for a live judgement in flight.
   *
   * Rejects with `work`'s own error; the slot is freed either way.
   */
  async runShared<T>(
    trackerId: string,
    work: () => Promise<T>,
    opts: { expired?: () => boolean; reserveLive?: () => boolean; lane?: 'signals' } = {},
  ): Promise<T> {
    if (opts.lane === 'signals') return this.runSignalLane(trackerId, work, opts.expired);
    // Never the last free slot(s): see LIVE_RESERVED_SLOTS. And checked on every
    // wake: a pre-open job still queued when its venue opens is dropped.
    for (;;) {
      if (opts.expired?.()) throw new SharedJobExpired();
      // The reservation only matters while live judging can happen: when every
      // venue the book holds is shut (08:30, after the closes) the caller says so
      // and overnight work may use every slot. Default: reserve.
      const reserved = (opts.reserveLive?.() ?? true) ? LIVE_RESERVED_SLOTS : 0;
      const room = this.judging.size < this.judgeCap - reserved;
      if (room && !this.judging.has(trackerId)) break;
      await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
    }
    let settle!: (outcome: JudgeOutcome) => void;
    const inFlight: InFlight = {
      job: new Promise<JudgeOutcome>((resolve) => {
        settle = resolve;
      }),
      fires: new Set(),
    };
    this.judging.set(trackerId, inFlight);
    try {
      const out = await withTimeout(work(), SHARED_JOB_TIMEOUT_MS, () => new SharedJobTimeout(SHARED_JOB_TIMEOUT_MS));
      settle('evaluated');
      return out;
    } catch (err) {
      settle('failed');
      if (err instanceof SharedJobTimeout) this.logger.error(`shared job ${trackerId}: ${err.message}`);
      throw err;
    } finally {
      if (this.judging.get(trackerId) === inFlight) this.judging.delete(trackerId);
      this.wakeSlotWaiters();
    }
  }

  /**
   * The signal pipeline's own lane: {@link SIGNAL_LANE_SLOTS} slot(s), independent of the exit
   * judgements' {@link JUDGE_CONCURRENCY}. Queues (re-checking `expired` on every wake), one job per
   * id, hard-limited to {@link SHARED_JOB_TIMEOUT_MS}.
   */
  private async runSignalLane<T>(id: string, work: () => Promise<T>, expired?: () => boolean): Promise<T> {
    for (;;) {
      if (expired?.()) throw new SharedJobExpired();
      if (this.signalLane.size < SIGNAL_LANE_SLOTS && !this.signalLane.has(id)) break;
      await new Promise<void>((resolve) => this.signalWaiters.push(resolve));
    }
    this.signalLane.add(id);
    try {
      return await withTimeout(work(), SHARED_JOB_TIMEOUT_MS, () => new SharedJobTimeout(SHARED_JOB_TIMEOUT_MS));
    } catch (err) {
      if (err instanceof SharedJobTimeout) this.logger.error(`signal-lane job ${id}: ${err.message}`);
      throw err;
    } finally {
      this.signalLane.delete(id);
      for (const resolve of this.signalWaiters.splice(0)) resolve();
    }
  }

  /** Every waiter re-checks; whoever finds room first takes the slot. */
  private wakeSlotWaiters(): void {
    for (const resolve of this.slotWaiters.splice(0)) resolve();
  }

  /**
   * The expensive tail — thesis, packet, `judge`, verdict write — for one
   * position, run DETACHED from the per-tick pass. Never rejects: the outcome is
   * returned for the report, and a failure is logged with the symbol exactly as
   * the cycle's own per-position catch did when this ran inline.
   *
   * `state` is the object captured at dispatch, never re-looked-up: if the
   * position is pruned meanwhile, this writes into an orphan rather than
   * resurrecting a map entry for a closed trade.
   */
  private async judgeDetached(
    entry: RosterEntry,
    state: TrackerState,
    tick: TickReading,
    walls: { now: WallPair | null; prev: WallPair | null },
    wallsAt: string | null,
    greenFloorArmedLatched: boolean,
    decision: TripwireResult,
    now: Date,
    review?: PacketReview,
  ): Promise<JudgeOutcome> {
    // The wall clock at dispatch, so a failure can be dated by when it HAPPENED.
    const dispatchedWall = Date.now();
    const progress = { stage: 'thesis' };
    try {
      await this.judgeAndRecord(entry, state, tick, walls, wallsAt, greenFloorArmedLatched, decision, now, progress, review);
      return 'evaluated';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`sentinel cycle failed for ${entry.symbol}: ${message}`);
      // ANY FAILED JUDGEMENT BACKS THE POSITION OFF — the thesis, the packet,
      // `judge` or the verdict write. Backing off only on `judge` used to be
      // right ("do not punish the agent for a Postgres problem"), but with
      // detached judgements and scarce slots a failure that writes no verdict
      // and opens no backoff leaves the position looking NEVER JUDGED, so it
      // wins a slot every tick and two of them starve every other position.
      state.agentFailures += 1;
      const wait = agentBackoffMs(state.agentFailures);
      // FROM THE FAILURE, NOT THE DISPATCH. A judge call can take minutes (the
      // CLI's timeout is 180 s per attempt); measured from dispatch, a 30 s or 1 m
      // backoff has already elapsed when the failure lands, so a broken CLI or an
      // expired token turns into back-to-back multi-minute calls on every
      // position, forever. The failure instant is the dispatching tick's `now`
      // advanced by the wall-clock time the call took — kept on the cycle's clock
      // so it compares with the `now` later ticks gate on — in whole seconds, which
      // is all a 30 s tick can resolve.
      const tookMs = Math.max(0, Math.floor((Date.now() - dispatchedWall) / 1000) * 1000);
      state.agentRetryAt = now.getTime() + tookMs + wait;
      // Once per window, here — not once per suppressed tick at the gate.
      this.logger.warn(
        `sentinel judgement failed at ${progress.stage} on ${entry.symbol} (${entry.trackerId}), ` +
          `${state.agentFailures} consecutive; backing off ${Math.round(wait / 1000)}s`,
      );
      return 'failed';
    }
  }

  private async judgeAndRecord(
    entry: RosterEntry,
    state: TrackerState,
    tick: TickReading,
    walls: { now: WallPair | null; prev: WallPair | null },
    wallsAt: string | null,
    greenFloorArmedLatched: boolean,
    decision: TripwireResult,
    now: Date,
    progress: { stage: string },
    review?: PacketReview,
  ): Promise<void> {
    const thesis = await this.thesisFor(entry, state, tick, now);
    progress.stage = 'packet';
    // Exit authority (live trackers, authority live): the supreme's brief, and — when the packet shows an alarm — a
    // FRESH chart read of the underlying on alarm.chart, both read at judgement time. Never throw.
    if (review?.authority) {
      const a = review.authority.alarm;
      const [brief, chart] = await Promise.all([this.briefFor(entry), a ? this.alarmChartFor(entry, tick, thesis, now) : Promise.resolve(null)]);
      review = { ...review, authority: { alarm: a ? { ...a, chart: chart! } : null, brief } };
    }

    const packetTick = {
      ...tick,
      oiWallNow: walls.now,
      oiWallPrev: walls.prev,
      oiWallsAt: wallsAt,
      greenFloorArmedLatched,
    };
    // The 5th argument only when the judge gate supplies one: absent ⇒ the call is exactly as before.
    const packet: ContextPacket = review
      ? await this.packets.build(entry, packetTick, thesis, decision.fires, review)
      : await this.packets.build(entry, packetTick, thesis, decision.fires);
    // News & events v2 OBSERVE: what the packet WOULD carry — stored beside the
    // verdict, never shown to the judge. Optional call: a packets double without it
    // is "off". It must never cost the verdict, so a throw is logged and dropped.
    const newsShadow = this.newsShadowFor(entry, packetTick, now);

    progress.stage = 'judge';
    // The trigger picks the model tier. `?? 'FIRE'` keeps the expensive tier
    // as the fallback: a decision that somehow reached here without saying why
    // it woke the agent must not be quietly downgraded — see `judge`. A throw
    // here (or anywhere in this method) is backed off in `judgeDetached`.
    const verdict = await withAiCallContext({ userId: entry.userId, positionId: entry.trackerId }, () =>
      this.agent.judge(packet, decision.trigger ?? 'FIRE'),
    );
    // A verdict came back and passed validation, so whatever was wrong has
    // cleared. Reset before the write; if the write then fails, `judgeDetached`
    // counts that as one fresh failure and backs off from 30 s.
    // Resetting the COUNTER is what matters, and it is why the backoff is over
    // consecutive failures rather than lifetime ones: without it, an occasional
    // bad reply spread over a long session would eventually silence a perfectly
    // healthy position for fifteen minutes at a time.
    state.agentFailures = 0;
    // Clearing the deadline is belt-and-braces — this line is only reachable when
    // `now >= agentRetryAt`, so the deadline is already in the past and cannot
    // gate a later tick. Kept because it makes the "no backoff pending" state
    // representable rather than merely unreachable.
    state.agentRetryAt = 0;

    // Price triggers: the judge's level and the instrument it watches. DATA ONLY —
    // arming, validation and execution all live in sentinel-executor (ruling R1).
    // No protective underlying level inside K noise units of the fixed reference (widenExitTrigger).
    const p = verdict.exitTrigger;
    if (p && this.discipline?.enabled) {
      const w = widenExitTrigger({
        ...p,
        exposure: exposureOf(entry.symbol, tick.side),
        floorArmUnderlying: tick.anchors?.floorArm?.underlying ?? null,
        bestUnderlying: tick.anchors?.best?.underlying ?? null,
        underlyingNow: tick.underlyingLtp,
        nUnderlying: tick.noise?.underlying1m?.n ?? null,
        k: this.discipline.floorHardExitN,
      });
      if (w.widenedFrom !== null) {
        this.logger.log(`[trigger-floor] ${entry.symbol} ${p.op} ${w.widenedFrom} → ${w.price} (${this.discipline.floorHardExitN} N from ${w.ref})`);
        verdict.exitTrigger = { ...p, price: w.price };
      }
    }
    // ADVISORY (supreme fixes 2026-11-28): a HELD position's look (AI_AUTO_EXIT_HOLD — the executor would only skip it
    // OWNER_HOLD) and an authority DRILL alarm's look never write an EXIT_NOW: it is stored as EXIT_ADVISORY with the
    // reason tagged, and no exit trigger (a trigger would arm a price exit). The executor polls EXIT_NOW only.
    const holdList = this.gateCfg?.hold ?? this.futileCfg?.hold;
    // A DRILL look only when the drill alarm's fire is the look's ONLY reason (review 2026-11-28): any real fire, a
    // due heartbeat or the live-gap merged into the same pass makes it a normal real look (EXIT_NOW stays EXIT_NOW;
    // the escalation runner still answers the drill alarm from it, observe-only).
    const drillLook =
      state.drillAlarmId !== undefined &&
      !decision.heartbeat &&
      decision.fires.length > 0 &&
      decision.fires.every((f) => f.name === ALARM_FIRE && (f as Partial<AlarmFire>).alarmId === state.drillAlarmId);
    const advisoryWhy = drillLook
      ? DRILL_ADVISORY_WHY
      : holdList && isHeldPosition(holdList, entry)
        ? 'owner hold (AI_AUTO_EXIT_HOLD)'
        : null;
    // A drill look's row is tagged whatever its verdict, so it never answers a REAL alarm (alarm look, escalation runner).
    const stored = advisoryWhy
      ? advisoryVerdict(verdict.verdict, verdict.reason, advisoryWhy, { tagAll: drillLook })
      : { verdict: verdict.verdict, reason: verdict.reason };
    if (advisoryWhy && stored.verdict !== verdict.verdict) {
      this.logger.warn(`[sentinel] ${entry.symbol} (tracker ${entry.trackerId}): ${verdict.verdict} recorded as ${stored.verdict} — ${advisoryWhy}; nothing is sold`);
    }
    const exitTrigger = advisoryWhy ? null : exitTriggerRecord(verdict, tick);
    if (newsShadow) this.logger.log(`[news-shadow] ${entry.symbol} ${verdict.verdict}: ${shadowSummary(newsShadow as never)}`);

    progress.stage = 'verdict write';
    await this.verdicts.record({
      // Taken from the entry, not from the argument: the roster carries the
      // tenant precisely so it cannot be paired with the wrong trade here.
      userId: entry.userId,
      trackerId: entry.trackerId,
      symbol: entry.symbol,
      verdict: stored.verdict as RecordVerdictInput['verdict'],
      confidence: verdict.confidence,
      thesisStatus: verdict.thesisStatus,
      recoveryAvailable: verdict.recoveryAvailable,
      reason: stored.reason,
      evidence: verdict.evidence,
      invalidationPoint: verdict.invalidationPoint,
      reviewInSec: verdict.reviewIn,
      packet: packetAsJson(packet),
      // Stamped from the agent, never hardcoded: Task 13's replay attributes a
      // behaviour change to a prompt change by diffing this field, and a stale
      // literal here would make a prompt edit look like a model regression.
      // Exit authority: the stamp of the prompt THIS packet was judged with (+x1 only on a live packet with alarm/brief).
      promptVersion: this.agent.promptVersionFor?.(packet) ?? this.agent.promptVersion,
      triggeredBy:
        decision.fires.length > 0 ? decision.fires.map((f) => f.name) : ['heartbeat'],
      netPnl: packet.money.netPnl,
      greenFloor: packet.money.greenFloorPrice,
      ...(exitTrigger ? { exitTrigger: exitTrigger as unknown as Prisma.InputJsonValue } : {}),
      ...(newsShadow ? { newsShadow } : {}),
    });
    this.alertOwner(entry, state, tick, packet, verdict, decision, now, review?.deadline);
  }

  /**
   * Owner alerts (ports/owner-alerts.port.ts) for a LIVE cash position — the executor acts on F&O
   * only, so on cash a human has to: the square-off decision's verdict (any verdict, once per look),
   * and any other EXIT_NOW at most once per position per 30 min. Paper never alerts. FIRE-AND-FORGET:
   * a throw or a rejection from the port is logged and never reaches the judgement.
   */
  private alertOwner(
    entry: RosterEntry,
    state: TrackerState,
    tick: TickReading,
    packet: ContextPacket,
    verdict: SentinelVerdict,
    decision: TripwireResult,
    now: Date,
    sq: SquareOffDecision | undefined,
  ): void {
    try {
      const port = this.ownerAlerts;
      if (!port || isPaperTracker(entry.trackerId)) return;
      if (tick.segment !== 'EQ_INTRADAY' && tick.segment !== 'EQ_DELIVERY') return;
      const squareOff = decision.fires.some((f) => f.name === SQUARE_OFF_DUE);
      const exit = verdict.verdict === 'EXIT_NOW';
      if (!squareOff && !exit) return;
      const nowMs = now.getTime();
      if (!squareOff && nowMs - (state.ownerExitAlertAt ?? Number.NEGATIVE_INFINITY) < OWNER_EXIT_ALERT_EVERY_MS) return;
      if (exit) state.ownerExitAlertAt = nowMs;
      const mtc = minutesToSessionClose(now, entry.exchange);
      const alert: OwnerAlert = {
        kind: squareOff ? 'square-off-decision' : 'observe-only-exit',
        key: squareOff
          ? `square-off:${entry.trackerId}:${istWallClock(now).slice(0, 10)}:${sq?.look ?? 'look'}`
          : `exit:${entry.trackerId}`,
        userId: entry.userId,
        trackerId: entry.trackerId,
        symbol: entry.symbol,
        exchange: String(entry.exchange).toUpperCase(),
        side: tick.side,
        qty: tick.qty,
        entryPrice: tick.entryPrice,
        ltp: tick.ltp,
        netPnl: packet.money.netPnl,
        verdict: verdict.verdict,
        confidence: verdict.confidence,
        reason: String(verdict.reason ?? '').split('\n')[0].slice(0, 240),
        minutesToSquareOff: mtc.available ? minutesToDeadline(this.gateCfg ?? { eqSquareOffLeadMin: 15 }, tick.segment, mtc.value) : null,
        deadlineIst: sq?.deadlineIst ?? null,
      };
      void Promise.resolve(port.send(alert)).catch((err: unknown) => this.ownerAlertFailed(entry, err));
    } catch (err) {
      this.ownerAlertFailed(entry, err);
    }
  }

  private ownerAlertFailed(entry: RosterEntry, err: unknown): void {
    this.logger.warn(`[owner-alert] ${entry.symbol} (${entry.trackerId}): alert failed, judgement unaffected: ${err instanceof Error ? err.message : String(err)}`);
  }

  /** The observe-mode shadow (see {@link judgeAndRecord}); null when off or on failure. */
  private newsShadowFor(entry: RosterEntry, packetTick: TickSnapshot, now: Date): Prisma.InputJsonValue | null {
    try {
      return this.packets.shadowNewsEvents?.(entry, packetTick, now) ?? null;
    } catch (err) {
      this.logger.warn(`[news-shadow] ${entry.symbol}: shadow blocks failed, verdict recorded without them: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** A full cap is expected under a slow judge; said once a minute, not once per skipped position per tick. */
  private reportCapFull(entry: RosterEntry): void {
    const nowMs = Date.now();
    if (nowMs - this.capReportedAt < OI_CAPTURE_INTERVAL_MS) return;
    this.capReportedAt = nowMs;
    this.logger.warn(
      `${this.judging.size} sentinel judgements already in flight (cap ${this.judgeCap}); ` +
        `${entry.symbol} (${entry.trackerId}) and any others wanting one wait for a later tick — ` +
        'their sensors, latch and OI capture keep running meanwhile',
    );
  }

  /**
   * The green-floor ratchet: once armed for a position, armed for the rest of its
   * life.
   *
   * Two layers, unioned, because neither is sufficient alone:
   *  - the DURABLE layer, read from the packet stored with the last verdict, is
   *    what survives a process restart, but it only records ticks that actually
   *    produced a verdict;
   *  - the IN-PROCESS layer catches an arming that happened on a tick the
   *    tripwires skipped, which the durable layer would never have seen.
   *
   * Union, never replacement — the latch may only ever move from false to true.
   */
  private armedLatch(
    entry: RosterEntry,
    tick: TickReading,
    last: { packet?: unknown } | undefined,
  ): boolean {
    const state = this.stateFor(entry);
    const armedNow = computeGreenFloor({
      segment: tick.segment,
      entryPrice: tick.entryPrice,
      ltp: tick.ltp,
      qty: tick.qty,
      side: tick.side,
      valueFactor: valueFactorOf(entry),
    }).armed;

    // The one exception to "only ever false -> true": a changed cost basis.
    if (state.greenFloorEntry !== undefined && state.greenFloorEntry !== tick.entryPrice) {
      state.greenFloorArmed = false;
    }
    state.greenFloorEntry = tick.entryPrice;
    state.greenFloorArmed = state.greenFloorArmed || armedNow || storedFloorArmed(last, tick.entryPrice);
    return state.greenFloorArmed;
  }

  /**
   * The thesis for this position, honouring {@link THESIS_RETRY_COOLDOWN_MS}.
   *
   * Only a placeholder is held back — `isRetryable` is the same predicate the
   * thesis service uses to decide whether to re-infer, so this cooldown suppresses
   * exactly the calls that would have made an API request and nothing else.
   */
  private async thesisFor(
    entry: RosterEntry,
    state: TrackerState,
    tick: TickReading,
    now: Date,
  ): Promise<EnsuredThesis> {
    const cached = state.thesis;
    if (
      cached &&
      isRetryableThesis(cached.value) &&
      now.getTime() - cached.at < THESIS_RETRY_COOLDOWN_MS
    ) {
      return cached.value;
    }

    // `TickSnapshot` is what the thesis service reads; the latch is irrelevant to
    // it (it looks at side, entry price, entry time, qty), so any value would do —
    // `false` is passed rather than the live latch to keep the inference input
    // independent of cycle state, which matters if it is ever replayed.
    const thesis = await this.thesis.ensureFor(entry, {
      ...tick,
      // The thesis reads side, entry price, entry time and qty; the walls and the
      // latch are irrelevant to it. Passed as empty rather than as live cycle
      // state so the inference input stays independent of it, which matters if
      // it is ever replayed.
      oiWallNow: null,
      oiWallPrev: null,
      oiWallsAt: null,
      greenFloorArmedLatched: false,
    });
    state.thesis = { value: thesis, at: now.getTime() };
    return thesis;
  }

  private stateFor(entry: RosterEntry): TrackerState {
    let state = this.state.get(entry.trackerId);
    if (!state) {
      state = {
        userId: entry.userId,
        greenFloorArmed: false,
        thesis: null,
        agentFailures: 0,
        agentRetryAt: 0,
        oi: null,
        oiEvaluatedKey: null,
        carriedFires: [],
        wantedSince: null,
        noiseFloor: { armed: false, level: null, entry: null },
      };
      this.state.set(entry.trackerId, state);
    }
    return state;
  }

  /**
   * The OI walls for this tick, captured at {@link OI_CAPTURE_INTERVAL_MS} rather
   * than at the poll rate, and reused from the last capture in between.
   *
   * Reusing rather than returning nulls between captures matters: a null pair
   * would make `oiWallShift` see the walls appear and disappear, and the packet
   * would report "no options chain for this symbol" on a symbol that plainly has
   * one. The sensors see a slightly older reading; they never see a hole.
   *
   * KEYED BY `tick.structureSymbol`, NOT BY `entry.symbol`. The chain is looked
   * up by UNDERLYING — `OptionsChainService.getExpiries` matches
   * `optionChainSnapshot.underlying` exactly and `instrument.symbol CONTAINS
   * underlying` — so a tradingsymbol like `NIFTY28AUG2524000CE` matches neither
   * and `walls()` returns `[]`.
   *
   * This is the worst of the four sites that had it wrong, because of the guard
   * on the line below: `wallsFor` runs ONLY when there is an expiry, i.e. only
   * for derivatives. So the mistake did not affect a subset of positions, it
   * affected ONE HUNDRED PERCENT of the positions this method is ever invoked
   * for. And the failure was actively misleading rather than merely silent —
   * `OiWallSnapshotService` warns that an empty result is indistinguishable
   * between "cash stock with no chain", "chain fetch failed" and "service not
   * wired", so a reader would conclude the first of those about an option.
   */
  private async wallsFor(
    entry: RosterEntry,
    tick: TickReading,
    now: Date,
  ): Promise<{ walls: { now: WallPair | null; prev: WallPair | null }; at: string | null }> {
    if (!tick.expiry) return { walls: { now: null, prev: null }, at: null };
    // Same no-fallback rule as the packet and the thesis: calling with the
    // tradingsymbol is a guaranteed miss, and the miss is reported as an
    // ambiguous "no walls" that reads as a fact about the instrument.
    if (!tick.structureSymbol) return { walls: { now: null, prev: null }, at: null };

    const state = this.stateFor(entry);
    const cached = state.oi;
    if (cached && now.getTime() - cached.at < OI_CAPTURE_INTERVAL_MS) {
      // The CAPTURE time, not this tick's — the packet must not claim a
      // minute-old reading was taken just now.
      return { walls: cached.walls, at: new Date(cached.at).toISOString() };
    }

    const walls = await this.oiWalls.captureAndCompare(
      // The UNDERLYING — see the note above. This also changes the spelling of
      // the snapshot table's `symbol` key for derivatives; lineage is already
      // segregated by `expiry`, so the only effect is that any rows written
      // under the old tradingsymbol key are orphaned rather than mis-compared.
      tick.structureSymbol,
      tick.expiry,
      tick.underlyingLtp,
    );
    state.oi = { at: now.getTime(), walls };
    return { walls, at: now.toISOString() };
  }

  private warnMissingUnderlying(entry: RosterEntry): void {
    if (this.warnedMissingUnderlying.has(entry.trackerId)) return;
    this.warnedMissingUnderlying.add(entry.trackerId);
    this.logger.warn(
      `tick for ${entry.symbol} (${entry.trackerId}) arrived with no underlyingLtp on a cash ` +
        'segment; the cycle set it to ltp so the level sensors can still see. The tick source ' +
        'should be setting it — for cash the contract IS the underlying.',
    );
  }

  /** Drop carry-over for these tenants' trackers that are no longer on the roster. */
  /**
   * Blind-watch (2026-11-19): a REAL position whose full sensor pass has not completed for
   * SENTINEL_BLIND_ALERT_MS gets one owner alert (de-duplicated 30 min per position). Paper never alerts.
   */
  private noteBlind(entry: RosterEntry, ok: boolean): void {
    if (isPaperTracker(entry.trackerId)) return;
    const mins = this.blind.record(entry.trackerId, ok, Date.now());
    if (mins === null) return;
    void sendOpsAlert(
      `sentinel-blind:${entry.trackerId}`,
      `GrW sentinel BLIND on a REAL position: ${entry.symbol} has had no completed check for ${mins} min ` +
        '(broker/data calls not answering). Only the fast ₹ hard-loss guard is covering it. Check the position yourself.',
    );
  }

  private prune(owners: Set<string>, live: Set<string>, watched: Set<string>): void {
    for (const [trackerId, state] of this.state) {
      if (owners.has(state.userId) && !live.has(trackerId)) {
        this.state.delete(trackerId);
        this.warnedMissingUnderlying.delete(trackerId);
      }
    }
    for (const u of owners) this.sensorBook?.prune(u, watched);
    for (const u of owners) this.newsWatch?.prune(u, watched);
  }

  /**
   * News & events v2 sensor inputs (R4/R5). `true`: the unseen fresh own-instrument ids
   * (empty inside the news cooldown, so a busy tape cannot fire every pass) and the
   * nearest un-fired timed high-impact event ≤ EVENT_WAKE_LEAD_MIN. `observe`: no input
   * keys — the would-be event fire is logged once instead. `false`: {}.
   */
  private newsInputs(entry: RosterEntry, tick: TickReading, st: TrackerState, now: Date): Pick<TripwireInput, 'newsUnseen' | 'eventNear'> {
    const cfg = this.newsCfg;
    if (!cfg?.computing) return {};
    const out: Pick<TripwireInput, 'newsUnseen' | 'eventNear'> = {};
    // Edge-trigger news-hit whenever v2 computes, not only when it renders: in `observe`
    // the legacy sensor re-fired every pass while any headline was < 30 min old (prod
    // 2026-10-19: 45 judge calls in 25 min on one position, which the futile-rejudge rule
    // must let through because news-hit is a new-risk fire). New headlines still fire at once.
    if (tick.freshNews) {
      const seen = (st.newsSeen ??= new Set<string>());
      const live = new Set(tick.freshNews.map((f) => f.id));
      for (const id of [...seen]) if (!live.has(id)) seen.delete(id);
      const cooling = now.getTime() - (st.lastNewsFireAt ?? -Infinity) < cfg.wakeCooldownMin * 60_000;
      out.newsUnseen = cooling ? [] : tick.freshNews.filter((f) => !seen.has(f.id));
    }
    const near = this.nearEvent(entry, tick, st, now, cfg.eventWakeLeadMin);
    if (cfg.rendering) out.eventNear = near;
    else if (near) {
      (st.eventsFired ??= new Set<string>()).add(near.id);
      this.logger.log(`[news-wake] observe: would fire event-near on ${entry.symbol}: ${near.title} in ${near.minutesAway} min`);
    }
    return out;
  }

  /** The nearest timed high-impact event ≤ `leadMin` away not yet fired for this tracker; a synchronous peek, never throws. */
  private nearEvent(
    entry: RosterEntry,
    tick: TickReading,
    st: TrackerState,
    now: Date,
    leadMin: number,
  ): { id: string; title: string; minutesAway: number } | null {
    const fired = (st.eventsFired ??= new Set<string>());
    if (!this.events || !tick.structureSymbol) return null;
    const p = newsPositionOf(tick.structureSymbol, entry.exchange, tick.expiry);
    if ('unresolved' in p) return null;
    let peek;
    try {
      peek = this.events.peek(p, now);
    } catch {
      return null;
    }
    if (peek.status !== 'ok') return null;
    const live = new Set(peek.events.map((e) => e.id));
    for (const id of [...fired]) if (!live.has(id)) fired.delete(id);
    const e = peek.events.find((x) => x.impact === 'high' && !x.allDay && x.status !== 'happened' && x.minutesAway <= leadMin && !fired.has(x.id));
    return e ? { id: e.id, title: e.title, minutesAway: e.minutesAway } : null;
  }

  /** After the sensors: remember what news-hit / event-near fired on, so neither fires twice (R4). */
  private markNewsFired(st: TrackerState, fires: TripwireFire[], newsIn: Pick<TripwireInput, 'newsUnseen' | 'eventNear'>, now: Date): void {
    if (newsIn.newsUnseen?.length && fires.some((f) => f.name === 'news-hit')) {
      const seen = (st.newsSeen ??= new Set<string>());
      for (const f of newsIn.newsUnseen) seen.add(f.id);
      st.lastNewsFireAt = now.getTime();
    }
    if (newsIn.eventNear && fires.some((f) => f.name === 'event-near')) (st.eventsFired ??= new Set<string>()).add(newsIn.eventNear.id);
  }
}

/** The verdict-row fields the judge gate reads (a structural subset of the Prisma row). */
type SentinelVerdictLike = {
  verdict: string;
  createdAt: Date;
  reviewInSec?: number | null;
  netPnl?: number | null;
  triggeredBy?: unknown;
  packet?: unknown;
  exitTrigger?: unknown;
  /** Exit authority: tells the agent's own verdicts from `rule:` stamps (alarm-look.ts lastAgentVerdictMs). */
  promptVersion?: string | null;
};

/** Cap bypasses worth one log line each when they let a wake through (2026-10-29 additions). */
const LOGGED_BYPASSES: ReadonlySet<CapBypass> = new Set<CapBypass>(['square-off-due', 'green-to-red', 'giveback-green']);

/** How one detached judgement ended, as the report bucket it lands in. */
/** 'skipped': a rule exit held by the executable-price confirm (FLOOR_EXEC_PRICE_CONFIRM=act) — no verdict written. */
type JudgeOutcome = 'evaluated' | 'failed' | 'skipped';

/** Exit authority: no open alarms (the authority off, or nothing open). */
const NO_ALARMS: ReadonlyMap<string, AlarmRow[]> = new Map();

/** A finite number, else null. */
const finiteOrNull = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);

/**
 * Exit authority: the forced alarm look folded into this pass's decision — the `alarm` fire added (first, so it
 * leads the packet's trigger list), a judgement wanted, at the FIRE tier. Applied after every wake gate, so
 * none of them can drop it. `null` ⇒ the decision unchanged (the same object).
 */
export function withAlarmFire(decision: TripwireResult, fire: AlarmFire | null): TripwireResult {
  if (!fire) return decision;
  return { ...decision, fires: mergeFires([fire], decision.fires), shouldEvaluate: true, trigger: 'FIRE' };
}

/** `a` plus whichever of `b` it does not already name, first occurrence kept. */
function mergeFires(a: TripwireFire[], b: TripwireFire[]): TripwireFire[] {
  if (b.length === 0) return a;
  const seen = new Set(a.map((f) => f.name));
  return [...a, ...b.filter((f) => !seen.has(f.name) && (seen.add(f.name), true))];
}

/**
 * Fold fires carried from earlier ticks (see `TrackerState.carriedFires`) into
 * this tick's decision. A carried fire is a fire the agent has not yet seen, so
 * it wakes the agent at the FIRE tier exactly as a fresh one would.
 */
export function withCarriedFires(decision: TripwireResult, carried: TripwireFire[]): TripwireResult {
  if (carried.length === 0) return decision;
  return { ...decision, fires: mergeFires(decision.fires, carried), shouldEvaluate: true, trigger: 'FIRE' };
}

/** The sensor whose fire depends only on the wall pair, and so can repeat. */
export const OI_WALL_SHIFT = 'oi-wall-shift';

/**
 * A comparable identity for a wall pair. `null` when there are no walls, which
 * can never match a real reading and so never suppresses anything.
 */
export function wallKey(walls: { now: WallPair | null; prev: WallPair | null }): string | null {
  if (walls.now === null) return null;
  const p = walls.prev;
  return `${walls.now.callWall}/${walls.now.putWall}|${p ? `${p.callWall}/${p.putWall}` : 'none'}`;
}

/**
 * Drop an `oi-wall-shift` fire for a transition the agent has already been woken
 * for, and recompute whether anything is left worth waking it for.
 *
 * The sensors are pure and stateless by design — they answer "do these two
 * readings differ", which is the right question for a sensor and the wrong one
 * for a scheduler. Since `wallsFor` serves the same pair for up to a minute, the
 * honest answer stays "yes" for the whole window, so the de-duplication has to
 * live in the caller that knows what it has already looked at.
 *
 * Only this one sensor is de-duplicated. The others read live prices, volume or
 * news counts that move on their own between ticks; `oi-wall-shift` is the only
 * one whose entire input is a value this service deliberately holds still.
 */
export function suppressRepeatWallShift(
  decision: TripwireResult,
  key: string | null,
  evaluatedKey: string | null,
): TripwireResult {
  if (key === null || key !== evaluatedKey) return decision;

  const fires = decision.fires.filter((f) => f.name !== OI_WALL_SHIFT);
  if (fires.length === decision.fires.length) return decision;
  // The heartbeat is untouched: suppressing a repeat must never suppress the
  // scheduled look that exists to catch what the sensors miss.
  return { ...decision, fires, shouldEvaluate: fires.length > 0 || decision.heartbeat };
}

/** See {@link AGENT_RETRY_BASE_MS}. Exported so the backoff shape is testable directly. */
export function agentBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0;
  // Shift rather than Math.pow, and cap the exponent: 2 ** 1024 is Infinity, and
  // an Infinity retry time would take the position offline permanently.
  const exponent = Math.min(consecutiveFailures - 1, 20);
  return Math.min(AGENT_RETRY_BASE_MS * 2 ** exponent, AGENT_RETRY_MAX_MS);
}

/**
 * For a cash position the contract IS the underlying, so `underlyingLtp` must be
 * `ltp`. A null there is not a stated absence, it is a hole: every sensor that
 * compares a price against a level is REQUIRED to stay silent without an
 * underlying (see the SCALE HAZARD note on `TripwireInput`), so an equity tick
 * that forgets this field turns `levelBreak` off on every equity position and
 * looks exactly like "the level was never touched".
 *
 * Only cash is repaired. For OPT/FUT the spot genuinely is a separate number and
 * a missing one must stay missing — substituting the premium there would compare
 * 120 against a 24000 level and read as a permanent breach.
 *
 * THE PROVENANCE IS REPAIRED WITH THE VALUE, and it has to be. A tick that
 * reached here with no `underlyingLtp` carries the source and reason of whatever
 * FAILED to produce one — "broker FULL-mode quote", "could not be resolved".
 * Substituting the price while leaving those behind would put a present value
 * under a failed source: the packet would report an equity's spot as having come
 * from a broker quote that was never made, with `at` stamped and the whole thing
 * persisted verbatim for replay. A block that is present but wrong is worse than
 * one that is missing, precisely because it arrives with provenance attached.
 */
export function withCashUnderlying(tick: TickReading): TickReading {
  const isCash = tick.segment === 'EQ_DELIVERY' || tick.segment === 'EQ_INTRADAY';
  if (!isCash || Number.isFinite(tick.underlyingLtp as number)) return tick;
  return {
    ...tick,
    underlyingLtp: tick.ltp,
    underlyingLtpSource: SPOT_SOURCE_CASH,
    // The read time of `ltp` itself, which this tick does not carry — so null,
    // and the packet falls back to its own build time. Keeping a stale `at` from
    // a failed lookup would date the price to a reading that never happened.
    underlyingLtpAt: null,
    underlyingLtpReason: null,
  };
}
