import { gzipSync } from 'zlib';
import { MarketSheetService } from './market-sheet.service';

const days = Array.from({ length: 60 }, (_, i) => ({ d: String(20260100 + i), h: 102, l: 98, c: 100 }));
const signal = { underlying: 'TCS', instrumentKind: 'CE', side: 'BUY', entryLow: 40, entryHigh: 40, sl: 30, targets: [60] };

function make(row: unknown = { data: gzipSync(JSON.stringify({ days })) }) {
  const prisma = { swingPlanSeries: { findUnique: jest.fn(async () => row) } };
  return { svc: new MarketSheetService(prisma as never), find: prisma.swingPlanSeries.findUnique };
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
});
