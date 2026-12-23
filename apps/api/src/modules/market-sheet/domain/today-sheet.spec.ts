import { buildToday, type Bar15 } from './today-sheet';

const bar = (d: string, t: string, c: number): Bar15 => ({ d, t, o: c - 1, h: c + 2, l: c - 2, c });
/** `n` earlier 15m bars stepping by `step`, ending at `end`. */
const past = (n: number, step: number, end = 100): Bar15[] => Array.from({ length: n }, (_, i) => bar('20261222', `b${String(i).padStart(3, '0')}`, end - (n - 1 - i) * step));

describe('buildToday: today so far, from closed 15-minute candles', () => {
  it('gives open, high, low, last and the time of the last closed candle', () => {
    expect(buildToday([...past(60, 0), bar('20261223', '09:15', 101), bar('20261223', '09:30', 104)], '20261223')).toMatchObject({ lastCandle: '09:30', open: 100, high: 106, low: 99, last: 104 });
  });
  it('names the 15-minute trend', () => {
    const t = (step: number) => buildToday([...past(60, step), bar('20261223', '09:15', 100 + step)], '20261223')?.trend15m;
    expect(t(1)).toBe('UP');
    expect(t(-1)).toBe('DOWN');
    expect(t(0)).toBe('SIDEWAYS');
  });
  it('too few candles for a trend → null trend, the day is still shown', () => {
    expect(buildToday([bar('20261223', '09:15', 100)], '20261223')).toMatchObject({ last: 100, trend15m: null });
  });
  it('nothing yet today → null, never yesterday shown as today', () => {
    expect(buildToday(past(60, 1), '20261223')).toBeNull();
  });
});
