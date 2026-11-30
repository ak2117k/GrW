import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { DeskNewsAct, DeskNewsBlock, DeskNewsEventRisk, DeskNewsPort, DeskNewsView, Proposal } from '../../desk-manager/domain/desk.types';
import { cut, DESK_BLOCK_MS, timedValue } from '../../desk-manager/domain/packet-blocks';
import type { NewsDeskMode, NewsEngineMode, NewsKind, NewsKindState, NewsKindStatusRow, NewsThreadRow, NewsThreadViewRow, ThreadView } from '../domain/news-engine.types';
import { NEWS_DESK_MODE, NEWS_ENGINE_MODE } from '../news-engine.tokens';
import { NewsEngineRepository } from '../repositories/news-engine.repository';

/** Views in the desk `news` block: the top 8 by thread importance × |probability − 0.5|. */
export const DESK_NEWS_VIEW_CAP = 8;
/** OPEN threads read per packet (most important first). */
export const DESK_NEWS_THREADS_READ = 50;
/** Free text in the block / a lead: title, each reason (at most 3). */
export const DESK_NEWS_TITLE_CHARS = 160;
export const DESK_NEWS_REASON_CHARS = 200;
export const DESK_NEWS_REASONS = 3;
/** Event-risk lines in the block. */
export const DESK_NEWS_EVENT_RISK_CAP = 16;
/** The event-risk read's own box inside the news block's 3 s: a slow calendar never costs the views. */
export const DESK_NEWS_EVENT_RISK_MS = 1_500;

/**
 * The event-risk line source (Task 8's event-risk rule over the stored calendar; Task 10 binds it). For each
 * underlying: the next high-impact event that affects it and whether `now` is inside the rule's window (1 trading
 * day before the event). Shadow only: the desk sees it as context, it never blocks an OPEN.
 */
export interface NewsDeskEventRiskPort {
  lines(underlyings: readonly string[], now: Date): Promise<DeskNewsEventRisk[]>;
}
export const NEWS_DESK_EVENT_RISK = 'NEWS_DESK_EVENT_RISK';

/** One live (not backfilled) thread view entry, enriched for the desk. */
interface Entry {
  thread: NewsThreadRow;
  view: NewsThreadViewRow;
  v: ThreadView;
  kindState: NewsKindState;
  eventAt: string | null;
  score: number;
}

/**
 * What an OPEN on a lead of this kind may do now. NEWS_ENGINE shadow: every lead is context (no paper, no live);
 * on: the kind's promotion state.
 */
export function newsLeadAct(mode: NewsEngineMode, state: NewsKindState): DeskNewsAct {
  return mode === 'on' ? state : 'context';
}

/** importance (0–100) × |probability − 0.5|: a strong, important call ranks first. */
export function newsViewScore(importance: number, probability: number): number {
  const imp = Number.isFinite(importance) ? Math.max(0, importance) : 0;
  const p = Number.isFinite(probability) ? probability : 0.5;
  return imp * Math.abs(p - 0.5);
}

const isoOf = (d: Date | null | undefined): string | null => (d instanceof Date && Number.isFinite(d.getTime()) ? d.toISOString() : null);
const reasonsOf = (r: unknown): string[] => (Array.isArray(r) ? r.slice(0, DESK_NEWS_REASONS).map((x) => cut(x, DESK_NEWS_REASON_CHARS)) : []);

/**
 * The news engine's side of the desk packet (plan Task 7):
 *  - block(now, underlyings): the `news` block — the top DESK_NEWS_VIEW_CAP live thread views of OPEN threads
 *    (horizon still ahead, never backfilled) by importance × |p − 0.5|, plus the event-risk lines (context only).
 *  - leads(since, now): news leads, the desk's 5th proposal source (kind 'news') — one per (view, underlying) of a
 *    latest view made at or after `since`; `detail.acts` says what an OPEN on it may do (context / paper / live).
 * Enabled only when NEWS_ENGINE is shadow / on AND NEWS_DESK=on (final fix I1). Otherwise enabled() is false and
 * both return nothing (the packet has no `news` key, no news proposals, the prompt no NEWS section: v4).
 * Both read one snapshot per packet time (memoised), so the two calls of one build cost one read.
 */
@Injectable()
export class NewsDeskProvider implements DeskNewsPort {
  private memo: { at: number; snap: Promise<Entry[]> } | null = null;

  constructor(
    @Inject(NEWS_ENGINE_MODE) private readonly mode: NewsEngineMode,
    private readonly repo: NewsEngineRepository,
    // market_events (read-only): the linked event's start time. Absent = eventAt null.
    @Optional() private readonly prisma?: PrismaService | null,
    @Optional() @Inject(NEWS_DESK_EVENT_RISK) private readonly eventRisk?: NewsDeskEventRiskPort | null,
    // NEWS_DESK (off | on). Absent = off: the desk never sees news unless the owner turns it on.
    @Optional() @Inject(NEWS_DESK_MODE) private readonly desk?: NewsDeskMode | null,
  ) {}

  /** NEWS_ENGINE shadow / on AND NEWS_DESK=on. */
  enabled(): boolean {
    return this.mode !== 'off' && this.desk === 'on';
  }

  async block(now: Date, underlyings: readonly string[] = []): Promise<DeskNewsBlock> {
    if (!this.enabled()) return { views: [], eventRisk: [] };
    const entries = await this.snapshot(now);
    const top = [...entries].sort((a, b) => b.score - a.score || b.view.madeAt.getTime() - a.view.madeAt.getTime()).slice(0, DESK_NEWS_VIEW_CAP);
    const views: DeskNewsView[] = top.map((e) => ({
      underlying: e.v.underlying,
      direction: e.v.direction,
      probability: e.v.probability,
      moveBand: e.v.moveBand,
      horizonEnd: e.v.horizonEnd,
      pricedIn: e.v.pricedIn,
      reasons: reasonsOf(e.v.reasons),
      threadId: e.thread.id,
      title: cut(e.thread.title, DESK_NEWS_TITLE_CHARS),
      kind: e.thread.kind,
      kindState: e.kindState,
      corroboration: Number(e.view.corroboration?.independent ?? 0) || 0,
      eventAt: e.eventAt,
      acts: newsLeadAct(this.mode, e.kindState),
    }));
    const out: DeskNewsBlock = { views, eventRisk: [] };
    const port = this.eventRisk;
    if (!port) {
      out.eventRiskNote = 'event-risk reader not wired: no event-risk lines (this is NOT a finding that no event is near)';
      return out;
    }
    const wanted = [...new Set([...underlyings, ...views.map((v) => v.underlying)].map((u) => String(u ?? '').trim().toUpperCase()).filter(Boolean))];
    const lines = await timedValue(() => port.lines(wanted, now), DESK_NEWS_EVENT_RISK_MS);
    if (lines.ok) out.eventRisk = (lines.value ?? []).slice(0, DESK_NEWS_EVENT_RISK_CAP);
    else out.eventRiskNote = `event-risk lines unavailable: ${lines.reason} (this is NOT a finding that no event is near)`;
    return out;
  }

  async leads(since: Date, now: Date): Promise<Proposal[]> {
    if (!this.enabled()) return [];
    const entries = await this.snapshot(now);
    return entries
      .filter((e) => e.view.madeAt.getTime() >= since.getTime())
      .map((e) => {
        const act = newsLeadAct(this.mode, e.kindState);
        const p = Math.round(e.v.probability * 100);
        return {
          ref: `news:${e.view.id}:${e.v.underlying}`,
          kind: 'news' as const,
          at: e.view.madeAt.toISOString(),
          underlying: e.v.underlying,
          text: cut(`${e.v.direction} ${e.v.underlying} ${p}% by ${e.v.horizonEnd} (${e.thread.kind}, ${act}): ${e.thread.title}`),
          detail: {
            threadId: e.thread.id,
            viewId: e.view.id,
            kind: e.thread.kind,
            kindState: e.kindState,
            acts: act,
            direction: e.v.direction,
            probability: e.v.probability,
            moveBand: e.v.moveBand,
            horizonEnd: e.v.horizonEnd,
            pricedIn: e.v.pricedIn,
            corroboration: Number(e.view.corroboration?.independent ?? 0) || 0,
            eventAt: e.eventAt,
            reasons: reasonsOf(e.v.reasons),
          },
        };
      });
  }

  /**
   * What an OPEN on this view's thread may do NOW (I3: re-read at act / fire time, never the packet's copy):
   * NEWS_ENGINE mode × the kind's current state. Off, an unknown view or thread → context.
   */
  async actsNow(viewId: string): Promise<DeskNewsAct> {
    if (!this.enabled()) return 'context';
    const view = await this.repo.getView(viewId);
    if (!view) return 'context';
    const thread = await this.repo.getThread(view.threadId);
    if (!thread) return 'context';
    const status = await this.repo.kindStatus(thread.kind);
    return newsLeadAct(this.mode, status.state);
  }

  private snapshot(now: Date): Promise<Entry[]> {
    const at = now.getTime();
    if (this.memo && this.memo.at === at) return this.memo.snap;
    const snap = this.read(now);
    snap.catch(() => undefined);
    this.memo = { at, snap };
    return snap;
  }

  /** OPEN threads → their latest live view → entries whose horizon is still ahead. */
  private async read(now: Date): Promise<Entry[]> {
    const [threads, statuses] = await Promise.all([this.repo.openThreads(DESK_NEWS_THREADS_READ), this.repo.listKindStatus()]);
    const stateOf = new Map<NewsKind, NewsKindState>(statuses.map((s: NewsKindStatusRow) => [s.kind, s.state] as const));
    // One batched read (DISTINCT ON thread_id), never a call per thread.
    const byThread = threads.length > 0 ? await this.repo.latestViews(threads.map((t) => t.id)) : new Map<string, NewsThreadViewRow>();
    const latest = threads.map((t) => ({ t, v: byThread.get(t.id) ?? null }));
    const live = latest.filter((x): x is { t: NewsThreadRow; v: NewsThreadViewRow } => !!x.v && !x.v.backfilled && x.v.views.length > 0);
    const events = await this.eventStarts(live.map((x) => x.t.eventId).filter((id): id is string => !!id));
    const out: Entry[] = [];
    for (const { t, v } of live) {
      for (const tv of v.views) {
        const end = Date.parse(tv.horizonEnd);
        if (!Number.isFinite(end) || end <= now.getTime()) continue;
        if (!(typeof tv.probability === 'number' && Number.isFinite(tv.probability))) continue;
        out.push({ thread: t, view: v, v: tv, kindState: stateOf.get(t.kind) ?? 'context', eventAt: t.eventId ? (events.get(t.eventId) ?? null) : null, score: newsViewScore(t.importance, tv.probability) });
      }
    }
    return out;
  }

  /** market_events id → startsAt ISO (one read; a failed read = no event times, never a failed block). */
  private async eventStarts(ids: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const unique = [...new Set(ids)];
    if (unique.length === 0 || !this.prisma) return out;
    const read = await timedValue(() => this.prisma!.marketEvent.findMany({ where: { id: { in: unique } }, select: { id: true, startsAt: true } }), DESK_BLOCK_MS);
    if (!read.ok) return out;
    for (const r of read.value) {
      const iso = isoOf(r.startsAt);
      if (iso) out.set(r.id, iso);
    }
    return out;
  }
}
