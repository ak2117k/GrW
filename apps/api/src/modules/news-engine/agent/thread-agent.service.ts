import { Inject, Injectable, Logger, Optional, type FactoryProvider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { AI_GATEWAY, type AiGateway } from '../../ai-gateway/ai-gateway.service';
import { AiCallRepository } from '../../ai-gateway/audit/ai-call.repository';
import { aiCallsRecordingOn, directRecordedTransport } from '../../ai-gateway/audit/recorded-transport';
import { ClaudeCliTransport } from '../../ai-gateway/providers/claude-cli.provider';
import { SentinelGatewayTransport } from '../../ai-gateway/sentinel/sentinel-gateway.transport';
import type { MessagesTransport, TransportMessage } from '../../ai-gateway/transport.types';
import { eventContextFor, KIND_AFFECTS } from '../../news-events/events/event-context';
import { INDEX_UNDERLYINGS_V2, MCX_UNDERLYINGS } from '../../news-events/keys';
import type { StoredMarketEvent } from '../../news-events/types';
import { AI_SKIP_ERROR_CLASSES } from '../../ops-manager/domain/ops.types';
import { istDayStart } from '../../signal-trader/domain/execution';
import { judgeTransportFrom } from '../../trade-sentinel/services/llm-transport';
import {
  NEWS_CORROBORATOR,
  NEWS_HISTORY,
  NEWS_MARKET_CHECK,
  type Corroboration,
  type HistoryCase,
  type MarketCheck,
  type NewsEngineMode,
  type NewsKind,
  type NewsKindStatusRow,
  type NewsSourceRow,
  type NewsThreadMemberRow,
  type NewsThreadRow,
  type NewsThreadViewRow,
} from '../domain/news-engine.types';
import { NEWS_ENGINE_MODE, NEWS_PRICE_LINES } from '../news-engine.tokens';
import type { CandleGradeMarket } from '../grading/grade-market.adapter';
import { NewsEngineRepository } from '../repositories/news-engine.repository';
import { isTradingDayIst, linkEvent as linkEventPure, threadWindowEnd, type EventLink } from './event-link';
import {
  buildThreadUserMessage,
  moveMeasured,
  NEWS_THREAD_MAX_TOKENS,
  NEWS_THREAD_PROMPT_VERSION,
  NEWS_THREAD_SYSTEM_PROMPT,
  type ThreadPromptInput,
  type ThreadStory,
} from './thread.prompt';
import { extractJsonObject, normaliseUnderlying, THREAD_VIEW_SCHEMA, validateThreadReply } from './thread.schema';

/**
 * Thread agent (news engine Task 5, spec §4): one AI call per OPEN thread that needs a view, stating direction +
 * probability per tradeable underlying, stored as a new `news_thread_views` revision.
 *
 * Two jobs share ONE runner (never overlapping):
 *  - `news-engine-agent` every 5 min. A thread runs when (priority order) it has no view (`new`); its independent
 *    source count or official flag changed, or its corroboration score moved ≥ 0.3 (`corroboration`); a member was
 *    added after its latest view and that view is ≥ 30 min old (`member`, debounced — growth in independent sources
 *    is not debounced); or a measured |moveAtr| moved ≥ 0.5 daily ATR since the latest view (`market`). Quiet from
 *    10 min before to 2 min after a pre-session slot, and whenever a pre-session pass is waiting or running (it stops
 *    dispatching mid-pass when one starts waiting).
 *  - `news-engine-agent-presession` at 08:45 and 08:55 IST on NSE trading days: every open thread whose latest view
 *    is older than 08:45 today ranks first (`pre-session`), then the normal triggers; capped at 10 calls AND 8 min.
 *    A pre-session pass that finds the runner busy waits for it and then runs (never dropped).
 *
 * Evaluation order: threads with no view first (newest last_seen first), then the rest by last_seen desc —
 * importance only breaks ties — so the evaluation slice never starves a new thread. Threads past their window
 * (sticky event + settle, else 21 days after the last story — the threader's rule) are closed and never ranked.
 *
 * Models (owner ruling): importance ≥ 60, official, or ≥ 2 independent sources → claude-opus-5-5 high; else
 * claude-sonnet-5-5 medium. Caps per IST day: 200 calls in all, ≤ 80 on Opus (an important thread falls back to the
 * light model once Opus is spent). Both are reserved synchronously before any await on the call (ops-manager diagnosis
 * pattern) and given back when the call was never dispatched. Only `end_turn` / `stop_sequence` is parsed.
 *
 * Backoff: a rejected reply skips that thread 45 min; a provider failure stops the pass and pauses all dispatch
 * 10 min; a run that never dispatched (input failed, no story readable, market check not measured yet) costs
 * nothing and is retried next pass. FAIL-SOFT (Review Focus 3): no fake views, existing views untouched.
 */

export const NEWS_THREAD_JOB = 'news.thread';
/** All `news.thread` calls per IST day (owner ruling 2026-11-29: tiered models, 200 in total, ≤ 80 on Opus). */
export const NEWS_THREAD_DAILY_CAP = 200;
export const NEWS_THREAD_OPUS_CAP = 80;
/** Heavy tier (NEWS_THREAD_MODEL / NEWS_THREAD_EFFORT override): important or corroborated threads. */
export const NEWS_THREAD_DEFAULT_MODEL = 'claude-opus-5-5';
/** Light tier (NEWS_THREAD_LIGHT_MODEL / NEWS_THREAD_LIGHT_EFFORT override): everything else. */
export const NEWS_THREAD_LIGHT_MODEL = 'claude-sonnet-5-5';
export const HEAVY_TIER_IMPORTANCE = 60;
export const HEAVY_TIER_INDEPENDENT = 2;
/** AI calls per 5-min pass / per pre-session pass. */
export const NEWS_THREAD_RUNS_PER_TICK = 6;
export const NEWS_THREAD_PRESESSION_RUNS = 10;
/** A pre-session pass stops dispatching after this long, as well as after its run count. */
export const PRE_SESSION_TIME_CAP_MS = 8 * 60_000;
/** Open threads read per pass (dead ones are closed first, so they cannot starve live ones). */
export const NEWS_THREAD_SCAN_LIMIT = 500;
/** The dead-thread sweep reads open threads in pages of this many (by id), at most this many pages per pass. */
export const CLOSE_SWEEP_PAGE = 500;
export const CLOSE_SWEEP_MAX_PAGES = 100;
/** Live threads whose triggers are fully evaluated per pass (after evaluationOrder). */
export const NEWS_THREAD_EVAL_LIMIT = 100;
export const MARKET_RERUN_ATR = 0.5;
export const CORROBORATION_SCORE_DELTA = 0.3;
export const MEMBER_DEBOUNCE_MS = 30 * 60_000;
export const THREAD_BACKOFF_MS = 45 * 60_000;
export const PROVIDER_BACKOFF_MS = 10 * 60_000;
/** The 5-min pass is quiet from 10 min before to 2 min after a pre-session slot. */
export const PRE_SESSION_QUIET_MS = 10 * 60_000;
export const PRE_SESSION_QUIET_AFTER_MS = 2 * 60_000;
/** A thread whose market check the cold-fetch budget skipped waits at most this many passes. */
export const MAX_MARKET_DEFERRALS = 3;
/** A thread that ends `notsent` this many passes in a row is warned about and skipped for NOTSENT_SKIP_MS. */
export const NOTSENT_MAX_PASSES = 5;
export const NOTSENT_SKIP_MS = 60 * 60_000;
/** A pre-session pass stops waiting (for a running pass or a provider backoff) at this IST minute: 09:10. */
export const PRE_SESSION_GIVE_UP_MIN = 9 * 60 + 10;
export const MARKET_CHECKS_PER_THREAD = 4;
export const HISTORY_PER_UNDERLYING = 8;
/** Pre-session slots, IST minutes: 08:45 and 08:55. */
export const PRE_SESSION_SLOTS_MIN = [8 * 60 + 45, 8 * 60 + 55] as const;

/** DI tokens. */
export const NEWS_THREAD_LLM = 'NEWS_THREAD_LLM';
export const NEWS_THREAD_AGENT_DATA = 'NEWS_THREAD_AGENT_DATA';

export type ThreadTrigger = 'new' | 'member' | 'corroboration' | 'market' | 'pre-session';
const TRIGGER_RANK: Readonly<Record<ThreadTrigger, number>> = { 'pre-session': 0, new: 1, corroboration: 2, member: 3, market: 4 };

const COMPLETE_STOPS: ReadonlySet<string> = new Set(['end_turn', 'stop_sequence']);
type Effort = 'low' | 'medium' | 'high';
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high'];
const IST_MS = 5.5 * 3_600_000;
const EVENTS_BACK_MS = 7 * 86_400_000;
/** Thread ids per batched latest-views read (a 500-thread pass = 2 queries). */
const LATEST_BATCH = 250;

// ─── Sibling ports (Tasks 3 and 4; wired by Task 10) ──────────────────────────────────────────────────────────

/** Task 3 CorroborationDetail (stored as-is on the view; Task 9 reads nonDerivative). */
export type CorroborationLike = Corroboration & { nonDerivative?: number };
export interface ThreadCorroborator {
  forThread(threadId: string): Promise<CorroborationLike>;
}
/** Task 4 MarketCheckResult: `missing` names inputs that could not be read (moveAtr 0 / trend FLAT are then NOT real). */
export type MarketCheckLike = MarketCheck & { missing?: string[] };
export interface ThreadMarketCheck {
  /** `since` is always the thread's first_seen (the first story), never a later member's publish time. */
  check(underlying: string, since: Date, now: Date): Promise<MarketCheckLike>;
  /** Task 4's per-tick cold-fetch budget reset; called at the start of every pass when present. */
  beginTick?(): void;
}
export interface ThreadHistory {
  similar(kind: NewsKind, underlying: string, eventKind: string | null, limit?: number): Promise<HistoryCase[]>;
}

/** One member article with its AI read (news_articles + news_ai_reads). */
export interface ThreadArticle {
  id: string;
  title: string;
  summary: string | null;
  source: string;
  publishedAt: Date;
  instruments: string[];
  indices: string[];
  sectors: string[];
  read: { direction: string; strength: number; importance: number; takeaway: string; affected: unknown } | null;
}

/** Reads outside the news engine's own tables. */
export interface ThreadAgentData {
  articles(ids: readonly string[]): Promise<ThreadArticle[]>;
  eventsFrom(from: Date): Promise<StoredMarketEvent[]>;
  /** Events by id (a sticky thread's event outside the loaded range). */
  eventsByIds(ids: readonly string[]): Promise<StoredMarketEvent[]>;
  /** Tradeable F&O / MCX underlying names (upper case). */
  tradeable(now: Date): Promise<ReadonlySet<string>>;
  /**
   * Of `names`, those with a stored price line in the last 2 sessions (grading can price them). Optional: absent =
   * no restriction. Others are context only — never offered, a view on them is dropped (final fix I4).
   */
  priced?(names: readonly string[], now: Date): Promise<ReadonlySet<string>>;
  /** Spent `news.thread` calls since `dayStart` (by-design skips excluded): all, and those on an Opus model. */
  callsSince(dayStart: Date): Promise<{ total: number; opus: number }>;
}

// ─── Pure logic ───────────────────────────────────────────────────────────────────────────────────────────────

const istMinutes = (t: Date): number => {
  const d = new Date(t.getTime() + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const istYmd = (t: Date): string => new Date(t.getTime() + IST_MS).toISOString().slice(0, 10);
const istAt = (ymd: string, min: number): Date => new Date(Date.parse(`${ymd}T00:00:00Z`) - IST_MS + min * 60_000);

/** 08:45 IST today when `now` is on an NSE trading day at or after 08:45 IST, else null (the pre-session cut-off). */
export function preSessionSince(now: Date): Date | null {
  const ymd = istYmd(now);
  if (!isTradingDayIst(ymd) || istMinutes(now) < PRE_SESSION_SLOTS_MIN[0]) return null;
  return istAt(ymd, PRE_SESSION_SLOTS_MIN[0]);
}

/** A thread due its pre-session view: no view, or the latest is older than 08:45 IST today (trading days only). */
export function preSessionDue(latest: Pick<NewsThreadViewRow, 'madeAt'> | null, now: Date): boolean {
  const since = preSessionSince(now);
  if (!since) return false;
  return !latest || latest.madeAt.getTime() < since.getTime();
}

/** True from 10 min before to 2 min after a pre-session slot on a trading day (08:35–08:57 IST). */
export function inPreSessionQuiet(now: Date): boolean {
  const ymd = istYmd(now);
  if (!isTradingDayIst(ymd)) return false;
  const t = now.getTime();
  return PRE_SESSION_SLOTS_MIN.some((m) => {
    const slot = istAt(ymd, m).getTime();
    return t >= slot - PRE_SESSION_QUIET_MS && t < slot + PRE_SESSION_QUIET_AFTER_MS;
  });
}

/** Heavy tier: importance ≥ 60, official, or ≥ 2 independent sources. */
export function wantsHeavyTier(thread: Pick<NewsThreadRow, 'importance'>, corroboration: Pick<Corroboration, 'official' | 'independent'>): boolean {
  return thread.importance >= HEAVY_TIER_IMPORTANCE || corroboration.official || corroboration.independent >= HEAVY_TIER_INDEPENDENT;
}

/** No-view threads first (newest last_seen first), then the rest by last_seen desc; importance only breaks ties. */
export function evaluationOrder<T extends { thread: Pick<NewsThreadRow, 'lastSeen' | 'importance'>; latest: unknown }>(items: readonly T[]): T[] {
  return [...items].sort(
    (a, b) =>
      Number(a.latest != null) - Number(b.latest != null) ||
      b.thread.lastSeen.getTime() - a.thread.lastSeen.getTime() ||
      b.thread.importance - a.thread.importance,
  );
}

/**
 * The threads fully evaluated this pass (≤ `limit`, plus every event-linked one):
 *  1. no-view threads (evaluationOrder: newest last_seen first) — never starved;
 *  2. every event-linked thread with a view — always in;
 *  3. the rest, round-robin from `offset`, so every thread with a view gets its market re-check in turn.
 * Returns the next offset.
 */
export function evaluationSlice<T extends { thread: Pick<NewsThreadRow, 'lastSeen' | 'importance' | 'eventId'>; latest: unknown; link?: unknown }>(
  items: readonly T[],
  limit: number,
  offset: number,
): { picked: T[]; nextOffset: number } {
  const ordered = evaluationOrder(items);
  const noView = ordered.filter((x) => x.latest == null);
  const linked = ordered.filter((x) => x.latest != null && (x.thread.eventId != null || x.link != null));
  const rest = ordered.filter((x) => x.latest != null && x.thread.eventId == null && x.link == null);
  const picked = [...noView.slice(0, limit), ...linked];
  const room = Math.max(0, limit - picked.length);
  const take = Math.min(room, rest.length);
  const start = rest.length ? ((offset % rest.length) + rest.length) % rest.length : 0;
  for (let i = 0; i < take; i++) picked.push(rest[(start + i) % rest.length]);
  return { picked, nextOffset: rest.length ? (start + take) % rest.length : 0 };
}

/**
 * The reason a thread needs a new view now (5-min pass), or null. `market` = fresh checks of the latest view's
 * underlyings (only consulted when nothing cheaper fired); an unmeasured move never counts.
 */
export function triggerOf(args: {
  latest: NewsThreadViewRow | null;
  members: readonly NewsThreadMemberRow[];
  corroboration: Corroboration;
  market?: readonly MarketCheckLike[];
  now: Date;
}): ThreadTrigger | null {
  const { latest, members, corroboration: c } = args;
  if (!latest) return members.length > 0 ? 'new' : null;
  const prev = latest.corroboration;
  if (c.independent !== prev.independent || c.official !== prev.official) return 'corroboration';
  const viewAge = args.now.getTime() - latest.madeAt.getTime();
  if (viewAge >= MEMBER_DEBOUNCE_MS && members.some((m) => m.addedAt.getTime() > latest.madeAt.getTime())) return 'member';
  if (Math.abs(c.score - prev.score) >= CORROBORATION_SCORE_DELTA - 1e-9) return 'corroboration';
  for (const m of args.market ?? []) {
    const p = latest.market.find((x) => x.underlying === m.underlying) as MarketCheckLike | undefined;
    if (!p || !moveMeasured(m) || !moveMeasured(p)) continue;
    if (Number.isFinite(m.moveAtr) && Number.isFinite(p.moveAtr) && Math.abs(m.moveAtr - p.moveAtr) >= MARKET_RERUN_ATR - 1e-9) return 'market';
  }
  return null;
}

/** Candidate underlyings of a thread: AI-read affected names, article index/instrument tags, event affects, previous view. */
export function candidateUnderlyings(articles: readonly ThreadArticle[], tradeable: ReadonlySet<string>, extra: readonly string[] = []): string[] {
  const counts = new Map<string, number>();
  const add = (raw: unknown, w = 1) => {
    if (typeof raw !== 'string') return;
    const u = normaliseUnderlying(raw);
    if (tradeable.has(u)) counts.set(u, (counts.get(u) ?? 0) + w);
  };
  for (const u of extra) add(u, 100);
  for (const a of articles) {
    const affected = Array.isArray(a.read?.affected) ? (a.read!.affected as unknown[]) : [];
    for (const x of affected) add(x && typeof x === 'object' ? (x as { name?: unknown }).name : undefined, 3);
    for (const x of a.indices) add(x, 2);
    for (const x of a.instruments) add(x, 1);
    for (const x of a.sectors) add(x, 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([u]) => u);
}

/** Event kind → underlyings it moves: news-events KIND_AFFECTS (the one source) + budget / EIA, which it does not list. */
export const EVENT_AFFECTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ...KIND_AFFECTS,
  budget: KIND_AFFECTS.rbi_mpc,
  eia_petroleum: ['CRUDEOIL'],
  eia_natgas: ['NATURALGAS'],
});

// ─── Service ──────────────────────────────────────────────────────────────────────────────────────────────────

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isPreDispatchSkip = (e: unknown): boolean =>
  !!e && typeof e === 'object' && [(e as Error).name, (e as object).constructor?.name].some((n) => !!n && AI_SKIP_ERROR_CLASSES.includes(n));

interface Candidate {
  thread: NewsThreadRow;
  trigger: ThreadTrigger;
  latest: NewsThreadViewRow | null;
  members: NewsThreadMemberRow[];
  corroboration: CorroborationLike;
  market: Map<string, MarketCheckLike>;
  link: EventLink | null;
  windowEnd: Date;
  events: StoredMarketEvent[];
}

/** notsent = never dispatched (input failed / nothing readable / not measured yet): free, retried next pass. */
export type RunOutcome = 'written' | 'cap' | 'provider' | 'busy' | 'rejected' | 'notsent';
type PassKind = 'tick' | 'pre-session';

export interface TickResult {
  considered: number;
  closed: number;
  due: number;
  written: number;
  outcome: 'off' | 'busy' | 'backoff' | 'quiet' | 'cap' | 'done' | 'stopped' | 'error';
}

interface Reservation {
  day: string;
  heavy: boolean;
  /** The served model is an Opus model (holds an Opus slot). */
  opus: boolean;
}

/** Same rule as the ledger count in PrismaThreadAgentData.callsSince: the model name contains "opus". */
export const isOpusModel = (model: string): boolean => /opus/i.test(model);

@Injectable()
export class ThreadAgentService {
  private readonly logger = new Logger(ThreadAgentService.name);
  /** Wall clock for the pre-session time cap and mid-pass quiet checks (test seam). */
  wallClock: () => number = () => Date.now();
  /** Waits `ms` (a pre-session pass waiting out a provider backoff). Test seam. */
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((r) => {
      const t = setTimeout(r, Math.max(0, ms));
      (t as { unref?: () => void }).unref?.();
    });
  private current: Promise<TickResult> | null = null;
  /** threadId → passes in a row that ended `notsent`. */
  private readonly notsentRuns = new Map<string, number>();
  /** Round-robin offset into the threads-with-views part of the evaluation slice. */
  private rotation = 0;
  private currentKind: PassKind | null = null;
  private preSessionWaiting = 0;
  private callsDay = '';
  private callsToday = 0;
  private opusToday = 0;
  /** threadId → no new call before this time (after a rejected reply). */
  private readonly threadBackoff = new Map<string, number>();
  /** threadId → passes deferred because the market check was budget-skipped. */
  private readonly deferrals = new Map<string, number>();
  /** No dispatch before this time (after a provider failure). */
  private providerBackoffUntil = 0;

  constructor(
    private readonly repo: NewsEngineRepository,
    @Inject(NEWS_THREAD_LLM) private readonly llm: MessagesTransport,
    @Inject(NEWS_CORROBORATOR) private readonly corroborator: ThreadCorroborator,
    @Inject(NEWS_MARKET_CHECK) private readonly marketCheck: ThreadMarketCheck,
    @Inject(NEWS_HISTORY) private readonly history: ThreadHistory,
    @Inject(NEWS_THREAD_AGENT_DATA) private readonly data: ThreadAgentData,
    @Inject(NEWS_ENGINE_MODE) private readonly mode: NewsEngineMode,
    @Optional() private readonly config?: ConfigService,
  ) {}

  @Cron('0 */5 * * * *', { name: 'news-engine-agent', timeZone: 'Asia/Kolkata' })
  async cron(): Promise<void> {
    if (!bootJobsEnabled()) return;
    await this.tick(new Date());
  }

  @Cron('0 45,55 8 * * 1-5', { name: 'news-engine-agent-presession', timeZone: 'Asia/Kolkata' })
  async preSessionCron(): Promise<void> {
    if (!bootJobsEnabled()) return;
    await this.preSession(new Date());
  }

  /** The 5-min pass. Never throws. Quiet while a pre-session pass waits or runs, and around the slots. */
  async tick(now: Date): Promise<TickResult> {
    const empty: TickResult = { considered: 0, closed: 0, due: 0, written: 0, outcome: 'done' };
    if (this.mode === 'off') return { ...empty, outcome: 'off' };
    if (this.preSessionWaiting > 0 || this.currentKind === 'pre-session' || inPreSessionQuiet(now)) return { ...empty, outcome: 'quiet' };
    if (this.current) return { ...empty, outcome: 'busy' };
    return this.start('tick', now);
  }

  /** The 08:45 / 08:55 IST pre-session pass. Never throws. Waits for a running pass instead of being dropped. */
  async preSession(now: Date): Promise<TickResult> {
    const empty: TickResult = { considered: 0, closed: 0, due: 0, written: 0, outcome: 'off' };
    if (this.mode === 'off') return empty;
    const entryWall = this.wallClock();
    // `now` is re-taken after every wait: the pass stamps views with when it really runs.
    const nowAfterWait = () => new Date(now.getTime() + (this.wallClock() - entryWall));
    const ymd = istYmd(now);
    const giveUpAt = istAt(ymd, PRE_SESSION_GIVE_UP_MIN).getTime();
    this.preSessionWaiting++;
    try {
      for (;;) {
        while (this.current) await this.current.catch(() => undefined);
        const t = nowAfterWait().getTime();
        if (t >= giveUpAt) {
          this.logger.warn(`[news-engine] pre-session pass gave up waiting at ${new Date(t).toISOString()} (09:10 IST) — threads wait for the 5-min pass`);
          return { ...empty, outcome: 'stopped' };
        }
        // A provider backoff that ends inside the window: wait it out instead of dropping the pass.
        if (t < this.providerBackoffUntil) {
          if (this.providerBackoffUntil >= giveUpAt) {
            this.logger.warn('[news-engine] pre-session pass: provider backoff runs past 09:10 IST — skipped');
            return { ...empty, outcome: 'stopped' };
          }
          await this.sleep(this.providerBackoffUntil - t);
          continue;
        }
        if (!this.current) break;
      }
    } finally {
      this.preSessionWaiting--;
    }
    // No await between the loop's exit and start(): `current` is set synchronously.
    return this.start('pre-session', nowAfterWait());
  }

  /** The event a thread is about and its horizon (event + settle; sticky), from `market_events`; null when none. */
  async linkEvent(thread: NewsThreadRow, now: Date = new Date(), eventKind?: string | null): Promise<EventLink | null> {
    const events = await this.loadEvents([thread], now);
    return linkEventPure(thread, events, { now, eventKind });
  }

  private start(kind: PassKind, now: Date): Promise<TickResult> {
    const p = this.pass(now, kind).finally(() => {
      if (this.current === p) {
        this.current = null;
        this.currentKind = null;
      }
    });
    this.current = p;
    this.currentKind = kind;
    return p;
  }

  /** Events from 7 days back, plus any sticky thread's event outside that range (fetched by id). */
  private async loadEvents(threads: readonly NewsThreadRow[], now: Date): Promise<StoredMarketEvent[]> {
    const events = await this.data.eventsFrom(new Date(now.getTime() - EVENTS_BACK_MS)).catch(() => [] as StoredMarketEvent[]);
    const have = new Set(events.map((e) => e.id));
    const missing = [...new Set(threads.map((t) => t.eventId).filter((id): id is string => !!id && !have.has(id)))];
    if (!missing.length) return events;
    const extra = await this.data.eventsByIds(missing).catch(() => [] as StoredMarketEvent[]);
    return [...events, ...extra];
  }

  /**
   * Closes every OPEN thread whose window (event + settle, sticky; else the stored horizonEnd; else 21 days after its
   * last story) is over, paging through ALL open threads by id. Returns the ids closed. A failed page read stops the
   * sweep for this pass (logged); the ranked loop still closes the dead ones it sees.
   */
  private async closeDead(now: Date, res: TickResult): Promise<Set<string>> {
    const closed = new Set<string>();
    const base = await this.data.eventsFrom(new Date(now.getTime() - EVENTS_BACK_MS)).catch(() => [] as StoredMarketEvent[]);
    const have = new Set(base.map((e) => e.id));
    let after: string | null = null;
    for (let page = 0; page < CLOSE_SWEEP_MAX_PAGES; page++) {
      let rows: NewsThreadRow[];
      try {
        rows = await this.repo.openThreadsPage(after, CLOSE_SWEEP_PAGE);
      } catch (e) {
        this.logger.warn(`[news-engine] close sweep: open threads page unavailable — ${msg(e)}`);
        break;
      }
      if (!rows.length) break;
      const missing = [...new Set(rows.map((t) => t.eventId).filter((id): id is string => !!id && !have.has(id)))];
      const extra = missing.length ? await this.data.eventsByIds(missing).catch(() => [] as StoredMarketEvent[]) : [];
      const events = extra.length ? [...base, ...extra] : base;
      for (const thread of rows) {
        const windowEnd = threadWindowEnd(thread, linkEventPure(thread, events, { now }));
        if (windowEnd.getTime() > now.getTime()) continue;
        await this.repo
          .updateThread(thread.id, { status: 'CLOSED' })
          .then(() => {
            closed.add(thread.id);
            res.closed++;
          })
          .catch((e) => this.logger.warn(`[news-engine] closing thread ${thread.id} failed: ${msg(e)}`));
      }
      after = rows[rows.length - 1].id;
      if (rows.length < CLOSE_SWEEP_PAGE) break;
    }
    return closed;
  }

  private async pass(now: Date, kind: PassKind): Promise<TickResult> {
    const res: TickResult = { considered: 0, closed: 0, due: 0, written: 0, outcome: 'done' };
    if (now.getTime() < this.providerBackoffUntil) return { ...res, outcome: 'backoff' };
    const startedWall = this.wallClock();
    const elapsed = () => this.wallClock() - startedWall;
    try {
      if (typeof this.marketCheck.beginTick === 'function') {
        try {
          this.marketCheck.beginTick();
        } catch (e) {
          this.logger.warn(`[news-engine] market check beginTick failed: ${msg(e)}`);
        }
      }
      const dayStart = istDayStart(now);
      const recorded = await this.recordedToday(dayStart);
      if (this.capLeft(dayStart, recorded) <= 0) {
        this.logger.warn(`[news-engine] thread agent: daily cap spent (${NEWS_THREAD_DAILY_CAP}) — existing views stay`);
        return { ...res, outcome: 'cap' };
      }
      // Every OPEN thread past its window is closed first, whatever its importance (final fix M2): the ranked read
      // below sees only the top NEWS_THREAD_SCAN_LIMIT by importance, so low-importance dead threads never left it.
      const swept = await this.closeDead(now, res);
      const threads = (await this.repo.openThreads(NEWS_THREAD_SCAN_LIMIT)).filter((t) => !swept.has(t.id));
      res.considered = threads.length;
      const events = await this.loadEvents(threads, now);

      // Dead threads first: closed here (idempotent with the threader's closeStale), never ranked.
      const alive: Array<{ thread: NewsThreadRow; link: EventLink | null; windowEnd: Date }> = [];
      for (const thread of threads) {
        const link = linkEventPure(thread, events, { now });
        const windowEnd = threadWindowEnd(thread, link);
        if (windowEnd.getTime() <= now.getTime()) {
          await this.repo
            .updateThread(thread.id, { status: 'CLOSED' })
            .then(() => res.closed++)
            .catch((e) => this.logger.warn(`[news-engine] closing thread ${thread.id} failed: ${msg(e)}`));
          continue;
        }
        if ((this.threadBackoff.get(thread.id) ?? 0) > now.getTime()) continue;
        alive.push({ thread, link, windowEnd });
      }

      // Latest view of every live thread in batched reads (DISTINCT ON thread_id, ≤ 250 ids each), so no-view threads
      // can go first (C-NEW-1). A failed batch skips only its threads this pass.
      const withLatest: Array<(typeof alive)[number] & { latest: NewsThreadViewRow | null }> = [];
      for (let i = 0; i < alive.length; i += LATEST_BATCH) {
        const chunk = alive.slice(i, i + LATEST_BATCH);
        const latest = await this.repo.latestViews(chunk.map((a) => a.thread.id)).catch((e) => {
          this.logger.warn(`[news-engine] latest views of ${chunk.length} threads unavailable this pass: ${msg(e)}`);
          return null;
        });
        if (latest) for (const a of chunk) withLatest.push({ ...a, latest: latest.get(a.thread.id) ?? null });
      }

      const slice = evaluationSlice(withLatest, NEWS_THREAD_EVAL_LIMIT, this.rotation);
      this.rotation = slice.nextOffset;
      const due: Candidate[] = [];
      for (const a of slice.picked) {
        const c = await this.candidateOf(a, now, kind, events).catch((e) => {
          this.logger.warn(`[news-engine] thread ${a.thread.id}: trigger check failed — ${msg(e)}`);
          return null;
        });
        if (c) due.push(c);
      }
      due.sort(
        (a, b) =>
          TRIGGER_RANK[a.trigger] - TRIGGER_RANK[b.trigger] ||
          b.thread.lastSeen.getTime() - a.thread.lastSeen.getTime() ||
          b.thread.importance - a.thread.importance,
      );
      res.due = due.length;

      const runs = kind === 'pre-session' ? NEWS_THREAD_PRESESSION_RUNS : NEWS_THREAD_RUNS_PER_TICK;
      let dispatched = 0;
      for (const c of due) {
        if (dispatched >= runs) break;
        if (kind === 'pre-session' && elapsed() >= PRE_SESSION_TIME_CAP_MS) {
          this.logger.log(`[news-engine] pre-session pass hit its ${PRE_SESSION_TIME_CAP_MS / 60_000}-min cap — the rest wait for the next pass`);
          break;
        }
        if (kind === 'tick' && (this.preSessionWaiting > 0 || inPreSessionQuiet(new Date(now.getTime() + elapsed())))) {
          this.logger.log('[news-engine] thread agent: pre-session pass pending or near — no new call this pass');
          break;
        }
        // Each run is stamped with the real time its inputs are read (never the pass start).
        const out = await this.runThread(c, new Date(now.getTime() + elapsed()), dayStart, recorded, kind);
        const after = now.getTime() + elapsed();
        if (out === 'notsent') {
          const n = (this.notsentRuns.get(c.thread.id) ?? 0) + 1;
          if (n >= NOTSENT_MAX_PASSES) {
            this.logger.warn(`[news-engine] thread ${c.thread.id}: not sent ${n} passes in a row — skipped for ${NOTSENT_SKIP_MS / 60_000} min`);
            this.threadBackoff.set(c.thread.id, after + NOTSENT_SKIP_MS);
            this.notsentRuns.delete(c.thread.id);
          } else this.notsentRuns.set(c.thread.id, n);
          continue;
        }
        this.notsentRuns.delete(c.thread.id);
        dispatched++;
        if (out === 'written') res.written++;
        else if (out === 'rejected') this.threadBackoff.set(c.thread.id, after + THREAD_BACKOFF_MS);
        else if (out === 'cap') return { ...res, outcome: 'cap' };
        else if (out === 'busy') return { ...res, outcome: 'stopped' };
        else if (out === 'provider') {
          this.providerBackoffUntil = after + PROVIDER_BACKOFF_MS;
          return { ...res, outcome: 'stopped' };
        }
      }
      return res;
    } catch (e) {
      this.logger.warn(`[news-engine] thread agent ${kind} pass failed: ${msg(e)}`);
      return { ...res, outcome: 'error' };
    }
  }

  private async candidateOf(
    a: { thread: NewsThreadRow; link: EventLink | null; windowEnd: Date; latest: NewsThreadViewRow | null },
    now: Date,
    kind: PassKind,
    events: StoredMarketEvent[],
  ): Promise<Candidate | null> {
    const { thread, latest } = a;
    const [members, corroboration] = await Promise.all([this.repo.membersOf(thread.id), this.corroborator.forThread(thread.id)]);
    const base = { thread, latest, members, corroboration, link: a.link, windowEnd: a.windowEnd, events };
    const market = new Map<string, MarketCheckLike>();
    if (kind === 'pre-session' && preSessionDue(latest, now)) return { ...base, trigger: 'pre-session', market };
    let trigger = triggerOf({ latest, members, corroboration, now });
    if (latest && trigger === null) {
      const unders = [...new Set(latest.views.map((v) => v.underlying))].slice(0, MARKET_CHECKS_PER_THREAD);
      for (const u of unders) {
        const m = await this.safeCheck(u, thread.firstSeen, now);
        if (m) market.set(u, m);
      }
      trigger = triggerOf({ latest, members, corroboration, market: [...market.values()], now });
    }
    return trigger ? { ...base, trigger, market } : null;
  }

  private async safeCheck(underlying: string, since: Date, now: Date): Promise<MarketCheckLike | null> {
    try {
      return await this.marketCheck.check(underlying, since, now);
    } catch (e) {
      this.logger.warn(`[news-engine] market check ${underlying} failed: ${msg(e)}`);
      return null;
    }
  }

  private async runThread(c: Candidate, now: Date, dayStart: Date, recorded: { total: number; opus: number }, kind: PassKind): Promise<RunOutcome> {
    const { thread, link, windowEnd } = c;
    // Reserve synchronously before any await on the call (no await between the check and the take).
    const reservation = this.reserve(dayStart, recorded, wantsHeavyTier(thread, c.corroboration));
    if (!reservation) {
      this.logger.warn(`[news-engine] thread agent: daily cap spent (${NEWS_THREAD_DAILY_CAP}) — thread ${thread.id} keeps its view`);
      return 'cap';
    }
    const tier = this.tier(reservation.heavy);

    let called = false;
    let reply: TransportMessage;
    let input: ThreadPromptInput;
    let tradeable: ReadonlySet<string>;
    let priced: ReadonlySet<string> | null;
    try {
      ({ input, tradeable, priced } = await this.packet(c, now));
      if (c.members.length > 0 && input.stories.length === 0) {
        this.release(reservation);
        this.logger.warn(`[news-engine] thread ${thread.id}: ${c.members.length} member(s) but no story could be read — retry next pass, no AI call`);
        return 'notsent';
      }
      // A check the cold-fetch budget skipped is "not yet", not "nothing moved": retry next pass (bounded).
      const unmeasured = (input.market as MarketCheckLike[]).some((m) => !moveMeasured(m) || (m.missing ?? []).includes('trend'));
      const deferred = this.deferrals.get(thread.id) ?? 0;
      if (kind === 'tick' && unmeasured && deferred < MAX_MARKET_DEFERRALS) {
        this.deferrals.set(thread.id, deferred + 1);
        this.release(reservation);
        this.logger.log(`[news-engine] thread ${thread.id}: market check not measured yet — retry next pass (${deferred + 1}/${MAX_MARKET_DEFERRALS})`);
        return 'notsent';
      }
      this.deferrals.delete(thread.id);
      const request = {
        model: tier.model,
        max_tokens: NEWS_THREAD_MAX_TOKENS,
        output_config: { effort: tier.effort, format: { type: 'json_schema' as const, schema: THREAD_VIEW_SCHEMA as unknown as Record<string, unknown> } },
        system: [{ type: 'text' as const, text: NEWS_THREAD_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' as const } }],
        messages: [{ role: 'user' as const, content: buildThreadUserMessage(input) }],
        cli: { effort: tier.effort },
      };
      called = true;
      reply = await this.llm.messages.create(request);
    } catch (e) {
      const skipped = called && isPreDispatchSkip(e);
      if (!called || skipped) this.release(reservation);
      this.logger.warn(`[news-engine] thread ${thread.id}: ${!called ? 'not sent' : skipped ? 'not dispatched (busy)' : 'AI call failed'} — ${msg(e)}; no view written`);
      return !called ? 'notsent' : skipped ? 'busy' : 'provider';
    }
    if (reply.stop_reason == null || !COMPLETE_STOPS.has(reply.stop_reason)) {
      this.logger.warn(`[news-engine] thread ${thread.id}: reply stopped (${reply.stop_reason ?? 'null stop_reason'}) — no view written`);
      return 'rejected';
    }
    let parsed: ReturnType<typeof validateThreadReply>;
    try {
      const text = (reply.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
      parsed = validateThreadReply(extractJsonObject(text), {
        tradeable,
        allowed: new Set(input.allowedUnderlyings),
        priced,
        madeAt: now,
        windowEnd,
        eventHorizon: link?.horizonEnd ?? null,
      });
    } catch (e) {
      this.logger.warn(`[news-engine] thread ${thread.id}: reply rejected — ${msg(e)}; no view written`);
      return 'rejected';
    }
    try {
      await this.repo.createView({
        threadId: thread.id,
        madeAt: now,
        trigger: c.trigger,
        model: tier.model,
        backfilled: false,
        corroboration: c.corroboration,
        market: input.market,
        history: input.history,
        views: parsed.views,
        raw: {
          promptVersion: NEWS_THREAD_PROMPT_VERSION,
          tier: reservation.heavy ? 'heavy' : 'light',
          effort: tier.effort,
          summary: parsed.summary,
          importance: parsed.importance,
          dropped: parsed.dropped,
          link: link ? { eventId: link.eventId, eventKind: link.eventKind, startsAt: link.startsAt?.toISOString() ?? null, horizonEnd: link.horizonEnd.toISOString() } : null,
          windowEnd: windowEnd.toISOString(),
        },
      });
      const patch: { eventId?: string; horizonEnd?: Date; importance?: number } = {};
      // Sticky: only a thread with no event gets one; an existing link (and its stored horizonEnd) is never replaced.
      if (!thread.eventId && link) {
        patch.eventId = link.eventId;
        patch.horizonEnd = link.horizonEnd;
      }
      if (parsed.importance !== null && parsed.importance !== thread.importance) patch.importance = parsed.importance;
      if (Object.keys(patch).length) await this.repo.updateThread(thread.id, patch);
    } catch (e) {
      this.logger.warn(`[news-engine] thread ${thread.id}: storing the view failed — ${msg(e)}`);
      return 'rejected';
    }
    this.logger.log(`[news-engine] thread ${thread.id} (${c.trigger}, ${tier.model}): ${parsed.views.map((v) => `${v.underlying} ${v.direction} ${v.probability}`).join(', ') || 'no tradeable view'}`);
    return 'written';
  }

  /** The prompt input. Lookups that fail are sent empty rather than blocking the call. */
  private async packet(c: Candidate, now: Date): Promise<{ input: ThreadPromptInput; tradeable: ReadonlySet<string>; priced: ReadonlySet<string> | null }> {
    const { thread, link, windowEnd, events } = c;
    const tradeable = await this.data.tradeable(now).catch(() => new Set<string>([...INDEX_UNDERLYINGS_V2, ...MCX_UNDERLYINGS]));
    const [articles, sources, status] = await Promise.all([
      this.data.articles(c.members.map((m) => m.articleId)).catch(() => [] as ThreadArticle[]),
      this.repo.listSources().catch(() => [] as NewsSourceRow[]),
      this.repo.kindStatus(thread.kind).catch((e): NewsKindStatusRow | null => {
        this.logger.warn(`[news-engine] kind status ${thread.kind} unavailable: ${msg(e)}`);
        return null;
      }),
    ]);
    const extra = [...(link ? EVENT_AFFECTS[link.eventKind] ?? [] : []), ...(c.latest?.views.map((v) => v.underlying) ?? [])];
    const unders = candidateUnderlyings(articles, tradeable, extra).slice(0, MARKET_CHECKS_PER_THREAD);

    const market: MarketCheckLike[] = [];
    const history: HistoryCase[] = [];
    const eventContext: ThreadPromptInput['eventContext'] = [];
    const eventsRepo = { listFrom: async (from: Date) => events.filter((e) => e.startsAt.getTime() >= from.getTime()) };
    for (const u of unders) {
      // Read fresh at run time (the trigger-time check may be minutes old by the 6th call of a pass).
      const m = (await this.safeCheck(u, thread.firstSeen, now)) ?? c.market.get(u) ?? null;
      if (m) market.push(m);
      history.push(...(await this.history.similar(thread.kind, u, link?.eventKind ?? null, HISTORY_PER_UNDERLYING).catch(() => [] as HistoryCase[])));
      eventContext.push({ underlying: u, context: await eventContextFor(u, now, { repo: eventsRepo }).catch((e) => ({ status: 'absent' as const, reason: msg(e) })) });
    }

    const sourceById = new Map(sources.map((s) => [s.id, s]));
    const memberByArticle = new Map(c.members.map((m) => [m.articleId, m]));
    const stories: ThreadStory[] = articles.map((a) => {
      const m = memberByArticle.get(a.id);
      const src = m?.sourceId ? sourceById.get(m.sourceId) : undefined;
      return {
        publishedAt: a.publishedAt.toISOString(),
        source: src?.name ?? a.source,
        sourceType: src?.type ?? null,
        wireGroup: m?.wireGroup ?? null,
        title: a.title,
        summary: a.summary,
        aiRead: a.read,
      };
    });

    // Only underlyings grading can price are offered (final fix I4); a failed read offers all (logged).
    const offered = [...new Set([...unders, ...['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'SENSEX'].filter((u) => tradeable.has(u))])];
    let priced: ReadonlySet<string> | null = null;
    if (typeof this.data.priced === 'function') {
      priced = await this.data.priced(offered, now).catch((e) => {
        this.logger.warn(`[news-engine] thread ${thread.id}: price-line check failed — ${msg(e)}; every allowed underlying offered`);
        return null;
      });
    }
    const input: ThreadPromptInput = {
      now: now.toISOString(),
      thread: { id: thread.id, title: thread.title, kind: thread.kind, claimKey: thread.claimKey, firstSeen: thread.firstSeen.toISOString(), lastSeen: thread.lastSeen.toISOString() },
      windowEnd: windowEnd.toISOString(),
      event:
        link && link.startsAt
          ? {
              title: link.title,
              kind: link.eventKind,
              startsAt: link.startsAt.toISOString(),
              settleEnd: link.horizonEnd.toISOString(),
              hoursToEvent: Math.round(((link.startsAt.getTime() - now.getTime()) / 3_600_000) * 10) / 10,
            }
          : null,
      stories,
      corroboration: c.corroboration,
      market,
      history,
      calibration: status ? { kind: thread.kind, state: status.state, graded: status.graded, brier: status.brier, buckets: status.buckets } : null,
      eventContext,
      allowedUnderlyings: priced ? offered.filter((u) => priced!.has(u)) : offered,
      previousView: c.latest ? { madeAt: c.latest.madeAt.toISOString(), trigger: c.latest.trigger, views: c.latest.views } : null,
      trigger: c.trigger,
    };
    return { input, tradeable, priced };
  }

  /** Heavy: NEWS_THREAD_MODEL / NEWS_THREAD_EFFORT (opus-5-5 / high). Light: NEWS_THREAD_LIGHT_MODEL / _EFFORT (sonnet-5-5 / medium). */
  private tier(heavy: boolean): { model: string; effort: Effort } {
    const raw = (k: string) => this.config?.get<string>(k)?.trim();
    const pick = (modelKey: string, effortKey: string, model: string, effort: Effort) => {
      const e = raw(effortKey)?.toLowerCase() as Effort | undefined;
      return { model: raw(modelKey) || model, effort: e && EFFORTS.includes(e) ? e : effort };
    };
    return heavy
      ? pick('NEWS_THREAD_MODEL', 'NEWS_THREAD_EFFORT', NEWS_THREAD_DEFAULT_MODEL, 'high')
      : pick('NEWS_THREAD_LIGHT_MODEL', 'NEWS_THREAD_LIGHT_EFFORT', NEWS_THREAD_LIGHT_MODEL, 'medium');
  }

  private async recordedToday(dayStart: Date): Promise<{ total: number; opus: number }> {
    try {
      const r = await this.data.callsSince(dayStart);
      return { total: Number(r?.total) || 0, opus: Number(r?.opus) || 0 };
    } catch (e) {
      this.logger.warn(`[news-engine] ai_calls count unavailable, capping on the in-process count: ${msg(e)}`);
      return { total: 0, opus: 0 };
    }
  }

  private roll(dayStart: Date, recorded: { total: number; opus: number }): void {
    const day = dayStart.toISOString();
    if (day !== this.callsDay) {
      this.callsDay = day;
      this.callsToday = 0;
      this.opusToday = 0;
    }
    // The ledger already includes our own finished calls: max, never sum.
    this.callsToday = Math.max(this.callsToday, recorded.total);
    this.opusToday = Math.max(this.opusToday, recorded.opus);
  }

  private capLeft(dayStart: Date, recorded: { total: number; opus: number }): number {
    this.roll(dayStart, recorded);
    return NEWS_THREAD_DAILY_CAP - this.callsToday;
  }

  /**
   * Synchronous: roll the IST day, raise to the ledger counts, then take one slot (and an Opus slot when the thread
   * wants the heavy tier and Opus is not spent — else the light tier) or refuse when the total cap is spent.
   */
  private reserve(dayStart: Date, recorded: { total: number; opus: number }, wantsHeavy: boolean): Reservation | null {
    this.roll(dayStart, recorded);
    if (this.callsToday >= NEWS_THREAD_DAILY_CAP) return null;
    // Opus is counted by the SERVED model name (same rule as the ledger: model contains "opus").
    const opusLeft = this.opusToday < NEWS_THREAD_OPUS_CAP;
    const heavyIsOpus = isOpusModel(this.tier(true).model);
    const lightIsOpus = isOpusModel(this.tier(false).model);
    let heavy = wantsHeavy && (!heavyIsOpus || opusLeft);
    if (!heavy && lightIsOpus && !opusLeft) {
      // Misconfigured light tier on Opus with Opus spent: try a non-Opus heavy tier, else refuse.
      if (!heavyIsOpus) heavy = true;
      else return null;
    }
    const opus = heavy ? heavyIsOpus : lightIsOpus;
    this.callsToday++;
    if (opus) this.opusToday++;
    return { day: this.callsDay, heavy, opus };
  }

  /** Gives back a slot whose call was never dispatched (same IST day only). */
  private release(r: Reservation): void {
    if (r.day !== this.callsDay) return;
    if (this.callsToday > 0) this.callsToday--;
    if (r.opus && this.opusToday > 0) this.opusToday--;
  }
}

// ─── Default data reader + transport provider (Task 10 wires them) ───────────────────────────────────────────

/** ThreadAgentData over Prisma (existing tables only; read-only). */
@Injectable()
export class PrismaThreadAgentData implements ThreadAgentData {
  constructor(
    private readonly prisma: PrismaService,
    // The grading price lines (final fix I4): views only where a grade can be read. Absent = no restriction.
    @Optional() @Inject(NEWS_PRICE_LINES) private readonly gradeMarket?: Pick<CandleGradeMarket, 'recentlyPriced'> | null,
  ) {}

  async priced(names: readonly string[], now: Date): Promise<ReadonlySet<string>> {
    if (!this.gradeMarket) return new Set(names.map((n) => n.toUpperCase()));
    return this.gradeMarket.recentlyPriced(names, now);
  }

  async articles(ids: readonly string[]): Promise<ThreadArticle[]> {
    if (!ids.length) return [];
    const [rows, reads] = await Promise.all([
      this.prisma.newsArticle.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, title: true, summary: true, source: true, publishedAt: true, instruments: true, indices: true, sectors: true },
      }),
      this.prisma.newsAiRead.findMany({ where: { articleId: { in: [...ids] } } }),
    ]);
    const byArticle = new Map(reads.map((r) => [r.articleId, r]));
    return rows.map((a) => {
      const r = byArticle.get(a.id);
      return {
        id: a.id,
        title: a.title,
        summary: a.summary ?? null,
        source: a.source,
        publishedAt: a.publishedAt,
        instruments: a.instruments ?? [],
        indices: a.indices ?? [],
        sectors: a.sectors ?? [],
        read: r ? { direction: r.direction, strength: r.strength, importance: r.importance, takeaway: r.takeaway, affected: r.affected } : null,
      };
    });
  }

  async eventsFrom(from: Date): Promise<StoredMarketEvent[]> {
    const rows = await this.prisma.marketEvent.findMany({ where: { startsAt: { gte: from } }, orderBy: { startsAt: 'asc' } });
    return rows as unknown as StoredMarketEvent[];
  }

  async eventsByIds(ids: readonly string[]): Promise<StoredMarketEvent[]> {
    if (!ids.length) return [];
    const rows = await this.prisma.marketEvent.findMany({ where: { id: { in: [...ids] } } });
    return rows as unknown as StoredMarketEvent[];
  }

  async tradeable(now: Date): Promise<ReadonlySet<string>> {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const rows = await this.prisma.instrument.findMany({ where: { exchange: { in: ['NFO', 'BFO', 'MCX'] }, expiry: { gte: day } }, select: { name: true }, distinct: ['name'] });
    const set = new Set(rows.map((r) => r.name.trim().toUpperCase()));
    if (set.size === 0) throw new Error('no F&O/MCX instruments in the master');
    return set;
  }

  async callsSince(dayStart: Date): Promise<{ total: number; opus: number }> {
    const where = { job: NEWS_THREAD_JOB, createdAt: { gte: dayStart }, OR: [{ errorClass: null }, { errorClass: { notIn: [...AI_SKIP_ERROR_CLASSES] } }] };
    const [total, opus] = await Promise.all([
      this.prisma.aiCall.count({ where }),
      this.prisma.aiCall.count({ where: { ...where, model: { contains: 'opus', mode: 'insensitive' as const } } }),
    ]);
    return { total, opus };
  }
}

/**
 * The thread agent transport — same choice as the ops diagnosis: AI_GATEWAY_SENTINEL=true → the gateway; else the
 * direct recorded transport (SENTINEL_JUDGE picks cli / api / vertex; agents routing when AI_AGENTS=on via
 * config/ai-agents.json `news.thread` → background) writing one `ai_calls` row per call with job `news.thread`.
 */
export const newsThreadLlmProvider: FactoryProvider<MessagesTransport> = {
  provide: NEWS_THREAD_LLM,
  useFactory: (config: ConfigService, cli: ClaudeCliTransport, gateway: AiGateway, calls: AiCallRepository): MessagesTransport =>
    config.get<string>('AI_GATEWAY_SENTINEL')?.trim().toLowerCase() === 'true'
      ? new SentinelGatewayTransport(gateway)
      : directRecordedTransport({
          judge: judgeTransportFrom(config.get<string>('SENTINEL_JUDGE')),
          cli,
          apiKey: config.get<string>('ANTHROPIC_API_KEY'),
          record: aiCallsRecordingOn(config.get<string>('AI_CALLS_RECORD')),
          audit: calls,
          jobOf: () => NEWS_THREAD_JOB,
        }),
  inject: [ConfigService, ClaudeCliTransport, AI_GATEWAY, AiCallRepository],
};
