import type { StoredMarketEvent } from '../../news-events/types';
import type { NewsThreadRow } from '../domain/news-engine.types';
import { settleEndOf as sharedSettleEnd } from '../domain/settle';
import { eventKindOf, isTradingDayIst, LINKABLE_EVENT_KINDS, linkEvent, settleEndOf, THREAD_WINDOW_DAYS, threadWindowEnd } from './event-link';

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
    expect(isTradingDayIst('2026-12-25')).toBe(false); // Christmas
    expect(isTradingDayIst('2026-11-24')).toBe(false); // Guru Nanak
  });
});

describe('settle windows (shared domain/settle.ts rule)', () => {
  it('MPC Fri 10:00 IST → close of the next session: Mon 7 Dec 15:30 IST', () => {
    expect(settleEndOf(MPC_DEC)?.toISOString()).toBe('2026-12-07T10:00:00.000Z');
  });

  it('india_cpi released 16:00 IST (after the close) → next NSE session close, not +2 h at 18:00', () => {
    const cpi = ev({ id: 'cpi', kind: 'india_cpi', startsAt: new Date('2026-12-11T10:30:00Z') }); // Fri 16:00 IST
    expect(settleEndOf(cpi)?.toISOString()).toBe('2026-12-14T10:00:00.000Z'); // Mon 15:30 IST
  });

  it('FOMC 00:30 IST on a Thursday NSE holiday (Ram Navami 26 Mar) → Fri 27 Mar close', () => {
    const fomc = ev({ id: 'fomc', kind: 'fomc', key: 'US', startsAt: new Date('2026-03-25T19:00:00Z') }); // Thu 26 Mar 00:30 IST
    expect(settleEndOf(fomc)?.toISOString()).toBe('2026-03-27T10:00:00.000Z');
  });

  it("final fix M1: an all-day row (results, stamped IST midnight) settles at the close of the session AFTER its day", () => {
    // Thu 10 Dec 00:00 IST, all day → Fri 11 Dec 15:30 IST (not Thu 10 Dec 15:30)
    const r = ev({ id: 'r-sbin', kind: 'results', key: 'SBIN', scope: 'company', allDay: true, startsAt: new Date('2026-12-09T18:30:00Z') });
    expect(settleEndOf(r)?.toISOString()).toBe('2026-12-11T10:00:00.000Z');
    expect(settleEndOf({ ...r, allDay: false })?.toISOString()).toBe('2026-12-10T10:00:00.000Z');
    const t = thread({ claimKey: 'SBIN|Q3-RESULTS|BEAT', kind: 'results', title: 'SBI Q3 seen strong' });
    expect(linkEvent(t, [r], { now: new Date('2026-12-01T05:00:00Z') })!.horizonEnd.toISOString()).toBe('2026-12-11T10:00:00.000Z');
  });

  it("final fix M1: settles on the exchange the threader / grader use — a commodity-supply thread on the MCX calendar", () => {
    const fomc = ev({ id: 'fomc-dec', kind: 'fomc', key: 'US', startsAt: new Date('2026-12-16T19:00:00Z') }); // Thu 17 Dec 00:30 IST
    const nse = sharedSettleEnd('fomc', fomc.startsAt, undefined, 'NSE');
    const mcx = sharedSettleEnd('fomc', fomc.startsAt, undefined, 'MCX');
    expect(mcx.getTime()).not.toBe(nse.getTime());
    expect(settleEndOf(fomc)?.toISOString()).toBe(nse.toISOString());
    expect(settleEndOf(fomc, 'rates')?.toISOString()).toBe(nse.toISOString());
    expect(settleEndOf(fomc, 'commodity-supply')?.toISOString()).toBe(mcx.toISOString());
    const crude = thread({ claimKey: 'CRUDE|DEC-FOMC|CUT', kind: 'commodity-supply', title: 'Crude rallies on Fed cut hopes' });
    expect(linkEvent(crude, [fomc], { now: new Date('2026-12-10T05:00:00Z'), eventKind: 'fomc' })!.horizonEnd.toISOString()).toBe(mcx.toISOString());
  });

  it('a kind with no settle window is not linkable', () => {
    expect(LINKABLE_EVENT_KINDS.has('board_meeting')).toBe(false);
    expect(settleEndOf(ev({ id: 'x', kind: 'board_meeting', startsAt: new Date('2026-12-04T04:30:00Z') }))).toBeNull();
    expect(THREAD_WINDOW_DAYS).toBe(21);
  });
});

describe('eventKindOf', () => {
  it('reads the canonical EVENT segment, then tokens, then the title', () => {
    expect(eventKindOf({ claimKey: 'RBI|RBI_MPC-2026-12-04|HIKE', kind: 'rates', title: 'x' })).toBe('rbi_mpc');
    expect(eventKindOf({ claimKey: 'RBI|DEC-MPC|HIKE', kind: 'rates', title: 'x' })).toBe('rbi_mpc');
    expect(eventKindOf({ claimKey: 'FED|DEC-FOMC|CUT', kind: 'rates', title: 'x' })).toBe('fomc');
    expect(eventKindOf({ claimKey: 'US|CPI|HOT', kind: 'inflation', title: 'x' })).toBe('us_cpi');
    expect(eventKindOf({ claimKey: 'INDIA|CPI|COOL', kind: 'inflation', title: 'x' })).toBe('india_cpi');
    expect(eventKindOf({ claimKey: 'SBIN|Q3-RESULTS|BEAT', kind: 'results', title: 'x' })).toBe('results');
    expect(eventKindOf({ claimKey: 'RBI|RATE|HIKE', kind: 'rates', title: 'SBI Research sees RBI hike in December' })).toBe('rbi_mpc');
    expect(eventKindOf({ claimKey: 'RBI|LIQUIDITY|INFUSE', kind: 'regulatory', title: 'RBI to infuse liquidity via OMO' })).toBeNull();
  });

  it('"repo" alone does not link to the MPC (needs rate / policy context)', () => {
    expect(eventKindOf({ claimKey: 'RBI|REPO|INJECT', kind: 'rates', title: 'RBI injects funds via VRR repo window' })).toBeNull();
    expect(eventKindOf({ claimKey: 'RBI|REPO|HIKE', kind: 'rates', title: 'RBI seen raising repo' })).toBe('rbi_mpc');
  });
});

describe('linkEvent', () => {
  it('the SBI/RBI hike thread links to the MPC of Fri 4 Dec 10:00 IST, horizon = next session close (Mon 7 Dec 15:30 IST)', () => {
    const link = linkEvent(thread(), EVENTS, { now: new Date('2026-11-29T09:40:00Z') });
    expect(link).toMatchObject({ eventId: 'ev-mpc-dec', eventKind: 'rbi_mpc' });
    expect(link!.horizonEnd.toISOString()).toBe('2026-12-07T10:00:00.000Z');
  });

  it('a thread begun on 22 Oct still links to the December MPC (month hint), not the past October one', () => {
    const t = thread({ firstSeen: new Date('2026-10-22T06:00:00Z') });
    expect(linkEvent(t, EVENTS, { now: new Date('2026-11-29T09:40:00Z') })!.eventId).toBe('ev-mpc-dec');
  });

  it('the canonical key date picks that exact event', () => {
    expect(linkEvent(thread({ claimKey: 'RBI|RBI_MPC-2027-02-05|HIKE' }), EVENTS, { now: new Date('2026-11-29T09:40:00Z') })!.eventId).toBe('ev-mpc-feb');
  });

  it('sticky: a linked thread keeps its event after settle — never re-linked to the next meeting', () => {
    const linked = thread({ claimKey: 'RBI|MPC|HIKE', eventId: 'ev-mpc-dec', horizonEnd: new Date('2026-12-07T10:00:00Z') });
    const link = linkEvent(linked, EVENTS, { now: new Date('2026-12-08T05:00:00Z') });
    expect(link).toMatchObject({ eventId: 'ev-mpc-dec', horizonEnd: new Date('2026-12-07T10:00:00Z') });
    expect(threadWindowEnd(linked, link).toISOString()).toBe('2026-12-07T10:00:00.000Z');
  });

  it('an unlinked thread with no month hint skips an event already past settle and takes the next one', () => {
    expect(linkEvent(thread({ claimKey: 'RBI|MPC|HIKE' }), EVENTS, { now: new Date('2026-12-08T05:00:00Z') })!.eventId).toBe('ev-mpc-feb');
  });

  it("the claim's eventKind wins over inference", () => {
    const link = linkEvent(thread({ claimKey: 'US|JOBS|STRONG', kind: 'global-cues', title: 'US jobs data' }), EVENTS, {
      now: new Date('2026-11-29T09:40:00Z'),
      eventKind: 'us_nfp',
    });
    expect(link!.eventId).toBe('ev-nfp');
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
  it('= linked event + settle, else stored horizonEnd, else last seen + 21 days (same as the threader)', () => {
    const t = thread({ lastSeen: new Date('2026-11-29T09:34:00Z') });
    expect(threadWindowEnd(t, { horizonEnd: new Date('2026-12-07T10:00:00Z') }).toISOString()).toBe('2026-12-07T10:00:00.000Z');
    expect(threadWindowEnd({ ...t, horizonEnd: new Date('2026-12-01T00:00:00Z') }, null).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(threadWindowEnd(t, null).toISOString()).toBe('2026-12-20T09:34:00.000Z');
  });
});
