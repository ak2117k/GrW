import { DeskMarketAdapter } from '../../desk-manager/adapters/desk-market.adapter';
import { NewsImpactRepository } from '../../news-impact/news-impact.repository';
import { SETUP_WATCH_MARKET } from '../../ai-setups/services/setup-watch.service';
import { SIGNAL_INFO_BARS } from '../../signal-intake/services/signal-outcome.service';
import { MarketCheckService, moveInAtr, oiChangeOf, trendTag } from './market-check.service';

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

  it('story older than the 15m cache: price at the story = the previous session close from the daily bars', async () => {
    const days = [...FLAT_DAYS.slice(0, 5), { high: 101, low: 99, close: 99 }];
    const { svc } = make({
      desk: { priceAt: jest.fn(async (_u: string, at: Date) => (at.getTime() === SINCE.getTime() ? null : 102)), trend15m: jest.fn(async () => 'FLAT (x)') },
      impact: { dailyBars: jest.fn(async () => days) },
    });
    const r = await svc.check('NIFTY', SINCE, NOW);
    // ATR of those rows: TRs 2,2,2,2,2 → 2; move (102 − 99) / 2.
    expect(r.moveAtr).toBe(1.5);
    expect(r.trend15m).toBe('FLAT');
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
