import { Injectable, Logger } from '@nestjs/common';
import {
  BrokerAdapter,
  FeedCallback,
  OrderRequest,
  OrderResponse,
  PositionData,
  TickData,
} from '../../../common/interfaces/broker-adapter.interface';
import { AngelOneAuthService } from './angel-one-auth.service';
import { AngelOneWebSocketService, WsFeedMode, ExchangeType } from './angel-one-websocket.service';
import { matchSymbolToken } from './symbol-token-match';
import { WarnLimiter } from '../../../common/utils/warn-limiter';
import { rankSymbolMatches } from '../utils/rank-symbol-matches';
import { COMMODITIES, INDICES } from '@td/shared/constants';
import { MarketDepth, MarketDepthLevel } from '@td/shared/types';
import { keepMasterRow, MASTER_FULL_SEGMENTS } from './master-contract';
import {
  AngelThrottleError,
  HISTORICAL_MIN_GAP_MS,
  HISTORICAL_THROTTLE_RETRY_DELAYS_MS,
} from './angel-throttle';
import { historyBudget, historyCaller, isThrottledHistoryResponse, SHED_HISTORY_RESPONSE } from './angel-history-budget';
import { historyCache, type CandleParams } from './angel-history-cache';
import { isLiveHistorical } from '../../../common/utils/historical-priority';

// Re-exported for existing importers (and this file's own spec). Defined in
// ./angel-throttle so the per-user UserFeedSession shares the SAME class —
// `instanceof` must agree across both broker paths.
export { AngelThrottleError };

/** Consecutive "no quote" replies (an unknown token: expired / dead contract) before an instrument is skipped. */
export const DEAD_QUOTE_MISSES = 3;
/** How long a dead instrument is skipped before one probe is allowed again. */
export const DEAD_QUOTE_BACKOFF_MS = 30 * 60_000;

/**
 * Tokens that live on BSE (not NSE). SENSEX and other BSE-listed indices
 * must be subscribed with ExchangeType.BSE_CM or Angel One drops them silently.
 * Built once from the INDICES constant.
 */
const BSE_TOKENS: ReadonlySet<string> = new Set(
  (Object.values(INDICES) as Array<{ token: string; exchange: string }>)
    .filter((idx) => idx.exchange === 'BSE')
    .map((idx) => idx.token),
);

/**
 * Map our generic order types to Angel One SmartAPI order type strings.
 */
const ORDER_TYPE_MAP: Record<string, string> = {
  MARKET: 'MARKET',
  LIMIT: 'LIMIT',
  STOPLOSS: 'STOPLOSS_LIMIT',
  STOPLOSS_MARKET: 'STOPLOSS_MARKET',
};

/**
 * Map our generic position types to Angel One product types.
 */
const PRODUCT_TYPE_MAP: Record<string, string> = {
  INTRADAY: 'INTRADAY',
  DELIVERY: 'DELIVERY',
  CARRYFORWARD: 'CARRYFORWARD',
};

/**
 * Map our timeframe strings to Angel One candle interval strings.
 */
const TIMEFRAME_MAP: Record<string, string> = {
  '1m': 'ONE_MINUTE',
  '3m': 'THREE_MINUTE',
  '5m': 'FIVE_MINUTE',
  '10m': 'TEN_MINUTE',
  '15m': 'FIFTEEN_MINUTE',
  '30m': 'THIRTY_MINUTE',
  '1h': 'ONE_HOUR',
  '1d': 'ONE_DAY',
};

/**
 * Per-interval maximum date range Angel One's getCandleData accepts in a
 * single call. Wider windows return HTTP 200 with an EMPTY data array
 * (silent truncation — no error) which is a real footgun for backfills.
 *
 * Numbers per Angel One SmartAPI Historical API docs (Apr 2026 revision).
 * Conservative — Angel sometimes lowers these without notice; the
 * `getHistoricalData` wrapper auto-chunks any wider range so callers
 * don't have to know these limits.
 */
const TIMEFRAME_MAX_RANGE_DAYS: Record<string, number> = {
  // Empirically: for STOCK tokens (not indices), Angel One silently returns
  // empty data when the range crosses a trading-session boundary for any
  // sub-hour interval. The documented per-interval caps (e.g. 180d for 15m)
  // hold only for index tokens. Cap all sub-hour intervals to 1 day so the
  // chunking wrapper stitches per-day windows. Hour+ intervals appear
  // unaffected and keep their wider caps.
  ONE_MINUTE: 1,
  THREE_MINUTE: 1,
  FIVE_MINUTE: 1,
  TEN_MINUTE: 1,
  FIFTEEN_MINUTE: 1,
  THIRTY_MINUTE: 1,
  ONE_HOUR: 365,
  ONE_DAY: 1800,
};

// HISTORICAL_MIN_GAP_MS (350ms — Angel historical is 3 req/sec) is imported
// from ./angel-throttle and enforced here by `serializeHistoricalCall`. It is
// the SINGLE source of historical-call pacing for this adapter: the auto-chunk
// loop deliberately adds no per-chunk sleep, since every chunk call funnels
// through the same serialiser.

/**
 * Priority lane for the historical scheduler. `interactive` (chart candles,
 * on-demand quotes) drains ahead of `background` (level-book warming, scoring,
 * backfill), while BOTH share the single 350ms global rate gate. Defaults to
 * `background`, so every untouched caller is unchanged.
 *
 * `bulk` is for deep-history / backfill reads whose [from,to] window is far
 * longer than the live-scan norm (e.g. 120 days of 15m vs the ~7 days a live
 * scan fetches). It shares `background`'s queue and rate gate, but it BYPASSES
 * the candle cache in BOTH directions. The cache key now includes [from,to], so
 * a bulk window no longer collides with a live-scan window under a shared key;
 * bulk still bypasses so we neither serve nor retain large deep-history arrays
 * in the short-lived TTL cache:
 *   - READ:  a bulk caller always hits the broker for the freshest deep window
 *            rather than reusing a cached (and TTL-stale) large array.
 *   - WRITE: a bulk 120-day array is not what live consumers (e.g. the intraday
 *            supertrend trailing stop) expect, so it is never published to the
 *            cache even though its `to` ≈ now would otherwise qualify.
 * Bulk reads therefore always hit the broker and never publish their result.
 */
export type HistoricalPriority = 'interactive' | 'background' | 'bulk';

interface HistoricalTask {
  /** Who asked (for the account-wide history budget's counts). */
  caller: string;
  /** Interactive (a chart the owner is looking at) may use the whole budget, like a live trade. */
  live: boolean;
  fn: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

// HISTORICAL_THROTTLE_RETRY_DELAYS_MS ([1000, 2000] — one retry after ~1s, a
// second after ~2s) is imported from ./angel-throttle. A throttle still
// standing after the last retry is terminal for that chunk: the multi-chunk
// loop drops it and keeps the rest, the single-shot path lets it propagate.
// Non-throttle errors are never retried.

/**
 * Per-timeframe TTL for the in-memory historical-candle cache (see
 * `historicalCache`). Sized so that within one re-scoring pass of ~100
 * watch entries, shared tokens (NIFTY, sector indices) and recently-
 * fetched stocks serve from cache instead of issuing fresh broker calls,
 * while never being stale enough to matter for scoring decisions:
 *   - intraday frames: TTL ≈ a few bar-widths
 *   - 1d: long TTL — the daily bar doesn't change intraday
 * Unknown timeframes fall back to a conservative 60s.
 */
const HISTORICAL_CACHE_TTL_MS: Record<string, number> = {
  '1m': 45 * 1000,
  '3m': 2 * 60 * 1000,
  '5m': 4 * 60 * 1000,
  '10m': 7 * 60 * 1000,
  '15m': 10 * 60 * 1000,
  '30m': 20 * 60 * 1000,
  '1h': 40 * 60 * 1000,
  '1d': 2 * 60 * 60 * 1000,
};
const HISTORICAL_CACHE_TTL_DEFAULT_MS = 60 * 1000;

/**
 * Max age a cached live-window entry may have when served to an INTERACTIVE
 * (user-facing chart) fetch. The per-timeframe TTL above is tuned for
 * background scoring reuse and is far too long for a live chart (15m → 10min),
 * which polls every ~20s for the newest completed bar. Capping interactive
 * reads at 15s lets the chart advance within one poll of a bar completing
 * while still coalescing refresh-mashing. Background reads ignore this.
 */
const INTERACTIVE_MAX_AGE_MS = 15 * 1000;

/**
 * Live-fetch window for the historical cache. The TTL cache is meaningful
 * ONLY for "give me the last N bars up to now" fetches — the cache key
 * ignores [from,to], so a slightly-stale cached window is an acceptable
 * substitute for a fresh live fetch.
 *
 * A backtest replay asks for candles "as of a past timestamp" — its `to`
 * is days/weeks old. Such a fetch must NOT be served the recent cached
 * entry, and must NOT poison the cache with old data. We detect a backtest
 * fetch by `to` being further than this window from `Date.now()`: anything
 * older bypasses the cache entirely (fetch fresh, do not store).
 */
const HISTORICAL_CACHE_LIVE_WINDOW_MS = 2 * 60 * 1000;

/**
 * Thrown when Angel One's historical endpoint responds with `data: null`
 * (as opposed to `data: []`). Empirically this is the throttle / auth-
 * rejection shape — Angel returns HTTP 200 with a null `data` field and a
 * `message` like "Access denied because of exceeding access rate". A
 * genuine "no candles in this window" response is `data: []`.
 *
 * Surfacing this as a distinct, named error lets callers (e.g. the Chartink
 * scoring service) tell "the broker throttled us" apart from "no data" —
 * the former marks the score `dataStarved` and suppresses false stop-outs,
 * the latter is a genuine signal failure. The `name` is set explicitly so
 * the marker survives serialization / `instanceof` across module boundaries.
 */
// (AngelThrottleError moved to ./angel-throttle and re-exported above)

/**
 * Is this the shared feed account having no session at all?
 *
 * `AngelOneAuthService` throws `Not authenticated. Call login() first.` from
 * every accessor when no feed credentials were resolvable at boot. Told apart
 * from genuine broker errors so the "your background jobs are silently getting
 * nothing" warning fires only when that is actually what happened.
 *
 * Exported for testing — the message is the contract, so it needs a test that
 * fails if the auth service ever rewords it.
 */
/**
 * Run `fn` with `console.log` muted (nested and concurrent calls share one depth
 * counter, so the original is restored only when the last one finishes). For SDK
 * calls that print their whole payload to stdout.
 */
let quietDepth = 0;
let originalConsoleLog: typeof console.log | null = null;
export async function withQuietConsole<T>(fn: () => Promise<T>): Promise<T> {
  if (quietDepth++ === 0) {
    originalConsoleLog = console.log;
    console.log = () => undefined;
  }
  try {
    return await fn();
  } finally {
    if (--quietDepth === 0 && originalConsoleLog) {
      console.log = originalConsoleLog;
      originalConsoleLog = null;
    }
  }
}

export function isNotAuthenticatedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /not authenticated/i.test(msg);
}

@Injectable()
export class AngelOneAdapterService implements BrokerAdapter {
  private readonly logger = new Logger(AngelOneAdapterService.name);

  /**
   * Timeframes already warned about for "no feed session". Bounded by the
   * timeframe roster (<10 keys), so a 60s scan tick can't firehose — the very
   * pressure that got the equivalent logs demoted to `debug` elsewhere, which
   * is why this outage stayed invisible.
   */
  private readonly noSessionWarned = new Set<string>();

  /**
   * Say plainly that a background consumer just got nothing, and why.
   *
   * Consumers with a user context now pass a per-user CandleSource (see
   * signal-generator/services/candle-source.ts). Anything still reaching the
   * shared adapter has no user to borrow a session from — universe-scanner,
   * signal-scan, chartink scoring, ml/*, exit-price, mtf-alignment — so it
   * returns empty results with no error and no 5xx, which is indistinguishable
   * from "scanned everything, found nothing".
   */
  private warnNoFeedSession(timeframe: string): void {
    if (this.noSessionWarned.has(timeframe)) return;
    this.noSessionWarned.add(timeframe);
    this.logger.warn(
      `NO_FEED_SESSION: shared-adapter historical fetch (${timeframe}) failed — no ` +
        `market-data feed account is logged in. Background consumers with no user ` +
        `context (universe scanner, signal scan, chartink scoring, ml capture, ` +
        `exit-price, mtf-alignment) are receiving EMPTY candles and will silently ` +
        `produce no results. Further ${timeframe} occurrences suppressed.`,
    );
  }

  /**
   * Serialized promise chain for ALL historical SmartAPI calls (across all
   * callers). Without this, multiple concurrent fetches (scoring's ~8-10
   * back-to-back calls) can saturate Angel One's 3 req/sec hard cap; Angel
   * silently returns empty data when exceeded. The chunker's own pacer
   * only serializes WITHIN one getHistoricalData call — this one serializes
   * BETWEEN all calls.
   */
  private interactiveQ: HistoricalTask[] = [];
  private backgroundQ: HistoricalTask[] = [];
  private draining = false;
  private lastHistoricalCallAt = 0;

  /**
   * Most-recent tick per token captured directly off the WebSocket feed.
   *
   * Angel One's REST `/rest/secure/angelbroking/market/v1/quote` endpoint
   * (the SDK's `marketData` call) returns HTTP 403 for any client whose
   * SmartAPI subscription does not include the paid "Market Data API"
   * product. That is true for index tokens (NIFTY=99926000, BANKNIFTY=
   * 99926009 and the rest of the 99926xxx family) and for MCX commodity
   * tokens, even though the same tokens stream fine over the WebSocket.
   * The 403 has nothing to do with payload shape — every documented
   * variant (mode FULL/OHLC/LTP, exchange "NSE"/"NSE_CM", payload
   * `exchangeTokens: { NSE: ['99926000'] }`) returns the same response.
   *
   * Rather than break live-quote consumers, we mirror every WebSocket
   * tick into this cache and serve from it when the REST call fails.
   * This gives us correct LTP/OHLC/volume for indices and commodities
   * as long as the WS feed is up — which it always is during market
   * hours, since MarketFeedService keeps a persistent connection.
   */
  private readonly wsTickCache = new Map<string, TickData>();

  /**
   * Cross-segment collision guard (token-collision fix).
   *
   * Angel One REUSES the same numeric instrument token across segments —
   * e.g. token 7866 is NSE GVPIL (equity) AND a CDS USDINR currency
   * contract. Keying the tick cache by token ALONE let a CDS tick be served
   * as the NSE price → phantom prices and fake P&L (a real-money bug).
   *
   * Every WS tick is therefore stored under a COMPOSITE key
   * `${exchange}:${token}` (see `cacheKey`). The exchange for an incoming
   * tick is resolved from `tokenExchangeRegistry` — populated at
   * subscription time, where the adapter ALREADY knows each token's segment
   * (subscribeToFeed splits NSE/BSE/MCX; subscribeAdHoc gets it explicitly).
   * If a tick itself carries an `exchange` field (some producers annotate
   * it), that takes precedence. Unknown tokens default to NSE (equity), the
   * historical token-only semantics.
   */
  private readonly tokenExchangeRegistry = new Map<string, string>();

  /**
   * Tokens already observed under >1 distinct segment — tracked so the
   * ambiguity warning is logged once per offending token instead of on
   * every tick (the WS firehose would otherwise flood the log).
   */
  private readonly ambiguousTokensLogged = new Set<string>();

  /** Composite cache key: a segment-qualified token. */
  private cacheKey(exchange: string, token: string): string {
    return `${this.normalizeExchange(exchange)}:${token}`;
  }

  /**
   * Canonicalise an exchange string so the cache key is stable regardless of
   * the spelling a caller uses (NSE vs NSE_CM, BSE vs BSE_CM, etc.). The
   * cash-equity / index segment of each venue collapses to the bare venue
   * name, matching how callers pass `exchange` ('NSE', 'BSE', 'MCX', 'NFO').
   */
  private normalizeExchange(exchange: string | undefined | null): string {
    const e = String(exchange ?? 'NSE').toUpperCase();
    switch (e) {
      case 'NSE_CM':
        return 'NSE';
      case 'BSE_CM':
        return 'BSE';
      case 'MCX_FO':
        return 'MCX';
      case 'NSE_FO':
        return 'NFO';
      case 'BSE_FO':
        return 'BFO';
      default:
        return e;
    }
  }

  /**
   * Resolve the segment a freshly-arrived WS tick belongs to. Order of
   * precedence: an explicit `exchange` on the tick → the subscription
   * registry → NSE (equity) as the historical default.
   */
  private resolveTickExchange(tick: TickData): string {
    const onTick = (tick as { exchange?: string }).exchange;
    if (onTick) return this.normalizeExchange(onTick);
    const registered = this.tokenExchangeRegistry.get(String(tick.token));
    if (registered) return this.normalizeExchange(registered);
    return 'NSE';
  }

  /**
   * Record that `token` is subscribed under `exchange`, and warn (once) if
   * the same token is now mapped to a DIFFERENT segment than before — the
   * collision fingerprint. Visibility for future collisions.
   */
  private registerTokenExchange(token: string, exchange: string): void {
    const norm = this.normalizeExchange(exchange);
    const prior = this.tokenExchangeRegistry.get(token);
    if (prior && prior !== norm) {
      this.warnAmbiguousToken(token, prior, norm);
    }
    this.tokenExchangeRegistry.set(token, norm);
  }

  /** Log a single warning the first time a token is seen across two segments. */
  private warnAmbiguousToken(token: string, segA: string, segB: string): void {
    if (this.ambiguousTokensLogged.has(token)) return;
    this.ambiguousTokensLogged.add(token);
    this.logger.warn(
      `Ambiguous instrument token ${token} seen under multiple segments ` +
        `(${segA} and ${segB}). Prices are now cached per-segment; verify ` +
        `each consumer requests the correct exchange.`,
    );
  }

  /**
   * 5-level market depth, cached for 1.5s per `${exchange}:${token}` key.
   * Frontend MarketDepthCard polls at 2s intervals so this prevents tight
   * double-calls into Angel One's marketData(FULL) endpoint without ever
   * being too stale to be useful (depth changes meaningfully on the order
   * of sub-second, but for a UI ladder 1.5s lag is invisible).
   */
  private readonly depthCache = new Map<
    string,
    { data: MarketDepth; expiresAt: number }
  >();
  private static readonly DEPTH_TTL_MS = 1500;

  /**
   * In-memory TTL cache for `getHistoricalData`, keyed by
   * `${token}:${exchange}:${timeframe}:${fromSec}:${toSec}` (the requested
   * window is part of the key). A re-scoring pass over ~100 watch
   * entries would otherwise issue ~600 fresh broker calls; many of those
   * are for shared tokens (NIFTY, sector indices) or stocks fetched
   * seconds earlier. Caching the merged candle array per key collapses
   * those duplicates without hitting Angel One's 3 req/sec limit.
   *
   * CONTRACT (mirrors the depthCache style):
   *   - Only SUCCESSFUL, NON-EMPTY results are stored. An empty array
   *     (genuine `data:[]`) or a throttle (`data:null` → AngelThrottleError)
   *     is never cached — re-requesting must re-hit the broker so a
   *     transient miss self-heals.
   *   - TTL is per-timeframe (see HISTORICAL_CACHE_TTL_MS). Expired entries
   *     are refetched on next access.
   *   - The cache key includes the requested [from,to] window (rounded to
   *     whole seconds), so distinct windows of the same timeframe never
   *     collide. Repeated "the last N bars up to now" fetches with a
   *     byte-identical window still share the entry; a caller asking for a
   *     different range gets its own entry rather than a wrong-window array.
   */
  private readonly historicalCache = new Map<
    string,
    { data: any[]; expiresAt: number; cachedAt: number }
  >();

  constructor(
    public readonly authService: AngelOneAuthService,
    private readonly wsService: AngelOneWebSocketService,
  ) {
    // Mirror every WS tick into the local cache. The wsService is an
    // EventEmitter shared with MarketFeedService; adding our own listener
    // here is non-destructive (setMaxListeners is 100).
    this.wsService.on('tick', (tick: TickData) => {
      if (!tick?.token) return;
      const token = String(tick.token);
      const exchange = this.resolveTickExchange(tick);

      // Collision detection: if this token has already been cached under a
      // DIFFERENT segment, it's an ambiguous (reused) token — warn once so
      // the collision is visible, then keep both prices separate.
      for (const seg of ['NSE', 'BSE', 'MCX', 'NFO', 'BFO', 'CDS', 'NCDEX']) {
        if (seg !== exchange && this.wsTickCache.has(`${seg}:${token}`)) {
          this.warnAmbiguousToken(token, seg, exchange);
          break;
        }
      }

      this.wsTickCache.set(this.cacheKey(exchange, token), tick);
    });
  }

  // ─────────────────────────────────────────────────────
  // Connection lifecycle
  // ─────────────────────────────────────────────────────

  async connect(): Promise<void> {
    this.logger.log('Connecting to Angel One SmartAPI');
    if (!this.authService.isAuthenticated()) {
      await this.authService.login();
    }
    await this.wsService.connect();
    this.logger.log('Angel One adapter connected');
  }

  async disconnect(): Promise<void> {
    this.logger.log('Disconnecting from Angel One SmartAPI');
    await this.wsService.disconnect();
    await this.authService.logout();
    this.logger.log('Angel One adapter disconnected');
  }

  // ─────────────────────────────────────────────────────
  // Orders
  // ─────────────────────────────────────────────────────

  async placeOrder(order: OrderRequest): Promise<OrderResponse> {
    try {
      const smartApi = this.authService.getSmartApi();

      const params: Record<string, string> = {
        variety: 'NORMAL',
        tradingsymbol: order.symbol,
        symboltoken: order.token,
        transactiontype: order.side,
        exchange: order.exchange,
        ordertype: ORDER_TYPE_MAP[order.orderType] ?? order.orderType,
        producttype: PRODUCT_TYPE_MAP[order.positionType] ?? order.positionType,
        duration: 'DAY',
        quantity: String(order.quantity),
      };

      if (order.price != null && order.price > 0) {
        params.price = String(order.price);
      } else {
        params.price = '0';
      }

      if (order.triggerPrice != null && order.triggerPrice > 0) {
        params.triggerprice = String(order.triggerPrice);
      } else {
        params.triggerprice = '0';
      }

      this.logger.log(
        `Placing ${order.orderType} ${order.side} order for ${order.symbol} qty=${order.quantity}`,
      );

      const response = await smartApi.placeOrder(params);

      if (!response?.data?.orderid) {
        return {
          orderId: '',
          status: 'REJECTED',
          message: response?.message ?? 'Order placement failed',
        };
      }

      return {
        orderId: response.data.orderid,
        status: 'PLACED',
        message: response.message ?? 'Order placed successfully',
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to place order: ${msg}`);
      return {
        orderId: '',
        status: 'FAILED',
        message: msg,
      };
    }
  }

  async modifyOrder(
    orderId: string,
    updates: Partial<OrderRequest>,
  ): Promise<OrderResponse> {
    try {
      const smartApi = this.authService.getSmartApi();

      const params: Record<string, string> = {
        variety: 'NORMAL',
        orderid: orderId,
      };

      if (updates.orderType) {
        params.ordertype = ORDER_TYPE_MAP[updates.orderType] ?? updates.orderType;
      }
      if (updates.quantity != null) {
        params.quantity = String(updates.quantity);
      }
      if (updates.price != null) {
        params.price = String(updates.price);
      }
      if (updates.triggerPrice != null) {
        params.triggerprice = String(updates.triggerPrice);
      }

      this.logger.log(`Modifying order ${orderId}`);
      const response = await smartApi.modifyOrder(params);

      if (!response?.data?.orderid) {
        return {
          orderId,
          status: 'REJECTED',
          message: response?.message ?? 'Order modification failed',
        };
      }

      return {
        orderId: response.data.orderid,
        status: 'MODIFIED',
        message: response.message ?? 'Order modified successfully',
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to modify order ${orderId}: ${msg}`);
      return {
        orderId,
        status: 'FAILED',
        message: msg,
      };
    }
  }

  async cancelOrder(orderId: string): Promise<void> {
    try {
      const smartApi = this.authService.getSmartApi();

      this.logger.log(`Cancelling order ${orderId}`);
      const response = await smartApi.cancelOrder({
        variety: 'NORMAL',
        orderid: orderId,
      });

      if (!response?.status) {
        throw new Error(response?.message ?? 'Order cancellation failed');
      }

      this.logger.log(`Order ${orderId} cancelled successfully`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to cancel order ${orderId}: ${msg}`);
      throw new Error(`Cancel order failed: ${msg}`);
    }
  }

  // ─────────────────────────────────────────────────────
  // Positions & Orders
  // ─────────────────────────────────────────────────────

  async getPositions(): Promise<PositionData[]> {
    try {
      const smartApi = this.authService.getSmartApi();
      const response = await smartApi.getPosition();

      if (!response?.data) {
        return [];
      }

      const positions: any[] = Array.isArray(response.data)
        ? response.data
        : response.data.net ?? response.data.day ?? [];

      return positions.map((p: any) => ({
        symbol: p.tradingsymbol ?? p.symbolname ?? '',
        exchange: p.exchange ?? '',
        side: Number(p.netqty ?? p.buyqty ?? 0) >= 0 ? 'BUY' : 'SELL',
        quantity: Math.abs(Number(p.netqty ?? 0)),
        averagePrice: Number(p.averageprice ?? p.netprice ?? 0),
        ltp: Number(p.ltp ?? 0),
        pnl: Number(p.pnl ?? p.unrealised ?? p.realised ?? 0),
      }));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to fetch positions: ${msg}`);
      throw new Error(`Get positions failed: ${msg}`);
    }
  }

  async getOrders(): Promise<any[]> {
    try {
      const smartApi = this.authService.getSmartApi();
      const response = await smartApi.getOrderBook();

      if (!response?.data) {
        return [];
      }

      return Array.isArray(response.data) ? response.data : [];
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to fetch order book: ${msg}`);
      throw new Error(`Get orders failed: ${msg}`);
    }
  }

  // ─────────────────────────────────────────────────────
  // Market data — REST
  // ─────────────────────────────────────────────────────

  /**
   * Batch LTP fetch: one Angel One `marketData` call returns prices for
   * many tokens. Used by paths that don't need the WS firehose — e.g.
   * the ungated shadow-track polls all its open positions every 30s
   * via this method, sidestepping the 50-token WS subscription cap.
   *
   * `mode: 'LTP'` keeps the payload small (just ltp + token).
   * Returns a Map<token, ltp> with only the tokens that came back with
   * a valid positive price. Missing tokens are silently dropped.
   */
  async getLtpsBatch(
    exchange: string,
    tokens: string[],
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const uniq = [...new Set(tokens)];
    if (uniq.length === 0) return out;
    try {
      const smartApi = this.authService.getSmartApi();
      const response = await smartApi.marketData({
        mode: 'LTP',
        exchangeTokens: { [exchange]: uniq },
      });
      const fetched: any[] = response?.data?.fetched ?? [];
      const wantExchange = this.normalizeExchange(exchange);
      for (const d of fetched) {
        const tok = String(d.symbolToken ?? d.symboltoken ?? '');
        const ltp = Number(d.ltp ?? 0);
        if (!tok || ltp <= 0) continue;
        // Cross-segment collision guard: Angel can echo a row for the same
        // numeric token from a DIFFERENT exchange (e.g. CDS USDINR vs NSE
        // GVPIL, both token 7866). Only admit a row that belongs to the
        // exchange we queried. When the response omits an exchange field
        // (common in LTP mode), the row is assumed to belong to the single
        // exchange we asked for.
        const rowExchange = d.exchange ?? d.exchangeType ?? d.exch_seg ?? null;
        if (rowExchange != null && this.normalizeExchange(String(rowExchange)) !== wantExchange) {
          this.warnAmbiguousToken(tok, this.normalizeExchange(String(rowExchange)), wantExchange);
          continue;
        }
        out.set(tok, ltp);
      }
    } catch (err) {
      this.logger.warn(
        `getLtpsBatch(${exchange}, ${uniq.length} tokens) failed: ${err instanceof Error ? err.message : err}`,
      );
    }
    return out;
  }

  /**
   * Batch FULL-mode snapshot for several tokens on one exchange, in a single
   * SmartAPI call. Like {@link getLtpsBatch} but returns OHLC + previous close
   * (so callers can compute change/%), not just LTP. Same cross-segment guard.
   * Tokens the account can't quote are simply absent from the returned map.
   */
  async getQuotesBatch(
    exchange: string,
    tokens: string[],
  ): Promise<Map<string, { ltp: number; open: number; high: number; low: number; close: number; volume: number }>> {
    const out = new Map<string, { ltp: number; open: number; high: number; low: number; close: number; volume: number }>();
    const uniq = [...new Set(tokens)];
    if (uniq.length === 0) return out;
    try {
      const smartApi = this.authService.getSmartApi();
      const response = await smartApi.marketData({
        mode: 'FULL',
        exchangeTokens: { [exchange]: uniq },
      });
      const fetched: any[] = response?.data?.fetched ?? [];
      const wantExchange = this.normalizeExchange(exchange);
      for (const d of fetched) {
        const tok = String(d.symbolToken ?? d.symboltoken ?? '');
        const ltp = Number(d.ltp ?? 0);
        if (!tok || ltp <= 0) continue;
        const rowExchange = d.exchange ?? d.exchangeType ?? d.exch_seg ?? null;
        if (rowExchange != null && this.normalizeExchange(String(rowExchange)) !== wantExchange) {
          this.warnAmbiguousToken(tok, this.normalizeExchange(String(rowExchange)), wantExchange);
          continue;
        }
        out.set(tok, {
          ltp,
          open: Number(d.open ?? 0),
          high: Number(d.high ?? 0),
          low: Number(d.low ?? 0),
          close: Number(d.close ?? 0), // previous close in FULL mode
          volume: Number(d.tradeVolume ?? d.volume ?? 0),
        });
      }
    } catch (err) {
      this.logger.warn(
        `getQuotesBatch(${exchange}, ${uniq.length} tokens) failed: ${err instanceof Error ? err.message : err}`,
      );
    }
    return out;
  }

  /**
   * `exchange:token` → consecutive "no quote" misses and the time until which
   * the instrument is skipped. Prod 2026-10-22: expired MCX CRUDEOIL options and
   * a dead NFO contract logged "Failed to get live quote … no quote returned" at
   * ERROR every few minutes (×112 for one token in 3 h) from callers still
   * holding them. Bounded: entries go on success and the map is cleared at 5k.
   */
  private readonly deadQuotes = new Map<string, { misses: number; until: number }>();
  /** Dead-instrument lines: once per instrument per hour, at WARN. */
  private readonly deadQuoteWarn = new WarnLimiter();

  /**
   * While `exchange:token` is backed off as dead: its WS tick if one exists,
   * else throws — no broker call either way. Null when not backed off.
   */
  private skipDeadQuote(exchange: string, token: string): TickData | null {
    const d = this.deadQuotes.get(this.cacheKey(exchange, token));
    if (!d || d.until <= Date.now()) return null;
    const cached = this.wsTickCache.get(this.cacheKey(exchange, token));
    if (cached) return cached;
    const msg =
      `no quote returned for ${exchange}:${token} (${d.misses} misses in a row — expired or dead contract; ` +
      `skipped until ${new Date(d.until).toISOString()})`;
    this.deadQuoteWarn.warn(this.logger, `dead:${exchange}:${token}`, `Live quote skipped: ${msg}`);
    throw new Error(`Get live quote failed: ${msg}`);
  }

  /**
   * One more "no quote" for `exchange:token`. The first {@link DEAD_QUOTE_MISSES} − 1
   * are genuine failures (logged at ERROR by the caller); from the
   * {@link DEAD_QUOTE_MISSES}th on the instrument is skipped for
   * {@link DEAD_QUOTE_BACKOFF_MS} and logged here at WARN, at most once an hour.
   * Returns whether the miss was handled (backed off) here.
   */
  private recordQuoteMiss(exchange: string, token: string, msg: string): boolean {
    const key = this.cacheKey(exchange, token);
    if (!this.deadQuotes.has(key) && this.deadQuotes.size >= 5_000) this.deadQuotes.clear();
    const d = this.deadQuotes.get(key) ?? { misses: 0, until: 0 };
    d.misses++;
    this.deadQuotes.set(key, d);
    if (d.misses < DEAD_QUOTE_MISSES) return false;
    d.until = Date.now() + DEAD_QUOTE_BACKOFF_MS;
    this.deadQuoteWarn.warn(
      this.logger,
      `dead:${exchange}:${token}`,
      `Failed to get live quote for ${exchange}:${token}: ${msg} — ${d.misses} misses in a row, ` +
        `treating it as an expired/dead contract and skipping it for ${DEAD_QUOTE_BACKOFF_MS / 60_000} min`,
    );
    return true;
  }

  async getLiveQuote(token: string, exchange: string): Promise<TickData> {
    const skipped = this.skipDeadQuote(exchange, token);
    if (skipped) return skipped;
    // Set only for Angel's empty SUCCESS reply (an unknown token), never for a
    // failed / throttled call: only that counts towards the dead-instrument back-off.
    let unknownToken = false;
    // Try the REST quote endpoint first. It returns the freshest snapshot
    // (with proper prev-close) for any token the API key is entitled to.
    try {
      const smartApi = this.authService.getSmartApi();

      const response = await smartApi.marketData({
        mode: 'FULL',
        exchangeTokens: { [exchange]: [token] },
      });

      if (response?.data?.fetched?.length) {
        const d = response.data.fetched[0];
        this.deadQuotes.delete(this.cacheKey(exchange, token));
        return {
          token: String(d.symbolToken ?? d.symboltoken ?? token),
          symbol: d.tradingSymbol ?? d.tradingsymbol ?? '',
          ltp: Number(d.ltp ?? 0),
          open: Number(d.open ?? 0),
          high: Number(d.high ?? 0),
          low: Number(d.low ?? 0),
          close: Number(d.close ?? 0),
          volume: Number(d.tradeVolume ?? d.volume ?? 0),
          oi: d.opnInterest != null ? Number(d.opnInterest) : undefined,
          timestamp: new Date(),
        };
      }

      // REST returned no data — usually 403 for index/MCX tokens that this
      // API key isn't entitled to. Fall through to WS-cache fallback.
      const restStatus = response?.status;
      const restMessage = response?.message;
      this.logger.debug(
        `marketData REST returned no data for ${token}/${exchange} ` +
          `(status=${restStatus} message="${restMessage}") — trying WS cache`,
      );

      // Segment-qualified WS-cache lookup: a tick recorded under a DIFFERENT
      // segment (the cross-segment collision) must never be served here.
      const cached = this.wsTickCache.get(this.cacheKey(exchange, token));
      if (cached) return cached;

      // No REST data and no WS tick yet. An unknown (expired/synthetic) token
      // comes back status=true / "SUCCESS" with an empty list, so the reply's
      // message is only worth surfacing when the call itself failed.
      const reason = restStatus === false && restMessage ? ` (${restMessage})` : '';
      unknownToken = restStatus !== false;
      throw new Error(`no quote returned for ${exchange}:${token}${reason}`);
    } catch (error) {
      // Any error (network, 403, parse, etc.): try the WS cache before giving up.
      const cached = this.wsTickCache.get(this.cacheKey(exchange, token));
      if (cached) {
        return cached;
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (!(unknownToken && this.recordQuoteMiss(exchange, token, msg))) {
        this.logger.error(`Failed to get live quote for ${exchange}:${token}: ${msg}`);
      }
      throw new Error(`Get live quote failed: ${msg}`);
    }
  }

  /**
   * Fetch 5-level market depth (bids + asks) for a single token.
   *
   * Wraps Angel One `marketData({ mode: 'FULL', ... })`, which returns a
   * `depth: { buy: [...5], sell: [...5] }` block on the entry inside
   * `data.fetched[]`. Cached for 1.5s per exchange:token to absorb the
   * frontend's 2s polling cadence without hammering SmartAPI.
   *
   * Returns `null` (not throws) when:
   *   - the token isn't entitled (403) — typical for indices that have
   *     no order book anyway
   *   - the response shape is unexpected
   *   - any network / SDK error
   * The frontend renders "Depth unavailable" on null, so failure modes
   * degrade gracefully without blocking the rest of the panel.
   */
  async getMarketDepth(
    token: string,
    exchange: string,
  ): Promise<MarketDepth | null> {
    const key = `${exchange}:${token}`;
    const cached = this.depthCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    try {
      const smartApi = this.authService.getSmartApi();
      const response = await smartApi.marketData({
        mode: 'FULL',
        exchangeTokens: { [exchange]: [token] },
      });

      const node = response?.data?.fetched?.[0];
      if (!node) {
        this.logger.debug(
          `getMarketDepth: no data fetched for ${exchange}:${token} ` +
            `(status=${response?.status} message="${response?.message}")`,
        );
        return null;
      }

      // Angel One docs name the keys `buy` / `sell` and each level carries
      // `price`, `quantity`, `orders`. Some SDK versions camelCase them
      // (`bestBids` / `bestAsks`) — fall back through both shapes.
      const rawBuy: any[] =
        node.depth?.buy ??
        node.depth?.bestBids ??
        node.bestBids ??
        node.buy ??
        [];
      const rawSell: any[] =
        node.depth?.sell ??
        node.depth?.bestAsks ??
        node.bestAsks ??
        node.sell ??
        [];

      const mapLevel = (l: any): MarketDepthLevel => ({
        price: Number(l?.price ?? l?.Price ?? 0),
        qty: Number(l?.quantity ?? l?.qty ?? l?.Quantity ?? 0),
        orders: Number(l?.orders ?? l?.noOfOrders ?? l?.NoOfOrders ?? 0),
      });

      const bids = (Array.isArray(rawBuy) ? rawBuy : [])
        .slice(0, 5)
        .map(mapLevel)
        .filter((l) => l.price > 0);
      const asks = (Array.isArray(rawSell) ? rawSell : [])
        .slice(0, 5)
        .map(mapLevel)
        .filter((l) => l.price > 0);

      if (bids.length === 0 && asks.length === 0) {
        // Token returned no depth (indices, illiquid scrips). Cache the
        // empty result briefly anyway so we don't refetch on every poll.
        const empty: MarketDepth = {
          token,
          exchange,
          bids,
          asks,
          totalBidQty: 0,
          totalAskQty: 0,
          ts: Date.now(),
        };
        this.depthCache.set(key, {
          data: empty,
          expiresAt: Date.now() + AngelOneAdapterService.DEPTH_TTL_MS,
        });
        return empty;
      }

      const totalBidQty = bids.reduce((s, l) => s + l.qty, 0);
      const totalAskQty = asks.reduce((s, l) => s + l.qty, 0);

      const depth: MarketDepth = {
        token,
        exchange,
        bids,
        asks,
        totalBidQty,
        totalAskQty,
        ts: Date.now(),
      };
      this.depthCache.set(key, {
        data: depth,
        expiresAt: Date.now() + AngelOneAdapterService.DEPTH_TTL_MS,
      });
      return depth;
    } catch (err) {
      this.logger.warn(
        `getMarketDepth failed for ${exchange}:${token}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  /**
   * Fetch historical candles, auto-chunking the date range to stay within
   * Angel One's per-interval window limits (see TIMEFRAME_MAX_RANGE_DAYS).
   *
   * Angel One's getCandleData silently returns HTTP 200 + empty `data` when
   * the range exceeds the limit for the requested interval — so callers
   * who pass a wide range used to think the broker had no data when really
   * they were over the limit. This wrapper splits the range into safe
   * chunks, paces each call (350ms — Angel historical is 3 req/sec), and
   * concatenates results. Caller sees one logical fetch.
   *
   * Order of returned candles is chronological (chunks fetched oldest →
   * newest); deduplicated on timestamp in case Angel returns overlapping
   * boundary bars between consecutive chunks.
   */
  async getHistoricalData(
    token: string,
    exchange: string,
    timeframe: string,
    from: Date,
    to: Date,
    priority: HistoricalPriority = 'background',
  ): Promise<any[]> {
    // ─── TTL cache (Task B) ───────────────────────────────────────────
    // Serve repeated fetches of the same (token, exchange, timeframe)
    // within the per-timeframe TTL without re-hitting the broker. Only
    // successful, non-empty results are cached (see historicalCache docs).
    //
    // The cache applies ONLY to LIVE fetches — `to` within
    // HISTORICAL_CACHE_LIVE_WINDOW_MS of now. A backtest replay fetches
    // "as of a past timestamp" (old `to`); serving or populating the
    // recent cached entry from such a fetch would cross-contaminate live
    // scoring and backtest replay. Old-`to` fetches bypass the cache
    // entirely: fetch fresh, never store.
    //
    // A `bulk` read (deep-history backfill) additionally bypasses the cache in
    // both directions: it always hits the broker for the freshest deep window
    // rather than reuse a TTL-stale large cached array. See HistoricalPriority.
    // Include the requested [from,to] window in the key (was:
    // `${token}:${exchange}:${timeframe}`) so distinct windows of the same
    // (token, exchange, timeframe) never collide — a shorter live-scan window
    // must not be served to a caller asking for a wider one, and vice versa.
    // Round to whole seconds so byte-identical windows still share a cache
    // entry (repeated "last N bars up to now" fetches still coalesce).
    const fromKey = Math.floor(from.getTime() / 1000);
    const toKey = Math.floor(to.getTime() / 1000);
    const cacheKey = `${token}:${exchange}:${timeframe}:${fromKey}:${toKey}`;
    const isLiveFetch =
      Date.now() - to.getTime() <= HISTORICAL_CACHE_LIVE_WINDOW_MS;
    if (isLiveFetch && priority !== 'bulk') {
      const cached = this.historicalCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        // Even for a byte-identical window, a cached entry can be up to its
        // full per-timeframe TTL old (15m → 10min). That staleness is fine for
        // BACKGROUND scoring (a shared window across a ~100-token pass) but
        // FREEZES a live chart: the chart re-fetches every ~20s expecting the
        // newest completed bar and instead gets the same 10-min-old snapshot.
        // So cap the age for INTERACTIVE (chart) reads — never serve them
        // anything older than INTERACTIVE_MAX_AGE_MS; fall through to a fresh
        // fetch instead. Background reads keep the long TTL untouched.
        const maxAge =
          priority === 'interactive' ? INTERACTIVE_MAX_AGE_MS : Infinity;
        if (Date.now() - cached.cachedAt <= maxAge) {
          return cached.data;
        }
      }
    }

    // Contain a throttle at this boundary. fetchHistoricalChunk raises a
    // typed AngelThrottleError so the throttle is detectable + logged, but
    // every caller of getHistoricalData keeps the historical "[] on failure"
    // contract — no caller needs its own try/catch. The empty result is not
    // cached, so the next call self-heals; the scoring service still flags
    // dataStarved off the empty candle set.
    let result: any[];
    try {
      result = await this.getHistoricalDataUncached(
        token,
        exchange,
        timeframe,
        from,
        to,
        priority,
      );
    } catch (err) {
      if (err instanceof AngelThrottleError) {
        this.logger.warn(
          `getHistoricalData throttled for ${cacheKey} — returning [] ` +
            `(not cached): ${err.message}`,
        );
        return [];
      }
      // The shared feed account is gone in this multi-tenant deployment, so
      // this throw is "no session" far more often than a real broker error.
      // It is rethrown (as always) and every consumer swallows it differently
      // — which is exactly how the chart's S/R produced nothing for the whole
      // life of the feature without a single log line. Consumers WITH a user
      // context now pass a per-user CandleSource; the ones that reach here are
      // by definition the background ones that cannot. Name that here, once,
      // so a silent outage is greppable instead of invisible.
      if (isNotAuthenticatedError(err)) this.warnNoFeedSession(timeframe);
      throw err;
    }

    // Cache ONLY a genuine non-empty result of a LIVE fetch. An empty array
    // (data:[]) or a contained throttle must not be cached, so a transient
    // miss self-heals on the next call. A backtest replay (old `to`,
    // !isLiveFetch) must never populate the cache — its old-dated candles
    // would poison subsequent live fetches of the same key.
    //
    // A `bulk` fetch must not populate it either. `isLiveFetch` only checks
    // that `to` ≈ now, so a backfill's 120-day window (fresh `to`, LONG `from`)
    // passes that guard. Even though the key now includes [from,to] (so it would
    // not collide with a live-scan key), a bulk window is still not what live
    // consumers expect here and there is no point retaining such a large deep
    // array in the short-lived TTL cache: they
    // fetch ~6-7 days and feed recursive indicators (supertrend) whose output
    // shifts if handed ~3000 bars instead of ~150. See HistoricalPriority.
    if (isLiveFetch && result.length > 0 && priority !== 'bulk') {
      const ttl =
        HISTORICAL_CACHE_TTL_MS[timeframe] ?? HISTORICAL_CACHE_TTL_DEFAULT_MS;
      this.historicalCache.set(cacheKey, {
        data: result,
        expiresAt: Date.now() + ttl,
        cachedAt: Date.now(),
      });
    }
    return result;
  }

  /**
   * Uncached historical fetch — the original auto-chunking implementation.
   * `getHistoricalData` wraps this with the TTL cache. Kept private so all
   * callers go through the cache.
   */
  private async getHistoricalDataUncached(
    token: string,
    exchange: string,
    timeframe: string,
    from: Date,
    to: Date,
    priority: HistoricalPriority = 'background',
  ): Promise<any[]> {
    const interval = TIMEFRAME_MAP[timeframe] ?? timeframe;
    const maxDays = TIMEFRAME_MAX_RANGE_DAYS[interval] ?? 30; // conservative default if interval unknown
    const maxRangeMs = maxDays * 24 * 60 * 60 * 1000;
    const totalRangeMs = to.getTime() - from.getTime();

    // Single-shot path — range fits within Angel's limit, no chunking needed.
    // Still routed through fetchChunkWithRetry so a TRANSIENT throttle gets
    // retried with backoff. A throttle still standing after the retries is
    // re-thrown as AngelThrottleError — getHistoricalData's outer catch turns
    // that into [] (one window, nothing partial to salvage).
    if (totalRangeMs <= maxRangeMs) {
      return this.fetchChunkWithRetry(token, exchange, interval, from, to, priority);
    }

    // Multi-chunk path — slice into [maxDays]-wide windows.
    this.logger.log(
      `Auto-chunking historical fetch: token=${token} interval=${interval} ` +
      `range=${(totalRangeMs / (24 * 60 * 60 * 1000)).toFixed(1)}d > limit=${maxDays}d`,
    );

    const merged: any[] = [];
    const seenTs = new Set<number>();
    let chunkIndex = 0;
    let droppedChunks = 0;

    // Build the chunk windows oldest→newest, then fetch them NEWEST-FIRST. This
    // is the key ordering choice for a live chart: if a chunk still throttles
    // after retries we drop it (partial result), and fetching newest-first means
    // the dropped chunk is the OLDEST (far-left history) — NEVER the most-recent
    // candles the chart actually needs. (Previously we fetched oldest-first, so
    // throttling silently ate today's candles and the chart froze mid-session.)
    const windows: Array<{ start: number; end: number }> = [];
    for (let cursor = from.getTime(); cursor < to.getTime(); ) {
      const chunkEnd = Math.min(cursor + maxRangeMs, to.getTime());
      windows.push({ start: cursor, end: chunkEnd });
      cursor = chunkEnd;
    }
    windows.reverse();

    for (const { start, end } of windows) {
      // Resilient chunk fetch: fetchChunkWithRetry retries a throttled chunk
      // with backoff. If it STILL throttles after the retries, catch the
      // AngelThrottleError here and continue with an empty chunk — one throttled
      // window yields a PARTIAL set (oldest dropped first) instead of []. Genuine
      // (non-throttle) errors are NOT caught here — they propagate. Pacing is
      // handled globally by serializeHistoricalCall (350ms gap), so no per-chunk
      // sleep is needed here.
      let chunk: any[];
      try {
        chunk = await this.fetchChunkWithRetry(
          token,
          exchange,
          interval,
          new Date(start),
          new Date(end),
          priority,
        );
      } catch (err) {
        if (err instanceof AngelThrottleError) {
          droppedChunks++;
          this.logger.warn(
            `Auto-chunk: dropping throttled chunk for token=${token} ` +
              `interval=${interval} window=${this.formatDateTime(new Date(start))} ` +
              `→ ${this.formatDateTime(new Date(end))} after retries — keeping the ` +
              `other chunks (partial result, oldest-dropped-first): ${err.message}`,
          );
          chunk = [];
        } else {
          throw err;
        }
      }
      for (const c of chunk) {
        const ts = c.timestamp.getTime();
        if (!seenTs.has(ts)) {
          seenTs.add(ts);
          merged.push(c);
        }
      }
      chunkIndex++;
    }

    if (droppedChunks > 0) {
      this.logger.warn(
        `Auto-chunked fetch for token=${token} interval=${interval} returned a ` +
          `PARTIAL result: ${droppedChunks}/${chunkIndex} chunk(s) dropped to throttling.`,
      );
    }

    this.logger.log(
      `Auto-chunked fetch complete: ${chunkIndex} chunks → ${merged.length} unique candles`,
    );
    // Sort by timestamp ascending so callers can rely on chronological order.
    merged.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    return merged;
  }

  /**
   * Single-call historical fetch — direct passthrough to Angel One. Used
   * by the chunking wrapper above; do not call directly from outside the
   * adapter unless you've already validated the range is within
   * TIMEFRAME_MAX_RANGE_DAYS for the interval.
   */
  private async fetchHistoricalChunk(
    token: string,
    exchange: string,
    interval: string,
    from: Date,
    to: Date,
    priority: HistoricalPriority = 'background',
  ): Promise<any[]> {
    try {
      const smartApi = this.authService.getSmartApi();

      const fromStr = this.formatDateTime(from);
      const toStr = this.formatDateTime(to);

      this.logger.log(
        `Fetching historical data: token=${token} exchange=${exchange} interval=${interval} ${fromStr} to ${toStr}`,
      );

      const params: CandleParams = { exchange, symboltoken: token, interval, fromdate: fromStr, todate: toStr };
      let account = '';
      try {
        account = this.authService.getClientId?.() ?? '';
      } catch {
        // not logged in yet
      }
      // Shared history memory: a background request covered by a recent answer makes no broker call;
      // an interactive / live-trade one always goes to Angel.
      const response: any = await historyCache.fetch(
        account,
        params,
        priority === 'interactive' || isLiveHistorical(),
        () => this.serializeHistoricalCall<any>(() => smartApi.getCandleData(params), priority),
      );

      // Temporary diagnostic — log the raw shape so we can tell empty-array
      // (data:[]) apart from auth/throttle errors (data:null, message:"...").
      this.logger.log(
        `Historical raw: token=${token} status=${response?.status} message=${response?.message ?? '-'} errorcode=${response?.errorcode ?? '-'} dataLen=${Array.isArray(response?.data) ? response.data.length : 'n/a'}`,
      );

      // Distinguish the two "no rows" shapes:
      //   - data: []   → genuine empty window (weekend/holiday/pre-listing).
      //                  Return [] so callers see "no candles", not an error.
      //   - data: null → Angel rejected the call: throttle (3 req/sec cap
      //                  exceeded) or auth failure. This is NOT "no data" —
      //                  surface it as a typed AngelThrottleError so callers
      //                  can mark the result data-starved instead of
      //                  mistaking it for a genuine empty series.
      if (response?.data == null) {
        throw new AngelThrottleError(
          `Angel One historical fetch rejected (data:null) for token=${token} ` +
            `interval=${interval}: ${response?.message ?? 'no message'} ` +
            `(errorcode=${response?.errorcode ?? '-'})`,
        );
      }
      if (!Array.isArray(response.data)) {
        return [];
      }

      // SmartAPI returns candles as arrays: [timestamp, open, high, low, close, volume]
      return (response.data as any[]).map((candle: any[]) => ({
        timestamp: new Date(candle[0]),
        open: Number(candle[1]),
        high: Number(candle[2]),
        low: Number(candle[3]),
        close: Number(candle[4]),
        volume: Number(candle[5]),
      }));
    } catch (error) {
      // Re-throw a throttle error AS-IS so its `AngelThrottleError` type and
      // `name` survive — callers depend on that marker to tell throttle
      // apart from a generic fetch failure. Wrapping it in a plain Error
      // (as below) would erase the distinction.
      if (error instanceof AngelThrottleError) {
        this.logger.warn(`Historical fetch throttled: ${error.message}`);
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to fetch historical data: ${msg}`);
      throw new Error(`Get historical data failed: ${msg}`);
    }
  }

  /**
   * Throttle-resilient wrapper around `fetchHistoricalChunk`.
   *
   * Calls `fetchHistoricalChunk`; on an `AngelThrottleError` it retries with
   * backoff per `HISTORICAL_THROTTLE_RETRY_DELAYS_MS` (≈1s then ≈2s). A
   * throttle still standing after the final retry is re-thrown as
   * `AngelThrottleError` for the caller to handle:
   *   - the multi-chunk loop catches it, drops just that chunk, and keeps
   *     the rest (PARTIAL result instead of all-or-nothing);
   *   - the single-shot path lets it propagate to `getHistoricalData`'s
   *     outer catch, which returns [].
   *
   * A NON-throttle error (network failure, parse error, …) is a genuine
   * fault, not a transient rate-limit — it is re-thrown immediately and
   * never retried.
   */
  private async fetchChunkWithRetry(
    token: string,
    exchange: string,
    interval: string,
    from: Date,
    to: Date,
    priority: HistoricalPriority = 'background',
  ): Promise<any[]> {
    // attempt 0 = initial call; attempts 1..N = retries (one per backoff entry).
    const maxRetries = HISTORICAL_THROTTLE_RETRY_DELAYS_MS.length;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.fetchHistoricalChunk(token, exchange, interval, from, to, priority);
      } catch (err) {
        // Only throttles are transient — retry those. Anything else is a
        // genuine error: rethrow at once, do not retry.
        if (!(err instanceof AngelThrottleError)) {
          throw err;
        }
        if (attempt >= maxRetries) {
          // Retries exhausted — surface the throttle for the caller to handle.
          throw err;
        }
        const delayMs = HISTORICAL_THROTTLE_RETRY_DELAYS_MS[attempt];
        this.logger.warn(
          `Historical chunk throttled (token=${token} interval=${interval} ` +
            `${this.formatDateTime(from)} → ${this.formatDateTime(to)}) — ` +
            `retry ${attempt + 1}/${maxRetries} in ${delayMs}ms`,
        );
        await this.sleep(delayMs);
      }
    }
  }

  async searchInstruments(query: string, exchange = 'NFO'): Promise<any[]> {
    try {
      const smartApi = this.authService.getSmartApi();

      // SmartAPI searchScrip returns data.data directly (already extracted by SDK).
      // The SDK console.logs EVERY match (thousands of lines for "GOLDM" on MCX): prod
      // 2026-10-19 had 91 % of all log lines from it, so real logs rotated out within
      // minutes. Silenced for this call only; our logging goes through Nest's logger.
      const result: any = await withQuietConsole<any>(() =>
        smartApi.searchScrip({
          exchange,
          searchscrip: query,
        }),
      );

      // The SDK may return the array directly, or wrapped in { data: [...] }
      if (Array.isArray(result)) return result;
      if (result?.data && Array.isArray(result.data)) return result.data;
      return [];
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`Instrument search failed for "${query}" on ${exchange}: ${msg}`);
      return [];
    }
  }

  // ─────────────────────────────────────────────────────
  // Market data — WebSocket
  // ─────────────────────────────────────────────────────

  subscribeToFeed(tokens: string[], callback: FeedCallback): void {
    // Register the callback for tick events
    this.wsService.on('tick', callback);

    // Separate tokens by exchange — each exchange needs its own exchangeType
    // on the Angel One WebSocket or subscriptions are silently dropped.
    const mcxTokens = new Set<string>();
    for (const c of Object.values(COMMODITIES)) {
      if (c.token && c.token !== '0') mcxTokens.add(c.token);
    }

    const nseTokenList: string[] = [];
    const bseTokenList: string[] = [];
    const mcxTokenList: string[] = [];
    for (const t of tokens) {
      if (mcxTokens.has(t)) mcxTokenList.push(t);
      else if (BSE_TOKENS.has(t)) bseTokenList.push(t);
      else nseTokenList.push(t);
    }

    // Record each token's segment so incoming WS ticks (which arrive without
    // an exchange field) are cached under the correct composite key and a
    // reused token across segments is flagged.
    for (const t of nseTokenList) this.registerTokenExchange(t, 'NSE');
    for (const t of bseTokenList) this.registerTokenExchange(t, 'BSE');
    for (const t of mcxTokenList) this.registerTokenExchange(t, 'MCX');

    // Subscribe NSE tokens
    if (nseTokenList.length > 0) {
      this.wsService
        .subscribe(nseTokenList, WsFeedMode.SNAP_QUOTE, ExchangeType.NSE_CM)
        .catch((error) => {
          this.logger.error(
            `NSE feed subscription failed: ${error instanceof Error ? error.message : error}`,
          );
        });
    }

    // Subscribe BSE tokens (SENSEX etc.)
    if (bseTokenList.length > 0) {
      this.wsService
        .subscribe(bseTokenList, WsFeedMode.SNAP_QUOTE, ExchangeType.BSE_CM)
        .catch((error) => {
          this.logger.error(
            `BSE feed subscription failed: ${error instanceof Error ? error.message : error}`,
          );
        });
    }

    // Subscribe MCX tokens
    if (mcxTokenList.length > 0) {
      this.wsService
        .subscribe(mcxTokenList, WsFeedMode.SNAP_QUOTE, ExchangeType.MCX_FO)
        .catch((error) => {
          this.logger.error(
            `MCX feed subscription failed: ${error instanceof Error ? error.message : error}`,
          );
        });
    }
  }

  unsubscribeFromFeed(tokens: string[]): void {
    this.wsService.unsubscribe(tokens).catch((error) => {
      this.logger.error(
        `Feed unsubscription failed: ${error instanceof Error ? error.message : error}`,
      );
    });
  }

  /**
   * Single-token subscription with explicit exchange. Maps a string
   * exchange code (NSE / BSE / MCX / NFO) to the Angel One ExchangeType
   * enum, then registers the WS feed. Used by the chart's ad-hoc
   * "viewing" subscription path.
   */
  async subscribeAdHoc(token: string, exchange: string): Promise<void> {
    const exType = this.mapExchangeToWsType(exchange);
    if (!exType) {
      this.logger.warn(`subscribeAdHoc: unknown exchange "${exchange}" — skipping`);
      return;
    }
    // Record the explicit segment so this token's WS ticks cache correctly.
    this.registerTokenExchange(token, exchange);
    try {
      await this.wsService.subscribe([token], WsFeedMode.SNAP_QUOTE, exType);
    } catch (error) {
      this.logger.error(
        `Ad-hoc feed subscription failed for ${token}/${exchange}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  private mapExchangeToWsType(exchange: string): ExchangeType | null {
    switch (exchange.toUpperCase()) {
      case 'NSE': return ExchangeType.NSE_CM;
      case 'BSE': return ExchangeType.BSE_CM;
      case 'MCX': return ExchangeType.MCX_FO;
      case 'NFO': return ExchangeType.NSE_FO;
      case 'BFO': return ExchangeType.BSE_FO;
      default: return null;
    }
  }

  // ─────────────────────────────────────────────────────
  // Instrument master (OpenAPI ScripMaster)
  // ─────────────────────────────────────────────────────

  /**
   * Download the full Angel One instrument master list from the public CDN.
   * Returns raw records for the requested exchange/segment.
   *
   * The file at this URL is a JSON array of objects like:
   * { token, symbol, name, expiry, strike, lotsize, instrumenttype,
   *   exch_seg, tick_size, ... }
   *
   * instrumenttype for options: "OPTIDX" (index options) or "OPTSTK" (stock options)
   * exch_seg: "NFO" for F&O segment
   */
  /** In-memory cache for the public ScripMaster (~200k rows). Reused by
   * fetchInstrumentMaster() and searchInMaster(); refreshed lazily. */
  private masterCache: any[] | null = null;
  private masterCacheLoadedAt: number = 0;
  private static readonly MASTER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
  private masterCacheLoading: Promise<any[]> | null = null;

  /**
   * The exchange segments this platform actually trades or resolves against.
   *
   * EVERYTHING ELSE IS DROPPED BEFORE THE CACHE IS RETAINED, and that is a
   * memory decision with a production incident behind it. Angel's scrip master
   * is 34.6 MB of JSON and 155,093 rows; parsed and held it costs ~32 MB of heap
   * for the full 24-hour TTL, and downloading plus parsing it peaks far higher
   * because the response body, the decoded string and the parsed array are all
   * live at once (measured: 143 MB RSS in an otherwise empty process).
   *
   * On Render's 512 MB container, on top of a running Nest app, Prisma, the
   * socket feed and the level books, that is what "exhausted its memory limit"
   * was. The container OOMed, restarted, ran the boot refresh again, and OOMed
   * again — a loop, which is why the service kept coming back with a two-figure
   * uptime.
   *
   * More than HALF the file is segments nothing here has ever read: BFO 41,048,
   * NCO 28,129, CDS 9,896, NCDEX 1,579 — 80,652 of 155,093 rows. They were
   * retained purely because the cache was assigned before anything was filtered.
   * Keeping the four we use costs ~15 MB instead of ~32 MB and, more
   * importantly, halves the live set during the refresh that follows.
   *
   * If a segment is ever traded here, add it — the failure mode is a symbol that
   * will not resolve, which is loud, not a wrong price, which is not.
   */
  private static readonly MASTER_SEGMENTS = new Set([...MASTER_FULL_SEGMENTS, 'BFO(SENSEX/BANKEX ≤70d)']);

  private async ensureMasterCache(): Promise<any[]> {
    const fresh =
      this.masterCache &&
      Date.now() - this.masterCacheLoadedAt < AngelOneAdapterService.MASTER_CACHE_TTL_MS;
    if (fresh) return this.masterCache!;
    if (this.masterCacheLoading) return this.masterCacheLoading;

    this.masterCacheLoading = (async () => {
      const url =
        'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json';
      this.logger.log('Downloading instrument master from Angel One CDN');
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) {
        throw new Error(`Failed to download instrument master: HTTP ${response.status}`);
      }
      let all: any[] | null = await response.json();
      const total = all!.length;
      // Filtered into a NEW array, then the full one is dropped on the spot so
      // the parse peak is transient rather than the resting cost. `all = null`
      // is not decoration: without it the whole 155k-row array stays reachable
      // from this closure's scope for as long as the promise is retained.
      // Plus BFO, bounded to the SENSEX/BANKEX index F&O within 70 days (keepMasterRow): Telegram
      // signals trade them; the rest of BFO (~41k rows) is still dropped.
      const today = new Date();
      const kept = all!.filter((i: any) => keepMasterRow(i, today));
      all = null;
      this.logger.log(
        `Downloaded ${total} instruments from Angel One; retained ${kept.length} across ` +
          `${[...AngelOneAdapterService.MASTER_SEGMENTS].join('/')} and dropped ` +
          `${total - kept.length} in unused segments`,
      );
      this.masterCache = kept;
      this.masterCacheLoadedAt = Date.now();
      return kept;
    })();

    try {
      return await this.masterCacheLoading;
    } finally {
      this.masterCacheLoading = null;
    }
  }

  async fetchInstrumentMaster(exchange: string = 'NFO'): Promise<any[]> {
    const all = await this.ensureMasterCache();
    const filtered = all.filter((i: any) => i.exch_seg === exchange);
    this.logger.log(`Filtered to ${filtered.length} instruments for ${exchange}`);
    return filtered;
  }

  /**
   * Public accessor for the full in-memory ScripMaster (all exchanges/segments).
   * Downloads it on first use and reuses the 24h cache thereafter. Used by
   * InstrumentMasterRefreshCron to reconcile the local instruments allowlist
   * with the broker's listed universe. Returns the raw Angel One rows.
   */
  /** `fresh`: drop the cached master and download it again (a listing-day symbol added after the morning load). */
  async getInstrumentMaster(opts: { fresh?: boolean } = {}): Promise<any[]> {
    if (opts.fresh && !this.masterCacheLoading) this.masterCacheLoadedAt = 0;
    return this.ensureMasterCache();
  }

  /**
   * Resolve a bare trading symbol (e.g. "NEOGEN") to its Angel One token by an
   * exact match against the full in-memory scrip master — the WHOLE listed
   * universe, not the hand-seeded local `instruments` table.
   *
   * This is what lets a Chartink alert for any listed symbol become a trade: the
   * DB table only ever held a handful of stocks, so everything else rejected as
   * "symbol not in local DB". The master already carries every symbol; this just
   * consults it. Matching (series priority, exactness, exchange scoping) lives in
   * the pure {@link matchSymbolToken}. Returns null only for a genuinely unlisted
   * / mistyped symbol.
   */
  async resolveSymbolToken(
    symbol: string,
    exchange = 'NSE',
  ): Promise<{ token: string; tradingSymbol: string } | null> {
    const master = await this.fetchInstrumentMaster(exchange);
    return matchSymbolToken(master, symbol, exchange);
  }

  /**
   * Resolve company-name searches via Yahoo Finance. Angel One's master
   * carries only trading symbols (the `name` field for NSE-EQ rows is
   * just the symbol again), so a user typing "Varun Beverages" finds
   * nothing locally. Yahoo's free search API maps the company name to
   * a ticker like VBL.NS, which we then look up in the master.
   *
   * Returns an array of trading-symbol prefixes (no exchange suffix)
   * that the caller can use to filter the master cache.
   */
  private async resolveNameToSymbols(query: string): Promise<Array<{ symbol: string; exchange: 'NSE' | 'BSE' }>> {
    const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=10&newsCount=0`;
    try {
      const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!resp.ok) return [];
      const data = (await resp.json()) as { quotes?: Array<{ symbol?: string }> };
      const out: Array<{ symbol: string; exchange: 'NSE' | 'BSE' }> = [];
      for (const q of data.quotes ?? []) {
        const yahooSym = q.symbol ?? '';
        if (yahooSym.endsWith('.NS')) {
          out.push({ symbol: yahooSym.slice(0, -3), exchange: 'NSE' });
        } else if (yahooSym.endsWith('.BO')) {
          out.push({ symbol: yahooSym.slice(0, -3), exchange: 'BSE' });
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * Search the cached ScripMaster by symbol OR company name. Combines
   * three matchers:
   * 1. Direct symbol match in the master (cash-equity NSE/BSE).
   * 2. Yahoo-resolved name → symbol → master lookup (covers "Varun
   *    Beverages" → VBL → token 18921).
   *
   * Filters to EQ on NSE/BSE by default; F&O contracts would swamp.
   */
  async searchInMaster(
    query: string,
    options: { exchanges?: string[]; limit?: number } = {},
  ): Promise<any[]> {
    const exchanges = options.exchanges ?? ['NSE', 'BSE'];
    const limit = options.limit ?? 25;
    const q = query.trim().toUpperCase();
    if (q.length < 2) return [];

    const all = await this.ensureMasterCache();
    const isEqRow = (inst: any): boolean => {
      const sym = String(inst.symbol ?? '').toUpperCase();
      return inst.exch_seg === 'NSE' ? sym.endsWith('-EQ') : inst.exch_seg === 'BSE';
    };

    // Collect the eligible EQ rows for the requested exchanges, then RANK by
    // relevance (exact > symbol-prefix > substring > name > fuzzy subsequence)
    // instead of returning them in arrival order — so typing a few letters puts
    // the obvious pick first, the Angel-One feel.
    const eligible = all.filter(
      (inst: any) => exchanges.includes(inst.exch_seg) && isEqRow(inst),
    );
    const matches: any[] = rankSymbolMatches(query, eligible, limit);
    const seen = new Set<string>(matches.map((m) => String(m.token ?? '')));

    // If we have headroom, ask Yahoo to map the query to tickers and
    // pull the matching master rows. Skips when query is short or
    // already produced enough matches.
    if (matches.length < limit && q.length >= 3) {
      const resolved = await this.resolveNameToSymbols(query);
      for (const r of resolved) {
        if (!exchanges.includes(r.exchange)) continue;
        const wanted = r.exchange === 'NSE' ? `${r.symbol}-EQ` : r.symbol;
        const wantedUpper = wanted.toUpperCase();
        for (const inst of all) {
          if (inst.exch_seg !== r.exchange) continue;
          if (!isEqRow(inst)) continue;
          if (String(inst.symbol ?? '').toUpperCase() !== wantedUpper) continue;
          const tk = String(inst.token ?? '');
          if (seen.has(tk)) break;
          matches.push(inst);
          seen.add(tk);
          break;
        }
        if (matches.length >= limit) break;
      }
    }

    return matches;
  }

  /**
   * Get option contracts for a specific underlying from the Angel One master list.
   * Filters by underlying name and returns option-specific fields.
   */
  async getOptionContracts(
    underlying: string,
    instrumentMaster?: any[],
  ): Promise<
    Array<{
      token: string;
      symbol: string;
      name: string;
      exchange: string;
      expiry: Date;
      strike: number;
      optionType: 'CE' | 'PE';
      lotSize: number;
    }>
  > {
    const upperUnderlyingRaw = underlying.toUpperCase();
    const isIndex = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY'].includes(
      upperUnderlyingRaw,
    );
    const isMcxCommodity = ['CRUDEOIL', 'COPPER', 'GOLD', 'SILVER', 'NATURALGAS'].includes(
      upperUnderlyingRaw,
    );

    // MCX commodity options live on the MCX segment (exch_seg='MCX') and use
    // instrumenttype 'OPTFUT' because they're options-on-futures, not
    // options-on-index/stock. NFO uses OPTIDX/OPTSTK.
    const masterExchange = isMcxCommodity ? 'MCX' : 'NFO';
    const master =
      instrumentMaster ?? (await this.fetchInstrumentMaster(masterExchange));

    // Angel One uses "OPTIDX" for index options, "OPTSTK" for stock options,
    // and "OPTFUT" for options on MCX futures (CRUDEOIL, COPPER, etc).
    const instrumentTypes = isMcxCommodity
      ? ['OPTFUT']
      : isIndex
      ? ['OPTIDX']
      : ['OPTSTK'];

    const upperUnderlying = upperUnderlyingRaw;

    const options = master
      .filter((i: any) => {
        if (!instrumentTypes.includes(i.instrumenttype)) return false;
        // The "name" field in the master contains the underlying name
        // e.g., "NIFTY", "BANKNIFTY"
        if ((i.name ?? '').toUpperCase() !== upperUnderlying) return false;
        // Must have strike and expiry
        if (!i.strike || !i.expiry) return false;
        return true;
      })
      .map((i: any) => {
        // Parse expiry: format is "DDMMMYYYY" e.g., "27MAR2026"
        // or sometimes "27Mar2026"
        const expiryStr = String(i.expiry).trim();
        let expiry: Date;
        try {
          expiry = new Date(expiryStr);
          if (isNaN(expiry.getTime())) {
            // Try manual parsing: DDMMMYYYY
            const months: Record<string, number> = {
              JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
              JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
            };
            const day = parseInt(expiryStr.substring(0, 2));
            const mon = months[expiryStr.substring(2, 5).toUpperCase()];
            const year = parseInt(expiryStr.substring(5));
            expiry = new Date(year, mon, day);
          }
        } catch {
          expiry = new Date(expiryStr);
        }

        // Strike in the master is a string like "22500.000000" or "22500"
        const strike = parseFloat(String(i.strike));

        // Determine option type from the symbol suffix
        // Symbols end with CE or PE, e.g., "NIFTY27MAR2622500CE"
        const sym = String(i.symbol).toUpperCase();
        const optionType = sym.endsWith('PE') ? 'PE' : 'CE';

        return {
          token: String(i.token),
          symbol: String(i.symbol),
          name: String(i.name ?? underlying),
          // Preserve the master's segment string so downstream live-quote
          // calls route MCX options to MCX and NFO options to NFO.
          exchange: String(i.exch_seg ?? masterExchange),
          expiry,
          strike,
          optionType: optionType as 'CE' | 'PE',
          lotSize: parseInt(String(i.lotsize ?? '1')) || 1,
        };
      })
      .filter((o: { expiry: Date }) => {
        if (isNaN(o.expiry.getTime())) return false;
        // Keep contracts whose expiry day is today or later. Comparing to
        // `new Date()` (now) drops same-day expiries after midnight, hiding
        // 0-DTE options from consumers — which breaks live-quote lookups for
        // any trade placed on its expiry day.
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        return o.expiry >= startOfToday;
      });

    this.logger.log(
      `Found ${options.length} active option contracts for ${underlying}`,
    );

    return options;
  }

  // ─────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────

  /**
   * Format a Date to the string format expected by Angel One: "YYYY-MM-DD HH:mm"
   */
  /**
   * Serialize a historical SmartAPI call so AT MOST one is in-flight at a
   * time AND a minimum gap is enforced between consecutive calls (across
   * all callers). Prevents Angel One's 3 req/sec hard cap from silently
   * dropping bursts (e.g. scoring's 8-10 calls in succession).
   */
  private serializeHistoricalCall<T>(
    fn: () => Promise<T>,
    priority: HistoricalPriority = 'background',
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const task: HistoricalTask = {
        caller: historyCaller(),
        live: priority === 'interactive' || isLiveHistorical(),
        fn: fn as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      if (priority === 'interactive') this.interactiveQ.push(task);
      else this.backgroundQ.push(task);
      void this.drainHistoricalQueue();
    });
  }

  /**
   * Single-consumer drain loop for the two historical lanes. Runs one task at a
   * time, interactive lane first, applying the 350ms global rate gate before each
   * run (so chart/quote requests jump ahead of background batch work without ever
   * exceeding Angel's 3 req/sec cap). A throwing fn rejects only its own caller —
   * the loop catches and moves on so one failure never blocks the queue.
   */
  private async drainHistoricalQueue(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      // Interactive ALWAYS first; only fall to background when interactive is
      // empty. Re-checked every iteration so an interactive task arriving
      // mid-drain still jumps ahead of queued background tasks.
      let task: HistoricalTask | undefined;
      while ((task = this.interactiveQ.shift() ?? this.backgroundQ.shift())) {
        const elapsed = Date.now() - this.lastHistoricalCallAt;
        const wait = Math.max(0, HISTORICAL_MIN_GAP_MS - elapsed);
        if (wait > 0) await this.sleep(wait);
        let account = '';
        try {
          account = this.authService.getClientId?.() ?? '';
        } catch {
          // not logged in yet: booked under 'unknown'
        }
        let send = true;
        try {
          // The same budget as the owner's feed session: this adapter logs in with that same account.
          // false = a background call the budget shed: answered like Angel's refusal, no broker call.
          send = await historyBudget.acquire(account, { live: task.live, caller: task.caller });
        } catch {
          // never strand the queue
        }
        if (!send) {
          task.resolve(SHED_HISTORY_RESPONSE);
          continue;
        }
        this.lastHistoricalCallAt = Date.now();
        try {
          const r = await task.fn();
          historyBudget.outcome(account, task.caller, isThrottledHistoryResponse(r));
          task.resolve(r);
        } catch (e) {
          task.reject(e);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  /**
   * Promise-based delay. The single sleep primitive used by the historical
   * pacing (inter-call gap + chunk pacer) and the throttle retry backoff.
   * Centralised so unit tests can stub it to resolve instantly instead of
   * waiting out real 1-2s backoff delays.
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Format a Date as an Angel-One historical "YYYY-MM-DD HH:mm" string in
   * IST — Angel's getCandleData interprets fromdate/todate as IST wall-clock.
   *
   * CRITICAL: this MUST NOT use the local getHours()/getDate() etc. The API
   * runs on Render in UTC, so local-time formatting sent Angel a `todate`
   * 5:30h too early → the live edge always came back ~5.5h stale (e.g. at
   * 20:22 IST the chart stopped at 14:45). We add the fixed IST offset (no
   * DST in India) to the absolute instant and read UTC parts, which yields
   * IST wall-clock on any server timezone.
   */
  private static readonly IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  private formatDateTime(date: Date): string {
    const ist = new Date(date.getTime() + AngelOneAdapterService.IST_OFFSET_MS);
    const y = ist.getUTCFullYear();
    const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
    const d = String(ist.getUTCDate()).padStart(2, '0');
    const hh = String(ist.getUTCHours()).padStart(2, '0');
    const mm = String(ist.getUTCMinutes()).padStart(2, '0');
    return `${y}-${m}-${d} ${hh}:${mm}`;
  }
}
