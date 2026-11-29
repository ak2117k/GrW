import { trigramSimilarity, WIRE_SIMILARITY, wireAgencyOf, wireCredit, wireGroup, type WirePeer } from './wire-detect';

const IANS_BODY =
  'New Delhi, Nov 26 (IANS) The Reserve Bank of India is likely to raise the repo rate by 25 basis points at its December ' +
  'monetary policy meeting as inflation stays above the target band, economists said on Wednesday.';

describe('wireCredit', () => {
  it('finds IANS / PTI / ANI / Reuters / Bloomberg credits', () => {
    expect(wireCredit(IANS_BODY)).toBe('IANS');
    expect(wireCredit('Mumbai: Markets fell sharply on Monday, PTI reported.')).toBe('PTI');
    expect(wireCredit('New Delhi [India], Nov 3 (ANI): Gold prices rose')).toBe('ANI');
    expect(wireCredit('LONDON (Reuters) - Oil rose on supply worries')).toBe('Reuters');
    expect(wireCredit('The Fed may pause, Bloomberg News reported')).toBe('Bloomberg');
  });

  it('the first credit in the text wins', () => {
    expect(wireCredit('(PTI) quoting a Reuters report')).toBe('PTI');
  });

  it('no credit in plain text or inside other words', () => {
    expect(wireCredit('Sensex closes higher as banks gain')).toBeNull();
    expect(wireCredit('Companies reported strong optimism; pianist and organic')).toBeNull();
    expect(wireCredit('')).toBeNull();
  });
});

describe('trigramSimilarity', () => {
  it('1 for identical text, 0 for disjoint, symmetric', () => {
    expect(trigramSimilarity(IANS_BODY, IANS_BODY)).toBe(1);
    expect(trigramSimilarity('alpha beta', 'zzz qqq')).toBe(0);
    expect(trigramSimilarity('repo rate hike', 'repo rate hike likely')).toBeCloseTo(trigramSimilarity('repo rate hike likely', 'repo rate hike'), 10);
  });

  it('a reprint with a small trailer stays ≥ the wire threshold', () => {
    expect(trigramSimilarity(IANS_BODY, `${IANS_BODY} Read more.`)).toBeGreaterThanOrEqual(WIRE_SIMILARITY);
  });
});

describe('wireGroup', () => {
  it('a credited article gets an agency group; no credit and no similar peer → null', () => {
    const g = wireGroup({ title: 'RBI may hike rates in December', summary: IANS_BODY });
    expect(g).toMatch(/^IANS:[0-9a-f]{8}$/);
    expect(wireAgencyOf(g)).toBe('IANS');
    expect(wireGroup({ title: 'Sensex closes higher', summary: 'Banks led the gains on Friday as foreign investors bought.' })).toBeNull();
  });

  it('is deterministic for the same headline', () => {
    const a = { title: 'RBI may hike rates in December', summary: IANS_BODY };
    expect(wireGroup(a)).toBe(wireGroup({ ...a }));
  });

  it('a copy with a rewritten headline joins the peer group by body similarity ≥ 0.8', () => {
    const first = { title: 'RBI may hike rates in December', summary: IANS_BODY };
    const peers: WirePeer[] = [{ ...first, wireGroup: wireGroup(first) }];
    const copy = { title: 'Repo rate hike likely next month: economists', summary: `${IANS_BODY} Read more.` };
    expect(wireGroup(copy, peers)).toBe(peers[0].wireGroup);
  });

  it('an uncredited verbatim reprint of a wire story joins that wire group', () => {
    const first = { title: 'RBI may hike rates in December', summary: IANS_BODY };
    const peers: WirePeer[] = [{ ...first, wireGroup: wireGroup(first) }];
    const uncredited = { title: 'RBI hike seen', summary: IANS_BODY.replace(' (IANS)', '') };
    expect(wireCredit(uncredited.summary)).toBeNull();
    expect(wireGroup(uncredited, peers)).toBe(peers[0].wireGroup);
  });

  it('a different story below the threshold does not join; a credited one starts its own group', () => {
    const first = { title: 'RBI may hike rates in December', summary: IANS_BODY };
    const peers: WirePeer[] = [{ ...first, wireGroup: wireGroup(first) }];
    const other = { title: 'Gold hits record', summary: 'New Delhi, Nov 27 (IANS) Gold prices hit a record high on Thursday on safe-haven demand from investors.' };
    expect(trigramSimilarity(other.summary, IANS_BODY)).toBeLessThan(WIRE_SIMILARITY);
    const g = wireGroup(other, peers);
    expect(g).not.toBe(peers[0].wireGroup);
    expect(wireAgencyOf(g)).toBe('IANS');
  });

  it('peers without a group never give one to an uncredited article', () => {
    const peers: WirePeer[] = [{ title: 'x', summary: 'Banks led the gains on Friday as foreign investors bought.', wireGroup: null }];
    expect(wireGroup({ title: 'y', summary: 'Banks led the gains on Friday as foreign investors bought.' }, peers)).toBeNull();
  });

  it('uses the title when the summary is too short to compare', () => {
    const first = { title: 'RBI may hike repo rate by 25 bps in December policy (IANS)', summary: '' };
    const peers: WirePeer[] = [{ ...first, wireGroup: wireGroup(first) }];
    expect(peers[0].wireGroup).toMatch(/^IANS:/);
    expect(wireGroup({ title: 'RBI may hike repo rate by 25 bps in December policy', summary: null }, peers)).toBe(peers[0].wireGroup);
  });

  it('wireAgencyOf: null for null / malformed', () => {
    expect(wireAgencyOf(null)).toBeNull();
    expect(wireAgencyOf('nonsense')).toBeNull();
  });
});
