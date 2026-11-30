import { DeskMarketAdapter } from '../../desk-manager/adapters/desk-market.adapter';
import { NewsImpactRepository } from '../../news-impact/news-impact.repository';
import { SETUP_WATCH_MARKET } from '../../ai-setups/services/setup-watch.service';
import { SIGNAL_INFO_BARS } from '../../signal-intake/services/signal-outcome.service';
import { MarketCheckService, lastSessionEnded, marketCheckClock, moveInAtr, oiChangeOf, trendTag } from './market-check.service';

const NOW = new Date('2026-11-27T06:30:00.000Z'); // Fri 12:00 IST
const SINCE = new Date('2026-11-27T04:00:00.000Z'); // Fri 09:30 IST

/** Six flat days: every true range is 2 → ATR 2. */
const FLAT_DAYS = Array.from({ length: 6 }, () => ({ high: 101, low: 99, close: 100 }));

type Fakes = {
  desk?: Partial<Record<'priceAt' | 'trend15m' | 'ltp', jest.Mock>> | null;
  impact?: { dailyBars: jest.Mock } | null;
  watch?: { underlyingRef: jest.Mock } | null;
  info?: { daily: jest.Mock } | null;
  oi?: { now_sum: number | null; then_sum: number | null } | null;
  vix?: number | null;
  /** Last mbm bar close of the anchor session (the 15m-bar fallback when no desk bar). */
  anchorClose?: number | null;
  sqlThrows?: boolean;
};

function make(f: Fakes) {
  const tokens = new Map<unknown, unknown>([
    [DeskMarketAdapter, f.desk === undefined ? null : f.desk],
    [NewsImpactRepository, f.impact === undefined ? null : f.impact],
    [SETUP_WATCH_MARKET, f.watch ?? null],
    [SIGNAL_INFO_BARS, f.info ?? null],
  ]);
  const moduleRef = {
    get: jest.fn((token: unknown, opts: { strict: boolean }) => {
      expect(opts).toEqual({ strict: false });
      const v = tokens.get(token);
      if (!v) throw new Error('not found');
      return v;
    }),
  };
  const queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
    if (f.sqlThrows) throw new Error('db down');
    const sql = strings.join('?');
    if (sql.includes('INDIAVIX')) return f.vix == null ? [] : [{ close: f.vix }];
    if (sql.includes('oi_snapshots')) return f.oi ? [f.oi] : [];
    if (sql.includes('mbm_bars_1m')) return f.anchorClose == null ? [] : [{ close: f.anchorClose }];
    return [];
  });
  const svc = new MarketCheckService(moduleRef as any, { $queryRaw: queryRaw } as any);
  return { svc, moduleRef, queryRaw };
}

describe('pure helpers', () => {
  it('moveInAtr is the signed move in ATRs, 2 dp; null without both prices or a positive ATR', () => {
    expect(moveInAtr(100, 103, 2)).toBe(1.5);
    expect(moveInAtr(100, 97.5, 2)).toBe(-1.25);
    expect(moveInAtr(null, 103, 2)).toBeNull();
    expect(moveInAtr(100, null, 2)).toBeNull();
    expect(moveInAtr(100, 103, null)).toBeNull();
    expect(moveInAtr(100, 103, 0)).toBeNull();
  });

  it('trendTag reads the desk trend text', () => {
    expect(trendTag('UP (15m close 1 vs EMA20 0.9, EMA rising)')).toBe('UP');
    expect(trendTag('DOWN (x)')).toBe('DOWN');
    expect(trendTag('FLAT (x)')).toBe('FLAT');
    expect(trendTag(null)).toBeNull();
    expect(trendTag('garbage')).toBeNull();
  });

  it('oiChangeOf is the fractional change, null without a positive baseline', () => {
    expect(oiChangeOf(1000, 1250)).toBe(0.25);
    expect(oiChangeOf(1000, 900)).toBe(-0.1);
    expect(oiChangeOf(0, 900)).toBeNull();
    expect(oiChangeOf(null, 900)).toBeNull();
    expect(oiChangeOf(1000, null)).toBeNull();
  });
});

describe('final fix I2: a news market check never feeds the desk pre-warm', () => {
  it('every desk read is untracked ({ track: false })', async () => {
    const priceAt = jest.fn(async (_u: string, at: Date) => (at.getTime() === SINCE.getTime() ? 100 : 103));
    const trend15m = jest.fn(async () => 'UP (x)');
    const ltp = jest.fn(async () => null);
    const { svc } = make({ desk: { priceAt, trend15m, ltp }, impact: { dailyBars: jest.fn(async () => FLAT_DAYS) }, vix: 14 });
    await svc.check('NIFTY', SINCE, NOW);
    expect(priceAt.mock.calls.length).toBeGreaterThan(0);
    expect(trend15m.mock.calls.length).toBeGreaterThan(0);
    for (const c of [...priceAt.mock.calls, ...trend15m.mock.calls, ...ltp.mock.calls] as unknown[][]) expect(c[2]).toEqual({ track: false });
  });

  it('with the real DeskMarketAdapter: the checked underlying is not in the next pre-warm', async () => {
    const reliance = { exchange: 'NSE', token: '2885', symbol: 'RELIANCE-EQ' };
    const watch = {
      underlyingRef: jest.fn(async (u: string) => (u === 'RELIANCE' ? reliance : null)),
      ltps: jest.fn(async () => new Map<string, number>()),
      bars15m: jest.fn(async () => []),
      master: jest.fn(async () => []),
      isOpen: jest.fn(() => true),
      minutesToClose: jest.fn(() => 60),
    };
    const info = { daily: jest.fn(async () => []), intraday15m: jest.fn(async () => []) };
    const adapter = new DeskMarketAdapter(watch as never, { getLevels: jest.fn(() => null) } as never, {} as never, { mode: 'shadow' } as never, { get: jest.fn(() => info) } as never);
    adapter.clock = () => NOW.getTime();
    const { svc } = make({ desk: adapter as never, impact: { dailyBars: jest.fn(async () => FLAT_DAYS) }, vix: 14 });
    await svc.check('RELIANCE', SINCE, NOW);
    expect(watch.underlyingRef).toHaveBeenCalled(); // the check did read through the adapter
    expect(await adapter.prewarm([])).not.toContain('RELIANCE');
  });
});

describe('MarketCheckService.check', () => {
  it('ATR-normalised move since the story, 15m trend tag, near-strike OI change and VIX', async () => {
    const priceAt = jest.fn(async (_u: string, at: Date) => (at.getTime() === SINCE.getTime() ? 100 : 103));
    const dailyBars = jest.fn(async () => FLAT_DAYS);
    const { svc, queryRaw } = make({
      desk: { priceAt, trend15m: jest.fn(async () => 'UP (15m close 103 vs EMA20 101, EMA rising)'), ltp: jest.fn(async () => null) },
      impact: { dailyBars },
      oi: { now_sum: 1_200_000, then_sum: 1_000_000 },
      vix: 14.2,
    });
    const r = await svc.check('nifty', SINCE, NOW);
    expect(r).toMatchObject({ underlying: 'NIFTY', moveAtr: 1.5, trend15m: 'UP', oiChangeNear: 0.2, vix: 14.2, asOf: NOW.toISOString() });
    expect(r.missing).toEqual([]);
    // ATR from the sessions BEFORE the story's IST day (no reaction inside the yardstick).
    expect(dailyBars).toHaveBeenCalledWith('NIFTY', new Date('2026-11-26T18:30:00.000Z'), 20);
    // The near strikes are ±2 % of the price now.
    const oiCall = queryRaw.mock.calls.find((c) => (c[0] as unknown as string[]).join('?').includes('oi_snapshots'))!;
    expect(oiCall.slice(1)).toEqual(expect.arrayContaining([103 * 0.98, 103 * 1.02]));
  });

  it('missing OI → null (no snapshots, or no common contracts / zero baseline); missing VIX → null', async () => {
    const desk = { priceAt: jest.fn(async (_u: string, at: Date) => (at.getTime() === SINCE.getTime() ? 100 : 98)), trend15m: jest.fn(async () => 'DOWN (x)') };
    const a = await make({ desk, impact: { dailyBars: jest.fn(async () => FLAT_DAYS) }, oi: null, vix: null }).svc.check('NIFTY', SINCE, NOW);
    expect(a.oiChangeNear).toBeNull();
    expect(a.vix).toBeNull();
    expect(a.moveAtr).toBe(-1);
    expect(a.trend15m).toBe('DOWN');
    expect(a.missing).toEqual(expect.arrayContaining(['oi', 'vix']));
    const b = await make({ desk, impact: { dailyBars: jest.fn(async () => FLAT_DAYS) }, oi: { now_sum: null, then_sum: null }, vix: 13 }).svc.check('NIFTY', SINCE, NOW);
    expect(b.oiChangeNear).toBeNull();
    expect(b.vix).toBe(13);
  });

  it('no bar at the story: anchor = the last 15m bar close of the last finished session (desk bars), never a daily close', async () => {
    const days = [...FLAT_DAYS.slice(0, 5), { high: 101, low: 99, close: 97 }];
    const THU_CLOSE = new Date('2026-11-26T10:00:00.000Z'); // Thu 15:30 IST
    const priceAt = jest.fn(async (_u: string, at: Date) => (at.getTime() === THU_CLOSE.getTime() ? 99 : at.getTime() === NOW.getTime() ? 102 : null));
    const { svc } = make({ desk: { priceAt, trend15m: jest.fn(async () => 'FLAT (x)') }, impact: { dailyBars: jest.fn(async () => days) }, anchorClose: 50 });
    const r = await svc.check('NIFTY', SINCE, NOW);
    expect(r.moveAtr).toBe(1.5); // (102 − 99) / 2 — not the daily close 97, not the mbm 50
    expect(r.missing).not.toContain('anchor');
  });

  it('no desk bar for the anchor session: the mbm bars of that session; neither → `anchor` missing (no daily-close fallback)', async () => {
    const days = [...FLAT_DAYS.slice(0, 5), { high: 101, low: 99, close: 97 }];
    const priceAt = jest.fn(async (_u: string, at: Date) => (at.getTime() === NOW.getTime() ? 102 : null));
    const m = make({ desk: { priceAt, trend15m: jest.fn(async () => 'FLAT (x)') }, impact: { dailyBars: jest.fn(async () => days) }, anchorClose: 98 });
    expect((await m.svc.check('NIFTY', SINCE, NOW)).moveAtr).toBe(2);
    const mbmCall = m.queryRaw.mock.calls.find((c) => {
      const s = (c[0] as unknown as string[]).join('?');
      return s.includes('mbm_bars_1m') && !s.includes('INDIAVIX');
    })!;
    expect(mbmCall.slice(1)).toEqual(expect.arrayContaining(['NIFTY', 'EQ_NIFTY', new Date('2026-11-25T18:30:00.000Z'), new Date('2026-11-26T10:00:00.000Z')]));
    const none = await make({ desk: { priceAt, trend15m: jest.fn(async () => 'FLAT (x)') }, impact: { dailyBars: jest.fn(async () => days) } }).svc.check('NIFTY', SINCE, NOW);
    expect(none.moveAtr).toBe(0);
    expect(none.missing).toEqual(expect.arrayContaining(['anchor', 'price']));
  });

  it('no daily bars in the stores (MCX / FINNIFTY): ATR from the broker daily loader, once per story day', async () => {
    const info = {
      daily: jest.fn(async () => [
        ...['2026-11-19', '2026-11-20', '2026-11-21', '2026-11-24', '2026-11-25', '2026-11-26'].map((day) => ({ day, high: 6010, low: 5990, close: 6000 })),
        { day: '2026-11-27', high: 9999, low: 1, close: 5000 }, // the story's own day: never used
      ]),
    };
    const watch = { underlyingRef: jest.fn(async () => ({ exchange: 'MCX', token: '1', symbol: 'CRUDEOIL' })) };
    const desk = { priceAt: jest.fn(async (_u: string, at: Date) => (at.getTime() === SINCE.getTime() ? 6000 : 6030)), trend15m: jest.fn(async () => null) };
    const { svc } = make({ desk, impact: { dailyBars: jest.fn(async () => []) }, watch, info });
    const r = await svc.check('CRUDEOIL', SINCE, NOW);
    expect(r.moveAtr).toBe(1.5); // 30 / ATR 20
    expect(r.trend15m).toBe('FLAT'); // unknown trend reads as FLAT, flagged missing
    expect(r.missing).toContain('trend');
    await svc.check('CRUDEOIL', SINCE, NOW);
    expect(info.daily).toHaveBeenCalledTimes(1);
  });

  it('never throws: no desk adapter, no repo, database down → zero move, FLAT, nulls, all flagged missing', async () => {
    const { svc } = make({ desk: null, impact: null, sqlThrows: true });
    const r = await svc.check('BANKNIFTY', SINCE, NOW);
    expect(r).toEqual({ underlying: 'BANKNIFTY', moveAtr: 0, trend15m: 'FLAT', oiChangeNear: null, vix: null, asOf: NOW.toISOString(), missing: expect.arrayContaining(['price', 'atr', 'trend', 'oi', 'vix']) });
  });

  it('never throws when a read rejects', async () => {
    const boom = jest.fn(async () => {
      throw new Error('x');
    });
    const { svc } = make({ desk: { priceAt: boom, trend15m: boom, ltp: boom }, impact: { dailyBars: boom }, vix: 12 });
    const r = await svc.check('NIFTY', SINCE, NOW);
    expect(r.moveAtr).toBe(0);
    expect(r.vix).toBe(12);
  });

  it('time box: a hung read is dropped at the budget, the rest is returned', async () => {
    const hang = () => new Promise<never>(() => undefined);
    const { svc } = make({ desk: { priceAt: jest.fn(hang), trend15m: jest.fn(async () => 'UP (x)') }, impact: { dailyBars: jest.fn(async () => FLAT_DAYS) }, vix: 15 });
    svc.budgetMs = 80;
    const t0 = Date.now();
    const r = await svc.check('NIFTY', SINCE, NOW);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r).toMatchObject({ moveAtr: 0, trend15m: 'UP', vix: 15 });
    expect(r.missing).toContain('price');
  });

  it('price now falls back to the live price when no closed bar is within 2 h', async () => {
    const { svc } = make({
      desk: { priceAt: jest.fn(async (_u: string, at: Date) => (at.getTime() === SINCE.getTime() ? 100 : null)), trend15m: jest.fn(async () => 'UP (x)'), ltp: jest.fn(async () => 101) },
      impact: { dailyBars: jest.fn(async () => FLAT_DAYS) },
    });
    expect((await svc.check('NIFTY', SINCE, NOW)).moveAtr).toBe(0.5);
  });
});

describe('review round 1', () => {
  const desk = () => ({ priceAt: jest.fn(async () => null), trend15m: jest.fn(async () => 'UP (x)'), ltp: jest.fn(async () => 103) });
  const oiCall = (q: jest.Mock) => q.mock.calls.find((c) => (c[0] as unknown as string[]).join('?').includes('oi_snapshots'));

  it('I1: NSE story at 19:00 IST with no bar → anchor = that day\'s 15:30 close (rows up to the next IST midnight)', async () => {
    const days = [...FLAT_DAYS.slice(0, 5), { high: 101, low: 99, close: 99 }];
    const dailyBars = jest.fn(async () => days);
    const d = desk();
    const THU_CLOSE = new Date('2026-11-26T10:00:00.000Z'); // Thu 15:30 IST
    d.priceAt.mockImplementation((async (_u: string, at: Date) => (at.getTime() === THU_CLOSE.getTime() ? 99 : null)) as any);
    const { svc } = make({ desk: d, impact: { dailyBars } });
    const since = new Date('2026-11-26T13:30:00.000Z'); // Thu 19:00 IST
    const r = await svc.check('NIFTY', since, NOW);
    expect(dailyBars).toHaveBeenCalledWith('NIFTY', new Date('2026-11-26T18:30:00.000Z'), 20); // Fri 00:00 IST: Thu's session included
    expect(d.priceAt).toHaveBeenCalledWith('NIFTY', THU_CLOSE, { track: false });
    expect(r.moveAtr).toBe(2); // (103 − 99) / 2
  });

  it('I1: mid-session story with no bar → the previous session; holiday skipped; weekend → Friday', async () => {
    const cases: Array<[string, string, string]> = [
      ['NIFTY', '2026-11-26T05:30:00.000Z', '2026-11-25T18:30:00.000Z'], // Thu 11:00 IST → Wed's session
      ['NIFTY', '2026-11-25T02:30:00.000Z', '2026-11-23T18:30:00.000Z'], // Wed 08:00 IST, Tue 24 Nov holiday → Mon's
      ['NIFTY', '2026-11-29T04:30:00.000Z', '2026-11-27T18:30:00.000Z'], // Sun → Fri's
      ['CRUDEOIL', '2026-11-26T14:30:00.000Z', '2026-11-25T18:30:00.000Z'], // MCX at 20:00 IST still open → Wed's
    ];
    for (const [u, s, before] of cases) {
      const dailyBars = jest.fn(async (_u: string, _before: Date, _days?: number) => FLAT_DAYS);
      await make({ desk: desk(), impact: { dailyBars } }).svc.check(u, new Date(s), NOW);
      expect([u, s, dailyBars.mock.calls[0][1]]).toEqual([u, s, new Date(before)]);
    }
  });

  it('I3: cold underlyings beyond maxColdFetchesPerTick skip the desk reads (price missing); warm ones and beginTick() reset', async () => {
    const d = desk();
    const { svc } = make({ desk: d, impact: { dailyBars: jest.fn(async () => FLAT_DAYS) }, anchorClose: 100 });
    svc.wallClock = () => NOW.getTime();
    expect(svc.maxColdFetchesPerTick).toBe(3);
    svc.maxColdFetchesPerTick = 1;
    svc.beginTick();
    await svc.check('NIFTY', SINCE, NOW);
    const calls = d.priceAt.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    const b = await svc.check('BANKNIFTY', SINCE, NOW);
    expect(d.priceAt.mock.calls.length).toBe(calls);
    expect(d.trend15m).toHaveBeenCalledTimes(1);
    expect(b.missing).toEqual(expect.arrayContaining(['price', 'trend']));
    expect(svc.coldFetchesLeft()).toBe(0);
    await svc.check('NIFTY', SINCE, NOW); // warm: allowed
    expect(d.priceAt.mock.calls.length).toBeGreaterThan(calls);
    svc.beginTick();
    expect(svc.coldFetchesLeft()).toBe(1);
    const b2 = await svc.check('BANKNIFTY', SINCE, NOW);
    expect(b2.missing).not.toContain('price');
  });

  it('OI: venue open → the now-side snapshot must be ≤ 30 min old; closed → 4 days; next expiry from the day after today', async () => {
    const open = make({ desk: desk(), impact: { dailyBars: jest.fn(async () => FLAT_DAYS) }, oi: { now_sum: 10, then_sum: 10 } });
    await open.svc.check('NIFTY', SINCE, NOW); // Fri 12:00 IST
    const vals = oiCall(open.queryRaw)!.slice(1);
    expect(vals).toEqual(expect.arrayContaining([new Date(NOW.getTime() - 30 * 60_000), new Date('2026-11-27T18:30:00.000Z'), 'NFO']));
    const sun = new Date('2026-11-29T05:00:00.000Z');
    const closed = make({ desk: desk(), impact: { dailyBars: jest.fn(async () => FLAT_DAYS) }, oi: { now_sum: 10, then_sum: 10 } });
    await closed.svc.check('NIFTY', SINCE, sun);
    expect(oiCall(closed.queryRaw)!.slice(1)).toEqual(expect.arrayContaining([new Date(sun.getTime() - 4 * 86_400_000)]));
  });

  it('OI: option queries filter by the expected exchange (BFO for SENSEX / BANKEX, MCX for commodities, NFO else)', async () => {
    for (const [u, ex] of [
      ['SENSEX', 'BFO'],
      ['BANKEX', 'BFO'],
      ['CRUDEOIL', 'MCX'],
      ['GOLDM', 'MCX'],
      ['RELIANCE', 'NFO'],
    ]) {
      const m = make({ desk: desk(), impact: { dailyBars: jest.fn(async () => FLAT_DAYS) }, oi: { now_sum: 10, then_sum: 10 } });
      await m.svc.check(u, SINCE, NOW);
      expect([u, oiCall(m.queryRaw)!.slice(1)]).toEqual([u, expect.arrayContaining([ex])]);
    }
  });

  it('dailyBars resolving null never loses the yardstick: the broker daily fallback still runs', async () => {
    const info = { daily: jest.fn(async () => ['2026-11-19', '2026-11-20', '2026-11-21', '2026-11-24', '2026-11-25', '2026-11-26'].map((day) => ({ day, high: 101, low: 99, close: 100 }))) };
    const { svc } = make({
      desk: { priceAt: jest.fn(async (_u: string, at: Date) => (at.getTime() === SINCE.getTime() ? 100 : 103)), trend15m: jest.fn(async () => 'UP (x)') },
      impact: { dailyBars: jest.fn(async () => null) },
      watch: { underlyingRef: jest.fn(async () => ({ exchange: 'NSE', token: '1', symbol: 'X' })) },
      info,
    });
    expect((await svc.check('NIFTY', SINCE, NOW)).moveAtr).toBe(1.5);
  });
});

describe('review round 2', () => {
  const IST = (hhmm: string) => new Date(`2026-11-27T${hhmm}:00.000+05:30`).getTime();
  const desk = () => ({ priceAt: jest.fn(async () => 100), trend15m: jest.fn(async () => 'UP (x)') });

  it('(1) warm = last read in the SAME closed-15m slot: read 10:12, check 10:16 → cold (counts against the budget)', async () => {
    const d = desk();
    const { svc } = make({ desk: d, impact: { dailyBars: jest.fn(async () => FLAT_DAYS) } });
    svc.maxColdFetchesPerTick = 1;
    svc.beginTick();
    let t = IST('10:12');
    svc.wallClock = () => t;
    await svc.check('NIFTY', SINCE, NOW); // cold, spends the budget
    t = IST('10:14');
    await svc.check('NIFTY', SINCE, NOW); // same 10:00–10:15 slot → warm
    const calls = d.priceAt.mock.calls.length;
    t = IST('10:16');
    const r = await svc.check('NIFTY', SINCE, NOW); // new slot → cold, no budget left
    expect(d.priceAt.mock.calls.length).toBe(calls);
    expect(r.missing).toContain('price');
  });

  it('(2) a failed / empty broker daily ATR lookup is negative-cached for 10 min (warm names too)', async () => {
    const info = { daily: jest.fn(async () => []) };
    const watch = { underlyingRef: jest.fn(async () => ({ exchange: 'MCX', token: '1', symbol: 'CRUDEOIL' })) };
    const { svc } = make({ desk: desk(), impact: { dailyBars: jest.fn(async () => []) }, watch, info });
    let t = IST('10:01');
    svc.wallClock = () => t;
    await svc.check('CRUDEOIL', SINCE, NOW);
    await svc.check('CRUDEOIL', SINCE, NOW);
    t = IST('10:10');
    svc.beginTick();
    await svc.check('CRUDEOIL', SINCE, NOW);
    expect(info.daily).toHaveBeenCalledTimes(1);
    t = IST('10:12');
    svc.beginTick();
    await svc.check('CRUDEOIL', SINCE, NOW);
    expect(info.daily).toHaveBeenCalledTimes(2);
  });

  it('(4) the clock carries HUB_MCX_LATE_CLOSE like the other modules', async () => {
    const at = new Date('2026-11-26T18:10:00.000Z'); // Thu 23:40 IST
    const plain = make({}).svc;
    const prev = process.env.HUB_MCX_LATE_CLOSE;
    process.env.HUB_MCX_LATE_CLOSE = '2026-11-02:2027-03-08';
    try {
      const late = make({}).svc;
      expect(lastSessionEnded(late.clock, 'MCX', at)?.ymd).toBe('2026-11-25'); // closes 23:55 → not ended yet
    } finally {
      if (prev === undefined) delete process.env.HUB_MCX_LATE_CLOSE;
      else process.env.HUB_MCX_LATE_CLOSE = prev;
    }
    expect(marketCheckClock('').tradingWindow('MCX', at)?.closeMin).toBe(23 * 60 + 30);
    expect(lastSessionEnded(marketCheckClock(''), 'MCX', at)?.ymd).toBe('2026-11-26');
    void plain;
  });
});
