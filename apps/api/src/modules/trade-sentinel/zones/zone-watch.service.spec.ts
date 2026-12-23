import { ZoneWatchService } from './zone-watch.service';

const T0 = Date.parse('2026-12-14T11:00:00+05:30');
const BAR = 900_000;
const zone = { lo: 100, hi: 102, score: 6, sources: ['price', 'OI'] };
const oi = (pe: number) => [{ strike: 50, ce: 1, pe: 1 }, { strike: 100, ce: 100, pe }, { strike: 150, ce: 1, pe: 1 }];

function setup(trackerId: string) {
  const svc = new ZoneWatchService({} as never);
  const alert = jest.fn().mockResolvedValue(true);
  (svc as any).alert = alert;
  const entry = { trackerId, symbol: 'NIFTY15DEC26100CE', exchange: 'NFO', kind: 'POSITION', userId: 'u' } as never;
  /** One pass: the last closed bar is bar `i`, closing at `close`; the live price is `price`. */
  const pass = (i: number, close: number, price: number, pe = 100, v = 100, o: { ltp?: number; entryPrice?: number; zones?: unknown[] } = {}) => {
    const ts = T0 + i * BAR;
    const now = new Date(ts + BAR + 60_000);
    const bar = { ts, open: close, high: close, low: close, close };
    const volume = [4, 3, 2, 1].map((k) => ({ ts: ts - k * BAR, v: 100 })).concat({ ts, v });
    (svc as any).markets.set('NSE:NIFTY', { at: now.getTime(), bars: [bar], zones: o.zones ?? [zone], oiNow: oi(pe), oiBefore: oi(100), oiAt: now, volume });
    return svc.check(entry, { structureSymbol: 'NIFTY', underlyingLtp: price, ltp: o.ltp ?? 42, entryPrice: o.entryPrice ?? 0, side: 'LONG', segment: 'OPT' } as never, now);
  };
  return { svc, alert, pass };
}

describe('ZoneWatchService', () => {
  it('paper: a turned zone wakes the agent until a look is dispatched, once, and never alerts the owner', () => {
    const { svc, alert, pass } = setup('paper:1');
    expect(pass(0, 105, 105)!.state).toBe('HOLDS');
    expect(svc.fireFor('paper:1')).toBeNull();
    expect(pass(1, 98, 98, 70, 200)!.state).toBe('TURNED');
    expect(svc.fireFor('paper:1')!.detail).toContain('turned against the trade');
    svc.delivered('paper:1');
    expect(pass(2, 97, 97, 70, 100)!.state).toBe('TURNED');
    expect(svc.fireFor('paper:1')).toBeNull();
    expect(alert).not.toHaveBeenCalled();
  });

  it('latest (desk manager, owner 8 Dec): the last view check returned, for 3 min; never another trade', () => {
    const { svc, pass } = setup('live1');
    const v = pass(0, 105, 105)!;
    const seen = new Date(T0 + BAR + 60_000);
    expect(svc.latest('live1', seen)).toEqual(v);
    expect(svc.latest('live1', new Date(seen.getTime() + 3 * 60_000))).toEqual(v);
    expect(svc.latest('live1', new Date(seen.getTime() + 3 * 60_000 + 1))).toBeNull();
    expect(svc.latest('other', seen)).toBeNull();
    expect(svc.lastBar('live1', seen)).toEqual({ low: 105, high: 105 });
    expect(svc.lastBar('live1', new Date(seen.getTime() + 3 * 60_000 + 1))).toBeNull();
  });

  it('a close beyond the zone without OI leaving is not a turn', () => {
    const { svc, pass } = setup('paper:1');
    pass(0, 105, 105);
    expect(pass(1, 98, 98, 100, 200)!.state).toBe('BROKEN_UNCONFIRMED');
    expect(svc.fireFor('paper:1')).toBeNull();
  });

  it('live: the agent always sees its zones as stop and target, never as a reason to widen the stop', () => {
    const { svc, pass } = setup('live1');
    const v = svc.forAgent('live1', pass(0, 105, 105))!;
    expect(v.state).toBe('HOLDS');
    expect(v.behind).toEqual(zone);
    expect(v.howToUse).toMatch(/stop/i);
    expect(v.howToUse).toMatch(/zone ahead/i);
    expect(v.howToUse).toMatch(/never move a stop further away/i);
    expect(v.howToUse).toMatch(/loss limit/i);
  });

  it('live (owner 8 Dec): a test tells the owner AND wakes the agent once; a turned zone also wakes the agent', () => {
    const { svc, alert, pass } = setup('live1');
    pass(0, 105, 105);
    expect(svc.forAgent('live1', pass(0, 105, 101))!.state).toBe('TESTED');
    expect(svc.fireFor('live1')!.detail).toContain('reached the zone protecting the trade');
    svc.delivered('live1');
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toContain('ZONE BEING TESTED');
    pass(0, 105, 105);
    pass(0, 105, 101);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(svc.forAgent('live1', pass(1, 98, 98, 70, 200))!.state).toBe('TURNED');
    expect(alert.mock.calls[1][1]).toContain('ZONE TURNED');
    expect(svc.fireFor('live1')!.detail).toContain('turned against the trade');
  });

  describe('live wakes (owner 8 Dec: check the zones often and let the agent secure the profit)', () => {
    const ahead = { lo: 110, hi: 112, score: 7, sources: ['price'] };
    const zs = [zone, ahead];
    const win = { ltp: 60, entryPrice: 40, zones: zs };
    const lose = { ltp: 30, entryPrice: 40, zones: zs };

    it('a close beyond the zone without OI and volume agreeing wakes the agent to tighten', () => {
      const { svc, pass } = setup('live1');
      pass(0, 105, 105);
      expect(pass(1, 98, 98, 100, 200)!.state).toBe('BROKEN_UNCONFIRMED');
      expect(svc.fireFor('live1')!.detail).toMatch(/without OI and volume both agreeing; tighten/);
    });

    it('in profit: reaching the zone ahead wakes the agent once to book or lock the profit', () => {
      const { svc, pass } = setup('live1');
      pass(0, 105, 105, 100, 100, win);
      pass(0, 105, 108, 100, 100, win);
      expect(svc.fireFor('live1')).toBeNull();
      pass(0, 105, 110.5, 100, 100, win);
      expect(svc.fireFor('live1')!.detail).toContain("reached the zone ahead (110.0-112.0) with the trade in profit");
      svc.delivered('live1');
      pass(0, 105, 111, 100, 100, win);
      expect(svc.fireFor('live1')).toBeNull();
    });

    it('in profit: one regular look per new closed 15m bar; none when losing, none on the first pass', () => {
      const { svc, pass } = setup('live1');
      pass(0, 105, 105, 100, 100, win);
      expect(svc.fireFor('live1')).toBeNull(); // first sight (a restart) wakes nothing
      pass(1, 106, 106, 100, 100, win);
      expect(svc.fireFor('live1')!.detail).toMatch(/regular 15m zone check while in profit: last 15m close 106, zone behind 100.0-102.0, zone ahead 110.0-112.0/);
      svc.delivered('live1');
      pass(1, 106, 106.5, 100, 100, win);
      expect(svc.fireFor('live1')).toBeNull(); // same bar
      pass(2, 106, 106, 100, 100, lose);
      expect(svc.fireFor('live1')).toBeNull(); // losing: no regular look
      pass(3, 107, 107, 100, 100, win);
      expect(svc.fireFor('live1')).not.toBeNull();
    });

    it('paper trades get no regular in-profit looks', () => {
      const { svc, pass } = setup('paper:1');
      pass(0, 105, 105, 100, 100, win);
      pass(1, 106, 106, 100, 100, win);
      expect(svc.fireFor('paper:1')).toBeNull();
    });

    it('ready(): a look waits for the zones still loading, up to the limit', async () => {
      const svc = new ZoneWatchService({} as never);
      const entry = { trackerId: 'live1', symbol: 'NIFTY15DEC26100CE', exchange: 'NFO', kind: 'POSITION', userId: 'u' } as never;
      const now = new Date(T0 + 2 * BAR);
      const bar = { ts: T0, open: 105, high: 105, low: 105, close: 105 };
      (svc as any).load = jest.fn(
        () => new Promise((r) => setTimeout(() => r({ at: now.getTime(), bars: [bar], zones: [zone], oiNow: [], oiBefore: [], oiAt: null, volume: [] }), 20)),
      );
      const tick = { structureSymbol: 'NIFTY', underlyingLtp: 105, ltp: 42, entryPrice: 40, side: 'LONG', segment: 'OPT' } as never;
      const v = await svc.ready(entry, tick, now, 1_000);
      expect(v!.behind).toEqual(zone);
      // never loaded: returns null after the wait, does not throw
      (svc as any).load = jest.fn(() => new Promise(() => undefined));
      const other = { ...(entry as object), trackerId: 'live2' } as never;
      await expect(svc.ready(other, { ...(tick as object), structureSymbol: 'BANKNIFTY' } as never, now, 10)).resolves.toBeNull();
    });
  });

  it('does nothing without an underlying price, and for a live cash short', () => {
    const { svc, pass } = setup('live1');
    pass(0, 105, 105);
    const e = { trackerId: 'x', symbol: 'HFCL-BE', exchange: 'NSE', kind: 'POSITION', userId: 'u' } as never;
    expect(svc.check(e, { structureSymbol: 'NIFTY', underlyingLtp: null, side: 'LONG', segment: 'OPT' } as never, new Date(T0))).toBeNull();
    expect(svc.check(e, { structureSymbol: 'NIFTY', underlyingLtp: 105, side: 'SHORT', segment: 'EQ_INTRADAY' } as never, new Date(T0))).toBeNull();
  });

  it('entering a trade inside a zone does not warn about it', () => {
    const { alert, pass } = setup('live1');
    expect(pass(0, 101, 101)!.state).toBe('TESTED');
    expect(alert).not.toHaveBeenCalled();
  });

  it('a strike that dropped off the saved list is not OI leaving', async () => {
    const now = new Date(T0);
    const row = (min: number, ks: number[]) => ({ exp: '2026-12-15', at: new Date(T0 - min * 60_000), strikes: ks.map((k) => ({ strike: k, ce: { oi: 10 }, pe: { oi: 10 } })) });
    const svc = new ZoneWatchService({ $queryRaw: async () => [row(50, [100, 150, 200]), row(1, [150, 200, 250])] } as never);
    const r = await (svc as any).oi('NIFTY', now);
    expect(r.now.map((x: any) => x.strike)).toEqual([150, 200]);
    expect(r.before.map((x: any) => x.strike)).toEqual([150, 200]);
  });

  it('reads SENSEX OI from the per-contract table', async () => {
    const at = (min: number) => new Date(T0 - min * 60_000);
    const row = (min: number, side: string, oi: number) => ({ exp: '2026-12-17', at: at(min), strike: 84000, side, oi });
    const svc = new ZoneWatchService({ $queryRaw: async () => [row(50, 'CE', 10), row(50, 'PE', 100), row(1, 'CE', 12), row(1, 'PE', 80)] } as never);
    const r = await (svc as any).oi('SENSEX', new Date(T0));
    expect(r).toEqual({ now: [{ strike: 84000, ce: 12, pe: 80 }], before: [{ strike: 84000, ce: 10, pe: 100 }], at: at(1) });
  });

  describe('candles for the zones (SYRMA 7 Dec: broker throttled, 11 hub bars, no zones, silence)', () => {
    const NOW = new Date('2026-12-07T09:18:30+05:30');
    const day = (d: string, hm: string) => Date.parse(`2026-${d.length > 2 ? d : `12-${d}`}T${hm}:00+05:30`);
    /** A session of 25 15m bars from 09:15, zig-zagging so price turns mark zones. */
    const session = (d: string, base: number) => Array.from({ length: 25 }, (_, k) => {
      const c = base + (k % 6 < 3 ? k % 6 : 6 - (k % 6)) * 4;
      return { ts: day(d, '09:15') + k * BAR, open: c, high: c + 2, low: c - 2, close: c };
    });
    const HISTORY = () => ['11-24', '11-25', '11-26', '11-27', '11-30', '12-01', '12-02'].flatMap((d, i) => session(d, 1580 + i * 3));
    function make(chartBars: Array<{ ts: number; open: number; high: number; low: number; close: number }>, stored: Array<{ timestamp: Date; open: number; high: number; low: number; close: number }>) {
      const findMany = jest.fn(async () => stored);
      const prisma = { candle: { findMany }, $queryRaw: async () => [], optionChainSnapshot: { findMany: async () => [] } };
      const charts = { fifteen: jest.fn(async () => ({ exchange: 'NSE', token: '10793', bars: chartBars })) };
      const svc = new ZoneWatchService(prisma as never, charts as never);
      const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      return { svc, findMany, warn };
    }
    const asRow = (b: { ts: number; open: number; high: number; low: number; close: number }) => ({ timestamp: new Date(b.ts), open: b.open, high: b.high, low: b.low, close: b.close });

    it('a thin chart is filled from the stored 15m candles, session bars only', async () => {
      const history = HISTORY();
      const junk = [{ ts: day('05', '06:45'), open: 1608.3, high: 1608.3, low: 1608.3, close: 1608.3 }, { ts: day('07', '09:00'), open: 1608.3, high: 1626.2, low: 1608.3, close: 1626.2 }];
      const { svc, findMany } = make(history.slice(-11), [...history, ...junk].map(asRow));
      const m = await (svc as any).load('SYRMA', 'NSE', 'u', 1621.6, NOW);
      expect(findMany).toHaveBeenCalled();
      expect(m.bars.length).toBe(history.length);
      expect(m.bars.some((b: { ts: number }) => b.ts === junk[0].ts || b.ts === junk[1].ts)).toBe(false);
      expect(m.zones.length).toBeGreaterThan(0);
    });

    it('marketFor (re-entry watch, 7 Dec): loads once, caches it for check(), and serves the cache after', async () => {
      const { svc, findMany } = make(HISTORY(), []);
      const load = jest.spyOn(svc as any, 'load');
      const m = await svc.marketFor('SYRMA', 'NSE', 'u', 1621.6, NOW);
      expect(m!.zones.length).toBeGreaterThan(0);
      expect((svc as any).markets.get('NSE:SYRMA')).toBeDefined();
      await svc.marketFor('SYRMA', 'NSE', 'u', 1621.6, new Date(NOW.getTime() + 30_000));
      expect(load).toHaveBeenCalledTimes(1);
      void findMany;
    });

    it('marketFor: OI older than 30 minutes is unknown (null), never a block', async () => {
      const { svc } = make(HISTORY(), []);
      const m = (await svc.marketFor('SYRMA', 'NSE', 'u', 1621.6, NOW))!;
      const z = m.zones[0];
      (svc as any).markets.set('NSE:SYRMA', { ...(svc as any).markets.get('NSE:SYRMA'), oiAt: new Date(NOW.getTime() - 31 * 60_000), oiNow: [{ strike: 1600, ce: 1, pe: 50 }], oiBefore: [{ strike: 1600, ce: 1, pe: 100 }] });
      const stale = (await svc.marketFor('SYRMA', 'NSE', 'u', 1621.6, NOW))!;
      expect(stale.oiChange(z, true)).toBeNull();
    });

    it('a full chart does not touch the stored candles', async () => {
      const { svc, findMany } = make(HISTORY(), []);
      await (svc as any).load('SYRMA', 'NSE', 'u', 1621.6, NOW);
      expect(findMany).not.toHaveBeenCalled();
    });

    it('still too few bars: the missing weekdays are fetched from the broker one day at a time and SAVED, once at a time', async () => {
      const stored = session('12-04', 1608).map(asRow); // Friday is already stored
      const findMany = jest.fn(async () => stored);
      const createMany = jest.fn(async (q: { data: unknown[] }) => ({ count: q.data.length }));
      const prisma = { candle: { findMany, createMany }, instrument: { findMany: async () => [{ id: 'inst881', exchange: 'NSE', token: '881' }] }, $queryRaw: async () => [], optionChainSnapshot: { findMany: async () => [] } };
      const charts = { fifteen: async () => ({ exchange: 'NSE', token: '881', bars: session('12-07', 1412).slice(0, 2) }) };
      const calls: string[] = [];
      const feeds = { fetchCandleWindow: jest.fn(async (_u: string, _r: unknown, interval: string, from: Date) => {
        calls.push(`${interval} ${new Date(from.getTime() + 19_800_000).toISOString().slice(0, 16)}`);
        return session(new Date(from.getTime() + 19_800_000).toISOString().slice(5, 10), 1400).map((b) => ({ timestamp: new Date(b.ts).toISOString(), open: b.open, high: b.high, low: b.low, close: b.close, volume: 10 }));
      }) };
      const svc = new ZoneWatchService(prisma as never, charts as never, feeds as never);
      jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
      await (svc as any).load('DRREDDY', 'NSE', 'u', 1424, NOW);
      await (svc as any).load('DRREDDY', 'NSE', 'u', 1424, NOW); // a second load while it runs does not start another
      await (svc as any).backfills.get('NSE:DRREDDY');
      expect(calls[0]).toBe('FIFTEEN_MINUTE 2026-12-03T09:15'); // newest missing weekday first; Fri 4th stored, Sat/Sun skipped
      expect(calls).not.toContain('FIFTEEN_MINUTE 2026-12-04T09:15');
      expect(calls.some((c) => /12-0[56]T/.test(c))).toBe(false);
      expect(calls.length).toBe(8);
      expect(createMany).toHaveBeenCalledTimes(8);
      const first = (createMany.mock.calls[0] as unknown as [{ data: Array<Record<string, unknown>>; skipDuplicates: boolean }])[0];
      expect(first.skipDuplicates).toBe(true);
      expect(first.data[0]).toMatchObject({ instrumentId: 'inst881', timeframe: '15m' });
    });

    it('a throttled day is skipped and the other days are still fetched and saved', async () => {
      const createMany = jest.fn(async (q: { data: unknown[] }) => ({ count: q.data.length }));
      const prisma = { candle: { findMany: async () => [], createMany }, instrument: { findMany: async () => [{ id: 'i', exchange: 'NSE', token: '881' }] }, $queryRaw: async () => [], optionChainSnapshot: { findMany: async () => [] } };
      let n = 0;
      const feeds = { fetchCandleWindow: jest.fn(async (_u: string, _r: unknown, _i: string, from: Date) => {
        if (n++ === 0) throw new Error('throttled: data:null');
        return session(new Date(from.getTime() + 19_800_000).toISOString().slice(5, 10), 1400).map((b) => ({ timestamp: new Date(b.ts).toISOString(), open: b.open, high: b.high, low: b.low, close: b.close, volume: 1 }));
      }) };
      const svc = new ZoneWatchService(prisma as never, { fifteen: async () => ({ exchange: 'NSE', token: '881', bars: session('12-07', 1412).slice(0, 2) }) } as never, feeds as never);
      jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
      await (svc as any).load('DRREDDY', 'NSE', 'u', 1424, NOW);
      await (svc as any).backfills.get('NSE:DRREDDY');
      expect(feeds.fetchCandleWindow).toHaveBeenCalledTimes(8);
      expect(createMany).toHaveBeenCalledTimes(7);
    });

    it('no broker port or no user: nothing is fetched', async () => {
      const { svc } = make(session('12-07', 1412).slice(0, 2), []);
      await (svc as any).load('DRREDDY', 'NSE', 'u', 1424, NOW);
      expect((svc as any).backfills.size).toBe(0);
    });

    it('still no zones: one warning per symbol per day, not silence', async () => {
      const { svc, warn } = make(session('04', 1608).slice(0, 3), []);
      await (svc as any).load('SYRMA', 'NSE', 'u', 1621.6, NOW);
      await (svc as any).load('SYRMA', 'NSE', 'u', 1621.6, new Date(NOW.getTime() + 60_000));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/\[zones\] NSE:SYRMA.*no zones/);
    });
  });

  it('the protecting zone is never also the next zone', () => {
    const { pass } = setup('paper:1');
    pass(0, 105, 105);
    expect(pass(1, 101, 99)!.ahead).toBeNull();
  });

  it('records the zones at entry, then the contract price when the zone rule would have exited, once', async () => {
    const { svc, pass } = setup('live1');
    const sh = { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({}) };
    (svc as any).prisma = { paperExitShadow: sh, tradeTracker: { findUnique: async () => ({ entryTime: new Date(T0 + BAR) }) } };
    pass(0, 105, 105);
    await new Promise((r) => setImmediate(r));
    expect(sh.create.mock.calls[0][0].data).toMatchObject({ tradeId: 'live1', rule: 'ZONE', detail: { agree: false, behind: { lo: 100 } } });
    pass(1, 98, 98, 70, 200);
    pass(2, 97, 97, 70, 200);
    expect(sh.updateMany).toHaveBeenCalledTimes(1);
    expect(sh.updateMany.mock.calls[0][0].data).toMatchObject({ price: 42, reason: 'zone turned against the trade' });
  });

  it('a trade already running when first seen is not scored', async () => {
    const { svc, pass } = setup('live1');
    const create = jest.fn();
    (svc as any).prisma = { paperExitShadow: { findUnique: async () => null, create }, tradeTracker: { findUnique: async () => ({ entryTime: new Date(T0 - 3_600_000) }) } };
    pass(0, 105, 105);
    await new Promise((r) => setImmediate(r));
    expect(create).not.toHaveBeenCalled();
  });
});
