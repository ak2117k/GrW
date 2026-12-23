import { SheetOiService } from './sheet-oi.service';

const NOW = new Date('2026-12-23T05:00:00Z'); // 10:30 IST
const STRIKES = [80, 90, 100, 110, 120];
const contracts = STRIKES.flatMap((strike) => (['CE', 'PE'] as const).map((optionType) => ({ instrumentId: `${strike}${optionType}`, strike, optionType })));
/** Heaviest call at 110, heaviest put at 90; twice as many puts as calls. */
const oi = (s: number, t: string) => (t === 'CE' ? (s === 110 ? 600 : 100) : s === 90 ? 1200 : 200);
const rows = contracts.map((c) => ({ instrumentId: c.instrumentId, oi: oi(c.strike, c.optionType), oiChange: 10, volume: 5, ltp: 4 }));
const liveChain = { at: NOW.getTime(), spot: 100, entries: STRIKES.map((s) => ({ strikePrice: s, ceData: { ltp: 4, oi: oi(s, 'CE'), oiChange: 1, volume: 1 }, peData: { ltp: 4, oi: oi(s, 'PE'), oiChange: 1, volume: 1 } })) };

const nseChain = (at: Date | null) => ({ chain: liveChain.entries, spotPrice: 100, at });

function make(over: { expiries?: string[]; cap?: unknown; live?: unknown; nse?: unknown; venue?: string } = {}) {
  const repo = {
    optionExpiries: jest.fn(async () => over.expiries ?? ['2026-12-24', '2026-12-31']),
    optionContracts: jest.fn(async () => contracts),
    nearestFuture: jest.fn(async () => ({ exchange: over.venue ?? 'NFO' })),
    latestOiCapture: jest.fn(async (): Promise<unknown> => ('cap' in over ? over.cap : { at: new Date(NOW.getTime() - 3 * 60_000), rows })),
  };
  const nse = { getChain: jest.fn(async (..._a: unknown[]) => over.nse ?? null) };
  const hub = { liveChain: jest.fn(async () => over.live ?? null) };
  return { svc: new SheetOiService(repo as never, { get: () => hub } as never, nse as never), repo, hub, nse };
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
      await jest.advanceTimersByTimeAsync(4_001);
      expect(await p).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('in time') });
    } finally {
      jest.useRealTimers();
    }
  });

  describe('NSE as the backup', () => {
    it('is asked only when the broker gives nothing, for the same expiry', async () => {
      const t = make({ cap: null, nse: nseChain(new Date(NOW.getTime() - 2 * 60_000)) });
      expect(await t.svc.read('ABB', '2026-12-31', 100, NOW)).toMatchObject({ status: 'present', from: 'nse', ageMin: 2, pcr: 2, callWall: 110 });
      expect(t.nse.getChain).toHaveBeenCalledWith('ABB', '2026-12-31');
      const u = make({ cap: null, live: liveChain, nse: nseChain(NOW) });
      await u.svc.read('ABB', null, 100, NOW);
      expect(u.nse.getChain).not.toHaveBeenCalled();
    });

    it('is never asked for SENSEX or a commodity', async () => {
      for (const venue of ['BFO', 'MCX']) {
        const t = make({ cap: null, venue, nse: nseChain(NOW) });
        expect(await t.svc.read('X', null, 100, NOW)).toMatchObject({ status: 'unavailable' });
        expect(t.nse.getChain).not.toHaveBeenCalled();
      }
    });

    it('shows its own time: without one it is not used, and an older one loses to a newer stored chain', async () => {
      expect(await make({ cap: null, nse: nseChain(null) }).svc.read('ABB', null, 100, NOW)).toMatchObject({ status: 'unavailable' });
      const cap = { at: new Date(NOW.getTime() - 60 * 60_000), rows };
      expect(await make({ cap, nse: nseChain(new Date(NOW.getTime() - 19 * 3_600_000)) }).svc.read('ABB', null, 100, NOW)).toMatchObject({ from: 'stored', ageMin: 60 });
      expect(await make({ cap, nse: nseChain(NOW) }).svc.read('ABB', null, 100, NOW)).toMatchObject({ from: 'nse', ageMin: 0 });
    });
  });
});
