import { defendingOiChange, markZones, volumeVsUsual, zoneAhead, zoneBehind, zonesAgree, zoneState, type Zone, type ZoneBar } from './zones';

const Z = (lo: number, hi: number): Zone => ({ lo, hi, score: 5, sources: ['price', 'OI'] });
const ok = { oiChange: -0.2, volumeX: 2 };

describe('zoneState', () => {
  const z = Z(100, 102);
  it('turns only when the 15m close, the OI and the volume all agree', () => {
    expect(zoneState(z, true, { close: 99, price: 99, ...ok })).toBe('TURNED');
    expect(zoneState(z, true, { close: 99, price: 99, ...ok, oiChange: 0.1 })).toBe('BROKEN_UNCONFIRMED');
    expect(zoneState(z, true, { close: 99, price: 99, ...ok, volumeX: 1 })).toBe('BROKEN_UNCONFIRMED');
    expect(zoneState(z, true, { close: 99, price: 99, oiChange: null, volumeX: null })).toBe('BROKEN_UNCONFIRMED');
  });
  it('a live price through the zone is only a test until a 15m bar closes there', () => {
    expect(zoneState(z, true, { close: 104, price: 98, ...ok })).toBe('TESTED');
    expect(zoneState(z, true, { close: 104, price: 104, ...ok })).toBe('HOLDS');
  });
  it('mirrors for a put trade', () => {
    expect(zoneState(z, false, { close: 103, price: 103, ...ok })).toBe('TURNED');
    expect(zoneState(z, false, { close: 98, price: 101, ...ok })).toBe('TESTED');
    expect(zoneState(z, false, { close: 98, price: 98, ...ok })).toBe('HOLDS');
  });
});

describe('zoneBehind / zoneAhead', () => {
  const zs = [Z(90, 92), Z(100, 102), Z(110, 112)];
  it('finds the zone protecting the trade and the next one ahead', () => {
    expect(zoneBehind(zs, 105, true, false)?.lo).toBe(100);
    expect(zoneAhead(zs, 105, true)?.lo).toBe(110);
    expect(zoneBehind(zs, 105, false, false)?.lo).toBe(110);
    expect(zoneAhead(zs, 105, false)?.lo).toBe(100);
  });
  it('agrees only when the room ahead is at least 1.5x the risk', () => {
    const bars = [{ ts: 0, open: 1, high: 2, low: 1, close: 1 }];
    expect(zonesAgree(zs[1], zs[2], 102, true, bars)).toBe(true);
    expect(zonesAgree(zs[1], zs[2], 107, true, bars)).toBe(false);
    expect(zonesAgree(zs[2], zs[1], 110, false, bars)).toBe(true);
    expect(zonesAgree(null, zs[2], 102, true, bars)).toBe(false);
  });
  it('a zone price sits in protects the trade at entry, never later', () => {
    expect(zoneBehind(zs, 101, true, true)?.lo).toBe(100);
    expect(zoneBehind(zs, 101, true, false)?.lo).toBe(90);
  });
});

it('defendingOiChange reads puts for a call trade and calls for a put trade, at the zone strikes only', () => {
  const at = (pe: number, ce: number) => [{ strike: 50, ce: 9, pe: 9 }, { strike: 100, ce, pe }, { strike: 150, ce: 9, pe: 9 }];
  expect(defendingOiChange(Z(99, 101), true, at(80, 100), at(100, 100))).toBeCloseTo(-0.2);
  expect(defendingOiChange(Z(99, 101), false, at(80, 100), at(100, 100))).toBeCloseTo(0);
  expect(defendingOiChange(Z(99, 101), true, at(80, 100), [])).toBeNull();
  expect(defendingOiChange(Z(99, 101), true, at(0, 0), at(100, 100))).toBeNull();
});

it('volumeVsUsual uses the same time of day once 5 days exist, else today, else unknown', () => {
  const d = 86_400_000, b = 900_000, t = Date.parse('2026-12-14T11:00:00+05:30');
  const today = [3, 2, 1].map((i) => ({ ts: t - i * b, v: 100 }));
  expect(volumeVsUsual([...today, { ts: t, v: 200 }], t)).toBe(2);
  expect(volumeVsUsual([...[1, 2, 3, 4, 5].map((i) => ({ ts: t - i * d, v: 50 })), ...today, { ts: t, v: 200 }], t)).toBe(4);
  expect(volumeVsUsual([today[0], { ts: t, v: 200 }], t)).toBeNull();
});

it('markZones finds the prices the market kept turning at, and nothing on a flat feed', () => {
  const start = Date.parse('2026-12-01T09:15:00+05:30');
  const bars: ZoneBar[] = [];
  // Six sessions swinging between 1000 and 1040.
  for (let d = 0; d < 6; d++) for (let i = 0; i < 24; i++) {
    const k = i % 8, p = 1000 + 10 * (k <= 4 ? k : 8 - k);
    bars.push({ ts: start + d * 86_400_000 + i * 900_000, open: p, high: Math.min(1040, p + 5), low: Math.max(1000, p - 5), close: p });
  }
  const zs = markZones(bars, [{ strike: 1000, ce: 0, pe: 500 }], 1020);
  expect(zs.some((z) => z.lo <= 1000 && z.hi >= 1000 && z.sources.includes('OI'))).toBe(true);
  expect(zs.some((z) => z.lo <= 1040 && z.hi >= 1040)).toBe(true);
  expect(markZones(bars.map((b) => ({ ...b, open: 1, high: 1, low: 1, close: 1 })), [], 1)).toEqual([]);
});
