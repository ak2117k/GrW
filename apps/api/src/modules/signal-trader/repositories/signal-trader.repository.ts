import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { contractByToken } from '../../../common/instruments/contract-by-token';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { channelSentiment, type ChannelInfoAccuracy } from '../../signal-intake/domain/sentiment';
import type { ClusterView, EntryType, InstrumentKind, SignalView } from '../domain/signal.types';
import { SIGNAL_ENTRY_VERDICT_TAG, istDayStart } from '../domain/execution';
import { PAPER_WATCH_STRATEGIES, SIGNAL_PAPER_STRATEGY, decisionTag } from '../domain/paper';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import { sessionMinuteFilter } from '../../market-hub/candles/session-sql';
import { istYmd } from '../../market-cues/fetchers/ist-dates';
// Pure files only (no MessageReaderModule import: message-reader imports signal-trader).
import { selectVerifiedNotes, type ReadingRow } from '../../message-reader/domain/notes-for-judge';
import type { Claim, ReadScope } from '../../message-reader/domain/reading.types';

const isUnique = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
type Row = Record<string, unknown>;
type LooseDelegate = { findUnique(args: unknown): Promise<Row | null> };

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v));
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim());
const up = (v: unknown) => String(v ?? '').trim().toUpperCase();

/** Option / future venues of the OI check's master reads (instruments.segment holds these too). */
const OI_DERIVATIVE_EXCHANGES = ['NFO', 'BFO', 'MCX'];

/** IST calendar day `ymd` as an instant range: covers the master's UTC- and IST-midnight expiry encodings. */
function istDayRange(ymdIst: string): { gte: Date; lt: Date } {
  const gte = new Date(`${ymdIst}T00:00:00+05:30`);
  return { gte, lt: new Date(gte.getTime() + 86_400_000) };
}

function ymd(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) {
    // Stored as a date at midnight (UTC or IST) — read the IST calendar date.
    const d = new Date(v.getTime() + 5.5 * 3_600_000);
    return d.toISOString().slice(0, 10);
  }
  const s = String(v).trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

/** A TradeSignal row (stream S) → SignalView, or null when it cannot be traded as stated. */
export function normaliseSignal(r: Row | null): SignalView | null {
  if (!r) return null;
  const kind = up(r.instrumentKind) as InstrumentKind;
  const side = up(r.side);
  const entryType = up(r.entryType) as EntryType;
  const lo = num(r.entryLow);
  const hi = num(r.entryHigh) ?? lo;
  if (!['FUT', 'CE', 'PE', 'EQ'].includes(kind)) return null;
  if (side !== 'BUY' && side !== 'SELL') return null;
  if (lo === null || hi === null || lo <= 0 || hi <= 0) return null;
  const rawTargets = Array.isArray(r.targets) ? r.targets : [];
  return {
    id: String(r.id),
    channelId: str(r.channelId),
    receivedAt: r.receivedAt instanceof Date ? r.receivedAt : null,
    underlying: up(r.underlying),
    instrumentKind: kind,
    strike: num(r.strike),
    expiry: ymd(r.expiry),
    side,
    entryLow: lo,
    entryHigh: hi,
    entryType: ['ABOVE', 'BELOW', 'AT', 'RANGE'].includes(entryType) ? entryType : 'AT',
    sl: num(r.sl),
    targets: rawTargets.map((t) => num(t)).filter((t): t is number => t !== null && t > 0),
    qty: num(r.qty),
    confidence: num(r.confidence),
    rawText: String(r.rawText ?? ''),
    horizon: r.horizon === 'BTST' || r.horizon === 'POSITIONAL' ? r.horizon : 'INTRADAY',
    callAt: callAtOf(r.tags, r.receivedAt instanceof Date ? r.receivedAt : null),
  };
}

const IST_MS = 5.5 * 3_600_000;

/**
 * The `CALL_AT:HH:MM` tag (stream S, a screenshot's own message time, IST) on the post's IST day. Null when absent,
 * unreadable, or not before the post (a time after the post is a misread, never a call from the future).
 */
export function callAtOf(tags: unknown, postedAt: Date | null): Date | null {
  if (!postedAt || !Array.isArray(tags)) return null;
  const t = tags.map(String).find((x) => x.startsWith('CALL_AT:'));
  const m = t ? /^CALL_AT:(\d{2}):(\d{2})$/.exec(t) : null;
  if (!m) return null;
  const istDay = new Date(postedAt.getTime() + IST_MS);
  const at = Date.UTC(istDay.getUTCFullYear(), istDay.getUTCMonth(), istDay.getUTCDate(), Number(m[1]), Number(m[2])) - IST_MS;
  return at <= postedAt.getTime() ? new Date(at) : null;
}

/** The first `byChannel` object anywhere in a self-review summary (stream S's CHANNEL_SIGNAL). */
/** The judge's channel-views window. */
export const CHANNEL_VIEWS_WINDOW_MS = 24 * 3_600_000;
/** channelViews.verifiedNotesSource (MESSAGE_READER=on). */
const VERIFIED_NOTES_SOURCE = 'message_readings (AI present-state check), today';
/** The verifiedNotes read never holds the judge longer than this. */
export const VERIFIED_NOTES_TIMEOUT_MS = 2_000;

export function findByChannel(summary: unknown, depth = 0): Record<string, unknown> | null {
  if (!summary || typeof summary !== 'object' || depth > 4) return null;
  const o = summary as Record<string, unknown>;
  if (o.byChannel && typeof o.byChannel === 'object' && !Array.isArray(o.byChannel)) return o.byChannel as Record<string, unknown>;
  for (const v of Object.values(o)) {
    const hit = findByChannel(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export interface DecisionClaim {
  signalId: string;
  evaluation: number;
  clusterId: string | null;
  channelId: string | null;
  userId: string | null;
  underlying: string | null;
  mode: string;
  agreeCount: number;
  conflict: boolean;
}

export interface DecisionFinish {
  gate: unknown;
  judge: unknown;
  plan: unknown;
  /** PAPER = every check + the judge said TAKE but the account could not fund it (paper trade instead). */
  decision: 'TAKE' | 'SKIP' | 'PAPER';
  skipReason: string | null;
}

/** What became of a PAPER decision's paper trade (merged into SignalDecision.plan.paper). */
export interface PaperRecord {
  status: 'OPEN' | 'PENDING' | 'FAILED';
  tradeId: string | null;
  at: string;
  trigger: 'funds_check' | 'broker_reject' | 'paper_mode';
  reason?: string;
  entryPrice?: number | null;
}

export interface PaperTradeRow {
  id: string;
  status: string;
  side: string;
  quantity: number;
  entryPrice: number | null;
  exitPrice: number | null;
  stoploss: number | null;
  target: number | null;
  pnl: number | null;
  pnlPercent: number | null;
  /** ₹ charges booked (entry leg; + exit leg once closed). pnl is GROSS: net = pnl − fees. */
  fees?: number | null;
  positionType: string;
  exitReasonTag: string | null;
  entryTags: string[];
  entryTime: Date | null;
  exitTime: Date | null;
  createdAt: Date;
  instrument: { token: string; exchange: string; symbol: string; expiry?: Date | null } | null;
}

export interface OrderClaim {
  decisionId: string;
  userId: string;
  exchange: string;
  token: string;
  tradingsymbol: string;
  qty: number;
  lots: number;
  side: string;
  productType: string;
  limitPrice: number;
  sl: number;
  targets: number[];
  orderTag: string;
  /**
   * Who places the order (re-entry watch LIVE mode, 2026-11-23). Absent / 'signal' = the signal trader, stored exactly
   * as before. 'reentry' = a live re-entry: needs `reentryWatchKey` (the per-watch cap and the no-chain rule read it).
   * 'manager' = a desk-manager entry (2026-11-26): stored via the same raw-SQL claim, no watch key needed.
   * 'plan' = an M1 trade-plan order: needs `planId` and `planIntent` (ENTRY | ADD | REENTRY), stored in plan_id /
   * plan_intent by its own raw-SQL claim (the legacy claims are byte-identical).
   */
  source?: 'signal' | 'reentry' | 'manager' | 'plan';
  reentryWatchKey?: string | null;
  planId?: string | null;
  planIntent?: string | null;
}

const PLAN_ORDER_INTENTS: ReadonlySet<string> = new Set(['ENTRY', 'ADD', 'REENTRY']);

/** Order statuses that mean "this contract may be (about to be) held". */
export const ACTIVE_ORDER_STATUSES = ['CLAIMED', 'PLACED', 'UNCERTAIN', 'FILLED', 'PARTIAL'];

@Injectable()
export class SignalTraderRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Stream S's delegates, read loosely so X compiles whether or not S's models are generated yet. */
  private delegate(name: string): LooseDelegate | null {
    const d = (this.prisma as unknown as Record<string, unknown>)[name];
    return d && typeof (d as LooseDelegate).findUnique === 'function' ? (d as LooseDelegate) : null;
  }

  async signal(signalId: string): Promise<SignalView | null> {
    const d = this.delegate('tradeSignal');
    if (!d) throw new Error('trade_signals is not available in this build (stream S model missing)');
    return normaliseSignal(await d.findUnique({ where: { id: signalId } }));
  }

  async cluster(clusterId: string | null): Promise<ClusterView | null> {
    if (!clusterId) return null;
    const d = this.delegate('signalCluster');
    if (!d) return null;
    const r = await d.findUnique({ where: { id: clusterId } });
    if (!r) return null;
    return {
      id: String(r.id),
      underlying: str(r.underlying),
      direction: str(r.direction),
      agreeCount: num(r.agreeCount) ?? 1,
      conflict: r.conflict === true,
      channelIds: Array.isArray(r.channelIds) ? r.channelIds.map(String) : [],
    };
  }

  async channelTitle(channelId: string | null): Promise<string> {
    if (!channelId) return 'unknown channel';
    const r = await this.prisma.telegramChannel.findUnique({ where: { id: channelId }, select: { title: true, username: true } }).catch(() => null);
    return r?.title || r?.username || channelId;
  }

  /** This channel's rolling stats from the newest DONE self-review run, when S publishes them. */
  async channelStats(channelId: string | null): Promise<Record<string, unknown> | null> {
    const all = await this.allChannelStats();
    if (!all || !channelId) return null;
    const v = all[channelId];
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  }

  async allChannelStats(): Promise<Record<string, unknown> | null> {
    const run = await this.prisma.selfReviewRun
      // PARTIAL = scored, AI diagnosis failed (self-review SELF_REVIEW_SCORED_STATUSES): its summary is complete.
      .findFirst({ where: { status: { in: ['DONE', 'PARTIAL'] } }, orderBy: { startedAt: 'desc' }, select: { summary: true } })
      .catch(() => null);
    return findByChannel(run?.summary ?? null);
  }

  /**
   * Telegram channels' market views (INFO items, signal-intake) on `underlying` over the last 24 h,
   * weighted by each channel's CHANNEL_INFO accuracy from the latest self-review. Read-only judge context.
   */
  async channelViews(underlying: string, now: Date, sector: string | null = null, notesOn = false): Promise<Record<string, unknown>> {
    // notesOn = MESSAGE_READER=on, decided ONCE by the caller (runJudge). Off / shadow: exactly the pre-reader
    // block, and message_readings is never read. On: each read fails on its own — a channel_infos failure keeps
    // the notes, a notes failure / timeout keeps the channel views.
    const since = new Date(now.getTime() - CHANNEL_VIEWS_WINDOW_MS);
    const infos = this.prisma.channelInfo.findMany({
      where: { postedAt: { gte: since, lte: now } },
      select: { channelId: true, postedAt: true, items: true },
      orderBy: { postedAt: 'desc' },
      take: 500,
    });
    if (!notesOn) return this.channelViewsFrom(underlying, await infos, null);
    const [notes, rows] = await Promise.all([
      this.verifiedNotesBounded(underlying, sector, now),
      infos.catch((err: unknown) => new Error(`channel_infos: ${err instanceof Error ? err.message : String(err)}`)),
    ]);
    if (rows instanceof Error) return { status: 'unavailable', reason: `channel views: ${rows.message}`, ...notes };
    return this.channelViewsFrom(underlying, rows, notes);
  }

  private async channelViewsFrom(
    underlying: string,
    rows: Parameters<typeof channelSentiment>[0],
    notes: Record<string, unknown> | null,
  ): Promise<Record<string, unknown>> {
    if (rows.length === 0) return { status: 'unavailable', reason: 'no Telegram INFO posts in the last 24 h', ...notes };
    const accuracy = (await this.allChannelStats().catch(() => null)) as Record<string, ChannelInfoAccuracy> | null;
    const all = channelSentiment(rows, accuracy);
    return {
      status: 'present',
      source: 'telegram INFO items (signal-intake channel_infos), last 24 h, weighted by channel INFO accuracy',
      underlying: all.find((x) => x.underlying === underlying) ?? null,
      others: all.filter((x) => x.underlying !== underlying).slice(0, 5),
      ...notes,
    };
  }

  /**
   * Today's AI-checked channel claims (message_readings, READ / CACHED) for the judge: MARKET, the call's sector and
   * its underlying, CONFIRMED / CONTRADICTED only (domain selectVerifiedNotes). A failed read is stated, not hidden.
   */
  /** verifiedNotes, bounded at VERIFIED_NOTES_TIMEOUT_MS: a slow read is stated, never waited on. */
  private async verifiedNotesBounded(underlying: string, sector: string | null, now: Date): Promise<Record<string, unknown>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<Record<string, unknown>>((resolve) => {
      timer = setTimeout(
        () => resolve({ verifiedNotes: [], verifiedNotesSource: VERIFIED_NOTES_SOURCE, verifiedNotesUnavailable: `timed out after ${VERIFIED_NOTES_TIMEOUT_MS} ms` }),
        VERIFIED_NOTES_TIMEOUT_MS,
      );
      timer.unref?.();
    });
    try {
      return await Promise.race([this.verifiedNotes(underlying, sector, now), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async verifiedNotes(underlying: string, sector: string | null, now: Date): Promise<Record<string, unknown>> {
    const base = { verifiedNotesSource: VERIFIED_NOTES_SOURCE };
    try {
      const readings = await this.prisma.messageReading.findMany({
        where: { sessionDate: istYmd(now), status: { in: ['READ', 'CACHED'] }, postedAt: { lte: now } },
        select: { messageId: true, channelId: true, postedAt: true, scope: true, claims: true, summary: true },
      });
      const ids = [...new Set(readings.map((r) => r.channelId))];
      const channels = ids.length
        ? await this.prisma.telegramChannel.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } })
        : [];
      const titles = new Map(channels.map((c) => [c.id, c.title]));
      const rows: ReadingRow[] = readings
        .filter((r) => r.scope === 'MARKET' || r.scope === 'SECTOR' || r.scope === 'INSTRUMENT')
        .map((r) => ({
          messageId: r.messageId,
          channelId: r.channelId,
          channelTitle: titles.get(r.channelId) ?? r.channelId,
          postedAt: r.postedAt,
          scope: r.scope as ReadScope,
          claims: Array.isArray(r.claims) ? (r.claims as unknown as Claim[]) : [],
          summary: r.summary,
        }));
      return { verifiedNotes: selectVerifiedNotes(rows, { underlying: up(underlying), sector: sector ? up(sector) : null, now }), ...base };
    } catch (err) {
      return { verifiedNotes: [], ...base, verifiedNotesUnavailable: `message_readings: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  decisionsFor(signalId: string) {
    return this.prisma.signalDecision.findMany({ where: { signalId }, orderBy: { evaluation: 'asc' } });
  }

  /** Claim-before-work: one PENDING row per (signal, evaluation). null = already claimed. */
  async claimDecision(c: DecisionClaim): Promise<string | null> {
    try {
      const row = await this.prisma.signalDecision.create({
        data: { ...c, status: 'PENDING' },
        select: { id: true },
      });
      return row.id;
    } catch (err) {
      if (isUnique(err)) return null;
      throw err;
    }
  }

  /**
   * 2026-11-16: a claimed evaluation that never finished (status PENDING, no decision) blocked the
   * serial queue all day. Rows claimed before `before` and still undecided are closed as
   * SKIP 'evaluation_timeout'. Armed triggers (decision 'PENDING') are untouched. Returns the count.
   */
  async expireStuckDecisions(before: Date): Promise<number> {
    const r = await this.prisma.signalDecision.updateMany({
      where: { status: 'PENDING', decision: null, createdAt: { lt: before } },
      data: { status: 'DONE', decidedAt: new Date(), decision: 'SKIP', skipReason: 'evaluation_timeout' },
    });
    return r.count;
  }

  async finishDecision(id: string, f: DecisionFinish): Promise<void> {
    await this.prisma.signalDecision.update({
      where: { id },
      data: {
        status: 'DONE',
        decidedAt: new Date(),
        gate: (f.gate ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        judge: (f.judge ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        plan: (f.plan ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        decision: f.decision,
        skipReason: f.skipReason,
      },
    });
  }

  /** TAKE decisions today (IST) in this mode — counted from the DB, never from memory. */
  tradesToday(mode: string, now: Date): Promise<number> {
    return this.prisma.signalDecision.count({ where: { mode, decision: 'TAKE', decidedAt: { gte: istDayStart(now) } } });
  }

  /** ₹ LOSS (positive; 0 when net green) of today's signal trades: realised + open, off their trackers. */
  async signalLossToday(now: Date): Promise<number> {
    const orders = await this.prisma.signalOrder.findMany({
      where: { createdAt: { gte: istDayStart(now) }, trackerId: { not: null } },
      select: { trackerId: true },
    });
    const ids = [...new Set(orders.map((o) => o.trackerId as string))];
    if (ids.length === 0) return 0;
    const trackers = await this.prisma.tradeTracker.findMany({ where: { id: { in: ids } }, select: { pnl: true } });
    const net = trackers.reduce((s, t) => s + (t.pnl ?? 0), 0);
    return net < 0 ? -net : 0;
  }

  // ---- pending triggers (BUY ABOVE / SELL BELOW not reached yet) ----

  /**
   * Arm a trigger: decision 'PENDING', status stays 'PENDING' (not DONE) so a re-emitted signal.ready
   * never evaluates it twice; plan.trigger carries the restart-safe watch state. Conditional on the
   * row still being an unfinished claim.
   */
  async armTrigger(id: string, f: { gate: unknown; judge: unknown; plan: unknown }): Promise<boolean> {
    const r = await this.prisma.signalDecision.updateMany({
      where: { id, status: 'PENDING', decision: null },
      data: {
        decision: 'PENDING',
        gate: (f.gate ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        judge: (f.judge ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        plan: (f.plan ?? Prisma.JsonNull) as Prisma.InputJsonValue,
      },
    });
    return r.count === 1;
  }

  /**
   * A fired trigger put back to waiting (pre-send slip): gate, judge (with this try's timings) and plan of a row that
   * is still an armed trigger. false = the row is no longer an armed trigger (decided elsewhere): do not watch it.
   */
  async rearmTrigger(id: string, f: { gate: unknown; judge: unknown; plan: unknown }): Promise<boolean> {
    const r = await this.prisma.signalDecision.updateMany({
      where: { id, status: 'PENDING', decision: 'PENDING' },
      data: {
        gate: (f.gate ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        judge: (f.judge ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        plan: (f.plan ?? Prisma.JsonNull) as Prisma.InputJsonValue,
      },
    });
    return r.count === 1;
  }

  /** Persist the latest watch state (last LTP / check time) of an armed trigger. */
  async touchTrigger(id: string, plan: unknown): Promise<void> {
    await this.prisma.signalDecision.updateMany({
      where: { id, status: 'PENDING', decision: 'PENDING' },
      data: { plan: plan as Prisma.InputJsonValue },
    });
  }

  /** Every armed trigger (resumed after a restart). */
  pendingTriggers() {
    return this.prisma.signalDecision.findMany({ where: { status: 'PENDING', decision: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: 50 });
  }

  pendingTriggerCount(): Promise<number> {
    return this.prisma.signalDecision.count({ where: { status: 'PENDING', decision: 'PENDING' } });
  }

  async clusterTaken(clusterId: string | null): Promise<boolean> {
    if (!clusterId) return false;
    const n = await this.prisma.signalDecision.count({ where: { clusterId, decision: 'TAKE' } });
    return n > 0;
  }

  /** An OPEN tracker on the contract, or one of our orders on it that may be live. */
  async holding(userId: string, token: string, now: Date): Promise<boolean> {
    const [tracker, order] = await Promise.all([
      this.prisma.tradeTracker.findFirst({ where: { userId, token, status: 'OPEN' }, select: { id: true } }),
      this.prisma.signalOrder.findFirst({
        where: { token, createdAt: { gte: istDayStart(now) }, status: { in: ['CLAIMED', 'PLACED', 'UNCERTAIN'] } },
        select: { id: true },
      }),
    ]);
    return tracker !== null || order !== null;
  }

  /** Claim-before-send: one CLAIMED order per decision. null = already claimed (never a second order). */
  async claimOrder(o: OrderClaim): Promise<string | null> {
    const { source, reentryWatchKey, planId, planIntent, ...base } = o;
    if (source === 'plan' || (planId !== undefined && planId !== null) || (planIntent !== undefined && planIntent !== null)) {
      return this.claimPlanOrder(base, planId ?? null, planIntent ?? null, reentryWatchKey ?? null);
    }
    if (source === 'reentry' || source === 'manager' || (reentryWatchKey !== undefined && reentryWatchKey !== null)) {
      return this.claimReentryOrder(base, source ?? 'reentry', reentryWatchKey ?? null);
    }
    try {
      const row = await this.prisma.signalOrder.create({
        data: { ...base, targets: base.targets as Prisma.InputJsonValue, orderType: 'LIMIT', status: 'CLAIMED' },
        select: { id: true },
      });
      return row.id;
    } catch (err) {
      if (isUnique(err)) return null;
      throw err;
    }
  }

  /**
   * The claim of a live re-entry order: the same CLAIMED LIMIT row, plus source + reentry_watch_key, in ONE atomic
   * INSERT (raw SQL: the columns are newer than some generated clients). A row with this decision id already there
   * ⇒ null (never a second order). A 'reentry' claim without a watch key throws BEFORE anything is sent.
   */
  /**
   * The claim of a plan order (M1 Task 11): the same CLAIMED LIMIT row with source 'plan', plan_id and plan_intent in ONE
   * atomic INSERT. A row with this decision id already there ⇒ null. No planId / an intent other than ENTRY | ADD |
   * REENTRY throws BEFORE anything is sent (the re-entry day count and the ADD hand-off read these columns).
   */
  private async claimPlanOrder(o: Omit<OrderClaim, 'source' | 'reentryWatchKey' | 'planId' | 'planIntent'>, planId: string | null, planIntent: string | null, watchKey: string | null): Promise<string | null> {
    if (!(typeof planId === 'string' && planId.trim() !== '')) {
      throw new Error('claimOrder: a plan order needs its planId — nothing claimed, nothing sent');
    }
    if (!(typeof planIntent === 'string' && PLAN_ORDER_INTENTS.has(planIntent))) {
      throw new Error(`claimOrder: plan intent '${String(planIntent)}' is not ENTRY | ADD | REENTRY — nothing claimed, nothing sent`);
    }
    const id = randomUUID();
    const targets = JSON.stringify(o.targets ?? []);
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "signal_orders" ("id", "decision_id", "user_id", "exchange", "token", "tradingsymbol", "qty", "lots", "side", "order_type",
        "product_type", "limit_price", "sl", "targets", "order_tag", "status", "source", "reentry_watch_key", "plan_id", "plan_intent", "created_at", "updated_at")
      VALUES (${id}, ${o.decisionId}, ${o.userId}, ${o.exchange}, ${o.token}, ${o.tradingsymbol}, ${o.qty}::int, ${o.lots}::int, ${o.side}, 'LIMIT',
        ${o.productType}, ${o.limitPrice}::float8, ${o.sl}::float8, ${targets}::jsonb, ${o.orderTag}, 'CLAIMED', 'plan', ${watchKey}, ${planId}, ${planIntent}, now(), now())
      ON CONFLICT ("decision_id") DO NOTHING
      RETURNING "id"`;
    return rows[0]?.id ? String(rows[0].id) : null;
  }

  private async claimReentryOrder(o: Omit<OrderClaim, 'source' | 'reentryWatchKey' | 'planId' | 'planIntent'>, source: 'signal' | 'reentry' | 'manager', watchKey: string | null): Promise<string | null> {
    if (source === 'reentry' && !(typeof watchKey === 'string' && watchKey.trim() !== '')) {
      throw new Error('claimOrder: a re-entry order needs its reentryWatchKey — nothing claimed, nothing sent');
    }
    const id = randomUUID();
    const targets = JSON.stringify(o.targets ?? []);
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "signal_orders" ("id", "decision_id", "user_id", "exchange", "token", "tradingsymbol", "qty", "lots", "side", "order_type",
        "product_type", "limit_price", "sl", "targets", "order_tag", "status", "source", "reentry_watch_key", "created_at", "updated_at")
      VALUES (${id}, ${o.decisionId}, ${o.userId}, ${o.exchange}, ${o.token}, ${o.tradingsymbol}, ${o.qty}::int, ${o.lots}::int, ${o.side}, 'LIMIT',
        ${o.productType}, ${o.limitPrice}::float8, ${o.sl}::float8, ${targets}::jsonb, ${o.orderTag}, 'CLAIMED', ${source}, ${watchKey}, now(), now())
      ON CONFLICT ("decision_id") DO NOTHING
      RETURNING "id"`;
    return rows[0]?.id ? String(rows[0].id) : null;
  }

  async updateOrder(id: string, data: Prisma.SignalOrderUpdateInput): Promise<void> {
    await this.prisma.signalOrder.update({ where: { id }, data });
  }

  /** Orders sent but not yet settled — resumed after a restart. */
  pendingOrders(now: Date) {
    return this.prisma.signalOrder.findMany({ where: { status: 'PLACED', createdAt: { gte: istDayStart(now) } } });
  }

  findOpenTracker(userId: string, token: string) {
    return this.prisma.tradeTracker.findFirst({ where: { userId, token, kind: 'POSITION', status: 'OPEN' } });
  }

  /**
   * The signal's plan as the sentinel's thesis. Source USER: a stated thesis outranks inference
   * permanently (SentinelThesisRepository's precedence rule), so the judge measures the trade against
   * the signal's own SL/target.
   */
  async writeThesis(t: { trackerId: string; userId: string; direction: 'LONG' | 'SHORT'; reason: string; levelPrice: number; targetPrice: number | null; invalidation: number }): Promise<void> {
    const data = { direction: t.direction, reason: t.reason, levelPrice: t.levelPrice, targetPrice: t.targetPrice, invalidation: t.invalidation, source: 'USER' };
    try {
      await this.prisma.sentinelThesis.create({ data: { trackerId: t.trackerId, userId: t.userId, ...data } });
    } catch (err) {
      if (!isUnique(err)) throw err;
      await this.prisma.sentinelThesis.updateMany({ where: { trackerId: t.trackerId, userId: t.userId }, data });
    }
  }

  /** A channel follow-up appended to the thesis reason — the sentinel reads it in its next packet. */
  async appendThesisNote(trackerId: string, userId: string, note: string): Promise<boolean> {
    const row = await this.prisma.sentinelThesis.findFirst({ where: { trackerId, userId }, select: { reason: true } });
    if (!row) return false;
    const reason = `${row.reason}\n${note}`.slice(-2000);
    await this.prisma.sentinelThesis.updateMany({ where: { trackerId, userId }, data: { reason } });
    return true;
  }

  /**
   * The signal SL as an explicit exit trigger: a HOLD verdict carrying `exitTrigger`, which the
   * sentinel-executor's TriggerWatchService arms (its only supported entry point). Tagged
   * SIGNAL_ENTRY so the live cycle does not count it as a judgement (recentForTracker liveOnly).
   */
  async recordSlVerdict(v: {
    userId: string;
    trackerId: string;
    symbol: string;
    reason: string;
    invalidationPoint: string;
    exitTrigger: Record<string, unknown>;
    packet: Record<string, unknown>;
  }): Promise<string> {
    const row = await this.prisma.sentinelVerdict.create({
      data: {
        userId: v.userId,
        trackerId: v.trackerId,
        symbol: v.symbol,
        verdict: 'HOLD',
        confidence: 'high',
        thesisStatus: 'INTACT',
        recoveryAvailable: false,
        reason: v.reason,
        evidence: [] as Prisma.InputJsonValue,
        invalidationPoint: v.invalidationPoint,
        reviewInSec: 0,
        packet: v.packet as Prisma.InputJsonValue,
        promptVersion: 'signal-trader-v1',
        triggeredBy: [SIGNAL_ENTRY_VERDICT_TAG] as Prisma.InputJsonValue,
        netPnl: 0,
        greenFloor: null,
        exitTrigger: v.exitTrigger as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    return row.id;
  }

  /** The SignalOrder (and its tracker) for a signal, if it was traded. */
  async orderForSignal(signalId: string) {
    const decisions = await this.prisma.signalDecision.findMany({ where: { signalId, decision: 'TAKE' }, select: { id: true } });
    if (decisions.length === 0) return null;
    return this.prisma.signalOrder.findFirst({ where: { decisionId: { in: decisions.map((d) => d.id) } }, orderBy: { createdAt: 'desc' } });
  }

  // ---- PAPER (no funds) ----

  /**
   * The owner's `paperOnNoFunds` setting, stored on the app's settings row (user_settings — the
   * same row SettingsService.getSettings serves). Default ON when the row is absent or unreadable.
   */
  async paperOnNoFunds(): Promise<boolean> {
    try {
      const row = await this.prisma.userSettings.findFirst({ select: { signalPaperOnNoFunds: true } });
      return row ? row.signalPaperOnNoFunds !== false : true;
    } catch {
      return true;
    }
  }

  /** Persist the toggle on the existing settings row (never creates a second row). false = no row yet. */
  async setPaperOnNoFunds(enabled: boolean): Promise<boolean> {
    const row = await this.prisma.userSettings.findFirst({ select: { id: true } });
    if (!row) return false;
    await this.prisma.userSettings.update({ where: { id: row.id }, data: { signalPaperOnNoFunds: enabled } });
    return true;
  }

  /**
   * Broker rejected a TAKE's entry for funds → turn the decision into PAPER, at most once: the
   * conditional update (decision still 'TAKE') is the claim. The rejection is appended to the gate.
   */
  async claimPaperFallback(decisionId: string, check: Record<string, unknown>): Promise<boolean> {
    const row = await this.prisma.signalDecision.findUnique({ where: { id: decisionId }, select: { decision: true, gate: true } });
    if (!row || row.decision !== 'TAKE') return false;
    const gate = [...(Array.isArray(row.gate) ? (row.gate as unknown[]) : []), check];
    const r = await this.prisma.signalDecision.updateMany({
      where: { id: decisionId, decision: 'TAKE' },
      data: { decision: 'PAPER', skipReason: 'insufficient_funds', gate: gate as Prisma.InputJsonValue },
    });
    return r.count === 1;
  }

  /** Merge the paper outcome into the decision's plan JSON (`plan.paper`). */
  async recordPaper(decisionId: string, paper: PaperRecord): Promise<void> {
    const row = await this.prisma.signalDecision.findUnique({ where: { id: decisionId }, select: { plan: true } });
    const plan = row?.plan && typeof row.plan === 'object' && !Array.isArray(row.plan) ? (row.plan as Record<string, unknown>) : {};
    await this.prisma.signalDecision.update({ where: { id: decisionId }, data: { plan: { ...plan, paper } as unknown as Prisma.InputJsonValue } });
  }

  private readonly paperSelect = {
    id: true, status: true, side: true, quantity: true, entryPrice: true, exitPrice: true, stoploss: true, target: true,
    pnl: true, pnlPercent: true, fees: true, positionType: true, exitReasonTag: true, entryTags: true, entryTime: true, exitTime: true, createdAt: true,
    instrument: { select: { token: true, exchange: true, symbol: true, expiry: true } },
  } as const;

  /** The paper trade already opened for a decision (idempotency backstop). */
  paperTradeFor(decisionId: string): Promise<PaperTradeRow | null> {
    return this.prisma.trade.findFirst({
      where: { strategy: SIGNAL_PAPER_STRATEGY, isPaperTrade: true, entryTags: { has: decisionTag(decisionId) } },
      select: this.paperSelect,
    }) as Promise<PaperTradeRow | null>;
  }

  paperTradesFor(decisionIds: string[]): Promise<PaperTradeRow[]> {
    if (decisionIds.length === 0) return Promise.resolve([]);
    return this.prisma.trade.findMany({
      where: { strategy: SIGNAL_PAPER_STRATEGY, isPaperTrade: true, entryTags: { hasSome: decisionIds.map(decisionTag) } },
      select: this.paperSelect,
      take: 500,
    }) as Promise<PaperTradeRow[]>;
  }

  /** Open tagged paper trades — the paper SL/target watch. */
  openPaperTrades(): Promise<PaperTradeRow[]> {
    return this.prisma.trade.findMany({
      where: { strategy: { in: [...PAPER_WATCH_STRATEGIES] }, isPaperTrade: true, status: 'OPEN' },
      select: this.paperSelect,
      take: 200,
    }) as Promise<PaperTradeRow[]>;
  }

  /** The judge record of a decision (learning mode reads its aiDecision when the trade closes). */
  async decisionJudge(decisionId: string): Promise<unknown> {
    return (await this.prisma.signalDecision.findUnique({ where: { id: decisionId }, select: { judge: true } }))?.judge ?? null;
  }

  async recordAiCheck(decisionId: string, check: unknown): Promise<void> {
    await this.prisma.signalDecision.update({ where: { id: decisionId }, data: { aiCheck: check as Prisma.InputJsonValue } });
  }

  /** Stored AI checks since `since` (the learning-mode scorecard). */
  async aiChecksSince(since: Date): Promise<unknown[]> {
    const rows = await this.prisma.signalDecision.findMany({ where: { createdAt: { gte: since }, aiCheck: { not: Prisma.DbNull } }, select: { aiCheck: true }, take: 1000 });
    return rows.map((r) => r.aiCheck);
  }

  // ---- fair AI check (domain/fair-score): database reads only ----

  /** What the fair check needs beyond the closed trade: the decision's records, the contract's master row, the shadow STOP. */
  async fairScoreFacts(decisionId: string, tradeId: string): Promise<{
    judge: unknown;
    plan: unknown;
    underlying: string | null;
    instrument: { strike: number | null; optionType: string | null; name: string | null; expiry: Date | null; exchange: string; token: string; symbol: string } | null;
    shadowStop: { ts: number; price: number } | null;
  }> {
    const [d, t, stop] = await Promise.all([
      this.prisma.signalDecision.findUnique({ where: { id: decisionId }, select: { judge: true, plan: true, underlying: true } }),
      this.prisma.trade.findUnique({ where: { id: tradeId }, select: { instrument: { select: { strike: true, optionType: true, name: true, expiry: true, exchange: true, token: true, symbol: true } } } }),
      this.prisma.paperExitShadow.findFirst({ where: { tradeId, rule: 'STOP', wouldExitAt: { not: null } }, select: { wouldExitAt: true, price: true } }),
    ]);
    const i = t?.instrument ?? null;
    return {
      judge: d?.judge ?? null,
      plan: d?.plan ?? null,
      underlying: d?.underlying ?? i?.name ?? null,
      instrument: i ? { strike: i.strike ?? null, optionType: i.optionType ?? null, name: i.name ?? null, expiry: i.expiry ?? null, exchange: i.exchange, token: i.token, symbol: i.symbol } : null,
      shadowStop: stop?.wouldExitAt && typeof stop.price === 'number' ? { ts: stop.wouldExitAt.getTime(), price: stop.price } : null,
    };
  }

  /**
   * The hub's tick-built 1-minute bars (candles_1m) — the stored price path. Session minutes only (market-hub
   * session-sql, 2026-11-24): the judge's N1/N5 and extremeSince never see the NSE pre-open or flat off-hours bars.
   */
  async hubMinuteBars(exchange: string, token: string, from: Date, to: Date): Promise<Array<{ ts: number; open: number; high: number; low: number; close: number }>> {
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT ts, open, high, low, close FROM "candles_1m"
      WHERE exchange = ${exchange} AND token = ${token}
        AND ts >= ${from.toISOString()}::timestamptz AND ts <= ${to.toISOString()}::timestamptz${sessionMinuteFilter(exchange)}
      ORDER BY ts`;
    return rows
      .map((r) => ({ ts: (r.ts as Date).getTime(), open: num(r.open) ?? 0, high: num(r.high) ?? 0, low: num(r.low) ?? 0, close: num(r.close) ?? 0 }))
      .filter((b) => b.low > 0 && b.high >= b.low);
  }

  /**
   * The hub's candles_1m rolled up to 15-minute bars (IST quarter-hours: 5h30 is a multiple of 15 min,
   * so the UTC epoch origin lines up with 09:15 / 09:00), oldest first. The trend tag's source; the
   * rows a bucket may hold are capped by the window, never the broker. Session minutes only (session-sql).
   */
  async hub15mBars(exchange: string, token: string, from: Date, to: Date): Promise<Array<{ ts: number; open: number; high: number; low: number; close: number }>> {
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT date_bin('15 minutes', ts, TIMESTAMPTZ '1970-01-01 00:00:00+00') AS b,
             (array_agg(open ORDER BY ts))[1] AS open, max(high) AS high, min(low) AS low,
             (array_agg(close ORDER BY ts DESC))[1] AS close
      FROM "candles_1m"
      WHERE exchange = ${exchange} AND token = ${token}
        AND ts >= ${from.toISOString()}::timestamptz AND ts <= ${to.toISOString()}::timestamptz
        AND low > 0 AND high >= low${sessionMinuteFilter(exchange)}
      GROUP BY b
      ORDER BY b`;
    return rows.map((r) => ({ ts: (r.b as Date).getTime(), open: num(r.open) ?? 0, high: num(r.high) ?? 0, low: num(r.low) ?? 0, close: num(r.close) ?? 0 }));
  }

  /** Newest `limit` persisted 15m bars of the instrument (`candles`, the scorecard's backfill) before `before`, oldest first. */
  async stored15mBars(exchange: string, token: string, limit: number, before: Date): Promise<Array<{ ts: number; open: number; high: number; low: number; close: number }>> {
    const inst = await contractByToken(this.prisma, exchange, token, { at: before });
    if (!inst) return [];
    const rows = await this.prisma.candle.findMany({
      where: { instrumentId: inst.id, timeframe: '15m', timestamp: { lt: before } },
      select: { timestamp: true, open: true, high: true, low: true, close: true },
      orderBy: { timestamp: 'desc' },
      take: limit,
    });
    return rows.reverse().map((r) => ({ ts: r.timestamp.getTime(), open: r.open, high: r.high, low: r.low, close: r.close }));
  }

  /**
   * The trend tag on the decision (domain/trend-tag), record only. Raw SQL so it writes the column
   * whether or not this build's Prisma client was generated with it.
   */
  async recordTrend(decisionId: string, trend: unknown): Promise<void> {
    await this.prisma.$executeRaw`UPDATE "signal_decisions" SET "trend" = ${JSON.stringify(trend)}::jsonb WHERE id = ${decisionId}`;
  }

  /**
   * The underlying's own price line (market-hub INDEX_UNDERLYINGS for an index; the nearest live future
   * of the same name on MCX; the NSE cash line for a stock). null when the master has none.
   */
  async underlyingRef(underlying: string, exchange: string, at: Date): Promise<{ exchange: string; token: string; symbol: string } | null> {
    const u = up(underlying);
    const index = INDEX_UNDERLYINGS[u];
    if (index) return { exchange: index.exchange, token: index.token, symbol: index.symbol };
    if (up(exchange) === 'MCX') {
      const f = await this.prisma.instrument.findFirst({
        where: { name: u, exchange: 'MCX', symbol: { endsWith: 'FUT' }, expiry: { gte: new Date(at.getTime() - 86_400_000) } },
        orderBy: { expiry: 'asc' },
        select: { exchange: true, token: true, symbol: true },
      });
      return f ?? null;
    }
    for (const symbol of [`${u}-EQ`, u]) {
      const r = await this.prisma.instrument.findFirst({ where: { symbol, exchange: 'NSE' }, select: { exchange: true, token: true, symbol: true } });
      if (r) return r;
    }
    return null;
  }

  // ---- OI check at the paper open (domain/oi-check): database reads only, never the broker ----

  async recordOiCheck(decisionId: string, check: unknown): Promise<void> {
    await this.prisma.signalDecision.update({ where: { id: decisionId }, data: { oiCheck: check as Prisma.InputJsonValue } });
  }

  /** IST expiry dates (YYYY-MM-DD, ascending) of `name`'s active options on or after `from`. */
  async optionExpiries(name: string, from: Date): Promise<string[]> {
    const rows = await this.prisma.instrument.findMany({
      where: { name: name.toUpperCase(), exchange: { in: OI_DERIVATIVE_EXCHANGES }, optionType: { in: ['CE', 'PE'] }, isActive: true, expiry: { gte: from } },
      select: { expiry: true },
      distinct: ['expiry'],
      orderBy: { expiry: 'asc' },
    });
    return [...new Set(rows.map((r) => ymd(r.expiry)).filter((x): x is string => !!x))];
  }

  /** `name`'s option contracts expiring on IST date `expiry` (either master midnight convention). */
  async optionContracts(name: string, expiry: string): Promise<Array<{ instrumentId: string; strike: number; optionType: 'CE' | 'PE' }>> {
    const rows = await this.prisma.instrument.findMany({
      where: { name: name.toUpperCase(), exchange: { in: OI_DERIVATIVE_EXCHANGES }, optionType: { in: ['CE', 'PE'] }, expiry: istDayRange(expiry) },
      select: { id: true, strike: true, optionType: true },
      take: 2000,
    });
    return rows
      .filter((r) => r.strike !== null && (r.optionType === 'CE' || r.optionType === 'PE'))
      .map((r) => ({ instrumentId: r.id, strike: Number(r.strike), optionType: r.optionType as 'CE' | 'PE' }));
  }

  /** `name`'s nearest active future expiring on or after `from` (the current month). */
  async nearestFuture(name: string, from: Date): Promise<{ instrumentId: string; symbol: string; exchange: string; token: string } | null> {
    const r = await this.prisma.instrument.findFirst({
      where: { name: name.toUpperCase(), exchange: { in: OI_DERIVATIVE_EXCHANGES }, optionType: null, symbol: { endsWith: 'FUT' }, isActive: true, expiry: { gte: from } },
      orderBy: { expiry: 'asc' },
      select: { id: true, symbol: true, exchange: true, token: true },
    });
    return r ? { instrumentId: r.id, symbol: r.symbol, exchange: r.exchange, token: r.token } : null;
  }

  /** `name`'s active MCX futures expiring on or after `from`, nearest first (an MCX option's underlying is one of them). */
  async mcxFutures(name: string, from: Date): Promise<Array<{ exchange: string; token: string; symbol: string; expiry: string }>> {
    const rows = await this.prisma.instrument.findMany({
      where: { name: name.toUpperCase(), exchange: 'MCX', optionType: null, symbol: { endsWith: 'FUT' }, isActive: true, expiry: { gte: from } },
      orderBy: { expiry: 'asc' },
      select: { exchange: true, token: true, symbol: true, expiry: true },
      take: 6,
    });
    return rows.map((r) => ({ exchange: r.exchange, token: r.token, symbol: r.symbol, expiry: ymd(r.expiry) })).filter((r): r is { exchange: string; token: string; symbol: string; expiry: string } => !!r.expiry);
  }

  /**
   * The NEWEST oi_snapshots capture of `ids` at or after `since`: every row stamped with that capture's
   * timestamp (the hub's snapshot job writes one chain's rows with one timestamp). null when none.
   */
  async latestOiCapture(ids: string[], since: Date): Promise<{ at: Date; rows: Array<{ instrumentId: string; oi: number; oiChange: number | null; volume: number; ltp: number | null }> } | null> {
    if (ids.length === 0) return null;
    const rows = await this.prisma.$queryRaw<Array<{ instrumentId: string; oi: bigint; oiChange: bigint | null; volume: bigint; ltp: number | null; timestamp: Date }>>`
      SELECT "instrumentId", "oi", "oiChange", "volume", "ltp", "timestamp" FROM "oi_snapshots"
      WHERE "instrumentId" IN (${Prisma.join(ids)})
        AND "timestamp" = (
          SELECT MAX("timestamp") FROM "oi_snapshots"
          WHERE "instrumentId" IN (${Prisma.join(ids)}) AND "timestamp" >= ${since}
        )`;
    if (rows.length === 0) return null;
    return {
      at: rows[0].timestamp,
      rows: rows.map((r) => ({
        instrumentId: r.instrumentId,
        oi: Number(r.oi),
        oiChange: r.oiChange === null ? null : Number(r.oiChange),
        volume: Number(r.volume),
        ltp: num(r.ltp),
      })),
    };
  }

  /** The NSE cash line of a stock (`X-EQ`, else `X`). */
  async cashRef(name: string): Promise<{ exchange: string; token: string; symbol: string } | null> {
    const n = name.toUpperCase();
    for (const symbol of [`${n}-EQ`, n]) {
      const r = await this.prisma.instrument.findFirst({ where: { symbol, exchange: 'NSE' }, select: { exchange: true, token: true, symbol: true } });
      if (r) return r;
    }
    return null;
  }

  /** oi_snapshots rows of `ids` inside any of the windows (oi as a number). */
  async oiRows(ids: string[], windows: Array<[Date, Date]>): Promise<Array<{ instrumentId: string; oi: number; at: Date }>> {
    if (ids.length === 0 || windows.length === 0) return [];
    const rows = await this.prisma.oISnapshot.findMany({
      where: { instrumentId: { in: ids }, OR: windows.map(([gte, lte]) => ({ timestamp: { gte, lte } })) },
      select: { instrumentId: true, oi: true, timestamp: true },
      take: 20_000,
    });
    return rows.map((r) => ({ instrumentId: r.instrumentId, oi: Number(r.oi), at: r.timestamp }));
  }

  /**
   * One instrument's oi_snapshots LTPs (the price from the same quote that read the OI; column added by
   * migration 20261029190000_oi_snapshot_ltp). Raw SQL so this module does not depend on that column at
   * compile time; [] when the column is absent or empty (the caller falls back to candles_1m).
   */
  async oiLtps(instrumentId: string, from: Date, to: Date): Promise<Array<{ at: Date; close: number }>> {
    try {
      const rows = await this.prisma.$queryRaw<Array<{ timestamp: Date; ltp: number }>>`
        SELECT "timestamp", "ltp" FROM "oi_snapshots"
        WHERE "instrumentId" = ${instrumentId} AND "ltp" IS NOT NULL AND "timestamp" >= ${from} AND "timestamp" <= ${to}
        ORDER BY "timestamp"`;
      return rows.map((r) => ({ at: r.timestamp, close: Number(r.ltp) })).filter((r) => r.close > 0);
    } catch {
      return [];
    }
  }

  /** The newest chain snapshot's spot for `underlying` captured at or after `since`; null when none. */
  async chainSpotSince(underlying: string, since: Date): Promise<number | null> {
    const r = await this.prisma.optionChainSnapshot.findFirst({
      where: { underlying: underlying.toUpperCase(), capturedAt: { gte: since } },
      orderBy: { capturedAt: 'desc' },
      select: { spotPrice: true },
    });
    const v = r ? Number(r.spotPrice) : null;
    return v !== null && v > 0 ? v : null;
  }

  /** The hub's tick-built 1m closes (candles_1m) of one instrument in [from, to], session minutes only (session-sql). */
  async minuteCloses(exchange: string, token: string, from: Date, to: Date): Promise<Array<{ at: Date; close: number }>> {
    const rows = await this.prisma.$queryRaw<Array<{ ts: Date; close: number }>>`
      SELECT ts, close FROM "candles_1m"
      WHERE exchange = ${exchange} AND token = ${token}
        AND ts >= ${from.toISOString()}::timestamptz AND ts <= ${to.toISOString()}::timestamptz${sessionMinuteFilter(exchange)}
      ORDER BY ts`;
    return rows.map((r) => ({ at: r.ts, close: Number(r.close) }));
  }

  paperDecisionsSince(since: Date) {
    return this.prisma.signalDecision.findMany({ where: { decision: 'PAPER', createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: 200 });
  }

  // ---- read model for the page ----

  decisionsSince(since: Date) {
    return this.prisma.signalDecision.findMany({ where: { createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: 300 });
  }

  ordersSince(since: Date) {
    return this.prisma.signalOrder.findMany({ where: { createdAt: { gte: since } }, orderBy: { createdAt: 'desc' }, take: 200 });
  }

  async trackersByIds(ids: string[]): Promise<Array<{ id: string; status: string; lastLtp: number | null; pnl: number | null; exitPrice: number | null }>> {
    if (ids.length === 0) return [];
    return this.prisma.tradeTracker.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, lastLtp: true, pnl: true, exitPrice: true } });
  }

  async channelTitles(ids: string[]): Promise<Array<{ id: string; title: string }>> {
    if (ids.length === 0) return [];
    return this.prisma.telegramChannel.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } }).catch(() => []);
  }

  // ---- paper exit shadow (docs/superpowers/specs/2026-10-28-paper-exit-shadow-design.md) ----

  /** The decision's plan (the reference stop the STOP shadow reads). */
  async decisionPlan(decisionId: string): Promise<Record<string, unknown> | null> {
    const r = await this.prisma.signalDecision.findUnique({ where: { id: decisionId }, select: { plan: true } });
    return r?.plan && typeof r.plan === 'object' && !Array.isArray(r.plan) ? (r.plan as Record<string, unknown>) : null;
  }

  shadowRows(tradeIds: string[]): Promise<ShadowRow[]> {
    if (tradeIds.length === 0) return Promise.resolve([]);
    return this.prisma.paperExitShadow.findMany({
      where: { tradeId: { in: tradeIds } },
      select: { tradeId: true, rule: true, wouldExitAt: true, price: true, detail: true },
    }) as Promise<ShadowRow[]>;
  }

  /** The running state (rule TRACK), replaced on every change. */
  async saveShadowTrack(tradeId: string, decisionId: string | null, detail: unknown): Promise<void> {
    const d = detail as Prisma.InputJsonValue;
    await this.prisma.paperExitShadow.upsert({
      where: { tradeId_rule: { tradeId, rule: 'TRACK' } },
      create: { tradeId, decisionId, rule: 'TRACK', detail: d },
      update: { detail: d },
    });
  }

  /**
   * Target trailing: the paper trade's moved SL and its next target — or null, a one-target call now on
   * its noise trail. Only an OPEN tagged paper trade is touched.
   */
  async setPaperTrail(tradeId: string, stoploss: number | null, target: number | null): Promise<void> {
    await this.prisma.trade.updateMany({
      where: { id: tradeId, strategy: { in: [...PAPER_WATCH_STRATEGIES] }, isPaperTrade: true, status: 'OPEN' },
      data: { stoploss, target },
    });
  }

  /** One open paper trade by id (the AI close re-reads it: it may have closed meanwhile). */
  openPaperTrade(tradeId: string): Promise<PaperTradeRow | null> {
    return this.prisma.trade.findFirst({
      where: { id: tradeId, strategy: { in: [...PAPER_WATCH_STRATEGIES] }, isPaperTrade: true, status: 'OPEN' },
      select: this.paperSelect,
    }) as Promise<PaperTradeRow | null>;
  }

  /**
   * AI close, night review: the HELD row follows the closed trade on its own rules (detail = the
   * follow state) until they would have closed it. Open while `wouldExitAt` is null.
   */
  async startHeldFollow(tradeId: string, decisionId: string | null, aiPnl: number, detail: unknown): Promise<void> {
    await this.prisma.paperExitShadow.upsert({
      where: { tradeId_rule: { tradeId, rule: 'HELD' } },
      create: { tradeId, decisionId, rule: 'HELD', heldPnl: aiPnl, detail: detail as Prisma.InputJsonValue },
      update: {},
    });
  }

  followingHeld(): Promise<Array<{ id: string; tradeId: string; heldPnl: number | null; detail: unknown }>> {
    return this.prisma.paperExitShadow.findMany({
      where: { rule: 'HELD', wouldExitAt: null },
      select: { id: true, tradeId: true, heldPnl: true, detail: true },
      take: 100,
    });
  }

  async updateHeld(
    id: string,
    data: { detail: unknown; done?: { at: Date; price: number; reason: string; rulePnl: number; saved: number } },
  ): Promise<void> {
    await this.prisma.paperExitShadow.update({
      where: { id },
      data: {
        detail: data.detail as Prisma.InputJsonValue,
        ...(data.done
          ? { wouldExitAt: data.done.at, price: data.done.price, reason: data.done.reason, rulePnl: data.done.rulePnl, saved: data.done.saved, settledAt: data.done.at }
          : {}),
      },
    });
  }

  /** The first time a rule would have exited — written once, never moved. */
  async saveShadowHit(tradeId: string, decisionId: string | null, rule: string, hit: { at: string; price: number; reason: string }, detail: unknown): Promise<void> {
    await this.prisma.paperExitShadow.upsert({
      where: { tradeId_rule: { tradeId, rule } },
      create: { tradeId, decisionId, rule, wouldExitAt: new Date(hit.at), price: hit.price, reason: hit.reason, detail: detail as Prisma.InputJsonValue },
      update: {},
    });
  }

  /** At the paper close: held vs each rule's gross ₹. Returns the settled hit rows. */
  async settleShadows(tradeId: string, s: { heldPnl: number; rulePnl: (price: number) => number; at: Date }): Promise<Array<{ rule: string; at: string; rulePnl: number }>> {
    const rows = await this.prisma.paperExitShadow.findMany({ where: { tradeId, settledAt: null }, select: { id: true, rule: true, wouldExitAt: true, price: true } });
    const out: Array<{ rule: string; at: string; rulePnl: number }> = [];
    for (const r of rows) {
      if (r.rule === 'TRACK') {
        await this.prisma.paperExitShadow.update({ where: { id: r.id }, data: { heldPnl: s.heldPnl, settledAt: s.at } });
        continue;
      }
      if (r.price === null || !r.wouldExitAt) continue;
      const rulePnl = s.rulePnl(r.price);
      await this.prisma.paperExitShadow.update({
        where: { id: r.id },
        data: { heldPnl: s.heldPnl, rulePnl, saved: Math.round((rulePnl - s.heldPnl) * 100) / 100, settledAt: s.at },
      });
      out.push({ rule: r.rule, at: r.wouldExitAt.toISOString(), rulePnl });
    }
    return out;
  }
}

export interface ShadowRow {
  tradeId: string;
  rule: string;
  wouldExitAt: Date | null;
  price: number | null;
  detail: unknown;
}
