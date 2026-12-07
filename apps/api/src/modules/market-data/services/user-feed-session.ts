import { isLiveHistorical } from '../../../common/utils/historical-priority';
import { Logger } from '@nestjs/common';
import { generateTOTP } from '../utils/angel-one-totp';
import { withAngelLogin } from './angel-login-gate';
import type { TickData } from '../../../common/interfaces/broker-adapter.interface';
import type { DecryptedBrokerCredentials } from '../../credential-vault/execution/credential-decryptor';
import type {
  FeedState,
  SessionStreamAuth,
  StateListener,
  TickListener,
  TokenRef,
  UserFeedSessionLike,
  WarmRestClient,
} from './user-feed.types';
import {
  AGGREGATED_MIN_LOOKBACK_DAYS,
  AGGREGATED_TIMEFRAMES,
  TIMEFRAME_MAP,
  TIMEFRAME_MAX_RANGE_DAYS,
  aggregateCandles,
  buildChunkWindows,
  formatAngelDateTime,
  mapCandleRows,
  mapFullQuote,
  type Candle,
} from './user-historical.util';
import { mapOiRows, type OiPoint } from './oi-data.util';
import { groupTokensByExchange, mapFullQuotes } from './user-quotes.util';
import { greekExpiry, mapOptionGreeks } from './user-option-greeks.util';
import type { OptionGreekRow } from '../../market-hub/chain/chain.types';
import { describeUnfetched } from '../utils/quote-from-candles';
import { depthFromSnapQuote } from '../utils/depth-levels';
import { HISTORICAL_MIN_GAP_MS, fetchChunksResilient, rowsOrThrottle, throwForMissingData } from './angel-throttle';
import { historyBudget, historyCaller, isThrottledHistoryResponse, SHED_HISTORY_RESPONSE } from './angel-history-budget';
import { historyCache, type CandleParams } from './angel-history-cache';
import { OrderPriorityGate } from './order-priority-gate';

/**
 * Angel One WebSocket feed mode. Mirrors `WsFeedMode` in
 * `angel-one-websocket.service.ts` — SNAP_QUOTE (3) includes OI. Redeclared
 * locally so this per-user session does not import (and instantiate the module
 * graph of) the shared singleton service.
 */
const enum WsFeedMode {
  SNAP_QUOTE = 3,
}

/**
 * Angel One WebSocket exchange-type codes. Mirrors `ExchangeType` in
 * `angel-one-websocket.service.ts:21-29`.
 */
const enum ExchangeType {
  NSE_CM = 1,
  NSE_FO = 2,
  BSE_CM = 3,
  BSE_FO = 4,
  MCX_FO = 5,
}

/** WebSocketV2 `exchange_type` → the REST exchange name used everywhere else. */
const EXCHANGE_NAME_BY_TYPE: Record<number, string> = {
  1: 'NSE',
  2: 'NFO',
  3: 'BSE',
  4: 'BFO',
  5: 'MCX',
};

/** Tokens collide across exchanges; every local map keys on both. */
function tokenKey(t: TokenRef): string {
  return `${t.exchange.toUpperCase()}:${t.token}`;
}

/** Reconnect settings (capped exponential backoff), mirroring the singleton. */
const MAX_RECONNECT_RETRIES = 5;
const INITIAL_RECONNECT_DELAY_MS = 1000;

/** Angel One WebSocket sends prices in paise. */
const PAISE_DIVISOR = 100;

/**
 * How long a getCandleData/getOIData call may WAIT in the session's pacing queue before it is dropped.
 * Live (a real open position's sentinel work): its packet build runs under the 300 s judge limit, so 120 s
 * still leaves room to use the answer. Background (charts, paper, research, backfills): 60 s; nothing
 * waiting longer than that is still being waited for.
 */
export const HISTORICAL_LIVE_MAX_WAIT_MS = 120_000;
export const HISTORICAL_BACKGROUND_MAX_WAIT_MS = 60_000;
/** Queue depth that counts as a backlog worth a log line (≈7 s of drain at 2.85/s). */
const HISTORICAL_QUEUE_LOG_DEPTH = 20;

/** A queued history call was dropped because it waited past its deadline; it never reached the broker. */
export class HistoricalQueueTimeout extends Error {
  constructor(waitedMs: number) {
    super(`Angel history call dropped: waited ${Math.round(waitedMs / 1000)} s in the session queue (backlog) — not sent`);
    this.name = 'HistoricalQueueTimeout';
  }
}

interface QueuedHistorical {
  /** true = send the call; false = the budget shed this background call (do not send). */
  release: (send: boolean) => void;
  reject: (err: Error) => void;
  queuedAt: number;
  maxWaitMs: number;
  /** For the account-wide history budget: a live-trade call, and who asked. */
  live: boolean;
  caller: string;
}

/** The live login's tokens an order client is built with. Secrets: never log, never persist. */
export interface OrderClientAuth {
  accessToken: string;
  refreshToken: string | null;
  clientCode: string;
}

/**
 * Constructor deps — all injectable so tests can supply fakes. The module
 * (Task 6) wires `withDecryptedCreds` to
 * `CredentialDecryptor.withDecryptedCredentials(userId, { reason: 'FEED' }, cb)`.
 */
export interface UserFeedSessionDeps {
  withDecryptedCreds: <T>(
    userId: string,
    cb: (creds: DecryptedBrokerCredentials) => Promise<T>,
  ) => Promise<T>;
  smartApiFactory: (apiKey: string) => {
    generateSession: Function;
    logout: Function;
    getCandleData: Function;
    /** historical/v1/getOIData; optional so fakes without it still type-check. */
    getOIData?: Function;
    marketData: Function;
    optionGreek: Function;
  };
  /**
   * Builds the ORDER client: a second SmartAPI client handed this login's tokens
   * (never a login of its own — a second login would kill this session's feed), with
   * its own axios instance and a longer timeout than the data client. Optional: no
   * factory (or a factory that throws) ⇒ orders use the data client, as before.
   */
  orderSmartApiFactory?: (apiKey: string, auth: OrderClientAuth) => unknown;
  wsFactory: (opts: {
    jwttoken: string;
    clientcode: string;
    feedtype: string;
    apikey: string;
  }) => any;
}

/**
 * One Angel One `WebSocketV2` per user.
 *
 * This class owns its OWN socket built from the injected `wsFactory` — it does
 * NOT reuse the singleton `AngelOneWebSocketService` (which is bound to the
 * shared feed auth). Per-user tokens are obtained via a scoped vault lease:
 * inside `withDecryptedCreds`, we `generateTOTP(totpSecret)` + `generateSession`
 * and read the session's `jwtToken`/`feedToken`. Plaintext creds/tokens are
 * never logged and never persisted beyond what the socket needs.
 */
export class UserFeedSession implements UserFeedSessionLike {
  private readonly logger = new Logger(UserFeedSession.name);

  private ws: any = null;
  private smartApi: {
    generateSession: Function;
    logout: Function;
    getCandleData: Function;
    getOIData?: Function;
    marketData: Function;
    optionGreek: Function;
  } | null = null;
  /** Same login as `smartApi`, own axios instance + longer timeout (see deps.orderSmartApiFactory). */
  private orderApi: unknown = null;
  /** While an order call holds it, this session's data reads (quotes, greeks, candles, OI) wait. */
  private readonly orderPriority = new OrderPriorityGate();
  /** Client code — kept for logout() on dispose; not a secret credential. */
  private clientId: string | null = null;
  /**
   * The current login's tokens, for Angel's order-update stream (which must
   * ride this login, not a second one). The api key is already held by the
   * SmartAPI client and the feed socket for the session's life; this keeps no
   * more than they do. Null whenever {@link restReady} is false.
   */
  private auth: SessionStreamAuth | null = null;

  private connected = false;
  /** True only between a successful generateSession and the next connect attempt / dispose. */
  private restReady = false;
  private disposed = false;
  private state: FeedState = 'connecting';

  /** Session-wide pacing for getCandleData (see paceHistorical). */
  private readonly historicalLive: QueuedHistorical[] = [];
  private readonly historicalNormal: QueuedHistorical[] = [];
  private historicalPumping = false;
  private lastHistoricalAt = 0;
  /** Queue-health log (one line a minute at most, only when there is a backlog or drops). */
  private historicalDropped = 0;
  private lastQueueLogAt = 0;

  /** Shared login/connect promise so concurrent ensureConnected() share ONE login. */
  private connectPromise: Promise<void> | null = null;

  /** Tokens the caller wants live, keyed by token string (for resubscribe). */
  private readonly activeTokens = new Map<string, TokenRef>();

  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly tickListeners: TickListener[] = [];
  private readonly stateListeners: StateListener[] = [];

  constructor(
    private readonly userId: string,
    private readonly deps: UserFeedSessionDeps,
  ) {}

  // ──────────────────────────────────────────────
  // Public surface (UserFeedSessionLike)
  // ──────────────────────────────────────────────

  /**
   * Idempotent connect: concurrent calls share one login + one socket. Once
   * live, returns immediately.
   */
  async ensureConnected(): Promise<void> {
    return this.ensureConnectedInternal(false);
  }

  /**
   * Shared connect guard used by BOTH the public `ensureConnected()` and the
   * reconnect timer. Concurrent callers share ONE `connectPromise` (one login,
   * one socket). `isReconnect` flows into `doConnect` so the reconnect path
   * keeps the `'reconnecting'` state (no intervening `'connecting'`) — the
   * client only gap-fills on a `reconnecting → live` transition. Routing the
   * reconnect through this same promise means a `subscribe()` → `ensureConnected()`
   * arriving in the reconnect window joins the in-flight login instead of
   * starting a SECOND `generateSession`.
   */
  private ensureConnectedInternal(isReconnect: boolean): Promise<void> {
    if (this.disposed) throw new Error('UserFeedSession is disposed');
    if (this.connected) return Promise.resolve();
    if (!this.connectPromise) {
      this.connectPromise = this.doConnect(isReconnect).catch((err) => {
        // Allow a later ensureConnected() / reconnect to retry a failed login.
        this.connectPromise = null;
        throw err;
      });
    }
    return this.connectPromise;
  }

  async subscribe(tokens: TokenRef[]): Promise<void> {
    if (this.disposed) throw new Error('UserFeedSession is disposed');
    await this.ensureConnected();

    const fresh = tokens.filter((t) => !this.activeTokens.has(tokenKey(t)));
    if (fresh.length === 0) return;

    this.issueFetch(fresh, 1); // action 1 = subscribe
    for (const t of fresh) this.activeTokens.set(tokenKey(t), t);
  }

  async unsubscribe(tokens: TokenRef[]): Promise<void> {
    const existing = tokens.filter((t) => this.activeTokens.has(tokenKey(t)));
    if (existing.length === 0) return;

    // Best-effort while connected; always drop from local tracking.
    if (this.connected && this.ws) {
      this.issueFetch(existing, 0); // action 0 = unsubscribe
    }
    for (const t of existing) this.activeTokens.delete(tokenKey(t));
  }

  /**
   * Ops-manager resubscribe repair (2026-11-29): re-send ONE active token's frames — unsubscribe then subscribe,
   * same mode / exchange — WITHOUT touching activeTokens, so a socket that drops at any point still has the token
   * for the reconnect restore. Not connected → nothing sent ('NOT_CONNECTED'; the restore re-sends on reconnect).
   */
  resend(ref: TokenRef): 'RESENT' | 'NOT_CONNECTED' | 'NOT_ACTIVE' {
    const t = this.activeTokens.get(tokenKey(ref));
    if (!t) return 'NOT_ACTIVE';
    if (!this.connected || !this.ws) return 'NOT_CONNECTED';
    this.issueFetch([t], 0);
    if (!this.connected || !this.ws) return 'NOT_CONNECTED';
    this.issueFetch([t], 1);
    return 'RESENT';
  }

  activeTokenCount(): number {
    return this.activeTokens.size;
  }

  /**
   * Force a FRESH login on this session: new JWT, new feed socket, subscriptions
   * restored. Angel kills every API session at its ~6 AM IST reset; the feed
   * socket opened before it keeps streaming, so the session looks live while
   * every REST call on its JWT answers AG8001 "Invalid Token" (prod 2026-10-19:
   * 419 failed AI exits). Called by the pre-market refresh and by a caller that
   * just got AG8001. Joins a login already in flight instead of starting a second
   * generateSession. No-op on a disposed session.
   */
  async relogin(): Promise<void> {
    if (this.disposed) return;
    if (this.connectPromise && !this.connected) return this.connectPromise;
    this.clearReconnectTimer();
    this.connected = false;
    this.connectPromise = null;
    this.restReady = false;
    this.auth = null;
    this.orderApi = null;
    this.setState('reconnecting');
    await this.ensureConnectedInternal(true);
  }

  /** See UserFeedSessionLike.restClient. Never logs in. */
  restClient(): WarmRestClient | null {
    if (this.disposed || !this.restReady || !this.smartApi || !this.clientId) return null;
    return {
      client: this.smartApi,
      clientId: this.clientId,
      ...(this.orderApi ? { orderClient: this.orderApi } : {}),
      priority: this.orderPriority,
    };
  }

  /** See UserFeedSessionLike.streamAuth. Never logs in. */
  streamAuth(): SessionStreamAuth | null {
    if (this.disposed || !this.restReady || !this.auth) return null;
    return { ...this.auth };
  }

  /**
   * Fetch historical candles using THIS user's own authenticated Angel session
   * (reuses the JWT held inside `this.smartApi`; no separate REST login). Chunks
   * ranges wider than the interval's per-call limit, fetching newest-first so a
   * throttled window drops the OLDEST candles (never the live edge).
   *
   * `1w`/`1mo` are not Angel intervals at all (the request came back
   * `data:null` and the chart rendered empty), so they are fetched as ONE_DAY
   * over a widened window and rolled up by `aggregateCandles`.
   *
   * A `data:null` response is Angel's THROTTLE shape (a genuine empty window is
   * `data:[]`). It is retried with backoff, and only dropped — loudly — once the
   * retries are exhausted.
   *
   * This used to swallow `data:null` as an empty chunk with no retry and no log,
   * so every throttled window became a permanent, silent hole in the chart. The
   * 300ms inter-chunk gap made that routine rather than rare: 3.33 req/sec
   * against Angel's 3 req/sec historical limit, i.e. the loop provoked the very
   * throttling whose result it then discarded.
   */
  async getCandles(
    token: string,
    exchange: string,
    timeframe: string,
    from: Date,
    to: Date,
  ): Promise<Candle[]> {
    await this.ensureConnected();
    if (!this.smartApi) {
      throw new Error('UserFeedSession has no SmartAPI client after connect');
    }
    const smartApi = this.smartApi;

    // 1w/1mo have no broker interval — fetch ONE_DAY and roll up locally.
    // Resolving the interval FIRST is also what sizes the chunker correctly:
    // TIMEFRAME_MAX_RANGE_DAYS is keyed by Angel interval, so the daily fetch
    // gets ONE_DAY's 1800-day windows rather than the 30-day fallback.
    const bucket = AGGREGATED_TIMEFRAMES[timeframe];
    const interval = bucket ? 'ONE_DAY' : (TIMEFRAME_MAP[timeframe] ?? timeframe);
    const maxDays = TIMEFRAME_MAX_RANGE_DAYS[interval] ?? 30;
    const maxRangeMs = maxDays * 24 * 60 * 60 * 1000;

    // A weekly/monthly chart needs years of dailies underneath it, and the
    // caller sized its window for the timeframe it asked for. Widen to the
    // floor; a caller reaching further back than the floor keeps its own range.
    const dayMs = 24 * 60 * 60 * 1000;
    const fromMs = bucket
      ? Math.min(from.getTime(), to.getTime() - AGGREGATED_MIN_LOOKBACK_DAYS[timeframe] * dayMs)
      : from.getTime();

    // Build oldest→newest, then fetch newest-first (reverse) to protect the
    // live edge if a later window gets throttled.
    const windows = buildChunkWindows(fromMs, to.getTime(), maxRangeMs);
    windows.reverse();

    const { items, dropped, attempted } = await fetchChunksResilient<Candle>(
      windows,
      async (start, end) => {
        const params: CandleParams = {
          exchange,
          symboltoken: token,
          interval,
          fromdate: formatAngelDateTime(new Date(start)),
          todate: formatAngelDateTime(new Date(end)),
        };
        const response: any = await this.cachedCandles(params, () => smartApi.getCandleData(params));
        const context = `token=${token} interval=${interval} ${formatAngelDateTime(
          new Date(start),
        )} → ${formatAngelDateTime(new Date(end))}`;
        return mapCandleRows(rowsOrThrottle(response?.data, context));
      },
      // gapMs 0: paceHistorical already spaces every call on this session.
      { gapMs: 0, sleep: (ms) => this.delay(ms), onWarn: (m) => this.logger.warn(m) },
    );

    if (dropped > 0) {
      this.logger.warn(
        `getCandles for token=${token} interval=${interval} returned a PARTIAL ` +
          `series: ${dropped}/${attempted} chunk(s) dropped to throttling.`,
      );
    }

    // Dedupe by timestamp (Angel's window boundaries are inclusive, so adjacent
    // chunks repeat a bar) and return ascending.
    const seenTs = new Set<number>();
    const merged: Candle[] = [];
    for (const c of items) {
      const ts = c.timestamp.getTime();
      if (seenTs.has(ts)) continue;
      seenTs.add(ts);
      merged.push(c);
    }
    merged.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

    return bucket ? aggregateCandles(merged, bucket) : merged;
  }

  /**
   * ONE getCandleData call for one window, for the market hub's CandleStore:
   * the store sizes windows itself and sends each call through its Governor,
   * so there is no chunking or retry here; only the session-wide pacing. A throttle rejects with
   * AngelThrottleError (never []); a genuine "no bars" answer resolves [].
   */
  async getCandleWindow(token: string, exchange: string, interval: string, from: Date, to: Date): Promise<Candle[]> {
    await this.ensureConnected();
    if (!this.smartApi) {
      throw new Error('UserFeedSession has no SmartAPI client after connect');
    }
    const smartApi = this.smartApi;
    const params: CandleParams = {
      exchange,
      symboltoken: token,
      interval,
      fromdate: formatAngelDateTime(from),
      todate: formatAngelDateTime(to),
    };
    const response: any = await this.cachedCandles(params, () => smartApi.getCandleData(params));
    if (response?.data == null) {
      throwForMissingData(response, `getCandleData token=${token} interval=${interval}`);
    }
    return mapCandleRows(response.data);
  }

  /**
   * ONE getOIData call (POST historical/v1/getOIData) for one window: the contract's past open interest
   * per bar. Same session-wide pacing as getCandleData (HISTORICAL_MIN_GAP_MS); no chunking or retry
   * here, the caller sizes windows. Angel serves it for LIVE (unexpired) F&O contracts only.
   *
   * SDK-never-rejects: errors RESOLVE. A `data` array → rows ([] = no OI in the window). `data:null` →
   * throttle / broker error via throwForMissingData, except `status:true` with no errorcode, which is a
   * successful answer carrying no rows and is read as [].
   */
  async getOIWindow(token: string, exchange: string, interval: string, from: Date, to: Date): Promise<OiPoint[]> {
    await this.ensureConnected();
    if (!this.smartApi) {
      throw new Error('UserFeedSession has no SmartAPI client after connect');
    }
    const getOIData = this.smartApi.getOIData;
    if (typeof getOIData !== 'function') {
      throw new Error('smartapi-javascript client has no getOIData');
    }
    const smartApi = this.smartApi;
    const response: any = await this.paceHistorical(() =>
      getOIData.call(smartApi, {
        exchange,
        symboltoken: token,
        interval,
        fromdate: formatAngelDateTime(from),
        todate: formatAngelDateTime(to),
      }),
    );
    if (response?.data == null) {
      const code = response?.errorcode == null ? '' : String(response.errorcode).trim();
      if (response?.status === true && !code) return [];
      throwForMissingData(response, `getOIData token=${token} interval=${interval}`);
    }
    const points = mapOiRows(response.data);
    if (points.length === 0 && Array.isArray(response.data) && response.data.length > 0) {
      // Rows came back but none parsed: an unknown shape must be loud, not read as "no OI".
      const first = response.data[0];
      const shape = first && typeof first === 'object' ? Object.keys(first).join(',') : typeof first;
      throw new Error(`getOIData token=${token}: ${response.data.length} rows in an unknown shape (${shape})`);
    }
    return points;
  }

  /**
   * Fetch a single FULL-mode quote using THIS user's own authenticated Angel
   * session. Returns null when the account can't quote the token (nothing
   * fetched) — the caller decides the not-found contract.
   */
  async getQuote(token: string, exchange: string): Promise<TickData | null> {
    await this.ensureConnected();
    if (!this.smartApi) {
      throw new Error('UserFeedSession has no SmartAPI client after connect');
    }

    await this.orderPriority.wait();
    const response: any = await this.smartApi.marketData({
      mode: 'FULL',
      exchangeTokens: { [exchange]: [token] },
    });
    return mapFullQuote(response?.data?.fetched, token);
  }

  /**
   * Batched FULL-mode quotes over THIS user's own Angel session — one broker
   * call for every requested token (Angel's `exchangeTokens` takes a list per
   * exchange). Used by `/market-data/indices`, which is polled every 5s and
   * would otherwise spend ~7 of Angel's 10 req/sec on a single page.
   *
   * Returns a token -> tick map; tokens the account can't quote are simply
   * absent rather than throwing, so one unentitled index can't blank the page.
   */
  async getQuotes(
    refs: TokenRef[],
    opts: { throwOnThrottle?: boolean } = {},
  ): Promise<Map<string, TickData>> {
    if (refs.length === 0) return new Map();
    await this.ensureConnected();
    if (!this.smartApi) {
      throw new Error('UserFeedSession has no SmartAPI client after connect');
    }

    await this.orderPriority.wait();
    const response: any = await this.smartApi.marketData({
      mode: 'FULL',
      exchangeTokens: groupTokensByExchange(refs),
    });
    // smartapi-javascript RESOLVES HTTP errors as `{ status, message }` (no
    // `data`). throwForMissingData's rule, in order: 403 / "exceeding access
    // rate" -> throttle; a body `errorcode` -> real error; bare `data: null`
    // (no status, no errorcode) -> throttle; anything else (401, 5xx) -> real
    // error, never disguised as a throttle (that would only trigger back-off).
    if (opts.throwOnThrottle && response?.data == null) {
      throwForMissingData(response, `marketData (${refs.length} token(s))`);
    }

    // `data.unfetched` is the ONLY place the broker says WHY a token was
    // refused. Angel declines NSE index tokens (999260xx) for most API keys,
    // and silently dropping this array is what made the blank index tiles so
    // hard to attribute. Debug-level: it is expected traffic, not an error.
    const refused = describeUnfetched(response?.data?.unfetched);
    if (refused) {
      this.logger.debug(`marketData did not quote: ${refused}`);
    }

    return mapFullQuotes(response?.data?.fetched);
  }

  /**
   * Greeks + IV for every contract of `name` expiring `expiryYmd`, in ONE call over THIS user's own
   * session. The session does NOT pace this call: callers must (the market hub's `greek` endpoint
   * budget does). A throttle-shaped answer rejects with AngelThrottleError (throwForMissingData's
   * rule); an empty list is a real "none". Rows missing IV or a Greek are dropped (mapOptionGreeks).
   */
  async getOptionGreeks(name: string, expiryYmd: string): Promise<OptionGreekRow[]> {
    await this.ensureConnected();
    if (!this.smartApi) {
      throw new Error('UserFeedSession has no SmartAPI client after connect');
    }
    await this.orderPriority.wait();
    const response: any = await this.smartApi.optionGreek({
      name: name.toUpperCase(),
      expirydate: greekExpiry(expiryYmd),
    });
    if (response?.data == null) throwForMissingData(response, `optionGreek (${name} ${expiryYmd})`);
    return mapOptionGreeks(response.data);
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Run one getCandleData call through this session's single pacing queue: call
   * STARTS are spaced ≥ HISTORICAL_MIN_GAP_MS (≈2.85/s, under Angel's 3 req/s
   * historical limit) across EVERY caller sharing the session — chart, chart-context,
   * sentinel, scoring, the market hub. Without it concurrent callers burst past the
   * limit and the 403 → retry → dropped-chunk cascade turned seconds into minutes
   * (production, 2026-10-09). A failed call never stalls the calls behind it.
   */
  /**
   * Two-tier FIFO (2026-11-16): calls made for a REAL open position (`asLive`, common/utils/historical-priority)
   * are released before background ones; within a tier, arrival order. Spacing is unchanged: one release per
   * HISTORICAL_MIN_GAP_MS, an order call in flight still goes first (OrderPriorityGate).
   */
  /**
   * Queue deadlines (2026-11-19, the 16 Nov freeze): nothing bounded how long a call could WAIT here, and
   * a call whose caller had already given up (a 45 s sensor pass, a closed chart) still spent a 350 ms
   * slot and a share of Angel's rate when its turn came. Under a burst of background work the queue grew
   * faster than 2.85/s drains it and every judgement waited behind it. Now a call still queued past its
   * tier's deadline is rejected with {@link HistoricalQueueTimeout} WITHOUT reaching the broker or using
   * a slot; callers already treat a non-throttle error as a failed read (never retried).
   */
  /**
   * A getCandleData call through the account's shared history memory (angel-history-cache): a background
   * request covered by a recent answer is answered without a broker call; a live one always goes to Angel.
   */
  private cachedCandles(params: CandleParams, call: () => Promise<unknown>): Promise<unknown> {
    return historyCache.fetch(this.clientId ?? '', params, isLiveHistorical(), () => this.paceHistorical(call));
  }

  private paceHistorical<T>(call: () => Promise<T>): Promise<T> {
    const live = isLiveHistorical();
    const caller = historyCaller();
    const tier = live ? this.historicalLive : this.historicalNormal;
    const released = new Promise<boolean>((release, reject) =>
      tier.push({ release, reject, queuedAt: Date.now(), maxWaitMs: live ? HISTORICAL_LIVE_MAX_WAIT_MS : HISTORICAL_BACKGROUND_MAX_WAIT_MS, live, caller }),
    );
    void this.pumpHistorical();
    return released.then((send) => {
      // Shed by the budget (background only): the same answer as Angel's refusal, no broker call made.
      if (!send) return SHED_HISTORY_RESPONSE as unknown as T;
      return call().then((r) => {
        historyBudget.outcome(this.clientId ?? '', caller, isThrottledHistoryResponse(r));
        return r;
      });
    });
  }

  /** Next call still worth making; expired ones are rejected on the way (no slot, no broker call). */
  private nextHistorical(): QueuedHistorical | undefined {
    const now = Date.now();
    for (;;) {
      const next = this.historicalLive.shift() ?? this.historicalNormal.shift();
      if (!next) return undefined;
      const waited = now - next.queuedAt;
      if (waited <= next.maxWaitMs) return next;
      this.historicalDropped += 1;
      next.reject(new HistoricalQueueTimeout(waited));
    }
  }

  /** One line a minute at most, only while there is a backlog or something was dropped. */
  private logQueueHealth(): void {
    const depth = this.historicalLive.length + this.historicalNormal.length;
    const now = Date.now();
    if ((depth < HISTORICAL_QUEUE_LOG_DEPTH && this.historicalDropped === 0) || now - this.lastQueueLogAt < 60_000) return;
    this.lastQueueLogAt = now;
    const oldest = Math.min(this.historicalLive[0]?.queuedAt ?? now, this.historicalNormal[0]?.queuedAt ?? now);
    this.logger.warn(
      `[history-queue] backlog live=${this.historicalLive.length} background=${this.historicalNormal.length} ` +
        `oldest=${Math.round((now - oldest) / 1000)}s dropped-past-deadline=${this.historicalDropped} (last minute)`,
    );
    this.historicalDropped = 0;
  }

  private async pumpHistorical(): Promise<void> {
    if (this.historicalPumping) return;
    this.historicalPumping = true;
    try {
      for (;;) {
        this.logQueueHealth();
        const next = this.nextHistorical();
        if (!next) break;
        let send = true;
        try {
          await this.orderPriority.wait();
          const wait = this.lastHistoricalAt + HISTORICAL_MIN_GAP_MS - Date.now();
          if (wait > 0) await this.delay(wait);
          // One budget per Angel ACCOUNT (shared with the adapter on the same login): gap, minute and hour.
          // false = a background call the budget shed: released without a broker call (no slot used).
          send = await historyBudget.acquire(this.clientId ?? '', { live: next.live, caller: next.caller });
        } catch {
          // A failed wait must not strand the queue: release the call anyway (the broker paces it).
        }
        if (send) this.lastHistoricalAt = Date.now();
        next.release(send);
      }
    } finally {
      this.historicalPumping = false;
      if (this.historicalLive.length > 0 || this.historicalNormal.length > 0) void this.pumpHistorical();
    }
  }

  onTick(listener: TickListener): void {
    this.tickListeners.push(listener);
  }

  onState(listener: StateListener): void {
    this.stateListeners.push(listener);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearReconnectTimer();
    this.connectPromise = null;
    this.connected = false;
    this.restReady = false;
    this.auth = null;

    this.closeSocket();

    // Best-effort logout of the per-user session.
    if (this.smartApi && this.clientId) {
      try {
        await this.smartApi.logout(this.clientId);
      } catch {
        // ignore — best-effort teardown
      }
    }
    this.smartApi = null;
    // Same login as smartApi: the logout above already ended it. Never logged out on its own.
    this.orderApi = null;
    this.clientId = null;

    this.activeTokens.clear();
    this.setState('closed');
  }

  // ──────────────────────────────────────────────
  // Private — connect / login
  // ──────────────────────────────────────────────

  private async doConnect(isReconnect = false): Promise<void> {
    // First connect emits 'connecting' → 'live'. A reconnect keeps the
    // 'reconnecting' state set by onSocketDown and goes STRAIGHT to 'live' — no
    // intervening 'connecting', so the client's reconnecting → live gap-fill
    // fires. (State check is belt-and-suspenders for an ensureConnected() that
    // races into the reconnect window before the timer sets the flag.)
    if (!isReconnect && this.state !== 'reconnecting') {
      this.setState('connecting');
    }

    // Lease decrypted creds only for the duration of the login. We build the
    // SmartAPI client + WebSocket INSIDE the lease so the api key never lives
    // beyond it; only jwtToken/feedToken (+ non-secret clientId) survive.
    await this.deps.withDecryptedCreds(this.userId, async (creds) => {
      // A fresh login is starting: the previous client is about to be replaced
      // (and its JWT superseded), so stop lending it until this one succeeds.
      this.restReady = false;
      this.auth = null;
      this.orderApi = null;
      this.smartApi = this.deps.smartApiFactory(creds.apiKey);
      // Gated with the shared feed's login (same Angel user is common): one at a
      // time per client code, never two in one TOTP step.
      const api = this.smartApi;
      const session: any = await withAngelLogin<any>(creds.clientId, () =>
        api.generateSession(creds.clientId, creds.password, generateTOTP(creds.totpSecret)),
      );

      const jwtToken: string | undefined = session?.data?.jwtToken;
      const feedToken: string | undefined = session?.data?.feedToken;
      if (!jwtToken || !feedToken) {
        throw new Error('Angel One session missing jwtToken/feedToken');
      }

      this.clientId = creds.clientId;
      this.orderApi = this.buildOrderClient(creds.apiKey, {
        accessToken: jwtToken,
        refreshToken: typeof session?.data?.refreshToken === 'string' ? session.data.refreshToken : null,
        clientCode: creds.clientId,
      });
      this.auth = { jwtToken, feedToken, clientCode: creds.clientId, apiKey: creds.apiKey };
      this.restReady = true;
      await this.openSocket({
        jwttoken: jwtToken,
        clientcode: creds.clientId,
        feedtype: feedToken,
        apikey: creds.apiKey,
      });
    });

    this.connected = true;
    this.reconnectAttempts = 0;
    this.setState('live');

    // Restore any subscriptions that survived a reconnect.
    if (this.activeTokens.size > 0) {
      this.issueFetch(Array.from(this.activeTokens.values()), 1);
    }
  }

  /**
   * The order client for this login: handed the tokens, never logged in (a second
   * login would kill this session's feed). A factory fault is logged by type only
   * (never the tokens) and orders fall back to the data client.
   */
  private buildOrderClient(apiKey: string, auth: OrderClientAuth): unknown {
    if (!this.deps.orderSmartApiFactory) return null;
    try {
      return this.deps.orderSmartApiFactory(apiKey, auth) ?? null;
    } catch (error) {
      this.logger.warn(
        `Order client could not be built for user ${this.userId} (${error instanceof Error ? error.name : 'error'}) — orders use the data client`,
      );
      return null;
    }
  }

  private async openSocket(opts: {
    jwttoken: string;
    clientcode: string;
    feedtype: string;
    apikey: string;
  }): Promise<void> {
    // Tear down any prior socket FIRST. On the reconnect path a stale `this.ws`
    // keeps an internal heartbeat timer alive, firing ws.send() on a dead
    // socket and throwing "WebSocket is not open" forever (the crash class).
    this.closeSocket();

    this.ws = this.deps.wsFactory(opts);
    this.registerEventHandlers();
    await this.ws.connect();
  }

  private closeSocket(): void {
    if (this.ws) {
      try {
        this.ws.close?.();
      } catch {
        // ignore — best-effort teardown
      }
      this.ws = null;
    }
  }

  // ──────────────────────────────────────────────
  // Private — subscribe payload (mirror AngelOneWebSocketService.subscribe)
  // ──────────────────────────────────────────────

  /**
   * Build and send the SNAP_QUOTE fetchData payload, grouped by exchange since a
   * TokenRef carries its own exchange. Shape mirrors
   * `AngelOneWebSocketService.subscribe` (`:210-217`): flat
   * `{ correlationID, action, mode, exchangeType, tokens }`.
   */
  private issueFetch(tokens: TokenRef[], action: 0 | 1): void {
    if (!this.ws) return;

    const byExchange = new Map<ExchangeType, string[]>();
    for (const t of tokens) {
      const ex = this.mapExchange(t.exchange);
      const arr = byExchange.get(ex);
      if (arr) arr.push(t.token);
      else byExchange.set(ex, [t.token]);
    }

    const prefix = action === 1 ? 'sub' : 'unsub';
    for (const [exchangeType, toks] of byExchange) {
      this.ws.fetchData({
        correlationID: `${prefix}_${Date.now()}`,
        action,
        mode: WsFeedMode.SNAP_QUOTE,
        exchangeType,
        tokens: toks,
      });
    }
  }

  private mapExchange(exchange: string): ExchangeType {
    switch (exchange.toUpperCase()) {
      case 'NSE':
        return ExchangeType.NSE_CM; // 1
      case 'BSE':
        return ExchangeType.BSE_CM; // 3
      case 'MCX':
        return ExchangeType.MCX_FO; // 5
      case 'NFO':
        return ExchangeType.NSE_FO; // 2
      case 'BFO':
        return ExchangeType.BSE_FO; // 4
      default:
        return ExchangeType.NSE_CM;
    }
  }

  // ──────────────────────────────────────────────
  // Private — event handlers / tick normalization
  // ──────────────────────────────────────────────

  private registerEventHandlers(): void {
    if (!this.ws) return;
    // Events from a socket this session already replaced (relogin closes the old
    // one) must not mark the NEW socket down and schedule another login.
    const ws = this.ws;

    this.ws.on('tick', (data: any) => {
      try {
        const tick = this.parseTickData(data);
        if (tick) {
          for (const l of this.tickListeners) l(tick);
        }
      } catch (error) {
        this.logger.warn(
          `Failed to parse tick: ${error instanceof Error ? error.message : error}`,
        );
      }
    });

    this.ws.on('close', () => {
      if (ws !== this.ws) return;
      this.onSocketDown('reconnecting');
    });

    this.ws.on('error', (error: any) => {
      if (ws !== this.ws) return;
      this.logger.error(
        `WebSocket error: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
      );
      this.onSocketDown('reconnecting');
    });
  }

  private onSocketDown(nextState: FeedState): void {
    this.connected = false;
    this.connectPromise = null;
    if (this.disposed) return;
    this.setState(nextState);
    this.scheduleReconnect();
  }

  /** Parse raw tick data into our TickData shape (mirrors mapSingleTick, `:329-354`). */
  private parseTickData(raw: any): TickData | null {
    if (!raw) return null;
    if (Array.isArray(raw)) {
      return raw.length > 0 ? this.mapSingleTick(raw[0]) : null;
    }
    return this.mapSingleTick(raw);
  }

  private mapSingleTick(tick: any): TickData | null {
    if (!tick) return null;

    // Token can arrive with extra quotes: "\"99926013\"" → strip them.
    const rawToken = String(tick.token ?? tick.symbolToken ?? tick.tk ?? '');
    const token = rawToken.replace(/"/g, '');
    // SNAP_QUOTE carries the best five levels a side; absent in other modes and for indices.
    const depth = depthFromSnapQuote(tick, PAISE_DIVISOR);

    return {
      token,
      symbol: String(tick.symbol ?? tick.tradingSymbol ?? tick.name ?? ''),
      exchange: EXCHANGE_NAME_BY_TYPE[Number(tick.exchange_type ?? tick.exchangeType)],
      ltp: this.toNumber(tick.last_traded_price ?? tick.ltp ?? tick.lp ?? 0) / PAISE_DIVISOR,
      open:
        this.toNumber(
          tick.open_price_day ?? tick.open_price_of_the_day ?? tick.open ?? tick.op ?? 0,
        ) / PAISE_DIVISOR,
      high:
        this.toNumber(
          tick.high_price_day ?? tick.high_price_of_the_day ?? tick.high ?? tick.hp ?? 0,
        ) / PAISE_DIVISOR,
      low:
        this.toNumber(
          tick.low_price_day ?? tick.low_price_of_the_day ?? tick.low ?? tick.lop ?? 0,
        ) / PAISE_DIVISOR,
      close:
        this.toNumber(tick.close_price ?? tick.closed_price ?? tick.close ?? tick.cp ?? 0) /
        PAISE_DIVISOR,
      volume: this.toNumber(
        tick.vol_traded ?? tick.volume_trade_for_the_day ?? tick.volume ?? tick.v ?? 0,
      ),
      oi: tick.open_interest ? this.toNumber(tick.open_interest) : undefined,
      timestamp: tick.exchange_timestamp
        ? new Date(Number(tick.exchange_timestamp))
        : new Date(),
      ...(depth ? { depth } : {}),
    };
  }

  private toNumber(val: any): number {
    const num = Number(val);
    return isNaN(num) ? 0 : num;
  }

  // ──────────────────────────────────────────────
  // Private — reconnect / state
  // ──────────────────────────────────────────────

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    if (this.disposed) return;

    if (this.reconnectAttempts >= MAX_RECONNECT_RETRIES) {
      this.logger.error(
        `User feed reconnect failed after ${MAX_RECONNECT_RETRIES} attempts for user ${this.userId}`,
      );
      this.setState('error');
      return;
    }

    const delay = INITIAL_RECONNECT_DELAY_MS * Math.pow(2, this.reconnectAttempts);
    this.reconnectAttempts++;

    this.reconnectTimer = setTimeout(() => {
      // Full re-login: re-lease creds, rebuild socket, resubscribe activeTokens.
      // Routed through the shared connect guard (isReconnect=true) so a
      // concurrent ensureConnected() shares this ONE login instead of starting
      // a second generateSession.
      this.ensureConnectedInternal(true).catch((error) => {
        this.logger.warn(
          `Reconnect attempt ${this.reconnectAttempts} failed: ${
            error instanceof Error ? error.message : error
          }`,
        );
        this.scheduleReconnect();
      });
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setState(next: FeedState): void {
    this.state = next;
    for (const l of this.stateListeners) {
      try {
        l(next);
      } catch {
        // a listener throwing must not break the feed
      }
    }
  }
}
