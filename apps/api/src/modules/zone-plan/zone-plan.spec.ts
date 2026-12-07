import type { Zone, ZoneBar } from '../trade-sentinel/zones/zones';
import { findSetup, stepOpen, type OpenState } from './zone-plan';

const T0 = Date.parse('2026-12-07T09:15:00+05:30');
const b = (i: number, o: number, h: number, l: number, c: number): ZoneBar => ({ ts: T0 + i * 900_000, open: o, high: h, low: l, close: c });
const z = (lo: number, hi: number): Zone => ({ lo, hi, score: 5, sources: ['price'] });
const none = { oiChange: () => null, volumeX: () => null };
// Support 100-102, resistance 120-122, far resistance 140-142.
const zones = [z(100, 102), z(120, 122), z(140, 142)];

describe('findSetup', () => {
  // Came down from 106, touched the support (low 101), next bar closed above the touching bar's high: a bounce.
  const bounce = [b(0, 108, 109, 105, 106), b(1, 104, 104, 101, 103), b(2, 103, 105, 102.5, 104.5)];

  it('a bounce at the support confirmed on the newest bar is a call setup, stop at that zone', () => {
    const s = findSetup({ bars: bounce, zones, bull: true, afterTs: T0, ...none });
    expect(s).toMatchObject({ kind: 'BOUNCE', zone: { lo: 100, hi: 102 }, stop: { lo: 100, hi: 102 }, ahead: { lo: 120 }, entry: 104.5, barTs: bounce[2].ts });
  });

  it('an old bounce found late does not open a trade', () => {
    const late = [...bounce, b(3, 104.5, 106, 104, 105.5)];
    expect(findSetup({ bars: late, zones, bull: true, afterTs: T0, ...none })).toBeNull();
  });

  it('bars before the signal (or the last exit) do not count', () => {
    expect(findSetup({ bars: bounce, zones, bull: true, afterTs: bounce[2].ts, ...none })).toBeNull();
  });

  it('a bounce is refused when the OI defending the zone fell 10% or more', () => {
    expect(findSetup({ bars: bounce, zones, bull: true, afterTs: T0, oiChange: () => -0.12, volumeX: () => null })).toBeNull();
    expect(findSetup({ bars: bounce, zones, bull: true, afterTs: T0, oiChange: () => -0.05, volumeX: () => null })).not.toBeNull();
  });

  it('a bounce is refused when the next zone is closer than 1.5x the risk', () => {
    const tight = [z(100, 102), z(108, 110)];
    expect(findSetup({ bars: bounce, zones: tight, bull: true, afterTs: T0, ...none })).toBeNull();
  });

  // Two closes in a row above the resistance 120-122, the bar before them below it.
  const brk = [b(0, 116, 119, 115, 118), b(1, 118, 124, 117, 123), b(2, 123, 125, 122.5, 124)];

  it('a break is the second close beyond the zone with high volume; the broken zone becomes the stop', () => {
    const s = findSetup({ bars: brk, zones, bull: true, afterTs: T0, oiChange: () => null, volumeX: (ts) => (ts === brk[2].ts ? 1.8 : 1) });
    expect(s).toMatchObject({ kind: 'BREAK', zone: { lo: 120 }, stop: { lo: 120, hi: 122 }, ahead: { lo: 140 }, entry: 124 });
  });

  it('a break with neither high volume nor OI leaving is not a setup', () => {
    expect(findSetup({ bars: brk, zones, bull: true, afterTs: T0, oiChange: () => -0.02, volumeX: () => 1.1 })).toBeNull();
  });

  it('a break confirmed by the calls at the zone leaving counts (the defenders of a resistance are calls)', () => {
    const seen: boolean[] = [];
    const s = findSetup({ bars: brk, zones, bull: true, afterTs: T0, oiChange: (_z, defenderBull) => (seen.push(defenderBull), defenderBull ? null : -0.15), volumeX: () => null });
    expect(s?.kind).toBe('BREAK');
    expect(seen).toContain(false);
  });

  it('the third close beyond the zone is too late', () => {
    const third = [...brk, b(3, 124, 126, 123.5, 125)];
    expect(findSetup({ bars: third, zones, bull: true, afterTs: T0, oiChange: () => null, volumeX: () => 2 })).toBeNull();
  });

  it('a put mirrors the call: rejected at resistance, confirmed below the touching bar low', () => {
    const put = [b(0, 114, 117, 113, 116), b(1, 116, 121, 115.5, 118), b(2, 118, 118.5, 114, 114.5)];
    const s = findSetup({ bars: put, zones, bull: false, afterTs: T0, ...none });
    expect(s).toMatchObject({ kind: 'BOUNCE', zone: { lo: 120, hi: 122 }, stop: { lo: 120, hi: 122 }, ahead: { lo: 100, hi: 102 }, entry: 114.5 });
  });
});

describe('stepOpen', () => {
  const open: OpenState = { bull: true, entry: 104.5, stop: z(100, 102), ahead: z(120, 122), locked: false };

  it('a 15m close below the stop zone exits', () => {
    const r = stepOpen(open, b(3, 103, 103.5, 99, 99.5), zones);
    expect(r.exit).toMatch(/stop/);
  });

  it('a dip into the zone that closes inside it is not an exit', () => {
    expect(stepOpen(open, b(3, 103, 103.5, 100.5, 101), zones).exit).toBeNull();
  });

  it('reaching the next zone in profit moves the stop to the zone between entry and price', () => {
    const mid = [z(100, 102), z(110, 112), z(120, 122), z(140, 142)];
    const r = stepOpen({ ...open, ahead: z(120, 122) }, b(3, 115, 121, 114, 119), mid);
    expect(r.exit).toBeNull();
    expect(r.state).toMatchObject({ locked: true, stop: { lo: 110, hi: 112 }, ahead: { lo: 140 } });
  });

  it('with no zone between entry and price, the stop moves to the entry level', () => {
    const r = stepOpen(open, b(3, 115, 121, 114, 119), zones);
    expect(r.state.stop).toMatchObject({ lo: 104.5, hi: 104.5 });
    expect(r.state.locked).toBe(true);
    expect(stepOpen(r.state, b(4, 110, 111, 103, 104), zones).exit).toMatch(/profit/);
  });

  it('the stop never moves against the trade', () => {
    const locked: OpenState = { ...open, stop: z(110, 112), locked: true, ahead: z(140, 142) };
    const r = stepOpen(locked, b(5, 130, 141, 129, 131), [z(100, 102), z(105, 106), z(140, 142)]);
    expect(r.state.stop.lo).toBeGreaterThanOrEqual(110);
  });

  it('a put mirrors: a close above the stop zone exits', () => {
    const put: OpenState = { bull: false, entry: 114.5, stop: z(120, 122), ahead: z(100, 102), locked: false };
    expect(stepOpen(put, b(3, 118, 123, 117, 122.5), zones).exit).toMatch(/stop/);
    const r = stepOpen(put, b(3, 105, 106, 101, 103), zones);
    expect(r.state).toMatchObject({ locked: true, stop: { lo: 114.5, hi: 114.5 } });
  });
});
