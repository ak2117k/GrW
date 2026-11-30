import { ContextPacketService, type TickSnapshot } from './context-packet.service';
import { multiTimeframeView, type Bar } from './multi-timeframe';

// F9 (2026-11-30): the owner's rule — 15m is the smallest unit for any decision. The sentinel packet's indicators
// block (and the entry judge's market read, which is the same reader) must carry no 3m frame.
const T0 = new Date('2026-10-16T05:00:00.000Z'); // Friday 10:30 IST
const IST = 330 * 60_000;
const entry = { exchange: 'NFO', userId: 'u1', trackerId: 't1', symbol: 'NIFTY28OCT2625000CE', kind: 'POSITION' as const, ownership: 'SENTINEL' as const, watched: true, reason: '' };
const tick = {
  segment: 'OPT', side: 'LONG', structureSymbol: 'NIFTY', entryPrice: 100, qty: 75, ltp: 120, underlyingLtp: 25100,
  underlyingLtpAt: null, underlyingLtpSource: 'market-data (underlying spot — live feed tick)', underlyingLtpReason: null,
  nearestSupport: null, nearestResistance: null, structureReason: null, structureAt: null, structureSource: 'signal-generator.analyze (15m level book)',
  holdingHigh: 125, holdingLow: 98, entryTime: new Date('2026-10-16T04:00:00Z'), expiry: '2026-10-28', volumeRatio: null, freshNewsCount: 0,
  factorValues: {}, factorsReason: null, oiWallNow: null, oiWallPrev: null, oiWallsAt: null, greenFloorArmedLatched: false,
} as unknown as TickSnapshot;

/** `n` NSE session bars of `minutes` width ending before T0, rising. */
function bars(n: number, minutes: number): Bar[] {
  const out: Bar[] = [];
  const day0 = Date.UTC(2026, 9, 16) - IST; // IST midnight 16 Oct
  for (let d = 0; out.length < n && d < 60; d++) {
    const day = day0 - d * 86_400_000;
    const wd = new Date(day + IST).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    for (let m = 15 * 60 + 30 - minutes; m >= 9 * 60 + 15 && out.length < n; m -= minutes) {
      const ts = day + m * 60_000;
      if (ts >= T0.getTime()) continue;
      out.push({ ts, open: 0, high: 0, low: 0, close: 0 });
    }
  }
  return out.reverse().map((b, i) => ({ ts: b.ts, open: 100 + i * 0.1, high: 100.2 + i * 0.1, low: 99.9 + i * 0.1, close: 100.1 + i * 0.1 }));
}

function make(view: unknown) {
  const mtf = { read: jest.fn().mockResolvedValue(view) };
  const svc = new ContextPacketService(
    { recentForTracker: jest.fn().mockResolvedValue([]) } as never,
    { levelsFor: jest.fn().mockResolvedValue(null) } as never,
    { recentFor: jest.fn().mockResolvedValue({ value: [], source: 'news', at: T0.toISOString() }) } as never,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { get: (k: string) => (k === 'SENTINEL_MARKET_READ' ? 'true' : undefined) } as never,
    undefined,
    mtf as never,
  );
  return { svc, mtf };
}

beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }).setSystemTime(T0));
afterEach(() => jest.useRealTimers());

describe('F9: the sentinel packet carries no 3m frame', () => {
  it('context packet has no 3m block (even when the reader was handed 1m bars), and its source names none', async () => {
    const view = multiTimeframeView({ exchange: 'NSE', '1m': bars(600, 1), '15m': bars(300, 15), now: T0.getTime() } as never);
    const { svc, mtf } = make(view);
    const p = (await svc.build(entry as never, tick, null)) as unknown as { indicators?: { value?: { timeframes?: Record<string, unknown> }; source?: string } };
    expect(mtf.read).toHaveBeenCalled();
    expect(p.indicators).toBeDefined();
    expect(Object.keys(p.indicators!.value!.timeframes!).sort()).toEqual(['15m', '1d', '1h', '30m']);
    expect(JSON.stringify(p.indicators)).not.toMatch(/\b3m\b/);
    expect(p.indicators!.source).not.toMatch(/\b3m\b|from 1m/);
  });
});
