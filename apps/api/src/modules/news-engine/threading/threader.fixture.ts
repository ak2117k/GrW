/**
 * Real headlines from prod news_articles (read-only pull 2026-11-29; ids, sources and publishedAt as stored, UTC).
 * The RBI December-hike story ran from the October MPC minutes to SBI Research on 29 Nov; the CRR story on 27 Nov
 * is an unrelated RBI liquidity action. Importance: news_ai_reads exist only since 2026-11-23, so the October rows
 * carry an assumed importance (marked) — the November values are the stored reads.
 */
export interface FixtureArticle {
  id: string;
  publishedAt: string;
  source: string;
  title: string;
  importance: number;
  /** true = no read was stored for this row on prod; the importance is assumed for the fixture. */
  assumedImportance?: boolean;
}

export const RBI_HIKE_ARTICLES: FixtureArticle[] = [
  { id: 'cmvj62ikm019tut01ggcfftnm', publishedAt: '2026-10-22T06:17:30Z', source: 'Economic Times', title: 'Indian bonds steady after RBI minutes signal more rate hikes', importance: 65, assumedImportance: true },
  { id: 'cmvjiqzti08pyob011p7iwkev', publishedAt: '2026-10-22T12:20:06Z', source: 'Economic Times', title: 'Indian bonds tumble on oil surge, RBI rate hike fears', importance: 65, assumedImportance: true },
  {
    id: 'cmvq2illj0ed5la01zzc4us5y',
    publishedAt: '2026-10-26T09:30:59Z',
    source: 'ET Stock News',
    title: 'SBI Chairman CS Setty sees discretionary credit demand moderating, expects 50 bps rate hike in December',
    importance: 60,
    assumedImportance: true,
  },
  { id: 'cmwx4bw363z2xlp01l1t764n2', publishedAt: '2026-11-26T05:20:12Z', source: 'Economic Times', title: 'India bonds tumble as Brent tops $95 per barrel, RBI flags food inflation risks', importance: 80 },
  { id: 'cmwx4v6lv44jilp01nolp7ic7', publishedAt: '2026-11-26T05:46:13Z', source: 'Hindu BusinessLine Markets', title: 'Indian bonds tumble as Brent tops $95 per barrel, RBI flags food inflation risks', importance: 72 },
  { id: 'cmwyy254y030gn401qo5rnvhp', publishedAt: '2026-11-27T11:54:01Z', source: 'Economic Times', title: 'India bonds slump as oil spike adds to RBI hike bets', importance: 70 },
  { id: 'cmwzto90i1ocgn401phgay4k2', publishedAt: '2026-11-28T00:33:02Z', source: 'ET BFSI', title: 'Will RBI hike rates 50 bps in December policy?', importance: 70 },
  { id: 'cmx1o487p1rl3tf01rnnfxk3l', publishedAt: '2026-11-29T09:34:44Z', source: 'Economic Times', title: 'RBI likely to raise rates by 50 bps in December policy: SBI Research', importance: 78 },
];

export const RBI_LIQUIDITY_ARTICLE: FixtureArticle = {
  id: 'cmwyzb5sr07qtn401ps5b08xw',
  publishedAt: '2026-11-27T12:44:02Z',
  source: 'LiveMint',
  title: 'RBI rolls back tighter daily CRR requirement as banking liquidity slips into deficit',
  importance: 60,
};

/** Stored read importance 20: below the threading bar. */
export const LOW_IMPORTANCE_ARTICLE: FixtureArticle = {
  id: 'cmwxl4az90b2rrp01lshmxgil',
  publishedAt: '2026-11-26T13:19:09Z',
  source: 'Business Standard Markets',
  title: "NSE receives RBI's approval to launch corporate bond index futures",
  importance: 20,
};

/** prod market_events rbi_mpc rows (key IN). */
export const RBI_MPC_EVENTS = [
  { id: 'cmvauexmu000aqo01c0fpeuqq', kind: 'rbi_mpc', key: 'IN', title: 'RBI monetary policy decision', startsAt: '2026-12-04T04:30:00Z' },
  { id: 'cmvauexzy000jqo01np992z3g', kind: 'rbi_mpc', key: 'IN', title: 'RBI monetary policy decision', startsAt: '2027-02-05T04:30:00Z' },
];
