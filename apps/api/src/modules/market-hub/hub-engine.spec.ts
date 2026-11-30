import { CandleBuilder } from './candles/candle-builder';
import { HubEngine } from './hub-engine';
import { SessionClock } from './session-clock';
import { FakeBroker } from './testing/fake-broker';
import { MemoryCandleRepo } from './testing/memory-candle-repo';
import { MARKET_HOLIDAYS } from '../market-data/services/market-holidays.service';
import { refKey, type InstrumentRef } from './hub.types';

const IST = (local: string) => new Date(new Date(`${local}Z`).getTime() - 5.5 * 3600_000).getTime();
const NIFTY: InstrumentRef = { exchange: 'NSE', token: '99926000', symbol: 'NIFTY' };
const POS: InstrumentRef = { exchange: 'NFO', token: '35001', symbol: 'NIFTY26OCT25000CE' };

function engine(broker = new FakeBroker()) {
  const e = new HubEngine({
    broker,
    clock: new SessionClock({ holidays: MARKET_HOLIDAYS }),
    cap: 50,
    defaults: [NIFTY],
  });
  return { e, broker };
}

describe('HubEngine', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(IST('2026-10-07T10:00:00'));
  });
  afterEach(() => jest.useRealTimers());

  it('connects and subscribes the default context set on start', async () => {
    const { e, broker } = engine();
    await e.start();
    expect(broker.connected).toBe(true);
    expect(broker.subscribed.has('NSE:99926000')).toBe(true);
    e.stop();
  });

  it('watches open positions at priority 0 and drops closed ones', async () => {
    const { e, broker } = engine();
    await e.start();
    await e.setPositions([POS]);
    expect(broker.subscribed.has('NFO:35001')).toBe(true);
    await e.setPositions([]);
    expect(broker.subscribed.has('NFO:35001')).toBe(false);
    e.stop();
  });

  it('answers price() from the book with the right result kind', async () => {
    const { e, broker } = engine();
    await e.start();
    expect(e.price(POS, { maxAgeMs: 5000 })).toEqual({ kind: 'unavailable', reason: 'not-watched' });
    await e.setPositions([POS]);
    broker.emitTick(FakeBroker.tick('35001', 250.5, 'NFO'));
    expect(e.price(POS, { maxAgeMs: 5000 }).kind).toBe('fresh');
    jest.setSystemTime(Date.now() + 6000);
    expect(e.price(POS, { maxAgeMs: 5000 }).kind).toBe('stale');
    e.stop();
  });

  it('keeps running when the broker is down at start, and subscribes once it recovers', async () => {
    const broker = new FakeBroker();
    let down = true;
    broker.connect = async () => {
      if (down) throw new Error('login failed');
      broker.connected = true;
    };
    const realSubscribe = broker.subscribe.bind(broker);
    broker.subscribe = async (refs) => {
      if (down) throw new Error('not connected');
      return realSubscribe(refs);
    };
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    const { e } = engine(broker);
    await expect(e.start()).resolves.toBeUndefined();
    expect(e.status().watched).toBe(1); // the context set is registered regardless
    expect(e.status().lastError).toMatch(/not connected|login failed/);
    down = false;
    await jest.advanceTimersByTimeAsync(30_000); // maintenance tick retries
    expect(broker.subscribed.has('NSE:99926000')).toBe(true);
    expect(e.status().lastError).toBeNull();
    await Promise.resolve();
    expect(unhandled).not.toHaveBeenCalled();
    process.off('unhandledRejection', unhandled);
    e.stop();
  });

  it('reports a status snapshot with the oldest P0 price age and unpriced P0 count', async () => {
    const { e, broker } = engine();
    await e.start();
    await e.setPositions([POS]);
    let s = e.status();
    expect(s.prices.unpricedP0).toBe(1);
    broker.emitTick(FakeBroker.tick('35001', 250.5, 'NFO'));
    jest.setSystemTime(Date.now() + 1500);
    s = e.status();
    expect(s.prices.unpricedP0).toBe(0);
    expect(s.prices.oldestP0AgeMs).toBe(1500);
    expect(s.slots.live).toBe(2);
    expect(s.calendar.missingYear).toBeNull();
    e.stop();
  });

  function engineWithCandles(broker = new FakeBroker(), repo = new MemoryCandleRepo()) {
    const e = new HubEngine({
      broker,
      clock: new SessionClock({ holidays: MARKET_HOLIDAYS }),
      cap: 50,
      defaults: [NIFTY],
      candles: { repo },
    });
    return { e, broker, repo };
  }

  it('has no candle status and refuses candles() when candles are not enabled', async () => {
    const { e } = engine();
    await e.start();
    expect(e.status().candles).toBeNull();
    expect(e.candlesEnabled).toBe(false);
    await expect(e.candles(NIFTY, '1m', 0, 1)).rejects.toThrow(/not enabled/);
    e.stop();
  });

  it('turns live ticks into a tick-sourced 1m bar once the minute closes', async () => {
    const { e, broker, repo } = engineWithCandles();
    await e.start();
    jest.setSystemTime(IST('2026-10-07T10:00:10'));
    broker.emitTick({ ...FakeBroker.tick('99926000', 100, 'NSE'), volume: 1000 });
    jest.setSystemTime(IST('2026-10-07T10:00:40'));
    broker.emitTick({ ...FakeBroker.tick('99926000', 101, 'NSE'), volume: 1300 });
    jest.setSystemTime(IST('2026-10-07T10:01:05'));
    broker.emitTick({ ...FakeBroker.tick('99926000', 102, 'NSE'), volume: 1350 });
    await jest.advanceTimersByTimeAsync(5000);
    const bars = await repo.read('1m', NIFTY, IST('2026-10-07T10:00:00'), IST('2026-10-07T10:01:00'));
    expect(bars).toEqual([{ ts: IST('2026-10-07T10:00:00'), open: 100, high: 101, low: 100, close: 101, volume: 300 }]);
    expect(e.status().candles).toMatchObject({ tickBarsWritten: 1, tickWriteFailures: 0, building: 1 });
    e.stop();
  });

  it('stop() writes the minutes that have ended and never the forming one', async () => {
    const stopAt = async (local: string) => {
      jest.setSystemTime(IST('2026-10-07T10:00:00'));
      const { e, broker, repo } = engineWithCandles();
      await e.start();
      jest.setSystemTime(IST('2026-10-07T10:00:10'));
      broker.emitTick(FakeBroker.tick('99926000', 100, 'NSE'));
      jest.setSystemTime(IST(local));
      e.stop();
      await jest.advanceTimersByTimeAsync(0);
      return repo.read('1m', NIFTY, IST('2026-10-07T10:00:00'), IST('2026-10-07T10:02:00'));
    };
    // 10:00 has ended (inside the close grace): written on stop.
    expect((await stopAt('2026-10-07T10:01:01')).map((b) => b.ts)).toEqual([IST('2026-10-07T10:00:00')]);
    // 10:00 is still forming: never stored.
    expect(await stopAt('2026-10-07T10:00:50')).toEqual([]);
  });

  it('flushBars never rejects, even when closing due bars throws; it counts a write failure', async () => {
    const { e } = engineWithCandles();
    await e.start();
    const spy = jest.spyOn(CandleBuilder.prototype, 'closeDue').mockImplementation(() => {
      throw new Error('builder broke');
    });
    // White-box: flushBars is private and runs from a timer as `void`, where a rejection is unhandled.
    const flush = (e as unknown as { flushBars(now: number): Promise<void> }).flushBars.bind(e);
    await expect(flush(Date.now())).resolves.toBeUndefined();
    expect(e.status().candles).toMatchObject({ tickWriteFailures: 1 });
    spy.mockRestore();
    e.stop();
  });

  it('counts a failed tick-bar write instead of throwing', async () => {
    const repo = new MemoryCandleRepo();
    repo.failWrites = true;
    const { e, broker } = engineWithCandles(new FakeBroker(), repo);
    await e.start();
    broker.emitTick(FakeBroker.tick('99926000', 100, 'NSE'));
    jest.setSystemTime(IST('2026-10-07T10:01:05'));
    broker.emitTick(FakeBroker.tick('99926000', 101, 'NSE'));
    await jest.advanceTimersByTimeAsync(5000);
    expect(e.status().candles).toMatchObject({ tickBarsWritten: 0, tickWriteFailures: 1 });
    e.stop();
  });

  it('candles() fills through the broker’s candles endpoint under the Governor', async () => {
    const { e, broker } = engineWithCandles();
    await e.start();
    const p = e.candles(NIFTY, '1m', IST('2026-10-06T00:00:00'), IST('2026-10-07T00:00:00'));
    await jest.advanceTimersByTimeAsync(1000);
    const r = await p;
    expect(r).toEqual({ candles: [], incomplete: [] });
    expect(broker.candleCalls.map((c) => c.interval)).toEqual(['ONE_MINUTE']);
    expect(e.status().governor.endpoints.candles.callsLastMin).toBe(1);
    e.stop();
  });

  it('runFixup covers tick instruments and watched instruments and records the report', async () => {
    const { e, broker, repo } = engineWithCandles();
    await e.start();
    await repo.upsert('1m', { exchange: 'NSE', token: '2885', symbol: '2885' }, [
      { ts: IST('2026-10-06T10:00:00'), open: 1, high: 1, low: 1, close: 1, volume: 1 },
    ], 'tick');
    const p = e.runFixup('2026-10-06');
    await jest.advanceTimersByTimeAsync(60_000);
    const report = await p;
    expect(report).toMatchObject({ day: '2026-10-06', instruments: 2, calls: 6 }); // NIFTY (watched) + 2885 (tick)
    expect(new Set(broker.candleCalls.map((c) => c.ref.token))).toEqual(new Set(['99926000', '2885']));
    expect(e.status().candles?.lastFixup).toEqual(report);
    e.stop();
  });

  it('onPrice hears live ticks and polled quotes, and a throwing listener cannot break the others', async () => {
    const { e, broker } = engine();
    await e.start();
    const seen: string[] = [];
    e.onPrice(() => {
      throw new Error('consumer bug');
    });
    const off = e.onPrice((p) => seen.push(`${p.source}:${p.ref.exchange}:${p.ref.token}:${p.ltp}`));
    await e.setPositions([POS]);
    broker.emitTick(FakeBroker.tick('35001', 250.5, 'NFO'));
    // Socket down: P0 is polled on the Critical lane every ~2 s. That price must reach listeners too.
    broker.emitState('reconnecting');
    jest.setSystemTime(Date.now() + 3000);
    await jest.advanceTimersByTimeAsync(4000);
    expect(seen[0]).toBe('ws:NFO:35001:250.5');
    expect(seen.some((s) => s.startsWith('quote:NFO:35001:'))).toBe(true);
    expect(e.status().consumers.listenerErrors).toBeGreaterThanOrEqual(2);
    off();
    const count = seen.length;
    broker.emitState('live');
    broker.emitTick(FakeBroker.tick('35001', 251, 'NFO'));
    expect(seen).toHaveLength(count);
    e.stop();
  });

  it('watchMany registers every ref under one owner with a TTL, and never rejects when the broker is down', async () => {
    const broker = new FakeBroker();
    const { e } = engine(broker);
    await e.start();
    broker.subscribe = async () => {
      throw new Error('not connected');
    };
    const A: InstrumentRef = { exchange: 'NSE', token: '2885', symbol: 'RELIANCE' };
    const B: InstrumentRef = { exchange: 'NSE', token: '1594', symbol: 'INFY' };
    await expect(e.watchMany([A, B], 3, 'track:exit', 120_000)).resolves.toBeUndefined();
    expect(e.price(A, { maxAgeMs: 10_000 })).toEqual({ kind: 'unavailable', reason: 'never-priced' });
    expect(e.price(B, { maxAgeMs: 10_000 })).toEqual({ kind: 'unavailable', reason: 'never-priced' });
    expect(e.status().lastError).toMatch(/not connected/);
    jest.setSystemTime(Date.now() + 120_001);
    await jest.advanceTimersByTimeAsync(30_000); // the maintenance tick expires TTL holders
    expect(e.price(A, { maxAgeMs: 10_000 })).toEqual({ kind: 'unavailable', reason: 'not-watched' });
    e.stop();
  });

  it('counts consumer outcomes per consumer and stamps the last hub-served and unpriced times', async () => {
    const { e } = engine();
    await e.start();
    e.recordConsumer('positions', 'hub', 3);
    e.recordConsumer('positions', 'legacy');
    e.recordConsumer('tracks', 'unpriced', 2);
    e.recordConsumer('tracks', 'hub', 0); // nothing to count: no stamp either
    expect(e.status().consumers).toEqual({
      positions: { hub: 3, legacy: 1, unpriced: 0, lastHubAt: Date.now(), lastUnpricedAt: null },
      tracks: { hub: 0, legacy: 0, unpriced: 2, lastHubAt: null, lastUnpricedAt: Date.now() },
      browser: { hub: 0, legacy: 0, unpriced: 0, lastHubAt: null, lastUnpricedAt: null },
      chain: { hub: 0, legacy: 0, unpriced: 0, lastHubAt: null, lastUnpricedAt: null },
      listenerErrors: 0,
      flags: { positions: false, tracks: false, browser: false, chain: false }, // no consumerFlags dep: every switch reads as off
    });
    e.stop();
  });

  it('keeps the candle builder on live socket ticks only: polled quotes reach onPrice but never build bars', async () => {
    const { e, broker } = engineWithCandles();
    await e.start();
    const sources: string[] = [];
    e.onPrice((p) => sources.push(p.source));
    await e.setPositions([POS]);
    // Socket down from the start: POS is only ever priced by Critical-lane quotes.
    broker.emitState('reconnecting');
    jest.setSystemTime(Date.now() + 3000);
    await jest.advanceTimersByTimeAsync(4000);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources.every((s) => s === 'quote')).toBe(true);
    expect(e.status().candles).toMatchObject({ building: 0 });
    // A live tick does build.
    broker.emitState('live');
    broker.emitTick(FakeBroker.tick('35001', 251, 'NFO'));
    expect(e.status().candles).toMatchObject({ building: 1 });
    e.stop();
  });

  it('watches underlyings at priority 1 under the positions owner; a held contract stays priority 0', async () => {
    const { e, broker } = engine();
    await e.start();
    const RELIANCE: InstrumentRef = { exchange: 'NSE', token: '2885', symbol: 'RELIANCE-EQ' };
    const RELFUT: InstrumentRef = { exchange: 'NFO', token: '57001', symbol: 'RELIANCE28OCT26FUT' };
    await e.setPositions([POS, RELFUT, RELIANCE], [NIFTY, RELIANCE]);
    const pri = new Map(e.registry.entries().map((x) => [refKey(x.ref), x.priority]));
    expect(pri.get('NFO:35001')).toBe(0);
    expect(pri.get('NFO:57001')).toBe(0);
    expect(pri.get('NSE:99926000')).toBe(1); // context (P2) + underlying (P1): served as P1
    expect(pri.get('NSE:2885')).toBe(0); // held in cash AND an underlying: the position wins
    expect(broker.subscribed.has('NSE:2885')).toBe(true);
    await e.setPositions([], []);
    const after = new Map(e.registry.entries().map((x) => [refKey(x.ref), x.priority]));
    expect(after.get('NSE:99926000')).toBe(2); // back to context only
    expect(after.has('NSE:2885')).toBe(false);
    expect(after.has('NFO:35001')).toBe(false);
    e.stop();
  });

  it('unwatchMany drops one owner’s watches and reconciles once; another owner keeps the instrument live', async () => {
    const { e, broker } = engine();
    await e.start();
    const A: InstrumentRef = { exchange: 'NSE', token: '2885', symbol: 'RELIANCE' };
    await e.watchMany([A], 4, 'browser:s1', 120_000);
    await e.watchMany([A], 3, 'browser:s2', 120_000);
    await e.unwatchMany([A], 'browser:s1');
    expect(broker.subscribed.has('NSE:2885')).toBe(true);
    await e.unwatchMany([A], 'browser:s2');
    expect(broker.subscribed.has('NSE:2885')).toBe(false);
    expect(e.price(A, { maxAgeMs: 15_000 })).toEqual({ kind: 'unavailable', reason: 'not-watched' });
    e.stop();
  });

  it('unwatchMany never rejects when the broker is down', async () => {
    const broker = new FakeBroker();
    const { e } = engine(broker);
    await e.start();
    const A: InstrumentRef = { exchange: 'NSE', token: '2885', symbol: 'RELIANCE' };
    await e.watchMany([A], 4, 'browser:s1');
    broker.unsubscribe = async () => {
      throw new Error('socket closed');
    };
    await expect(e.unwatchMany([A], 'browser:s1')).resolves.toBeUndefined();
    expect(e.status().lastError).toMatch(/socket closed/);
    e.stop();
  });

  it('counts browser outcomes apart from positions and tracks', async () => {
    const { e } = engine();
    await e.start();
    e.recordConsumer('browser', 'hub', 4);
    e.recordConsumer('browser', 'legacy');
    expect(e.status().consumers.browser).toEqual({ hub: 4, legacy: 1, unpriced: 0, lastHubAt: Date.now(), lastUnpricedAt: null });
    expect(e.status().consumers.positions.hub).toBe(0);
    e.stop();
  });

  it('quoteNow batches 82 legs into two governed quote calls, keyed by EXCHANGE:token', async () => {
    const { e, broker } = engine();
    await e.start();
    broker.quoteCalls.length = 0;
    const refs = Array.from({ length: 82 }, (_, i) => ({ exchange: 'NFO' as const, token: String(40000 + i), symbol: `L${i}` }));
    const p = e.quoteNow(refs, 1);
    await jest.advanceTimersByTimeAsync(1000);
    const out = await p;
    expect(broker.quoteCalls.map((c) => c.length)).toEqual([50, 32]);
    expect(out.size).toBe(82);
    expect(out.get('NFO:40000')).toEqual({ kind: 'ok', tick: expect.objectContaining({ ltp: 100 }) });
    e.stop();
  });

  it('greeks uses the greek budget, merges identical calls, and reports a throttle instead of throwing', async () => {
    const { AngelThrottleError } = await import('../market-data/services/angel-throttle');
    const { e, broker } = engine();
    await e.start();
    broker.greeksImpl = async () => [{ strike: 25000, optionType: 'CE', iv: 13, delta: 0.5, gamma: 0.001, theta: -10, vega: 9 }];
    const [a, b] = await Promise.all([e.greeks('NIFTY', '2026-10-13', 1), e.greeks('NIFTY', '2026-10-13', 1)]);
    expect(a.kind).toBe('ok');
    expect(b).toEqual(a);
    expect(broker.greekCalls).toEqual([{ name: 'NIFTY', expiry: '2026-10-13' }]);

    broker.greeksImpl = async () => {
      throw new AngelThrottleError('rate');
    };
    const pending = e.greeks('BANKNIFTY', '2026-10-13', 1);
    await jest.advanceTimersByTimeAsync(2000);
    expect((await pending).kind).toBe('throttled');
    e.stop();
  });

  it('with chain deps the engine exposes chains, reports chain status, and marks held positions', async () => {
    const { MemoryChainRepo } = await import('./testing/memory-chain-repo');
    const { GreeksCalculatorService } = await import('../options-chain/services/greeks-calculator.service');
    const repo = new MemoryChainRepo();
    repo.heldInfo.set('NFO:35001', { name: 'NIFTY', expiry: '2026-10-27' });
    const e = new HubEngine({
      broker: new FakeBroker(),
      clock: new SessionClock({ holidays: MARKET_HOLIDAYS }),
      cap: 50,
      defaults: [NIFTY],
      chain: { repo, math: new GreeksCalculatorService(), strikesAround: 20, coreUnderlyings: [], snapshots: false },
    });
    await e.start();
    await e.setPositions([POS]);
    await jest.advanceTimersByTimeAsync(0);
    expect(e.chains).not.toBeNull();
    expect(e.status().chain).toEqual(expect.objectContaining({ builds: 0, held: 1 }));
    await expect(e.chains!.chain('NOSUCH', '2026-10-13')).resolves.toEqual({ kind: 'unavailable', reason: 'no-contracts' });
    e.stop();
  });

  it('without chain deps there are no chains and status().chain is null', async () => {
    const { e } = engine();
    expect(e.chains).toBeNull();
    expect(e.status().chain).toBeNull();
  });
});

/**
 * Prod 2026-11-03: CRUDEOIL19NOV26FUT (MCX 573422) lost its subscription at 18:04 IST and its 1m bars for
 * the rest of the MCX evening; the entry engine froze crude at 9218 for 2 h. The lines are pinned, build
 * bars from polled quotes too, and are refilled from the broker's 1m history when their bars go stale.
 */
describe('HubEngine lines', () => {
  const CRUDE: InstrumentRef = { exchange: 'MCX', token: '573422', symbol: 'CRUDEOIL19NOV26FUT' };
  const opt = (i: number): InstrumentRef => ({ exchange: 'MCX', token: `90${i}`, symbol: `CRUDEOILM17NOV26${9100 + i * 50}CE` });

  function lineEngine(cap = 50, broker = new FakeBroker(), repo = new MemoryCandleRepo()) {
    const e = new HubEngine({
      broker,
      clock: new SessionClock({ holidays: MARKET_HOLIDAYS, mcxLateClose: [{ from: '2026-11-02', to: '2027-03-08' }] }),
      cap,
      defaults: [NIFTY],
      candles: { repo },
    });
    return { e, broker, repo };
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(IST('2026-11-03T20:30:00')); // MCX evening; NSE shut
  });
  afterEach(() => jest.useRealTimers());

  it('a pinned line keeps its live slot when new positions fill the cap', async () => {
    const { e, broker } = lineEngine(2);
    await e.start();
    await e.setLines([CRUDE]);
    await e.setPositions([opt(1), opt(2), opt(3)]);
    expect(broker.subscribed.has('MCX:573422')).toBe(true);
    expect(e.status().slots.live).toBe(2);
    await e.setLines([]);
    expect(broker.subscribed.has('MCX:573422')).toBe(false);
    e.stop();
  });

  it('a stale line is refilled from the broker’s 1m history and then counts as fresh', async () => {
    const { e, broker, repo } = lineEngine();
    const bar = (local: string, close: number) => ({ ts: IST(local), open: close, high: close, low: close, close, volume: 10 });
    broker.candlesImpl = async () => [bar('2026-11-03T20:27:00', 8890), bar('2026-11-03T20:28:00', 8885), bar('2026-11-03T20:29:00', 8881)];
    await e.start();
    await e.setLines([CRUDE]);
    expect(e.status().candles?.lines.stale).toEqual(['MCX:573422']);
    const p = e.checkLines();
    await jest.advanceTimersByTimeAsync(1000);
    await p;
    const calls = broker.candleCalls.filter((c) => c.ref.token === '573422');
    expect(calls.map((c) => c.interval)).toEqual(['ONE_MINUTE']);
    const rows = await repo.read('1m', CRUDE, IST('2026-11-03T20:00:00'), IST('2026-11-03T20:30:00'));
    expect(rows.map((r) => r.close)).toEqual([8890, 8885, 8881]);
    expect(repo.rows['1m'].get('MCX:573422')?.get(IST('2026-11-03T20:29:00'))?.source).toBe('broker');
    expect(e.status().candles?.lines).toMatchObject({ count: 1, stale: [], refills: 1, refillFailures: 0 });
    // Fresh now: the next check asks nothing.
    await e.checkLines();
    expect(broker.candleCalls.filter((c) => c.ref.token === '573422')).toHaveLength(1);
    e.stop();
  });

  it('a line with flowing ticks is never refilled', async () => {
    const { e, broker } = lineEngine();
    await e.start();
    await e.setLines([CRUDE]);
    jest.setSystemTime(IST('2026-11-03T20:30:10'));
    broker.emitTick(FakeBroker.tick('573422', 8881, 'MCX'));
    jest.setSystemTime(IST('2026-11-03T20:31:05'));
    broker.emitTick(FakeBroker.tick('573422', 8879, 'MCX')); // closes the 20:30 bar
    await e.checkLines(IST('2026-11-03T20:31:30'));
    expect(broker.candleCalls).toHaveLength(0);
    e.stop();
  });

  it('a line keeps getting bars from polled quotes while the socket is down; a position does not', async () => {
    const { e, broker, repo } = lineEngine();
    await e.start();
    await e.setLines([CRUDE]);
    await e.setPositions([opt(1)]);
    broker.emitState('reconnecting');
    await jest.advanceTimersByTimeAsync(70_000); // past 20:31 + close grace + a flush
    const crude = await repo.read('1m', CRUDE, IST('2026-11-03T20:30:00'), IST('2026-11-03T20:31:00'));
    expect(crude).toHaveLength(1);
    expect(crude[0].close).toBe(100);
    expect(await repo.read('1m', opt(1), IST('2026-11-03T20:00:00'), IST('2026-11-03T21:00:00'))).toEqual([]);
    e.stop();
  });

  it('checkLines never rejects when the store read throws; it counts a refill failure', async () => {
    const { e, repo } = lineEngine();
    await e.start();
    await e.setLines([CRUDE]);
    jest.spyOn(repo, 'dayCounts').mockRejectedValue(new Error('db down'));
    await expect(e.checkLines()).resolves.toBeUndefined();
    expect(e.status().candles?.lines).toMatchObject({ refillFailures: 1, lastRefillError: 'MCX:573422: db down' });
    e.stop();
  });
});

describe('HubEngine recent exits (M0 F1)', () => {
  const CRUDE: InstrumentRef = { exchange: 'MCX', token: '573422', symbol: 'CRUDEOIL19NOV26FUT' };
  const opt = (i: number): InstrumentRef => ({ exchange: 'MCX', token: `90${i}`, symbol: `CRUDEOILM17NOV26${9100 + i * 50}CE` });

  function exitEngine(cap = 50, broker = new FakeBroker(), repo = new MemoryCandleRepo()) {
    const e = new HubEngine({
      broker,
      clock: new SessionClock({ holidays: MARKET_HOLIDAYS, mcxLateClose: [{ from: '2026-11-02', to: '2027-03-08' }] }),
      cap,
      defaults: [NIFTY],
      candles: { repo },
    });
    return { e, broker, repo };
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(IST('2026-11-03T20:30:00')); // MCX evening; NSE shut
  });
  afterEach(() => jest.useRealTimers());

  it('setPositions([]) after setRecentExits([ref]) keeps the ref registered', async () => {
    const { e } = exitEngine();
    await e.start();
    await e.setPositions([opt(1)]);
    await e.setRecentExits([opt(1)], [CRUDE]);
    await e.setPositions([]);
    expect(e.registry.has('MCX:901')).toBe(true);
    expect(e.registry.has('MCX:573422')).toBe(true);
    const pri = new Map(e.registry.entries().map((x) => [refKey(x.ref), x.priority]));
    expect(pri.get('MCX:901')).toBe(2); // the contract at P2: never outranks an open position
    await e.setRecentExits([]);
    expect(e.registry.has('MCX:901')).toBe(false);
    expect(e.registry.has('MCX:573422')).toBe(false);
    e.stop();
  });

  it('a polled price for a recent-exit ref yields a ClosedBar', async () => {
    // cap 1: the line takes the only live slot, so the recent exit is polled on the near-live tier.
    const { e, repo } = exitEngine(1);
    await e.start();
    await e.setLines([CRUDE]);
    await e.setRecentExits([opt(1)]);
    await jest.advanceTimersByTimeAsync(70_000); // past 20:31 + close grace + a flush
    const bars = await repo.read('1m', opt(1), IST('2026-11-03T20:30:00'), IST('2026-11-03T20:31:00'));
    expect(bars).toHaveLength(1);
    expect(bars[0].close).toBe(100);
    e.stop();
  });

  it('live positions keep their slots when the cap is reached', async () => {
    const { e, broker } = exitEngine(2);
    await e.start();
    await e.setRecentExits([opt(1), opt(2)]);
    expect(broker.subscribed.has('MCX:901')).toBe(true);
    await e.setPositions([opt(3), opt(4)]);
    expect(broker.subscribed.has('MCX:903')).toBe(true);
    expect(broker.subscribed.has('MCX:904')).toBe(true);
    expect(broker.subscribed.has('MCX:901')).toBe(false);
    expect(broker.subscribed.has('MCX:902')).toBe(false);
    e.stop();
  });
});
