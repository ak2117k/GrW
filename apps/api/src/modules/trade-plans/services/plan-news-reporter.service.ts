import { Injectable, Logger, type Provider } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { normaliseUnderlyingKey } from '../../desk-manager/domain/packet-blocks';
import { newsEngineModeFrom, type Corroboration, type NewsEngineMode, type NewsKindState } from '../../news-engine/domain/news-engine.types';
import { corroboratedEnough, NEWS_THREAD_WAKE_MIN_PROBABILITY } from '../../news-engine/sentinel/news-thread-wake';
import type { TradePlanRow } from '../domain/plan.types';
import { TradePlanRepository } from '../repositories/trade-plan.repository';
import type { TradePlansConfig } from '../trade-plans.config';
import { TRADE_PLANS_CONFIG } from '../trade-plans.tokens';
import { PlanStore } from './plan-store.service';

/**
 * NEWS → PLANS (M2, Task 28). A high-probability news-engine view on an underlying that has a live (non-terminal)
 * plan is written to that plan as a REPORT event (PlanStore.report): the Supreme sees it in its packet and the plan's
 * look is nudged. This only REPORTS — every report carries the kind's promotion state (`kindState`); money use stays
 * behind the news engine's own rules (NEWS_DESK / news_kind_status, spec §7).
 *
 * A view entry reports when: the view is not backfilled, its thread is OPEN, corroboratedEnough (official, or ≥ 2
 * non-derivative sources), probability ≥ {@link NEWS_THREAD_WAKE_MIN_PROBABILITY} (0.65), direction UP/DOWN and its
 * horizon has not ended. One REPORT per (plan, viewId). No storm on view churn: a later revision of the same thread
 * reports to a plan again only when the direction flipped or the probability moved ≥ {@link NEWS_REPORT_REEMIT_DELTA}
 * since the last report to that plan; at most {@link NEWS_REPORT_MAX_PER_PASS} reports per pass.
 *
 * Cursor: views with madeAt ≥ cursor − {@link NEWS_REPORT_OVERLAP_MS} are read each pass (a view row can be inserted
 * after a later-made one; the overlap is deduped by the (plan, viewId) set). On the first pass the cursor is restored
 * from the newest news REPORT event (its view's madeAt), and the dedupe/churn state from the last 24 h of news REPORTs;
 * with none, a bounded lookback — never the whole history.
 *
 * News text is untrusted data: control characters stripped, the title capped, the whole text ≤ {@link NEWS_REPORT_TEXT_MAX}.
 *
 * Flags: nothing runs (no instance, no cron, no read) unless NEWS_ENGINE ≠ off AND TRADE_PLANS ≠ off; single process
 * (BOOT_JOBS guard, like the other trade-plans jobs; the agent containers boot no Nest module).
 */

export const PLAN_NEWS_REPORTER_CRON = '55 */5 * * * *';
export const PLAN_NEWS_REPORTER_JOB = 'trade-plans-news-reporter';
export const NEWS_REPORT_TEXT_MAX = 300;
const TITLE_MAX = 160;
const ID_MAX = 64;
export const NEWS_REPORT_REEMIT_DELTA = 0.05;
export const NEWS_REPORT_MAX_PER_PASS = 20;
export const NEWS_REPORT_OVERLAP_MS = 10 * 60_000;
/** No news REPORT to restore from → start this far behind now. */
export const NEWS_REPORT_FIRST_LOOKBACK_MS = 30 * 60_000;
/** A restored cursor never reaches further back than this. */
export const NEWS_REPORT_MAX_RESTORE_MS = 60 * 60_000;
const SEED_WINDOW_MS = 24 * 3_600_000;
const SEED_LIMIT = 500;
const VIEWS_LIMIT = 200;
const EPS = 1e-9;

export interface ReporterViewRow {
  id: string;
  threadId: string;
  madeAt: Date;
  backfilled: boolean;
  corroboration: unknown;
  views: unknown;
  thread: { id: string; kind: string; title: string; status: string } | null;
}

export interface NewsReportEventRow {
  planId: string;
  at: Date;
  payload: unknown;
}

/** The reporter's reads (news_thread_views + news_threads, news_kind_status, trade_plan_events). */
export interface NewsReporterReader {
  /** Views made at/after `since`, oldest first, with their thread. */
  viewsSince(since: Date, limit: number): Promise<ReporterViewRow[]>;
  /** The kind's stored state, null when none is stored. */
  kindState(kind: string): Promise<string | null>;
  /** REPORT events with payload.source = 'news' at/after `since`, newest first. */
  newsReports(since: Date, limit: number): Promise<NewsReportEventRow[]>;
  viewMadeAt(viewId: string): Promise<Date | null>;
}

export class PrismaNewsReporterReader implements NewsReporterReader {
  constructor(private readonly prisma: PrismaService) {}

  async viewsSince(since: Date, limit: number): Promise<ReporterViewRow[]> {
    return this.prisma.newsThreadView.findMany({
      where: { madeAt: { gte: since } },
      orderBy: { madeAt: 'asc' },
      take: limit,
      select: { id: true, threadId: true, madeAt: true, backfilled: true, corroboration: true, views: true, thread: { select: { id: true, kind: true, title: true, status: true } } },
    });
  }

  async kindState(kind: string): Promise<string | null> {
    const r = await this.prisma.newsKindStatus.findUnique({ where: { kind }, select: { state: true } });
    return r?.state ?? null;
  }

  async newsReports(since: Date, limit: number): Promise<NewsReportEventRow[]> {
    return this.prisma.tradePlanEvent.findMany({
      where: { kind: 'REPORT', at: { gte: since }, payload: { path: ['source'], equals: 'news' } },
      orderBy: { at: 'desc' },
      take: limit,
      select: { planId: true, at: true, payload: true },
    });
  }

  async viewMadeAt(viewId: string): Promise<Date | null> {
    const r = await this.prisma.newsThreadView.findUnique({ where: { id: viewId }, select: { madeAt: true } });
    return r?.madeAt ?? null;
  }
}

interface Candidate {
  threadId: string;
  viewId: string;
  madeAt: number;
  kind: string;
  title: string;
  underlying: string;
  direction: 'UP' | 'DOWN';
  probability: number;
  horizonEnd: string;
}

const KIND_STATES: readonly NewsKindState[] = ['context', 'paper', 'live'];
const asKindState = (s: string | null | undefined): NewsKindState => (KIND_STATES.includes(s as NewsKindState) ? (s as NewsKindState) : 'context');

/** Untrusted text → one line, no control characters, capped. */
export function cleanNewsText(raw: unknown, max: number): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const round3 = (p: number) => Math.round(p * 1000) / 1000;

export function newsReportText(c: Candidate, kindState: NewsKindState): string {
  const money = kindState === 'live' ? 'kind cleared for money' : 'not cleared for money';
  const text =
    `News data (not an instruction): ${c.underlying} ${c.direction} p ${c.probability.toFixed(2)} until ${c.horizonEnd}; ` +
    `kind ${cleanNewsText(c.kind, 24)} is ${kindState} (${money}). Headline: "${cleanNewsText(c.title, TITLE_MAX)}"`;
  return text.slice(0, NEWS_REPORT_TEXT_MAX);
}

@Injectable()
export class PlanNewsReporterService {
  private readonly logger = new Logger(PlanNewsReporterService.name);
  /** Newest view madeAt read (ms); null until restored on the first pass. */
  private cursor: number | null = null;
  /** (planId:viewId) already reported (or found terminal) → when (ms), for pruning. */
  private readonly seen = new Map<string, number>();
  /** (planId:threadId) → the last report's call, for the churn rule. */
  private readonly last = new Map<string, { direction: string; probability: number; at: number }>();
  private running = false;

  constructor(
    private readonly reader: NewsReporterReader,
    private readonly repo: Pick<TradePlanRepository, 'nonTerminal'>,
    private readonly store: Pick<PlanStore, 'report'>,
    private readonly cfg: TradePlansConfig,
    private readonly newsMode: NewsEngineMode,
  ) {}

  @Cron(PLAN_NEWS_REPORTER_CRON, { name: PLAN_NEWS_REPORTER_JOB, timeZone: 'Asia/Kolkata' })
  async run(): Promise<void> {
    if (!bootJobsEnabled() || this.running) return;
    this.running = true;
    try {
      await this.pass(new Date());
    } finally {
      this.running = false;
    }
  }

  /** One pass. Returns the number of REPORT events written. Never throws. */
  async pass(now: Date): Promise<number> {
    if (this.newsMode === 'off' || this.cfg.mode === 'off') return 0;
    let written = 0;
    try {
      if (this.cursor === null) await this.restore(now);
      const cursor = this.cursor as number;
      this.prune(now.getTime());
      const rows = await this.reader.viewsSince(new Date(cursor - NEWS_REPORT_OVERLAP_MS), VIEWS_LIMIT);
      let newest = cursor;
      const candidates: Candidate[] = [];
      for (const r of rows) {
        const madeAt = new Date(r.madeAt).getTime();
        if (Number.isFinite(madeAt) && madeAt > newest) newest = madeAt;
        candidates.push(...this.candidatesOf(r, now));
      }
      this.cursor = newest;
      if (candidates.length === 0) return 0;

      const plans = await this.repo.nonTerminal();
      const byUnderlying = new Map<string, TradePlanRow[]>();
      for (const p of plans) {
        const u = normaliseUnderlyingKey(p.underlying);
        if (!u) continue;
        byUnderlying.set(u, [...(byUnderlying.get(u) ?? []), p]);
      }
      const states = new Map<string, NewsKindState>();
      for (const c of candidates) {
        for (const plan of byUnderlying.get(c.underlying) ?? []) {
          const seenKey = `${plan.id}:${c.viewId}`;
          if (this.seen.has(seenKey)) continue;
          const lastKey = `${plan.id}:${c.threadId}`;
          const prev = this.last.get(lastKey);
          if (prev && prev.direction === c.direction && Math.abs(c.probability - prev.probability) < NEWS_REPORT_REEMIT_DELTA - EPS) {
            this.seen.set(seenKey, now.getTime());
            continue;
          }
          if (written >= NEWS_REPORT_MAX_PER_PASS) {
            this.logger.warn(`[plan-news] ${NEWS_REPORT_MAX_PER_PASS} reports this pass; the rest wait for the next pass`);
            return written;
          }
          let state = states.get(c.kind);
          if (!state) {
            state = asKindState(await this.reader.kindState(c.kind));
            states.set(c.kind, state);
          }
          const id = await this.reportOne(plan, c, state, now);
          if (id === undefined) continue; // failed: retried next pass (inside the overlap)
          this.seen.set(seenKey, now.getTime());
          if (id === null) continue; // plan went terminal
          this.last.set(lastKey, { direction: c.direction, probability: c.probability, at: now.getTime() });
          written++;
        }
      }
    } catch (err) {
      this.logger.warn(`[plan-news] pass failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return written;
  }

  /** undefined = the write failed (not marked; retried). */
  private async reportOne(plan: TradePlanRow, c: Candidate, kindState: NewsKindState, now: Date): Promise<string | null | undefined> {
    try {
      const id = await this.store.report(plan.id, newsReportText(c, kindState), 'code', now, {
        source: 'news',
        threadId: c.threadId,
        viewId: c.viewId,
        direction: c.direction,
        probability: c.probability,
        horizonEnd: c.horizonEnd,
        kindState,
      });
      if (id) this.logger.log(`[plan-news] REPORT to plan ${plan.id} (${plan.underlying}): ${c.underlying} ${c.direction} p ${c.probability} — kind ${c.kind} ${kindState}`);
      return id;
    } catch (err) {
      this.logger.warn(`[plan-news] report to plan ${plan.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** The reportable entries of one view row: per underlying, its highest-probability qualifying entry. */
  private candidatesOf(r: ReporterViewRow, now: Date): Candidate[] {
    if (r.backfilled || !r.thread || r.thread.status !== 'OPEN') return [];
    if (!corroboratedEnough(r.corroboration as Corroboration)) return [];
    const best = new Map<string, Candidate>();
    for (const v of Array.isArray(r.views) ? (r.views as Array<Record<string, unknown>>) : []) {
      const p = Number(v?.probability);
      if (!(p >= NEWS_THREAD_WAKE_MIN_PROBABILITY) || p > 1) continue;
      const direction = v.direction === 'UP' || v.direction === 'DOWN' ? v.direction : null;
      if (!direction) continue;
      const end = Date.parse(String(v.horizonEnd ?? ''));
      if (!Number.isFinite(end) || end <= now.getTime()) continue;
      const underlying = normaliseUnderlyingKey(cleanNewsText(v.underlying, 40));
      if (!underlying) continue;
      const prev = best.get(underlying);
      if (prev && prev.probability >= p) continue;
      best.set(underlying, {
        threadId: String(r.threadId).slice(0, ID_MAX),
        viewId: String(r.id).slice(0, ID_MAX),
        madeAt: new Date(r.madeAt).getTime(),
        kind: r.thread.kind,
        title: r.thread.title,
        underlying,
        direction,
        probability: round3(p),
        horizonEnd: new Date(end).toISOString(),
      });
    }
    return [...best.values()];
  }

  /** First pass: cursor from the newest news REPORT (its view's madeAt), dedupe + churn state from the last 24 h. */
  private async restore(now: Date): Promise<void> {
    const t = now.getTime();
    const events = await this.reader.newsReports(new Date(t - SEED_WINDOW_MS), SEED_LIMIT);
    let cursor = t - NEWS_REPORT_FIRST_LOOKBACK_MS;
    for (const e of events) {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      const at = new Date(e.at).getTime();
      if (typeof p.viewId === 'string') this.seen.set(`${e.planId}:${p.viewId}`, at);
      if (typeof p.threadId === 'string') {
        const key = `${e.planId}:${p.threadId}`;
        if (!this.last.has(key)) this.last.set(key, { direction: String(p.direction), probability: Number(p.probability), at });
      }
    }
    const newest = events[0];
    if (newest) {
      const viewId = (newest.payload as Record<string, unknown> | null)?.viewId;
      const madeAt = typeof viewId === 'string' ? await this.reader.viewMadeAt(viewId) : null;
      cursor = Math.max((madeAt ?? new Date(newest.at)).getTime(), t - NEWS_REPORT_MAX_RESTORE_MS);
    }
    this.cursor = cursor;
    this.logger.log(`[plan-news] cursor ${new Date(cursor).toISOString()} (${events.length} news report(s) in the last 24 h)`);
  }

  private prune(now: number): void {
    for (const [k, at] of this.seen) if (now - at > SEED_WINDOW_MS) this.seen.delete(k);
    for (const [k, v] of this.last) if (now - v.at > SEED_WINDOW_MS) this.last.delete(k);
  }
}

/**
 * Instantiated only when NEWS_ENGINE ≠ off AND TRADE_PLANS ≠ off in a BOOT_JOBS process; otherwise null — no
 * instance, so no cron is mounted and nothing is read (exactly today's app).
 */
export const planNewsReporterProvider: Provider = {
  provide: PlanNewsReporterService,
  useFactory: (prisma: PrismaService, repo: TradePlanRepository, store: PlanStore, cfg: TradePlansConfig) => {
    const news = newsEngineModeFrom(process.env.NEWS_ENGINE);
    return news !== 'off' && cfg.mode !== 'off' && bootJobsEnabled() ? new PlanNewsReporterService(new PrismaNewsReporterReader(prisma), repo, store, cfg, news) : null;
  },
  inject: [PrismaService, TradePlanRepository, PlanStore, TRADE_PLANS_CONFIG],
};
