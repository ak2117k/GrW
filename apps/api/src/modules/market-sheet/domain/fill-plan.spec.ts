import { fillPlan, type FillInput } from './fill-plan';

const levels = [90, 96, 99.8, 104, 112].map((price) => ({ price, why: 'w' }));
/** A share at 100 with a 4-point ATR; lines at 90, 96, 99.8, 104, 112. */
const base: FillInput = {
  signal: { instrumentKind: 'EQ', side: 'BUY', strike: null, sl: null, targets: [] },
  price: 100, tick: 0.05, expiry: null, index: false, now: new Date('2026-12-23T05:00:00Z'),
  spot: 100, atr: 4, levels, walls: [],
};
const option = (kind: 'CE' | 'PE', over: Partial<FillInput['signal']> = {}): FillInput => ({
  ...base, price: 5, expiry: '2027-01-26', signal: { ...base.signal, instrumentKind: kind, strike: 100, ...over },
});

describe('fillPlan: the piece the message leaves out', () => {
  it('SL only from a level at least a quarter ATR away: 99.8 is noise, 96 is the stop', () => {
    const p = fillPlan(base);
    expect(p.sl).toMatchObject({ from: 'level' });
    expect(p.sl!.value).toBeCloseTo(95.85, 2);
  });
  it('the message\'s own SL and targets are kept and named as its own', () => {
    const p = fillPlan({ ...base, signal: { ...base.signal, sl: 97, targets: [106, 110] } });
    expect(p).toMatchObject({ sl: { value: 97, from: 'message' }, targets: { values: [106, 110], from: 'message' }, rewardRisk: 2 });
  });
  it('a target only: the SL is worked out, the target stays', () => {
    expect(fillPlan({ ...base, signal: { ...base.signal, targets: [110] } })).toMatchObject({ sl: { from: 'level' }, targets: { values: [110], from: 'message' } });
  });
  it('an SL only: the targets come from the lines ahead, the OI walls included', () => {
    const p = fillPlan({ ...base, signal: { ...base.signal, sl: 97 }, walls: [108] });
    expect(p.targets).toMatchObject({ values: [104, 108], from: 'level' });
  });
  it('an option: the underlying\'s move times an estimated delta, and it says the delta is an estimate', () => {
    const c = fillPlan(option('CE'));
    expect(c.delta).toMatchObject({ abs: expect.any(Number), source: expect.stringContaining('heuristic') });
    expect(c.sl).toMatchObject({ from: 'level' });
    expect(c.sl!.value).toBeGreaterThan(2);
    expect(c.sl!.value).toBeLessThan(4);
    // A put is protected by the line ABOVE the price.
    expect(fillPlan(option('PE')).sl!.detail).toContain('resistance 104');
  });
  it('no usable line for an option → the flat percent stop, called a guess', () => {
    expect(fillPlan({ ...option('CE'), levels: [] }).sl).toMatchObject({ value: 3.75, from: 'guess' });
  });
  it('no line for a share → no SL, never an invented one', () => {
    expect(fillPlan({ ...base, levels: [] })).toMatchObject({ sl: null, targets: null, rewardRisk: null });
  });
  it('shows where the stop and target sit on the chart and what stands before the target', () => {
    const p = fillPlan({ ...base, signal: { ...base.signal, sl: 95, targets: [110] } });
    expect(p.onChart).toEqual({ sl: 95, target: 110, inTheWay: [104] });
    const o = fillPlan(option('CE', { sl: 4, targets: [8] }));
    expect(o.onChart.sl!).toBeLessThan(99);
    expect(o.onChart.target!).toBeGreaterThan(104);
    expect(o.onChart.inTheWay).toEqual([104]);
  });
});
