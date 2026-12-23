import { gzipSync } from 'zlib';
import { MarketSheetService } from './market-sheet.service';

const days = Array.from({ length: 60 }, (_, i) => ({ d: String(20260100 + i), h: 102, l: 98, c: 100 }));
const signal = { underlying: 'TCS', instrumentKind: 'CE', side: 'BUY', entryLow: 40, entryHigh: 40, sl: 30, targets: [60] };

function make(row: unknown = { data: gzipSync(JSON.stringify({ days })) }) {
  const prisma = {
    swingPlanSeries: { findUnique: jest.fn(async () => row) },
    instrument: { findFirst: jest.fn(async (): Promise<unknown> => null), findMany: jest.fn(async (_q: unknown): Promise<unknown[]> => []) },
    $queryRaw: jest.fn(async (): Promise<unknown[]> => []),
  };
  const oi = { read: jest.fn(async (..._a: unknown[]) => ({ status: 'present', pcr: 1.2 })) };
  return { svc: new MarketSheetService(prisma as never, oi as never), find: prisma.swingPlanSeries.findUnique, prisma, oi };
}
const T = new Date('2026-12-23T05:00:00Z');

describe('MarketSheetService', () => {
  const OLD = process.env.MARKET_SHEET;
  beforeEach(() => void (process.env.MARKET_SHEET = 'shadow'));
  afterAll(() => { if (OLD === undefined) delete process.env.MARKET_SHEET; else process.env.MARKET_SHEET = OLD; });

  it('off by default: null and no read', async () => {
    delete process.env.MARKET_SHEET;
    const t = make();
    expect(await t.svc.forSignal(signal, 100, T)).toBeNull();
    expect(t.find).not.toHaveBeenCalled();
  });

  it('gives levels at the live price with the message clues', async () => {
    const r = await make().svc.forSignal(signal, 100, T);
    expect(r).toMatchObject({ mode: 'shadow', levels: { status: 'present', price: 100, priceFrom: 'live', asOf: '20260159', support: 98, resistance: 102 }, clues: { sl: 30 } });
  });

  it('carries the OI for the expiry the message names, even when the levels fail', async () => {
    const t = make(null);
    expect(await t.svc.forSignal({ ...signal, expiry: '2026-12-31' }, 100, T)).toMatchObject({ levels: { status: 'unavailable' }, oi: { status: 'present', pcr: 1.2 } });
    expect(t.oi.read).toHaveBeenCalledWith('TCS', '2026-12-31', 100, T);
  });

  describe('the plan', () => {
    const contract = { price: 5, tick: 0.05, expiry: '2027-01-26' };
    const call = { ...signal, strike: 100, entryLow: 5, entryHigh: 5, sl: null, targets: [9] };

    it('fills what the message leaves out, from the sheet\'s own lines', async () => {
      expect(await make().svc.forSignal(call, 100, T, contract)).toMatchObject({ plan: { sl: { from: 'level' }, targets: { values: [9], from: 'message' } } });
    });
    it('is absent without the contract\'s price or without a live price: lines are not compared with yesterday\'s close', async () => {
      expect(await make().svc.forSignal(call, 100, T)).not.toHaveProperty('plan');
      expect(await make().svc.forSignal(call, null, T, contract)).not.toHaveProperty('plan');
    });
    it('without levels it still says what it has', async () => {
      expect(await make(null).svc.forSignal(call, 100, T, contract)).toMatchObject({ plan: { sl: { from: 'guess' } } });
    });
  });

  it('no live price → the last close, and it says so', async () => {
    expect(await make().svc.forSignal(signal, null, T)).toMatchObject({ levels: { price: 100, priceFrom: 'last close' } });
  });

  it('an unknown name or a failed read is unavailable with the reason, and the clues still come', async () => {
    expect(await make(null).svc.forSignal(signal, 100, T)).toMatchObject({ levels: { status: 'unavailable', reason: expect.stringContaining('TCS') }, clues: { sl: 30 } });
    const t = make();
    t.find.mockRejectedValueOnce(new Error('db down'));
    expect(await t.svc.forSignal(signal, 100, T)).toMatchObject({ levels: { status: 'unavailable', reason: 'db down' } });
  });

  it('reads a stock once an hour, but a failure is tried again at once', async () => {
    const t = make();
    await t.svc.forSignal(signal, 100, T);
    await t.svc.forSignal(signal, 101, T);
    expect(t.find).toHaveBeenCalledTimes(1);
    await t.svc.forSignal(signal, 101, new Date(T.getTime() + 61 * 60_000));
    expect(t.find).toHaveBeenCalledTimes(2);
    const u = make(null);
    await u.svc.forSignal(signal, 100, T);
    await u.svc.forSignal(signal, 100, T);
    expect(u.find).toHaveBeenCalledTimes(2);
  });

  it('an index is read from the recorded minute prices, never as a stock', async () => {
    const t = make(null);
    t.prisma.$queryRaw.mockResolvedValue(days.map((b) => ({ ...b, token: '99926000' })));
    expect(await t.svc.forSignal({ ...signal, underlying: 'NIFTY' }, 100, T)).toMatchObject({ levels: { status: 'present', support: 98 } });
    expect(t.find).not.toHaveBeenCalled();
  });

  it('a commodity uses its futures; a mini with too little history uses the big contract', async () => {
    const t = make(null);
    t.prisma.instrument.findMany.mockImplementation(async (q: unknown) => {
      const name = (q as { where: { name: string } }).where.name;
      return name === 'TCS' ? [] : [{ token: name, expiry: new Date('2027-01-19T00:00:00Z') }];
    });
    t.prisma.$queryRaw.mockResolvedValueOnce(days.slice(0, 3).map((b) => ({ ...b, token: 'CRUDEOILM' }))).mockResolvedValueOnce([]).mockResolvedValueOnce(days.map((b) => ({ ...b, token: 'CRUDEOIL' })));
    expect(await t.svc.forSignal({ ...signal, underlying: 'CRUDEOILM' }, 100, T)).toMatchObject({ levels: { status: 'present', from: 'CRUDEOIL' } });
  });

  describe('today', () => {
    // T is 10:30 IST: the 10:15 candle has closed, the 10:30 one has not.
    const bars = [{ d: '20261223', t: '10:00', o: 99, h: 103, l: 97, c: 101 }, { d: '20261223', t: '10:15', o: 101, h: 104, l: 100, c: 102 }];

    it('prepare() makes the page ready; the signal then reads nothing more for it', async () => {
      const t = make();
      t.prisma.instrument.findFirst.mockResolvedValue({ exchange: 'NSE', token: '11536' });
      t.prisma.$queryRaw.mockResolvedValueOnce(bars);
      await t.svc.prepare('TCS', T);
      const reads = [t.find.mock.calls.length, t.prisma.$queryRaw.mock.calls.length];
      expect(await t.svc.forSignal(signal, 100, new Date(T.getTime() + 5 * 60_000))).toMatchObject({ today: { status: 'present', lastCandle: '10:15', high: 104, low: 97, last: 102 } });
      expect([t.find.mock.calls.length, t.prisma.$queryRaw.mock.calls.length]).toEqual(reads);
    });

    it('a page older than the next candle is read again', async () => {
      const t = make();
      t.prisma.instrument.findFirst.mockResolvedValue({ exchange: 'NSE', token: '11536' });
      t.prisma.$queryRaw.mockResolvedValue(bars);
      await t.svc.prepare('TCS', T);
      await t.svc.forSignal(signal, 100, new Date(T.getTime() + 17 * 60_000));
      expect(t.prisma.$queryRaw).toHaveBeenCalledTimes(2);
    });

    it('nothing recorded today → unavailable with the reason; levels still come', async () => {
      expect(await make().svc.forSignal(signal, 100, T)).toMatchObject({ levels: { status: 'present' }, today: { status: 'unavailable', reason: expect.stringContaining('TCS') } });
    });
  });
});
