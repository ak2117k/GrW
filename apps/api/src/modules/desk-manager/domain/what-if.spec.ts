import type { Bar15m } from '../../ai-setups/domain/setup-watch';
import { ideaOf, whatIf } from './what-if';

const T = (hm: string) => new Date(`2026-12-22T${hm}:00+05:30`).getTime();
const bar = (hm: string, open: number, high: number, low: number, close: number): Bar15m => ({ ts: T(hm), open, high, low, close });
const pay = (side: string, entry: Record<string, unknown>, stop: number, target: number) => ideaOf({ side, entry: { validMin: 60, ...entry }, stop: { underlying: stop }, targets: { underlying: [target] } })!;
const go = (i: ReturnType<typeof pay>, ...bars: Bar15m[]) => whatIf(i, bars, T('10:07'), T('15:30'));
const FIRST = bar('10:00', 90, 200, 10, 100); // only its close may count

describe('whatIf', () => {
  it('BREAKOUT: fills at the trigger, target = reward / risk', () => {
    const i = pay('BUY_CE', { type: 'BREAKOUT', triggerAbove: 110 }, 100, 130);
    expect(go(i, FIRST, bar('10:15', 101, 112, 101, 111), bar('10:30', 111, 131, 108, 130))).toEqual({ entered: true, r: 2, hit: 'TARGET' });
  });
  it('BREAKOUT that gaps through fills at the open, so R is worse than planned', () => {
    const i = pay('BUY_CE', { type: 'BREAKOUT', triggerAbove: 110 }, 100, 130);
    expect(go(i, FIRST, bar('10:15', 120, 131, 119, 130))).toEqual({ entered: true, r: 0.5, hit: 'TARGET' });
  });
  it('ZONE on a PE: rises into the zone, then the stop', () => {
    const i = pay('BUY_PE', { type: 'ZONE', low: 105, high: 107 }, 110, 95);
    expect(go(i, FIRST, bar('10:15', 101, 106, 100, 104), bar('10:30', 104, 111, 103, 109))).toEqual({ entered: true, r: -1, hit: 'STOP' });
  });
  it('a bar that touches both counts as the stop', () => {
    expect(go(pay('BUY_CE', { type: 'NOW' }, 95, 110), FIRST, bar('10:15', 100, 112, 94, 111))).toEqual({ entered: true, r: -1, hit: 'STOP' });
  });
  it('neither by the end = the last close; entry never came in time = not entered', () => {
    expect(go(pay('BUY_CE', { type: 'NOW' }, 90, 150), FIRST, bar('10:15', 100, 106, 99, 105))).toEqual({ entered: true, r: 0.5, hit: 'NEITHER' });
    const late = pay('BUY_CE', { type: 'BREAKOUT', triggerAbove: 110, validMin: 30 }, 100, 130);
    expect(go(late, FIRST, bar('10:15', 100, 105, 99, 101), bar('10:30', 101, 105, 99, 101), bar('10:45', 101, 140, 100, 139))).toEqual({ entered: false, r: null, hit: null });
  });
  it('no first bar → null; unreadable levels → no idea', () => {
    expect(go(pay('BUY_CE', { type: 'NOW' }, 90, 150), bar('10:15', 1, 1, 1, 1))).toBeNull();
    expect(ideaOf({ side: 'BUY_CE', entry: { type: 'ZONE', low: 1 }, stop: { underlying: 1 }, targets: { underlying: [2] } })).toBeNull();
    expect(ideaOf('junk')).toBeNull();
  });
});
