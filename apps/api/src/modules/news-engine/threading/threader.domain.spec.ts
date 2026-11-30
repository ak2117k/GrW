import type { NewsThreadRow } from '../domain/news-engine.types';
import {
  assignThread,
  canonicalClaimKey,
  canonicalStance,
  eligibleForThreading,
  fallbackClaim,
  isFallbackKey,
  isPolicyRateTopic,
  normalizeClaimKey,
  pickEvent,
  settleExchangeFor,
  threadOpenAt,
  THREAD_TITLE_SIMILARITY,
  THREAD_WINDOW_MS,
  trigramSimilarity,
  type ClaimKey,
  type ThreadArticle,
} from './threader.domain';
import { RBI_HIKE_ARTICLES, RBI_LIQUIDITY_ARTICLE, RBI_MPC_EVENTS } from './threader.fixture';

const HIKE_KEY = 'RBI|RBI_MPC-20261204|HIKE';
const MPC = { id: 'cmvauexmu000aqo01c0fpeuqq', kind: 'rbi_mpc', key: 'IN', startsAt: new Date('2026-12-04T04:30:00Z') };

const thread = (o: Partial<NewsThreadRow> = {}): NewsThreadRow => ({
  id: 't1',
  claimKey: HIKE_KEY,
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
    // pg_trgm docs: similarity('word','two words') = 0.363636 (4 shared of 11)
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
  it('normalizes 3 or 4 segments, uppercase, safe characters; rejects other shapes', () => {
    expect(normalizeClaimKey(' rbi | dec mpc | hike ')).toBe('RBI|DEC-MPC|HIKE');
    expect(normalizeClaimKey('RBI|RBI_MPC-20261204|CRR|CUT')).toBe('RBI|RBI_MPC-20261204|CRR|CUT');
    expect(normalizeClaimKey('RBI|DEC-MPC')).toBeNull();
    expect(normalizeClaimKey('RBI||HIKE')).toBeNull();
    expect(normalizeClaimKey('A|B|C|D|E')).toBeNull();
  });

  it('stance folds only a single synonym token or <n>BPS-<token>', () => {
    expect(canonicalStance('RAISE')).toBe('HIKE');
    expect(canonicalStance('50BPS-HIKE')).toBe('HIKE');
    expect(canonicalStance('25-50BPS-HIKE')).toBe('HIKE');
    expect(canonicalStance('EASE')).toBe('CUT');
    expect(canonicalStance('PAUSE')).toBe('HOLD');
    expect(canonicalStance('NO-HIKE')).toBe('NO-HIKE');
    expect(canonicalStance('HIKE-UNLIKELY')).toBe('HIKE-UNLIKELY');
    expect(canonicalStance('HAWKISH-HOLD')).toBe('HAWKISH-HOLD');
    expect(canonicalStance('LESS-HAWKISH')).toBe('LESS-HAWKISH');
    expect(canonicalStance('HIKE-RULED-OUT')).toBe('HIKE-RULED-OUT');
  });

  it('bps prefixes in every form fold; neutral qualifiers fold; negation never does', () => {
    for (const s of ['50-BPS-HIKE', '25-50-BPS-HIKE', '0.25BPS-HIKE', '0.25-0.5-BPS-HIKE', '50BPS-HIKE', 'LIKELY-HIKE', 'HIKE-EXPECTED', 'RATE-HIKE', 'RATE-HIKE-BETS']) {
      expect(canonicalStance(s)).toBe('HIKE');
    }
    expect(canonicalStance('LIKELY-CUT')).toBe('CUT');
    for (const s of ['NO-RATE-HIKE', 'HIKE-NOT-EXPECTED', 'RATE-HIKE-UNLIKELY', 'HIKE-CUT', 'HAWKISH-HOLD']) expect(canonicalStance(s)).toBe(s);
  });

  it('without an event a non-policy topic is kept: repo raise vs inflation-forecast raise on 4 Dec 11:00 IST differ', () => {
    const at = new Date('2026-12-04T05:30:00Z');
    const events = RBI_MPC_EVENTS.map((e) => ({ ...e, startsAt: new Date(e.startsAt) }));
    const repo: ClaimKey = { key: 'RBI|DEC-MPC|RAISE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'REPO-RATE' };
    const infl: ClaimKey = { key: 'RBI|DEC-MPC|INFLATION-FORECAST|RAISE', kind: 'inflation', eventKind: 'rbi_mpc', topic: 'INFLATION-FORECAST' };
    expect(pickEvent(repo, events, at)).toBeNull();
    const k1 = canonicalClaimKey(repo.key, null, repo.topic);
    const k2 = canonicalClaimKey(infl.key, null, infl.topic);
    expect(k1).toBe('RBI|DEC-MPC|HIKE');
    expect(k2).toBe('RBI|DEC-MPC|INFLATION-FORECAST|HIKE');
    // a 3-part key given with a non-policy topic gains it
    expect(canonicalClaimKey('RBI|DEC-MPC|RAISE', null, 'INFLATION-FORECAST')).toBe('RBI|DEC-MPC|INFLATION-FORECAST|HIKE');
  });

  it('commodity events and kinds settle on MCX', () => {
    expect(settleExchangeFor('opec', 'commodity-supply')).toBe('MCX');
    expect(settleExchangeFor('eia_petroleum', 'rates')).toBe('MCX');
    expect(settleExchangeFor(null, 'commodity-supply')).toBe('MCX');
    expect(settleExchangeFor('rbi_mpc', 'rates')).toBe('NSE');
  });

  it('negated stances stay apart from the HIKE key', () => {
    for (const s of ['NO-HIKE', 'HIKE-UNLIKELY', 'HAWKISH-HOLD']) {
      expect(canonicalClaimKey(`RBI|DEC-MPC|${s}`, MPC, 'POLICY-RATE')).not.toBe(HIKE_KEY);
    }
  });

  it('a policy-rate claim linked to the event: EVENT → event ref; subject aliases fold', () => {
    expect(canonicalClaimKey('RBI|DEC-MPC|50BPS-HIKE', MPC, 'POLICY-RATE')).toBe(HIKE_KEY);
    expect(canonicalClaimKey('Reserve Bank|DECEMBER-POLICY|RAISE', MPC, 'REPO-RATE')).toBe(HIKE_KEY);
    // no topic given: the EVENT label is the topic (MPC → policy rate)
    expect(canonicalClaimKey('RBI|MPC-MINUTES|HAWKISH', MPC)).toBe(HIKE_KEY);
    // an already-canonical key stays itself
    expect(canonicalClaimKey(HIKE_KEY, MPC)).toBe(HIKE_KEY);
    expect(canonicalClaimKey('FED|DEC-FOMC|PAUSE', null)).toBe('FED|DEC-FOMC|HOLD');
  });

  it('other topics linked to the same MPC keep their topic: inflation-forecast raise, GDP-forecast cut, CRR step', () => {
    const inflation = canonicalClaimKey('RBI|DEC-MPC|RAISE', MPC, 'INFLATION-FORECAST');
    const gdp = canonicalClaimKey('RBI|DEC-MPC|CUT', MPC, 'GDP-FORECAST');
    const crr = canonicalClaimKey('RBI|CRR|EASE', MPC, 'CRR');
    expect(inflation).toBe('RBI|RBI_MPC-20261204|INFLATION-FORECAST|HIKE');
    expect(gdp).toBe('RBI|RBI_MPC-20261204|GDP-FORECAST|CUT');
    expect(crr).toBe('RBI|RBI_MPC-20261204|CRR|CUT');
    for (const k of [inflation!, gdp!, crr!]) expect(assignThread(article(), claim(k), [thread()])).toBeNull();
  });

  it('policy-rate topics', () => {
    for (const t of ['POLICY-RATE', 'REPO', 'REPO-RATE', 'DEC-MPC', 'FOMC', 'RATES', 'fed funds']) expect(isPolicyRateTopic(t)).toBe(true);
    for (const t of ['INFLATION-FORECAST', 'GDP-FORECAST', 'CRR', 'LIQUIDITY', 'BOND-YIELDS']) expect(isPolicyRateTopic(t)).toBe(false);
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
  it('importance >= 40 for every source type (regulator/exchange too); < 40 or unread skipped', () => {
    expect(eligibleForThreading(article({ importance: 40 }))).toBe(true);
    expect(eligibleForThreading(article({ importance: 39 }))).toBe(false);
    expect(eligibleForThreading(article({ importance: null }))).toBe(false);
    expect(eligibleForThreading(article({ importance: 10, sourceType: 'regulator' }))).toBe(false);
    expect(eligibleForThreading(article({ importance: null, sourceType: 'exchange' }))).toBe(false);
    expect(eligibleForThreading(article({ importance: 55, sourceType: 'exchange' }))).toBe(true);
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

  it('pickEvent: the next event of the claimed kind starting after publication, within 90 days', () => {
    const events = RBI_MPC_EVENTS.map((e) => ({ ...e, startsAt: new Date(e.startsAt) }));
    expect(pickEvent(claim('RBI|X|HIKE'), events, new Date('2026-10-22T06:17:30Z'))?.id).toBe('cmvauexmu000aqo01c0fpeuqq');
    expect(pickEvent(claim('RBI|X|HIKE', 'rates', null), events, new Date('2026-10-22T06:17:30Z'))).toBeNull();
    expect(pickEvent(claim('RBI|X|HIKE'), events, new Date('2026-08-01T00:00:00Z'))).toBeNull();
  });

  it('a post-event report (inside the last meeting settle window) links to no meeting — not December, not the next', () => {
    const events = RBI_MPC_EVENTS.map((e) => ({ ...e, startsAt: new Date(e.startsAt) }));
    // "RBI hikes 50 bps", Fri 4 Dec 10:30 IST (decision 10:00; settle Mon 7 Dec 15:30 IST)
    expect(pickEvent(claim('RBI|DEC-MPC|HIKE'), events, new Date('2026-12-04T05:00:00Z'))).toBeNull();
    expect(pickEvent(claim('RBI|DEC-MPC|HIKE'), events, new Date('2026-12-04T04:30:00Z'))).toBeNull();
    expect(pickEvent(claim('RBI|DEC-MPC|HIKE'), events, new Date('2026-12-07T09:00:00Z'))).toBeNull();
    // after the settle window, talk of the next meeting links to February
    expect(pickEvent(claim('RBI|FEB-MPC|HIKE'), events, new Date('2026-12-08T00:00:00Z'))?.id).toBe('cmvauexzy000jqo01np992z3g');
  });

  it('company events need the subject to be the company', () => {
    const events = [{ id: 'r1', kind: 'results', key: 'INFY', startsAt: new Date('2026-12-10T10:00:00Z') }];
    expect(pickEvent(claim('INFY|Q3-RESULTS|BEAT', 'results', 'results'), events, new Date('2026-12-01T00:00:00Z'))?.id).toBe('r1');
    expect(pickEvent(claim('TCS|Q3-RESULTS|BEAT', 'results', 'results'), events, new Date('2026-12-01T00:00:00Z'))).toBeNull();
  });

  it('an all-day results row settles at the close of the session AFTER its day (Task 10: allDay passed to settleEndOf)', () => {
    // INFY results dated Thu 10 Dec (stamped IST midnight, hour unknown); next quarter's row 14 Jan.
    const rows = (allDay: boolean) => [
      { id: 'q3', kind: 'results', key: 'INFY', startsAt: new Date('2026-12-09T18:30:00Z'), allDay },
      { id: 'q4', kind: 'results', key: 'INFY', startsAt: new Date('2027-01-13T18:30:00Z'), allDay },
    ];
    const friNoon = new Date('2026-12-11T06:30:00Z'); // Fri 11 Dec 12:00 IST, the day after
    // all-day: settles Fri 11 Dec 15:30 → a Friday-noon report is post-event → links to nothing
    expect(pickEvent(claim('INFY|Q3-RESULTS|BEAT', 'results', 'results'), rows(true), friNoon)).toBeNull();
    // timed (old behaviour): settled Thu 15:30 → the report would wrongly link to next quarter
    expect(pickEvent(claim('INFY|Q3-RESULTS|BEAT', 'results', 'results'), rows(false), friNoon)?.id).toBe('q4');
  });
});

describe('assignThread', () => {
  const at = new Date('2026-11-29T09:34:44Z');

  it('same claim key → that thread (even of another kind)', () => {
    expect(assignThread(article(), claim(HIKE_KEY, 'inflation'), [thread()])).toBe('t1');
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
    expect(assignThread(article(), claim(HIKE_KEY), [stale])).toBeNull();
    expect(assignThread(article(), claim(HIKE_KEY), [thread({ status: 'CLOSED' })])).toBeNull();
    expect(assignThread(article(), claim(HIKE_KEY), [])).toBeNull();
  });

  it('the CRR liquidity story does not join the hike thread', () => {
    const a = article({ id: RBI_LIQUIDITY_ARTICLE.id, title: RBI_LIQUIDITY_ARTICLE.title, publishedAt: new Date(RBI_LIQUIDITY_ARTICLE.publishedAt) });
    expect(assignThread(a, claim('RBI|CRR|CUT', 'rates', null), [thread()])).toBeNull();
  });
});
