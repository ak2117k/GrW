import { BadRequestException, Controller, Get, Inject, NotFoundException, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../../../common/prisma/prisma.service';
import {
  isNewsKind,
  NEWS_KINDS,
  type CalibrationBucket,
  type Corroboration,
  type MarketCheck,
  type NewsEngineMode,
  type NewsKind,
  type NewsKindState,
  type NewsKindStatusRow,
  type NewsThreadRow,
  type NewsThreadStatus,
  type NewsThreadViewRow,
  type ThreadView,
} from '../domain/news-engine.types';
import { NEWS_ENGINE_MODE } from '../news-engine.tokens';
import { NewsEngineRepository } from '../repositories/news-engine.repository';

// ─── Wire contract (apps/web/src/services/newsEngine.ts mirrors these; dates are ISO strings) ───────────────────

export interface NewsEngineKindTrack {
  kind: NewsKind;
  state: NewsKindState;
  since: string;
  /** Graded views counted for the kind. */
  graded: number;
  brier: number | null;
  /** Direction hit rate over the calibration buckets (n-weighted); null with no graded views. */
  hitRate: number | null;
  buckets: CalibrationBucket[];
  paperPnl: number;
  ownerOkAt: string | null;
  /** Promotion note: "awaiting owner OK since …", who approved, why it was demoted (null = none). */
  note: string | null;
  /** false = no status row yet (the `context` default). */
  stored: boolean;
}

export interface NewsEngineEventRef {
  id: string;
  kind: string;
  title: string;
  startsAt: string;
  impact: string;
}

/** A thread view without the raw model reply. */
export interface NewsEngineViewDto {
  id: string;
  revision: number;
  madeAt: string;
  trigger: string;
  model: string;
  backfilled: boolean;
  corroboration: Corroboration;
  market: MarketCheck[];
  views: ThreadView[];
}

export interface NewsEngineThreadSummary {
  id: string;
  kind: NewsKind;
  title: string;
  status: NewsThreadStatus;
  importance: number;
  firstSeen: string;
  lastSeen: string;
  horizonEnd: string | null;
  event: NewsEngineEventRef | null;
  latestView: NewsEngineViewDto | null;
  kindTrack: NewsEngineKindTrack;
}

export interface NewsEngineMemberDto {
  articleId: string;
  /** null = the article no longer exists. */
  title: string | null;
  url: string | null;
  publishedAt: string | null;
  /** Registry source name (else the article's own source field). */
  source: string | null;
  sourceType: string | null;
  reliability: number | null;
  /** Wire the copy belongs to (copies of one wire count once). */
  wireGroup: string | null;
  addedAt: string;
}

export interface NewsEngineThreadDetail extends NewsEngineThreadSummary {
  members: NewsEngineMemberDto[];
  /** Every view revision, newest first. */
  views: NewsEngineViewDto[];
}

export interface NewsEngineThreadsResponse {
  mode: NewsEngineMode;
  threads: NewsEngineThreadSummary[];
}

export interface NewsEngineKindsResponse {
  mode: NewsEngineMode;
  kinds: NewsEngineKindTrack[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 100;
const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

/** n-weighted hit rate over calibration buckets; null when no bucket has views. */
export function hitRateOf(buckets: readonly CalibrationBucket[]): number | null {
  let n = 0;
  let hits = 0;
  for (const b of buckets ?? []) {
    if (!(b.n > 0)) continue;
    n += b.n;
    hits += b.n * b.hitRate;
  }
  return n > 0 ? hits / n : null;
}

function kindTrack(s: NewsKindStatusRow): NewsEngineKindTrack {
  return {
    kind: s.kind,
    state: s.state,
    since: new Date(s.since).toISOString(),
    graded: s.graded,
    brier: s.brier,
    hitRate: hitRateOf(s.buckets),
    buckets: s.buckets,
    paperPnl: s.paperPnl,
    ownerOkAt: iso(s.ownerOkAt),
    note: s.note,
    stored: s.stored,
  };
}

function viewDto(v: NewsThreadViewRow): NewsEngineViewDto {
  return {
    id: v.id,
    revision: v.revision,
    madeAt: new Date(v.madeAt).toISOString(),
    trigger: v.trigger,
    model: v.model,
    backfilled: v.backfilled,
    corroboration: v.corroboration,
    market: v.market ?? [],
    views: v.views ?? [],
  };
}

/**
 * /api/news-engine — the news engine's threads for the news page (plan Task 9). Read only. Auth: the global
 * JwtAuthGuard (no @Public), like /api/news and /api/news-ai; the owner-only promotion endpoint lives in
 * grading/kind-status.controller.ts (Task 6).
 */
@ApiTags('News engine')
@Controller('api/news-engine')
export class NewsEngineController {
  constructor(
    private readonly repo: NewsEngineRepository,
    private readonly prisma: PrismaService,
    @Inject(NEWS_ENGINE_MODE) private readonly mode: NewsEngineMode,
  ) {}

  @Get('threads')
  @ApiOperation({ summary: 'News threads with their latest view, event and kind track record (?status=OPEN|CLOSED|all&kind=&limit=)' })
  async threads(@Query('status') status?: string, @Query('kind') kind?: string, @Query('limit') limit?: string): Promise<NewsEngineThreadsResponse> {
    const st = (status ?? 'OPEN').trim().toUpperCase();
    if (st !== 'OPEN' && st !== 'CLOSED' && st !== 'ALL') throw new BadRequestException('status must be OPEN, CLOSED or all');
    const k = kind?.trim() ? kind.trim() : undefined;
    if (k !== undefined && !isNewsKind(k)) throw new BadRequestException(`unknown kind; one of ${NEWS_KINDS.join(', ')}`);
    const n = Math.floor(Number(limit));
    const take = limit === undefined || !Number.isFinite(n) ? LIMIT_DEFAULT : Math.min(LIMIT_MAX, Math.max(1, n));
    const rows = await this.repo.listThreads({ status: st === 'ALL' ? undefined : (st as NewsThreadStatus), kind: k as NewsKind | undefined, limit: take });
    const latest = await Promise.all(rows.map((t) => this.repo.latestView(t.id)));
    const events = await this.eventsById(rows);
    const tracks = await this.tracks(rows.map((t) => t.kind));
    return { mode: this.mode, threads: rows.map((t, i) => this.summary(t, latest[i], events, tracks)) };
  }

  @Get('threads/:id')
  @ApiOperation({ summary: 'One thread: members (article + source), every view revision, event, kind track record' })
  async thread(@Param('id') id: string): Promise<NewsEngineThreadDetail> {
    const t = await this.repo.getThread(id);
    if (!t) throw new NotFoundException('thread not found');
    const [views, members, sources, events, tracks] = await Promise.all([
      this.repo.viewsOf(t.id),
      this.repo.membersOf(t.id),
      this.repo.listSources(),
      this.eventsById([t]),
      this.tracks([t.kind]),
    ]);
    const sorted = [...views].sort((a, b) => b.revision - a.revision);
    const articleIds = [...new Set(members.map((m) => m.articleId))];
    const articles: Array<{ id: string; title: string; url: string; source: string; publishedAt: Date }> =
      articleIds.length === 0
        ? []
        : await this.prisma.newsArticle.findMany({
            where: { id: { in: articleIds } },
            select: { id: true, title: true, url: true, source: true, publishedAt: true },
          });
    const byArticle = new Map(articles.map((a) => [a.id, a]));
    const bySource = new Map(sources.map((s) => [s.id, s]));
    const memberDtos: NewsEngineMemberDto[] = members.map((m) => {
      const a = byArticle.get(m.articleId);
      const s = m.sourceId ? bySource.get(m.sourceId) : undefined;
      return {
        articleId: m.articleId,
        title: a?.title ?? null,
        url: a?.url ?? null,
        publishedAt: iso(a?.publishedAt),
        source: s?.name ?? a?.source ?? null,
        sourceType: s?.type ?? null,
        reliability: s?.reliability ?? null,
        wireGroup: m.wireGroup,
        addedAt: new Date(m.addedAt).toISOString(),
      };
    });
    return { ...this.summary(t, sorted[0] ?? null, events, tracks), members: memberDtos, views: sorted.map(viewDto) };
  }

  @Get('kinds')
  @ApiOperation({ summary: 'Every kind of news with its promotion state and track record' })
  async kinds(): Promise<NewsEngineKindsResponse> {
    const tracks = await this.tracks(NEWS_KINDS);
    return { mode: this.mode, kinds: NEWS_KINDS.map((k) => tracks.get(k) as NewsEngineKindTrack) };
  }

  private summary(
    t: NewsThreadRow,
    latest: NewsThreadViewRow | null,
    events: ReadonlyMap<string, NewsEngineEventRef>,
    tracks: ReadonlyMap<NewsKind, NewsEngineKindTrack>,
  ): NewsEngineThreadSummary {
    return {
      id: t.id,
      kind: t.kind,
      title: t.title,
      status: t.status,
      importance: t.importance,
      firstSeen: new Date(t.firstSeen).toISOString(),
      lastSeen: new Date(t.lastSeen).toISOString(),
      horizonEnd: iso(t.horizonEnd),
      event: (t.eventId && events.get(t.eventId)) || null,
      latestView: latest ? viewDto(latest) : null,
      kindTrack: tracks.get(t.kind) as NewsEngineKindTrack,
    };
  }

  private async eventsById(rows: readonly NewsThreadRow[]): Promise<Map<string, NewsEngineEventRef>> {
    const ids = [...new Set(rows.map((t) => t.eventId).filter((x): x is string => !!x))];
    if (ids.length === 0) return new Map();
    const evs: Array<{ id: string; kind: string; title: string; startsAt: Date; impact: string }> = await this.prisma.marketEvent.findMany({
      where: { id: { in: ids } },
      select: { id: true, kind: true, title: true, startsAt: true, impact: true },
    });
    return new Map(evs.map((e) => [e.id, { id: e.id, kind: e.kind, title: e.title, startsAt: new Date(e.startsAt).toISOString(), impact: e.impact }]));
  }

  private async tracks(kinds: readonly NewsKind[]): Promise<Map<NewsKind, NewsEngineKindTrack>> {
    const uniq = [...new Set(kinds)];
    const rows = await Promise.all(uniq.map((k) => this.repo.kindStatus(k)));
    return new Map(uniq.map((k, i) => [k, kindTrack(rows[i])]));
  }
}
