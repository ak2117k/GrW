import type { Bar15m } from '../../ai-setups/domain/setup-watch';
import { DeskMarketAdapter } from './desk-market.adapter';

const MIN = 60_000;
const T0 = Date.parse('2026-11-27T05:40:00Z'); // 11:10 IST
const IST = (s: string) => Date.parse(`${s}+05:30`);
const ref = { exchange: 'NSE', token: '99926000', symbol: 'Nifty 50' };
const MASTER = [{ token: '35001', symbol: 'NIFTY30DEC26FUT', name: 'NIFTY', expiry: '30DEC2026', strike: '-1', instrumenttype: 'FUTIDX', exch_seg: 'NFO' }];

function sessionBars(days: string[], until: number): Array<Bar15m & { volume: number }> {
  const out: Array<Bar15m & { volume: number }> = [];
  for (const d of days) {
    for (let ts = IST(`${d}T09:15:00`); ts < IST(`${d}T15:30:00`) && ts < until; ts += 15 * MIN) {
      const c = 100 + out.length;
      out.push({ ts, open: c, high: c + 2, low: c - 2, close: c, volume: 0 });
    }
  }
  return out;
}
const daily = () => [
  { day: '2026-11-25', high: 130, low: 95, close: 110 },
  { day: '2026-11-26', high: 140, low: 96, close: 125 },
];

function make(opts: { open?: boolean; refs?: Record<string, typeof ref> } = {}) {
  const refs = opts.refs ?? { NIFTY: ref };
  const market = {
    underlyingRef: jest.fn(async (u: string) => refs[u] ?? null),
    ltps: jest.fn(async () => new Map<string, number>()),
    bars15m: jest.fn(async () => [] as Bar15m[]),
    master: jest.fn(async () => MASTER),
    isOpen: jest.fn(() => opts.open ?? false),
    minutesToClose: jest.fn(() => 60),
  };
  const info = {
    daily: jest.fn(async () => daily()),
    intraday15m: jest.fn(async () => sessionBars(['2026-11-26', '2026-11-27'], T0)),
  };
  const a = new DeskMarketAdapter(market as never, { getLevels: () => null } as never, {} as never, { mode: 'shadow' } as never, { get: () => info } as never);
  a.clock = () => T0;
  return { a, info, market };
}

describe('DeskMarketAdapter.reseed (ops-manager reseed-levels repair)', () => {
  it('re-fetches ONE underlying (its line + near-month future + daily statics) even when warm, and builds its book', async () => {
    const { a, info } = make();
    await a.prewarm(['NIFTY']); // warm: venue closed, so a second prewarm would fetch nothing
    info.intraday15m.mockClear();
    info.daily.mockClear();
    const out = await a.reseed('nifty', 20);
    expect(out).toEqual(expect.objectContaining({ underlying: 'NIFTY', found: true, book: 'built', historicalCalls: 3 }));
    expect(out.bars).toBeGreaterThan(0);
    expect(out.daily).toBe(2);
    expect(info.intraday15m).toHaveBeenCalledTimes(2);
    expect(info.daily).toHaveBeenCalledTimes(1);
  });

  it('never visits other underlyings (unlike prewarm, which adds every one read in the last hour)', async () => {
    const reliance = { exchange: 'NSE', token: '2885', symbol: 'RELIANCE' };
    const { a, info } = make({ refs: { NIFTY: ref, RELIANCE: reliance } });
    await a.trend15m('RELIANCE', new Date(T0));
    info.intraday15m.mockClear();
    await a.reseed('NIFTY', 20);
    const tokens = (info.intraday15m.mock.calls as unknown as unknown[][]).map((c) => c[1]);
    expect(tokens).not.toContain('2885');
  });

  it('stops at the historical-call budget', async () => {
    const { a, info } = make();
    const out = await a.reseed('NIFTY', 1);
    expect(out.historicalCalls).toBe(1);
    expect(info.intraday15m.mock.calls.length + info.daily.mock.calls.length).toBe(1);
  });

  it('an unknown underlying is found=false with no fetch', async () => {
    const { a, info } = make();
    expect(await a.reseed('NOPE', 20)).toEqual({ underlying: 'NOPE', found: false, historicalCalls: 0, bars: 0, daily: 0, book: 'none' });
    expect(info.intraday15m).not.toHaveBeenCalled();
  });

  it("the shared LevelBookService book is what the desk serves → book 'shared', nothing fetched", async () => {
    const { a, info, market } = make();
    const shared = { token: ref.token, pdh: 140, pdl: 96, vwap: 0 };
    const b = new (a.constructor as typeof DeskMarketAdapter)(market as never, { getLevels: () => shared } as never, {} as never, { mode: 'shadow' } as never, { get: () => info } as never);
    b.clock = () => T0;
    expect(await b.reseed('NIFTY', 20)).toEqual({ underlying: 'NIFTY', found: true, historicalCalls: 0, bars: 0, daily: 0, book: 'shared' });
    expect(info.intraday15m).not.toHaveBeenCalled();
    expect(info.daily).not.toHaveBeenCalled();
  });
});
