import { Logger } from '@nestjs/common';
import { runInOutputScope, type RunScope } from '../../common/job-registry/output-count';
import { HubEngine } from './hub-engine';
import { MarketHubService, chainStrikesAround, configInt, oiCoreUnderlyings } from './market-hub.service';

function config(values: Record<string, unknown>) {
  return { get: jest.fn((k: string) => values[k]) };
}
function manager(pin: jest.Mock = jest.fn(() => new Promise<void>(() => undefined))) {
  return {
    pin,
    unpin: jest.fn().mockResolvedValue(undefined),
    fetchQuotes: jest.fn().mockResolvedValue(new Map()),
    addTickListener: jest.fn(() => () => undefined),
    addStateListener: jest.fn(() => () => undefined),
  };
}
const tracker = {
  openTrackerRefsByUser: jest.fn().mockResolvedValue(new Map()),
  openPositionRefsByUser: jest.fn().mockResolvedValue(new Map()),
};
const instruments = { getInstrumentByToken: jest.fn().mockResolvedValue(null), getInstrumentBySymbol: jest.fn().mockResolvedValue(null) };
const prisma = { $queryRaw: jest.fn().mockResolvedValue([]), $executeRaw: jest.fn().mockResolvedValue(0) };
/** JobRunnerService double: runs the job inline (lease held, run recorded). */
/** The fix-up report's bar counts, all zero (spread into a mocked runFixup result). */
const NO_BARS = { fetched: { '1m': 0, '1h': 0, '1d': 0 }, written: { '1m': 0, '1h': 0, '1d': 0 }, emptyWindows: 0, samples: [] };
const runner = { run: jest.fn((_name: string, _opts: unknown, fn: () => Promise<unknown>) => fn()) };

describe('MarketHubService', () => {
  it('does nothing when disabled and says why', () => {
    const m = manager();
    const svc = new MarketHubService(config({ 'hub.enabled': false }) as any, m as any, tracker as any, prisma as any, runner as any, instruments as any);
    svc.onModuleInit();
    expect(m.pin).not.toHaveBeenCalled();
    expect(svc.status()).toBeNull();
    expect(svc.disabledReason()).toMatch(/MARKET_HUB_ENABLED/);
    expect(svc.price({ exchange: 'NSE', token: '1', symbol: 'A' }, { maxAgeMs: 1 })).toEqual({
      kind: 'unavailable',
      reason: 'no-session',
    });
  });

  it('enabled without an owner reports a reason instead of starting', () => {
    const m = manager();
    const svc = new MarketHubService(
      config({ 'hub.enabled': true, 'hub.ownerUserId': '' }) as any,
      m as any,
      tracker as any,
      prisma as any,
      runner as any,
      instruments as any,
    );
    svc.onModuleInit();
    expect(m.pin).not.toHaveBeenCalled();
    expect(svc.disabledReason()).toMatch(/HUB_OWNER_USER_ID/);
  });

  it('onModuleInit returns without awaiting the broker (boot must not block)', () => {
    const m = manager(); // pin never resolves
    const svc = new MarketHubService(
      config({ 'hub.enabled': true, 'hub.ownerUserId': 'owner', 'hub.slotCap': 50, 'hub.mcxLateClose': '' }) as any,
      m as any,
      tracker as any,
      prisma as any,
      runner as any,
      instruments as any,
    );
    const result = svc.onModuleInit();
    expect(result).toBeUndefined();
    expect(m.pin).toHaveBeenCalledWith('owner', []);
    expect(svc.status()).not.toBeNull();
    svc.onModuleDestroy();
  });

  const enabled = (extra: Record<string, unknown> = {}) =>
    config({ 'hub.enabled': true, 'hub.ownerUserId': 'owner', 'hub.slotCap': 50, 'hub.mcxLateClose': '', ...extra });

  it('hubFor(…, "browser") serves only the owner, only with HUB_SERVES_BROWSER on, and never a null user', () => {
    const on = new MarketHubService(enabled({ 'hub.servesBrowser': true }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    on.onModuleInit();
    expect(on.hubFor('owner', 'browser')).not.toBeNull();
    // Never another user's browser from the owner's session.
    expect(on.hubFor('someone-else', 'browser')).toBeNull();
    // A browser always has a user: null is a bug, and gets the legacy path.
    expect(on.hubFor(null, 'browser')).toBeNull();
    // The other consumers keep their own switches.
    expect(on.hubFor('owner', 'positions')).toBeNull();
    on.onModuleDestroy();

    const off = new MarketHubService(enabled({ 'hub.pricesPositions': true }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    off.onModuleInit();
    expect(off.hubFor('owner', 'browser')).toBeNull();
    off.onModuleDestroy();
  });

  it('hubFor(…, "chain") serves the owner and system work (null), only with HUB_SERVES_CHAIN on', () => {
    const on = new MarketHubService(enabled({ 'hub.servesChain': true }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    on.onModuleInit();
    // Scanners, sentinel walls and trade-entry PCR have no user: chain data is market-wide.
    expect(on.hubFor(null, 'chain')).not.toBeNull();
    expect(on.hubFor('owner', 'chain')).not.toBeNull();
    expect(on.hubFor('someone-else', 'chain')).toBeNull();
    // 'browser' keeps its never-null rule.
    expect(on.hubFor(null, 'browser')).toBeNull();
    on.record('chain', 'hub', 3);
    expect(on.status()?.consumers.chain.hub).toBe(3);
    expect(on.status()?.consumers.flags.chain).toBe(true);
    on.onModuleDestroy();

    const off = new MarketHubService(enabled() as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    off.onModuleInit();
    expect(off.hubFor(null, 'chain')).toBeNull();
    expect(off.status()?.consumers.flags.chain).toBe(false);
    off.onModuleDestroy();
  });

  it('the chain hub carries the engine chains, and status().chain reports them', () => {
    const svc = new MarketHubService(enabled({ 'hub.servesChain': true }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    svc.onModuleInit();
    expect(svc.hubFor(null, 'chain')?.chains).toBeDefined();
    expect(svc.status()?.chain).toEqual(expect.objectContaining({ builds: 0, held: 0 }));
    svc.onModuleDestroy();
  });

  it('chainStrikesAround: a non-finite or < 1 HUB_CHAIN_STRIKES_AROUND falls back to 20, else rounds down', () => {
    expect(chainStrikesAround(undefined)).toBe(20);
    expect(chainStrikesAround(null)).toBe(20);
    expect(chainStrikesAround(Number.NaN)).toBe(20);
    expect(chainStrikesAround(Number.POSITIVE_INFINITY)).toBe(20);
    expect(chainStrikesAround(0)).toBe(20);
    expect(chainStrikesAround(0.5)).toBe(20);
    expect(chainStrikesAround(-3)).toBe(20);
    expect(chainStrikesAround('abc')).toBe(20);
    expect(chainStrikesAround(1)).toBe(1);
    expect(chainStrikesAround(12.9)).toBe(12);
    expect(chainStrikesAround('15')).toBe(15);
  });

  it('oiCoreUnderlyings: upper-cased, de-duplicated, plus SENSEX while its switch is on', () => {
    expect(oiCoreUnderlyings(' nifty, BANKNIFTY ,,nifty', true)).toEqual(['NIFTY', 'BANKNIFTY', 'SENSEX']);
    expect(oiCoreUnderlyings('NIFTY,SENSEX', true)).toEqual(['NIFTY', 'SENSEX']);
    expect(oiCoreUnderlyings('NIFTY', false)).toEqual(['NIFTY']);
    expect(oiCoreUnderlyings(undefined, true)).toEqual(['SENSEX']);
    // 2026-11-04: GOLD + SILVER chains while HUB_OI_BULLION_ENABLED is on (default); 'false' = rollback.
    expect(oiCoreUnderlyings('NIFTY,GOLD', false, true)).toEqual(['NIFTY', 'GOLD', 'SILVER']);
    const { oiBullionEnabled } = jest.requireActual('./market-hub.service');
    expect(oiBullionEnabled(undefined)).toBe(true);
    expect(oiBullionEnabled('false')).toBe(false);
  });

  it('configInt: an integer at or above min, rounded down; anything else is the fallback', () => {
    expect(configInt(undefined, 10, 0)).toBe(10);
    expect(configInt('', 10, 0)).toBe(10);
    expect(configInt('abc', 10, 0)).toBe(10);
    expect(configInt(Number.NaN, 10, 0)).toBe(10);
    expect(configInt(-1, 10, 0)).toBe(10);
    expect(configInt(0, 10, 0)).toBe(0);
    expect(configInt('7.9', 10, 0)).toBe(7);
    expect(configInt(0, 5, 1)).toBe(5);
  });

  it('the browser hub can unwatch, and its outcomes land in status().consumers.browser', async () => {
    // A pin that settles: the default manager() never connects, so every reconcile would queue behind it.
    const m = manager(jest.fn().mockResolvedValue(undefined));
    const svc = new MarketHubService(enabled({ 'hub.servesBrowser': true }) as any, m as any, tracker as any, prisma as any, runner as any, instruments as any);
    svc.onModuleInit();
    const hub = svc.hubFor('owner', 'browser')!;
    const ref = { exchange: 'NFO' as const, token: '35001', symbol: 'NIFTY26OCT25000CE' };
    void hub.watch([ref], 4, 'browser:s1', 120_000);
    expect(hub.price(ref, { maxAgeMs: 15_000 })).toEqual({ kind: 'unavailable', reason: 'never-priced' });
    await expect(hub.unwatch([ref], 'browser:s1')).resolves.toBeUndefined();
    expect(hub.price(ref, { maxAgeMs: 15_000 })).toEqual({ kind: 'unavailable', reason: 'not-watched' });
    svc.record('browser', 'hub', 2);
    expect(svc.status()?.consumers.browser.hub).toBe(2);
    expect(svc.status()?.consumers.flags.browser).toBe(true);
    svc.onModuleDestroy();
  });

  it('hubFor serves only the owner (or system-wide null) and only for a consumer whose flag is on', () => {
    const svc = new MarketHubService(
      enabled({ 'hub.pricesPositions': true, 'hub.pricesTracks': false }) as any,
      manager() as any,
      tracker as any,
      prisma as any,
      runner as any,
      instruments as any,
    );
    svc.onModuleInit();
    expect(svc.hubFor('owner', 'positions')).not.toBeNull();
    expect(svc.hubFor(null, 'positions')).not.toBeNull();
    // Never another user's positions from the owner's session.
    expect(svc.hubFor('someone-else', 'positions')).toBeNull();
    // HUB_PRICES_TRACKS is off: that consumer keeps its legacy path.
    expect(svc.hubFor('owner', 'tracks')).toBeNull();
    expect(svc.hubFor(null, 'tracks')).toBeNull();
    svc.onModuleDestroy();
  });

  it('hubFor is null when the hub is not running, whatever the flags say', () => {
    const flags = { 'hub.pricesPositions': true, 'hub.pricesTracks': true };
    const disabled = new MarketHubService(config({ 'hub.enabled': false, ...flags }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    disabled.onModuleInit();
    expect(disabled.hubFor('owner', 'positions')).toBeNull();
    expect(disabled.hubFor(null, 'tracks')).toBeNull();
    const noOwner = new MarketHubService(config({ 'hub.enabled': true, 'hub.ownerUserId': '', ...flags }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    noOwner.onModuleInit();
    expect(noOwner.hubFor(null, 'tracks')).toBeNull();
    // record() without a running hub is a no-op, never a throw.
    expect(() => disabled.record('tracks', 'hub', 1)).not.toThrow();
  });

  it('the owner hub reads the engine, and record() lands in status().consumers', () => {
    const svc = new MarketHubService(
      enabled({ 'hub.pricesPositions': true, 'hub.pricesTracks': true }) as any,
      manager() as any,
      tracker as any,
      prisma as any,
      runner as any,
      instruments as any,
    );
    svc.onModuleInit();
    const hub = svc.hubFor(null, 'tracks')!;
    const ref = { exchange: 'NSE' as const, token: '2885', symbol: 'RELIANCE' };
    expect(hub.price(ref, { maxAgeMs: 10_000 })).toEqual({ kind: 'unavailable', reason: 'not-watched' });
    void hub.watch([ref], 3, 'track:exit', 120_000);
    expect(hub.price(ref, { maxAgeMs: 10_000 })).toEqual({ kind: 'unavailable', reason: 'never-priced' });
    svc.record('tracks', 'hub', 2);
    svc.record('positions', 'unpriced');
    expect(svc.status()?.consumers.tracks.hub).toBe(2);
    expect(svc.status()?.consumers.positions.unpriced).toBe(1);
    svc.onModuleDestroy();
  });

  it('status().consumers.flags reflects the two consumer switches, so hub=0 reads apart from switch-off', () => {
    const svc = new MarketHubService(
      enabled({ 'hub.pricesPositions': true, 'hub.pricesTracks': false }) as any,
      manager() as any,
      tracker as any,
      prisma as any,
      runner as any,
      instruments as any,
    );
    svc.onModuleInit();
    expect(svc.status()?.consumers.flags).toEqual({ positions: true, tracks: false, browser: false, chain: false });
    svc.onModuleDestroy();

    const other = new MarketHubService(
      enabled({ 'hub.pricesTracks': true }) as any, // HUB_PRICES_POSITIONS unset: off
      manager() as any,
      tracker as any,
      prisma as any,
      runner as any,
      instruments as any,
    );
    other.onModuleInit();
    expect(other.status()?.consumers.flags).toEqual({ positions: false, tracks: true, browser: false, chain: false });
    other.onModuleDestroy();
  });

  it('runs no candle store unless HUB_CANDLES_ENABLED, and never serves charts then', () => {
    const svc = new MarketHubService(enabled({ 'hub.candlesEnabled': false, 'hub.servesCharts': true }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    svc.onModuleInit();
    expect(svc.status()?.candles).toBeNull();
    expect(svc.servesCharts()).toBe(false);
    svc.onModuleDestroy();
  });

  it('serves charts only when both candle flags are on', () => {
    const on = new MarketHubService(enabled({ 'hub.candlesEnabled': true, 'hub.servesCharts': true }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    on.onModuleInit();
    expect(on.status()?.candles).not.toBeNull();
    expect(on.servesCharts()).toBe(true);
    on.onModuleDestroy();
    const storeOnly = new MarketHubService(enabled({ 'hub.candlesEnabled': true, 'hub.servesCharts': false }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    storeOnly.onModuleInit();
    expect(storeOnly.servesCharts()).toBe(false);
    storeOnly.onModuleDestroy();
  });

  it('the nightly cron fixes up the previous IST day, and does nothing when candles are off', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(Date.parse('2026-10-08T00:15:00+05:30'));
    const spy = jest.spyOn(HubEngine.prototype, 'runFixup').mockResolvedValue({ day: '2026-10-07', at: 0, instruments: 0, calls: 0, failures: 0, ...NO_BARS });
    const off = new MarketHubService(enabled() as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    off.onModuleInit();
    await off.nightlyCandleFixup();
    expect(spy).not.toHaveBeenCalled();
    off.onModuleDestroy();
    const on = new MarketHubService(enabled({ 'hub.candlesEnabled': true }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    on.onModuleInit();
    await on.nightlyCandleFixup();
    expect(spy).toHaveBeenCalledWith('2026-10-07');
    on.onModuleDestroy();
    spy.mockRestore();
    jest.useRealTimers();
  });

  it('the nightly cron goes through the job runner as hub-candle-fixup (leased and recorded)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(Date.parse('2026-10-08T00:15:00+05:30'));
    const spy = jest.spyOn(HubEngine.prototype, 'runFixup').mockResolvedValue({ day: '2026-10-07', at: 0, instruments: 1, calls: 3, failures: 0, ...NO_BARS });
    const order: string[] = [];
    const jobs = {
      run: jest.fn(async (_name: string, _opts: unknown, fn: () => Promise<unknown>) => {
        order.push('lease');
        const v = await fn();
        order.push('recorded');
        return v;
      }),
    };
    spy.mockImplementation(async () => {
      order.push('fixup');
      return { day: '2026-10-07', at: 0, instruments: 1, calls: 3, failures: 0, ...NO_BARS, fetched: { '1m': 375, '1h': 7, '1d': 6 }, written: { '1m': 375, '1h': 7, '1d': 6 } };
    });
    const svc = new MarketHubService(enabled({ 'hub.candlesEnabled': true }) as any, manager() as any, tracker as any, prisma as any, jobs as any, instruments as any);
    svc.onModuleInit();
    await svc.nightlyCandleFixup();
    expect(jobs.run).toHaveBeenCalledWith('hub-candle-fixup', expect.objectContaining({ ttlMs: expect.any(Number) }), expect.any(Function));
    expect(order).toEqual(['lease', 'fixup', 'recorded']);
    // A failed fix-up reaches the runner (recorded FAILED) and is still never thrown at the scheduler.
    spy.mockRejectedValueOnce(new Error('db down'));
    let seen: unknown = null;
    jobs.run.mockImplementationOnce(async (_n, _o, fn) => {
      try {
        return await fn();
      } catch (err) {
        seen = err;
        throw err;
      }
    });
    await expect(svc.nightlyCandleFixup()).resolves.toBeUndefined();
    expect((seen as Error)?.message).toBe('db down');
    svc.onModuleDestroy();
    spy.mockRestore();
    jest.useRealTimers();
  });

  it('a fix-up that wrote no daily bar for instruments it covered is recorded FAILED, with its evidence, and still returns the report', async () => {
    const silent = {
      day: '2026-11-27', at: 0, instruments: 80, calls: 240, failures: 0, emptyWindows: 230,
      fetched: { '1m': 12, '1h': 0, '1d': 0 }, written: { '1m': 12, '1h': 0, '1d': 0 },
      samples: [
        { ref: 'BFO:1103385', table: '1m' as const, interval: 'ONE_MINUTE' as const, fromdate: '2026-11-27 00:00', todate: '2026-11-28 00:00', from: 'a', to: 'b', fetched: 0, kept: 0, firstTs: null, lastTs: null },
        { ref: 'NSE:99926000', table: '1d' as const, interval: 'ONE_DAY' as const, fromdate: '2026-11-20 00:00', todate: '2026-11-28 00:00', from: 'c', to: 'd', fetched: 0, kept: 0, firstTs: null, lastTs: null },
      ],
    };
    const spy = jest.spyOn(HubEngine.prototype, 'runFixup').mockResolvedValue(silent);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    let outcome: 'SUCCESS' | 'FAILED' | null = null;
    let error: unknown = null;
    const scope: RunScope = {};
    const jobs = {
      // The real runner's contract: a throw from fn is recorded FAILED (with scope.outputCount) and rethrown.
      run: jest.fn(async (_n: string, _o: unknown, fn: () => Promise<unknown>) => {
        try {
          const v = await runInOutputScope(scope, fn);
          outcome = 'SUCCESS';
          return v;
        } catch (err) {
          outcome = 'FAILED';
          error = err;
          throw err;
        }
      }),
    };
    const svc = new MarketHubService(enabled({ 'hub.candlesEnabled': true }) as any, manager() as any, tracker as any, prisma as any, jobs as any, instruments as any);
    svc.onModuleInit();
    try {
      await expect(svc.candleFixup('2026-11-27')).resolves.toBe(silent); // the admin endpoint still gets the report
      expect(outcome).toBe('FAILED');
      expect(scope.outputCount).toBe(12);
      const msg = (error as Error).message;
      expect(msg.length).toBeLessThanOrEqual(200); // job_runs.error keeps 200 chars: the 1d evidence goes first
      expect(msg).toContain('no 1d bar');
      expect(msg).toContain('80 inst');
      expect(msg).toContain('NSE:99926000 ONE_DAY 2026-11-20 00:00→2026-11-28 00:00 got 0');
      // One warn line, carrying every sample.
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('Candle fix-up 2026-11-27'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('BFO:1103385 ONE_MINUTE 2026-11-27 00:00→2026-11-28 00:00 got 0');
      expect(lines[0]).toContain('NSE:99926000 ONE_DAY');
      // The nightly cron never throws at the scheduler.
      await expect(svc.nightlyCandleFixup()).resolves.toBeUndefined();
    } finally {
      svc.onModuleDestroy();
      spy.mockRestore();
      warn.mockRestore();
    }
  });

  it('a fix-up with no instruments to cover (holiday) is not a silent failure', async () => {
    const spy = jest.spyOn(HubEngine.prototype, 'runFixup').mockResolvedValue({ day: '2026-10-02', at: 0, instruments: 0, calls: 0, failures: 0, ...NO_BARS });
    const svc = new MarketHubService(enabled({ 'hub.candlesEnabled': true }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    svc.onModuleInit();
    await expect(svc.candleFixup('2026-10-02')).resolves.toMatchObject({ instruments: 0 });
    svc.onModuleDestroy();
    spy.mockRestore();
  });

  it('candles() rejects when the hub is not running', async () => {
    const svc = new MarketHubService(config({ 'hub.enabled': false }) as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
    svc.onModuleInit();
    await expect(svc.candles({ exchange: 'NSE', token: '1', symbol: 'A' }, '1m', new Date(0), new Date(1))).rejects.toThrow(/not running/);
  });

  it('watches the owner’s positions with their real symbols, and an index option’s underlying at priority 1', async () => {
    const start = jest.spyOn(HubEngine.prototype, 'start').mockResolvedValue(undefined);
    const setPositions = jest.spyOn(HubEngine.prototype, 'setPositions').mockResolvedValue(undefined);
    const positions = {
      openTrackerRefsByUser: jest.fn(),
      openPositionRefsByUser: jest.fn().mockResolvedValue(
        new Map([
          [
            'owner',
            [
              { exchange: 'NFO', token: '35001', symbol: 'NIFTY26OCT25000CE' },
              { exchange: 'NSE', token: '2885', symbol: 'RELIANCE-EQ' },
              { exchange: 'CDS', token: '1', symbol: 'USDINR26OCTFUT' }, // not a hub exchange
            ],
          ],
          ['someone-else', [{ exchange: 'NFO', token: '99', symbol: 'BANKNIFTY26OCT52000PE' }]],
        ]),
      ),
    };
    const lookups = { getInstrumentByToken: jest.fn().mockResolvedValue({ name: 'NIFTY' }), getInstrumentBySymbol: jest.fn() };
    const svc = new MarketHubService(enabled() as any, manager() as any, positions as any, prisma as any, runner as any, lookups as any);
    svc.onModuleInit();
    await new Promise((r) => setImmediate(r));
    expect(setPositions).toHaveBeenCalledWith(
      [
        { exchange: 'NFO', token: '35001', symbol: 'NIFTY26OCT25000CE' },
        { exchange: 'NSE', token: '2885', symbol: 'RELIANCE-EQ' },
      ],
      [{ exchange: 'NSE', token: '99926000', symbol: 'NIFTY' }],
    );
    // The contract is looked up WITH its exchange; an index needs no cash row; cash has no underlying.
    expect(lookups.getInstrumentByToken).toHaveBeenCalledTimes(1);
    expect(lookups.getInstrumentByToken).toHaveBeenCalledWith('35001', 'NFO');
    expect(lookups.getInstrumentBySymbol).not.toHaveBeenCalled();
    svc.onModuleDestroy();
    start.mockRestore();
    setPositions.mockRestore();
  });

  it('a failed underlying lookup still watches the position, and is retried on the next refresh', async () => {
    const start = jest.spyOn(HubEngine.prototype, 'start').mockResolvedValue(undefined);
    const setPositions = jest.spyOn(HubEngine.prototype, 'setPositions').mockResolvedValue(undefined);
    const positions = {
      openTrackerRefsByUser: jest.fn(),
      openPositionRefsByUser: jest.fn().mockResolvedValue(new Map([['owner', [{ exchange: 'NFO', token: '35001', symbol: 'NIFTY26OCT25000CE' }]]])),
    };
    const lookups = {
      getInstrumentByToken: jest.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue({ name: 'NIFTY' }),
      getInstrumentBySymbol: jest.fn(),
    };
    const svc = new MarketHubService(enabled() as any, manager() as any, positions as any, prisma as any, runner as any, lookups as any);
    svc.onModuleInit();
    await new Promise((r) => setImmediate(r));
    expect(setPositions).toHaveBeenLastCalledWith([{ exchange: 'NFO', token: '35001', symbol: 'NIFTY26OCT25000CE' }], []);
    // White-box: refreshPositions runs from a 60 s timer; call it directly for the retry.
    await (svc as unknown as { refreshPositions(owner: string): Promise<void> }).refreshPositions('owner');
    expect(setPositions).toHaveBeenLastCalledWith(
      [{ exchange: 'NFO', token: '35001', symbol: 'NIFTY26OCT25000CE' }],
      [{ exchange: 'NSE', token: '99926000', symbol: 'NIFTY' }],
    );
    svc.onModuleDestroy();
    start.mockRestore();
    setPositions.mockRestore();
  });

  it('keeps every OI snapshot by default: the prune job runs (health sees it) but deletes nothing', async () => {
    const saved = process.env.OI_SNAPSHOT_RETENTION_DAYS;
    delete process.env.OI_SNAPSHOT_RETENTION_DAYS;
    try {
      const svc = new MarketHubService(enabled() as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
      svc.onModuleInit();
      const prune = jest.fn().mockResolvedValue(12);
      (svc as any).engine.chains.pruneOi = prune;
      await svc.pruneOiSnapshots();
      expect(runner.run).toHaveBeenCalledWith('hub-oi-prune', expect.anything(), expect.any(Function));
      expect(prune).not.toHaveBeenCalled();
      svc.onModuleDestroy();
    } finally {
      if (saved !== undefined) process.env.OI_SNAPSHOT_RETENTION_DAYS = saved;
    }
  });

  it('with OI_SNAPSHOT_RETENTION_DAYS=30, prunes OI snapshots older than 30 days through the job runner', async () => {
    const saved = process.env.OI_SNAPSHOT_RETENTION_DAYS;
    process.env.OI_SNAPSHOT_RETENTION_DAYS = '30';
    try {
      const svc = new MarketHubService(enabled() as any, manager() as any, tracker as any, prisma as any, runner as any, instruments as any);
      svc.onModuleInit();
      const prune = jest.fn().mockResolvedValue(12);
      (svc as any).engine.chains.pruneOi = prune;
      await svc.pruneOiSnapshots();
      expect(runner.run).toHaveBeenCalledWith('hub-oi-prune', expect.anything(), expect.any(Function));
      expect(prune).toHaveBeenCalledWith(expect.any(Date));
      const cutoff = prune.mock.calls[0][0] as Date;
      expect(Date.now() - cutoff.getTime()).toBeGreaterThanOrEqual(30 * 24 * 3600_000 - 1000);
      svc.onModuleDestroy();
    } finally {
      if (saved === undefined) delete process.env.OI_SNAPSHOT_RETENTION_DAYS;
      else process.env.OI_SNAPSHOT_RETENTION_DAYS = saved;
    }
  });
});

describe('MarketHubService — the owner book changing re-watches positions at once', () => {
  // A test that freezes the clock must never leak fake timers into the next one, even when it fails.
  afterEach(() => jest.useRealTimers());
  const cfg =() => config({ 'hub.enabled': true, 'hub.ownerUserId': 'owner', 'hub.slotCap': 50, 'hub.mcxLateClose': '' });

  it("refreshes the owner's positions when the tracker reports the owner's open set changed (not on the 60 s timer)", async () => {
    let listener: ((userId: string) => void) | null = null;
    const off = jest.fn();
    const t = {
      openTrackerRefsByUser: jest.fn().mockResolvedValue(new Map()),
      openPositionRefsByUser: jest.fn().mockResolvedValue(new Map()),
      onOpenSetChanged: jest.fn((fn: (userId: string) => void) => {
        listener = fn;
        return off;
      }),
    };
    const svc = new MarketHubService(cfg() as any, manager(jest.fn().mockResolvedValue(undefined)) as any, t as any, prisma as any, runner as any, instruments as any);
    svc.onModuleInit();
    await new Promise((r) => setImmediate(r));
    const before = t.openPositionRefsByUser.mock.calls.length;

    listener!('someone-else');
    await new Promise((r) => setImmediate(r));
    expect(t.openPositionRefsByUser.mock.calls.length).toBe(before);

    listener!('owner');
    await new Promise((r) => setImmediate(r));
    expect(t.openPositionRefsByUser.mock.calls.length).toBe(before + 1);

    svc.onModuleDestroy();
    expect(off).toHaveBeenCalled();
  });

  const enabled = (extra: Record<string, unknown> = {}) =>
    config({ 'hub.enabled': true, 'hub.ownerUserId': 'owner', 'hub.slotCap': 50, 'hub.mcxLateClose': '', ...extra });

  it('pins the index spots and each HUB_LINE_FUTURES name’s near-month future as lines; a failed lookup keeps the last future', async () => {
    const start = jest.spyOn(HubEngine.prototype, 'start').mockResolvedValue(undefined);
    const setLines = jest.spyOn(HubEngine.prototype, 'setLines');
    const crude = { token: '573422', symbol: 'CRUDEOIL19NOV26FUT' };
    const lookups = {
      getInstrumentByToken: jest.fn().mockResolvedValue(null),
      getInstrumentBySymbol: jest.fn(),
      getNearestFuture: jest.fn(async (name: string) => (name === 'CRUDEOIL' ? crude : name === 'NIFTY' ? { token: '61471', symbol: 'NIFTY23NOV26FUT' } : null)),
    };
    const svc = new MarketHubService(enabled({ 'hub.lineFutures': 'NIFTY,CRUDEOIL' }) as any, manager(jest.fn().mockResolvedValue(undefined)) as any, tracker as any, prisma as any, runner as any, lookups as any);
    svc.onModuleInit();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    const keys = () => svc['engine']!.lineRefs().map((r) => `${r.exchange}:${r.token}`);
    expect(keys()).toEqual(['NSE:99926000', 'NSE:99926009', 'NSE:99926037', 'BSE:99919000', 'NFO:61471', 'MCX:573422']);
    expect(lookups.getNearestFuture).toHaveBeenCalledWith('CRUDEOIL', 'MCX', expect.any(Date));
    expect(lookups.getNearestFuture).toHaveBeenCalledWith('NIFTY', 'NFO', expect.any(Date));
    // The master blips: crude's lookup fails, the line stays.
    lookups.getNearestFuture.mockImplementation(async (name: string) => {
      if (name === 'CRUDEOIL') throw new Error('db down');
      return { token: '61471', symbol: 'NIFTY23NOV26FUT' };
    });
    await svc.refreshLines();
    expect(keys()).toContain('MCX:573422');
    expect(setLines).toHaveBeenCalled();
    svc.onModuleDestroy();
    start.mockRestore();
    setLines.mockRestore();
  });

  it('an MCX option position holds its month’s future as the underlying (it resolved to none before)', async () => {
    // Frozen before the fixture's 11-17 expiry (an expired option resolves from today instead): never rots.
    jest.useFakeTimers({ now: Date.parse('2026-11-10T11:00:00+05:30'), doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    const start = jest.spyOn(HubEngine.prototype, 'start').mockResolvedValue(undefined);
    const setPositions = jest.spyOn(HubEngine.prototype, 'setPositions').mockResolvedValue(undefined);
    jest.spyOn(MarketHubService.prototype, 'refreshLines').mockResolvedValue(undefined);
    const positions = {
      openTrackerRefsByUser: jest.fn(),
      openPositionRefsByUser: jest.fn().mockResolvedValue(new Map([['owner', [{ exchange: 'MCX', token: '590001', symbol: 'CRUDEOILM17NOV269150CE' }]]])),
    };
    const expiry = new Date('2026-11-17T00:00:00Z');
    const lookups = {
      getInstrumentByToken: jest.fn().mockResolvedValue({ name: 'CRUDEOILM', expiry }),
      getInstrumentBySymbol: jest.fn(),
      getNearestFuture: jest.fn().mockResolvedValue({ token: '573423', symbol: 'CRUDEOILM19NOV26FUT' }),
    };
    const svc = new MarketHubService(enabled() as any, manager() as any, positions as any, prisma as any, runner as any, lookups as any);
    svc.onModuleInit();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(setPositions).toHaveBeenLastCalledWith(
      [{ exchange: 'MCX', token: '590001', symbol: 'CRUDEOILM17NOV269150CE' }],
      [{ exchange: 'MCX', token: '573423', symbol: 'CRUDEOILM19NOV26FUT' }],
    );
    expect(lookups.getNearestFuture).toHaveBeenCalledWith('CRUDEOILM', 'MCX', expiry);
    svc.onModuleDestroy();
    start.mockRestore();
    setPositions.mockRestore();
    jest.restoreAllMocks();
  });

  it('an open LAURUSLABS option pins LAURUSLABS-EQ (NSE 19234) as a line; closing the position releases it', async () => {
    const start = jest.spyOn(HubEngine.prototype, 'start').mockResolvedValue(undefined);
    const LAURUS_CE = { exchange: 'NFO', token: '120001', symbol: 'LAURUSLABS25NOV26900CE' };
    let open: Array<typeof LAURUS_CE> = [LAURUS_CE];
    const positions = {
      openTrackerRefsByUser: jest.fn(),
      openPositionRefsByUser: jest.fn(async () => new Map([['owner', open]])),
    };
    const lookups = {
      getInstrumentByToken: jest.fn().mockResolvedValue({ name: 'LAURUSLABS', expiry: null }),
      getInstrumentBySymbol: jest.fn(async (symbol: string) => (symbol === 'LAURUSLABS-EQ' ? { token: '19234', symbol: 'LAURUSLABS-EQ' } : null)),
      getNearestFuture: jest.fn().mockResolvedValue(null),
    };
    const svc = new MarketHubService(enabled({ 'hub.lineFutures': 'none' }) as any, manager(jest.fn().mockResolvedValue(undefined)) as any, positions as any, prisma as any, runner as any, lookups as any);
    svc.onModuleInit();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    const keys = () => svc['engine']!.lineRefs().map((r) => `${r.exchange}:${r.token}`);
    expect(keys()).toContain('NSE:19234');
    // A 30-min line refresh keeps it (it merges the position lines).
    await svc.refreshLines();
    expect(keys()).toContain('NSE:19234');

    open = [];
    await svc['refreshPositions']('owner');
    expect(keys()).not.toContain('NSE:19234');
    expect(keys()).toContain('NSE:99926000'); // the index lines stay
    svc.onModuleDestroy();
    start.mockRestore();
  });

  it('HUB_PIN_POSITION_UNDERLYINGS=false keeps the old behaviour (a plain P1 watch, no line)', () => {
    const { pinPositionUnderlyings } = jest.requireActual('./market-hub.service');
    expect(pinPositionUnderlyings(undefined)).toBe(true);
    expect(pinPositionUnderlyings('')).toBe(true);
    expect(pinPositionUnderlyings('false')).toBe(false);
    expect(pinPositionUnderlyings('OFF')).toBe(false);
  });
});

describe('MarketHubService — recent exits keep streaming (M0 F1)', () => {
  const enabled = (extra: Record<string, unknown> = {}) =>
    config({ 'hub.enabled': true, 'hub.ownerUserId': 'owner', 'hub.slotCap': 50, 'hub.mcxLateClose': '', 'hub.lineFutures': 'none', ...extra });
  const LUPIN_CE = { exchange: 'NFO', token: '110600', symbol: 'LUPIN29DEC262140CE' };
  const LAURUS_CE = { exchange: 'NFO', token: '120001', symbol: 'LAURUSLABS25NOV26900CE' };
  const CASH: Record<string, { token: string; symbol: string }> = {
    'LUPIN-EQ': { token: '10440', symbol: 'LUPIN-EQ' },
    'LAURUSLABS-EQ': { token: '19234', symbol: 'LAURUSLABS-EQ' },
  };
  const NAMES: Record<string, string> = { '110600': 'LUPIN', '120001': 'LAURUSLABS' };
  const lookups = () => ({
    getInstrumentByToken: jest.fn(async (token: string) => (NAMES[token] ? { name: NAMES[token], expiry: null } : { name: 'X', expiry: null })),
    getInstrumentBySymbol: jest.fn(async (symbol: string) => CASH[symbol] ?? null),
    getNearestFuture: jest.fn().mockResolvedValue(null),
  });
  const saved = process.env.HUB_RECENT_EXIT_MAX;
  afterEach(() => {
    if (saved === undefined) delete process.env.HUB_RECENT_EXIT_MAX;
    else process.env.HUB_RECENT_EXIT_MAX = saved;
    jest.restoreAllMocks();
  });

  async function boot(positions: object, extra: Record<string, unknown> = {}) {
    jest.spyOn(HubEngine.prototype, 'start').mockResolvedValue(undefined);
    const svc = new MarketHubService(enabled(extra) as any, manager(jest.fn().mockResolvedValue(undefined)) as any, positions as any, prisma as any, runner as any, lookups() as any);
    svc.onModuleInit();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    return svc;
  }

  it('a tracker CLOSED today is included as recent-exit (contract + pinned underlying); once the tracker drops it, it is released', async () => {
    const setRecentExits = jest.spyOn(HubEngine.prototype, 'setRecentExits');
    let exits = [LUPIN_CE];
    const positions = {
      openTrackerRefsByUser: jest.fn(),
      openPositionRefsByUser: jest.fn().mockResolvedValue(new Map()),
      recentExitRefsByUser: jest.fn(async () => new Map([['owner', exits]])),
    };
    const svc = await boot(positions);
    // The hub passes its own venue clock (MCX evening, holidays, late close).
    expect(positions.recentExitRefsByUser).toHaveBeenCalledWith(expect.any(Date), 6, expect.any(Function));
    expect(setRecentExits).toHaveBeenLastCalledWith([LUPIN_CE], [{ exchange: 'NSE', token: '10440', symbol: 'LUPIN-EQ' }]);
    const keys = () => svc['engine']!.lineRefs().map((r) => `${r.exchange}:${r.token}`);
    expect(keys()).toContain('NSE:10440');

    exits = []; // closed yesterday / venue shut: the tracker no longer lists it
    await svc['refreshPositions']('owner');
    expect(setRecentExits).toHaveBeenLastCalledWith([], []);
    expect(keys()).not.toContain('NSE:10440');
    svc.onModuleDestroy();
  });

  it('with HUB_RECENT_EXIT_MAX=6 and 10 exits only the newest 6 are held; a re-opened contract is not a recent exit', async () => {
    process.env.HUB_RECENT_EXIT_MAX = '6';
    const setRecentExits = jest.spyOn(HubEngine.prototype, 'setRecentExits');
    const ten = Array.from({ length: 10 }, (_, i) => ({ exchange: 'MCX', token: `90${i}`, symbol: `GOLDM29DEC26${140000 + i * 100}CE` }));
    const positions = {
      openTrackerRefsByUser: jest.fn(),
      openPositionRefsByUser: jest.fn().mockResolvedValue(new Map([['owner', [ten[1]]]])),
      recentExitRefsByUser: jest.fn().mockResolvedValue(new Map([['owner', ten]])),
    };
    const svc = await boot(positions);
    expect(positions.recentExitRefsByUser).toHaveBeenCalledWith(expect.any(Date), 6, expect.any(Function));
    const held = setRecentExits.mock.calls[setRecentExits.mock.calls.length - 1][0].map((r) => r.token);
    expect(held).toEqual(['900', '902', '903', '904', '905', '906']);
    svc.onModuleDestroy();
  });

  it('HUB_RECENT_EXIT_MAX: default 6, 0 turns it off, junk falls back to 6', () => {
    const { recentExitMax } = jest.requireActual('./market-hub.service');
    expect(recentExitMax(undefined)).toBe(6);
    expect(recentExitMax('')).toBe(6);
    expect(recentExitMax('3')).toBe(3);
    expect(recentExitMax('0')).toBe(0);
    expect(recentExitMax('-1')).toBe(6);
    expect(recentExitMax('abc')).toBe(6);
  });

  it('a recent exit’s underlying is pinned only from slots the open positions leave (HUB_SLOT_CAP)', async () => {
    const positions = {
      openTrackerRefsByUser: jest.fn(),
      openPositionRefsByUser: jest.fn().mockResolvedValue(new Map([['owner', [LAURUS_CE]]])),
      recentExitRefsByUser: jest.fn().mockResolvedValue(new Map([['owner', [LUPIN_CE]]])),
    };
    // cap 6 = 4 index lines + the open contract + its pinned underlying: nothing left for the exit's underlying.
    const tight = await boot(positions, { 'hub.slotCap': 6 });
    const keys = (s: MarketHubService) => s['engine']!.lineRefs().map((r) => `${r.exchange}:${r.token}`);
    expect(keys(tight)).toContain('NSE:19234');
    expect(keys(tight)).not.toContain('NSE:10440');
    tight.onModuleDestroy();
    // One more slot: now it is pinned too.
    const roomy = await boot(positions, { 'hub.slotCap': 7 });
    expect(keys(roomy)).toContain('NSE:19234');
    expect(keys(roomy)).toContain('NSE:10440');
    roomy.onModuleDestroy();
  });

  it('a recent-exit lookup failure never costs the open positions their watch', async () => {
    const setPositions = jest.spyOn(HubEngine.prototype, 'setPositions');
    const positions = {
      openTrackerRefsByUser: jest.fn(),
      openPositionRefsByUser: jest.fn().mockResolvedValue(new Map([['owner', [LAURUS_CE]]])),
      recentExitRefsByUser: jest.fn().mockRejectedValue(new Error('db down')),
    };
    const svc = await boot(positions);
    expect(setPositions).toHaveBeenLastCalledWith([LAURUS_CE], [{ exchange: 'NSE', token: '19234', symbol: 'LAURUSLABS-EQ' }]);
    expect(svc['engine']!.lineRefs().map((r) => `${r.exchange}:${r.token}`)).toContain('NSE:19234');
    svc.onModuleDestroy();
  });

  it('when the recent-exit read fails while a new position opens, the kept recent-exit pins are trimmed to the new open budget', async () => {
    let open: Array<typeof LAURUS_CE> = [];
    const recentExitRefsByUser = jest.fn().mockResolvedValue(new Map([['owner', [LUPIN_CE]]]));
    const positions = {
      openTrackerRefsByUser: jest.fn(),
      openPositionRefsByUser: jest.fn(async () => new Map([['owner', open]])),
      recentExitRefsByUser,
    };
    // cap 6 = 4 index lines + 2: the exit's underlying fits while nothing is open.
    const svc = await boot(positions, { 'hub.slotCap': 6 });
    const keys = () => svc['engine']!.lineRefs().map((r) => `${r.exchange}:${r.token}`);
    expect(keys()).toContain('NSE:10440');

    open = [LAURUS_CE];
    recentExitRefsByUser.mockRejectedValue(new Error('db down'));
    await svc['refreshPositions']('owner');
    expect(keys()).toContain('NSE:19234'); // the new open position's underlying wins the slot
    expect(keys()).not.toContain('NSE:10440');
    svc.onModuleDestroy();
  });
});
