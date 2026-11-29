/**
 * Source registry (news engine Task 3, 2026-11-29): every outlet the app reads, with its type. Seeded from the RSS
 * feeds (`rssSources({})` = the module-private RSS_SOURCES + ET Commodities + US_MACRO_RSS_SOURCES + Google News US
 * Macro, all at their defaults), NSE announcements and the five wire agencies (the origin a wire copy is counted as).
 * Reliability is learned nightly by SourceReliabilityService; seeding never touches it.
 *
 * Type table checked against prod news_articles.source on 2026-11-29 (23 names, read-only). A new feed must be added
 * here — the spec fails on any fetched name without an explicit entry.
 */
import { rssSources, US_MACRO_RSS_SOURCES } from '../../news/services/news-aggregator.service';
import { NSE_ANN_SOURCE } from '../../news-events/ingest/nse-announcements.service';
import type { NewsSourceInput, NewsSourceType } from '../domain/news-engine.types';
import type { NewsEngineRepository } from '../repositories/news-engine.repository';
import { WIRE_AGENCIES } from './wire-detect';

export const SOURCE_TYPES: Readonly<Record<string, NewsSourceType>> = Object.freeze({
  // Exchange / regulator (official: confirmation, weight 1)
  'NSE Announcements': 'exchange',
  // Wire agencies (origins of reprints)
  IANS: 'wire',
  PTI: 'wire',
  ANI: 'wire',
  Reuters: 'wire',
  Bloomberg: 'wire',
  // Newspapers / broadcasters' newsrooms (own reporting)
  'Economic Times': 'newspaper',
  'ET Stock News': 'newspaper',
  'ET Tech': 'newspaper',
  'ET Auto': 'newspaper',
  'ET Energy': 'newspaper',
  'ET Pharma': 'newspaper',
  'ET BFSI': 'newspaper',
  'ET Realty': 'newspaper',
  'ET Commodities': 'newspaper',
  LiveMint: 'newspaper',
  'LiveMint Companies': 'newspaper',
  'Business Standard Markets': 'newspaper',
  'Business Standard Companies': 'newspaper',
  'Hindu BusinessLine Markets': 'newspaper',
  'Hindu BusinessLine Commodities': 'newspaper',
  'CNBC World': 'newspaper',
  'CNBC US Top News': 'newspaper',
  'CNBC Politics': 'newspaper',
  'CNBC Economy': 'newspaper',
  MarketWatch: 'newspaper',
  // Aggregators (re-publish others' stories)
  'Google News US Macro': 'aggregator',
  'Investing.com Commodities': 'aggregator',
});

const WIRE_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  IANS: 'ians.in',
  PTI: 'www.ptinews.com',
  ANI: 'www.aninews.in',
  Reuters: 'www.reuters.com',
  Bloomberg: 'www.bloomberg.com',
});

/**
 * The table type; any unlisted name is an aggregator (least trusted). No name pattern ever grants official — a
 * regulator / exchange feed must be added to SOURCE_TYPES on purpose (an outlet called "… RBI …" is not the RBI).
 */
export function sourceTypeOf(name: string): NewsSourceType {
  return SOURCE_TYPES[name] ?? 'aggregator';
}

/** Regulator and exchange sources confirm a claim (RBI, SEBI, NSE, company filings). */
export function isOfficialType(type: string): boolean {
  return type === 'regulator' || type === 'exchange';
}

export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

export type SeedSource = Required<Pick<NewsSourceInput, 'name' | 'host' | 'type'>>;

/** Every source to register: name, host, type. Unique by name. */
export function seedList(): SeedSource[] {
  const out = new Map<string, SeedSource>();
  for (const s of [...rssSources({}), ...US_MACRO_RSS_SOURCES]) {
    if (!out.has(s.name)) out.set(s.name, { name: s.name, host: hostOf(s.url), type: sourceTypeOf(s.name) });
  }
  out.set(NSE_ANN_SOURCE, { name: NSE_ANN_SOURCE, host: 'www.nseindia.com', type: sourceTypeOf(NSE_ANN_SOURCE) });
  for (const w of WIRE_AGENCIES) out.set(w, { name: w, host: WIRE_HOSTS[w] ?? null, type: 'wire' });
  return [...out.values()];
}

/** Upserts the registry (name, host, type only — a learned reliability is kept). Returns the number of sources. */
export async function seedSources(repo: Pick<NewsEngineRepository, 'upsertSource'>): Promise<number> {
  const list = seedList();
  for (const s of list) await repo.upsertSource({ name: s.name, host: s.host, type: s.type });
  return list.length;
}

const seeded = new WeakMap<object, Promise<number>>();

/**
 * Seeds the registry once per repository instance (module start — Task 10 wiring). Concurrent callers share one run;
 * a failed run is forgotten so the next call retries. Upserts are idempotent anyway.
 */
export function ensureSourcesSeeded(repo: Pick<NewsEngineRepository, 'upsertSource'>): Promise<number> {
  let p = seeded.get(repo);
  if (!p) {
    p = seedSources(repo).catch((e) => {
      seeded.delete(repo);
      throw e;
    });
    seeded.set(repo, p);
  }
  return p;
}

/**
 * The registry id for a source name; on a miss the source is created (type from the table, else aggregator), so the
 * threader never stores a member with source_id null. Blank name → null.
 */
export async function sourceIdFor(repo: Pick<NewsEngineRepository, 'sourceByName' | 'upsertSource'>, name: string | null | undefined): Promise<string | null> {
  const n = String(name ?? '').trim();
  if (!n) return null;
  const hit = await repo.sourceByName(n);
  if (hit) return hit.id;
  return (await repo.upsertSource({ name: n, host: null, type: sourceTypeOf(n) })).id;
}
