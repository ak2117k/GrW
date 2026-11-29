import type { NewsThreadRow } from '../domain/news-engine.types';
import {
  assignThread,
  canonicalClaimKey,
  eligibleForThreading,
  fallbackClaim,
  isFallbackKey,
  normalizeClaimKey,
  pickEvent,
  settleEndOf,
  threadOpenAt,
  THREAD_TITLE_SIMILARITY,
  THREAD_WINDOW_MS,
  trigramSimilarity,
  type ClaimKey,
  type ThreadArticle,
} from './threader.domain';
import { RBI_HIKE_ARTICLES, RBI_LIQUIDITY_ARTICLE, RBI_MPC_EVENTS } from './threader.fixture';

const thread = (o: Partial<NewsThreadRow> = {}): NewsThreadRow => ({
  id: 't1',
  claimKey: 'RBI|RBI_MPC-20261204|HIKE',
  kind: 'rates',
  title: 'Indian bonds steady after RBI minutes signal more rate hikes',
  status: 'OPEN',
  eventId: null,
  horizonEnd: null,
  firstSeen: new Date('2026-11-20T00:00:00Z'),
  lastSeen: new Date('2026-11-20T00:00:00Z'),
  importance: 60,
  ...o,
});
const article = (o: Partial<ThreadArticle> = {}): ThreadArticle => ({
  id: 'a1',
  title: 'RBI likely to raise rates by 50 bps in December policy: SBI Research',
  summary: null,
  source: 'Economic Times',
  publishedAt: new Date('2026-11-29T09:34:44Z'),
  fetchedAt: new Date('2026-11-29T09:40:00Z'),
  importance: 78,
  takeaway: null,
  sourceType: null,
  ...o,
});
const claim = (key: string, kind: ClaimKey['kind'] = 'rates', eventKind: string | null = 'rbi_mpc'): ClaimKey => ({ key, kind, eventKind });

describe('trigramSimilarity (pg_trgm similarity())', () => {
  it('matches pg_trgm on known values', () => {
    expect(trigramSimilarity('word', 'word')).toBe(1);
    // pg_trgm: similarity('word','two words') = 0.363636 (4 shared of 11)
    expect(trigramSimilarity('word', 'two words')).toBeCloseTo(4 / 11, 5);
    expect(trigramSimilarity('', 'x')).toBe(0);
    expect(trigramSimilarity('RBI, hike!', 'rbi hike')).toBe(1);
  });

  it('a copied headline is above the bar; two framings of one story are not', () => {
    expect(trigramSimilarity(RBI_HIKE_ARTICLES[3].title, RBI_HIKE_ARTICLES[4].title)).toBeGreaterThan(0.9);
    expect(trigramSimilarity(RBI_HIKE_ARTICLES[0].title, RBI_HIKE_ARTICLES[7].title)).toBeLessThan(THREAD_TITLE_SIMILARITY);
  });
});

describe('claim keys', () => {
  it('normalizes to SUBJECT|EVENT|STANCE, uppercase, safe characters; rejects other shapes', () => {
    expect(normalizeClaimKey(' rbi | dec mpc | hike ')).toBe('RBI|DEC-MPC|HIKE');
    expect(normalizeClaimKey('RBI|DEC-MPC')).toBeNull();
    expect(normalizeClaimKey('RBI||HIKE')).toBeNull();
    expect(normalizeClaimKey('A|B|C|D')).toBeNull();
  });

  it('stance synonyms fold to one word; a linked event replaces the free-text event label', () => {
    const ev = { id: 'e', kind: 'rbi_mpc', key: 'IN', startsAt: new Date('2026-12-04T04:30:00Z') };
    expect(canonicalClaimKey('RBI|DEC-MPC|50BPS-HIKE', ev)).toBe('RBI|RBI_MPC-20261204|HIKE');
    expect(canonicalClaimKey('RBI|DECEMBER-POLICY|RAISE', ev)).toBe('RBI|RBI_MPC-20261204|HIKE');
    expect(canonicalClaimKey('RBI|MPC-MINUTES|HAWKISH', ev)).toBe('RBI|RBI_MPC-20261204|HIKE');
    expect(canonicalClaimKey('RBI|CRR|EASE', null)).toBe('RBI|CRR|EASE');
    expect(canonicalClaimKey('FED|DEC-FOMC|PAUSE', null)).toBe('FED|DEC-FOMC|HOLD');
  });

  it('fallback claims never match by key', () => {
    const f = fallbackClaim(article());
    expect(isFallbackKey(f.key)).toBe(true);
    expect(f.kind).toBe('rates');
    expect(f.eventKind).toBeNull();
    expect(assignThread(article(), f, [thread({ claimKey: f.key, title: 'unrelated words entirely' })])).toBeNull();
  });

  it('fallback kind from the headline', () => {
    expect(fallbackClaim(article({ title: 'Brent crude jumps as OPEC+ trims supply' })).kind).toBe('commodity-supply');
    expect(fallbackClaim(article({ title: 'FPI outflows hit $2 billion this week' })).kind).toBe('flows');
    expect(fallbackClaim(article({ title: 'Infosys Q2 results: net profit up 8%' })).kind).toBe('results');
    expect(fallbackClaim(article({ title: 'A quiet day in the office' })).kind).toBe('other');
  });
});

describe('eligibility', () => {
  it('importance >= 40, or a regulator/exchange source; < 40 skipped', () => {
    expect(eligibleForThreading(article({ importance: 40 }))).toBe(true);
    expect(eligibleForThreading(article({ importance: 39 }))).toBe(false);
    expect(eligibleForThreading(article({ importance: null }))).toBe(false);
    expect(eligibleForThreading(article({ importance: 10, sourceType: 'regulator' }))).toBe(true);
    expect(eligibleForThreading(article({ importance: null, sourceType: 'exchange' }))).toBe(true);
    expect(eligibleForThreading(article({ importance: 10, sourceType: 'wire' }))).toBe(false);
  });
});

describe('windows and events', () => {
  it('a thread without an event is open 21 days after its last story; with one, until event + settle', () => {
    const t = thread({ lastSeen: new Date('2026-10-26T09:30:59Z') });
    expect(threadOpenAt(t, new Date(t.lastSeen.getTime() + THREAD_WINDOW_MS))).toBe(true);
    expect(threadOpenAt(t, new Date(t.lastSeen.getTime() + THREAD_WINDOW_MS + 1))).toBe(false);
    const linked = thread({ lastSeen: new Date('2026-10-26T09:30:59Z'), horizonEnd: new Date('2026-12-07T10:00:00Z') });
    expect(threadOpenAt(linked, new Date('2026-11-29T09:34:44Z'))).toBe(true);
    expect(threadOpenAt(linked, new Date('2026-12-07T10:00:01Z'))).toBe(false);
    expect(threadOpenAt(thread({ status: 'CLOSED' }), new Date('2026-11-20T00:00:00Z'))).toBe(false);
  });

  it('settle: MPC +1 trading day (to that session close, weekend skipped); CPI +2 h', () => {
    // MPC Fri 2026-12-04 10:00 IST → Mon 2026-12-07 15:30 IST
    expect(settleEndOf('rbi_mpc', new Date('2026-12-04T04:30:00Z')).toISOString()).toBe('2026-12-07T10:00:00.000Z');
    expect(settleEndOf('us_cpi', new Date('2026-12-10T13:30:00Z')).toISOString()).toBe('2026-12-10T15:30:00.000Z');
  });

  it('pickEvent: the next event of the claimed kind still inside its settle window, within 90 days', () => {
    const events = RBI_MPC_EVENTS.map((e) => ({ ...e, startsAt: new Date(e.startsAt) }));
    expect(pickEvent(claim('RBI|X|HIKE'), events, new Date('2026-10-22T06:17:30Z'))?.id).toBe('cmvauexmu000aqo01c0fpeuqq');
    expect(pickEvent(claim('RBI|X|HIKE'), events, new Date('2026-12-08T00:00:00Z'))?.id).toBe('cmvauexzy000jqo01np992z3g');
    expect(pickEvent(claim('RBI|X|HIKE', 'rates', null), events, new Date('2026-10-22T06:17:30Z'))).toBeNull();
    expect(pickEvent(claim('RBI|X|HIKE'), events, new Date('2026-08-01T00:00:00Z'))).toBeNull();
  });

  it('company events need the subject to be the company', () => {
    const events = [{ id: 'r1', kind: 'results', key: 'INFY', startsAt: new Date('2026-12-10T10:00:00Z') }];
    expect(pickEvent(claim('INFY|Q3-RESULTS|BEAT', 'results', 'results'), events, new Date('2026-12-01T00:00:00Z'))?.id).toBe('r1');
    expect(pickEvent(claim('TCS|Q3-RESULTS|BEAT', 'results', 'results'), events, new Date('2026-12-01T00:00:00Z'))).toBeNull();
  });
});

describe('assignThread', () => {
  const at = new Date('2026-11-29T09:34:44Z');

  it('same claim key → that thread (even of another kind)', () => {
    expect(assignThread(article(), claim('RBI|RBI_MPC-20261204|HIKE', 'inflation'), [thread()])).toBe('t1');
  });

  it('else trigram title similarity >= 0.45 within the window and same kind → the most similar', () => {
    const a = article({ title: 'Indian bonds tumble as Brent tops $95 per barrel, RBI flags food inflation risks' });
    const near = thread({ id: 'near', claimKey: 'RBI|INFLATION|HAWKISH', title: 'India bonds tumble as Brent tops $95 per barrel, RBI flags food inflation risks' });
    const far = thread({ id: 'far', claimKey: 'Z|Z|Z', title: 'India bonds slump as oil spike adds to RBI hike bets' });
    expect(assignThread(a, claim('RBI|FOOD-INFLATION|HIKE'), [far, near])).toBe('near');
    expect(assignThread(a, claim('RBI|FOOD-INFLATION|HIKE', 'inflation'), [near])).toBeNull();
  });

  it('out-of-window or closed candidates are ignored; otherwise a new thread (null)', () => {
    const stale = thread({ lastSeen: new Date(at.getTime() - THREAD_WINDOW_MS - 1) });
    expect(assignThread(article(), claim('RBI|RBI_MPC-20261204|HIKE'), [stale])).toBeNull();
    expect(assignThread(article(), claim('RBI|RBI_MPC-20261204|HIKE'), [thread({ status: 'CLOSED' })])).toBeNull();
    expect(assignThread(article(), claim('RBI|RBI_MPC-20261204|HIKE'), [])).toBeNull();
  });

  it('the CRR liquidity story does not join the hike thread', () => {
    const a = article({ id: RBI_LIQUIDITY_ARTICLE.id, title: RBI_LIQUIDITY_ARTICLE.title, publishedAt: new Date(RBI_LIQUIDITY_ARTICLE.publishedAt) });
    expect(assignThread(a, claim('RBI|CRR|EASE', 'rates', null), [thread()])).toBeNull();
  });
});
