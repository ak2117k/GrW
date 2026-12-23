import { contractValueFactor } from '@td/shared';
import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import type { TradeTracker } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import {
  CREDENTIAL_DECRYPTOR,
  CredentialDecryptor,
} from '../../credential-vault/execution/credential-decryptor';
import {
  PerUserBrokerSessionFactory,
  type UserBrokerSession,
} from '../../auto-execution/services/per-user-broker-session.factory';
import { AngelOneAuthService } from '../../market-data/services/angel-one-auth.service';
import { AngelOneAdapterService } from '../../market-data/services/angel-one-adapter.service';
import { UserFeedManager } from '../../market-data/services/user-feed-manager.service';
import { OwnSessionUnavailableError, withOwnAccountSession } from '../../auto-execution/services/own-account-session';
import type { TokenRef } from '../../market-data/services/user-feed.types';
import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';
import { SwingHeldShares, withoutPlanShares } from '../../swing-plan/live/swing-held.port';
import { SessionClock, parseLateClose } from '../../market-hub/session-clock';
import { isHubExchange } from '../../market-hub/hub.types';
import {
  DailyOhlcDto,
  SoldTradeDto,
  TradeTrackerDto,
  toSoldTradeDto,
  toTradeTrackerDto,
} from '../dto/trade-tracker.dto';

let sessionClock: SessionClock | null = null;
/** The market hub's venue clock, built the way MarketHubService builds it (holidays + HUB_MCX_LATE_CLOSE). */
function defaultSessionClock(): SessionClock {
  sessionClock ??= new SessionClock({ holidays: MARKET_HOLIDAYS, mcxLateClose: parseLateClose(process.env.HUB_MCX_LATE_CLOSE) });
  return sessionClock;
}

/** A normalized open-book instrument (one open position or one holding). */
export interface BookItem {
  kind: 'POSITION' | 'HOLDING';
  symbol: string;
  exchange: string;
  token: string;
  /** Average cost (entry price). */
  entryPrice: number;
  qty: number;
  /** Latest broker LTP at snapshot time (seeds extremes on first-seen). */
  ltp: number;
}

/** An open tracker's instrument with its broker tradingsymbol (the hub's watch set). */
export interface PositionRef {
  exchange: string;
  token: string;
  symbol: string;
}

/**
 * How a {@link TradeTrackerService.backfill} reads the book.
 *
 * - `positionsOnly`: read `getPosition` only. HOLDING trackers are then left
 *   exactly as they are (neither opened nor closed) — the same per-kind guard
 *   an unanswered holdings read gets, minus the warning, because it was not asked.
 * - `warmOnly`: read only over the user's LIVE per-user feed session (no login,
 *   no decrypt). With no live session the pass is skipped (`skipped: true`) and
 *   nothing is touched — the near-live paths must never cost a login, and a
 *   second login on a client code whose feed is live kills that feed.
 *
 * The defaults (both false) are the cron/manual-refresh behaviour, unchanged.
 */
export interface BackfillOptions {
  positionsOnly?: boolean;
  warmOnly?: boolean;
}

/** What one reconcile did. `skipped` = no broker read happened (warmOnly, no live session). */
export interface ReconcileResult {
  opened: number;
  closed: number;
  skipped: boolean;
}

/** Called after a reconcile that opened or closed at least one of `userId`'s trackers. */
export type OpenSetListener = (userId: string, change: { opened: number; closed: number }) => void;

/** One user's reconcile in flight, plus at most one coalesced run queued behind it. */
interface BackfillSlot {
  running: Promise<ReconcileResult>;
  queued: { opts: BackfillOptions; promise: Promise<ReconcileResult> } | null;
}

/** Which instrument a tick prices. Tokens collide across exchanges, so both are required. */
export interface TickTarget {
  exchange: string;
  token: string;
}

interface PendingTick {
  /** null = legacy, market-wide (every holder); a userId = that user's trackers only (hub). */
  userId: string | null;
  exchange: string;
  token: string;
  ltp: number;
}

function tickKey(userId: string | null, exchange: string, token: string): string {
  return `${userId ?? '*'}|${exchange.toUpperCase()}:${token}`;
}

/** Coerce a broker numeric-string (or number/null/undefined) to a finite number. */
function toNum(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? n : 0;
}

/**
 * The IST calendar date ('YYYY-MM-DD') for `d`. Used as the day-rollover marker
 * so `dayHigh`/`dayLow` reset when the Indian trading day changes, regardless of
 * the server's own timezone. `en-CA` formats as YYYY-MM-DD.
 */
export function istDateString(d: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

/**
 * P&L in rupees and percent for a price move off entry. `valueFactor` is the MCX rupee factor
 * (contractValueFactor in @td/shared: GOLD 100, ZINC 1000, …); 1 for everything else.
 */
export function computePnl(
  entryPrice: number,
  price: number,
  qty: number,
  valueFactor = 1,
): { pnl: number; pnlPercent: number } {
  const pnl = (price - entryPrice) * qty * valueFactor;
  const pnlPercent =
    entryPrice !== 0 ? ((price - entryPrice) / entryPrice) * 100 : 0;
  return { pnl, pnlPercent };
}

/** One day in milliseconds — used by the sold-trade OHLC window math. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Compute the daily-OHLC fetch window for a sold trade (2026-07-13 design):
 * `from` = (entryTime ?? exitTime − 30d) − 3d small pre-entry pad;
 * `to`   = (exitTime ?? now) + 10d post-exit tail, clamped to <= now.
 * Pure + exported so the window rules are unit-tested without a DB or broker.
 */
export function computeOhlcWindow(
  entryTime: Date | null,
  exitTime: Date | null,
  now: Date = new Date(),
): { from: Date; to: Date } {
  const exit = exitTime ?? now;
  const base = entryTime ?? new Date(exit.getTime() - 30 * DAY_MS);
  const from = new Date(base.getTime() - 3 * DAY_MS);
  let to = new Date(exit.getTime() + 10 * DAY_MS);
  if (to.getTime() > now.getTime()) to = now;
  return { from, to };
}

/**
 * Which open trades get the scarce feed slots. See {@link
 * TradeTrackerService.distinctOpenTokens} for why this is a queue and not a
 * list, and what it cost to leave it unordered.
 *
 * Exported and pure so the policy is testable without a database or a socket.
 * Deliberately does NOT reuse the sentinel's `segmentFor`: this module must not
 * depend on the sentinel, and the question here is coarser — "does this decay?"
 * rather than "which charge schedule applies?".
 */
export function byFeedPriority(
  a: { symbol: string; exchange: string; kind: string },
  b: { symbol: string; exchange: string; kind: string },
): number {
  const rank = (t: { symbol: string; exchange: string; kind: string }) => {
    const ex = String(t.exchange ?? '').toUpperCase();
    const sym = String(t.symbol ?? '').toUpperCase();
    // The `\d` is load-bearing: `/(CE|PE|FUT)$/` matches `RELIANCE`, which would
    // jump a cash equity ahead of real contracts in a queue whose whole purpose
    // is deciding which positions get the 30 scarce feed slots. An option's
    // suffix always follows its STRIKE and a future's its expiry year, so a
    // digit immediately before the suffix is what separates a contract from a
    // company whose name happens to end in those letters. Same rule as
    // `segmentFor` in the sentinel's charges.ts.
    const derivative =
      ex === 'NFO' || ex === 'BFO' || ex === 'MCX' || /\d(CE|PE|FUT)$/.test(sym);
    // 0 is served first. A derivative POSITION is the only thing here that can
    // expire worthless while nobody is looking at it.
    if (derivative) return t.kind === 'HOLDING' ? 1 : 0;
    return t.kind === 'HOLDING' ? 3 : 2;
  };
  return rank(a) - rank(b);
}

/** Fields updated on every applied tick. */
export interface TickPatch {
  holdingHigh: number;
  holdingLow: number;
  dayHigh: number;
  dayLow: number;
  dayDate: string;
  lastLtp: number;
  pnl: number;
  pnlPercent: number;
}

/**
 * Pure tick-update math for one OPEN tracker: running holding-period high/low,
 * day high/low (reset to `ltp` when the IST date rolls past `tracker.dayDate`),
 * latest LTP and P&L. Kept pure + exported so the accumulation, rollover and
 * P&L rules are unit-tested without a DB.
 */
export function computeTickPatch(
  tracker: Pick<
    TradeTracker,
    'entryPrice' | 'qty' | 'holdingHigh' | 'holdingLow' | 'dayHigh' | 'dayLow' | 'dayDate'
  > & Partial<Pick<TradeTracker, 'exchange' | 'symbol'>>,
  ltp: number,
  now: Date = new Date(),
): TickPatch {
  const today = istDateString(now);
  const rolled = tracker.dayDate !== today;

  const dayHigh = rolled ? ltp : Math.max(tracker.dayHigh ?? ltp, ltp);
  const dayLow = rolled ? ltp : Math.min(tracker.dayLow ?? ltp, ltp);
  const holdingHigh = Math.max(tracker.holdingHigh ?? ltp, ltp);
  const holdingLow = Math.min(tracker.holdingLow ?? ltp, ltp);

  const { pnl, pnlPercent } = computePnl(tracker.entryPrice, ltp, tracker.qty, contractValueFactor(tracker.exchange, tracker.symbol));

  return {
    holdingHigh,
    holdingLow,
    dayHigh,
    dayLow,
    dayDate: today,
    lastLtp: ltp,
    pnl,
    pnlPercent,
  };
}

/**
 * Normalize a raw Angel One `getPosition` `data` array into open-book items.
 * Only net-nonzero positions are "open"; a squared-off intraday leg (netqty 0)
 * is treated as gone from the book so its tracker closes on the next reconcile.
 */
/**
 * Did the broker ANSWER this read? The SmartAPI client never rejects: a failed
 * or unauthenticated call resolves to `{ status: false, data: null }`, an HTTP
 * error to `{ status: 500, ... }`, an internal fault to `[]`. Only a strict
 * `status === true` (or the newer `success === true`) is an answer.
 */
function brokerAnswered(envelope: unknown): boolean {
  const e = envelope as { status?: unknown; success?: unknown } | null | undefined;
  return !!e && !Array.isArray(e) && (e.status === true || e.success === true);
}

/**
 * The positions array from a raw `getPosition` envelope, or NULL when the
 * broker did not answer. An answered `data: null` is Angel's empty book → `[]`.
 */
export function answeredPositions(envelope: unknown): unknown[] | null {
  if (!brokerAnswered(envelope)) return null;
  const data = (envelope as { data?: unknown }).data;
  if (Array.isArray(data)) return data;
  return data == null ? [] : null;
}

/**
 * The holdings array from a raw `getAllHolding` envelope (`data` is
 * `{ holdings, totalholding }`), or NULL when the broker did not answer.
 */
export function answeredHoldings(envelope: unknown): unknown[] | null {
  if (!brokerAnswered(envelope)) return null;
  const data = (envelope as { data?: unknown }).data as { holdings?: unknown } | unknown[] | null | undefined;
  if (data == null) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.holdings)) return data.holdings;
  return data.holdings == null ? [] : null;
}

/**
 * The cost basis of one SmartAPI `getPosition` row: the FIRST STRICTLY
 * POSITIVE candidate, in this order —
 *
 *   1. `avgnetprice`, 2. `netprice` — Angel's own net average (unchanged
 *      intraday behaviour);
 *   3. `totalbuyavgprice` (long) / `totalsellavgprice` (short) — carry-forward
 *      and today's legs combined;
 *   4. the quantity-weighted blend of the carry-forward leg (`cfbuyqty` x
 *      `cfbuyavgprice`) and today's leg (`buyqty` x `buyavgprice`) — sell-side
 *      fields for a short;
 *   5. `cfbuyavgprice` / `cfsellavgprice`, then 6. `buyavgprice` / `sellavgprice`.
 *
 * WHY "first positive" and not `??`: Angel reports an absent figure as the
 * STRING "0", which is not nullish. A position carried overnight reports
 * `avgnetprice` "0" with its real cost only in the `cf*` fields, so `??`
 * stopped on the "0" and tracked an overnight option at entry 0 — every rupee
 * of its premium read as profit, and the sentinel armed a green floor on it.
 * A NEGATIVE net average (a profitable partial exit) is not a cost either.
 *
 * Only the side the position is ON is consulted: a short's buy fields are its
 * cover trades, not its cost. Returns 0 only when the broker reports no
 * positive cost at all.
 */
export function positionEntryPrice(p: Record<string, unknown>, netQty: number): number {
  const side = netQty < 0 ? 'sell' : 'buy';
  const cfQty = toNum(p?.[`cf${side}qty`]);
  const cfAvg = toNum(p?.[`cf${side}avgprice`]);
  const dayQty = toNum(p?.[`${side}qty`]);
  const dayAvg = toNum(p?.[`${side}avgprice`]);
  const legs = [
    { q: cfQty, a: cfAvg },
    { q: dayQty, a: dayAvg },
  ].filter((l) => l.q > 0 && l.a > 0);
  const blendQty = legs.reduce((s, l) => s + l.q, 0);
  const blend = blendQty > 0 ? legs.reduce((s, l) => s + l.q * l.a, 0) / blendQty : 0;

  const candidates = [
    toNum(p?.avgnetprice),
    toNum(p?.netprice),
    toNum(p?.[`total${side}avgprice`]),
    blend,
    cfAvg,
    dayAvg,
  ];
  return candidates.find((c) => c > 0) ?? 0;
}

/**
 * The broker's own exit price of a squared-off leg (netqty 0), by token. Prod 2026-11-02:
 * RELIANCE23NOV261300CE was sold at 7.15 but the tracker closed at its last tick, 8.15 (the premium
 * had bounced in the ~90 s before the reconcile saw the leg gone) — +₹625 shown for a +₹125 trade.
 * A long's exit is today's sell average, a short's the buy average; "0" is Angel's "absent".
 */
export interface SquaredOffLeg {
  sell: number;
  sellQty: number;
  buy: number;
  buyQty: number;
}

export function squaredOffExitPrices(positions: unknown): Map<string, SquaredOffLeg> {
  const out = new Map<string, SquaredOffLeg>();
  if (!Array.isArray(positions)) return out;
  for (const p of positions as Array<Record<string, unknown>>) {
    const token = p?.symboltoken ? String(p.symboltoken) : '';
    if (!token || toNum(p?.netqty) !== 0) continue;
    out.set(token, { sell: toNum(p?.sellavgprice), sellQty: toNum(p?.sellqty), buy: toNum(p?.buyavgprice), buyQty: toNum(p?.buyqty) });
  }
  return out;
}

/**
 * This round trip's exit price from the day's exit-side average: the broker averages EVERY exit of the
 * day, so an earlier same-day round trip on the token (already closed at its own price) is taken out
 * first. 0 when it cannot be read cleanly — the caller then falls back to the last tick.
 */
export function roundTripExitPrice(leg: SquaredOffLeg | undefined, qty: number, earlier: ReadonlyArray<{ qty: number; exitPrice: number | null }>): number {
  if (!leg) return 0;
  const short = qty < 0;
  const avg = short ? leg.buy : leg.sell;
  const dayQty = short ? leg.buyQty : leg.sellQty;
  const mine = Math.abs(qty);
  if (!(avg > 0) || !(dayQty > 0) || !(mine > 0)) return 0;
  const before = earlier.filter((e) => e.exitPrice !== null && e.exitPrice > 0 && Math.sign(e.qty) === Math.sign(qty));
  const beforeQty = before.reduce((a, e) => a + Math.abs(e.qty), 0);
  if (Math.abs(dayQty - beforeQty - mine) > 1e-9) return 0;
  if (beforeQty === 0) return avg;
  const price = (avg * dayQty - before.reduce((a, e) => a + Math.abs(e.qty) * (e.exitPrice as number), 0)) / mine;
  return price > 0 ? Math.round(price * 100) / 100 : 0;
}

/**
 * BOOK-BLINK GRACE (2026-11-02). Angel's holdings / positions reads intermittently omit a row that is
 * still held; the tracker closed it at that moment's mark and re-opened a new row minutes later. Prod:
 * 397 holding closes re-opened within 30 min at the same price (≈12 rows per holding), −₹2.90L of
 * "realised" P&L that never happened. A tracker missing from an answered read now closes only once it
 * has stayed missing for the grace — at once when the broker lists the position squared off (netqty 0).
 */
export const BLINK_GRACE_MS: Readonly<Record<string, number>> = { HOLDING: 35 * 60_000, POSITION: 10 * 60_000 };

export function blinkCloseDue(kind: string, squaredOff: boolean, firstMissingMs: number, nowMs: number): boolean {
  if (process.env.TRACKER_BLINK_GRACE === 'off' || squaredOff) return true;
  return nowMs - firstMissingMs >= (BLINK_GRACE_MS[kind] ?? 0);
}

/**
 * SALES OF OWNED SHARES (owner, 9 Dec 2026). A cash-stock (NSE / BSE) sell of a stock the owner already holds is the
 * sale of his own shares, not a short trade: Angel selling part of a holding to cover a cash shortage (TALBROAUTO, 61
 * held: 1 sold 7 Dec, 11 on 8 Dec, 15 on 9 Dec) or the owner selling. Each showed in the day's positions as netqty -N, was
 * tracked as a short, and the trade agent and the desk manager tried to "cover" it (buy it back) all day. Nothing can
 * or should be done with it, so it is never tracked as a trade. A holding = one in this read or an OPEN HOLDING tracker,
 * matched by token or by symbol without its -EQ style suffix. A holding sold WHOLE has already left the book (VENUSPIPES,
 * 23 Dec: 13 of 13 sold, holding closed at 10:30:03, the sale read as a short at 10:30:04), so reconcile also passes the
 * HOLDING trackers closed today.
 */
const CASH_EXCHANGES = new Set(['NSE', 'BSE']);
const baseSymbol = (s: string) => String(s ?? '').trim().toUpperCase().replace(/-(EQ|BE|BZ|BL|SM|ST)$/, '');

export function ownedShareSales(
  book: readonly BookItem[],
  openTrackers: ReadonlyArray<{ kind: string; token: string; symbol: string }>,
): BookItem[] {
  const held = new Set<string>();
  for (const h of [...book.filter((i) => i.kind === 'HOLDING'), ...openTrackers.filter((t) => t.kind === 'HOLDING')]) {
    if (h.token) held.add(`T:${h.token}`);
    if (h.symbol) held.add(`S:${baseSymbol(h.symbol)}`);
  }
  return book.filter(
    (i) =>
      i.kind === 'POSITION' &&
      i.qty < 0 &&
      CASH_EXCHANGES.has(String(i.exchange ?? '').toUpperCase()) &&
      (held.has(`T:${i.token}`) || held.has(`S:${baseSymbol(i.symbol)}`)),
  );
}

export function normalizePositions(positions: unknown): BookItem[] {
  if (!Array.isArray(positions)) return [];
  const out: BookItem[] = [];
  for (const p of positions as Array<Record<string, unknown>>) {
    const token = p?.symboltoken ? String(p.symboltoken) : '';
    const qty = toNum(p?.netqty);
    if (!token || qty === 0) continue;
    out.push({
      kind: 'POSITION',
      symbol: p?.tradingsymbol
        ? String(p.tradingsymbol)
        : p?.symbolname
          ? String(p.symbolname)
          : '',
      exchange: p?.exchange ? String(p.exchange) : '',
      token,
      // First POSITIVE cost — "0" is how Angel says "absent" (see positionEntryPrice).
      entryPrice: positionEntryPrice(p, qty),
      qty,
      ltp: toNum(p?.ltp),
    });
  }
  return out;
}

/**
 * Normalize a raw Angel One `get_all_holding` `data.holdings[]` array into
 * open-book items. Zero-quantity holdings are skipped.
 */
export function normalizeHoldings(holdings: unknown): BookItem[] {
  if (!Array.isArray(holdings)) return [];
  const out: BookItem[] = [];
  for (const h of holdings as Array<Record<string, unknown>>) {
    const token = h?.symboltoken ? String(h.symboltoken) : '';
    const qty = toNum(h?.quantity);
    if (!token || qty === 0) continue;
    out.push({
      kind: 'HOLDING',
      symbol: h?.tradingsymbol ? String(h.tradingsymbol) : '',
      exchange: h?.exchange ? String(h.exchange) : '',
      token,
      entryPrice: toNum(h?.averageprice),
      qty,
      ltp: toNum(h?.ltp),
    });
  }
  return out;
}

/** Composite identity of an open-book instrument within one user's book. */
function bookKey(token: string, kind: string): string {
  return `${token}:${kind}`;
}

/** The raw book envelopes over one session; holdings are not requested on a positions-only read. */
async function readBook(
  session: Pick<UserBrokerSession, 'getPositionsEnvelope' | 'getHoldingsEnvelope'>,
  positionsOnly: boolean,
): Promise<{ positions: unknown; holdings: unknown }> {
  const positions = await session.getPositionsEnvelope();
  const holdings = positionsOnly ? null : await session.getHoldingsEnvelope();
  return { positions, holdings };
}

/** How long applyTick coalesces ticks before a batched DB flush (design §4.1). */
const TICK_DEBOUNCE_MS = 3_000;

/**
 * Backstop expiry for the cached open-token queue.
 *
 * This is NOT how the cache stays correct — explicit invalidation on every
 * open/close is. This is the blast radius of a MISSED invalidation: if someone
 * later adds a code path that closes a tracker and forgets to invalidate, the
 * feed queue goes stale for at most a minute instead of for the lifetime of the
 * process. A frozen token list means a live position stops being priced while
 * every consumer keeps reading its last LTP as if it were the market, so the
 * failure mode has to be self-healing, not permanent.
 *
 * 60s is well under the 10-minute reconcile cadence that is the only *scheduled*
 * source of change, so it costs at most one extra query per minute per process.
 */
const OPEN_TOKENS_TTL_MS = 60_000;

/**
 * Per-trade tracker reconciler + tick updater (design §4).
 *
 * Owns the DB lifecycle of `trade_trackers`: it opens a tracker the first time a
 * position/holding is seen, closes it when the instrument leaves the book, and
 * folds live socket ticks into the holding-period + day high/low and running
 * P&L. Every query is EXPLICITLY scoped by `userId` — `TradeTracker` is not a
 * TDA-003 tenant-auto-scoped model and the reconciler/poller run in a cron
 * context with no tenant, so isolation here is this service's own contract.
 */
@Injectable()
export class TradeTrackerService implements OnModuleDestroy {
  private readonly logger = new Logger(TradeTrackerService.name);
  /** Tracker id → when an answered read first lacked it (blinkCloseDue). In-process; a restart restarts the grace. */
  private readonly missingSince = new Map<string, number>();

  /** Latest pending LTP per (scope, EXCHANGE:token), coalesced between debounced flushes. */
  private readonly pendingTicks = new Map<string, PendingTick>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * The last computed feed queue, with the wall-clock time it was computed.
   * See {@link distinctOpenTokens} for why the poller must not recompute this
   * from the database on every 4-second tick.
   */
  private openTokensCache: { tokens: string[]; at: number } | null = null;

  /**
   * The last computed per-user quote roster, with the wall-clock time it was
   * computed. Same rationale and same lifetime as {@link openTokensCache}: the
   * sweep asks for it on every pass and the OPEN set only moves when a position
   * opens or closes. See {@link openTrackerRefsByUser}.
   */
  private openRefsCache: { byUser: Map<string, PositionRef[]>; at: number } | null = null;

  /** Per-user single flight shared by EVERY reconcile path (cron, refresh, poll, order stream). */
  private readonly backfills = new Map<string, BackfillSlot>();

  private readonly openSetListeners = new Set<OpenSetListener>();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CREDENTIAL_DECRYPTOR)
    private readonly decryptor: CredentialDecryptor,
    private readonly brokerFactory: PerUserBrokerSessionFactory,
    // The shared market-data feed session. Borrowed for a snapshot ONLY when it
    // is logged in with this user's own client code (see snapshotBook).
    private readonly authService: AngelOneAuthService,
    // Daily historical candles for the sold-trade OHLC series (TTL-cached +
    // rate-paced; returns [] on any broker hiccup rather than throwing).
    private readonly adapter: AngelOneAdapterService,
    // The user's own warm per-user feed session, preferred for snapshots (no login).
    @Optional() private readonly userFeeds?: UserFeedManager,
    /** The swing plan looks after its own shares: they are never tracked here. */
    @Optional() private readonly swing?: SwingHeldShares,
  ) {}

  onModuleDestroy(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  /**
   * Take a ONE-login ephemeral snapshot of a user's live positions + holdings
   * (reuses the TDA-017 vault pattern: isolated decrypt lease → disposable
   * per-user broker session). Returns the RAW broker arrays; the caller feeds
   * them to {@link reconcile}. Never logs or retains creds.
   */
  async snapshotBook(
    userId: string,
    opts: BackfillOptions = {},
  ): Promise<{ positions: unknown[] | null; holdings: unknown[] | null; skipped?: boolean }> {
    if (opts.warmOnly) return this.warmSnapshot(userId, !!opts.positionsOnly);
    // Read ONLY through a session on this user's own Angel account: the warm
    // per-user feed session, else the shared feed session when (and only when)
    // it is logged in with this user's client code, else one ephemeral login.
    // The shared session's credentials are env-first, so `isFeedAccount` alone
    // does not make it this user's account. A second login on a client code
    // whose feed is live (or re-logging in) would kill that feed's stream, so in
    // that case the snapshot is refused and reported as "not answered" (null),
    // which reconcile already treats as "leave the trackers alone".
    let raw: { positions: unknown; holdings: unknown };
    try {
      raw = await this.ownAccountSnapshot(userId, !!opts.positionsOnly);
    } catch (err) {
      if (!(err instanceof OwnSessionUnavailableError)) throw err;
      this.logger.warn(`Snapshot for ${userId} skipped: ${err.message}`);
      return { positions: null, holdings: null };
    }
    // NULL, not `[]`, for a half the broker did not answer: collapsing it here
    // would hand reconcile an "empty book" and defeat its fetchedKinds guard.
    return {
      positions: answeredPositions(raw.positions),
      holdings: answeredHoldings(raw.holdings),
    };
  }

  /**
   * The near-live read: ONLY over the user's live per-user feed session
   * (leased, so it cannot be torn down mid-read). No live session → skipped,
   * with no login, no decrypt and no broker call.
   */
  private async warmSnapshot(
    userId: string,
    positionsOnly: boolean,
  ): Promise<{ positions: unknown[] | null; holdings: unknown[] | null; skipped?: boolean }> {
    const warm = this.userFeeds?.leaseRestClient(userId) ?? null;
    if (!warm) return { positions: null, holdings: null, skipped: true };
    try {
      const raw = await this.brokerFactory.borrow(warm.client as never, warm.clientId, (session) =>
        readBook(session, positionsOnly),
      );
      return {
        positions: answeredPositions(raw.positions),
        holdings: positionsOnly ? null : answeredHoldings(raw.holdings),
      };
    } finally {
      warm.release();
    }
  }

  /** Raw positions + holdings envelopes from a session on this user's own account. */
  private ownAccountSnapshot(
    userId: string,
    positionsOnly = false,
  ): Promise<{ positions: unknown; holdings: unknown }> {
    return withOwnAccountSession(
      {
        userFeeds: this.userFeeds,
        factory: this.brokerFactory,
        decryptor: this.decryptor,
        authService: this.authService,
      },
      userId,
      { reason: 'REVALIDATE' },
      (session) => readBook(session, positionsOnly),
    );
  }

  /**
   * Reconcile a user's stored OPEN trackers against a fresh broker book.
   * Idempotent: first-seen instruments open a tracker; instruments no longer in
   * the book close theirs; unchanged instruments are left untouched (ticks, not
   * reconcile, move their prices).
   */
  /**
   * Which halves of the book the broker actually ANSWERED for.
   *
   * `UserBrokerSession.read` returns `response?.data ?? null`, so a failed or
   * unauthenticated call yields **null** — it does not throw and it does not
   * return `[]`. `normalizePositions(null)` then produces `[]`, which is
   * byte-identical to "the broker says you hold nothing".
   *
   * Those are opposite facts and collapsing them destroyed real data: one bad
   * fetch closed every open tracker, and the next good fetch re-created them
   * with new ids — orphaning the sentinel's verdicts and theses, and resetting
   * `holdingHigh`/`holdingLow` (the best and worst excursion the agent reasons
   * from) and `entryTime`. The positions themselves were never touched, which
   * is what made it silent.
   *
   * An array — even an empty one — is an answer. Anything else is not.
   */
  private static fetchedKinds(positions: unknown, holdings: unknown): Set<string> {
    const kinds = new Set<string>();
    if (Array.isArray(positions)) kinds.add('POSITION');
    if (Array.isArray(holdings)) kinds.add('HOLDING');
    return kinds;
  }

  async reconcile(
    userId: string,
    positions: unknown[] | null,
    holdings: unknown[] | null,
    opts: { notRead?: ReadonlyArray<'POSITION' | 'HOLDING'> } = {},
  ): Promise<ReconcileResult> {
    let opened = 0;
    let closed = 0;
    const all = [
      ...normalizePositions(positions),
      ...normalizeHoldings(holdings),
    ];
    const book = this.swing ? withoutPlanShares(all, await this.swing.of(userId)) : all;
    const bookByKey = new Map<string, BookItem>();
    for (const item of book) bookByKey.set(bookKey(item.token, item.kind), item);
    const squaredOff = squaredOffExitPrices(positions);

    const open = await this.prisma.tradeTracker.findMany({
      where: { userId, status: 'OPEN' },
    });
    const openByKey = new Map<string, TradeTracker>();
    for (const t of open) openByKey.set(bookKey(t.token, t.kind), t);

    const now = new Date();
    const today = istDateString(now);

    // Sales of owned shares are not trades (see ownedShareSales): never opened, and one already tracked as a short is
    // closed now at its entry price (P&L 0: the money is the holding's), so no agent, alarm or exit acts on it again.
    const cashSell = book.some((i) => i.kind === 'POSITION' && i.qty < 0 && CASH_EXCHANGES.has(String(i.exchange ?? '').toUpperCase()));
    const soldToday = cashSell
      ? await this.prisma.tradeTracker.findMany({ where: { userId, kind: 'HOLDING', status: 'CLOSED', exitTime: { gte: new Date(`${today}T00:00:00+05:30`) } } })
      : [];
    for (const sale of ownedShareSales(book, [...open, ...soldToday])) {
      const key = bookKey(sale.token, sale.kind);
      bookByKey.delete(key);
      const t = openByKey.get(key);
      if (!t) continue;
      openByKey.delete(key);
      await this.prisma.tradeTracker.updateMany({
        where: { id: t.id, userId, status: 'OPEN' },
        data: { status: 'CLOSED', exitPrice: t.entryPrice, exitTime: now, pnl: 0, pnlPercent: 0 },
      });
      this.logger.warn(`[trade-tracker] ${t.symbol} ${t.qty} is a sale of held shares (not a trade): tracker ${t.id} closed, nothing will act on it`);
      this.invalidateOpenTokens();
      closed++;
    }

    // Open a tracker for every first-seen book instrument.
    for (const [key, item] of bookByKey) {
      const existing = openByKey.get(key);
      if (existing) {
        await this.repairZeroEntry(userId, existing, item);
        continue; // already tracked — otherwise an idempotent no-op
      }
      const seed = item.ltp > 0 ? item.ltp : item.entryPrice;
      const { pnl, pnlPercent } = computePnl(item.entryPrice, seed, item.qty, contractValueFactor(item.exchange, item.symbol));
      await this.prisma.tradeTracker.create({
        data: {
          userId,
          symbol: item.symbol,
          exchange: item.exchange,
          token: item.token,
          kind: item.kind,
          entryPrice: item.entryPrice,
          qty: item.qty,
          entryTime: now,
          status: 'OPEN',
          holdingHigh: seed,
          holdingLow: seed,
          dayHigh: seed,
          dayLow: seed,
          dayDate: today,
          lastLtp: seed,
          pnl,
          pnlPercent,
        },
      });
      // A brand-new tracker that is not in the feed queue gets no ticks at all,
      // and a position's first minutes are exactly when it is being watched.
      this.invalidateOpenTokens();
      opened++;
    }

    // Close every OPEN tracker whose instrument left the book — but ONLY for
    // the kinds the broker actually answered for. See `fetchedKinds`: a failed
    // read is indistinguishable from an empty book by the time it reaches here,
    // and closing on a failure is destructive and silent.
    //
    // Scoped by KIND rather than all-or-nothing so a broken positions read does
    // not also freeze holdings reconciliation, and vice versa.
    const fetched = TradeTrackerService.fetchedKinds(positions, holdings);
    // A kind deliberately not read (a positions-only pass) is not "unanswered":
    // it is left alone just the same, but there is nothing to warn about.
    const notRead = new Set<string>(opts.notRead ?? []);
    const unanswered = ['POSITION', 'HOLDING'].filter((k) => !fetched.has(k) && !notRead.has(k));
    if (unanswered.length > 0) {
      // WARN, not debug. This is the state in which the tracker knowingly stops
      // reconciling part of the book; if it were quiet, a broker session that
      // stayed broken all session would look exactly like a calm one.
      this.logger.warn(
        `[trade-tracker] broker returned no answer for ${unanswered.join(' and ')} — ` +
          'skipping closes for those kinds this pass. Open trackers are LEFT OPEN rather ' +
          'than closed on an unanswered read.',
      );
    }

    for (const [key, tracker] of openByKey) {
      if (bookByKey.has(key)) {
        this.missingSince.delete(tracker.id);
        continue;
      }
      if (!fetched.has(tracker.kind)) continue;
      // The broker's fill average for a squared-off position; the last tick only when it has none.
      const leg = tracker.kind === 'POSITION' ? squaredOff.get(tracker.token) : undefined;
      // A book blink is not an exit: wait out the grace unless the broker shows the leg squared off.
      const first = this.missingSince.get(tracker.id) ?? now.getTime();
      this.missingSince.set(tracker.id, first);
      if (!blinkCloseDue(tracker.kind, leg !== undefined, first, now.getTime())) continue;
      this.missingSince.delete(tracker.id);
      const earlier = leg
        ? await this.prisma.tradeTracker.findMany({
            where: { userId, token: tracker.token, kind: 'POSITION', status: 'CLOSED', exitTime: { gte: new Date(`${today}T00:00:00+05:30`) } },
            select: { qty: true, exitPrice: true },
          })
        : [];
      const fill = roundTripExitPrice(leg, tracker.qty, earlier);
      const exitPrice = fill > 0 ? fill : tracker.lastLtp ?? tracker.entryPrice;
      const { pnl, pnlPercent } = computePnl(
        tracker.entryPrice,
        exitPrice,
        tracker.qty,
        contractValueFactor(tracker.exchange, tracker.symbol),
      );
      await this.prisma.tradeTracker.updateMany({
        where: { id: tracker.id, userId },
        data: {
          status: 'CLOSED',
          exitPrice,
          exitTime: now,
          lastLtp: exitPrice,
          pnl,
          pnlPercent,
        },
      });
      // A closed instrument holds a feed slot it can no longer use, and there
      // are only 30 — leaving it queued starves a live position behind it.
      this.invalidateOpenTokens();
      closed++;
    }

    if (opened + closed > 0) this.emitOpenSetChanged(userId, { opened, closed });
    return { opened, closed, skipped: false };
  }

  /**
   * Subscribe to "this user's OPEN set changed" (a tracker opened or closed by
   * a reconcile). The market hub uses it to re-watch the owner's positions at
   * once instead of on its next 60 s refresh. Returns the unsubscribe.
   */
  onOpenSetChanged(fn: OpenSetListener): () => void {
    this.openSetListeners.add(fn);
    return () => {
      this.openSetListeners.delete(fn);
    };
  }

  private emitOpenSetChanged(userId: string, change: { opened: number; closed: number }): void {
    for (const fn of this.openSetListeners) {
      try {
        fn(userId, change);
      } catch (err) {
        // A listener must never undo or fail the reconcile that already happened.
        this.logger.warn(`[trade-tracker] open-set listener failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  /**
   * Correct an OPEN tracker that was opened with no cost basis (entryPrice 0 or
   * null) once the broker reports a positive one. Before this, entryPrice was
   * written ONLY on create, so a tracker born at 0 (an overnight F&O position
   * whose cost lives in Angel's `cf*` fields) stayed at 0 for life — its whole
   * premium counted as profit in P&L, the sentinel's money block and green
   * floor, and the broker corpus. A positive entry price is never touched:
   * reconcile does not otherwise move prices, and a later partial fill must not
   * rewrite the basis the agent has been reasoning from.
   *
   * pnl/pnlPercent are recomputed off the last LTP (else the broker's). The
   * tracker stores nothing else derived from entry — the green floor is solved
   * per cycle from this row, so the repaired value flows through on its own.
   * WARN, once per repair: the next reconcile sees a positive entry and skips.
   */
  private async repairZeroEntry(userId: string, tracker: TradeTracker, item: BookItem): Promise<void> {
    if ((tracker.entryPrice ?? 0) > 0 || !(item.entryPrice > 0)) return;
    const price = tracker.lastLtp != null && tracker.lastLtp > 0 ? tracker.lastLtp : item.ltp;
    const { pnl, pnlPercent } = computePnl(item.entryPrice, price, tracker.qty, contractValueFactor(tracker.exchange, tracker.symbol));
    await this.prisma.tradeTracker.updateMany({
      // status in the predicate: a concurrent close must not be un-done into a
      // repaired-but-CLOSED row with a stale pnl.
      where: { id: tracker.id, userId, status: 'OPEN' },
      data: { entryPrice: item.entryPrice, pnl, pnlPercent },
    });
    this.logger.warn(
      `[trade-tracker] repaired tracker ${tracker.id} (${tracker.symbol} ${tracker.exchange}): ` +
        `entryPrice ${tracker.entryPrice ?? 'null'} -> ${item.entryPrice} from the broker cost; pnl ${pnl.toFixed(2)}`,
    );
  }

  /**
   * First-run / on-demand fill: snapshot the caller's current book and
   * reconcile it, so existing positions/holdings appear immediately without
   * waiting for the cron.
   */
  /**
   * SINGLE FLIGHT PER USER. The 10-min cron, the manual refresh, the adaptive
   * poll and the order stream all land here, and two reconciles of one user
   * running at once would each read the OPEN set, each miss the other's
   * create, and open a DUPLICATE tracker for the same position. So one runs at
   * a time; a request arriving mid-run queues ONE trailing run (a fill that
   * landed after the running read started must still be seen), and further
   * requests join that queued run — its options widened to the broadest asked
   * for (any full request reads holdings; any non-warm request may log in).
   */
  backfill(userId: string, opts: BackfillOptions = {}): Promise<ReconcileResult> {
    const slot = this.backfills.get(userId);
    if (!slot) return this.startBackfill(userId, { ...opts });
    if (slot.queued) {
      if (!opts.positionsOnly) slot.queued.opts.positionsOnly = false;
      if (!opts.warmOnly) slot.queued.opts.warmOnly = false;
      return slot.queued.promise;
    }
    const queuedOpts: BackfillOptions = { ...opts };
    const promise = slot.running
      .catch(() => undefined)
      .then(() => this.startBackfill(userId, queuedOpts));
    slot.queued = { opts: queuedOpts, promise };
    return promise;
  }

  /** Whether a reconcile of this user is running (or queued). The poll skips such a user. */
  isBackfilling(userId: string): boolean {
    return this.backfills.has(userId);
  }

  private startBackfill(userId: string, opts: BackfillOptions): Promise<ReconcileResult> {
    const slot: BackfillSlot = { running: Promise.resolve({ opened: 0, closed: 0, skipped: true }), queued: null };
    this.backfills.set(userId, slot);
    slot.running = this.runBackfill(userId, opts).finally(() => {
      // A queued run takes the slot over in its own startBackfill.
      if (this.backfills.get(userId) === slot && !slot.queued) this.backfills.delete(userId);
    });
    return slot.running;
  }

  private async runBackfill(userId: string, opts: BackfillOptions): Promise<ReconcileResult> {
    const { positions, holdings, skipped } = await this.snapshotBook(userId, opts);
    if (skipped) return { opened: 0, closed: 0, skipped: true };
    return this.reconcile(userId, positions, holdings, opts.positionsOnly ? { notRead: ['HOLDING'] } : {});
  }

  /**
   * Users with at least one OPEN POSITION tracker, with the exchanges those
   * positions are on (upper-cased). The adaptive poll's roster: one cheap
   * system-level query per poll, holdings excluded (a holding does not move
   * intraday by an order the way a position does).
   */
  async openPositionExchangesByUser(): Promise<Map<string, Set<string>>> {
    const rows = await this.prisma.tradeTracker.findMany({
      where: { status: 'OPEN', kind: 'POSITION' },
      select: { userId: true, exchange: true },
      distinct: ['userId', 'exchange'],
    });
    const byUser = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!r.userId || !r.exchange) continue;
      const set = byUser.get(r.userId) ?? new Set<string>();
      set.add(String(r.exchange).toUpperCase());
      byUser.set(r.userId, set);
    }
    return byUser;
  }

  /**
   * Fold a price into OPEN trackers on `target` (exchange + token). Without a
   * scope the price is market-wide and reaches every holder (the legacy sweep's
   * contract). With `{ userId }` it reaches only that user's trackers: the hub
   * prices a user's positions from that user's own session and never anyone
   * else's. Writes are DEBOUNCED: the latest LTP per (scope, instrument) is
   * flushed in a batch every {@link TICK_DEBOUNCE_MS} (design §4.1).
   */
  applyTick(target: TickTarget, ltp: number, scope?: { userId: string }): void {
    if (!target?.token || !target.exchange || !(ltp > 0)) return;
    const userId = scope?.userId ?? null;
    const exchange = target.exchange.toUpperCase();
    this.pendingTicks.set(tickKey(userId, exchange, target.token), { userId, exchange, token: target.token, ltp });
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flushTicks();
      }, TICK_DEBOUNCE_MS);
    }
  }

  /**
   * Flush all coalesced ticks. Each OPEN tracker takes the price for its own
   * exchange + token: its user's scoped (hub) price if one is pending, else the
   * market-wide one. Exposed for the poller's shutdown drain and for tests.
   */
  async flushTicks(): Promise<void> {
    if (this.pendingTicks.size === 0) return;
    const batch = new Map(this.pendingTicks);
    this.pendingTicks.clear();

    const tokens = [...new Set([...batch.values()].map((t) => t.token))];
    const open = await this.prisma.tradeTracker.findMany({
      where: { status: 'OPEN', token: { in: tokens } },
    });
    if (open.length === 0) return;

    const now = new Date();
    for (const tracker of open) {
      const exchange = String(tracker.exchange ?? '').toUpperCase();
      const tick =
        batch.get(tickKey(tracker.userId, exchange, tracker.token)) ?? batch.get(tickKey(null, exchange, tracker.token));
      if (!tick) continue;
      const patch = computeTickPatch(tracker, tick.ltp, now);
      try {
        await this.prisma.tradeTracker.updateMany({
          where: { id: tracker.id, userId: tracker.userId },
          data: patch,
        });
      } catch (err) {
        this.logger.warn(
          `applyTick flush failed for tracker ${tracker.id}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  /**
   * Distinct tokens across ALL users' OPEN trackers, MOST IMPORTANT FIRST. Used
   * by the poller to decide which tokens to subscribe to the feed and to sweep
   * for quotes. This is a deliberate system-level (cross-tenant) read from the
   * cron.
   *
   * THE ORDER IS THE POINT, and it used to be Prisma's arbitrary one.
   *
   * `MarketFeedService.subscribe` has only `PRIMARY_SLOT_MAX` (30) slots, and
   * `startFeed` fills most of them with the default universe — indices, sector
   * indices, five major stocks, five commodities — before this list is ever
   * offered. The subscribe loop then BREAKS at the cap. So this is not a list of
   * tokens to subscribe; it is a QUEUE, and everything past the first few free
   * slots silently gets no ticks at all.
   *
   * With ~50 open trades that queue was 46 holdings, 3 cash positions and one
   * NFO option in whatever order the database returned. The option lost. Its
   * `lastLtp` sat twenty-one hours cold while the trade was live, and every
   * consumer — P&L, the day's high/low, the sentinel's whole packet — read that
   * frozen number as the market.
   *
   * The ordering is the same policy the sentinel's roster states, for the same
   * reason: a derivative decays and expires, so a stale price on one is worth
   * strictly more harm than a stale price on long-term equity.
   *
   *   1. F&O before cash — it has an expiry and a premium that can go to zero.
   *   2. Positions before holdings — a position is what gets closed today.
   *   3. Otherwise the store's own order, so this is stable across passes.
   *
   * This does NOT create enough slots; it decides who gets the few that exist.
   * The real repair is to stop routing open-tracker prices through the WS pool
   * at all and sweep them with batched quotes (`fetchQuotes`), which has no
   * 30-token ceiling.
   *
   * CACHED, because the poller's `sweepQuotes` asks for this every 4 seconds —
   * ~900 times an hour — against a remote serverless Postgres (Neon) that
   * autosuspends and caps connections, for a set that only changes when a
   * position opens or closes: at most once per 10-minute reconcile. Every one of
   * those round trips returned the identical list. The cache is invalidated by
   * {@link invalidateOpenTokens} at each of those change points, with
   * {@link OPEN_TOKENS_TTL_MS} as the backstop for a missed one.
   */
  async distinctOpenTokens(): Promise<string[]> {
    const cached = this.openTokensCache;
    if (cached && Date.now() - cached.at < OPEN_TOKENS_TTL_MS) {
      // Copy: the queue's ORDER is the whole contract above, and handing a
      // caller the live array lets an in-place sort/splice silently reorder who
      // gets the 30 feed slots on every subsequent sweep.
      return [...cached.tokens];
    }

    const rows = await this.prisma.tradeTracker.findMany({
      where: { status: 'OPEN' },
      select: { token: true, symbol: true, exchange: true, kind: true },
      distinct: ['token'],
    });
    const tokens = [...rows].sort(byFeedPriority).map((r) => r.token);
    this.openTokensCache = { tokens, at: Date.now() };
    return [...tokens];
  }

  /**
   * Every OPEN tracker's instrument, GROUPED BY THE USER WHO OWNS IT, for the
   * poller's batched-quote sweep.
   *
   * This exists because {@link distinctOpenTokens} cannot answer the question the
   * REST sweep actually has to ask. That method is deliberately cross-tenant and
   * returns bare tokens, which is all the shared WebSocket pool needed — and the
   * pool is exactly what starved the KEI option for twenty-one hours, because it
   * has 30 slots and the default universe eats most of them before an open trade
   * is ever offered one.
   *
   * Batched quotes have no such ceiling, but they are not anonymous: this
   * platform has NO shared feed account, so every broker read goes over the
   * OWNING user's own Angel session. A token without its owner is unquotable, and
   * a token without its exchange cannot be put in Angel's per-exchange
   * `exchangeTokens` payload at all. Hence userId -> TokenRef[], one group per
   * broker call.
   *
   * Each group is ordered by {@link byFeedPriority} for the same reason the
   * queue is: if a broker response ever comes back short, the thing that decays
   * to zero while nobody is looking should already have been answered.
   *
   * CACHED and invalidated on the same open/close edges as
   * {@link distinctOpenTokens} — see {@link invalidateOpenTokens}.
   *
   * Derived from {@link openPositionRefsByUser}: one query and one cache serve both.
   */
  async openTrackerRefsByUser(): Promise<Map<string, TokenRef[]>> {
    const byUser = await this.openPositionRefsByUser();
    return new Map([...byUser].map(([u, refs]) => [u, refs.map((r) => ({ token: r.token, exchange: r.exchange }))]));
  }

  /**
   * Every OPEN tracker's instrument WITH its tradingsymbol, grouped by owning
   * user and ordered by {@link byFeedPriority}. The hub watches the owner's set
   * at priority 0. One token held on two exchanges is two instruments; one
   * instrument held as a POSITION and a HOLDING is one. Cached for
   * {@link OPEN_TOKENS_TTL_MS} and invalidated with the token queue.
   */
  async openPositionRefsByUser(): Promise<Map<string, PositionRef[]>> {
    const cached = this.openRefsCache;
    if (cached && Date.now() - cached.at < OPEN_TOKENS_TTL_MS) {
      return new Map([...cached.byUser].map(([u, refs]) => [u, refs.map((r) => ({ ...r }))]));
    }

    const rows = await this.prisma.tradeTracker.findMany({
      where: { status: 'OPEN' },
      select: { userId: true, token: true, symbol: true, exchange: true, kind: true },
    });

    const byUser = new Map<string, PositionRef[]>();
    for (const row of [...rows].sort(byFeedPriority)) {
      if (!row.userId || !row.token || !row.exchange) continue;
      const refs = byUser.get(row.userId) ?? [];
      const exchange = row.exchange.toUpperCase();
      if (!refs.some((r) => r.token === row.token && r.exchange.toUpperCase() === exchange)) {
        refs.push({ exchange: row.exchange, token: row.token, symbol: row.symbol || row.token });
      }
      byUser.set(row.userId, refs);
    }

    this.openRefsCache = { byUser, at: Date.now() };
    return new Map([...byUser].map(([u, refs]) => [u, refs.map((r) => ({ ...r }))]));
  }

  /**
   * M0 F1: the POSITION trackers each user CLOSED today (IST), newest exit first, while the
   * contract's venue is still open — the market hub keeps them (and their underlyings) streaming
   * under its `recent-exit` owner so re-entry logic can see the market it just left. Prod
   * 2026-11-30: LUPIN29DEC262140CE wrote no tick bar after its 13:00 exit.
   *
   * One ref per instrument (its newest exit), at most `limit` per user, never an instrument that
   * is OPEN again for that user (it is a position, not a recent exit). "Venue open" is the hub's
   * own SessionClock for the contract's exchange (holidays, MCX evening and late close); a caller
   * that already has that clock passes its `isOpen`. Uncached: the hub asks once a minute.
   */
  async recentExitRefsByUser(
    now: Date,
    limit: number,
    isOpen: (exchange: string, at: Date) => boolean = (exchange, at) => defaultSessionClock().isOpen(exchange, at),
  ): Promise<Map<string, PositionRef[]>> {
    const out = new Map<string, PositionRef[]>();
    const cap = Math.floor(limit);
    if (!(cap > 0)) return out;
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const ist = new Date(now.getTime() + IST_OFFSET_MS);
    const midnight = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST_OFFSET_MS);

    const rows = await this.prisma.tradeTracker.findMany({
      where: { status: 'CLOSED', kind: 'POSITION', exitTime: { gte: midnight, lte: now } },
      orderBy: { exitTime: 'desc' },
      select: { userId: true, token: true, symbol: true, exchange: true, exitTime: true },
    });
    if (rows.length === 0) return out;
    const open = await this.openPositionRefsByUser();
    const key = (exchange: string, token: string) => `${exchange.toUpperCase()}:${token}`;

    const newestFirst = [...rows].sort((a, b) => (b.exitTime?.getTime() ?? 0) - (a.exitTime?.getTime() ?? 0));
    for (const row of newestFirst) {
      if (!row.userId || !row.token || !row.exchange || !row.exitTime) continue;
      // Defensive: the query bounds it, but a row outside today must never be held.
      if (row.exitTime.getTime() < midnight.getTime() || row.exitTime.getTime() > now.getTime()) continue;
      // Only exchanges the hub can watch, filtered BEFORE the cap: a CDS exit must not crowd out an NFO one.
      if (!isHubExchange(row.exchange.toUpperCase())) continue;
      if (!isOpen(row.exchange.toUpperCase(), now)) continue;
      const refs = out.get(row.userId) ?? [];
      if (refs.length >= cap) continue;
      const k = key(row.exchange, row.token);
      if (refs.some((r) => key(r.exchange, r.token) === k)) continue;
      if ((open.get(row.userId) ?? []).some((r) => key(r.exchange, r.token) === k)) continue;
      refs.push({ exchange: row.exchange, token: row.token, symbol: row.symbol || row.token });
      out.set(row.userId, refs);
    }
    return out;
  }

  /**
   * Drop the cached feed queue so the next {@link distinctOpenTokens} re-reads
   * the database.
   *
   * MUST be called from every path that can change the OPEN set. A stale queue
   * does not look broken: a newly-opened position simply never reaches the feed
   * and its `lastLtp` stays at its seed price, which P&L, the day extremes and
   * the sentinel's packet all read as a real quote. Prefer invalidating
   * needlessly over reasoning about whether a given write "really" changed the
   * set — a spurious refetch costs one query, a missed one costs a blind trade.
   */
  private invalidateOpenTokens(): void {
    this.openTokensCache = null;
    // Both views of the OPEN set expire together. Dropping one and keeping the
    // other is the worst outcome available: the sweep would keep pricing a book
    // that no longer matches the queue, so a freshly-opened trade would carry a
    // seed price that every consumer reads as the market.
    this.openRefsCache = null;
  }

  /**
   * All OPEN trackers (positions and holdings) for ONE user, oldest entry
   * first. Distinct from {@link list}, which returns OPEN *and CLOSED* rows:
   * callers that poll — the trade sentinel's roster runs every heartbeat —
   * must not drag a user's whole closed-trade history along to read the open
   * book. Returns raw rows rather than the §5 DTO simply because no wire
   * contract is involved; `TradeTrackerDto` would carry these fields fine.
   */
  async listOpen(userId: string): Promise<TradeTracker[]> {
    return this.prisma.tradeTracker.findMany({
      where: { userId, status: 'OPEN' },
      orderBy: { entryTime: 'asc' },
    });
  }

  /**
   * The caller's trackers (OPEN + CLOSED), newest first, mapped to the §5 DTO.
   */
  async list(userId: string): Promise<TradeTrackerDto[]> {
    const rows = await this.prisma.tradeTracker.findMany({
      where: { userId },
      orderBy: { entryTime: 'desc' },
    });
    return rows.map(toTradeTrackerDto);
  }

  /**
   * The caller's CLOSED trackers (the persistent "sold" record), newest exit
   * first, mapped to the sold-trade DTO (2026-07-13 design).
   */
  async listSold(userId: string): Promise<SoldTradeDto[]> {
    const rows = await this.prisma.tradeTracker.findMany({
      where: { userId, status: 'CLOSED' },
      orderBy: { exitTime: 'desc' },
    });
    return rows.map(toSoldTradeDto);
  }

  /**
   * Daily OHLC series for one sold trade over its window (hold + short
   * post-exit tail; see {@link computeOhlcWindow}). Caller-scoped: the tracker
   * must belong to `userId` (else 404). A broker/data hiccup degrades to an
   * empty series (logged warn) — it never 500s the request.
   */
  async listSoldOhlc(
    userId: string,
    id: string,
  ): Promise<{ symbol: string; ohlc: DailyOhlcDto[] }> {
    const tracker = await this.prisma.tradeTracker.findFirst({
      where: { id, userId },
    });
    if (!tracker) {
      throw new NotFoundException(`Sold trade ${id} not found`);
    }

    const { from, to } = computeOhlcWindow(tracker.entryTime, tracker.exitTime);

    let candles: unknown;
    try {
      candles = await this.adapter.getHistoricalData(
        tracker.token,
        tracker.exchange,
        'ONE_DAY',
        from,
        to,
      );
    } catch (err) {
      this.logger.warn(
        `[sold-ohlc] historical fetch failed for tracker ${id} (${tracker.symbol}): ` +
          `${err instanceof Error ? err.message : err}`,
      );
      return { symbol: tracker.symbol, ohlc: [] };
    }

    if (!Array.isArray(candles)) {
      return { symbol: tracker.symbol, ohlc: [] };
    }

    const ohlc: DailyOhlcDto[] = (candles as Array<Record<string, unknown>>).map(
      (c) => ({
        date: new Date(c.timestamp as string).toISOString(),
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
      }),
    );
    return { symbol: tracker.symbol, ohlc };
  }
}
