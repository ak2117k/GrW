import type { StoredMarketEvent } from '../../news-events/types';
import type { NewsThreadRow } from '../domain/news-engine.types';
import {
  addTradingDays,
  eventKindOf,
  isTradingDayIst,
  linkEvent,
  SETTLE_WINDOWS,
  settleEndOf,
  THREAD_WINDOW_DAYS,
  threadWindowEnd,
} from './event-link';

const ev = (over: Partial<StoredMarketEvent> & Pick<StoredMarketEvent, 'id' | 'kind' | 'startsAt'>): StoredMarketEvent => ({
  scope: 'market',
  key: 'IN',
  title: over.kind,
  allDay: false,
  impact: 'high',
  source: 'config/market-events.json',
  sourceRef: null,
  fetchedAt: new Date('2026-11-01T00:00:00Z'),
  ...over,
});

const thread = (over: Partial<NewsThreadRow> = {}): NewsThreadRow => ({
  id: 't-rbi',
  claimKey: 'RBI|DEC-MPC|HIKE',
  kind: 'rates',
  title: 'SBI Research sees near-certain 50 bps RBI rate hike in December',
  status: 'OPEN',
  eventId: null,
  horizonEnd: null,
  // Sun 29 Nov 2026 15:04 IST
  firstSeen: new Date('2026-11-29T09:34:00Z'),
  lastSeen: new Date('2026-11-29T09:34:00Z'),
  importance: 70,
  ...over,
});

// config/market-events.json: rbi_mpc 2026-12-04 10:00 IST (Fri); next one 2027-02-05.
const MPC_DEC = ev({ id: 'ev-mpc-dec', kind: 'rbi_mpc', title: 'RBI monetary policy decision', startsAt: new Date('2026-12-04T04:30:00Z') });
const MPC_FEB = ev({ id: 'ev-mpc-feb', kind: 'rbi_mpc', title: 'RBI monetary policy decision', startsAt: new Date('2027-02-05T04:30:00Z') });
const MPC_OCT = ev({ id: 'ev-mpc-oct', kind: 'rbi_mpc', title: 'RBI monetary policy decision', startsAt: new Date('2026-10-02T04:30:00Z') });
const NFP_DEC = ev({ id: 'ev-nfp', kind: 'us_nfp', key: 'US', impact: 'medium', startsAt: new Date('2026-12-04T13:30:00Z') });
const EVENTS = [MPC_OCT, MPC_DEC, NFP_DEC, MPC_FEB];

describe('trading calendar (IST, NSE holidays)', () => {
  it('weekends and NSE holidays are not trading days', () => {
    expect(isTradingDayIst('2026-12-04')).toBe(true); // Fri
    expect(isTradingDayIst('2026-12-05')).toBe(false); // Sat
    expect(isTradingDayIst('2026-12-06')).toBe(false); // Sun
    expect(isTradingDayIst('2026-12-25')).toBe(false); // Christmas
    expect(isTradingDayIst('2026-11-24')).toBe(false); // Guru Nanak
  });

  it('addTradingDays keeps the IST clock time and skips weekends and holidays', () => {
    // Fri 4 Dec 10:00 IST + 1 → Mon 7 Dec 10:00 IST
    expect(addTradingDays(new Date('2026-12-04T04:30:00Z'), 1).toISOString()).toBe('2026-12-07T04:30:00.000Z');
    // Thu 24 Dec 10:00 IST + 1 → Fri 25 Dec is Christmas → Mon 28 Dec 10:00 IST
    expect(addTradingDays(new Date('2026-12-24T04:30:00Z'), 1).toISOString()).toBe('2026-12-28T04:30:00.000Z');
    // Sat event → Mon
    expect(addTradingDays(new Date('2026-12-05T04:30:00Z'), 1).toISOString()).toBe('2026-12-07T04:30:00.000Z');
  });
});

describe('settle windows (plan Global Constraints)', () => {
  it('has the exact windows by event kind', () => {
    expect(SETTLE_WINDOWS.rbi_mpc).toEqual({ tradingDays: 1 });
    expect(SETTLE_WINDOWS.fomc).toEqual({ tradingDays: 1 });
    expect(SETTLE_WINDOWS.budget).toEqual({ tradingDays: 1 });
    expect(SETTLE_WINDOWS.us_cpi).toEqual({ hours: 2 });
    expect(SETTLE_WINDOWS.india_cpi).toEqual({ hours: 2 });
    expect(SETTLE_WINDOWS.us_nfp).toEqual({ hours: 2 });
    expect(SETTLE_WINDOWS.eia_petroleum).toEqual({ hours: 2 });
    expect(SETTLE_WINDOWS.results).toEqual({ tradingDays: 1 });
    expect(THREAD_WINDOW_DAYS).toBe(21);
  });

  it('MPC → +1 trading day; NFP → +2 h; all-day results → next trading day 15:30 IST', () => {
    expect(settleEndOf(MPC_DEC)?.toISOString()).toBe('2026-12-07T04:30:00.000Z');
    expect(settleEndOf(NFP_DEC)?.toISOString()).toBe('2026-12-04T15:30:00.000Z');
    // results dated Thu 24 Dec (all day, IST midnight) → Fri 25 Dec holiday → Mon 28 Dec 15:30 IST
    const res = ev({ id: 'r1', kind: 'results', key: 'SBIN', scope: 'company', allDay: true, startsAt: new Date('2026-12-23T18:30:00Z') });
    expect(settleEndOf(res)?.toISOString()).toBe('2026-12-28T10:00:00.000Z');
  });

  it('a kind with no settle window is not linkable', () => {
    expect(settleEndOf(ev({ id: 'x', kind: 'board_meeting', startsAt: new Date('2026-12-04T04:30:00Z') }))).toBeNull();
  });
});

describe('eventKindOf', () => {
  it('reads the claim key EVENT segment first, then the title', () => {
    expect(eventKindOf({ claimKey: 'RBI|DEC-MPC|HIKE', kind: 'rates', title: 'x' })).toBe('rbi_mpc');
    expect(eventKindOf({ claimKey: 'FED|DEC-FOMC|CUT', kind: 'rates', title: 'x' })).toBe('fomc');
    expect(eventKindOf({ claimKey: 'US|CPI|HOT', kind: 'inflation', title: 'x' })).toBe('us_cpi');
    expect(eventKindOf({ claimKey: 'INDIA|CPI|COOL', kind: 'inflation', title: 'x' })).toBe('india_cpi');
    expect(eventKindOf({ claimKey: 'SBIN|Q3-RESULTS|BEAT', kind: 'results', title: 'x' })).toBe('results');
    expect(eventKindOf({ claimKey: 'RBI|RATE|HIKE', kind: 'rates', title: 'SBI Research sees RBI hike in December' })).toBe('rbi_mpc');
    expect(eventKindOf({ claimKey: 'RBI|LIQUIDITY|INFUSE', kind: 'regulatory', title: 'RBI to infuse liquidity via OMO' })).toBeNull();
  });
});

describe('linkEvent', () => {
  it('the SBI/RBI hike thread links to the MPC of Fri 4 Dec 10:00 IST, horizon = +1 trading day (Mon 7 Dec 10:00 IST)', () => {
    const link = linkEvent(thread(), EVENTS, { now: new Date('2026-11-29T09:40:00Z') });
    expect(link).not.toBeNull();
    expect(link!.eventId).toBe('ev-mpc-dec');
    expect(link!.horizonEnd.toISOString()).toBe('2026-12-07T04:30:00.000Z');
    expect(link!.eventKind).toBe('rbi_mpc');
  });

  it('a thread begun on 22 Oct still links to the December MPC (month hint), not the past October one', () => {
    const t = thread({ firstSeen: new Date('2026-10-22T06:00:00Z') });
    expect(linkEvent(t, EVENTS, { now: new Date('2026-11-29T09:40:00Z') })!.eventId).toBe('ev-mpc-dec');
  });

  it('an event already past its settle end is not linked; the next one is', () => {
    const link = linkEvent(thread({ claimKey: 'RBI|MPC|HIKE' }), EVENTS, { now: new Date('2026-12-07T05:00:00Z') });
    expect(link!.eventId).toBe('ev-mpc-feb');
  });

  it('an explicit eventKind from the claim wins over inference', () => {
    const link = linkEvent(thread({ claimKey: 'US|JOBS|STRONG', kind: 'global-cues', title: 'US jobs data' }), EVENTS, {
      now: new Date('2026-11-29T09:40:00Z'),
      eventKind: 'us_nfp',
    });
    expect(link!.eventId).toBe('ev-nfp');
    expect(link!.horizonEnd.toISOString()).toBe('2026-12-04T15:30:00.000Z');
  });

  it('results link only to the subject company', () => {
    const r1 = ev({ id: 'r-sbin', kind: 'results', key: 'SBIN', scope: 'company', allDay: true, startsAt: new Date('2026-12-09T18:30:00Z') });
    const r2 = ev({ id: 'r-tcs', kind: 'results', key: 'TCS', scope: 'company', allDay: true, startsAt: new Date('2026-12-08T18:30:00Z') });
    const t = thread({ claimKey: 'SBIN|Q3-RESULTS|BEAT', kind: 'results', title: 'SBI Q3 seen strong' });
    expect(linkEvent(t, [r2, r1], { now: new Date('2026-12-01T05:00:00Z') })!.eventId).toBe('r-sbin');
  });

  it('no inferable event kind, or no matching event → null', () => {
    expect(linkEvent(thread({ claimKey: 'RBI|LIQUIDITY|INFUSE', kind: 'regulatory', title: 'RBI liquidity infusion' }), EVENTS)).toBeNull();
    expect(linkEvent(thread(), [NFP_DEC])).toBeNull();
  });
});

describe('threadWindowEnd', () => {
  it('= linked event + settle, else first seen + 21 days', () => {
    const t = thread();
    expect(threadWindowEnd(t, { horizonEnd: new Date('2026-12-07T04:30:00Z') }).toISOString()).toBe('2026-12-07T04:30:00.000Z');
    expect(threadWindowEnd(t, null).toISOString()).toBe('2026-12-20T09:34:00.000Z');
  });
});
