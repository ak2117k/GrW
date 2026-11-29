import type { NewsSourceRow } from '../domain/news-engine.types';
import { corroborate, CorroboratorService, type CorroborationMember } from './corroboration';
import { wireGroup, type WirePeer } from './wire-detect';

function src(id: string, name: string, type: NewsSourceRow['type'], reliability = 0.5): NewsSourceRow {
  return { id, name, host: null, type, reliability, graded: 0, updatedAt: new Date(0) };
}

const SOURCES: NewsSourceRow[] = [
  src('et', 'Economic Times', 'newspaper', 0.6),
  src('lm', 'LiveMint', 'newspaper', 0.4),
  src('bs', 'Business Standard Markets', 'newspaper', 0.52),
  src('hbl', 'Hindu BusinessLine Markets', 'newspaper', 0.56),
  src('bfsi', 'ET BFSI', 'newspaper', 0.53),
  src('nse', 'NSE Announcements', 'exchange', 0.42),
  src('rbi', 'RBI Press Releases', 'regulator', 0.5),
  src('ians', 'IANS', 'wire', 0.55),
  src('gn', 'Google News US Macro', 'aggregator', 0.5),
  src('mw', 'MarketWatch', 'newspaper', 0.45),
];

const IANS_BODY =
  'New Delhi, Nov 26 (IANS) The Reserve Bank of India is likely to raise the repo rate by 25 basis points at its December ' +
  'monetary policy meeting as inflation stays above the target band, economists said on Wednesday.';

describe('corroborate — Review Focus 1: one wire copied by 5 outlets counts once', () => {
  it('5 IANS copies with rewritten headlines (grouped against earlier members) → independent 1', () => {
    const copies = [
      { sourceId: 'et', title: 'RBI may hike rates in December', summary: IANS_BODY },
      { sourceId: 'lm', title: 'Repo rate hike likely next month: economists', summary: `${IANS_BODY} Read more.` },
      { sourceId: 'bs', title: 'Economists see RBI raising repo by 25 bps', summary: IANS_BODY },
      { sourceId: 'hbl', title: 'December MPC: hike on the cards', summary: `${IANS_BODY} (With inputs from IANS)` },
      { sourceId: 'bfsi', title: 'RBI rate hike seen in Dec policy', summary: IANS_BODY.replace(' (IANS)', '') },
    ];
    const peers: WirePeer[] = [];
    const members: CorroborationMember[] = [];
    for (const c of copies) {
      const g = wireGroup(c, peers);
      peers.push({ ...c, wireGroup: g });
      members.push({ sourceId: c.sourceId, wireGroup: g });
    }
    expect(new Set(members.map((m) => m.wireGroup)).size).toBe(1);
    const c = corroborate(members, SOURCES);
    expect(c.independent).toBe(1);
    expect(c.nonDerivative).toBe(1);
    expect(c.sources).toEqual([{ name: 'IANS', type: 'wire', reliability: 0.55 }]);
    expect(c.official).toBe(false);
    expect(c.score).toBeCloseTo(0.55, 6);
  });

  it('5 IANS copies even without peers (separate groups of one agency) still count once', () => {
    const members = ['et', 'lm', 'bs', 'hbl', 'bfsi'].map((id, i) => ({ sourceId: id, wireGroup: wireGroup({ title: `headline ${i}`, summary: IANS_BODY }) }));
    expect(new Set(members.map((m) => m.wireGroup)).size).toBe(5);
    expect(corroborate(members, SOURCES).independent).toBe(1);
  });

  it('own reporting by two outlets + the IANS copies → 3 independent, 3 non-derivative', () => {
    const g = wireGroup({ title: 'RBI may hike rates in December', summary: IANS_BODY });
    const members: CorroborationMember[] = [
      { sourceId: 'et', wireGroup: g },
      { sourceId: 'lm', wireGroup: g },
      { sourceId: 'bs', wireGroup: null },
      { sourceId: 'hbl', wireGroup: null },
    ];
    const c = corroborate(members, SOURCES);
    expect(c.independent).toBe(3);
    expect(c.nonDerivative).toBe(3);
    expect(c.sources.map((s) => s.name)).toEqual(['Hindu BusinessLine Markets', 'IANS', 'Business Standard Markets']); // reliability desc
    expect(c.score).toBeCloseTo(0.55 + 0.56 + 0.52, 6);
  });

  it('the same outlet twice counts once', () => {
    expect(corroborate([{ sourceId: 'et' }, { sourceId: 'et' }], SOURCES).independent).toBe(1);
  });

  it('resolves by source name when sourceId is missing; an unknown wire agency defaults to 0.5', () => {
    const c = corroborate([{ source: 'LiveMint' }, { sourceId: 'et', wireGroup: 'PTI:abcdef01' }], SOURCES);
    expect(c.independent).toBe(2);
    expect(c.sources).toContainEqual({ name: 'PTI', type: 'wire', reliability: 0.5 });
    expect(c.sources).toContainEqual({ name: 'LiveMint', type: 'newspaper', reliability: 0.4 });
  });

  it('members with no resolvable source and no wire group are not counted', () => {
    expect(corroborate([{ sourceId: 'missing' }, { source: null }], SOURCES)).toEqual({ independent: 0, nonDerivative: 0, sources: [], official: false, score: 0 });
  });
});

describe('corroborate — aggregator members count as the outlet they carry', () => {
  it('Google News " - <Outlet>" → that outlet; the same outlet direct and via Google News counts once', () => {
    const c = corroborate(
      [
        { sourceId: 'gn', title: 'Fed seen holding rates as inflation cools - MarketWatch' },
        { sourceId: 'mw', title: 'Fed seen holding rates' },
      ],
      SOURCES,
    );
    expect(c.independent).toBe(1);
    expect(c.sources).toEqual([{ name: 'MarketWatch', type: 'newspaper', reliability: 0.45 }]);
  });

  it('"By Reuters - Investing.com" is a Reuters wire copy', () => {
    const c = corroborate([{ sourceId: 'gn', title: 'Stocks rally, Europe sizes up next ECB chief By Reuters - Investing.com' }], SOURCES);
    expect(c.sources).toEqual([{ name: 'Reuters', type: 'wire', reliability: 0.5 }]);
  });

  it('an unregistered outlet counts as an aggregator origin: independent but not non-derivative', () => {
    const c = corroborate([{ sourceId: 'gn', title: 'Wall Street zigzags as AI stocks swing - BNN Bloomberg' }], SOURCES);
    expect(c.independent).toBe(1);
    expect(c.nonDerivative).toBe(0);
    expect(c.sources).toEqual([{ name: 'BNN Bloomberg', type: 'aggregator', reliability: 0.5 }]);
  });

  it('an aggregator member with no parseable outlet adds no origin', () => {
    expect(corroborate([{ sourceId: 'gn', title: 'Fed holds rates' }, { sourceId: 'gn' }], SOURCES).independent).toBe(0);
  });
});

describe('corroborate — official sources', () => {
  it('an exchange filing sets official=true and weighs 1; newspaper coverage of it adds nothing to independent', () => {
    const c = corroborate([{ sourceId: 'nse' }, { sourceId: 'et' }, { sourceId: 'gn', title: 'Filing covered - MarketWatch' }], SOURCES);
    expect(c.official).toBe(true);
    expect(c.independent).toBe(1);
    expect(c.nonDerivative).toBe(1);
    expect(c.sources.map((s) => s.name).sort()).toEqual(['Economic Times', 'MarketWatch', 'NSE Announcements']);
    expect(c.score).toBeCloseTo(1, 6);
  });

  it('a regulator release sets official=true', () => {
    expect(corroborate([{ sourceId: 'rbi' }], SOURCES).official).toBe(true);
  });

  it('an official row wins over a wire group on the same member', () => {
    const c = corroborate([{ sourceId: 'nse', wireGroup: 'PTI:00000000' }], SOURCES);
    expect(c.official).toBe(true);
    expect(c.sources).toEqual([{ name: 'NSE Announcements', type: 'exchange', reliability: 0.42 }]);
  });

  it('newspapers and wires alone are not official', () => {
    expect(corroborate([{ sourceId: 'et' }, { sourceId: 'lm', wireGroup: 'IANS:00000000' }], SOURCES).official).toBe(false);
  });

  it('a wire alongside an official source still counts (2 independent, 2 non-derivative)', () => {
    const c = corroborate([{ sourceId: 'rbi' }, { sourceId: 'et', wireGroup: 'PTI:00000000' }], SOURCES);
    expect([c.independent, c.nonDerivative]).toEqual([2, 2]);
  });
});

describe('CorroboratorService', () => {
  it('forThread reads the members, their article titles and the registry', async () => {
    const repo = {
      membersOf: jest.fn(async () => [
        { id: 'm1', threadId: 't', articleId: 'a1', sourceId: 'nse', wireGroup: null, addedAt: new Date() },
        { id: 'm2', threadId: 't', articleId: 'a2', sourceId: 'lm', wireGroup: 'IANS:12345678', addedAt: new Date() },
        { id: 'm3', threadId: 't', articleId: 'a3', sourceId: 'gn', wireGroup: null, addedAt: new Date() },
      ]),
      listSources: jest.fn(async () => SOURCES),
    };
    const prisma = { newsArticle: { findMany: jest.fn(async () => [{ id: 'a3', title: 'Story - Reuters', source: 'Google News US Macro' }]) } };
    const c = await new CorroboratorService(repo as any, prisma as any).forThread('t');
    expect(repo.membersOf).toHaveBeenCalledWith('t');
    expect((prisma.newsArticle.findMany.mock.calls[0] as any)[0].where).toEqual({ id: { in: ['a1', 'a2', 'a3'] } });
    expect(c.official).toBe(true);
    expect(c.sources.map((s) => s.name).sort()).toEqual(['IANS', 'NSE Announcements', 'Reuters']);
    expect(c.independent).toBe(3);
  });

  it('no members → zero without reading articles', async () => {
    const repo = { membersOf: jest.fn(async () => []), listSources: jest.fn(async () => SOURCES) };
    const prisma = { newsArticle: { findMany: jest.fn() } };
    expect((await new CorroboratorService(repo as any, prisma as any).forThread('t')).independent).toBe(0);
    expect(prisma.newsArticle.findMany).not.toHaveBeenCalled();
  });
});
