import { rssSources, US_MACRO_RSS_SOURCES } from '../../news/services/news-aggregator.service';
import { NSE_ANN_SOURCE } from '../../news-events/ingest/nse-announcements.service';
import { NEWS_SOURCE_TYPES } from '../domain/news-engine.types';
import { ensureSourcesSeeded, hostOf, isOfficialType, seedList, seedSources, SOURCE_TYPES, sourceIdFor, sourceTypeOf } from './source-registry';
import { WIRE_AGENCIES } from './wire-detect';

/** The 23 names in prod news_articles.source on 2026-11-29 (read-only check). */
const PROD_SOURCES = [
  'NSE Announcements', 'Economic Times', 'LiveMint', 'ET Stock News', 'LiveMint Companies', 'CNBC World', 'ET Tech',
  'Google News US Macro', 'Hindu BusinessLine Markets', 'MarketWatch', 'Business Standard Markets', 'Business Standard Companies',
  'CNBC US Top News', 'ET BFSI', 'Investing.com Commodities', 'ET Energy', 'ET Pharma', 'ET Auto', 'Hindu BusinessLine Commodities',
  'ET Realty', 'ET Commodities', 'CNBC Politics', 'CNBC Economy',
];

describe('source type table', () => {
  it('every fetched feed, every prod source name, NSE and the wires have an explicit entry', () => {
    const names = [...rssSources({}).map((s) => s.name), ...US_MACRO_RSS_SOURCES.map((s) => s.name), NSE_ANN_SOURCE, ...WIRE_AGENCIES, ...PROD_SOURCES];
    for (const n of names) expect([n, SOURCE_TYPES[n]]).toEqual([n, expect.any(String)]);
    for (const t of Object.values(SOURCE_TYPES)) expect(NEWS_SOURCE_TYPES).toContain(t);
  });

  it('assigns the agreed types', () => {
    expect(sourceTypeOf('NSE Announcements')).toBe('exchange');
    expect(sourceTypeOf('Economic Times')).toBe('newspaper');
    expect(sourceTypeOf('CNBC World')).toBe('newspaper');
    expect(sourceTypeOf('Google News US Macro')).toBe('aggregator');
    expect(sourceTypeOf('Investing.com Commodities')).toBe('aggregator');
    for (const w of WIRE_AGENCIES) expect(sourceTypeOf(w)).toBe('wire');
  });

  it('an unlisted name is an aggregator — a name pattern never grants official', () => {
    for (const n of ['RBI Press Releases', 'SEBI Circulars', 'BSE Corporate Filings', 'MCX Circulars', 'Some Blog']) {
      expect(sourceTypeOf(n)).toBe('aggregator');
      expect(isOfficialType(sourceTypeOf(n))).toBe(false);
    }
  });

  it('regulator and exchange are official', () => {
    expect(isOfficialType('regulator')).toBe(true);
    expect(isOfficialType('exchange')).toBe(true);
    for (const t of ['wire', 'newspaper', 'broker_research', 'aggregator']) expect(isOfficialType(t)).toBe(false);
  });
});

describe('seedSources', () => {
  it('seed list: unique names, hosts from URLs, every feed + NSE + the 5 wires', () => {
    const list = seedList();
    expect(new Set(list.map((s) => s.name)).size).toBe(list.length);
    for (const n of PROD_SOURCES) expect(list.map((s) => s.name)).toContain(n);
    for (const w of WIRE_AGENCIES) expect(list.find((s) => s.name === w)?.type).toBe('wire');
    expect(list.find((s) => s.name === 'Economic Times')?.host).toBe('economictimes.indiatimes.com');
    expect(list.find((s) => s.name === NSE_ANN_SOURCE)).toEqual({ name: NSE_ANN_SOURCE, host: 'www.nseindia.com', type: 'exchange' });
  });

  it('upserts name/host/type only — never resets a learned reliability', async () => {
    const upsertSource = jest.fn(async (x: unknown) => x);
    const n = await seedSources({ upsertSource } as any);
    expect(n).toBe(seedList().length);
    for (const [arg] of upsertSource.mock.calls as any[]) {
      expect(Object.keys(arg).sort()).toEqual(['host', 'name', 'type']);
    }
  });

  it('ensureSourcesSeeded: seeds once per repository, concurrent callers share the run; a failure lets the next call retry', async () => {
    const upsertSource = jest.fn(async (x: unknown) => x);
    const repo = { upsertSource } as any;
    await Promise.all([ensureSourcesSeeded(repo), ensureSourcesSeeded(repo)]);
    await ensureSourcesSeeded(repo);
    expect(upsertSource).toHaveBeenCalledTimes(seedList().length);

    const bad = { upsertSource: jest.fn().mockRejectedValueOnce(new Error('db down')).mockImplementation(async (x: unknown) => x) } as any;
    await expect(ensureSourcesSeeded(bad)).rejects.toThrow('db down');
    await expect(ensureSourcesSeeded(bad)).resolves.toBe(seedList().length);
  });

  it('hostOf: hostname or null', () => {
    expect(hostOf('https://www.livemint.com/rss/markets')).toBe('www.livemint.com');
    expect(hostOf('not a url')).toBeNull();
  });
});

describe('sourceIdFor', () => {
  it('returns the registered id; on a miss upserts with the table type so source_id is never null', async () => {
    const repo = {
      sourceByName: jest.fn(async (n: string) => (n === 'LiveMint' ? { id: 'lm', name: n } : null)),
      upsertSource: jest.fn(async (x: any) => ({ id: `new-${x.name}`, ...x })),
    };
    expect(await sourceIdFor(repo as any, 'LiveMint')).toBe('lm');
    expect(repo.upsertSource).not.toHaveBeenCalled();
    expect(await sourceIdFor(repo as any, 'NSE Announcements')).toBe('new-NSE Announcements');
    expect(repo.upsertSource).toHaveBeenLastCalledWith({ name: 'NSE Announcements', host: null, type: 'exchange' });
    expect(await sourceIdFor(repo as any, 'Brand New Feed')).toBe('new-Brand New Feed');
    expect(repo.upsertSource).toHaveBeenLastCalledWith({ name: 'Brand New Feed', host: null, type: 'aggregator' });
  });

  it('blank name → null (no row created)', async () => {
    const repo = { sourceByName: jest.fn(), upsertSource: jest.fn() };
    expect(await sourceIdFor(repo as any, '  ')).toBeNull();
    expect(repo.upsertSource).not.toHaveBeenCalled();
  });
});
