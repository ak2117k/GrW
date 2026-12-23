import { SheetOiService } from './sheet-oi.service';

const NOW = new Date('2026-12-23T05:00:00Z'); // 10:30 IST
const STRIKES = [80, 90, 100, 110, 120];
const contracts = STRIKES.flatMap((strike) => (['CE', 'PE'] as const).map((optionType) => ({ instrumentId: `${strike}${optionType}`, strike, optionType })));
/** Heaviest call at 110, heaviest put at 90; twice as many puts as calls. */
const oi = (s: number, t: string) => (t === 'CE' ? (s === 110 ? 600 : 100) : s === 90 ? 1200 : 200);
const rows = contracts.map((c) => ({ instrumentId: c.instrumentId, oi: oi(c.strike, c.optionType), oiChange: 10, volume: 5, ltp: 4 }));
const liveChain = { at: NOW.getTime(), spot: 100, entries: STRIKES.map((s) => ({ strikePrice: s, ceData: { ltp: 4, oi: oi(s, 'CE'), oiChange: 1, volume: 1 }, peData: { ltp: 4, oi: oi(s, 'PE'), oiChange: 1, volume: 1 } })) };

function make(over: { expiries?: string[]; cap?: unknown; live?: unknown } = {}) {
  const repo = {
    optionExpiries: jest.fn(async () => over.expiries ?? ['2026-12-24', '2026-12-31']),
    optionContracts: jest.fn(async () => contracts),
    latestOiCapture: jest.fn(async (): Promise<unknown> => ('cap' in over ? over.cap : { at: new Date(NOW.getTime() - 3 * 60_000), rows })),
  };
  const hub = { liveChain: jest.fn(async () => over.live ?? null) };
  return { svc: new SheetOiService(repo as never, { get: () => hub } as never), repo, hub };
}

describe('SheetOiService', () => {
  it('uses the OI the app already stores, with its age, and asks the broker nothing', async () => {
    const t = make();
    expect(await t.svc.read('SENSEX', '2026-12-31', 100, NOW)).toMatchObject({
      status: 'present', from: 'stored', expiry: '2026-12-31', ageMin: 3, pcr: 2, callWall: 110, putWall: 90,
    });
    expect(t.hub.liveChain).not.toHaveBeenCalled();
  });

  it('nothing stored → reads it from the broker now', async () => {
    const t = make({ cap: null, live: liveChain });
    expect(await t.svc.read('ABB', '2026-12-31', 100, NOW)).toMatchObject({ status: 'present', from: 'fetched', ageMin: 0, pcr: 2 });
    expect(t.hub.liveChain).toHaveBeenCalledWith('ABB', '2026-12-31');
  });

  it('a fresh capture of only one or two held contracts is not a chain', async () => {
    const t = make({ cap: { at: NOW, rows: rows.slice(0, 2) }, live: liveChain });
    expect(await t.svc.read('ABB', null, 100, NOW)).toMatchObject({ from: 'fetched' });
  });

  it('an old capture is used only when the broker gives nothing, and shows its age', async () => {
    const cap = { at: new Date(NOW.getTime() - 60 * 60_000), rows };
    expect(await make({ cap, live: liveChain }).svc.read('ABB', null, 100, NOW)).toMatchObject({ from: 'fetched' });
    expect(await make({ cap }).svc.read('ABB', null, 100, NOW)).toMatchObject({ from: 'stored', ageMin: 60 });
  });

  it('a stock without options says so, which is not a missing reading', async () => {
    const t = make({ expiries: [] });
    expect(await t.svc.read('TONBO', null, 100, NOW)).toEqual({ status: 'none', reason: 'TONBO has no listed options' });
  });

  it('no data anywhere, or a failure, is unavailable with the reason', async () => {
    expect(await make({ cap: null }).svc.read('ABB', null, 100, NOW)).toMatchObject({ status: 'unavailable' });
    const t = make();
    t.repo.optionExpiries.mockRejectedValueOnce(new Error('db down'));
    expect(await t.svc.read('ABB', null, 100, NOW)).toEqual({ status: 'unavailable', reason: 'db down' });
  });

  it('a hanging broker read ends after its limit', async () => {
    jest.useFakeTimers();
    try {
      const t = make({ cap: null });
      t.hub.liveChain.mockReturnValueOnce(new Promise(() => undefined));
      const p = t.svc.read('ABB', null, 100, NOW);
      await jest.advanceTimersByTimeAsync(5_001);
      expect(await p).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('timed out') });
    } finally {
      jest.useRealTimers();
    }
  });
});
