import { chainUnderlying, flowVerdict, oiBias, volumeRatio } from './entry-flow';

const at = new Date('2026-12-09T08:00:00Z');
const oi = (pe0: number, ce0: number, pe1: number, ce1: number) => ({ pe0, ce0, pe1, ce1, firstAt: at, lastAt: at });

describe('desk entry flow gate (12-10 replay)', () => {
  it('OI bias: puts minus calls added, as a share of opening OI; under 3% is FLAT', () => {
    expect(oiBias(oi(1000, 1000, 1100, 1000))).toEqual({ bias: 'UP', netPct: 10 });
    expect(oiBias(oi(1000, 1000, 1000, 1100))).toEqual({ bias: 'DOWN', netPct: -10 });
    expect(oiBias(oi(1000, 1000, 1020, 1000))!.bias).toBe('FLAT');
    expect(oiBias(null)).toBeNull();
    expect(oiBias(oi(0, 0, 5, 5))).toBeNull();
  });

  it('9 Dec NIFTY put: puts were being added (OI UP) against a bearish entry, so it is blocked with the numbers', () => {
    const v = flowVerdict('BUY_PE', { volRatio: 1.26, volLine: 'NFO:58875', oi: oi(1000, 1000, 1200, 1050) });
    expect(v).toMatchObject({ block: true, oiAgainst: true, volLow: false });
    expect(v.detail).toMatch(/OI flow against a bearish entry/);
    expect(v.detail).toMatch(/1\.26× its 20-bar average \(NFO:58875\)/);
    expect(v.detail).toMatch(/\+15% of opening OI \(UP\)/);
  });

  it('volume under average blocks; both fine passes; missing data never blocks', () => {
    expect(flowVerdict('BUY_CE', { volRatio: 0.6, oi: null })).toMatchObject({ block: true, volLow: true });
    expect(flowVerdict('BUY_CE', { volRatio: 1.4, oi: oi(1000, 1000, 1200, 1000) }).block).toBe(false);
    const none = flowVerdict('BUY_PE', { volRatio: null, oi: null });
    expect(none.block).toBe(false);
    expect(none.detail).toMatch(/volume n\/a; OI n\/a/);
    expect(flowVerdict('BUY_FUT', { volRatio: 1.1, oi: oi(1000, 1000, 1000, 1200) }).block).toBe(true);
  });

  it('volume ratio: last closed bar vs the mean of the 20 before it; too few or missing volume = null', () => {
    const bars = [...Array.from({ length: 20 }, () => ({ volume: 100 })), { volume: 50 }];
    expect(volumeRatio(bars)).toBe(0.5);
    expect(volumeRatio(bars.slice(1))).toBeNull();
    expect(volumeRatio([...bars.slice(0, 20), { volume: null }])).toBeNull();
  });

  it('a mini reads its parent chain', () => {
    expect(chainUnderlying('crudeoilm')).toBe('CRUDEOIL');
    expect(chainUnderlying('NATGASMINI')).toBe('NATURALGAS');
    expect(chainUnderlying('NIFTY')).toBe('NIFTY');
  });
});
