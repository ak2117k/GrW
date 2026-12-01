import type { DeskPacket, InstrumentView, ManagerDecision, PositionView } from './desk.types';
import { validateDecision } from './decision-validate';

const inst = (underlying: string, ltp: number | null): InstrumentView => ({
  underlying, ltp, dayOpen: null, dayHigh: null, dayLow: null, vwap: null, trend15m: null, levels: [], chainWalls: null, missing: [],
});
const pos = (over: Partial<PositionView>): PositionView => ({
  trackerId: 't1', symbol: 'BSE25NOV2850CE', exchange: 'BFO', underlying: 'BSE', qty: 75, entry: 40, ltp: 45, pnl: 375, ageMin: 20,
  origin: 'manager', held: false, sentinel: null, managerStop: 2820, managerTargets: [2900], ...over,
});
const blk = <T>(value: T) => ({ status: 'present' as const, value, source: 'test' });
const packet = (positions: PositionView[] = [pos({})]): DeskPacket =>
  ({
    at: '2026-11-26T04:30:00.000Z',
    mode: 'shadow',
    positions: blk(positions),
    instruments: blk({ BSE: inst('BSE', 2860), NIFTY: inst('NIFTY', 24000) }),
  }) as unknown as DeskPacket;

const OPEN: ManagerDecision = {
  action: 'OPEN', underlying: 'BSE', side: 'BUY_CE', strikePolicy: 'ATM', expiryPolicy: 'NEAREST',
  entry: { type: 'NOW', validMin: 10 }, stop: { underlying: 2840 }, targets: { underlying: [2890] }, confidence: 'medium',
  reason: 'r', evidence: ['ltp 2860'],
};
const open = (o: Partial<Extract<ManagerDecision, { action: 'OPEN' }>>) => ({ ...OPEN, ...o }) as ManagerDecision;

describe('validateDecision', () => {
  it('a sound OPEN is valid (risk 20, reward 30 = 1.5)', () => {
    expect(validateDecision(OPEN, packet())).toEqual([]);
  });

  it('rejects a decision without evidence', () => {
    expect(validateDecision({ action: 'NO_ACTION', reason: 'r', evidence: [] }, packet())).toEqual([expect.stringMatching(/evidence/)]);
    expect(validateDecision(open({ evidence: [] }), packet()).join()).toMatch(/evidence/);
  });

  it('rejects reward below 1.2', () => {
    // risk 20, reward 20 = 1.0
    expect(validateDecision(open({ targets: { underlying: [2880] } }), packet()).join()).toMatch(/reward.*1\.2/);
    // ZONE: entry ref = mid 2850; risk 10, reward 11 = 1.1
    expect(validateDecision(open({ entry: { type: 'ZONE', low: 2845, high: 2855, validMin: 20 }, targets: { underlying: [2861] } }), packet()).join()).toMatch(/reward/);
    // BREAKOUT PE: ref = triggerBelow 2850; stop 2870 (risk 20), target 2810 (reward 40) — valid
    expect(validateDecision(open({ side: 'BUY_PE', entry: { type: 'BREAKOUT', triggerBelow: 2850, validMin: 20 }, stop: { underlying: 2870 }, targets: { underlying: [2810] } }), packet())).toEqual([]);
  });

  it('rejects stop on wrong side (and a target on the wrong side)', () => {
    expect(validateDecision(open({ stop: { underlying: 2870 } }), packet()).join()).toMatch(/stop.*wrong side/);
    expect(validateDecision(open({ side: 'BUY_PE', stop: { underlying: 2840 }, targets: { underlying: [2800] } }), packet()).join()).toMatch(/stop.*wrong side/);
    expect(validateDecision(open({ targets: { underlying: [2850] } }), packet()).join()).toMatch(/target.*wrong side/);
  });

  it('rejects OPEN on an underlying absent from the packet, without an entry price, or with a bad validMin', () => {
    expect(validateDecision(open({ underlying: 'DABUR' }), packet()).join()).toMatch(/DABUR.*not in packet\.instruments/);
    const p = packet();
    (p.instruments.value as Record<string, InstrumentView>).BSE.ltp = null;
    expect(validateDecision(OPEN, p).join()).toMatch(/entry reference/);
    expect(validateDecision(open({ entry: { type: 'BREAKOUT', triggerBelow: 2850, validMin: 20 } }), packet()).join()).toMatch(/entry reference/);
    expect(validateDecision(open({ entry: { type: 'NOW', validMin: 0 } }), packet()).join()).toMatch(/validMin/);
  });

  it('rejects TIGHTEN that loosens (CE: lower or equal; PE: higher or equal); a real tighten passes', () => {
    const t = (trackerId: string, underlyingStop: number): ManagerDecision => ({ action: 'TIGHTEN', trackerId, underlyingStop, reason: 'r', evidence: ['1'] });
    const p = packet([pos({}), pos({ trackerId: 't2', symbol: 'BSE25NOV2850PE', managerStop: 2900 })]);
    expect(validateDecision(t('t1', 2810), p).join()).toMatch(/loosen/);
    expect(validateDecision(t('t1', 2820), p).join()).toMatch(/loosen/);
    expect(validateDecision(t('t1', 2830), p)).toEqual([]);
    expect(validateDecision(t('t2', 2910), p).join()).toMatch(/loosen/);
    expect(validateDecision(t('t2', 2890), p)).toEqual([]);
  });

  it('rejects EXIT on a held position, and EXIT/BOOK/TIGHTEN on an unknown tracker', () => {
    const p = packet([pos({ held: true })]);
    expect(validateDecision({ action: 'EXIT', trackerId: 't1', reason: 'r', evidence: ['1'] }, p).join()).toMatch(/held/);
    expect(validateDecision({ action: 'BOOK', trackerId: 'nope', reason: 'r', evidence: ['1'] }, packet()).join()).toMatch(/not in packet\.positions/);
    expect(validateDecision({ action: 'EXIT', trackerId: 't1', reason: 'r', evidence: ['1'] }, packet())).toEqual([]);
  });

  it('rejects PAUSE minutes outside 1–390', () => {
    const pz = (minutes: number): ManagerDecision => ({ action: 'PAUSE_ENTRIES', scope: 'all', minutes, reason: 'r', evidence: ['1'] });
    expect(validateDecision(pz(0), packet()).join()).toMatch(/minutes/);
    expect(validateDecision(pz(391), packet()).join()).toMatch(/minutes/);
    expect(validateDecision(pz(30), packet())).toEqual([]);
  });

  it('BRIEF: an open tracker in the packet with 20–1500 chars is valid (no evidence needed); unknown / closed or bad length refused', () => {
    const b = (trackerId: string, text: string): ManagerDecision => ({ action: 'BRIEF', trackerId, text, reason: 'trade brief', evidence: [] });
    const ok = 'Plan: hold for 2900 above 2820 on 15m closes.';
    expect(validateDecision(b('t1', ok), packet())).toEqual([]);
    expect(validateDecision(b('t9', ok), packet()).join()).toMatch(/t9 not in packet.positions/);
    expect(validateDecision(b('t1', ok), packet([])).join()).toMatch(/not in packet.positions/); // closed: no longer listed
    expect(validateDecision(b('t1', 'too short'), packet()).join()).toMatch(/outside 20–1500/);
    expect(validateDecision(b('t1', 'x'.repeat(1501)), packet()).join()).toMatch(/outside 20–1500/);
  });
});

describe('validateDecision DISPATCH_PLAN (Supreme M1, Task 10)', () => {
  type Dispatch = Extract<ManagerDecision, { action: 'DISPATCH_PLAN' }>;
  const D: Dispatch = {
    action: 'DISPATCH_PLAN', underlying: 'LUPIN', direction: 'LONG', setup: 'RANGE', entry: { low: 1940, high: 1942 },
    stop: { underlying: 1936 }, targets: { underlying: [1984] }, waitFor: null, standAsideIf: null, maxReentries: 2, validMin: 240,
    note: 'range floor', reason: 'r', evidence: ['LUPIN ltp 1941'],
  };
  const d = (o: Partial<Dispatch>) => ({ ...D, ...o }) as ManagerDecision;
  const plansPacket = (withPlans = true): DeskPacket => {
    const p = packet();
    (p.instruments.value as Record<string, InstrumentView>).LUPIN = inst('LUPIN', 1941);
    if (withPlans)
      p.plans = blk({
        plans: [{ id: 'p1', underlying: 'LUPIN', direction: 'LONG', setup: 'RANGE', status: 'WATCHING', mode: 'shadow', trackerId: null, currentSl: 1936, currentTargets: [1984], lotsOpen: 0, reEntriesUsed: 0, waitFor: null, standAside: null, lastDecision: null }],
        reports: [],
      }) as DeskPacket['plans'];
    return p;
  };

  it('a sound LONG range plan is valid (mid 1941, risk 5, reward 43); a SHORT one too; no entry measures from the LTP', () => {
    expect(validateDecision(D, plansPacket())).toEqual([]);
    expect(validateDecision(d({ direction: 'SHORT', entry: null, stop: { underlying: 1950 }, targets: { underlying: [1920] } }), plansPacket())).toEqual([]);
    expect(validateDecision(d({ entry: null, stop: { underlying: 1930 }, targets: { underlying: [1960] } }), plansPacket())).toEqual([]);
  });

  it('validate LONG with stop above LTP → problem (and SHORT with stop below LTP)', () => {
    expect(validateDecision(d({ stop: { underlying: 1945 } }), plansPacket()).join()).toMatch(/stop 1945.*LTP 1941/);
    expect(validateDecision(d({ direction: 'SHORT', entry: null, stop: { underlying: 1938 }, targets: { underlying: [1900] } }), plansPacket()).join()).toMatch(/stop 1938.*LTP 1941/);
    const p = plansPacket();
    (p.instruments.value as Record<string, InstrumentView>).LUPIN.ltp = null;
    expect(validateDecision(D, p).join()).toMatch(/no LTP for LUPIN/);
  });

  it('reward:risk 1.0 → problem', () => {
    // mid 1941, stop 1936 (risk 5), target 1946 (reward 5) = 1.0
    expect(validateDecision(d({ targets: { underlying: [1946] } }), plansPacket()).join()).toMatch(/reward 5 < 1\.2 × risk 5/);
    expect(validateDecision(d({ targets: { underlying: [1930] } }), plansPacket()).join()).toMatch(/first target 1930 on the wrong side/);
  });

  it('maxReentries 5 → problem (0..4); validMin outside 15..390 → problem', () => {
    expect(validateDecision(d({ maxReentries: 5 }), plansPacket()).join()).toMatch(/maxReentries 5/);
    expect(validateDecision(d({ maxReentries: -1 }), plansPacket()).join()).toMatch(/maxReentries/);
    expect(validateDecision(d({ maxReentries: 1.5 }), plansPacket()).join()).toMatch(/maxReentries/);
    expect(validateDecision(d({ maxReentries: 0 }), plansPacket())).toEqual([]);
    expect(validateDecision(d({ maxReentries: 4 }), plansPacket())).toEqual([]);
    expect(validateDecision(d({ validMin: 10 }), plansPacket()).join()).toMatch(/validMin 10/);
    expect(validateDecision(d({ validMin: 391 }), plansPacket()).join()).toMatch(/validMin 391/);
    expect(validateDecision(d({ validMin: 15 }), plansPacket())).toEqual([]);
    expect(validateDecision(d({ validMin: 390 }), plansPacket())).toEqual([]);
  });

  it('unknown planId → problem (also when the packet has no plans block); a known one passes; trackerId must be an open position', () => {
    expect(validateDecision(d({ planId: 'p9' }), plansPacket()).join()).toMatch(/plan p9 not in packet\.plans/);
    expect(validateDecision(d({ planId: 'p1' }), plansPacket(false)).join()).toMatch(/plan p1 not in packet\.plans/);
    expect(validateDecision(d({ planId: 'p1' }), plansPacket())).toEqual([]);
    expect(validateDecision(d({ trackerId: 't9' }), plansPacket()).join()).toMatch(/tracker t9 not in packet\.positions/);
    const withLupin = plansPacket();
    withLupin.positions = blk([pos({ trackerId: 'tl', symbol: 'LUPIN25DEC1940CE', exchange: 'NFO', underlying: 'LUPIN' })]);
    expect(validateDecision(d({ trackerId: 'tl' }), withLupin)).toEqual([]);
  });

  it('waitFor / standAsideIf must parse; underlying must be in the packet; entry low <= high; evidence required', () => {
    expect(validateDecision(d({ waitFor: { kind: 'CLOSE_ABOVE', level: 1942, closes: 3 } as never }), plansPacket()).join()).toMatch(/waitFor.*BAD_CLOSES/);
    expect(validateDecision(d({ standAsideIf: { kind: 'CLOSE_BELOW', level: 1932, closes: 1, timeframe: '1m' } as never }), plansPacket()).join()).toMatch(/standAsideIf.*NO_TIMEFRAME_FIELD/);
    expect(validateDecision(d({ waitFor: { kind: 'RETEST_HOLD', side: 'ABOVE', level: 1940, withinBars: 4 } }), plansPacket())).toEqual([]);
    expect(validateDecision(d({ underlying: 'DABUR' }), plansPacket()).join()).toMatch(/DABUR.*not in packet\.instruments/);
    expect(validateDecision(d({ entry: { low: 1942, high: 1940 } }), plansPacket()).join()).toMatch(/entry low 1942 > high 1940/);
    expect(validateDecision(d({ evidence: [] }), plansPacket()).join()).toMatch(/evidence/);
  });

  it('TRADE_PLANS off (no plans block) or the block unavailable: any DISPATCH_PLAN is a problem', () => {
    expect(validateDecision(D, plansPacket(false)).join()).toMatch(/plans are off or unavailable \(packet\.plans absent\)/);
    const p = plansPacket();
    p.plans = { status: 'unavailable', reason: 'db down', source: 'test' };
    expect(validateDecision(D, p).join()).toMatch(/packet\.plans unavailable/);
  });

  it('trackerId: a held position (owner HOLD list) is refused', () => {
    const p = plansPacket();
    p.positions = blk([pos({ trackerId: 'tl', symbol: 'LUPIN25DEC1940CE', exchange: 'NFO', underlying: 'LUPIN', held: true })]);
    expect(validateDecision(d({ trackerId: 'tl' }), p).join()).toMatch(/tracker tl is on the owner's HOLD list/);
  });

  it('trackerId: a position on another underlying is refused', () => {
    // t1 in the default packet is a BSE position
    expect(validateDecision(d({ trackerId: 't1' }), plansPacket()).join()).toMatch(/tracker t1 is on BSE, not LUPIN/);
  });

  it('trackerId: a position in the other direction is refused (bought PE = SHORT, bought CE = LONG)', () => {
    const p = plansPacket();
    p.positions = blk([
      pos({ trackerId: 'pe', symbol: 'LUPIN25DEC1940PE', exchange: 'NFO', underlying: 'LUPIN' }),
      pos({ trackerId: 'ce', symbol: 'LUPIN25DEC1940CE', exchange: 'NFO', underlying: 'LUPIN' }),
    ]);
    expect(validateDecision(d({ trackerId: 'pe' }), p).join()).toMatch(/tracker pe is SHORT, not LONG/);
    expect(validateDecision(d({ trackerId: 'ce' }), p)).toEqual([]);
  });

  it('every target beyond the entry and in order away from it', () => {
    expect(validateDecision(d({ targets: { underlying: [1984, 2010] } }), plansPacket())).toEqual([]);
    expect(validateDecision(d({ targets: { underlying: [1984, 1960] } }), plansPacket()).join()).toMatch(/targets.*nearest first/);
    expect(validateDecision(d({ targets: { underlying: [1984, 1930] } }), plansPacket()).join()).toMatch(/target 1930 on the wrong side/);
    expect(validateDecision(d({ direction: 'SHORT', entry: null, stop: { underlying: 1950 }, targets: { underlying: [1920, 1900] } }), plansPacket())).toEqual([]);
    expect(validateDecision(d({ direction: 'SHORT', entry: null, stop: { underlying: 1950 }, targets: { underlying: [1920, 1925] } }), plansPacket()).join()).toMatch(/nearest first/);
  });

  it('the plan named by planId must be on the same underlying', () => {
    const p = plansPacket();
    (p.instruments.value as Record<string, InstrumentView>).CIPLA = inst('CIPLA', 1500);
    expect(validateDecision(d({ planId: 'p1', underlying: 'CIPLA', entry: null, stop: { underlying: 1490 }, targets: { underlying: [1520] } }), p).join()).toMatch(/plan p1 is on LUPIN/);
  });
});
