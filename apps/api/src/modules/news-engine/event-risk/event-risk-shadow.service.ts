import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { BOOT_JOBS_DISABLED, bootJobsEnabled } from '../../../common/utils/boot-jobs';
import type { NewsEngineMode } from '../domain/news-engine.types';
import { NEWS_ENGINE_MODE } from '../news-engine.tokens';
import { NewsEngineRepository } from '../repositories/news-engine.repository';
import { inEventRiskWindow, type RiskEvent } from './event-risk';

/**
 * Event-risk SHADOW recorder (news engine Task 8; owner 2026-11-29: "watch the news rule to having backtest").
 *
 * Every 5 minutes it looks back over the last 2 days of entries the app made — desk-manager OPEN decisions and
 * signal-trader entries (decision TAKE = live order, PAPER = a TAKE the account could not fund) — and writes one
 * `event_risk_shadow` row per entry: `would_block` = the entry fell inside the 1-trading-day event-risk window of a
 * high-impact event for its underlying (event-risk.ts). It then fills `outcome_pnl` once the entry's trade has closed
 * (realised P&L as stored — gross, like trades.pnl / trade_trackers.pnl), or null when the entry never became a trade
 * (an entry with no trade 14 days later is closed with null and the reason logged).
 *
 * `would_block` is FROZEN at record time: it is what the rule would have said with the calendar as stored then; a
 * later change to market_events (an event added, moved or removed) never rewrites an existing row.
 *
 * It NEVER blocks or delays an order: it is not on any order path, it only reads the decision tables after the fact
 * (SELECT only, PrismaEventRiskSource) and writes only its own table through NewsEngineRepository, and every failure
 * is logged and swallowed. Mode `off` → it reads nothing (Task 10 also binds it as a null provider then).
 *
 * decision_ref formats: `desk-open:<desk_manager_decisions.id>`, `signal-take:<signal_decisions.id>`,
 * `signal-paper:<signal_decisions.id>`.
 */

export const EVENT_RISK_SHADOW_CRON = '40 */5 * * * *';
/** Entries this far back are (re)considered each tick; known refs are skipped. */
export const EVENT_RISK_LOOKBACK_MS = 2 * 86_400_000;
/** An entry with no trade this long after it is closed with a null outcome; one with an open trade is chased until it closes. */
export const EVENT_RISK_OUTCOME_MS = 14 * 86_400_000;
/** Widest window reach (a long weekend + holidays) — events this far ahead of an entry can still cover it. */
const EVENT_REACH_MS = 10 * 86_400_000;
/** Pending outcomes are chased for entries of the last 30 days only; older open rows are left as they are. */
export const EVENT_RISK_PENDING_MS = 30 * 86_400_000;

export const EVENT_RISK_SOURCE = 'EVENT_RISK_SOURCE';
export const EVENT_RISK_NOW = 'EVENT_RISK_NOW';

export interface EventRiskEntry {
  ref: string;
  at: Date;
  underlying: string;
}

/** pending.trade: false = no trade row exists (yet) for the entry; true = a trade exists but is not closed. */
export type EventRiskOutcome = { status: 'pending'; trade?: boolean } | { status: 'done'; pnl: number | null; at: Date };

/** Read-only port onto the decision tables and the events calendar. */
export interface EventRiskSource {
  entriesSince(since: Date, until: Date): Promise<EventRiskEntry[]>;
  highImpactEvents(from: Date, to: Date): Promise<RiskEvent[]>;
  outcomeOf(ref: string): Promise<EventRiskOutcome>;
}

export interface EventRiskTickResult {
  recorded: number;
  wouldBlock: number;
  outcomes: number;
  errors: number;
}

type ShadowRepo = Pick<NewsEngineRepository, 'recordEventRiskShadow' | 'listEventRiskShadow' | 'setEventRiskOutcome'>;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

@Injectable()
export class EventRiskShadowService {
  private readonly logger = new Logger(EventRiskShadowService.name);

  constructor(
    @Inject(NEWS_ENGINE_MODE) private readonly mode: NewsEngineMode,
    @Inject(NewsEngineRepository) private readonly repo: ShadowRepo,
    @Inject(EVENT_RISK_SOURCE) private readonly source: EventRiskSource,
    @Optional() @Inject(EVENT_RISK_NOW) private readonly nowFn?: () => Date,
  ) {}

  @Cron(EVENT_RISK_SHADOW_CRON, { name: 'news-engine-event-risk', timeZone: 'Asia/Kolkata' })
  async onTick(): Promise<void> {
    try {
      if (!bootJobsEnabled()) return void this.logger.log(BOOT_JOBS_DISABLED);
      const r = await this.tick(this.nowFn ? this.nowFn() : new Date());
      if (r.recorded || r.outcomes || r.errors) {
        this.logger.log(`[event-risk shadow] recorded ${r.recorded} (would block ${r.wouldBlock}), outcomes ${r.outcomes}, errors ${r.errors}`);
      }
    } catch (e) {
      this.logger.warn(`[event-risk shadow] tick failed: ${errText(e)}`);
    }
  }

  /** One pass: record new entries, then fill outcomes. Never throws. */
  async tick(now: Date): Promise<EventRiskTickResult> {
    const out: EventRiskTickResult = { recorded: 0, wouldBlock: 0, outcomes: 0, errors: 0 };
    if (this.mode === 'off') return out;
    await this.record(now, out);
    await this.fillOutcomes(now, out);
    return out;
  }

  private async record(now: Date, out: EventRiskTickResult): Promise<void> {
    const since = new Date(now.getTime() - EVENT_RISK_LOOKBACK_MS);
    let entries: EventRiskEntry[];
    let events: RiskEvent[];
    let known: Set<string>;
    try {
      entries = await this.source.entriesSince(since, now);
      if (entries.length === 0) return;
      events = await this.source.highImpactEvents(since, new Date(now.getTime() + EVENT_REACH_MS));
      known = new Set((await this.repo.listEventRiskShadow({ since: new Date(since.getTime() - 60_000), limit: 5000 })).map((r) => `${r.decisionRef}|${r.underlying}`));
    } catch (e) {
      out.errors++;
      this.logger.warn(`[event-risk shadow] read failed: ${errText(e)}`);
      return;
    }
    for (const en of entries) {
      const underlying = String(en.underlying ?? '').trim().toUpperCase();
      if (!underlying || known.has(`${en.ref}|${underlying}`)) continue;
      try {
        const hit = inEventRiskWindow(underlying, en.at, events);
        await this.repo.recordEventRiskShadow({ at: en.at, underlying, eventId: hit?.event.id ?? null, decisionRef: en.ref, wouldBlock: !!hit });
        known.add(`${en.ref}|${underlying}`);
        out.recorded++;
        if (hit) out.wouldBlock++;
      } catch (e) {
        out.errors++;
        this.logger.warn(`[event-risk shadow] record ${en.ref} failed: ${errText(e)}`);
      }
    }
  }

  private async fillOutcomes(now: Date, out: EventRiskTickResult): Promise<void> {
    let pending;
    try {
      pending = await this.repo.listEventRiskShadow({ since: new Date(now.getTime() - EVENT_RISK_PENDING_MS), pendingOutcome: true, limit: 500 });
    } catch (e) {
      out.errors++;
      this.logger.warn(`[event-risk shadow] pending read failed: ${errText(e)}`);
      return;
    }
    for (const row of pending) {
      try {
        const o = await this.source.outcomeOf(row.decisionRef);
        if (o.status === 'done') {
          await this.repo.setEventRiskOutcome(row.id, o.pnl, o.at);
          out.outcomes++;
        } else if (o.trade === false && now.getTime() - row.at.getTime() > EVENT_RISK_OUTCOME_MS) {
          // No trade ever appeared for this entry: close the row with no P&L (the table has no reason column — logged).
          await this.repo.setEventRiskOutcome(row.id, null, now);
          out.outcomes++;
          this.logger.log(`[event-risk shadow] ${row.decisionRef}: no trade 14 days after the entry — outcome closed with null P&L`);
        }
      } catch (e) {
        out.errors++;
        this.logger.warn(`[event-risk shadow] outcome ${row.decisionRef} failed: ${errText(e)}`);
      }
    }
  }
}

// ─── Read-only source (raw SELECTs) ─────────────────────────────────────────────────────────────────────────

const NOT_EXECUTED = new Set(['INVALID', 'REFUSED', 'FAILED']);
const ORDER_DEAD = new Set(['CANCELLED', 'FAILED', 'REJECTED', 'EXPIRED']);
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const asDate = (v: unknown, fallback: Date): Date => (v instanceof Date && Number.isFinite(v.getTime()) ? v : fallback);

/** Reads signal_decisions, desk_manager_decisions, signal_orders, trade_trackers, trades, market_events. SELECT only. */
@Injectable()
export class PrismaEventRiskSource implements EventRiskSource {
  constructor(private readonly prisma: PrismaService) {}

  async entriesSince(since: Date, until: Date): Promise<EventRiskEntry[]> {
    const rows = await this.prisma.$queryRaw<Array<{ ref: string; at: Date; underlying: string | null }>>`
      SELECT 'signal-' || lower(sd.decision) || ':' || sd.id AS ref, sd.decided_at AS at, sd.underlying AS underlying
        FROM signal_decisions sd
       WHERE sd.decision IN ('TAKE', 'PAPER') AND sd.decided_at >= ${since} AND sd.decided_at < ${until}
      UNION ALL
      SELECT 'desk-open:' || d.id AS ref, d.created_at AS at, COALESCE(d.underlying, d.payload->>'underlying') AS underlying
        FROM desk_manager_decisions d
       WHERE d.action = 'OPEN' AND d.created_at >= ${since} AND d.created_at < ${until}
       ORDER BY at`;
    return rows.filter((r) => r.underlying).map((r) => ({ ref: r.ref, at: r.at, underlying: String(r.underlying) }));
  }

  async highImpactEvents(from: Date, to: Date): Promise<RiskEvent[]> {
    return this.prisma.$queryRaw<RiskEvent[]>`
      SELECT id, kind, scope, key, title, "startsAt", "allDay", impact
        FROM market_events
       WHERE impact = 'high' AND "startsAt" >= ${from} AND "startsAt" <= ${to}
       ORDER BY "startsAt"`;
  }

  async outcomeOf(ref: string): Promise<EventRiskOutcome> {
    const i = ref.indexOf(':');
    const kind = i > 0 ? ref.slice(0, i) : '';
    const id = i > 0 ? ref.slice(i + 1) : '';
    const now = new Date();
    if (kind === 'signal-take') {
      const [r] = await this.prisma.$queryRaw<Array<{ order_status: string; order_at: Date; tracker_status: string | null; pnl: unknown; exit_at: Date | null }>>`
        SELECT so.status AS order_status, so.updated_at AS order_at, tt.status AS tracker_status, tt.pnl AS pnl, tt."exitTime" AS exit_at
          FROM signal_orders so LEFT JOIN trade_trackers tt ON tt.id = so.tracker_id
         WHERE so.decision_id = ${id}`;
      if (!r) return { status: 'pending', trade: false };
      if (r.tracker_status === 'CLOSED') return { status: 'done', pnl: numOrNull(r.pnl), at: asDate(r.exit_at, now) };
      if (ORDER_DEAD.has(String(r.order_status).toUpperCase())) return { status: 'done', pnl: null, at: asDate(r.order_at, now) };
      return { status: 'pending', trade: !!r.tracker_status };
    }
    if (kind === 'signal-paper') {
      const [r] = await this.prisma.$queryRaw<Array<{ status: string; pnl: unknown; exit_at: Date | null }>>`
        SELECT t.status AS status, t.pnl AS pnl, t."exitTime" AS exit_at
          FROM signal_decisions sd JOIN trades t ON t.id = sd.plan->'paper'->>'tradeId'
         WHERE sd.id = ${id}`;
      if (r && r.status === 'CLOSED') return { status: 'done', pnl: numOrNull(r.pnl), at: asDate(r.exit_at, now) };
      return { status: 'pending', trade: !!r };
    }
    if (kind === 'desk-open') {
      const [r] = await this.prisma.$queryRaw<
        Array<{ status: string; updated_at: Date; trade_status: string | null; trade_pnl: unknown; trade_exit: Date | null; order_status: string | null; tracker_status: string | null; tracker_pnl: unknown; tracker_exit: Date | null }>
      >`
        SELECT d.status AS status, d.updated_at AS updated_at,
               t.status AS trade_status, t.pnl AS trade_pnl, t."exitTime" AS trade_exit,
               so.status AS order_status, tt.status AS tracker_status, tt.pnl AS tracker_pnl, tt."exitTime" AS tracker_exit
          FROM desk_manager_decisions d
          LEFT JOIN trades t ON t.id = d.trade_id
          LEFT JOIN signal_orders so ON so.id = d.order_row_id
          LEFT JOIN trade_trackers tt ON tt.id = so.tracker_id
         WHERE d.id = ${id}`;
      if (!r) return { status: 'done', pnl: null, at: now };
      if (r.trade_status === 'CLOSED') return { status: 'done', pnl: numOrNull(r.trade_pnl), at: asDate(r.trade_exit, now) };
      if (r.tracker_status === 'CLOSED') return { status: 'done', pnl: numOrNull(r.tracker_pnl), at: asDate(r.tracker_exit, now) };
      const noTrade = !r.trade_status && !r.tracker_status;
      if (noTrade && (NOT_EXECUTED.has(String(r.status).toUpperCase()) || ORDER_DEAD.has(String(r.order_status ?? '').toUpperCase()))) {
        return { status: 'done', pnl: null, at: asDate(r.updated_at, now) };
      }
      return { status: 'pending', trade: !noTrade };
    }
    return { status: 'done', pnl: null, at: now };
  }
}
