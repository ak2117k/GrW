/**
 * Corroboration of a thread (news engine Task 3, 2026-11-29).
 *
 * Each member is counted by its ORIGIN:
 *  - a wire copy (member.wireGroup set) → the agency (`IANS`, `PTI`, …): five outlets reprinting one IANS story count
 *    once, and so do two IANS stories (one agency, one source) — plan Review Focus 1;
 *  - otherwise → the outlet itself (the same outlet twice counts once).
 * Members with neither a resolvable source nor a wire group cannot vouch for independence and are not counted.
 *
 * independent = number of origins. official = any origin is a regulator / exchange. score = Σ weight over origins,
 * weight = 1 for an official origin (a filing / circular is confirmation), else the origin's learned reliability
 * (default 0.5 when the registry has no row, e.g. an agency not yet seeded).
 */
import { Inject, Injectable } from '@nestjs/common';
import type { Corroboration, NewsSourceRow } from '../domain/news-engine.types';
import { NewsEngineRepository } from '../repositories/news-engine.repository';
import { isOfficialType } from './source-registry';
import { wireAgencyOf } from './wire-detect';

export const DEFAULT_SOURCE_RELIABILITY = 0.5;

export interface CorroborationMember {
  sourceId?: string | null;
  /** Source name — used when sourceId is missing or unknown. */
  source?: string | null;
  wireGroup?: string | null;
}

type SourceLike = Pick<NewsSourceRow, 'id' | 'name' | 'type' | 'reliability'>;

export function corroborate(members: readonly CorroborationMember[], sources: readonly SourceLike[]): Corroboration {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const byName = new Map(sources.map((s) => [s.name, s]));
  const origins = new Map<string, { name: string; type: string; reliability: number }>();

  for (const m of members) {
    const agency = wireAgencyOf(m.wireGroup);
    if (agency) {
      const key = `wire:${agency}`;
      if (!origins.has(key)) {
        const row = byName.get(agency);
        origins.set(key, { name: agency, type: 'wire', reliability: row?.reliability ?? DEFAULT_SOURCE_RELIABILITY });
      }
      continue;
    }
    const row = (m.sourceId ? byId.get(m.sourceId) : undefined) ?? (m.source ? byName.get(m.source) : undefined);
    if (!row) continue;
    const key = `src:${row.name}`;
    if (!origins.has(key)) origins.set(key, { name: row.name, type: row.type, reliability: row.reliability });
  }

  const list = [...origins.values()].sort((a, b) => b.reliability - a.reliability || a.name.localeCompare(b.name));
  const official = list.some((s) => isOfficialType(s.type));
  const score = list.reduce((acc, s) => acc + (isOfficialType(s.type) ? 1 : s.reliability), 0);
  return { independent: list.length, sources: list, official, score: Math.round(score * 1000) / 1000 };
}

/** NEWS_CORROBORATOR: the corroboration of a stored thread from its members and the source registry. */
@Injectable()
export class CorroboratorService {
  constructor(@Inject(NewsEngineRepository) private readonly repo: Pick<NewsEngineRepository, 'membersOf' | 'listSources'>) {}

  async forThread(threadId: string): Promise<Corroboration> {
    const [members, sources] = await Promise.all([this.repo.membersOf(threadId), this.repo.listSources()]);
    return corroborate(members, sources);
  }
}
