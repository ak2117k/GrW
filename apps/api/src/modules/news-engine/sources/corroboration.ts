/**
 * Corroboration of a thread (news engine Task 3, 2026-11-29; review round 1).
 *
 * Each member is counted by its ORIGIN:
 *  - an official row (regulator / exchange) → that source, even if a wire pattern matched (a filing is not a wire copy);
 *  - a wire copy (member.wireGroup, or an aggregator headline credit like "By Reuters - Investing.com") → the agency:
 *    five outlets reprinting one IANS story count once, and so do two IANS stories — plan Review Focus 1;
 *  - an aggregator member (Google News …) → the outlet its headline names (` - MarketWatch`); none parseable → no origin;
 *  - otherwise → the outlet itself (the same outlet twice counts once).
 * Members with no resolvable source and no wire group cannot vouch for independence and are not counted.
 *
 * When an official origin is present, newspaper / aggregator origins are coverage of it: they stay in `sources` but do
 * not add to `independent` or `score`. independent = counted origins. nonDerivative = counted origins that are not an
 * aggregator (an unregistered outlet named by an aggregator is typed aggregator). Task 9 gates on
 * `official || nonDerivative >= 2`. score = Σ weight over counted origins, weight 1 for official, else reliability
 * (0.5 when the registry has no row).
 */
import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { Corroboration, NewsSourceRow } from '../domain/news-engine.types';
import { NewsEngineRepository } from '../repositories/news-engine.repository';
import { isOfficialType, sourceTypeOf } from './source-registry';
import { trailingOutlet, wireAgencyOf, wireCredit } from './wire-detect';

export const DEFAULT_SOURCE_RELIABILITY = 0.5;

/** Corroboration plus the non-derivative origin count (the binding Corroboration type is Task 1's; this extends it). */
export interface CorroborationDetail extends Corroboration {
  nonDerivative: number;
}

export interface CorroborationMember {
  sourceId?: string | null;
  /** Source name — used when sourceId is missing or unknown. */
  source?: string | null;
  wireGroup?: string | null;
  /** Article headline — needed for aggregator members (the outlet / wire credit is in it). */
  title?: string | null;
}

type SourceLike = Pick<NewsSourceRow, 'id' | 'name' | 'type' | 'reliability'>;
type Origin = { name: string; type: string; reliability: number };

export function corroborate(members: readonly CorroborationMember[], sources: readonly SourceLike[]): CorroborationDetail {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const byName = new Map(sources.map((s) => [s.name, s]));
  const knownNames: ReadonlySet<string> = new Set(byName.keys());
  const origins = new Map<string, Origin>();
  const put = (key: string, o: Origin) => {
    if (!origins.has(key)) origins.set(key, o);
  };
  const wire = (agency: string) =>
    put(`wire:${agency}`, { name: agency, type: 'wire', reliability: byName.get(agency)?.reliability ?? DEFAULT_SOURCE_RELIABILITY });
  const outlet = (name: string) => {
    const row = byName.get(name);
    put(`src:${name}`, row ? { name, type: row.type, reliability: row.reliability } : { name, type: sourceTypeOf(name), reliability: DEFAULT_SOURCE_RELIABILITY });
  };

  for (const m of members) {
    const row = (m.sourceId ? byId.get(m.sourceId) : undefined) ?? (m.source ? byName.get(m.source) : undefined);
    if (row && isOfficialType(row.type)) {
      put(`src:${row.name}`, { name: row.name, type: row.type, reliability: row.reliability });
      continue;
    }
    const agency = wireAgencyOf(m.wireGroup) ?? (row?.type === 'aggregator' ? wireCredit(m.title) : null);
    if (agency) {
      wire(agency);
      continue;
    }
    if (!row) continue;
    if (row.type === 'aggregator') {
      const name = trailingOutlet(m.title, knownNames);
      if (name) outlet(name);
      continue;
    }
    outlet(row.name);
  }

  const list = [...origins.values()].sort((a, b) => b.reliability - a.reliability || a.name.localeCompare(b.name));
  const official = list.some((s) => isOfficialType(s.type));
  const counted = official ? list.filter((s) => s.type !== 'newspaper' && s.type !== 'aggregator') : list;
  const score = counted.reduce((acc, s) => acc + (isOfficialType(s.type) ? 1 : s.reliability), 0);
  return {
    independent: counted.length,
    nonDerivative: counted.filter((s) => s.type !== 'aggregator').length,
    sources: list,
    official,
    score: Math.round(score * 1000) / 1000,
  };
}

/** NEWS_CORROBORATOR: the corroboration of a stored thread from its members, their headlines and the source registry. */
@Injectable()
export class CorroboratorService {
  constructor(
    @Inject(NewsEngineRepository) private readonly repo: Pick<NewsEngineRepository, 'membersOf' | 'listSources'>,
    private readonly prisma: PrismaService,
  ) {}

  async forThread(threadId: string): Promise<CorroborationDetail> {
    const [members, sources] = await Promise.all([this.repo.membersOf(threadId), this.repo.listSources()]);
    if (!members.length) return corroborate([], sources);
    const articles = await this.prisma.newsArticle.findMany({
      where: { id: { in: members.map((m) => m.articleId) } },
      select: { id: true, title: true, source: true },
    });
    const art = new Map(articles.map((a) => [a.id, a]));
    return corroborate(
      members.map((m) => ({ sourceId: m.sourceId, wireGroup: m.wireGroup, title: art.get(m.articleId)?.title ?? null, source: art.get(m.articleId)?.source ?? null })),
      sources,
    );
  }
}
