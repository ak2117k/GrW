import { MarketSheetRefresherService } from './market-sheet-refresher.service';

const at = (ist: string) => new Date(`2026-12-23T${ist}:20+05:30`);
function make(names: string[] = ['ABB', 'NIFTY']) {
  const prisma = { $queryRaw: jest.fn(async () => names.map((name) => ({ name }))) };
  const sheets = { prepare: jest.fn(async (..._a: unknown[]) => undefined) };
  return { svc: new MarketSheetRefresherService(prisma as never, sheets as never), prisma, sheets, done: () => sheets.prepare.mock.calls.map((c) => c[0]) };
}

describe('MarketSheetRefresherService', () => {
  const OLD = process.env.MARKET_SHEET;
  beforeEach(() => void (process.env.MARKET_SHEET = 'shadow'));
  afterAll(() => { if (OLD === undefined) delete process.env.MARKET_SHEET; else process.env.MARKET_SHEET = OLD; });

  it('off → nothing is read', async () => {
    delete process.env.MARKET_SHEET;
    const t = make();
    await t.svc.refresh(at('10:15'));
    expect(t.prisma.$queryRaw).not.toHaveBeenCalled();
    expect(t.done()).toEqual([]);
  });
  it('prepares the main indices, commodities, and the names held or called today, each once', async () => {
    const t = make();
    await t.svc.refresh(at('10:15'));
    expect(t.done()).toEqual(expect.arrayContaining(['NIFTY', 'BANKNIFTY', 'SENSEX', 'CRUDEOIL', 'GOLD', 'ABB']));
    expect(new Set(t.done()).size).toBe(t.done().length);
  });
  it('after the stock market closes only commodities are prepared', async () => {
    const t = make(['ABB', 'GOLDM']);
    await t.svc.refresh(at('18:00'));
    expect(t.done()).toEqual(expect.arrayContaining(['CRUDEOIL', 'GOLD', 'GOLDM']));
    expect(t.done()).not.toEqual(expect.arrayContaining(['ABB']));
    expect(t.done()).not.toContain('NIFTY');
  });
  it('one failing name, or a failed name list, does not stop the rest', async () => {
    const t = make();
    t.sheets.prepare.mockRejectedValueOnce(new Error('x'));
    t.prisma.$queryRaw.mockRejectedValueOnce(new Error('db'));
    await t.svc.refresh(at('10:15'));
    expect(t.done().length).toBeGreaterThan(5);
  });
  it('a run still going is not started twice', async () => {
    const t = make();
    let free: () => void = () => undefined;
    t.sheets.prepare.mockImplementationOnce(() => new Promise<undefined>((r) => { free = () => r(undefined); }));
    const first = t.svc.refresh(at('10:15'));
    await new Promise((r) => setImmediate(r));
    await t.svc.refresh(at('10:30'));
    expect(t.sheets.prepare).toHaveBeenCalledTimes(1);
    free();
    await first;
  });
});
