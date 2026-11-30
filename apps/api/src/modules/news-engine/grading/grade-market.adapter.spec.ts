import { SessionClock } from '../../market-hub/session-clock';
import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';
import { NewsImpactRepository } from '../../news-impact/news-impact.repository';
import { atrOf } from '../../news-impact/domain/reaction';
import { CandleGradeMarket, closedBarAt, GRADE_BAR_MS } from './grade-market.adapter';

const ist = (s: string) => new Date(`${s}+05:30`);
const MIN = 60_000;

interface M {
  exchange: string;
  token: string;
  ts: Date;
  open: number;
  high: number;
  low: number;
  close: number;
}

/** 1 m rows [from, to) IST on one day; close = f(minute index). */
function minutes(exchange: string, token: string, ymd: string, from: string, to: string, f: (i: number, ts: Date) => number, range = 2): M[] {
  const out: M[] = [];
  const a = ist(`${ymd}T${from}:00`).getTime();
  const b = ist(`${ymd}T${to}:00`).getTime();
  for (let t = a, i = 0; t < b; t += MIN, i++) {
    const c = f(i, new Date(t));
    out.push({ exchange, token, ts: new Date(t), open: c, high: c + range / 2, low: c - range / 2, close: c });
  }
  return out;
}

const istMin = (d: Date) => {
  const x = new Date(d.getTime() + 330 * MIN);
  return x.getUTCHours() * 60 + x.getUTCMinutes();
};

/**
 * A fake PrismaService that runs the adapter's three raw queries over in-memory 1 m rows, honouring the same
 * parameters (line, [from, to), session minutes, DESC limit / per-day aggregation) — so the spec exercises the SQL's
 * contract, not a canned answer.
 */
function fakePrisma(hub: M[], mbm: Array<M & { series: string }> = [], instruments: Array<{ name?: string; symbol: string; exchange: string; token: string; expiry?: Date }> = []) {
  const queries: string[] = [];
  const prisma = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...v: unknown[]) => {
      const sql = strings.join('?');
      queries.push(sql);
      if (/FROM candles_1m/.test(sql) && /GROUP BY/.test(sql)) {
        const [ex, token, from, before, sf, st] = v as [string, string, Date, Date, number, number];
        const rows = hub.filter((r) => r.exchange === ex && r.token === token && r.ts >= from && r.ts < before && istMin(r.ts) >= sf && istMin(r.ts) < st);
        const by = new Map<string, M[]>();
        for (const r of rows) {
          const d = new Date(r.ts.getTime() + 330 * MIN).toISOString().slice(0, 10);
          by.set(d, [...(by.get(d) ?? []), r]);
        }
        return [...by.entries()]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([d, rs]) => ({ d, high: Math.max(...rs.map((r) => r.high)), low: Math.min(...rs.map((r) => r.low)), close: rs.sort((a, b) => b.ts.getTime() - a.ts.getTime())[0].close }));
      }
      if (/FROM candles_1m/.test(sql)) {
        const [ex, token, from, to, sf, st, limit] = v as [string, string, Date, Date, number, number, number];
        return hub
          .filter((r) => r.exchange === ex && r.token === token && r.ts >= from && r.ts < to && istMin(r.ts) >= sf && istMin(r.ts) < st)
          .sort((a, b) => b.ts.getTime() - a.ts.getTime())
          .slice(0, limit);
      }
      if (/FROM mbm_bars_1m/.test(sql)) {
        const [series, from, to, sf, st, limit] = v as [string, Date, Date, number, number, number];
        return mbm
          .filter((r) => r.series === series && r.ts >= from && r.ts < to && istMin(r.ts) >= sf && istMin(r.ts) < st)
          .sort((a, b) => b.ts.getTime() - a.ts.getTime())
          .slice(0, limit);
      }
      throw new Error(`unexpected query ${sql}`);
    }),
    instrument: {
      findFirst: jest.fn(async (q: { where: { name?: string; symbol?: unknown; exchange: string; expiry?: { gte: Date } } }) => {
        const w = q.where;
        const hits = instruments
          .filter((i) => i.exchange === w.exchange)
          .filter((i) => (w.name ? i.name === w.name : true))
          .filter((i) => (typeof w.symbol === 'string' ? i.symbol === w.symbol : (w.symbol as { endsWith?: string })?.endsWith ? i.symbol.endsWith((w.symbol as { endsWith: string }).endsWith) : true))
          .filter((i) => (w.expiry ? !!i.expiry && i.expiry >= w.expiry.gte : true))
          .sort((a, b) => (a.expiry?.getTime() ?? 0) - (b.expiry?.getTime() ?? 0));
        return hits[0] ? { exchange: hits[0].exchange, token: hits[0].token } : null;
      }),
    },
  };
  return { prisma, queries };
}

const clock = new SessionClock({ holidays: MARKET_HOLIDAYS });
const NIFTY = { ex: 'NSE', token: '99926000' };
const moduleRefWith = (store: unknown) => ({ get: jest.fn((tok: unknown) => (tok === NewsImpactRepository ? store : undefined)) });
const noStore = moduleRefWith({ dailyBars: jest.fn(async () => []) });

describe('closedBarAt (leak guard, pure)', () => {
  const b = (hm: string, close: number) => ({ ts: ist(`2026-12-01T${hm}:00`).getTime(), open: close, high: close, low: close, close });
  const bars = [b('10:00', 100), b('10:15', 101), b('10:30', 102)];

  it('a bar is usable only once ts + 15 m ≤ at (bars are stamped with their START)', () => {
    expect(closedBarAt(bars, ist('2026-12-01T10:44:59'), ist('2026-12-01T09:00:00'))?.close).toBe(101);
    expect(closedBarAt(bars, ist('2026-12-01T10:45:00'), ist('2026-12-01T09:00:00'))?.close).toBe(102);
    // the 10:30 bar is in progress at 10:30 itself and at 10:44 — never returned
    expect(closedBarAt(bars, ist('2026-12-01T10:30:00'), ist('2026-12-01T09:00:00'))?.close).toBe(101);
  });

  it('notBefore: the bar must have CLOSED at or after notBefore', () => {
    expect(closedBarAt(bars, ist('2026-12-01T10:40:00'), ist('2026-12-01T10:30:00'))?.close).toBe(101); // closed 10:30
    expect(closedBarAt(bars, ist('2026-12-01T10:40:00'), ist('2026-12-01T10:31:00'))).toBeNull();
  });

  it('GRADE_BAR_MS is one 15 m bar', () => expect(GRADE_BAR_MS).toBe(15 * MIN));
});

describe('CandleGradeMarket.close15mAt', () => {
  const day = (ymd: string, base: number) => minutes(NIFTY.ex, NIFTY.token, ymd, '09:15', '15:30', (i) => base + i);

  it('never returns the bar in progress at `at`, even with some of its minutes stored', async () => {
    // Tue 1 Dec: minutes 09:15 … 10:22 stored (the 10:15 bar is half built at 10:23)
    const hub = minutes(NIFTY.ex, NIFTY.token, '2026-12-01', '09:15', '10:23', (i) => 26_000 + i);
    const { prisma } = fakePrisma(hub);
    const m = new CandleGradeMarket(prisma as never, noStore as never, clock);
    // 10:00 bar = minutes 45..59 → close at its last minute (10:14) = 26_000 + 59
    expect(await m.close15mAt('NIFTY', ist('2026-12-01T10:23:00'), ist('2026-12-01T09:00:00'))).toBe(26_059);
    // exactly at the 10:15 close boundary the 10:00 bar is the newest closed one
    expect(await m.close15mAt('NIFTY', ist('2026-12-01T10:15:00'), ist('2026-12-01T09:00:00'))).toBe(26_059);
    // a stale bar (closed before notBefore) is never used
    expect(await m.close15mAt('NIFTY', ist('2026-12-01T10:23:00'), ist('2026-12-01T10:16:00'))).toBeNull();
  });

  it('the grader reference: madeAt 10:07, at 10:15 → the 10:00 bar (closed after the view)', async () => {
    const { prisma } = fakePrisma(day('2026-12-01', 26_000));
    const m = new CandleGradeMarket(prisma as never, noStore as never, clock);
    expect(await m.close15mAt('NIFTY', ist('2026-12-01T10:15:00'), ist('2026-12-01T10:07:00'))).toBe(26_059);
  });

  it('session minutes only: pre-open and post-close copies never form a bar; weekend/holiday copies are skipped', async () => {
    const hub = [
      ...minutes(NIFTY.ex, NIFTY.token, '2026-11-27', '09:00', '09:15', () => 99_999), // Fri pre-open auction
      ...day('2026-11-27', 26_000), // Fri session: last bar 15:15 → close at 15:29 = 26_000 + 374
      ...minutes(NIFTY.ex, NIFTY.token, '2026-11-27', '15:30', '23:59', () => 11_111), // post-close flat copies
      ...minutes(NIFTY.ex, NIFTY.token, '2026-11-28', '09:15', '15:30', () => 22_222), // Saturday flat copies
    ];
    const { prisma } = fakePrisma(hub);
    const m = new CandleGradeMarket(prisma as never, noStore as never, clock);
    expect(await m.close15mAt('NIFTY', ist('2026-11-27T18:00:00'), ist('2026-11-27T09:00:00'))).toBe(26_374);
    // Sunday evening (event reference across the weekend, 7-day look-back) → Friday's last bar, not Saturday's copy
    expect(await m.close15mAt('NIFTY', ist('2026-11-29T20:00:00'), ist('2026-11-22T20:00:00'))).toBe(26_374);
    // at 09:20 Friday only the pre-open existed that morning → the 09:00 junk bucket is never a bar
    expect(await m.close15mAt('NIFTY', ist('2026-11-27T09:20:00'), ist('2026-11-27T09:00:00'))).toBeNull();
  });

  it('reads up to 21 days of 15 m history behind `at`, never further', async () => {
    const hub = [...day('2026-11-10', 25_000), ...day('2026-11-11', 25_500)];
    const { prisma } = fakePrisma(hub);
    const m = new CandleGradeMarket(prisma as never, noStore as never, clock);
    // 1 Dec evening, notBefore 1 Nov → the newest closed bar inside 21 days is 11 Nov 15:15 (20 days back)
    expect(await m.close15mAt('NIFTY', ist('2026-12-01T18:00:00'), ist('2026-11-01T00:00:00'))).toBe(25_874);
    // 3 Dec 18:00 → 11 Nov is > 21 days back: no bar
    expect(await m.close15mAt('NIFTY', ist('2026-12-03T18:00:00'), ist('2026-11-01T00:00:00'))).toBeNull();
  });

  it('NIFTY falls back to mbm_bars_1m when the hub holds nothing; stocks resolve to NSE <SYM>-EQ; MCX to the near FUT', async () => {
    const mbm = minutes('NSE', 'x', '2026-12-01', '09:15', '10:30', (i) => 26_100 + i).map((r) => ({ ...r, series: 'NIFTY' }));
    const hub = [
      ...minutes('NSE', '2885', '2026-12-01', '09:15', '10:30', (i) => 1_500 + i), // RELIANCE-EQ
      ...minutes('MCX', '470001', '2026-12-01', '09:00', '21:00', (i) => 6_000 + i), // CRUDEOIL Dec FUT
    ];
    const instruments = [
      { symbol: 'RELIANCE-EQ', exchange: 'NSE', token: '2885' },
      { name: 'CRUDEOIL', symbol: 'CRUDEOIL25NOVFUT', exchange: 'MCX', token: '460000', expiry: new Date('2026-11-19T00:00:00Z') },
      { name: 'CRUDEOIL', symbol: 'CRUDEOIL26DECFUT', exchange: 'MCX', token: '470001', expiry: new Date('2026-12-17T00:00:00Z') },
    ];
    const { prisma } = fakePrisma(hub, mbm, instruments);
    const m = new CandleGradeMarket(prisma as never, noStore as never, clock);
    expect(await m.close15mAt('NIFTY', ist('2026-12-01T10:30:00'), ist('2026-12-01T09:00:00'))).toBe(26_100 + 74);
    expect(await m.close15mAt('RELIANCE', ist('2026-12-01T10:30:00'), ist('2026-12-01T09:00:00'))).toBe(1_500 + 74);
    // MCX 20:52 → the 20:45 bar is in progress; the 20:30 bar (minutes from 09:00: 690..704) is returned
    expect(await m.close15mAt('CRUDEOIL', ist('2026-12-01T20:52:00'), ist('2026-12-01T09:00:00'))).toBe(6_000 + 704);
    expect(await m.close15mAt('NOSUCH', ist('2026-12-01T10:30:00'), ist('2026-12-01T09:00:00'))).toBeNull();
  });

  it('never throws: a failing read or bad dates → null', async () => {
    const prisma = { $queryRaw: jest.fn(async () => Promise.reject(new Error('db down'))), instrument: { findFirst: jest.fn() } };
    const m = new CandleGradeMarket(prisma as never, noStore as never, clock);
    expect(await m.close15mAt('NIFTY', ist('2026-12-01T10:30:00'), ist('2026-12-01T09:00:00'))).toBeNull();
    expect(await m.close15mAt('NIFTY', new Date(NaN), ist('2026-12-01T09:00:00'))).toBeNull();
    expect(await m.close15mAt('NIFTY', ist('2026-12-01T09:00:00'), ist('2026-12-01T10:00:00'))).toBeNull();
  });
});

describe('CandleGradeMarket.dailyAtr (Task 4 yardstick)', () => {
  it("uses news-impact's daily store first (the same atrOf as MarketCheckService)", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ high: 100 + i + 5, low: 100 + i - 5, close: 100 + i }));
    const store = { dailyBars: jest.fn(async () => rows) };
    const { prisma } = fakePrisma([]);
    const m = new CandleGradeMarket(prisma as never, moduleRefWith(store) as never, clock);
    const before = ist('2026-11-29T00:00:00');
    expect(await m.dailyAtr('BANKNIFTY', before)).toBe(atrOf(rows));
    expect(store.dailyBars).toHaveBeenCalledWith('BANKNIFTY', before, 20);
  });

  it('else builds daily bars from session 1 m rows strictly before `before` (trading days only, flat copies dropped)', async () => {
    const tok = { ex: 'NSE', token: '99926037' }; // FINNIFTY: no store rows
    const sessions = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23', '2026-11-25', '2026-11-26', '2026-11-27'];
    const hub = [
      ...sessions.flatMap((d, k) => minutes(tok.ex, tok.token, d, '09:15', '15:30', () => 24_000 + k * 10, 40 + k * 4)),
      ...minutes(tok.ex, tok.token, '2026-11-24', '09:15', '15:30', () => 30_000, 0), // NSE holiday copy (flat) — dropped
      ...minutes(tok.ex, tok.token, '2026-11-30', '09:15', '15:30', () => 50_000, 900), // on `before`'s day — excluded
    ];
    const { prisma } = fakePrisma(hub);
    const m = new CandleGradeMarket(prisma as never, noStore as never, clock);
    const expected = atrOf(sessions.map((_, k) => ({ high: 24_000 + k * 10 + (40 + k * 4) / 2, low: 24_000 + k * 10 - (40 + k * 4) / 2, close: 24_000 + k * 10 })));
    expect(await m.dailyAtr('FINNIFTY', ist('2026-11-30T00:00:00'))).toBe(expected);
  });

  it('null when nothing is known (never throws)', async () => {
    const { prisma } = fakePrisma([]);
    const m = new CandleGradeMarket(prisma as never, noStore as never, clock);
    expect(await m.dailyAtr('FINNIFTY', ist('2026-11-30T00:00:00'))).toBeNull();
    expect(await m.dailyAtr('NOSUCH', ist('2026-11-30T00:00:00'))).toBeNull();
  });
});

describe('final fix I4: CandleGradeMarket.recentlyPriced (a view only on a line grading can read)', () => {
  it('keeps underlyings with stored session bars in the last 2 sessions (candles_1m, else mbm); drops stale / unknown lines', async () => {
    const hub = [
      ...minutes(NIFTY.ex, NIFTY.token, '2026-11-30', '09:15', '09:45', (i) => 26_000 + i), // Mon 30 Nov
      ...minutes('NSE', '2885', '2026-11-20', '09:15', '09:45', (i) => 1_500 + i), // RELIANCE: Fri 20 Nov only
    ];
    const mbm = minutes('NSE', '99926009', '2026-11-27', '09:15', '09:45', (i) => 59_000 + i).map((r) => ({ ...r, series: 'BANKNIFTY' })); // Fri 27 Nov
    const { prisma } = fakePrisma(hub, mbm, [{ symbol: 'RELIANCE-EQ', exchange: 'NSE', token: '2885' }]);
    const m = new CandleGradeMarket(prisma as never, noStore as never, clock);
    const now = ist('2026-12-01T10:00:00'); // Tue: the last 2 sessions are Fri 27 and Mon 30 Nov (+ today)
    const got = await m.recentlyPriced(['NIFTY', 'banknifty', 'RELIANCE', 'NOSUCHNAME'], now);
    expect([...got].sort()).toEqual(['BANKNIFTY', 'NIFTY']);
  });

  it('a failed read leaves the name out (never throws)', async () => {
    const prisma = { $queryRaw: jest.fn(async () => Promise.reject(new Error('db down'))), instrument: { findFirst: jest.fn(async () => null) } };
    const m = new CandleGradeMarket(prisma as never, noStore as never, clock);
    expect([...(await m.recentlyPriced(['NIFTY'], ist('2026-12-01T10:00:00')))]).toEqual([]);
  });
});
