import type { MessagesTransport, TransportMessage } from '../../ai-gateway/transport.types';
import type { StoredMarketEvent } from '../../news-events/types';
import { linkEvent, threadWindowEnd } from '../agent/event-link';
import { candidateUnderlyings, EVENT_AFFECTS, MARKET_CHECKS_PER_THREAD, type MarketCheckLike, type ThreadArticle } from '../agent/thread-agent.service';
import { buildThreadUserMessage, NEWS_THREAD_MAX_TOKENS, NEWS_THREAD_PROMPT_VERSION, NEWS_THREAD_SYSTEM_PROMPT, type ThreadPromptInput, type ThreadStory } from '../agent/thread.prompt';
import { extractJsonObject, THREAD_VIEW_SCHEMA, validateThreadReply } from '../agent/thread.schema';
import type { HistoryCase, NewsKind, NewsSourceRow, NewsThreadRow } from '../domain/news-engine.types';
import type { NewsEngineRepository } from '../repositories/news-engine.repository';
import { corroborate } from '../sources/corroboration';
import { wireGroup } from '../sources/wire-detect';
import { assignThread, fallbackClaim, THREAD_MIN_IMPORTANCE } from '../threading/threader.domain';

/**
 * News engine BACKFILL (Task 10; spec "Decisions after the builder check": history input only). Rebuilds threads and
 * one view per thread from the past — articles of news_impacts clusters since 2026-10-24 and news_ai_reads since
 * 2026-11-23 — so the thread agent's history block and the calibration have cases on day one.
 *
 * Leak safety: each thread's view is made AS OF just after its last story (madeAt = lastSeen + 1 min); the prompt adds
 * "do not use knowledge of what happened after <asOf>", the market check and history read only up to asOf, and the
 * grader later grades the view like any other (at its horizon end, on stored bars).
 *
 * What it writes (only with --write; the default is a dry run that reads, plans and prints — no AI call, no row):
 *  - news_threads rows with status CLOSED (never read by the live threader, the agent, the desk or the wake);
 *  - their news_thread_members;
 *  - one news_thread_views row per thread with backfilled = true (trigger 'backfill'). Every grade of it is then
 *    backfilled = true, which the promotion never counts and HistoryService ranks after live-made cases.
 * Spend: at most --max-calls AI calls (default 150), counted BEFORE each call; job `news.thread.backfill`, so the
 * live `news.thread` daily cap is untouched. Articles already in a thread are skipped, and nothing newer than
 * --until (default now − 72 h, past the live threader's 48 h look-back) is touched.
 */

export const BACKFILL_IMPACTS_SINCE = '2026-10-24';
export const BACKFILL_READS_SINCE = '2026-11-23';
export const BACKFILL_DEFAULT_MAX_CALLS = 150;
/** Articles newer than this before now are left to the live threader (its look-back is 48 h). */
export const BACKFILL_LIVE_GAP_MS = 72 * 3_600_000;
export const BACKFILL_JOB = 'news.thread.backfill';
export const BACKFILL_DEFAULT_MODEL = 'claude-sonnet-5-5';
export const BACKFILL_TRIGGER = 'backfill';
const AS_OF_LAG_MS = 60_000;
const COMPLETE_STOPS: ReadonlySet<string> = new Set(['end_turn', 'stop_sequence']);
const IST_MS = 330 * 60_000;
const day = (ymd: string): Date | null => (/^\d{4}-\d{2}-\d{2}$/.test(ymd) && Number.isFinite(Date.parse(`${ymd}T00:00:00Z`)) ? new Date(Date.parse(`${ymd}T00:00:00Z`) - IST_MS) : null);

export interface BackfillOptions {
  /** false = dry run (the default): read, plan, print; no AI call, no write. */
  write: boolean;
  maxCalls: number;
  impactsSince: Date;
  readsSince: Date;
  until: Date;
  model: string;
  effort: 'low' | 'medium' | 'high';
}

/** CLI flags: [--dry-run | --write] [--max-calls N] [--impacts-since YYYY-MM-DD] [--reads-since YYYY-MM-DD] [--until ISO]. */
export function parseBackfillArgs(argv: readonly string[], now: Date, env: Record<string, string | undefined> = {}): BackfillOptions | { error: string } {
  const val = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const known = new Set(['--dry-run', '--write', '--max-calls', '--impacts-since', '--reads-since', '--until']);
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    if (!known.has(argv[i])) return { error: `unknown flag ${argv[i]}` };
  }
  const write = argv.includes('--write') && !argv.includes('--dry-run');
  const mc = val('--max-calls');
  const maxCalls = mc === undefined ? BACKFILL_DEFAULT_MAX_CALLS : Math.floor(Number(mc));
  if (!Number.isFinite(maxCalls) || maxCalls < 0 || maxCalls > 1_000) return { error: '--max-calls must be 0..1000' };
  const impactsSince = day(val('--impacts-since') ?? BACKFILL_IMPACTS_SINCE);
  const readsSince = day(val('--reads-since') ?? BACKFILL_READS_SINCE);
  if (!impactsSince || !readsSince) return { error: '--impacts-since / --reads-since must be YYYY-MM-DD' };
  const latest = now.getTime() - BACKFILL_LIVE_GAP_MS;
  const u = val('--until');
  const untilRaw = u === undefined ? latest : Date.parse(u);
  if (!Number.isFinite(untilRaw)) return { error: '--until must be an ISO time' };
  const effortRaw = (env.NEWS_BACKFILL_EFFORT ?? 'medium').trim().toLowerCase();
  const effort = (['low', 'medium', 'high'] as const).find((e) => e === effortRaw) ?? 'medium';
  return { write, maxCalls, impactsSince, readsSince, until: new Date(Math.min(untilRaw, latest)), model: env.NEWS_BACKFILL_MODEL?.trim() || BACKFILL_DEFAULT_MODEL, effort };
}

/** One article the backfill may thread (news_articles + its read / its impact cluster). */
export interface BackfillArticle {
  id: string;
  title: string;
  summary: string | null;
  source: string;
  publishedAt: Date;
  /** news_clusters id of a news_impacts cluster (articles of one cluster join one thread), else null. */
  clusterId: string | null;
  /** news_ai_reads.importance, null when never read. */
  importance: number | null;
  /** The article belongs to a news_impacts cluster (relevance ≥ 0.4 already judged). */
  fromImpact: boolean;
}

export interface PlannedThread {
  id: string;
  claimKey: string;
  kind: NewsKind;
  title: string;
  firstSeen: Date;
  lastSeen: Date;
  importance: number;
  articles: BackfillArticle[];
}

/**
 * Threads from past articles without an AI call: articles of one news_impacts cluster join one thread; otherwise the
 * live threader's no-AI path (fallback claim: kind from the headline, trigram title similarity ≥ 0.45 within the
 * 21-day window — Task 2's assignThread). Only articles with importance ≥ 40 or from an impact cluster. Pure.
 */
export function planBackfillThreads(articles: readonly BackfillArticle[]): PlannedThread[] {
  const eligible = articles.filter((a) => a.fromImpact || (a.importance !== null && a.importance >= THREAD_MIN_IMPORTANCE));
  const sorted = [...eligible].sort((a, b) => a.publishedAt.getTime() - b.publishedAt.getTime() || a.id.localeCompare(b.id));
  const threads: PlannedThread[] = [];
  const byCluster = new Map<string, PlannedThread>();
  const seen = new Set<string>();
  for (const a of sorted) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    const claim = fallbackClaim(a);
    let t = a.clusterId ? byCluster.get(a.clusterId) : undefined;
    if (!t) {
      const rows = threads.map((x) => ({ id: x.id, claimKey: x.claimKey, kind: x.kind, title: x.title, status: 'OPEN', horizonEnd: null, lastSeen: x.lastSeen }) as unknown as NewsThreadRow);
      const hit = assignThread(a, claim, rows);
      t = hit ? threads.find((x) => x.id === hit) : undefined;
    }
    if (!t) {
      t = { id: `bf-${threads.length + 1}`, claimKey: claim.key, kind: claim.kind as NewsKind, title: a.title, firstSeen: a.publishedAt, lastSeen: a.publishedAt, importance: a.importance ?? THREAD_MIN_IMPORTANCE, articles: [] };
      threads.push(t);
    }
    t.articles.push(a);
    if (a.publishedAt > t.lastSeen) t.lastSeen = a.publishedAt;
    t.importance = Math.max(t.importance, a.importance ?? 0);
    if (a.clusterId) byCluster.set(a.clusterId, t);
  }
  return threads;
}

/** When the thread's backfilled view is "made": just after its last story. */
export const backfillAsOf = (t: Pick<PlannedThread, 'lastSeen'>): Date => new Date(t.lastSeen.getTime() + AS_OF_LAG_MS);

/** The no-hindsight rule added to the live system prompt. */
export function backfillRule(asOf: Date): string {
  const iso = asOf.toISOString();
  return [
    `BACKFILL (as of ${iso}): this view is made for a past moment. Do not use knowledge of what happened after ${iso}`,
    '- no later prices, decisions, results or news, even if you remember them. Judge only from the data block and what',
    'was publicly known by then; the grade compares your call with what came next, so hindsight makes it worthless.',
  ].join('\n');
}
export const backfillSystemPrompt = (asOf: Date): string => `${NEWS_THREAD_SYSTEM_PROMPT}\n\n${backfillRule(asOf)}`;

/** The threads that get a view, most important first, at most `max`. */
export function selectForViews(threads: readonly PlannedThread[], max: number): PlannedThread[] {
  return [...threads]
    .sort((a, b) => b.importance - a.importance || b.articles.length - a.articles.length || b.lastSeen.getTime() - a.lastSeen.getTime())
    .slice(0, Math.max(0, max));
}

export interface BackfillDeps {
  /** Candidate articles (impact clusters since impactsSince, reads since readsSince, published ≤ until). Read-only. */
  articles(opts: Pick<BackfillOptions, 'impactsSince' | 'readsSince' | 'until'>): Promise<BackfillArticle[]>;
  /** Which of these articles are already in a thread (live or an earlier backfill): skipped. */
  threaded(ids: readonly string[]): Promise<ReadonlySet<string>>;
  events(from: Date, to: Date): Promise<StoredMarketEvent[]>;
  tradeable(at: Date): Promise<ReadonlySet<string>>;
  /** Full story rows with their AI read (the agent's PrismaThreadAgentData.articles). */
  stories(ids: readonly string[]): Promise<ThreadArticle[]>;
  sources(): Promise<NewsSourceRow[]>;
  /** Market check at asOf, from stored bars only (moveAtr since the first story). */
  market(underlying: string, since: Date, asOf: Date): Promise<MarketCheckLike>;
  /** Graded cases decided before asOf only. */
  history(kind: NewsKind, underlying: string, eventKind: string | null, asOf: Date): Promise<HistoryCase[]>;
  llm: MessagesTransport;
  repo: Pick<NewsEngineRepository, 'createThread' | 'addMember' | 'createView'>;
  log(line: string): void;
}

export interface BackfillSummary {
  dryRun: boolean;
  articles: number;
  skippedThreaded: number;
  threads: number;
  selected: number;
  calls: number;
  written: number;
  rejected: number;
  failed: number;
}

const textOf = (m: TransportMessage): string => (m.content ?? []).filter((b) => b.type === 'text').map((b) => (b as { text?: string }).text ?? '').join('');
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function runBackfill(deps: BackfillDeps, opts: BackfillOptions): Promise<BackfillSummary> {
  const all = await deps.articles(opts);
  const done = await deps.threaded(all.map((a) => a.id));
  const fresh = all.filter((a) => !done.has(a.id) && a.publishedAt.getTime() <= opts.until.getTime());
  const threads = planBackfillThreads(fresh);
  const selected = selectForViews(threads, opts.maxCalls);
  const sum: BackfillSummary = { dryRun: !opts.write, articles: fresh.length, skippedThreaded: all.length - fresh.length, threads: threads.length, selected: selected.length, calls: 0, written: 0, rejected: 0, failed: 0 };
  deps.log(`backfill ${opts.write ? 'WRITE' : 'DRY RUN'}: ${all.length} articles (${sum.skippedThreaded} already threaded / too new) → ${threads.length} threads; ${selected.length} get a view (max ${opts.maxCalls} AI calls, model ${opts.model})`);
  for (const t of selected) deps.log(`  ${t.kind.padEnd(16)} imp ${String(t.importance).padStart(3)} ×${t.articles.length}  ${t.lastSeen.toISOString()}  ${t.title.slice(0, 100)}`);
  if (!opts.write) return sum;

  const sources = await deps.sources().catch(() => [] as NewsSourceRow[]);
  const sourceByName = new Map(sources.map((s) => [s.name, s]));
  for (const t of selected) {
    if (sum.calls >= opts.maxCalls) break;
    const asOf = backfillAsOf(t);
    try {
      const events = await deps.events(new Date(t.firstSeen.getTime() - 7 * 86_400_000), new Date(asOf.getTime() + 90 * 86_400_000));
      const link = linkEvent({ claimKey: t.claimKey, kind: t.kind, title: t.title, lastSeen: t.lastSeen }, events, { now: asOf });
      const windowEnd = threadWindowEnd({ lastSeen: t.lastSeen }, link);
      const tradeable = await deps.tradeable(asOf);
      const rows = (await deps.stories(t.articles.map((a) => a.id))).filter((s) => s.publishedAt.getTime() <= asOf.getTime());
      if (!rows.length) {
        sum.failed++;
        continue;
      }
      const peers: Array<{ title: string; summary: string | null; wireGroup: string | null }> = [];
      const members = rows.map((s) => {
        const g = wireGroup({ title: s.title, summary: s.summary }, peers);
        peers.push({ title: s.title, summary: s.summary, wireGroup: g });
        return { articleId: s.id, sourceId: sourceByName.get(s.source)?.id ?? null, wireGroup: g, title: s.title, source: s.source };
      });
      const corroboration = corroborate(members, sources);
      const unders = candidateUnderlyings(rows, tradeable, link ? EVENT_AFFECTS[link.eventKind] ?? [] : []).slice(0, MARKET_CHECKS_PER_THREAD);
      const market: MarketCheckLike[] = [];
      const history: HistoryCase[] = [];
      for (const u of unders) {
        market.push(await deps.market(u, t.firstSeen, asOf));
        history.push(...(await deps.history(t.kind, u, link?.eventKind ?? null, asOf).catch(() => [] as HistoryCase[])));
      }
      const stories: ThreadStory[] = rows.map((s, i) => ({
        publishedAt: s.publishedAt.toISOString(),
        source: s.source,
        sourceType: sourceByName.get(s.source)?.type ?? null,
        wireGroup: members[i].wireGroup,
        title: s.title,
        summary: s.summary,
        aiRead: s.read,
      }));
      const input: ThreadPromptInput = {
        now: asOf.toISOString(),
        thread: { id: t.id, title: t.title, kind: t.kind, claimKey: t.claimKey, firstSeen: t.firstSeen.toISOString(), lastSeen: t.lastSeen.toISOString() },
        windowEnd: windowEnd.toISOString(),
        event: link && link.startsAt ? { title: link.title, kind: link.eventKind, startsAt: link.startsAt.toISOString(), settleEnd: link.horizonEnd.toISOString(), hoursToEvent: Math.round(((link.startsAt.getTime() - asOf.getTime()) / 3_600_000) * 10) / 10 } : null,
        stories,
        corroboration,
        market,
        history,
        calibration: null,
        eventContext: [],
        allowedUnderlyings: [...new Set([...unders, ...['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'SENSEX'].filter((u) => tradeable.has(u))])],
        previousView: null,
        trigger: BACKFILL_TRIGGER,
      };
      // The cap is spent BEFORE the await: a slow or failed call still counts.
      sum.calls++;
      const reply = await deps.llm.messages.create({
        model: opts.model,
        max_tokens: NEWS_THREAD_MAX_TOKENS,
        output_config: { effort: opts.effort, format: { type: 'json_schema', schema: THREAD_VIEW_SCHEMA as unknown as Record<string, unknown> } },
        system: [{ type: 'text', text: backfillSystemPrompt(asOf) }],
        messages: [{ role: 'user', content: buildThreadUserMessage(input) }],
        cli: { effort: opts.effort },
      } as never);
      if (reply.stop_reason == null || !COMPLETE_STOPS.has(reply.stop_reason)) {
        sum.rejected++;
        deps.log(`  ! ${t.title.slice(0, 60)}: reply stopped (${reply.stop_reason ?? 'null'})`);
        continue;
      }
      const parsed = validateThreadReply(extractJsonObject(textOf(reply)), { tradeable, allowed: new Set(input.allowedUnderlyings), madeAt: asOf, windowEnd, eventHorizon: link?.horizonEnd ?? null });
      const thread = await deps.repo.createThread({
        claimKey: t.claimKey,
        kind: t.kind,
        title: t.title,
        status: 'CLOSED',
        eventId: link?.eventId ?? null,
        horizonEnd: link?.horizonEnd ?? null,
        firstSeen: t.firstSeen,
        lastSeen: t.lastSeen,
        importance: parsed.importance ?? t.importance,
      });
      for (const m of members) await deps.repo.addMember({ threadId: thread.id, articleId: m.articleId, sourceId: m.sourceId, wireGroup: m.wireGroup, addedAt: asOf });
      await deps.repo.createView({
        threadId: thread.id,
        madeAt: asOf,
        trigger: BACKFILL_TRIGGER,
        model: opts.model,
        backfilled: true,
        corroboration,
        market,
        history,
        views: parsed.views,
        raw: { backfill: true, asOf: asOf.toISOString(), promptVersion: NEWS_THREAD_PROMPT_VERSION, job: BACKFILL_JOB, summary: parsed.summary, dropped: parsed.dropped },
      });
      sum.written++;
      deps.log(`  + ${t.title.slice(0, 60)} → ${parsed.views.map((v) => `${v.underlying} ${v.direction} ${v.probability}`).join(', ') || 'no tradeable view'}`);
    } catch (e) {
      sum.failed++;
      deps.log(`  ! ${t.title.slice(0, 60)}: ${errText(e)}`);
    }
  }
  deps.log(`backfill done: ${sum.calls} AI calls, ${sum.written} threads+views written (backfilled), ${sum.rejected} rejected, ${sum.failed} failed`);
  return sum;
}
