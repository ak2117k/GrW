import { CandleBuilder, type ClosedBar } from './candles/candle-builder';
import type { CandleRepo } from './candles/candle-repository';
import { CandleStore, type FixupReport } from './candles/candle-store';
import type { CandlesResult, Timeframe } from './candles/candle.types';
import { istDay, istMidnight } from './candles/trading-calendar';
import { LINES_OWNER, staleLines } from './hub-lines';
import { ChainBuilder } from './chain/chain-builder';
import type { GreeksMath } from './chain/chain-math';
import type { ChainRepo, OiCaptureRepo } from './chain/chain-repository';
import { ChainService, type ExtraTargetsConfig } from './chain/chain-service';
import type { ChainStatus, OptionGreekRow } from './chain/chain.types';
import { DEFAULT_RATES, Governor, type GovernorMetrics, type GovResult } from './governor';
import type { HubBroker } from './hub-broker';
import type { HubConsumer, HubOutcome } from './hub-prices';
import {
  LANE,
  refKey,
  type InstrumentRef,
  type Lane,
  type Price,
  type PriceResult,
  type Priority,
} from './hub.types';
import { LiveFeed } from './live-feed';
import { PriceBook } from './price-book';
import { QuoteBatcher, type QuoteOutcome } from './quote-batcher';
import { QuotePoller } from './quote-poller';
import type { SessionClock } from './session-clock';
import { WatchRegistry } from './watch-registry';
import { AngelThrottleError } from '../market-data/services/angel-throttle';

export interface HubEngineDeps {
  broker: HubBroker;
  clock: SessionClock;
  cap: number;
  /** Market-context instruments watched at priority 2 for as long as the hub runs. */
  defaults: readonly InstrumentRef[];
  /** M2 CandleStore. Absent ⇒ no tick bars, no candle reads (M1 behaviour). */
  candles?: { repo: CandleRepo; interactiveCallBudget?: number };
  /** The consumer switches, read at status time. Absent ⇒ all off. */
  consumerFlags?: () => ConsumerFlags;
  /** M5 option chains + OI snapshots. Absent ⇒ no chains (status().chain null). */
  chain?: {
    repo: ChainRepo;
    math: GreeksMath;
    strikesAround: number;
    coreUnderlyings: readonly string[];
    snapshots: boolean;
    /** On-demand stock option chains as extra snapshot targets (needs `snapshots`). Absent ⇒ off. */
    extra?: ExtraTargetsConfig;
    /** Stock-futures OI capture. Absent ⇒ off. */
    futuresOi?: { repo: Pick<OiCaptureRepo, 'futures'> };
    log?: (message: string) => void;
  };
}

/** The consumer switches, so /healthz/detail tells "hub served 0" apart from "switch off". */
export interface ConsumerFlags {
  positions: boolean;
  tracks: boolean;
  browser: boolean;
  chain: boolean;
}

export interface CandleStatus {
  building: number;
  lateTicks: number;
  tickBarsWritten: number;
  tickBarsDropped: number;
  tickWriteFailures: number;
  lastTickWriteAt: number | null;
  reads: number;
  readP95Ms: number;
  dbReadP95Ms: number;
  deferredFills: number;
  fillErrors: number;
  lastError: string | null;
  lastFixup: FixupReport | null;
  /** The pinned lines (hub-lines.ts): their bar freshness and the broker refills that back them up. */
  lines: LineStatus;
}

export interface LineStatus {
  count: number;
  /** EXCHANGE:token of lines whose exchange is open and whose newest bar is stale right now. */
  stale: string[];
  /** Stale-line reads through the CandleStore that came back complete (a broker call only when a minute was missing). */
  refills: number;
  /** Stale-line reads left incomplete (throttled / busy / error) or that threw. */
  refillFailures: number;
  lastRefillAt: number | null;
  lastRefillError: string | null;
}

/** One consumer's outcomes since boot (spec §10: unpriced positions must be visible, never silent). */
export interface ConsumerCounters {
  hub: number;
  legacy: number;
  unpriced: number;
  lastHubAt: number | null;
  lastUnpricedAt: number | null;
}

export interface HubStatus {
  socketUp: boolean;
  watched: number;
  slots: { live: number; cap: number; demotionsTotal: number; criticalOverflow: number };
  prices: {
    fresh: number;
    stale: number;
    marketClosed: number;
    unavailable: number;
    oldestP0AgeMs: number | null;
    unpricedP0: number;
  };
  governor: GovernorMetrics;
  calendar: { missingYear: number | null };
  /** Last broker connect/subscribe failure; null once a reconcile succeeds. */
  lastError: string | null;
  /** M2 candle store; null when candles are not enabled. */
  candles: CandleStatus | null;
  /** M5 option chains; null when the hub was built without chain deps. */
  chain: ChainStatus | null;
  /** M3/M4: per consumer, how often the hub served, the legacy path served, or nothing did. */
  consumers: {
    positions: ConsumerCounters;
    tracks: ConsumerCounters;
    browser: ConsumerCounters;
    chain: ConsumerCounters;
    listenerErrors: number;
    flags: ConsumerFlags;
  };
}

const POSITIONS = 'hub:positions';
const CONTEXT = 'hub:context';
/** Hub watch owner of today's exited contracts and their underlyings (M0 F1, setRecentExits). */
export const RECENT_EXIT_OWNER = 'recent-exit';
const STATUS_MAX_AGE_MS = 5000;
const TICK_FLUSH_MS = 5000;
const MAX_PENDING_BARS = 20_000;
/** CandleBuilder's close grace (its default), named so stop() can close exactly the ended minutes. */
const TICK_GRACE_MS = 2000;
/** How often the lines' bar freshness is checked (and a stale line refilled from the broker). */
const LINE_CHECK_MS = 30_000;

/** Wires the hub's parts. No NestJS, no config — testable with a FakeBroker. */
export class HubEngine {
  readonly registry = new WatchRegistry();
  readonly book = new PriceBook();
  readonly governor: Governor;
  readonly feed: LiveFeed;
  private readonly poller: QuotePoller;
  private readonly batcher: QuoteBatcher;
  private positions = new Map<string, { ref: InstrumentRef; priority: Priority }>();
  /** Today's exited contracts and their underlyings, by key (setRecentExits). */
  private recentExits = new Map<string, InstrumentRef>();
  private maintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private lastError: string | null = null;
  private readonly builder: CandleBuilder | null;
  private readonly store: CandleStore | null;
  readonly chains: ChainService | null;
  private pendingBars: ClosedBar[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private tickBarsWritten = 0;
  private tickBarsDropped = 0;
  private tickWriteFailures = 0;
  private lastTickWriteAt: number | null = null;
  private lastFixup: FixupReport | null = null;
  /** The pinned lines, by key (setLines). */
  private lines = new Map<string, InstrumentRef>();
  /** Per line key: start (ms) of the newest 1m bar the hub knows of — tick-built or broker-refilled. */
  private readonly lineLastBar = new Map<string, number>();
  private lineTimer: ReturnType<typeof setInterval> | null = null;
  private lineCheckInFlight = false;
  private lineRefills = 0;
  private lineRefillFailures = 0;
  private lastLineRefillAt: number | null = null;
  private lastLineRefillError: string | null = null;
  private readonly priceListeners = new Set<(p: Price) => void>();
  private listenerErrors = 0;
  private readonly consumerCounts: Record<HubConsumer, ConsumerCounters> = {
    positions: { hub: 0, legacy: 0, unpriced: 0, lastHubAt: null, lastUnpricedAt: null },
    tracks: { hub: 0, legacy: 0, unpriced: 0, lastHubAt: null, lastUnpricedAt: null },
    browser: { hub: 0, legacy: 0, unpriced: 0, lastHubAt: null, lastUnpricedAt: null },
    chain: { hub: 0, legacy: 0, unpriced: 0, lastHubAt: null, lastUnpricedAt: null },
  };

  constructor(private readonly d: HubEngineDeps) {
    this.governor = new Governor({
      ratesPerSec: DEFAULT_RATES,
      interactiveDeadlineMs: 5000,
      backgroundTrickleMs: 5000,
      maxBackoffMs: 30_000,
      isMarketHours: () => ['NSE', 'MCX'].some((ex) => d.clock.isOpen(ex)),
      isThrottle: (e) => e instanceof AngelThrottleError,
    });
    this.feed = new LiveFeed({ broker: d.broker, registry: this.registry, book: this.book, cap: d.cap });
    this.feed.onPrice((p) => this.emit(p));
    this.batcher = new QuoteBatcher(this.governor, (refs) => d.broker.quotes(refs));
    this.poller = new QuotePoller({
      feed: this.feed,
      book: this.book,
      batcher: this.batcher,
      clock: d.clock,
      nearLiveTargetMs: 5000,
      criticalTargetMs: 2000,
      onPrice: (p) => this.onPolled(p),
    });
    if (d.candles) {
      const builder = new CandleBuilder(TICK_GRACE_MS);
      this.builder = builder;
      this.store = new CandleStore({
        repo: d.candles.repo,
        governor: this.governor,
        clock: d.clock,
        fetch: (ref, interval, from, to) => d.broker.candles(ref, interval, from, to),
        interactiveCallBudget: d.candles.interactiveCallBudget ?? 6,
      });
      this.feed.onPrice((p) => this.queueBars(builder.onPrice(p)));
    } else {
      this.builder = null;
      this.store = null;
    }
    if (d.chain) {
      const chainDeps = d.chain;
      const builder = new ChainBuilder({
        repo: chainDeps.repo,
        quoteNow: (refs, lane) => this.quoteNow(refs, lane),
        greeks: (name, expiry, lane) => this.greeks(name, expiry, lane),
        bookSpot: (ref) => {
          const r = this.price(ref, { maxAgeMs: 15_000 });
          return r.kind === 'fresh' ? r.price.ltp : null;
        },
        math: chainDeps.math,
      });
      this.chains = new ChainService({
        builder,
        repo: chainDeps.repo,
        clock: d.clock,
        strikesAround: chainDeps.strikesAround,
        watchContract: (ref) => void this.watchMany([ref], 3, 'chain:ltp', 120_000),
        priceOf: (ref) => this.price(ref, { maxAgeMs: 15_000 }),
        quoteNow: (refs, lane) => this.quoteNow(refs, lane),
        // Held chains refresh only while a consumer reads them (HUB_SERVES_CHAIN).
        refreshHeld: () => this.d.consumerFlags?.().chain ?? false,
        // Chain JSON only while the hub serves chains: legacy readers share OptionChainSnapshot.
        snapshots: chainDeps.snapshots
          ? {
              core: chainDeps.coreUnderlyings,
              writeChainJson: () => this.d.consumerFlags?.().chain ?? false,
              extra: chainDeps.extra,
            }
          : undefined,
        futuresOi: chainDeps.futuresOi,
        log: chainDeps.log,
      });
    } else {
      this.chains = null;
    }
  }

  /**
   * Never fails: a broker that is down at boot (Angel outage, expired creds)
   * must not leave the hub half-started. The context set, the poller and the
   * maintenance timer always start; the timer re-reconciles every 30 s, so
   * subscriptions land as soon as the broker answers, and status().lastError
   * says why they have not yet.
   */
  async start(): Promise<void> {
    const now = Date.now();
    for (const ref of this.d.defaults) this.registry.watch(ref, 2, CONTEXT, now);
    this.poller.start();
    this.chains?.start();
    this.maintenanceTimer = setInterval(() => {
      this.registry.expire(Date.now());
      void this.reconcileSafely();
    }, 30_000);
    this.maintenanceTimer.unref?.();
    if (this.builder) {
      this.flushTimer = setInterval(() => void this.flushBars(Date.now()), TICK_FLUSH_MS);
      this.flushTimer.unref?.();
      this.lineTimer = setInterval(() => void this.checkLines(Date.now()), LINE_CHECK_MS);
      this.lineTimer.unref?.();
    }
    try {
      await this.d.broker.connect();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
    await this.reconcileSafely();
  }

  stop(): void {
    this.poller.stop();
    this.chains?.stop();
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = null;
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = null;
    if (this.lineTimer) clearInterval(this.lineTimer);
    this.lineTimer = null;
    // Best effort: write every bar whose minute has ended (grace waived). The forming minute is
    // dropped, never stored (no forming bars in the database); the nightly fix-up fills it.
    if (this.builder) void this.flushBars(Date.now() + TICK_GRACE_MS);
    this.governor.dispose();
  }

  /** Reconcile without ever rejecting (callers are timers): record the failure instead. */
  private async reconcileSafely(): Promise<void> {
    try {
      await this.feed.reconcile();
      this.lastError = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  async watch(ref: InstrumentRef, priority: Priority, owner: string, ttlMs?: number): Promise<void> {
    this.registry.watch(ref, priority, owner, Date.now(), ttlMs);
    await this.feed.reconcile();
  }

  async unwatch(ref: InstrumentRef, owner: string): Promise<void> {
    this.registry.unwatch(ref, owner);
    await this.feed.reconcile();
  }

  /**
   * Replace the open-position set: contracts at priority 0 and their underlyings
   * at priority 1, all under one owner, so neither is ever demoted (spec §5.1).
   * An instrument that is both (a cash holding that is also an option's
   * underlying) stays priority 0.
   */
  async setPositions(refs: readonly InstrumentRef[], underlyings: readonly InstrumentRef[] = []): Promise<void> {
    const next = new Map<string, { ref: InstrumentRef; priority: Priority }>();
    for (const r of underlyings) next.set(refKey(r), { ref: r, priority: 1 });
    for (const r of refs) next.set(refKey(r), { ref: r, priority: 0 });
    const now = Date.now();
    for (const [k, e] of this.positions) if (!next.has(k)) this.registry.unwatch(e.ref, POSITIONS);
    for (const e of next.values()) this.registry.watch(e.ref, e.priority, POSITIONS, now);
    this.positions = next;
    void this.chains?.setHeld([...refs]); // never rejects
    await this.feed.reconcile();
  }

  /**
   * Replace the recent-exit set (M0 F1): contracts the owner exited today and their underlyings,
   * held under their own owner at priority 2 for the rest of the venue's session, so re-entry
   * logic can see the market it just left. Prod 2026-11-30: LUPIN29DEC262140CE (NFO 110600) wrote
   * no tick bar after its 13:00 exit — setPositions unwatched it at once.
   *
   * Priority 2 (never 0/1): a recent exit never outranks an OPEN position's contract or
   * underlying for a live slot. Without a live slot it is polled on the near-live tier, and
   * onPolled builds its bars from those quotes. A cash underlying is additionally pinned as a
   * line by the service (positionUnderlyingLines) when the slot budget allows. Never rejects.
   */
  async setRecentExits(refs: readonly InstrumentRef[], underlyings: readonly InstrumentRef[] = []): Promise<void> {
    const next = new Map<string, InstrumentRef>();
    for (const r of [...refs, ...underlyings]) if (!next.has(refKey(r))) next.set(refKey(r), r);
    const now = Date.now();
    for (const [k, r] of this.recentExits) if (!next.has(k)) this.registry.unwatch(r, RECENT_EXIT_OWNER);
    for (const r of next.values()) this.registry.watch(r, 2, RECENT_EXIT_OWNER, now);
    this.recentExits = next;
    await this.reconcileSafely();
  }

  /**
   * Replace the pinned lines (hub-lines.ts): watched at priority 1 under one owner and PINNED — a
   * live slot before any position token, polled on the Critical lane while the socket is down —
   * for as long as the hub runs. Never rejects (a broker failure is in status().lastError; the
   * 30 s maintenance reconcile retries).
   */
  async setLines(refs: readonly InstrumentRef[]): Promise<void> {
    const next = new Map(refs.map((r) => [refKey(r), r] as const));
    const now = Date.now();
    for (const [k, r] of this.lines) {
      if (next.has(k)) continue;
      this.registry.unwatch(r, LINES_OWNER);
      this.lineLastBar.delete(k);
    }
    for (const r of next.values()) this.registry.watch(r, 1, LINES_OWNER, now, undefined, true);
    this.lines = next;
    await this.reconcileSafely();
  }

  /** Ops-manager repair: re-send ONE live token's subscription (LiveFeed.resubscribe). Rejects on a broker refusal. */
  resubscribe(ref: Pick<InstrumentRef, 'exchange' | 'token'>): Promise<'RESUBSCRIBED' | 'NOT_LIVE' | 'NOT_SENT' | 'NOT_CONNECTED'> {
    return this.feed.resubscribe(ref);
  }

  /** The current lines (for status / tests). */
  lineRefs(): InstrumentRef[] {
    return [...this.lines.values()];
  }

  /**
   * The broker-history backstop for the lines (every 30 s). A line whose exchange is open and whose
   * newest bar is stale (or that has no bar yet this process — a restart mid-session) is read
   * through the CandleStore on the Routine lane: its gap fill asks Angel for today's 1m history
   * (at most once per completed minute — the store remembers how far today's last fetch reached)
   * and upserts it as 'broker' bars. Ticks stopping (an eviction, a dead socket, an Angel stream
   * that goes quiet) then cost minutes, not the rest of the session. Never rejects; one check at
   * a time.
   */
  async checkLines(now: number = Date.now()): Promise<void> {
    if (!this.store || this.lineCheckInFlight) return;
    this.lineCheckInFlight = true;
    try {
      for (const ref of staleLines([...this.lines.values()], this.lineLastBar, this.d.clock, now)) {
        try {
          const r = await this.store.candles(ref, '1m', istMidnight(istDay(now)), Date.now(), { lane: LANE.ROUTINE });
          const last = r.candles.length ? r.candles[r.candles.length - 1].ts : undefined;
          if (last !== undefined) this.noteLineBar(refKey(ref), last);
          if (r.incomplete.length > 0) {
            this.lineRefillFailures++;
            this.lastLineRefillError = `${refKey(ref)}: ${r.incomplete.map((i) => i.reason).join(',')}`;
          } else {
            this.lineRefills++;
            this.lastLineRefillAt = Date.now();
          }
        } catch (err) {
          this.lineRefillFailures++;
          this.lastLineRefillError = `${refKey(ref)}: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    } catch (err) {
      this.lineRefillFailures++;
      this.lastLineRefillError = err instanceof Error ? err.message : String(err);
    } finally {
      this.lineCheckInFlight = false;
    }
  }

  private noteLineBar(key: string, ts: number): void {
    if (!this.lines.has(key)) return;
    const prev = this.lineLastBar.get(key);
    if (prev === undefined || ts > prev) this.lineLastBar.set(key, ts);
  }

  /**
   * A polled quote. Every consumer hears it; only a LINE's or a RECENT EXIT's quote also builds
   * bars (positions keep the tick-only rule): a line polled because the socket is down or quiet
   * must still get a bar every minute, and a recent exit (P2) is usually served by the near-live
   * poll alone. The broker refill / nightly fix-up replace these with the broker's own.
   */
  private onPolled(p: Price): void {
    this.emit(p);
    const key = refKey(p.ref);
    if (this.builder && (this.lines.has(key) || this.recentExits.has(key))) this.queueBars(this.builder.onPrice(p));
  }

  price(ref: InstrumentRef, opts: { maxAgeMs: number }): PriceResult {
    const now = Date.now();
    return this.book.get(ref, {
      maxAgeMs: opts.maxAgeMs,
      now,
      isOpen: (ex) => this.d.clock.isOpen(ex, new Date(now)),
      watched: (key) => this.registry.has(key),
    });
  }

  prices(refs: readonly InstrumentRef[], opts: { maxAgeMs: number }): Map<string, PriceResult> {
    return new Map(refs.map((r) => [refKey(r), this.price(r, opts)] as const));
  }

  /**
   * Quote these refs now through the poller's batcher (150 ms window, ≤ 50 per call, one token per
   * chunk) on `lane`. Never rejects: each ref gets its own outcome. Does not write the PriceBook
   * (chain legs are not watched; a book entry would read as `not-watched` anyway).
   */
  async quoteNow(refs: readonly InstrumentRef[], lane: Lane): Promise<Map<string, QuoteOutcome>> {
    const outs = await Promise.all(refs.map((r) => this.batcher.quote(r, lane)));
    return new Map(refs.map((r, i) => [refKey(r), outs[i]] as const));
  }

  /** One optionGreek call on the `greek` budget; identical in-flight calls merge. Never rejects. */
  greeks(name: string, expiryYmd: string, lane: Lane): Promise<GovResult<OptionGreekRow[]>> {
    const n = name.toUpperCase();
    return this.governor.submit({
      endpoint: 'greek',
      lane,
      key: `greek:${n}:${expiryYmd}`,
      run: () => this.d.broker.optionGreeks(n, expiryYmd),
    });
  }

  /** Every price the hub learns: live ticks AND polled quotes (WS-down P0/P1, near-live). */
  onPrice(fn: (p: Price) => void): () => void {
    this.priceListeners.add(fn);
    return () => {
      this.priceListeners.delete(fn);
    };
  }

  /** A consumer's bug must not stop the feed, the other consumers or the candle builder. */
  private emit(p: Price): void {
    for (const fn of this.priceListeners) {
      try {
        fn(p);
      } catch {
        this.listenerErrors++;
      }
    }
  }

  /** Register several watches, then reconcile once. Never rejects (the failure is in status().lastError). */
  async watchMany(refs: readonly InstrumentRef[], priority: Priority, owner: string, ttlMs?: number): Promise<void> {
    const now = Date.now();
    for (const r of refs) this.registry.watch(r, priority, owner, now, ttlMs);
    await this.reconcileSafely();
  }

  /** Drop one owner's watches, then reconcile once. Never rejects (the failure is in status().lastError). */
  async unwatchMany(refs: readonly InstrumentRef[], owner: string): Promise<void> {
    for (const r of refs) this.registry.unwatch(r, owner);
    await this.reconcileSafely();
  }

  recordConsumer(consumer: HubConsumer, outcome: HubOutcome, count = 1): void {
    if (!(count > 0)) return;
    const c = this.consumerCounts[consumer];
    c[outcome] += count;
    if (outcome === 'hub') c.lastHubAt = Date.now();
    if (outcome === 'unpriced') c.lastUnpricedAt = Date.now();
  }

  get candlesEnabled(): boolean {
    return this.store !== null;
  }

  candles(ref: InstrumentRef, timeframe: Timeframe, from: number, to: number, lane: Lane = LANE.INTERACTIVE): Promise<CandlesResult> {
    if (!this.store) return Promise.reject(new Error('candle store is not enabled (HUB_CANDLES_ENABLED)'));
    return this.store.candles(ref, timeframe, from, to, { lane });
  }

  /** Nightly fix-up for `day` (IST YYYY-MM-DD): instruments with tick bars that day + everything watched. */
  async runFixup(day: string): Promise<FixupReport> {
    if (!this.store || !this.d.candles) throw new Error('candle store is not enabled (HUB_CANDLES_ENABLED)');
    const refs = new Map<string, InstrumentRef>();
    for (const t of await this.d.candles.repo.tickInstruments(istMidnight(day))) {
      refs.set(refKey(t), { exchange: t.exchange, token: t.token, symbol: t.token });
    }
    for (const e of this.registry.entries()) refs.set(refKey(e.ref), e.ref);
    const report = await this.store.fixup(day, [...refs.values()]);
    this.lastFixup = report;
    return report;
  }

  private queueBars(bars: ClosedBar[]): void {
    if (bars.length === 0) return;
    for (const b of bars) this.noteLineBar(refKey(b.ref), b.candle.ts);
    this.pendingBars.push(...bars);
    const over = this.pendingBars.length - MAX_PENDING_BARS;
    if (over > 0) {
      this.pendingBars.splice(0, over);
      this.tickBarsDropped += over;
    }
  }

  /**
   * Close due bars and write everything pending as tick bars. Never rejects: it runs from a
   * timer and stop() as `void`, where a rejection would be unhandled. Anything that throws
   * (closeDue included) counts as a tick write failure; the nightly fix-up rewrites the day.
   */
  private async flushBars(now: number): Promise<void> {
    try {
      const candles = this.d.candles;
      if (!this.builder || !candles) return;
      this.queueBars(this.builder.closeDue(now));
      if (this.pendingBars.length === 0) return;
      const batch = this.pendingBars;
      this.pendingBars = [];
      const byRef = new Map<string, ClosedBar[]>();
      for (const b of batch) {
        const k = refKey(b.ref);
        const list = byRef.get(k);
        if (list) list.push(b);
        else byRef.set(k, [b]);
      }
      for (const bars of byRef.values()) {
        try {
          await candles.repo.upsert('1m', bars[0].ref, bars.map((b) => b.candle), 'tick');
          this.tickBarsWritten += bars.length;
          this.lastTickWriteAt = Date.now();
        } catch {
          // The nightly fix-up rewrites the day from the broker; count, don't retry.
          this.tickWriteFailures++;
        }
      }
    } catch {
      this.tickWriteFailures++;
    }
  }

  private candleStatus(): CandleStatus | null {
    if (!this.builder || !this.store) return null;
    const b = this.builder.stats();
    return {
      building: b.building,
      lateTicks: b.lateTicks,
      tickBarsWritten: this.tickBarsWritten,
      tickBarsDropped: this.tickBarsDropped,
      tickWriteFailures: this.tickWriteFailures,
      lastTickWriteAt: this.lastTickWriteAt,
      ...this.store.metrics(),
      lastFixup: this.lastFixup,
      lines: {
        count: this.lines.size,
        stale: staleLines([...this.lines.values()], this.lineLastBar, this.d.clock, Date.now()).map(refKey),
        refills: this.lineRefills,
        refillFailures: this.lineRefillFailures,
        lastRefillAt: this.lastLineRefillAt,
        lastRefillError: this.lastLineRefillError,
      },
    };
  }

  status(): HubStatus {
    const now = Date.now();
    const counts = { fresh: 0, stale: 0, marketClosed: 0, unavailable: 0 };
    let oldestP0AgeMs: number | null = null;
    let unpricedP0 = 0;
    for (const e of this.registry.entries()) {
      const r = this.price(e.ref, { maxAgeMs: STATUS_MAX_AGE_MS });
      if (r.kind === 'fresh') counts.fresh++;
      else if (r.kind === 'stale') counts.stale++;
      else if (r.kind === 'market-closed') counts.marketClosed++;
      else counts.unavailable++;
      if (e.priority === 0) {
        const age = this.book.ageMs(refKey(e.ref), now);
        if (age === undefined) unpricedP0++;
        else if (oldestP0AgeMs === null || age > oldestP0AgeMs) oldestP0AgeMs = age;
      }
    }
    const m = this.feed.metrics();
    return {
      socketUp: m.socketUp,
      watched: this.registry.size(),
      slots: { live: m.live, cap: m.cap, demotionsTotal: m.demotionsTotal, criticalOverflow: m.criticalOverflow },
      prices: { ...counts, oldestP0AgeMs, unpricedP0 },
      governor: this.governor.metrics(now),
      calendar: { missingYear: this.d.clock.calendarGap(new Date(now)) },
      lastError: this.lastError,
      candles: this.candleStatus(),
      chain: this.chains?.status() ?? null,
      consumers: {
        positions: { ...this.consumerCounts.positions },
        tracks: { ...this.consumerCounts.tracks },
        browser: { ...this.consumerCounts.browser },
        chain: { ...this.consumerCounts.chain },
        listenerErrors: this.listenerErrors,
        flags: this.d.consumerFlags?.() ?? { positions: false, tracks: false, browser: false, chain: false },
      },
    };
  }
}
