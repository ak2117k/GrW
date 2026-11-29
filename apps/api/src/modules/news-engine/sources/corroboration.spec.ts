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
    expect(c.sources).toEqual([{ name: 'IANS', type: 'wire', reliability: 0.55 }]);
    expect(c.official).toBe(false);
    expect(c.score).toBeCloseTo(0.55, 6);
  });

  it('5 IANS copies even without peers (separate groups of one agency) still count once', () => {
    const members = ['et', 'lm', 'bs', 'hbl', 'bfsi'].map((id, i) => ({ sourceId: id, wireGroup: wireGroup({ title: `headline ${i}`, summary: IANS_BODY }) }));
    expect(new Set(members.map((m) => m.wireGroup)).size).toBe(5);
    expect(corroborate(members, SOURCES).independent).toBe(1);
  });

  it('own reporting by two outlets + the IANS copies → 3 independent', () => {
    const g = wireGroup({ title: 'RBI may hike rates in December', summary: IANS_BODY });
    const members: CorroborationMember[] = [
      { sourceId: 'et', wireGroup: g },
      { sourceId: 'lm', wireGroup: g },
      { sourceId: 'bs', wireGroup: null },
      { sourceId: 'hbl', wireGroup: null },
    ];
    const c = corroborate(members, SOURCES);
    expect(c.independent).toBe(3);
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
    expect(corroborate([{ sourceId: 'missing' }, { source: null }], SOURCES)).toEqual({ independent: 0, sources: [], official: false, score: 0 });
  });
});

describe('corroborate — official sources', () => {
  it('an exchange filing sets official=true and weighs 1', () => {
    const c = corroborate([{ sourceId: 'nse' }, { sourceId: 'et' }], SOURCES);
    expect(c.official).toBe(true);
    expect(c.independent).toBe(2);
    expect(c.score).toBeCloseTo(1 + 0.6, 6);
  });

  it('a regulator release sets official=true', () => {
    expect(corroborate([{ sourceId: 'rbi' }], SOURCES).official).toBe(true);
  });

  it('newspapers and wires alone are not official', () => {
    expect(corroborate([{ sourceId: 'et' }, { sourceId: 'lm', wireGroup: 'IANS:00000000' }], SOURCES).official).toBe(false);
  });
});

describe('CorroboratorService', () => {
  it('forThread reads the members and the registry', async () => {
    const repo = {
      membersOf: jest.fn(async () => [
        { id: 'm1', threadId: 't', articleId: 'a1', sourceId: 'nse', wireGroup: null, addedAt: new Date() },
        { id: 'm2', threadId: 't', articleId: 'a2', sourceId: 'lm', wireGroup: 'IANS:12345678', addedAt: new Date() },
        { id: 'm3', threadId: 't', articleId: 'a3', sourceId: 'et', wireGroup: 'IANS:87654321', addedAt: new Date() },
      ]),
      listSources: jest.fn(async () => SOURCES),
    };
    const c = await new CorroboratorService(repo as any).forThread('t');
    expect(repo.membersOf).toHaveBeenCalledWith('t');
    expect(c.independent).toBe(2);
    expect(c.official).toBe(true);
  });
});
