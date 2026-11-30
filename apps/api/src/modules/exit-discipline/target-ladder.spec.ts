import { parseExitDisciplineConfig } from './config';
import { decideExit } from './decision';
import { evaluateExitGate, type GateFacts } from './gate';
import { readPacketFacts } from './packet-facts';
import { defaultLadderStop, ladderReading, ladderTargets, parseLadderMode, parseProfitLockConfig, profitLockMinMove, profitLockStop, type LadderInput } from './target-ladder';

const L = (over: Partial<LadderInput>): LadderInput => ({
  side: 'LONG', entry: 100, targets: [120, 140, 160], best: 100, ltp: 100, nContract: null, trailN: 2, prevStop: null, ...over,
});

describe('target ladder (real positions, same rules as paper)', () => {
  it('orders the targets nearest first and drops wrong-side ones', () => {
    expect(ladderTargets('LONG', 100, [140, 90, 120, 120])).toEqual([120, 140]);
    expect(ladderTargets('SHORT', 100, [60, 80, 110])).toEqual([80, 60]);
    expect(ladderTargets('LONG', 100, null)).toEqual([]);
  });

  it('before T1: no stop of its own, no exit', () => {
    expect(ladderReading(L({ best: 119, ltp: 110 }))).toMatchObject({ stage: 0, stop: null, trip: null });
  });

  it('T1 → stop to the entry; T2 → stop to T1; the last target → exit', () => {
    expect(ladderReading(L({ best: 121, ltp: 118 }))).toMatchObject({ stage: 1, stop: 100, trip: null });
    expect(ladderReading(L({ best: 145, ltp: 141 }))).toMatchObject({ stage: 2, stop: 120, trip: null });
    expect(ladderReading(L({ best: 160, ltp: 150 }))).toMatchObject({ stage: 3, lastHit: true, trip: 'TARGET' });
  });

  it('the moved stop exits once crossed (TARGET_TRAIL) — the best price is remembered, so a pullback does not undo the stage', () => {
    expect(ladderReading(L({ best: 125, ltp: 99.5 }))).toMatchObject({ stage: 1, stop: 100, trip: 'TARGET_TRAIL' });
    expect(ladderReading(L({ best: 141, ltp: 119 }))).toMatchObject({ stage: 2, stop: 120, trip: 'TARGET_TRAIL' });
  });

  it('never loosens: a stop already tighter (memory / the last packet) is kept', () => {
    expect(ladderReading(L({ best: 121, ltp: 125, prevStop: 120 }))).toMatchObject({ stop: 120 });
    // An unknown best (the LTP stands in) cannot drop a stop already reached.
    expect(ladderReading(L({ best: null, ltp: 110, prevStop: 100 }))).toMatchObject({ stage: 0, stop: 100, trip: null });
  });

  it('one target: reaching it does not exit — the noise trail takes over, floored at the entry', () => {
    const one = { targets: [120], nContract: 3, trailN: 2 };
    expect(ladderReading(L({ ...one, best: 121, ltp: 120 }))).toMatchObject({ stage: 1, trailing: true, stop: 115, trip: null, lastHit: false });
    expect(ladderReading(L({ ...one, best: 103, ltp: 103 }))).toMatchObject({ stage: 0, stop: null });
    // Trail ratchets with the best; the floor is the entry.
    expect(ladderReading(L({ ...one, best: 150, ltp: 146, prevStop: 115 }))).toMatchObject({ stop: 144, trip: null });
    expect(ladderReading(L({ ...one, best: 150, ltp: 143.9, prevStop: 144 }))).toMatchObject({ stop: 144, trip: 'TARGET_TRAIL' });
    // N unknown: the trail sits at the entry.
    expect(ladderReading(L({ targets: [120], best: 130, ltp: 125, nContract: null }))).toMatchObject({ stop: 100 });
  });

  it('shorts mirror it', () => {
    const s = { side: 'SHORT' as const, entry: 200, targets: [180, 160] };
    expect(ladderReading(L({ ...s, best: 179, ltp: 185 }))).toMatchObject({ stage: 1, stop: 200, trip: null });
    expect(ladderReading(L({ ...s, best: 179, ltp: 200 }))).toMatchObject({ trip: 'TARGET_TRAIL' });
    expect(ladderReading(L({ ...s, best: 160, ltp: 170 }))).toMatchObject({ trip: 'TARGET', lastHit: true });
  });

  it('the default R for an unknown stop: 1× daily ATR ≈ N × √375, a long capped at half the entry', () => {
    expect(defaultLadderStop('LONG', 100, 1)).toBeCloseTo(100 - Math.sqrt(375), 2);
    expect(defaultLadderStop('LONG', 30, 3)).toBe(15);
    expect(defaultLadderStop('SHORT', 100, 1)).toBeCloseTo(100 + Math.sqrt(375), 2);
    expect(defaultLadderStop('LONG', 100, null)).toBeNull();
  });

  it('TARGET_LADDER mode: on by default; observe / off', () => {
    expect(parseLadderMode(undefined)).toBe('on');
    expect(parseLadderMode('observe')).toBe('observe');
    expect(parseLadderMode('OFF')).toBe('off');
  });
});

describe('exit gate: TARGET_LADDER clause', () => {
  const CFG = parseExitDisciplineConfig({});
  const BASE: GateFacts = {
    exposure: 'BULLISH', positionSide: 'LONG', ltpNow: 119, underlying: 9003, invalidation: 8932,
    holdRef: { id: 'vh', underlying: 8998, support: 8946, resistance: 9020, at: '2026-10-14T10:50:00.000Z' },
    vwap: 9000, nContract: 4.5, nUnderlying: 3.1, floor: { price: 100, armed: false, basis: 'noise' },
    netPnlNow: 1500, maxLossPerTrade: 2000, minutesToClose: 200, productType: 'INTRADAY', isExpiryDay: false, dailyLossLatched: false,
  };
  const at = (r: ReturnType<typeof evaluateExitGate>) => r.clauses.find((c) => c.id === 'TARGET_LADDER');

  it('absent without an enforced ladder (every other packet reads exactly as before)', () => {
    const r = evaluateExitGate(BASE, CFG);
    expect(at(r)).toBeUndefined();
    expect(r).toMatchObject({ justified: false, ladder: false });
  });

  it('a crossed stop needs BOTH reads beyond it; the last target needs none', () => {
    const crossed = evaluateExitGate({ ...BASE, ltpNow: 119.5, ladder: { stop: 120, stage: 2, lastHit: false, packetLtp: 119.8 } }, CFG);
    expect(crossed).toMatchObject({ justified: true, justification: 'TARGET_LADDER', ladder: true });
    const recovered = evaluateExitGate({ ...BASE, ltpNow: 122, ladder: { stop: 120, stage: 2, lastHit: false, packetLtp: 119.8 } }, CFG);
    expect(at(recovered)?.pass).toBe(false);
    expect(recovered.justified).toBe(false);
    const last = evaluateExitGate({ ...BASE, ltpNow: 150, ladder: { stop: 140, stage: 3, lastHit: true, packetLtp: 160 } }, CFG);
    expect(last.justification).toBe('TARGET_LADDER');
  });

  it('skips persistence (the cycle confirmed it), not the opening guard', () => {
    const facts: GateFacts = { ...BASE, ltpNow: 119.5, ladder: { stop: 120, stage: 2, lastHit: false, packetLtp: 119.8 } };
    const cur = { id: 'v1', createdAt: new Date('2026-11-04T06:00:00Z') };
    const now = new Date('2026-11-04T06:00:10Z');
    expect(decideExit({ facts, current: cur, history: [], cfg: CFG, now })).toMatchObject({ outcome: 'PASS', justification: 'TARGET_LADDER' });
    expect(decideExit({ facts: { ...facts, minutesSinceOpen: 2 }, current: cur, history: [], cfg: CFG, now }).outcome).toBe('AWAITING_CONFIRMATION');
  });

  it('packet facts read money.ladder', () => {
    const packet = {
      position: { symbol: 'NIFTY04NOV2625000CE', side: 'LONG', qty: 75, entryPrice: 100, ltp: 119 },
      money: { netPnl: 1400, charges: 40, greenFloorPrice: null, greenFloorArmed: false, ladder: { v: 1, stop: 120, stage: 2, lastHit: false, enforced: true } },
    };
    const f = readPacketFacts(packet);
    expect('unreadable' in f ? null : f.ladder).toEqual({ stop: 120, stage: 2, lastHit: false, enforced: true });
  });
});

describe('profit lock (owner 2026-11-12)', () => {
  // The CRUDE 8250 PE: entry 291.4, 100 qty, targets 300/350/400, best 302 (+₹1,060), sold at 290.1.
  const crude = { side: 'LONG' as const, entry: 291.4, targets: [300, 350, 400], nContract: null, trailN: 2 };
  const lock = { armRupees: 750, keep: 0.5, rupeesPerPoint: 100 };

  it('arms at ₹750 open and keeps half the best profit, tighter than the entry-after-T1 stop', () => {
    const r = ladderReading({ ...crude, best: 302, ltp: 301, prevStop: null, lock });
    expect(r.stage).toBe(1);
    expect(r.stop).toBe(296.7);
    expect(r.trip).toBeNull();
    expect(r.detail).toContain('profit lock');
  });

  it('the CRUDE replay: the slide back through 296.7 exits green instead of at the entry', () => {
    const r = ladderReading({ ...crude, best: 302, ltp: 296.5, prevStop: 291.4, lock });
    expect(r).toMatchObject({ stop: 296.7, trip: 'TARGET_TRAIL' });
  });

  it('works before T1 too, and not before ₹750 is open', () => {
    expect(ladderReading({ ...crude, best: 298, ltp: 297, prevStop: null, lock })).toMatchObject({ stage: 0, stop: null }); // +₹660
    expect(ladderReading({ ...crude, best: 299.4, ltp: 299, prevStop: null, lock })).toMatchObject({ stage: 0, stop: 295.4, trip: null }); // +₹800
  });

  it('never loosens a tighter ladder stop, and a SHORT locks below the entry', () => {
    expect(ladderReading({ ...L({ best: 145, ltp: 144, prevStop: 120 }), lock: { armRupees: 750, keep: 0.5, rupeesPerPoint: 20 } }).stop).toBe(122.5);
    expect(profitLockStop('SHORT', 100, 80, { armRupees: 100, keep: 0.5, rupeesPerPoint: 10 })).toBe(90);
    expect(profitLockStop('LONG', 100, 100, lock)).toBeNull();
  });

  it('config: defaults 750 / 50%, 0 switches it off, a typo keeps the default', () => {
    expect(parseProfitLockConfig({})).toEqual({ armRupees: 750, keep: 0.5 });
    expect(parseProfitLockConfig({ PROFIT_LOCK_ARM_RUPEES: '0' })).toBeNull();
    expect(parseProfitLockConfig({ PROFIT_LOCK_ARM_RUPEES: 'abc', PROFIT_LOCK_KEEP_PCT: '200' })).toEqual({ armRupees: 750, keep: 0.5 });
  });
});

describe('profit lock minimum move (prod 2026-11-12, IDEA 15 CE × 71,475)', () => {
  it('a one-tick ₹1,429 gain on a penny option does not arm the lock', () => {
    const lock = { armRupees: 750, keep: 0.5, rupeesPerPoint: 71475, minMove: profitLockMinMove(0.09, null) };
    expect(lock.minMove).toBe(0.05);
    expect(profitLockStop('LONG', 0.09, 0.11, lock)).toBeNull();
    expect(profitLockStop('LONG', 0.09, 0.14, lock)).toBe(0.12);
  });

  it('the CRUDE case still arms: 10.6 pts ≥ max(2N, 3% of 291.4 = 8.74, 5 ticks)', () => {
    expect(profitLockMinMove(291.4, 2)).toBe(8.74);
    expect(profitLockStop('LONG', 291.4, 302, { armRupees: 750, keep: 0.5, rupeesPerPoint: 100, minMove: 8.74 })).toBe(296.7);
    expect(profitLockMinMove(291.4, 6)).toBe(12);
  });
});

describe('FLOOR_CONFIRM_BASIS=n15: the profit-lock trip needs the underlying to confirm (M0 F8, 2026-11-30 NIFTY 25950CE)', () => {
  // Expiry eve: entry 71.5, best 88.9 with NIFTY 25857, 75 qty → +₹1,305 open, the lock stop keeps half at 80.2.
  // 09:45 the premium printed 76.95 (decay) while NIFTY was a fraction of its 15-minute noise unit off its best.
  const LOCK = { armRupees: 750, keep: 0.5, rupeesPerPoint: 75 };
  const N15 = 40;
  const CE = (over: Partial<LadderInput>): LadderInput =>
    L({ entry: 71.5, targets: [95, 110], best: 88.9, ltp: 76.95, lock: LOCK, ...over });
  const confirm = (underlying: number) => ({ exposure: 'BULLISH' as const, underlying, bestUnderlying: 25857, nUnderlying: N15, confirmN: 1, unit: 'N15' });

  it('without a confirm (today, basis 1m) the premium alone crosses the lock: TARGET_TRAIL', () => {
    expect(ladderReading(CE({}))).toMatchObject({ stop: 80.2, trip: 'TARGET_TRAIL' });
  });

  it('lock broken on the premium with the underlying 0.3 N15 against: no trip, held as noise', () => {
    const r = ladderReading(CE({ confirm: confirm(25845) }));
    expect(r).toMatchObject({ stop: 80.2, trip: null, noiseHeld: true });
    expect(r.detail).toMatch(/profit lock .*held.*0\.3 N15/);
  });

  it('the underlying 1.2 N15 against confirms it: TARGET_TRAIL', () => {
    const r = ladderReading(CE({ confirm: confirm(25809) }));
    expect(r).toMatchObject({ stop: 80.2, trip: 'TARGET_TRAIL' });
    expect(r.noiseHeld).toBeUndefined();
  });

  it('a lock stop carried from memory (prevStop) is confirmed the same way', () => {
    expect(ladderReading(CE({ lock: null, prevStop: 80.2, confirm: confirm(25845) }))).toMatchObject({ stop: 80.2, trip: null, noiseHeld: true });
  });

  it('a TARGET-stage stop crossed is never held: the ladder itself is not the premium-decay rule', () => {
    // T1 80 reached (best 88.9): the stage stop is the entry 71.5; the premium went through it.
    expect(ladderReading(CE({ targets: [80, 120], ltp: 70, confirm: confirm(25845) }))).toMatchObject({ trip: 'TARGET_TRAIL' });
    // The last target still exits.
    expect(ladderReading(CE({ targets: [80, 85], confirm: confirm(25845) }))).toMatchObject({ trip: 'TARGET' });
  });

  it('an unmeasurable underlying (no N15 / no best point / confirmN 0) keeps the premium-only trip', () => {
    expect(ladderReading(CE({ confirm: { ...confirm(25845), nUnderlying: null } })).trip).toBe('TARGET_TRAIL');
    expect(ladderReading(CE({ confirm: { ...confirm(25845), bestUnderlying: null } })).trip).toBe('TARGET_TRAIL');
    expect(ladderReading(CE({ confirm: { ...confirm(25845), confirmN: 0 } })).trip).toBe('TARGET_TRAIL');
  });
});
