import { trailingOutlet, trigramSimilarity, WIRE_SIMILARITY, wireAgencyOf, wireCredit, wireGroup, type WirePeer } from './wire-detect';

const IANS_BODY =
  'New Delhi, Nov 26 (IANS) The Reserve Bank of India is likely to raise the repo rate by 25 basis points at its December ' +
  'monetary policy meeting as inflation stays above the target band, economists said on Wednesday.';

/** Real prod news_articles rows (read-only pull, 2026-11-29) plus entity-name traps: [title, summary, expected credit]. */
const PROD_CASES: Array<[string, string, string | null]> = [
  // credits
  ['RBI likely to raise rates by 50 bps in December policy: SBI Research', 'New Delhi, Nov 29 (IANS) A jumbo 50 bps rate hike call for December policy by the Reserve Bank of India (RBI) now looks certain', 'IANS'],
  ['Dollar set for flat week, still close to 22-month peak By Reuters - Investing.com Australia', '', 'Reuters'],
  ['Stocks rally, Europe sizes up next ECB chief By Reuters - Investing.com', '', 'Reuters'],
  ['Asian Stocks Rise as Dip Buyers Stabilize AI Trade: Markets Wrap - Bloomberg', '', 'Bloomberg'],
  ['Just Be Thankful It’s a Short Week - Bloomberg.com', '', 'Bloomberg'],
  ['Shares find footing after bruising month, dollar set for third monthly gain - Reuters', '', 'Reuters'],
  ['YouTube nears $3 billion settlement with US school districts over addiction claims: Bloomberg News', 'The deal also includes product safeguards for teens', 'Bloomberg'],
  ["Anthropic's IPO is about six times oversubscribed, Bloomberg News reports", 'Anthropic’s upcoming initial public offering is attracting significant interest', 'Bloomberg'],
  ['Alleged Chinese spy in Nvidia scandal is living in Beijing', 'Alice Huang, the suspected Chinese spy in a scandal that has engulfed Nvidia CEO Jensen Huang, has returned to her home country, Bloomberg News reported', 'Bloomberg'],
  ['Gold climbs', 'LONDON (Reuters) - Gold rose on Friday as the dollar eased', 'Reuters'],
  ['Sensex ends higher', 'Mumbai, Nov 20 (pti) Benchmark indices rose on Thursday', 'PTI'],
  ['Gold prices rise', 'New Delhi [India], Nov 3 (ANI): Gold prices rose on Monday', 'ANI'],
  ['Markets steady', 'Benchmarks ended flat on Friday. (With inputs from PTI)', 'PTI'],
  ['Crude slips', 'Oil fell on demand worries. (with inputs from agencies)', 'Agencies'],
  // not credits
  ['Japan reports cooler-than-expected core inflation in October of 2.2% — but highest this year so far', 'The core inflation figure — which strips out prices of food — was lower than the 2.3% expected by Reuters-polled economists.', null],
  ['Jensen Huang forfeits $108 million in unvested Nvidia equity', 'The relinquished awards represent roughly 0.08% of his net worth, according to the Bloomberg Billionaires Index', null],
  ['What is ‘Code Red’ declared by Microsoft after historic Outlook, Teams outage on Nov 12-13? Explained', 'Microsoft declared a “Code Red” to overhaul how it prevents and responds to major service failures, according to a memo seen by Reuters.', null],
  ["SoftBank's Son explored $1 trillion buyout of SK Hynix: The Information", 'SoftBank and SK Hynix did not immediately respond to Reuters requests for comment on the report', null],
  ['Wall Street zigzags as Nvidia and other AI stocks keep swinging - BNN Bloomberg', '', null],
  ['Top Yen Forecaster Predicts 147 Per Dollar as Rate Gap Narrows', 'Now, the top dollar-yen forecaster in Bloomberg’s survey says', null],
  ['ADANIENSOL: Press Release', 'Adani Energy Solutions Limited has informed the Exchange regarding a press release', null],
  ['ANI Technologies posts loss', 'ANI Technologies, which runs Ola, reported a wider loss', null],
  ['Thomson Reuters reported higher revenue', 'Thomson Reuters said revenue rose', null],
  ['Michael Bloomberg pledges $1bn', 'Michael Bloomberg told reporters he would donate', null],
  ["Reuters' poll shows rate cut bets", "Bloomberg's index of the dollar rose; analysts told Reuters a cut is likely", null],
  ['PTI party protests in Islamabad', 'Supporters of the PTI party marched on Sunday', null],
  ['Rupee firm', 'The rupee rose, according to Reuters data and a Bloomberg consensus', null],
];

describe('wireCredit — credit FORMS only (prod examples)', () => {
  it.each(PROD_CASES)('%s', (title, summary, expected) => {
    expect(wireCredit(title, summary)).toBe(expected);
  });

  it('a dateline credit past the first 120 chars of the body is not a credit', () => {
    expect(wireCredit('t', `${'x '.repeat(80)} (IANS) said`)).toBeNull();
  });
});

describe('trailingOutlet — the Google News " - <Outlet>" suffix', () => {
  it('parses the outlet; null without one', () => {
    expect(trailingOutlet('Wall Street zigzags as Nvidia and other AI stocks keep swinging - BNN Bloomberg')).toBe('BNN Bloomberg');
    expect(trailingOutlet('Dollar set for flat week By Reuters - Investing.com Australia')).toBe('Investing.com Australia');
    expect(trailingOutlet('Fed holds rates steady')).toBeNull();
  });

  it('only a short capitalised tail (≤ 5 words) or a known outlet', () => {
    expect(trailingOutlet('Oil prices - what to expect next week')).toBeNull();
    expect(trailingOutlet('Markets - The Big Story Of The Whole Week')).toBeNull();
    expect(trailingOutlet('Rupee firm - livemint', new Set(['livemint']))).toBe('livemint');
    expect(trailingOutlet('Rupee firm - livemint')).toBeNull();
  });
});

describe('wireCredit — round 2', () => {
  it('"- Reuters UK" / "- Reuters India" are Reuters', () => {
    expect(wireCredit('Sterling slips - Reuters UK')).toBe('Reuters');
    expect(wireCredit('Sensex rises - Reuters India')).toBe('Reuters');
  });

  it('INPUTS_RE is bounded: 20k unclosed "(with inputs from PTI" repeats run in < 50 ms', () => {
    const text = '(with inputs from PTI '.repeat(20_000);
    const t0 = Date.now();
    wireCredit('t', text);
    expect(Date.now() - t0).toBeLessThan(50);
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
    expect(wireCredit(uncredited.title, uncredited.summary)).toBeNull();
    expect(wireGroup(uncredited, peers)).toBe(peers[0].wireGroup);
  });

  it("the article's own credit is checked before peer similarity: a PTI-credited copy never joins an IANS group", () => {
    const first = { title: 'RBI may hike rates in December', summary: IANS_BODY };
    const peers: WirePeer[] = [{ ...first, wireGroup: wireGroup(first) }];
    const pti = { title: 'RBI may hike rates in December', summary: IANS_BODY.replace('(IANS)', '(PTI)') };
    expect(trigramSimilarity(pti.summary, IANS_BODY)).toBeGreaterThanOrEqual(WIRE_SIMILARITY);
    expect(wireAgencyOf(wireGroup(pti, peers))).toBe('PTI');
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
    const first = { title: 'RBI may hike repo rate by 25 bps in December policy - Reuters', summary: '' };
    const peers: WirePeer[] = [{ ...first, wireGroup: wireGroup(first) }];
    expect(peers[0].wireGroup).toMatch(/^Reuters:/);
    expect(wireGroup({ title: 'RBI may hike repo rate by 25 bps in December policy', summary: null }, peers)).toBe(peers[0].wireGroup);
  });

  it('wireAgencyOf: agencies incl. the generic "Agencies"; null for null / malformed', () => {
    expect(wireAgencyOf('Agencies:00000000')).toBe('Agencies');
    expect(wireAgencyOf(null)).toBeNull();
    expect(wireAgencyOf('nonsense')).toBeNull();
    expect(wireAgencyOf('Foo:1')).toBeNull();
  });
});
