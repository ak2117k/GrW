import type { Zone } from '../trade-sentinel/zones/zones';
import type { EnginePaperInput } from '../entry-engine/entry-engine-paper.service';
import { parseSignalTraderConfig } from '../signal-trader/domain/signal-trader.config';
import type { StockMarket } from '../trade-sentinel/zones/zone-watch.service';
import { istTs } from './domain/reentry-fixtures';
import type { ExitedPosition } from './domain/reentry-rules';
import { parseReentryWatchConfig, type ReentryWatchMode } from './reentry-watch.config';
import { ReentryWatchService } from './reentry-watch.service';

const MIN = 60_000;
const DAY = '2026-11-05';

/** The owner's SYRMA call exited at 09:19 (7 Dec shape, on the fixture day). */
const syrmaExit = (o: Partial<ExitedPosition> = {}): ExitedPosition => ({
  refTable: 'trade_trackers', refId: 'syrma-1', origin: 'REAL', symbol: 'SYRMA10NOV261600CE', exchange: 'NFO', underlying: 'SYRMA',
  kind: 'CE', side: 'BUY', entryAt: new Date(istTs(DAY, '09:16')), exitAt: new Date(istTs(DAY, '09:19')), exitPrice: 31.7, userId: 'owner', ...o,
});

const zone = (lo: number, hi: number): Zone => ({ lo, hi, score: 10, sources: ['price'] as Zone['sources'] });
/** Back into the 1592–1602 support after the exit, held, and the 10:00 bar closes above the touching bar's high. */
const bounceBars = () => [
  { ts: istTs(DAY, '09:30'), open: 1612, high: 1614, low: 1608, close: 1610 },
  { ts: istTs(DAY, '09:45'), open: 1610, high: 1604, low: 1595, close: 1600 },
  { ts: istTs(DAY, '10:00'), open: 1600, high: 1607, low: 1599, close: 1606 },
];
const market = (bars = bounceBars()): StockMarket => ({
  bars, zones: [zone(1592, 1602), zone(1640, 1645)], oiAt: null, oiChange: () => null, volumeX: () => null,
});

function masterRows() {
  const rows: Record<string, string>[] = [];
  for (const k of [1560, 1580, 1600, 1620, 1640]) for (const kind of ['CE', 'PE']) {
    rows.push({ token: `S${k}${kind}`, symbol: `SYRMA10NOV26${k}${kind}`, name: 'SYRMA', expiry: '10NOV2026', strike: String(k * 100), lotsize: '350', instrumenttype: 'OPTSTK', exch_seg: 'NFO', tick_size: '5' });
  }
  return rows;
}

function make(o: { mode?: ReentryWatchMode; exits?: ExitedPosition[]; zones?: { marketFor: jest.Mock } | null } = {}) {
  let opened = 0;
  const repo = {
    exitsSince: jest.fn(async () => o.exits ?? [syrmaExit()]),
    reentriesSince: jest.fn(async () => opened),
    openOnUnderlying: jest.fn(async () => opened),
    reentriesOf: jest.fn(async () => ({ count: opened, lastExitAt: null })),
    liveCountsFor: jest.fn(async () => ({ reentriesOfWatch: 0, lastLiveExitAt: null })),
    underlyingOpenOrInFlight: jest.fn(async () => false),
    insertDecision: jest.fn(async () => undefined),
    settleDecision: jest.fn(async () => undefined),
    settleLiveDecision: jest.fn(async () => undefined),
  };
  const engineRepo = { hubBars: jest.fn(async () => []), tableBars: jest.fn(async () => []), strikeLiquidity: jest.fn(async () => new Map()) };
  const signalRepo = { nearestFuture: jest.fn(async () => null) };
  const oi = { input: jest.fn(async () => { throw new Error('no chain'); }) };
  const paper = { open: jest.fn(async (_i: EnginePaperInput) => (opened++, { ok: true as const, tradeId: `t${opened}`, entryPrice: 30 })) };
  const clock = { isOpen: jest.fn(() => true), minutesToClose: jest.fn((_x: string, at?: Date) => Math.round((istTs(DAY, '15:30') - (at ?? new Date()).getTime()) / MIN)) };
  const master = { getInstrumentMaster: jest.fn(async () => masterRows()) };
  const quotes = { ltp: jest.fn(async () => 30) };
  const alert = jest.fn(async () => true);
  const executor = { execute: jest.fn(), place: jest.fn() };
  const zones = o.zones === undefined ? { marketFor: jest.fn(async () => market()) } : o.zones;
  const svc = new ReentryWatchService(
    parseReentryWatchConfig({ REENTRY_WATCH: o.mode ?? 'paper' }),
    { ...parseSignalTraderConfig({}), ownerUserId: 'owner' },
    clock, master, quotes, repo as never, engineRepo as never, signalRepo as never, oi as never, paper as never, alert,
    undefined, executor as never, undefined, {}, undefined, undefined, (zones ?? undefined) as never,
  );
  return { svc, repo, paper, alert, zones, executor };
}

const rows = (repo: { insertDecision: jest.Mock }) => repo.insertDecision.mock.calls.map((c) => (c as unknown as [{ action: string; category: string; reasons: string[] }])[0]);

describe('ReentryWatchService — stock re-entry by zones (paper, 2026-12-07)', () => {
  it('SYRMA REAL exit: a zone bounce after the exit opens a paper CE and alerts with the zone, stop and target', async () => {
    const { svc, repo, paper, alert, zones } = make();
    const [r] = await svc.run(new Date(istTs(DAY, '10:16')));
    expect(zones!.marketFor).toHaveBeenCalledWith('SYRMA', 'NSE', 'owner', 0, expect.any(Date));
    expect(r).toMatchObject({ action: 'SIGNAL', category: 'signal-stock-bounce-same', opened: 't1' });
    expect((paper.open.mock.calls[0] as unknown as [EnginePaperInput])[0]).toMatchObject({ underlying: 'SYRMA', kind: 'CE' });
    const text = (alert.mock.calls[0] as unknown as [string, string])[1];
    expect(text).toMatch(/^Re-entry \(paper\): SYRMA CE same direction — zone bounce/);
    expect(text).toMatch(/1592-1602/);
    expect(text).toMatch(/target: the zone ahead 1640-1645/);
    expect(rows(repo)[0].category).toBe('signal-stock-bounce-same');
  });

  it('a setup that formed before the exit does not signal', async () => {
    const early = bounceBars().map((b) => ({ ...b, ts: b.ts - 60 * MIN })); // 08:30–09:00 bars, before the 09:19 exit
    const { svc, paper } = make({ zones: { marketFor: jest.fn(async () => market(early)) } });
    const [r] = await svc.run(new Date(istTs(DAY, '10:16')));
    expect(r.category).toBe('stock-no-setup');
    expect(paper.open).not.toHaveBeenCalled();
  });

  it('no zones yet: a recorded WAIT stock-no-zones, never a skip', async () => {
    const { svc, repo } = make({ zones: { marketFor: jest.fn(async () => ({ ...market([]), zones: [] })) } });
    const [r] = await svc.run(new Date(istTs(DAY, '10:16')));
    expect(r).toMatchObject({ action: 'WAIT', category: 'stock-no-zones' });
    expect(rows(repo)).toHaveLength(1);
  });

  it('no zone service wired: WAIT stock-no-zones', async () => {
    const { svc } = make({ zones: null });
    const [r] = await svc.run(new Date(istTs(DAY, '10:16')));
    expect(r.category).toBe('stock-no-zones');
  });

  it('a paper exit on a stock is still skipped (only the owner real exits are watched)', async () => {
    const { svc, zones } = make({ exits: [syrmaExit({ origin: 'SIGNAL_PAPER', refTable: 'trades' })] });
    const [r] = await svc.run(new Date(istTs(DAY, '10:16')));
    expect(r.category).toBe('not-in-universe');
    expect(zones!.marketFor).not.toHaveBeenCalled();
  });

  it('REENTRY_WATCH=live: a stock signal still opens PAPER and never reaches the live path', async () => {
    const { svc, paper, executor } = make({ mode: 'live' });
    const [r] = await svc.run(new Date(istTs(DAY, '10:16')));
    expect(r.opened).toBe('t1');
    expect(paper.open).toHaveBeenCalledTimes(1);
    expect(executor.execute).not.toHaveBeenCalled();
    expect(executor.place).not.toHaveBeenCalled();
  });

});
