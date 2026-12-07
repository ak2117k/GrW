import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { contractValueFactor } from '@td/shared';
import { computeGreenFloor, type Segment, type Side } from '../charges';
// A VALUE import, deliberately. `import type` is erased, so
// `design:paramtypes` would emit `Object` for this parameter and Nest could not
// resolve it by type — the class has to survive to runtime to be its own token.
import { SentinelVerdictRepository } from '../repositories/sentinel-verdict.repository';
import type { TripwireFire } from '../tripwires/types';
import type { Ownership, RosterEntry } from './roster.service';
import { sessionFor } from '../market-sessions';
import type { SessionClock } from '../../market-hub/session-clock';
import { liveSessionClock } from '../overnight/overnight-calendar';
import { MACRO_CUES, type MacroCuesReader } from '../ports/market-cues.port';
import { newsKeyFor } from '../../news/services/underlying-news-aliases';
import type { CommodityCueKey, CommodityQuote, CueRecord, GiftGap, MarketCuesSnapshot, UsQuote } from '../../market-cues/market-cues.types';
import type { Exposure, FloorAnchors, FloorBasis, MinuteBar, NoiseFloor, NoiseReading, NoiseUnitValue, PriceAnchor } from '../../exit-discipline/types';
import type { PacketSpike } from './cycle-spike';
import { scaledUnderlyingNoise } from '../../exit-discipline/noise';
import { exposureOf } from '../../exit-discipline/exposure';
import { underlyingAgainst } from '../../exit-discipline/hard-floor';
import type { PacketLadder } from '../../exit-discipline/target-ladder';
import type { ContractBook } from '../../exit-discipline/exec-price-confirm';
import { NEWS_EVENTS_CONFIG, type NewsEventsConfig } from '../../news-events/config';
import { baseSymbol, newsPositionOf } from '../../news-events/keys';
import type { EventsPeek, FreshItem, NewsPeek, NewsPosition } from '../../news-events/types';
import { MARKET_EVENTS, type EventsReader } from '../ports/events.port';
import { NEWS_INDEX, type NewsIndexReader } from '../ports/news-index.port';
import { allEventsAbsent, allNewsAbsent, eventsBlocks, newsBlocksV2, type EventsBlocksV2, type NewsBlocksV2 } from './news-events-blocks';
import { MBM_CONFIG, type MbmConfig } from '../../mbm/mbm.config';
import { TUNING_READER, type TuningReader } from '../../self-review/tuning/tunables';
// A VALUE import: MbmClient is injected by class, so design:paramtypes must see it.
import { MbmClient } from '../../mbm/services/mbm-client.service';
import { mbmInstrumentFor } from '../../mbm/domain/mbm-applies';
import { MBM_BLOCK_SOURCE, STOCK_MOVE_BLOCK_SOURCE, marketBehaviourValue, stockMoveValue, type StockMoveValue } from './market-behaviour-block';
import { STOCK_MOVE_READER, type StockMoveReader } from '../../stock-move/stock-move.service';
import { underlyingName } from '../../night-report/domain/night-report.logic';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import { LESSONS_READER, type InjectedLesson, type InjectionScope, type LessonsReader } from '../../self-review/lessons/types';
import { ConfigService } from '@nestjs/config';
import { CASH_OI_WALLS_REASON, equityBlockEnabled, equityBlocks, isCashSegment, parseSquareOffIst, type EquityBlock, type EquityTickInputs } from './equity-blocks';
import type { SquareOffDecision } from './square-off-look';
import type { PacketAlarm } from './alarm-look';
import { OiReadService } from './oi-read.service';
import { MultiTimeframeReaderService } from './multi-timeframe-reader.service';

/** F2/F3 (correctness review 2026-11-16): each read is skipped after this long so a slow DB never delays a verdict. */
export const PACKET_EXTRA_READ_TIMEOUT_MS = 1_500;
/** The entry judge's market read (marketRead): entries can wait longer for fresh bars and the chain. */
export const MARKET_READ_TIMEOUT_MS = 20_000;

/** MBM_PACKET=observe: at most one `[mbm-packet] would add …` line per position per this window. */
export const MBM_PACKET_LOG_EVERY_MS = 15 * 60_000;
/** The self-review tunable that may clear the MBM readings for the judge (see mbmPacketMode). */
export const MBM_PACKET_TUNABLE = 'mbm.packet';

/**
 * Every packet field is either present WITH provenance, or explicitly absent
 * WITH a reason. There is no third state and no silent zero.
 *
 * This matters more for an LLM than for a scoring function: handed a packet
 * where the OI block is quietly missing, the model will not say "I cannot see
 * OI" — it will reason fluently from the eight blocks it can see and sound
 * exactly as confident. Absent evidence must be present as an absence.
 * (Same lesson as commit 34e1268.)
 *
 * The corollary bites just as hard in the other direction: a field that is
 * present but WRONG is worse than one that is missing, because it arrives with
 * provenance attached and is persisted verbatim for replay. See
 * `clampFloorTowardLtp` for the case that taught us that here.
 */
export type Block<T> =
  | { available: true; value: T; source: string; at: string }
  | { available: false; reason: string };

export function absent(reason: string): Block<never> {
  return { available: false, reason };
}

export function present<T>(value: T, source: string, at: string): Block<T> {
  return { available: true, value, source, at };
}

/**
 * A finite number, or a stated absence. Every numeric block in the packet goes
 * through here: `Number.isFinite`, never `!== null`. A NaN marked `present`
 * reaches the agent as a real reading — it does not crash on "volume NaN x the
 * 20-day average", it reasons confidently from it. Task 6 hardened the sensors
 * the same way; the packet is the second, independent consumer of the same
 * fields.
 */
function numberBlock(
  value: number | null | undefined,
  source: string,
  at: string,
  reason: string,
): Block<number> {
  return Number.isFinite(value as number) ? present(value as number, source, at) : absent(reason);
}

/**
 * The widest gap between the solved floor and `ltp` that can be a rounding
 * artifact rather than real distance: two ticks of ₹0.01. See
 * {@link clampFloorTowardLtp}.
 */
export const FLOOR_CLAMP_TOLERANCE_RUPEES = 0.02;

/**
 * Repair the one-tick rounding artifact in the floor — and NOTHING else.
 *
 * `computeGreenFloor` returns a `floorPrice` for every position with qty != 0.
 * It is a TARGET while the trade is unarmed and a PROTECTIVE LEVEL once armed,
 * and the same number serves both roles. The only defect worth repairing here is
 * the conservative one-tick rounding applied after convergence: at the arming
 * tick that can leave the floor a single tick on the wrong side of the market —
 * above `ltp` for a LONG, below it for a SHORT — which a Stage 1 executor would
 * turn into a stop on the wrong side of the book.
 *
 * Clamping unconditionally is far worse than not clamping at all. A LONG at
 * entry 100, qty 100, ltp 90 is ₹1050 underwater and its floor is ₹102.01; an
 * unscoped clamp reports `greenFloorPrice: 90` next to `netPnl: -1050`, and the
 * agent reads "I am sitting exactly on my protected floor" when it is ₹12 away.
 * That lie carries provenance and is persisted, so it replays identically
 * forever. Hence the tolerance: only a gap small enough to BE the rounding
 * artifact is closed. Anything larger is real distance and is reported as it is.
 *
 * Gating on `armed` instead would not be enough — a latched-armed position that
 * has pulled back to 100.50 with a floor at 102.01 is genuinely ₹1.51 below its
 * floor, and that gap is the whole signal.
 */
export function clampFloorTowardLtp(
  floorPrice: number | null,
  ltp: number,
  side: Side,
): number | null {
  if (floorPrice === null || !Number.isFinite(floorPrice)) return null;
  // A LONG's floor sits below the market; a SHORT's sits above it.
  const onWrongSide = side === 'LONG' ? floorPrice > ltp : floorPrice < ltp;
  if (!onWrongSide) return floorPrice;
  if (Math.abs(floorPrice - ltp) > FLOOR_CLAMP_TOLERANCE_RUPEES) return floorPrice;
  return ltp;
}

/** IST is UTC + 5:30. Same convention as `common/utils/market-hours.ts`. */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** NSE regular session ends 15:30 IST — minutes since IST midnight. */
export const SESSION_CLOSE_MIN = 15 * 60 + 30;

/**
 * IST wall-clock time as 'YYYY-MM-DD HH:mm:ss IST'.
 *
 * The packet's clock field is named `nowIst` and must therefore BE IST. A UTC
 * instant under that label invites the agent to be wrong about the close by five
 * and a half hours — exactly the confident-from-bad-evidence failure the packet
 * exists to prevent. Same `Asia/Kolkata` formatter as
 * `TradeTrackerService.istDateString`, extended to the time of day.
 */
export function istWallClock(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}:${part('second')} IST`;
}

/**
 * Minutes remaining in this position's OWN session, as a block.
 *
 * Derived here rather than left to the agent: "how long have I got" is the
 * quantity every prompt actually wants, and computing it from a timestamp is
 * timezone arithmetic an LLM should never be asked to perform.
 *
 * IT IS KEYED ON THE POSITION'S EXCHANGE, and that is the fix. This used to
 * count down to a hardcoded 15:30 for everything, so an MCX position — which
 * trades until 23:30 — was told at 16:00 that "the session has already closed,
 * nothing left to run today". The agent reads this block to decide how much time
 * a trade has to recover, so on a commodity contract it was being handed a
 * false deadline with provenance attached, at exactly the hours when crude and
 * gold are most active. `exchange` defaults to NSE so an omitted argument keeps
 * the prior behaviour rather than silently widening someone's session.
 *
 * HOLIDAYS AND THE MCX LATE CLOSE ARE MODELLED, through the market hub's
 * `SessionClock` (default: {@link liveSessionClock}, i.e. the shipped holiday
 * calendar plus `HUB_MCX_LATE_CLOSE`). The plain `market-sessions.ts` window
 * knew neither, so from 2026-11-02 an MCX position still trading to 23:55 was
 * told at 23:31 that its session had closed — a false deadline — and on an
 * exchange holiday the agent was handed a countdown to a close that never came.
 */
export function minutesToSessionClose(
  now: Date,
  exchange = 'NSE',
  clock: SessionClock = liveSessionClock(),
): Block<number> {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const day = ist.getUTCDay();
  if (day === 0 || day === 6) {
    return absent('not a trading day (IST weekend) — no session close to count down to');
  }
  if (!clock.isTradingDay(exchange, now)) {
    return absent(
      `not a trading day for ${exchange} (exchange holiday) — no session close to count down to`,
    );
  }
  const remaining = clock.minutesToClose(exchange, now);
  // Today's window, late close included — never the static table's.
  const { openMin, closeMin } = clock.tradingWindow(exchange, now) ?? sessionFor(exchange);
  const hhmm = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  if (remaining === null) {
    // BEFORE-OPEN and AFTER-CLOSE are different facts and the agent reasons
    // differently about each: one means the trade has a full session ahead of
    // it, the other that nothing more can happen today. Collapsing both into
    // "not open" would tell a pre-market position it had run out of time.
    const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    return absent(
      minutes < openMin
        ? `the ${exchange} session has not opened yet (it opens ${hhmm(openMin)} IST) — the ` +
            'full session is still ahead of this position'
        : `the ${exchange} session has already closed (${hhmm(closeMin)} IST) — nothing left ` +
            'to run there today',
    );
  }
  return present(
    remaining,
    `derived from IST wall clock (${exchange} closes ${hhmm(closeMin)} today; exchange holidays ` +
      'and the MCX late-close season are modelled)',
    now.toISOString(),
  );
}

/**
 * The four ways `underlyingLtp` can be sourced, spelled out because the packet
 * carries this string verbatim as provenance and the agent is taught to read it.
 * "A live tick" and "a REST quote" are not the same evidence — the first is the
 * market's last print, the second a snapshot the broker composed for us — and an
 * operator reading a stored packet must be able to tell which they are seeing.
 *
 * THEY LIVE HERE, not beside the tick source that produces them, and that
 * placement is load-bearing. `sentinel-cycle.service.ts` needs
 * {@link SPOT_SOURCE_CASH} for its cash repair, and the Stage-0 isolation
 * property is that no order-placing service is reachable BY FOLLOWING IMPORTS
 * from the cycle. `tick-source.adapter.ts` imports `UserFeedManager`, which
 * reaches the broker — so importing the constant from there would quietly make
 * the cycle broker-reachable and break the property the module spec asserts.
 * This service is already imported by both and reaches nothing.
 */
export const SPOT_SOURCE_CASH = 'market-data (underlying spot — the contract IS the underlying)';
export const SPOT_SOURCE_LIVE = 'market-data (underlying spot — live feed tick)';
export const SPOT_SOURCE_QUOTE = 'market-data (underlying spot — broker FULL-mode quote)';
export const SPOT_SOURCE_HUB = 'market-hub (underlying spot — hub price: live tick or critical-lane quote, ≤ 10 s old)';

export interface TickSnapshot {
  segment: Segment;
  side: Side;
  /**
   * The symbol the LEVEL BOOK and the NEWS FEED are keyed by — which for a
   * derivative is NOT the tradingsymbol, and null when it cannot be resolved.
   *
   * Carried on the tick rather than derived here, and that placement is the
   * point. `entry.symbol` is the broker's tradingsymbol and deliberately stays
   * that way, because a verdict row spelling a symbol the broker never used
   * would be unjoinable against the tracker it came from. But
   * `NIFTY28AUG2524000CE` matches nothing in the instrument master (which holds
   * cash equities) and nothing in `relatedSymbols` (which holds base symbols),
   * so using it here makes the level-book and headline blocks permanently
   * absent for every derivative — silently, and in the packet the agent
   * actually reads.
   *
   * The tick source resolves the underlying once per contract and puts the
   * answer here. Resolving it a second time in this service would duplicate the
   * derivative logic and let the two paths drift apart — which is exactly how
   * the tripwire path came to be fixed while this one was not.
   *
   * NULL MEANS DO NOT ASK. It is never a licence to fall back to the
   * tradingsymbol: that call is guaranteed to miss, and a miss is reported as
   * "no level book for this symbol", which reads as a fact about the market
   * rather than a failure to look.
   */
  structureSymbol: string | null;
  /**
   * The exact contract whose candles the level book must be built from, when a
   * name alone is ambiguous — today only an MCX underlying, where `CRUDEOIL`
   * names a future per month and a far-month option's book is ITS month's.
   * Absent/null for every NSE/BSE underlying, which resolve by name as before.
   */
  structureInstrument?: StructureInstrument | null;
  entryPrice: number;
  qty: number;
  ltp: number;
  /**
   * Price of the UNDERLYING. Equal to `ltp` for cash segments; for OPT/FUT this
   * is the spot while `ltp` is the contract's own price. Null when unresolvable —
   * sensors that compare against levels or OI walls must then stay silent rather
   * than fall back to `ltp` (see the SCALE HAZARD note on TripwireInput).
   */
  underlyingLtp: number | null;
  /**
   * When `underlyingLtp` was actually READ, as an ISO string, or null to fall
   * back to the packet's build time.
   *
   * The spot may be up to `SPOT_STALENESS_MS` (60s) old and still be served, so
   * stamping the build time on it puts a wrong `at` on a block whose whole
   * contract is "present WITH provenance". Same rule as `oiWallsAt`. Null for
   * cash, where the underlying IS `ltp` and there is no separate read to date.
   */
  underlyingLtpAt: string | null;
  /**
   * WHICH SOURCE produced `underlyingLtp` — a live feed tick, a broker quote, or
   * (for cash) the contract's own price. See the `SPOT_SOURCE_*` constants.
   *
   * Carried rather than written here as a constant, for the reason
   * `structureSource` exists: this service cannot know whether it is holding the
   * market's last print or a REST snapshot the broker composed a moment ago, and
   * the two are not the same evidence. The block used to read
   * `'market-data (underlying spot)'` for every case, which named a module
   * rather than a source.
   */
  underlyingLtpSource: string;
  /**
   * WHY `underlyingLtp` is null — naming the tiers that were tried — or null
   * itself when a price was resolved.
   *
   * The fixed sentence this replaces described every absence as "could not be
   * resolved", which flattens two different facts: an underlying we never
   * managed to NAME (so nothing was ever asked) and one we named but could not
   * PRICE (live feed missed it, broker quote declined). Same discipline as
   * `structureReason`: the absence has to say which failure it was.
   */
  underlyingLtpReason: string | null;
  /**
   * WHERE `underlyingLtp` was read: the index, the NSE cash row, or the MCX
   * future of the option's own month — exactly what the spot tiers priced. Null
   * for cash (the contract IS the underlying) and when unresolved. NEVER rendered
   * into the packet: the cycle copies it into a persisted exitTrigger so
   * sentinel-executor knows which instrument an UNDERLYING level watches.
   */
  underlyingRef?: { exchange: string; token: string; symbol: string } | null;
  /** The position's own contract (tracker exchange/token/symbol). Same rule: never in the packet. */
  contractRef?: { exchange: string; token: string; symbol: string } | null;
  /** Nearest level from the level book, on the UNDERLYING's scale. */
  nearestSupport: number | null;
  nearestResistance: number | null;
  /**
   * WHY the two levels above are null — or null itself when the level book was
   * built AND compared against a real price and simply had no level on that side.
   *
   * The distinction is the whole point. A null level has four causes and only
   * ONE of them is a fact about the market; the other three are failures to look
   * (no underlying resolved, no level book built, no price to compare against).
   * The packet used to describe all four with the single fixed sentence "no
   * support level below this price in the level book", which asserts market
   * structure — with provenance, persisted verbatim — in three cases where we
   * never got as far as looking. `SentinelChartContextAdapter.structureFor`
   * already knows which case it is in; this field is that knowledge, carried
   * instead of discarded. See `unresolvedUnderlying`.
   */
  structureReason: string | null;
  /**
   * When the level book behind `nearestSupport`, `nearestResistance` AND
   * `volumeRatio` was DERIVED — up to `CACHE_TTL_MS` (60s) before this packet.
   *
   * All three come off one `CachedBook`, the same object whose derive time
   * `levelsFor` reports on `structure.levelBook`. Without this a single packet
   * carried `structure.levelBook.at = T-58s` beside
   * `structure.nearestSupport.at = T` for two readings of the SAME cached
   * object. Null falls back to the build time.
   */
  structureAt: string | null;
  /**
   * Who produced those three, interval included — `SENTINEL_LEVEL_SOURCE`.
   *
   * Threaded rather than written here as a constant, for the reason
   * `SourcedValue.source` exists: this service does not know which interval the
   * book was built from, and a provenance string that does not identify the data
   * is not provenance. `flow.volumeRatio` in particular used to read
   * `'market-data'`, which names a service that never produced it.
   */
  structureSource: string;
  holdingHigh: number | null;
  holdingLow: number | null;
  entryTime: Date;
  expiry: string | null;
  volumeRatio: number | null;
  freshNewsCount: number | null;
  /**
   * News & events v2 (NEWS_EVENTS_V2_ENABLED=true only): the own-instrument headlines
   * of the last 30 minutes by id, for the edge-triggered `news-hit`. Absent otherwise.
   */
  freshNews?: FreshItem[] | null;
  /**
   * The legacy (non-v2) news path: the ids and titles behind `freshNewsCount`, so
   * the cycle's material-change gate can tell a NEW headline from a repeat. Never
   * rendered into the packet as such and never read by a sensor. Absent when none.
   */
  freshNewsItems?: FreshItem[] | null;
  factorValues: Record<string, number>;
  /**
   * Why {@link factorValues} is empty, or null when it is populated. Carried so
   * the packet can state WHICH failure produced the absence instead of
   * flattening three distinct causes into one sentence.
   */
  factorsReason: string | null;
  oiWallNow: { callWall: number | null; putWall: number | null } | null;
  oiWallPrev: { callWall: number | null; putWall: number | null } | null;
  /**
   * When the OI walls above were actually READ, as an ISO string, or null to
   * fall back to the packet's build time.
   *
   * Walls are captured on their own cadence rather than per tick (see
   * `OI_CAPTURE_INTERVAL_MS`), so this pair can be up to a minute older than
   * every other block in the packet. Stamping it with the build time would put
   * a wrong `at` on a block whose whole contract is "present WITH provenance",
   * and the prompt teaches the model to read `at` — so the one block that is not
   * from this instant has to say so.
   */
  oiWallsAt: string | null;
  /**
   * Whether the green floor has EVER armed for this position.
   *
   * `charges.ts` states that `computeGreenFloor.armed` is computed from the
   * current ltp only and that the caller owns the ratchet — and this service is
   * that caller. It is legitimately stateless, so the latch is passed in: Task
   * 12's cycle state owns and persists it. Without this the agent watches the
   * floor un-arm on every pullback, which contradicts the whole promise the
   * floor makes.
   */
  greenFloorArmedLatched: boolean;
  /**
   * When `ltp` was printed — set ONLY on a closed-session read (the overnight
   * review), where `ltp` is the finished session's last price, not a live one.
   */
  ltpAt?: string | null;
  /**
   * Exit discipline §3: the contract's and the underlying's 1-minute noise unit,
   * from the hub's tick bars (DB only). Null/absent ⇒ discipline off or nothing
   * read; the packet then states `flow.noiseUnit` absent with this reason.
   */
  noise?: { contract: NoiseReading | null; underlying1m: NoiseReading | null; reason: string | null } | null;
  /**
   * SPIKE BANK: the contract's recent stored 1-minute bars (the ones its noise unit was read from), set by
   * the tick source with exit discipline on. Read by the cycle's spike window only; never rendered.
   */
  contractBars?: MinuteBar[] | null;
  /**
   * NOISE-AWARE HARD LOSS: the underlying's stored 1-minute close at the position's entry (F&O only; null
   * when no bar was stored). The reference the ₹limit–₹cap band measures the underlying's move from. Never rendered.
   */
  entryUnderlying?: number | null;
  /**
   * CATASTROPHE FLOOR (HARD_LOSS_CEILING_BY_CLASS, 2026-11-25): the underlying's 15-minute noise unit (N15 =
   * ATR14 of its 15-minute session bars, sentinel-executor N15Reader), the unit the hard-loss band is measured in
   * while the table is on. Set by the tick source ONLY with the table on (absent otherwise — byte-identical);
   * null when it could not be read (the band then fails safe: BAND_UNMEASURED). Never rendered.
   */
  underlyingN15?: number | null;
  /**
   * EXECUTABLE-PRICE CONFIRM (exit-discipline/exec-price-confirm.ts): the contract's best bid / ask and day
   * volume from the SAME hub price `ltp` came from (SNAP_QUOTE depth), with its receipt time. Set by the tick
   * source only when the hub priced the contract; absent otherwise. Read by the cycle's hard-floor / ladder
   * confirm only; never rendered.
   */
  contractBook?: ContractBook | null;
  /** SPIKE BANK: set by the CYCLE only (cycle-spike.ts). Absent ⇒ the packet has no money.spike (byte-identical). */
  spike?: PacketSpike | null;
  /** Zone watch: set by the CYCLE only; on paper and live trades alike (live: zones as stop and target, 7 Dec). Absent ⇒ no zones key (byte-identical packet). */
  zones?: Prisma.InputJsonValue | null;
  /** Exit discipline §4: set by the CYCLE only (like the latch); a tick source never sets it. */
  noiseFloor?: NoiseFloor | null;
  /**
   * FLOOR_HARD_EXIT: the position's fixed references (best point, floor arm point) and K, set by the
   * CYCLE only (cycle-anchors.ts). Absent ⇒ the packet has no `money.anchors` (byte-identical).
   */
  anchors?: (FloorAnchors & { hardExitN: number }) | null;
  /**
   * TARGET_LADDER (exit-discipline/target-ladder.ts): the position's targets, stage and ladder stop, set by
   * the CYCLE only. Absent ⇒ the packet has no `money.ladder` (byte-identical).
   */
  ladder?: PacketLadder | null;
  /**
   * Equity spec §4: the stock's day bar, NIFTY now and NIFTY at entry, for the `equity` block.
   * Set by the tick source for CASH positions only (absent for F&O); never rendered as such.
   */
  equityInputs?: EquityTickInputs | null;
}

/**
 * NOTE: `type`, not `interface` — and the same for `ContextPacket` and `Block`.
 * A declared `interface` gets no implicit index signature, so it does NOT assign
 * to `Prisma.InputJsonValue`, and the whole packet is written to a `jsonb`
 * column by SentinelVerdictRepository.record(). Declaring these as interfaces
 * makes Task 11 fail to compile. Verified against the generated client:
 * `type Alias = {x: number}` assigns; `interface Iface {x: number}` does not;
 * neither does `Record<string, unknown>` or a nested hand-written interface.
 * `packetAsJson` below turns a regression into a compile error at this file.
 */
export type StoredThesis = {
  direction: string;
  reason: string;
  levelPrice: number | null;
  targetPrice: number | null;
  invalidation: number | null;
  source: string;
};

export type ContextPacket = {
  position: {
    symbol: string;
    kind: string;
    /**
     * Whether the sentinel would ever be permitted to act on this trade.
     *
     * `OBSERVE_ONLY` covers holdings (which the roster says are "observed, never
     * closed") and positions another engine already manages. Such trades ARE
     * still evaluated and their verdicts ARE still recorded — a Stage 0 shadow
     * whose whole purpose is measuring judgement quality should not throw away
     * judgements — but the verdict has to be attributable, for two reasons:
     * Task 13's accuracy scoring must be able to separate verdicts the sentinel
     * could have acted on from ones it never could, and a Stage 1 reader wiring
     * an executor must key off THIS field and not off `watched`.
     */
    ownership: Ownership;
    segment: Segment;
    side: Side;
    qty: number;
    entryPrice: number;
    /**
     * The contract's OWN current price — the premium for an option. Carried
     * explicitly: it is the single most important number in the packet, and
     * making the agent back it out of grossPnl/qty/direction is how a floor that
     * has collapsed onto the market goes unnoticed.
     */
    ltp: number;
    /** SCALE HAZARD: levels and OI walls are on THIS scale, `ltp` is not. */
    underlyingLtp: Block<number>;
    entryTime: string;
    expiry: string | null;
  };
  money: {
    grossPnl: number;
    charges: number;
    netPnl: number;
    greenFloorPrice: number | null;
    greenFloorArmed: boolean;
    /**
     * How `greenFloorPrice` was set. 'noise' — arms at FLOOR_ARM_N noise units
     * beyond breakeven-after-charges, then trails the peak by FLOOR_TRAIL_N units
     * (tighten-only); 'fixed' — breakeven + ₹150.
     *
     * PRESENT ONLY WITH EXIT DISCIPLINE ON (the tick carried `noise`). Off, the key
     * is absent and the packet is byte-identical to the pre-discipline one; a
     * reader treats a missing basis as 'fixed'.
     */
    floorBasis?: FloorBasis;
    /**
     * FLOOR_HARD_EXIT (on unless exactly `false`): the FIXED references every adverse move is measured
     * from — never the previous verdict. Absent key ⇒ the switch off (byte-identical packet).
     */
    anchors?: PacketAnchors;
    /**
     * TARGET_LADDER: the position's targets (signal plan, or the engine rule for a manual trade), how many
     * are reached, and the stop the ladder moved — the exit gate re-checks a ladder exit on it. Absent key ⇒
     * no ladder (paper, observe-only, or the switch off).
     */
    ladder?: PacketLadder;
    /**
     * SPIKE BANK (FLOOR_SPIKE_BANK): whether a fast new best latched the tighter trail, the jump that did,
     * and the trail in force. Absent key ⇒ the switch off (byte-identical packet).
     */
    spike?: PacketSpike;
    mfe: number | null;
    mae: number | null;
  };
  thesis: Block<StoredThesis>;
  structure: {
    levelBook: Block<Prisma.InputJsonValue>;
    nearestSupport: Block<number>;
    nearestResistance: Block<number>;
  };
  flow: {
    volumeRatio: Block<number>;
    oiWalls: Block<Prisma.InputJsonValue>;
    /**
     * Exit discipline §3: a `NoiseUnitValue` (contract and underlying 1-minute
     * noise units). Present only with exit discipline on — see `money.floorBasis`.
     */
    noiseUnit?: Block<Prisma.InputJsonValue>;
    /**
     * F2: the option-chain read of the UNDERLYING — OI and today's OI change per strike near spot, build-up
     * type (long build-up / short build-up / short covering / long unwinding), support and resistance walls
     * with whether they are being built or abandoned, PCR and a plain read. Absent key ⇒ off or no chain.
     */
    oiRead?: Block<Prisma.InputJsonValue>;
  };
  /**
   * F3: the owner's top-down chart read of the UNDERLYING on 15m / 30m / 1h / 1d (F9: 15m is the smallest; no 3m) — trend (EMA20 vs
   * EMA80), MACD agreement, price vs the EMAs, swing structure, and how many timeframes align.
   * Absent key ⇒ off or no candles.
   */
  indicators?: Block<Prisma.InputJsonValue>;
  /** Support / resistance zones around the trade (zones/zone-watch.service.ts). */
  zones?: Block<Prisma.InputJsonValue>;
  macro: {
    /** The latest published FII/DII cash figures from the market-cues cache — post-close data, never intraday. */
    fiiDii: Block<Prisma.InputJsonValue>;
    sector: Block<never>;
    /** US closes, US index futures and GIFT Nifty from the market-cues cache, each a nested block with its own time. */
    globalCues: Block<Prisma.InputJsonValue>;
    realFactors: Block<Record<string, number>>;
  };
  news: {
    headlines: Block<Prisma.InputJsonValue>;
    /** Headlines in the last 30 minutes — the recency signal the list lacks. */
    freshCount: Block<number>;
    /** News & events v2 (`true` only): ingestion health. Absent key ⇒ flag off (byte-identical packet). */
    asOf?: Block<Prisma.InputJsonValue>;
  };
  /** News & events v2 (`true` only): the next scheduled events. Absent key ⇒ flag off. */
  events?: {
    upcoming: Block<Prisma.InputJsonValue>;
    minutesToNextHighImpact: Block<number>;
  };
  /**
   * MBM M3 (MBM_PACKET=on, or the self-review tunable mbm.packet=true): the market-behaviour model's regime and expected range for a
   * NIFTY-mapped position — a `MarketBehaviourValue`. Absent key ⇒ flag off/observe, a non-NIFTY
   * position, or no usable (ok, finite) answer: never an `available:false` block, so the packet of
   * every unmapped position stays byte-identical.
   */
  marketBehaviour?: Block<Prisma.InputJsonValue>;
  /**
   * Stock big-move model (the same gate as `marketBehaviour`): for a STOCK
   * position, the nightly model's P(big 5-session move), its bucket and the next results date — a
   * `StockMoveValue`. Read from an in-memory book (no I/O on this path). Absent key ⇒ flag
   * off/observe, an index/MCX position, or no score for the stock: the packet stays byte-identical.
   */
  stockMove?: Block<Prisma.InputJsonValue>;
  /**
   * Equity spec §4 (SENTINEL_EQUITY_BLOCK, on unless exactly `false`; off without a ConfigService):
   * exit context for a CASH-EQUITY position — square-off clock, VWAP and day range in the stock's
   * own noise units / daily ATR, relative strength vs NIFTY, the nearest company event, and the
   * two factors not captured yet stated absent. Absent key ⇒ an F&O position or the switch off,
   * so every F&O packet is byte-identical.
   */
  equity?: EquityBlock;
  session: {
    nowIst: string;
    nowUtc: string;
    minutesToClose: Block<number>;
    expiry: string | null;
  };
  trigger: Block<Prisma.InputJsonValue>;
  /**
   * This trade's own recent verdicts, plus — only when SELF_REVIEW_LESSONS=on and at least one
   * applies — `lessons`: the self-review's evidence-counted lessons for this agent (ACTIVE,
   * right ≥ 2, max 8). Absent key ⇒ no lessons, so the packet is byte-identical to before.
   */
  memory: Block<Prisma.InputJsonValue> & { lessons?: InjectedLesson[] };
  /**
   * Material-change gating (SENTINEL_PACKET_DELTA, default on): on a RE-judgement
   * of the same tracker, a compact then/now of what moved since the previous live
   * verdict. A summary only — every full block above is still present, because the
   * judge is stateless and the exit gate reads the stored packets. Absent key ⇒
   * first look (or delta off): the packet is byte-identical to before.
   */
  sinceLastVerdict?: SinceLastVerdict;
  /**
   * The owner holds this position against automatic exits (AI_AUTO_EXIT_HOLD):
   * the executor skips every exit on it, so the verdict is informational. Only
   * ever `true`; absent otherwise.
   */
  ownerHold?: true;
  /**
   * The deadline framing (square-off-look.ts, SENTINEL_SQUARE_OFF_LOOK): present only
   * when this look falls inside the position's hard-risk window before its deadline —
   * the broker's MIS square-off for intraday cash, the session / expiry-day close for
   * F&O. Turns the look into "exit now, or let the deadline decide". Absent key
   * otherwise, so every other packet is byte-identical to before.
   */
  squareOffDecision?: SquareOffDecision;
  /**
   * Trade agent exit authority (TRADE_AGENT_AUTHORITY=live, live trackers only): the open alarm — a code rule
   * that would have sold this trade and now asks the agent instead — or null when none. Absent key ⇒ the
   * authority is off (or a paper trade), so every other packet is byte-identical to before.
   */
  alarm?: PacketAlarm | null;
  /** Trade agent exit authority: the supreme's brief (plan and skills) for this trade, or null. Absent key as for `alarm`. */
  brief?: string | null;
};

/** A move of the underlying AGAINST the position (+ = against), in its points and in its noise units (null: N unknown). */
export type AdverseMove = { points: number; n: number | null };

/**
 * `money.anchors` (FLOOR_HARD_EXIT). A `type` so it stays assignable to Prisma JSON.
 *  - best: the position's best contract price (money.mfe's price) and the underlying when it was seen.
 *  - floorArm: the contract price and underlying when the green floor first read armed; null before.
 *  - underlyingAgainst: the underlying's move against the position from each, now.
 *  - hardExitN: K — the code exits a broken floor once fromBest reaches K noise units (hard-floor.ts).
 */
export type PacketAnchors = {
  best: PriceAnchor | null;
  floorArm: PriceAnchor | null;
  underlyingAgainst: { fromBest: AdverseMove | null; fromFloorArm: AdverseMove | null };
  hardExitN: number;
};

/** The `money.anchors` block from the cycle's anchors and this packet's underlying / N. Pure. */
export function packetAnchorsBlock(
  a: FloorAnchors & { hardExitN: number },
  exposure: Exposure | null,
  underlyingNow: number | null,
  nUnderlying: number | null,
): PacketAnchors {
  const n = typeof nUnderlying === 'number' && Number.isFinite(nUnderlying) && nUnderlying > 0 ? nUnderlying : null;
  const move = (from: PriceAnchor | null): AdverseMove | null => {
    const points = underlyingAgainst(exposure, from?.underlying, underlyingNow);
    return points === null ? null : { points, n: n === null ? null : Math.round((points / n) * 100) / 100 };
  };
  return {
    best: a.best ? { ...a.best } : null,
    floorArm: a.floorArm ? { ...a.floorArm } : null,
    underlyingAgainst: { fromBest: move(a.best), fromFloorArm: move(a.floorArm) },
    hardExitN: a.hardExitN,
  };
}

/** See {@link ContextPacket.sinceLastVerdict}. A `type` so it stays assignable to Prisma JSON. */
export type SinceLastVerdict = {
  verdict: string;
  at: string;
  ageMin: number;
  /** The reviewIn that verdict asked for, and whether it has elapsed. */
  reviewInSec: number | null;
  reviewDue: boolean;
  ltp: { then: number | null; now: number };
  underlyingLtp: { then: number | null; now: number | null };
  netPnl: { then: number | null; now: number };
  /** What woke the judge then (its triggeredBy). */
  triggersThen: string[];
  /** Own-instrument headlines (titles) the judge has not been shown before; [] when none / unknown. */
  newHeadlines: string[];
};

/** What the cycle hands the packet builder about the previous live verdict (the `then` side). */
export interface PacketReview {
  held?: boolean;
  /** Inside the hard-risk window before the position's deadline: the packet's squareOffDecision. */
  deadline?: SquareOffDecision;
  /** Trade agent exit authority (live trackers, authority live): the packet's `alarm` and `brief`. Absent ⇒ neither key. */
  authority?: { alarm: PacketAlarm | null; brief: string | null };
  since?: {
    verdict: string;
    at: Date;
    reviewInSec: number | null;
    ltp: number | null;
    underlyingLtp: number | null;
    netPnl: number | null;
    triggersThen: string[];
    newHeadlines: string[];
  } | null;
}

/** Bounds on the delta block, so it stays a few hundred characters. */
const DELTA_MAX_HEADLINES = 3;
const DELTA_MAX_TITLE = 120;

/** The `sinceLastVerdict` block from the review's `then` side and this packet's `now` side. Pure. */
export function sinceLastVerdictBlock(
  since: NonNullable<PacketReview['since']>,
  now: { at: Date; ltp: number; underlyingLtp: number | null; netPnl: number },
): SinceLastVerdict {
  const ageMs = Math.max(0, now.at.getTime() - since.at.getTime());
  const fin = (x: number | null) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const review = fin(since.reviewInSec);
  return {
    verdict: since.verdict,
    at: since.at.toISOString(),
    ageMin: Math.round(ageMs / 60_000),
    reviewInSec: review,
    reviewDue: review !== null && review > 0 ? ageMs >= review * 1000 : true,
    ltp: { then: fin(since.ltp), now: now.ltp },
    underlyingLtp: { then: fin(since.underlyingLtp), now: fin(now.underlyingLtp) },
    netPnl: { then: fin(since.netPnl) === null ? null : r2(since.netPnl as number), now: r2(now.netPnl) },
    triggersThen: since.triggersThen.slice(0, 8),
    newHeadlines: since.newHeadlines.slice(0, DELTA_MAX_HEADLINES).map((t) => t.slice(0, DELTA_MAX_TITLE)),
  };
}

/**
 * Compile-time proof that a packet is storable in the `jsonb` column as-is.
 * If this stops compiling, some field of ContextPacket has been declared as an
 * `interface` (or otherwise lost its implicit index signature) — fix the
 * declaration rather than casting at the call site, because a cast would defer
 * the failure to a runtime Prisma error on the write path.
 */
export function packetAsJson(packet: ContextPacket): Prisma.InputJsonValue {
  return packet;
}

/** The fire names the overnight review builds its packet with (overnight-calendar window kinds). */
const OVERNIGHT_FIRE_NAMES: ReadonlySet<string> = new Set(['OVERNIGHT_REVIEW', 'PRE_OPEN_REVIEW', 'PRE_OPEN_CHECK']);

/** `memory` with the lessons attached — the key only when there is at least one. */
export function withLessons(
  memory: Block<Prisma.InputJsonValue>,
  lessons: readonly InjectedLesson[],
): ContextPacket['memory'] {
  return lessons.length > 0 ? { ...memory, lessons: [...lessons] } : memory;
}

/** How many of this trade's own prior verdicts the agent is shown. */
const PRIOR_VERDICT_LIMIT = 3;

/**
 * Exit discipline §3: `flow.noiseUnit`, built only when the tick carried a noise
 * reading (discipline on). Present when either reading exists — the underlying
 * falls back to the level book's daily ATR14 / √(session minutes) when the hub has no 1-minute
 * bars for it; absent WITH the reason otherwise.
 */
function noiseUnitBlock(
  noise: NonNullable<TickSnapshot['noise']>,
  levelBook: Block<Prisma.InputJsonValue>,
  at: string,
  exchange: string | null,
): Block<Prisma.InputJsonValue> {
  const book = levelBook.available ? (levelBook.value as { atr14?: unknown } | null) : null;
  // The level book's atr14 is a DAILY ATR — scale it by the underlying's session length.
  const session = sessionFor(exchange ?? 'NSE');
  const scaled = levelBook.available
    ? scaledUnderlyingNoise(typeof book?.atr14 === 'number' ? book.atr14 : null, levelBook.at, session.closeMin - session.openMin)
    : null;
  const value: NoiseUnitValue = { contract: noise.contract, underlying: noise.underlying1m ?? scaled };
  if (!value.contract && !value.underlying) {
    return absent(noise.reason ?? 'no 1-minute bars for the contract and no 15m ATR on the level book');
  }
  const stamps = [value.contract?.at, value.underlying?.at].filter((s): s is string => !!s).sort();
  return present(
    value as unknown as Prisma.InputJsonValue,
    'exit-discipline noise unit (ATR14 of hub 1-minute bars; underlying falls back to the 15m level-book ATR14 / √15)',
    stamps[stamps.length - 1] ?? at,
  );
}

/**
 * Why a source is missing when the underlying could not be resolved.
 *
 * Deliberately NOT the wording used when a source was asked and came back with
 * nothing. "No level book for this symbol" is a claim about the market; this is
 * a claim about us. An LLM told the first will reason confidently about an
 * instrument with no structure — which is a completely different trade from one
 * whose structure we simply failed to fetch.
 *
 * Per-block rather than one shared string: each block states what ITS OWN
 * absence means, so the news block does not explain itself by talking about the
 * level book.
 */
export function unresolvedUnderlying(what: string): string {
  return (
    `the underlying behind this contract could not be resolved, so ${what} was never looked ` +
    'up. This is a FAILURE TO LOOK, not a finding — do not read it as an absence in the market.'
  );
}

const STUB_REASON =
  'context-scoring factor is a stub (returns isStub: true) — no real data behind it';

const FII_POST_CLOSE = 'FII/DII is published post-close (~18:00–20:00 IST) and can never be an intraday trigger';

/**
 * Why `macro.globalCues` is absent when the cues are off. The same text whether
 * the switch is off or the service is not wired — both mean "never fetched".
 * It used to read as a stub "(gold, crude-oil, nasdaq)", naming cues the module
 * did not even have.
 */
const CUES_OFF =
  'market cues are not switched on (MARKET_CUES_ENABLED is not true, or the market-cues service is not wired into ' +
  'this process)';
const GLOBAL_CUES_OFF =
  `${CUES_OFF}, so no US index, US index future, GIFT Nifty, commodity benchmark or USD/INR reading is held`;
/** Same for `macro.fiiDii`: it used to call itself a context-scoring stub — it is the cues switch. */
const FII_DII_OFF = `${CUES_OFF}, so no FII/DII figure is held`;

/**
 * MCX underlying → the benchmarks its price follows. Minis read their parent's.
 * USD/INR is added for every MCX position: an MCX price is the dollar benchmark
 * times the rupee.
 */
const MCX_BENCHMARKS: Record<string, CommodityCueKey[]> = {
  CRUDEOIL: ['wtiCrude', 'brentCrude'],
  CRUDEOILM: ['wtiCrude', 'brentCrude'],
  GOLD: ['gold'],
  GOLDM: ['gold'],
  GOLDGUINEA: ['gold'],
  GOLDPETAL: ['gold'],
  GOLDTEN: ['gold'],
  SILVER: ['silver'],
  SILVERM: ['silver'],
  SILVERMIC: ['silver'],
  SILVER1000: ['silver'],
  NATURALGAS: ['naturalGas'],
  NATGASMINI: ['naturalGas'],
  COPPER: ['copper'],
};

/**
 * `macro.fiiDii` and `macro.globalCues` from the market-cues cache. Every
 * reading keeps its OWN source time — never the packet's — and its status; a
 * cue the cache does not hold is a nested absence with its reason.
 */
function macroBlocks(
  read: { snapshot: MarketCuesSnapshot | null; reason: string },
  now: Date,
  position: { exchange: string; underlying: string | null },
): { fiiDii: Block<Prisma.InputJsonValue>; globalCues: Block<Prisma.InputJsonValue> } {
  const snap = read.snapshot;
  if (!snap || !snap.enabled) {
    // Market cues off (or not wired): the pre-cues SHAPE — both blocks absent,
    // nothing fetched — until the owner switches MARKET_CUES_ENABLED on. Only
    // the reasons changed: they now name the switch instead of calling these a
    // stub. The agent sends the no-cues prompt (v2.2) then too.
    return {
      fiiDii: absent(`${FII_DII_OFF}. Note FII/DII is published post-close and can never be an intraday trigger.`),
      globalCues: absent(GLOBAL_CUES_OFF),
    };
  }
  const f = snap.fiiDii;
  const fiiDii: Block<Prisma.InputJsonValue> = f.values
    ? present(
        {
          session: f.values.date,
          unit: f.values.unit,
          fii: { ...f.values.fii },
          dii: f.values.dii ? { ...f.values.dii } : null,
          status: f.status === 'stale' ? 'stale' : 'ok',
          ...(f.reason ? { note: f.reason } : {}),
          caution: FII_POST_CLOSE,
        },
        `${f.source}; ${f.basis}`,
        f.sourceTime as string,
      )
    : absent(`${f.reason ?? 'no FII/DII reading'}. Note ${FII_POST_CLOSE}.`);

  const us = (r: CueRecord<UsQuote>): Block<Prisma.InputJsonValue> =>
    r.values
      ? present(
          {
            last: r.values.last,
            previousClose: r.values.previousClose,
            change: r.values.change,
            changePercent: r.values.changePercent,
            ...(r.values.phase ? { session: r.values.phase } : {}),
            status: r.status === 'stale' ? 'stale' : 'ok',
            ...(r.reason ? { note: r.reason } : {}),
          },
          `${r.source}; ${r.basis}`,
          r.sourceTime as string,
        )
      : absent(r.reason ?? 'no reading');
  const gift = (r: CueRecord<GiftGap>): Block<Prisma.InputJsonValue> =>
    r.values
      ? present(
          {
            gift: r.values.gift.price,
            giftAt: r.values.gift.at,
            giftExpiry: r.values.gift.expiry,
            niftyFutureClose: r.values.niftyFuture?.close ?? null,
            niftyFutureExpiry: r.values.niftyFuture?.expiry ?? null,
            expiryMatches: r.values.expiryMatches,
            gap: r.values.gap,
            gapPercent: r.values.gapPercent,
            comparison: r.values.comparison,
            status: r.status === 'stale' ? 'stale' : 'ok',
            ...(r.reason ? { note: r.reason } : {}),
          },
          `${r.source}; ${r.basis}`,
          r.sourceTime as string,
        )
      : absent(r.reason ?? 'no reading');

  const commodity = (r: CueRecord<CommodityQuote> | undefined): Block<Prisma.InputJsonValue> =>
    r?.values
      ? present(
          {
            last: r.values.last,
            previousClose: r.values.previousClose,
            change: r.values.change,
            changePercent: r.values.changePercent,
            contract: r.values.contract,
            status: r.status === 'stale' ? 'stale' : 'ok',
            ...(r.reason ? { note: r.reason } : {}),
          },
          `${r.source}; ${r.basis}`,
          r.sourceTime as string,
        )
      : absent(r?.reason ?? 'no reading');

  // MCX only: the benchmark(s) this commodity follows, and USD/INR.
  const mcx: Record<string, Block<Prisma.InputJsonValue>> = {};
  if (String(position.exchange ?? '').toUpperCase() === 'MCX') {
    const name = String(position.underlying ?? '').toUpperCase();
    const keys = MCX_BENCHMARKS[name];
    if (keys) for (const k of keys) mcx[k] = commodity(snap.commodities?.[k]);
    else {
      mcx.mcxBenchmark = absent(
        `no benchmark quote is fetched for the MCX underlying ${name || '(unresolved)'} — its global direction is UNSEEN, not flat`,
      );
    }
    mcx.usdInr = commodity(snap.commodities?.usdInr);
  }

  const parts = {
    nasdaq: us(snap.us.nasdaq),
    sp500: us(snap.us.sp500),
    dow: us(snap.us.dow),
    nasdaqFutures: us(snap.us.nasdaqFutures),
    sp500Futures: us(snap.us.sp500Futures),
    giftNifty: gift(snap.gift),
    ...mcx,
  };
  const shown = Object.values(parts).filter((b) => b.available) as Array<{ at: string }>;
  const globalCues: Block<Prisma.InputJsonValue> =
    shown.length === 0
      ? absent(`no global cue is held: ${Object.values(parts).map((b) => (b.available ? '' : b.reason)).find(Boolean) ?? 'no reading'}`)
      : present(
          parts,
          'market-cues cache (read, not fetched, for the live packet; each nested block carries its own source and time)',
          shown.map((b) => b.at).sort().slice(-1)[0] ?? now.toISOString(),
        );
  return { fiiDii, globalCues };
}

/**
 * What an evidence shim returns: the value AND its own provenance.
 *
 * The source must come from the shim, not from a constant here. A level book
 * depends entirely on the interval it was built from, which this service never
 * names — without this, two packets both reading `source: 'chart-context.service'`
 * could carry a 5-minute and a daily level book and nothing would distinguish
 * them. `at` is optional and should be the moment the DATA was captured, not the
 * moment the packet was built; the packet's own build time is the fallback.
 */
export type SourcedValue = {
  value: Prisma.InputJsonValue | null;
  source: string;
  at?: string;
};

/**
 * The evidence sources are injected as NARROW shims, not as the real services.
 * Task 12 supplies the adapters. Keeping them JSON-shaped is deliberate:
 * whatever comes back is copied verbatim into a `jsonb` column, so a source that
 * cannot produce JSON cannot be an evidence source.
 */
/** A specific contract to chart: see `TickSnapshot.structureInstrument`. */
export interface StructureInstrument {
  exchange: string;
  token: string;
  symbol: string;
}

export interface ChartContextShim {
  /**
   * `userId` is the OWNING position's tenant, and it is not optional in
   * practice: this platform has no shared feed account, so an implementation
   * given no user has no authenticated session to fetch candles with and will
   * return null for every symbol. Typed optional only so a test double may omit
   * it. See `SentinelChartContextAdapter`'s class note.
   */
  levelsFor(symbol: string, userId?: string, instrument?: StructureInstrument): Promise<SourcedValue | null>;
}

export interface NewsShim {
  recentFor(symbol: string): Promise<SourcedValue | null>;
}

/**
 * DI tokens for the two shims. Both are interfaces, so `design:paramtypes`
 * emits `Object` and Nest cannot resolve them by type — the same reason
 * `OPEN_POSITIONS`, `OI_WALL_SOURCE` and `TICK_SOURCE` exist.
 */
export const CHART_CONTEXT_SHIM = 'SENTINEL_CHART_CONTEXT_SHIM';
export const NEWS_SHIM = 'SENTINEL_NEWS_SHIM';

@Injectable()
export class ContextPacketService {
  private readonly logger = new Logger(ContextPacketService.name);

  constructor(
    private readonly verdicts: SentinelVerdictRepository,
    @Inject(CHART_CONTEXT_SHIM) private readonly chartContext: ChartContextShim,
    @Inject(NEWS_SHIM) private readonly news: NewsShim,
    /** The market-cues cache, read without I/O. Optional: a process without it states macro unavailable. */
    @Optional() @Inject(MACRO_CUES) private readonly macroCues?: MacroCuesReader,
    /** News & events v2 — all three optional: absent ⇒ the flag-off packet. */
    @Optional() @Inject(NEWS_EVENTS_CONFIG) private readonly newsCfg?: NewsEventsConfig,
    @Optional() @Inject(NEWS_INDEX) private readonly newsIndex?: NewsIndexReader,
    @Optional() @Inject(MARKET_EVENTS) private readonly marketEvents?: EventsReader,
    /** MBM M3 — both optional: absent, or `packet: 'off'`, ⇒ the client is never called. */
    @Optional() @Inject(MBM_CONFIG) private readonly mbmCfg?: MbmConfig,
    @Optional() private readonly mbm?: MbmClient,
    /** Self-review lessons — an in-memory cache read (no I/O). Absent ⇒ no lessons. */
    @Optional() @Inject(LESSONS_READER) private readonly lessons?: LessonsReader,
    /** Stock big-move book — an in-memory read (no I/O), refreshed ≤ 30 min. Absent ⇒ no block. */
    @Optional() @Inject(STOCK_MOVE_READER) private readonly stockMove?: StockMoveReader,
    /**
     * Self-review tunables (@Global TUNING_READER). Read for ONE key, `mbm.packet`
     * (boolean, default false): the owner's rule is that the MBM readings stay hidden
     * from the judge until the self-review says the model has a real edge. Absent ⇒
     * the env alone (MBM_PACKET) decides, exactly as before.
     */
    @Optional() @Inject(TUNING_READER) private readonly tuning?: TuningReader,
    /**
     * Read for SENTINEL_EQUITY_BLOCK and SENTINEL_EQ_SQUAREOFF_IST only. Absent ⇒ the equity
     * block is off and every packet is exactly as before (the same rule as the judge gate's delta).
     */
    @Optional() private readonly config?: ConfigService,
    /** F2 — optional: absent, or SENTINEL_MARKET_READ not exactly true, ⇒ no flow.oiRead key. */
    @Optional() private readonly oiReader?: OiReadService,
    /** F3 — optional: absent, or SENTINEL_MARKET_READ not exactly true, ⇒ no indicators key. */
    @Optional() private readonly mtfReader?: MultiTimeframeReaderService,
  ) {}

  /** F2/F3 switch: SENTINEL_MARKET_READ exactly `true` (the same parse the agent uses for the prompt lines). */
  private marketReadOn(): boolean {
    return String(this.config?.get<string>('SENTINEL_MARKET_READ') ?? '').trim().toLowerCase() === 'true';
  }

  /** Resolve within PACKET_EXTRA_READ_TIMEOUT_MS or give null; never rejects. */
  private async bounded<T>(label: string, fn: () => Promise<T | null>, ms: number = PACKET_EXTRA_READ_TIMEOUT_MS): Promise<T | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        fn().catch((err) => {
          this.logger.warn(`${label} failed while building packet: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * The market read for an UNDERLYING with no position yet (2026-11-16, the AI entry judge): the same
   * news & events v2 blocks, option-chain read (flow.oiRead) and 4-timeframe read (indicators, 15m the smallest) the exit
   * judge sees, each bounded and fail-open (null / an absent block with its reason). Never throws.
   */
  async marketRead(
    underlying: string,
    exchange: string,
    userId: string | null,
    spot: number,
    now: Date = new Date(),
  ): Promise<{ news: unknown; events: unknown; oiRead: unknown; indicators: unknown }> {
    const at = now.toISOString();
    const entry = { symbol: underlying, exchange, userId: userId ?? '' } as unknown as RosterEntry;
    const tick = { structureSymbol: underlying, expiry: null, segment: 'OPT', underlyingLtp: spot } as unknown as TickSnapshot;
    let newsEvents: { news: unknown; events: unknown } = { news: null, events: null };
    try {
      newsEvents = this.newsCfg?.computing ? this.v2Blocks(entry, tick, now, at) : { news: 'news & events are off', events: 'news & events are off' };
    } catch (err) {
      this.logger.warn(`market read (news/events) failed for ${underlying}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // An entry is not latency-critical: the reads get longer than the live packet's 1.5 s.
    const oiRead = this.oiReader ? await this.bounded('oi-read', () => this.oiReader!.read(underlying, spot), MARKET_READ_TIMEOUT_MS) : null;
    const ex = String(exchange).toUpperCase() === 'MCX' ? 'MCX' : 'NSE';
    const indicators = this.mtfReader ? await this.bounded('multi-timeframe', () => this.mtfReader!.read(underlying, ex, userId), MARKET_READ_TIMEOUT_MS) : null;
    return { ...newsEvents, oiRead, indicators };
  }

  /** F2 block, or null (off, cash equity, no underlying, no chain). */
  private async oiReadBlock(entry: RosterEntry, tick: TickSnapshot, at: string): Promise<Block<Prisma.InputJsonValue> | null> {
    if (!this.oiReader || !this.marketReadOn()) return null;
    if (isCashSegment(tick.segment) || !tick.structureSymbol) return null;
    const spot = tick.underlyingLtp ?? 0;
    const r = await this.bounded('oi-read', () => this.oiReader!.read(tick.structureSymbol!, spot));
    if (!r) return null;
    return present(r as unknown as Prisma.InputJsonValue, 'oi-read (option_chain_snapshots: latest chain vs the previous session last chain, same source and expiry)', (r as { asOf?: string }).asOf ?? at);
  }

  /** F3 block, or null (off, no underlying, no candles). */
  private async indicatorsBlock(entry: RosterEntry, tick: TickSnapshot, at: string): Promise<Block<Prisma.InputJsonValue> | null> {
    if (!this.mtfReader || !this.marketReadOn()) return null;
    if (!tick.structureSymbol) return null;
    const ex = entry.exchange === 'MCX' ? 'MCX' : 'NSE';
    const v = await this.bounded('multi-timeframe', () => this.mtfReader!.read(tick.structureSymbol!, ex, entry.userId));
    if (!v) return null;
    return present(v as unknown as Prisma.InputJsonValue, 'multi-timeframe (candles: 15m, 30m and 1h from 15m, 1d; EMA20/EMA80, MACD 12/26/9, swing pivots; volume ignored)', at);
  }

  /**
   * The equity block switch: on unless SENTINEL_EQUITY_BLOCK is exactly `false`; off without a
   * ConfigService. Parsed exactly as `SentinelAgentService` parses it for the prompt's `+e1`
   * lines, so the prompt never describes a block the packet does not carry.
   */
  private equityOn(): boolean {
    return equityBlockEnabled(this.config);
  }

  /**
   * The effective MBM packet mode: `on` when MBM_PACKET=on OR the self-review
   * tunable `mbm.packet` is true; otherwise the env's mode (off / observe). Never throws.
   */
  private mbmPacketMode(): 'off' | 'observe' | 'on' {
    const env = this.mbmCfg?.packet ?? 'off';
    if (env === 'on') return 'on';
    try {
      if (this.tuning?.get<boolean>(MBM_PACKET_TUNABLE, false) === true) return 'on';
    } catch {
      // A broken tuning read must never show the judge a model it was not cleared to see.
    }
    return env;
  }

  /** The lessons for this packet's agent (live, or the overnight review). Never throws. */
  private lessonsFor(fires: readonly TripwireFire[]): InjectedLesson[] {
    if (!this.lessons) return [];
    try {
      const scope: InjectionScope = fires.some((f) => OVERNIGHT_FIRE_NAMES.has(f.name)) ? 'SENTINEL_OVERNIGHT' : 'SENTINEL_LIVE';
      return this.lessons.inject(scope);
    } catch (err) {
      this.logger.warn(`[lessons] skipped: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  /** trackerId → last `[mbm-packet] would add` log time (observe only). */
  private readonly mbmLogged = new Map<string, number>();

  /**
   * The `marketBehaviour` block for this position, or null. Null whenever MBM_PACKET is off (no
   * call made), the position does not map to an MBM instrument, or the answer is not usable.
   * Under `observe` it logs what it would add (throttled) and ALWAYS returns null — the packet is
   * unchanged. Never throws.
   */
  private async marketBehaviourBlock(entry: RosterEntry, now: Date, at: string): Promise<Block<Prisma.InputJsonValue> | null> {
    const mode = this.mbmPacketMode();
    if (mode === 'off' || !this.mbm || !this.mbmCfg) return null;
    try {
      const inst = mbmInstrumentFor({ symbol: entry.symbol, exchange: entry.exchange }, this.mbmCfg.instruments);
      if (!inst) return null;
      const left = minutesToSessionClose(now, entry.exchange);
      const value = marketBehaviourValue(await this.mbm.behaviour(inst, now.getTime()), inst, left.available ? left.value : null);
      if (!value) return null;
      if (mode === 'on') return present(value, MBM_BLOCK_SOURCE, at);
      const last = this.mbmLogged.get(entry.trackerId);
      if (last === undefined || now.getTime() - last >= MBM_PACKET_LOG_EVERY_MS) {
        if (this.mbmLogged.size > 500) {
          for (const [k, t] of this.mbmLogged) if (now.getTime() - t >= MBM_PACKET_LOG_EVERY_MS) this.mbmLogged.delete(k);
        }
        this.mbmLogged.set(entry.trackerId, now.getTime());
        this.logger.log(`[mbm-packet] would add marketBehaviour ${JSON.stringify(value)} — ${entry.symbol} tracker ${entry.trackerId}`);
      }
      return null;
    } catch (err) {
      this.logger.warn(`[mbm-packet] skipped: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * The `stockMove` block for a stock position, or null. Same gate as `marketBehaviour`: off ⇒ not
   * read; observe ⇒ logs what it would add (throttled) and returns null; on ⇒ the block. Index and
   * MCX positions, and stocks the model has not scored, get no block. Synchronous, never throws.
   */
  private stockMoveBlock(entry: RosterEntry, now: Date, at: string): Block<Prisma.InputJsonValue> | null {
    const mode = this.mbmPacketMode();
    if (mode === 'off' || !this.stockMove) return null;
    try {
      const ex = String(entry.exchange ?? '').toUpperCase();
      if (ex === 'MCX') return null;
      const name = underlyingName(entry.symbol, ex) ?? baseSymbol(entry.symbol);
      if (!name || INDEX_UNDERLYINGS[name]) return null;
      const value = stockMoveValue(this.stockMove.get(name));
      if (!value) return null;
      if (mode === 'on') return present(value, STOCK_MOVE_BLOCK_SOURCE, at);
      const key = `${entry.trackerId}:stock-move`;
      const last = this.mbmLogged.get(key);
      if (last === undefined || now.getTime() - last >= MBM_PACKET_LOG_EVERY_MS) {
        if (this.mbmLogged.size > 500) {
          for (const [k, t] of this.mbmLogged) if (now.getTime() - t >= MBM_PACKET_LOG_EVERY_MS) this.mbmLogged.delete(k);
        }
        this.mbmLogged.set(key, now.getTime());
        this.logger.log(`[mbm-packet] would add stockMove ${JSON.stringify(value)} — ${entry.symbol} tracker ${entry.trackerId}`);
      }
      return null;
    } catch (err) {
      this.logger.warn(`[mbm-packet] stockMove skipped: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /** The `equity` block for a cash position (pure; never throws — a failure is logged and the key dropped). */
  private equityBlock(
    entry: RosterEntry,
    tick: TickSnapshot,
    levelBook: Block<Prisma.InputJsonValue>,
    events: EventsBlocksV2 | null,
    stockMove: Block<Prisma.InputJsonValue> | null,
    now: Date,
  ): EquityBlock | null {
    try {
      return equityBlocks({
        segment: tick.segment,
        side: tick.side,
        exchange: String(entry.exchange ?? 'NSE').toUpperCase(),
        symbol: entry.symbol,
        ltp: tick.ltp,
        entryPrice: tick.entryPrice,
        peak: tick.side === 'LONG' ? tick.holdingHigh : tick.holdingLow,
        levelBook,
        noise: tick.noise?.contract ?? null,
        inputs: tick.equityInputs,
        events,
        stockMove: stockMove?.available ? (stockMove.value as unknown as StockMoveValue) : null,
        stockMoveShown: this.mbmPacketMode() === 'on',
        now,
        clock: liveSessionClock(),
        squareOffMin: parseSquareOffIst(this.config?.get<string>('SENTINEL_EQ_SQUAREOFF_IST')),
      });
    } catch (err) {
      this.logger.warn(`[equity] block skipped for ${entry.symbol}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private readMacro(now: Date): { snapshot: MarketCuesSnapshot | null; reason: string } {
    if (!this.macroCues) return { snapshot: null, reason: 'the market-cues service is not wired into this process' };
    try {
      return { snapshot: this.macroCues.peek(now), reason: '' };
    } catch (err) {
      return { snapshot: null, reason: `the market-cues cache could not be read: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /**
   * News & events v2 blocks (`true`, and the `observe` shadow): two SYNCHRONOUS
   * peeks of in-memory state — never a DB or HTTP call on the packet's hot path.
   * Never throws: a failed peek becomes an absence naming the failed read.
   */
  private v2Blocks(entry: RosterEntry, tick: TickSnapshot, now: Date, at: string): { news: NewsBlocksV2; events: EventsBlocksV2 } {
    const pos = newsPositionOf(tick.structureSymbol ?? null, entry.exchange, tick.expiry);
    // An MCX underlying with no headline mapping still has events (FOMC, its expiry).
    const evPos: NewsPosition | null = !('unresolved' in pos)
      ? pos
      : tick.structureSymbol && String(entry.exchange).toUpperCase() === 'MCX'
        ? {
            kind: 'COMMODITY',
            underlying: baseSymbol(tick.structureSymbol),
            key: baseSymbol(tick.structureSymbol),
            exchange: 'MCX',
            expiry: tick.expiry,
          }
        : null;
    const read = <T>(label: string, fn: () => T | null): T | { status: 'unavailable'; reason: string } | null => {
      try {
        return fn();
      } catch (err) {
        const m = err instanceof Error ? err.message : String(err);
        this.logger.warn(`${label} peek failed while building packet: ${m}`);
        return { status: 'unavailable', reason: `${label} could not be read: ${m}` };
      }
    };
    const news =
      'unresolved' in pos
        ? allNewsAbsent(pos.unresolved)
        : newsBlocksV2(read('news index', () => this.newsIndex?.peek(pos, now) ?? null) as NewsPeek | null, at);
    const events = evPos
      ? eventsBlocks(
          read('events calendar', () => this.marketEvents?.peek(evPos, now) ?? null) as EventsPeek | null,
          at,
          this.newsCfg?.eventsHorizonTradingDays ?? 3,
        )
      : allEventsAbsent('unresolved' in pos ? pos.unresolved : 'no position to look events up for');
    return { news, events };
  }

  /**
   * OBSERVE mode only: the blocks the packet WOULD carry with the flag on — stored
   * in sentinel_verdicts.newsShadow beside the verdict, never shown to the judge.
   * Null in every other mode. Synchronous, never throws.
   */
  shadowNewsEvents(entry: RosterEntry, tick: TickSnapshot, now: Date = new Date()): Prisma.InputJsonValue | null {
    if (this.newsCfg?.mode !== 'observe') return null;
    const b = this.v2Blocks(entry, tick, now, now.toISOString());
    return { news: b.news, events: b.events } as unknown as Prisma.InputJsonValue;
  }

  async build(
    entry: RosterEntry,
    tick: TickSnapshot,
    thesis: StoredThesis | null,
    fires: TripwireFire[] = [],
    review?: PacketReview,
  ): Promise<ContextPacket> {
    const now = new Date();
    const at = now.toISOString();
    // MBM M3: started first so its (cached, ≤ 800 ms, fail-open) read overlaps the others. Never rejects.
    const marketBehaviourP = this.marketBehaviourBlock(entry, now, at);
    // F2/F3: started early so their (cached, bounded, fail-open) reads overlap the others. Never reject.
    const oiReadP = this.oiReadBlock(entry, tick, at);
    const indicatorsP = this.indicatorsBlock(entry, tick, at);

    // MCX: qty is the master's lot unit, not the quotation unit (GOLD ₹100/pt per lot of qty 1).
    const valueFactor = contractValueFactor(entry.exchange, entry.symbol);
    const floor = computeGreenFloor({
      segment: tick.segment,
      entryPrice: tick.entryPrice,
      ltp: tick.ltp,
      qty: tick.qty,
      side: tick.side,
      valueFactor,
    });
    const dir = tick.side === 'LONG' ? 1 : -1;
    const grossPnl = (tick.ltp - tick.entryPrice) * tick.qty * valueFactor * dir;

    /**
     * THE EVIDENCE SOURCES ARE KEYED BY THE UNDERLYING, NOT BY THE CONTRACT.
     *
     * `entry.symbol` is the broker's tradingsymbol and is used everywhere else
     * in this packet, correctly — `position.symbol` has to stay joinable to the
     * tracker the verdict came from. But the level book is looked up in the
     * instrument master (cash equities) and the headlines in `relatedSymbols`
     * (base symbols), so `NIFTY28AUG2524000CE` matches NEITHER. Passing it here
     * makes both blocks permanently absent for every derivative — in the packet
     * the agent actually reads, which is the corpus Task 13 scores.
     *
     * `tick.structureSymbol` is the tick source's single resolution of that
     * question, carried through rather than recomputed. See its doc comment.
     */
    const structureSymbol = tick.structureSymbol;
    const structureInstrument = tick.structureInstrument ?? null;

    /**
     * WHETHER THE NEWS FEED CAN SEE THIS UNDERLYING AT ALL. Articles are tagged
     * with listed companies plus a fixed set of commodity / index aliases; an
     * MCX commodity or an index outside that set can never be a relatedSymbol.
     * Asking anyway returns nothing, and that nothing would reach the agent as
     * "no headlines" and "0 in 30 minutes" — a claim about the market that is
     * really a claim about our tagger. Both news blocks state THAT instead.
     */
    const newsKey = structureSymbol ? newsKeyFor(structureSymbol, entry.exchange) : null;
    const untaggable = newsKey && newsKey.key === null ? newsKey.reason : null;
    // News & events v2: ONLY the exact `true` changes the packet; `observe`, a typo
    // and an unwired config build exactly today's packet (hash-pinned).
    const v2 = this.newsCfg?.rendering === true;

    const [levelBook, headlines] = structureSymbol
      ? await Promise.all([
          this.safely(
            () =>
              structureInstrument
                ? this.chartContext.levelsFor(structureSymbol, entry.userId, structureInstrument)
                : this.chartContext.levelsFor(structureSymbol, entry.userId),
            'chart-context.service',
            at,
            'level book unavailable for this symbol',
          ),
          untaggable
            ? Promise.resolve(absent(untaggable))
            : v2
              ? // Never awaited for news under `true`: the v2 blocks below replace this.
                Promise.resolve(absent('superseded by the news-events v2 blocks'))
              : this.safely(
                  () => this.news.recentFor(structureSymbol),
                  'news-aggregator.service',
                  at,
                  'news aggregator returned nothing for this symbol',
                ),
        ])
      : // NO FALLBACK TO THE TRADINGSYMBOL. That call is guaranteed to miss, and
        // `safely` would report the miss as "level book unavailable for this
        // symbol" — which reads as a FACT ABOUT THE MARKET (this instrument has
        // no levels) when the truth is that we never managed to look. The
        // distinction is the whole discipline of this packet: absent WITH a
        // reason, and the reason has to be the real one.
        [
          absent(unresolvedUnderlying("this instrument's level book")),
          absent(unresolvedUnderlying('any news for this instrument')),
        ];

    // Exit discipline is on for this packet exactly when the tick source measured
    // (or tried to measure) a noise unit, or the cycle solved a noise floor.
    const disciplineOn = !!tick.noise || !!tick.noiseFloor;

    const priorVerdicts = await this.verdicts.recentForTracker(
      entry.trackerId,
      PRIOR_VERDICT_LIMIT,
    );

    const v2b = v2 ? this.v2Blocks(entry, tick, now, at) : null;
    const marketBehaviour = await marketBehaviourP;
    const oiRead = await oiReadP;
    const indicators = await indicatorsP;
    const stockMove = this.stockMoveBlock(entry, now, at);
    // Equity spec §4: CASH positions only, behind SENTINEL_EQUITY_BLOCK — every F&O packet is unchanged.
    const cashEquity = this.equityOn() && isCashSegment(tick.segment);
    const equity = cashEquity ? this.equityBlock(entry, tick, levelBook, v2b?.events ?? null, stockMove, now) : null;
    const noiseUnit = tick.noise
      ? noiseUnitBlock(tick.noise, levelBook, at, tick.underlyingRef?.exchange ?? tick.contractRef?.exchange ?? null)
      : null;
    // FLOOR_HARD_EXIT: the anchors in the underlying's own N — the same unit flow.noiseUnit shows.
    const nU = noiseUnit?.available ? ((noiseUnit.value as unknown as NoiseUnitValue).underlying?.n ?? null) : null;
    const anchors = tick.anchors ? packetAnchorsBlock(tick.anchors, exposureOf(entry.symbol, tick.side), tick.underlyingLtp, nU) : null;

    return {
      position: {
        symbol: entry.symbol,
        kind: entry.kind,
        ownership: entry.ownership,
        segment: tick.segment,
        side: tick.side,
        qty: tick.qty,
        entryPrice: tick.entryPrice,
        ltp: tick.ltp,
        underlyingLtp: numberBlock(
          tick.underlyingLtp,
          // The tier that produced it, not the module it passed through.
          tick.underlyingLtpSource,
          // The spot's own read time — it is allowed to be up to a minute old.
          tick.underlyingLtpAt ?? at,
          // The tick's reason names WHICH tiers were tried. The fallback stands
          // only for a caller that supplied none.
          tick.underlyingLtpReason ??
            "the underlying's price could not be resolved — levels and OI walls below " +
              'are on the underlying scale and CANNOT be compared against ltp',
        ),
        entryTime: tick.entryTime.toISOString(),
        expiry: tick.expiry,
      },
      money: {
        grossPnl,
        charges: floor.charges,
        netPnl: floor.netPnl,
        // Only the one-tick rounding artifact is repaired — see
        // clampFloorTowardLtp for why an unconditional clamp makes the packet
        // lie about a losing position.
        // Exit discipline §4: when the cycle solved a noise-aware floor it IS
        // the floor (its level is a trail or a target, never clamped toward ltp).
        greenFloorPrice: tick.noiseFloor ? tick.noiseFloor.level : clampFloorTowardLtp(floor.floorPrice, tick.ltp, tick.side),
        // The latch wins: `floor.armed` is a snapshot of the CURRENT ltp, and a
        // floor that un-arms on a pullback is not a floor. A noise floor carries
        // its own latch (the cycle's), which the fixed ₹150 latch never arms.
        greenFloorArmed: tick.noiseFloor ? tick.noiseFloor.armed : tick.greenFloorArmedLatched || floor.armed,
        // Only with discipline on; off, the key is absent (byte-identical packet).
        ...(disciplineOn ? { floorBasis: (tick.noiseFloor ? 'noise' : 'fixed') as FloorBasis } : {}),
        // Only when the cycle supplied anchors (FLOOR_HARD_EXIT on); off, the key is absent.
        ...(anchors ? { anchors } : {}),
        // Only when the cycle read a ladder for this position; otherwise the key is absent.
        ...(tick.ladder ? { ladder: { ...tick.ladder, targets: [...tick.ladder.targets] } } : {}),
        // Only when the cycle solved the spike bank (FLOOR_SPIKE_BANK on); otherwise the key is absent.
        ...(tick.spike ? { spike: { ...tick.spike } } : {}),
        // Excursions are read from the position's side: a LONG's best case is
        // the high, a SHORT's is the low. Both are PRICES, not rupee figures.
        mfe: tick.side === 'LONG' ? tick.holdingHigh : tick.holdingLow,
        mae: tick.side === 'LONG' ? tick.holdingLow : tick.holdingHigh,
      },
      // Copied field-by-field rather than passed by reference: the packet is
      // persisted verbatim as the evidence the agent saw, so a later mutation of
      // the caller's thesis object must not retroactively rewrite the record.
      thesis: thesis
        ? present(
            {
              direction: thesis.direction,
              reason: thesis.reason,
              levelPrice: thesis.levelPrice,
              targetPrice: thesis.targetPrice,
              invalidation: thesis.invalidation,
              source: thesis.source,
            },
            thesis.source === 'USER' ? 'user correction' : 'agent inference',
            at,
          )
        : absent('no thesis formed yet for this position'),
      structure: {
        levelBook,
        // The reason is the tick's when it has one, and only falls through to
        // the market-structure wording when the book was built AND compared —
        // i.e. when "there is no level on that side" is actually true. All three
        // blocks below are stamped with the level book's DERIVE time, so they
        // cannot disagree with `structure.levelBook.at` about the age of the one
        // cached object they all came from.
        nearestSupport: numberBlock(
          tick.nearestSupport,
          `${tick.structureSource} — nearest level below, underlying scale`,
          tick.structureAt ?? at,
          tick.structureReason ?? 'no support level below this price in the level book',
        ),
        nearestResistance: numberBlock(
          tick.nearestResistance,
          `${tick.structureSource} — nearest level above, underlying scale`,
          tick.structureAt ?? at,
          tick.structureReason ?? 'no resistance level above this price in the level book',
        ),
      },
      flow: {
        volumeRatio: numberBlock(
          tick.volumeRatio,
          // The REAL producer, interval included — not 'market-data', which is a
          // service this number never passed through. The reason names the real
          // measure (last closed 15m bar vs VMA20) and claims nothing about the market.
          tick.structureSource,
          tick.structureAt ?? at,
          'last closed 15m bar volume vs its 20-bar median (VMA20) not available or not a finite reading',
        ),
        oiWalls:
          tick.oiWallNow === null
            ? absent(cashEquity ? CASH_OI_WALLS_REASON : 'no options chain for this symbol, so no OI walls')
            : present(
                { now: tick.oiWallNow, previous: tick.oiWallPrev },
                'oi-wall.service',
                // The capture time, NOT the packet build time — these walls are
                // read on their own cadence and can be up to a minute old.
                tick.oiWallsAt ?? at,
              ),
        ...(noiseUnit ? { noiseUnit } : {}),
        ...(oiRead ? { oiRead } : {}),
      },
      ...(indicators ? { indicators } : {}),
      ...(tick.zones ? { zones: present(tick.zones, 'zone-watch (closed 15m bars, OI, volume; underlying scale)', at) } : {}),
      macro: {
        ...macroBlocks(this.readMacro(now), now, {
          exchange: entry.exchange,
          underlying: tick.structureSymbol ?? null,
        }),
        sector: absent(STUB_REASON),
        // The reason travels WITH the emptiness. "No setup on the underlying",
        // "scored but every factor is a stub" and "no level book at all" are
        // three different facts, and the agent reasons differently about each —
        // a bare "none computed" invited it to read a quiet macro picture.
        realFactors:
          Object.keys(tick.factorValues).length > 0
            ? present(
                tick.factorValues,
                'context-scoring via signal-generator.analyze (real, non-stub factors only; ' +
                  'directional factors are sign-normalised so positive = supportive of a move UP, ' +
                  "independent of the setup's own side; volatility is side-agnostic — positive means " +
                  'India VIX rose day-on-day, not a move UP — and is never sent for MCX)',
                at,
              )
            : absent(
                tick.factorsReason ?? 'no real context factors computed for this symbol',
              ),
      },
      news: v2b
        ? v2b.news
        : {
            headlines,
            freshCount: untaggable
              ? absent(untaggable)
              : numberBlock(
                  tick.freshNewsCount,
                  'news-aggregator.service (headlines in the last 30 minutes)',
                  at,
                  'no 30-minute headline count available for this symbol',
                ),
          },
      ...(v2b ? { events: v2b.events } : {}),
      ...(marketBehaviour ? { marketBehaviour } : {}),
      ...(stockMove ? { stockMove } : {}),
      ...(equity ? { equity } : {}),
      session: {
        nowIst: istWallClock(now),
        nowUtc: at,
        minutesToClose: minutesToSessionClose(now, entry.exchange),
        expiry: tick.expiry,
      },
      // Re-built as plain object literals rather than passed through: `TripwireFire`
      // and `SentinelVerdict` are declared types without an implicit index
      // signature, so neither array assigns to `Prisma.InputJsonValue` — and the
      // packet has to survive the write to the jsonb column.
      trigger:
        fires.length > 0
          ? present(
              fires.map((f) => ({ name: f.name, detail: f.detail })),
              'tripwire.service',
              at,
            )
          : present(
              [{ name: 'heartbeat', detail: 'no sensor fired; scheduled review' }],
              'tripwire.service',
              at,
            ),
      memory: withLessons(
        priorVerdicts.length > 0
          ? present(
              priorVerdicts.map((v) => ({
                verdict: v.verdict,
                reason: v.reason,
                at: v.createdAt.toISOString(),
              })),
              'sentinel-verdict.repository',
              at,
            )
          : absent('no prior verdicts for this position — this is the first look'),
        this.lessonsFor(fires),
      ),
      // Material-change gating: both keys only when the cycle supplies them.
      ...(review?.since
        ? {
            sinceLastVerdict: sinceLastVerdictBlock(review.since, {
              at: now,
              ltp: tick.ltp,
              underlyingLtp: tick.underlyingLtp,
              netPnl: floor.netPnl,
            }),
          }
        : {}),
      ...(review?.held ? { ownerHold: true as const } : {}),
      ...(review?.deadline ? { squareOffDecision: { ...review.deadline } } : {}),
      ...(review?.authority ? { alarm: review.authority.alarm ? { ...review.authority.alarm } : null, brief: review.authority.brief } : {}),
    };
  }

  /**
   * A source that throws must become a stated absence, never an exception that
   * kills the whole evaluation and never a silently empty block. Provenance is
   * taken from the shim when it supplies it — `label` and `at` are only the
   * fallbacks for a shim that does not know its own.
   */
  private async safely(
    fn: () => Promise<SourcedValue | null | undefined>,
    label: string,
    at: string,
    fallbackReason: string,
  ): Promise<Block<Prisma.InputJsonValue>> {
    try {
      const result = await fn();
      const value = result?.value;
      if (
        result === null ||
        result === undefined ||
        value === null ||
        value === undefined ||
        (Array.isArray(value) && value.length === 0)
      ) {
        return absent(fallbackReason);
      }
      return present(value, result.source || label, result.at ?? at);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`${label} failed while building packet: ${message}`);
      return absent(`${label} failed: ${message}`);
    }
  }
}
