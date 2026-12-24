import { type SwingTrade, type Bar, closeAll, type ExitRule, finished, onSignal, openTrade, OWNER_RULE, profit, restateTrade, step } from './trade';

let n = 0;
const day = () => `d${String(++n).padStart(4, '0')}`;
const bar = (o: number, h: number, l: number, c: number, more: Partial<Bar> = {}): Bar => ({ d: day(), o, h, l, c, eod: true, ...more });
const at = (p: number) => bar(p, p, p, p);
const start = () => openTrade('ABC', day(), 100, OWNER_RULE);
const run = (t: SwingTrade, ...bars: Bar[]) => bars.flatMap((b) => step(t, b)).map((e) => e.type);
/** Touched +10%, fell back, Rs 1 lakh out. */
const booked = () => {
  const t = start();
  run(t, bar(100, 111, 100, 111), bar(111, 111, 109, 109));
  return t;
};

describe('losing side', () => {
  it('loses 20% and charges at the stop', () => {
    const t = start();
    expect(run(t, bar(95, 95, 79, 85))).toEqual(['SOLD']);
    expect(profit(t)).toBeCloseTo(-20_300);
    expect(finished(t)).toBe(true);
  });
  it('sells at the open, not the stop, when it gaps below', () => {
    const t = start();
    run(t, at(70));
    expect(profit(t)).toBeCloseTo(-30_300);
  });
  it('takes the stop first when one bar touches both the stop and the target', () => {
    const t = start();
    run(t, bar(100, 500, 79, 300));
    expect(t.legs[0].why).toBe('STOP');
  });
  it('cannot sell while locked at the lower limit, and sells at the next real price', () => {
    const t = start();
    expect(run(t, { ...at(80), locked: true }, { ...at(64), locked: true })).toEqual([]);
    expect(t.phase).toBe('HOLD');
    expect(run(t, bar(60, 62, 58, 61))).toEqual(['SOLD']);
    expect(t.legs[0].sell).toBe(60);
  });
  it('never buys the same stock back after a losing stop', () => {
    const t = start();
    run(t, at(79), at(120), at(130));
    expect(t.legs).toHaveLength(1);
  });
});

describe('winning side', () => {
  it('does not lock at +9.9%', () => {
    const t = start();
    run(t, bar(100, 109.9, 100, 109));
    expect(t.stop).toBe(80);
  });
  it('locks at +10%, books it, and leaves the profit in', () => {
    const t = booked();
    expect(t.phase).toBe('WAIT');
    expect(t.kept?.size).toBeCloseTo(9_700);
    expect(finished(t)).toBe(false);
  });
  it('books less than +10% on a gap through the lock, and keeps nothing in after a gap into a loss', () => {
    const small = start();
    run(small, bar(100, 112, 100, 112), at(108));
    expect(small.legs[0].gain).toBeCloseTo(7_700);
    const loss = start();
    run(loss, bar(100, 112, 100, 112), at(95));
    expect(loss).toMatchObject({ phase: 'DONE', kept: null });
    expect(profit(loss)).toBeCloseTo(-5_300);
  });
  it('trails 30% below the high and never lowers the stop', () => {
    const t = start();
    run(t, bar(100, 200, 100, 199));
    expect(t.stop).toBeCloseTo(140);
    run(t, bar(190, 190, 160, 165));
    expect(t.stop).toBeCloseTo(140);
  });
  it('ends at +300%, or at the better price of a gap above it', () => {
    const t = start();
    run(t, at(300), bar(380, 410, 370, 405));
    expect(t.legs[0]).toMatchObject({ sell: 400, why: 'TARGET' });
    const gap = start();
    run(gap, at(300), at(420));
    expect(gap.legs[0].sell).toBe(420);
  });
  it('ends on day 180, both the lakh and the profit left in', () => {
    const t = start();
    for (let i = 0; i < OWNER_RULE.maxDays; i++) run(t, at(105));
    expect(t.legs[0].why).toBe('TIME');
    const k = booked();
    while (k.days < OWNER_RULE.maxDays) run(k, at(105));
    expect(k.kept?.why).toBe('TIME');
    expect(finished(k)).toBe(true);
  });
});

describe('buying back', () => {
  it('buys back once at +15% with a 7% stop', () => {
    const t = booked();
    expect(run(t, bar(112, 116, 112, 116))).toEqual(['BUY_BACK']);
    expect(t.legs[1].buy).toBeCloseTo(115);
    expect(t.stop).toBeCloseTo(106.95);
    expect(run(t, at(106), at(120), at(116))).toEqual(['SOLD']);
    expect(t.legs).toHaveLength(2);
    expect(finished(t)).toBe(false); // the profit left in is still running
  });
  it('does not chase a gap more than 3% above the level', () => {
    const t = booked();
    expect(run(t, at(119))).toEqual([]);
  });
  it('is held back by the kill switch, while sales go on', () => {
    const t = booked();
    expect(step(t, bar(112, 116, 112, 116), false)).toEqual([]);
    const open = start();
    expect(step(open, at(70), false)).toHaveLength(1);
  });
});

describe('splits, kill switch and new signals', () => {
  it('a 1:2 split changes no profit and moves every level', () => {
    const t = booked();
    const before = profit(t);
    t.seen = { day: 'x', high: 110, low: 100 };
    restateTrade(t, 0.5);
    expect(profit(t)).toBeCloseTo(before);
    expect(t).toMatchObject({ first: 50, seen: { high: 55, low: 50 } });
  });
  it('the kill switch sells the lakh and the profit left in', () => {
    const t = booked();
    run(t, bar(112, 116, 112, 116));
    closeAll(t, 'z', 120);
    expect(finished(t)).toBe(true);
    expect(t.kept?.why).toBe('KILL_SWITCH');
  });
  it('a new signal: ignored while holding, after a sale today and when full; a waiting trade gives way', () => {
    const t = start();
    expect(onSignal([t], 'ABC', 'new', 1, 20).verdict).toBe('ALREADY_HOLDING');
    const w = booked();
    expect(onSignal([w], 'ABC', w.lastDay, 0, 20).verdict).toBe('SOLD_TODAY');
    expect(onSignal([w], 'ABC', 'new', 0, 20)).toEqual({ verdict: 'BUY', endWait: [w] });
    expect(onSignal([], 'NEW', 'new', 20, 20).verdict).toBe('FULL');
  });
});

describe('a plain rule without a buy-back', () => {
  const rule = (more: Partial<ExitRule> = {}): ExitRule => ({ stop: 0.1, target: 0.3, maxDays: 5, lock: null, trail: null, buyBack: null, ...more });
  const plain = (more: Partial<ExitRule> = {}) => openTrade('ABC', day(), 100, rule(more));
  it('sells everything at the stop, the target or the last day', () => {
    for (const [bars, why, gain] of [[[at(89)], 'STOP', -11_300], [[at(110), at(131)], 'TARGET', 30_700], [[1, 2, 3, 4, 5].map(() => at(105)), 'TIME', 4_700]] as [Bar[], string, number][]) {
      const t = plain();
      run(t, ...bars);
      expect(t.legs[0].why).toBe(why);
      expect(profit(t)).toBeCloseTo(gain);
      expect(finished(t)).toBe(true);
    }
  });
  it('a lock sells at the lock and never buys back', () => {
    const t = plain({ lock: { at: 0.1, to: 0.02 }, target: null });
    run(t, bar(100, 111, 100, 111), at(101), at(140));
    expect(t).toMatchObject({ phase: 'DONE', kept: null });
    expect(t.legs[0].sell).toBe(101);
  });
  it('has no target when it is left out', () => {
    const t = plain({ target: null });
    run(t, at(900));
    expect(t.phase).toBe('HOLD');
  });
});
