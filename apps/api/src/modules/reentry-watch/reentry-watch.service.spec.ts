import { readFileSync } from 'fs';
import { join } from 'path';
import type { Bar1m } from '../entry-engine/domain/entry-decision';
import { enginePaperDto, type EnginePaperInput } from '../entry-engine/entry-engine-paper.service';
import { PAPER_WATCH_STRATEGIES } from '../signal-trader/domain/paper';
import { parseSignalTraderConfig } from '../signal-trader/domain/signal-trader.config';
import { ISOLATED_PAPER_STRATEGIES } from '../trade-engine/services/risk-manager.service';
import { bankNiftyBars, istTs, niftyBars, niftyReversalBars } from './domain/reentry-fixtures';
import type { ExitedPosition } from './domain/reentry-rules';
import { parseReentryWatchConfig, REENTRY_STRATEGY, type ReentryWatchMode } from './reentry-watch.config';
import { ReentryWatchService } from './reentry-watch.service';

const MIN = 60_000;
const DAY = '2026-11-05';

const niftyExit: ExitedPosition = {
  refTable: 'trades', refId: 'p-nifty', origin: 'SIGNAL_PAPER', symbol: 'NIFTY09NOV2624400CE', exchange: 'NFO', underlying: 'NIFTY',
  kind: 'CE', side: 'BUY', entryAt: new Date(istTs(DAY, '09:40')), exitAt: new Date(istTs(DAY, '10:01')), exitPrice: 147.15,
};
const bankExit: ExitedPosition = {
  refTable: 'trades', refId: 'p-bank', origin: 'ENGINE_PAPER', symbol: 'BANKNIFTY23NOV2656900CE', exchange: 'NFO', underlying: 'BANKNIFTY',
  kind: 'CE', side: 'BUY', entryAt: new Date(istTs(DAY, '09:35')), exitAt: new Date(istTs(DAY, '10:07')), exitPrice: 745.75,
};

/** Scrip-master rows (strike ×100, as Angel ships them) for the nearest non-expiry-day series. */
function masterRows() {
  const rows: Record<string, string>[] = [];
  const add = (name: string, expiry: string, ddmmmyy: string, strikes: number[], lot: string) => {
    for (const k of strikes) for (const kind of ['CE', 'PE']) {
      rows.push({ token: `${name}${k}${kind}`, symbol: `${name}${ddmmmyy}${k}${kind}`, name, expiry, strike: String(k * 100), lotsize: lot, instrumenttype: 'OPTIDX', exch_seg: 'NFO', tick_size: '5' });
    }
  };
  add('NIFTY', '10NOV2026', '10NOV26', [24100, 24150, 24200, 24250, 24300, 24350, 24400, 24450, 24500, 24550], '75');
  add('BANKNIFTY', '25NOV2026', '25NOV26', [56800, 56900, 57000, 57100, 57200], '35');
  return rows;
}

function make(o: { mode?: ReentryWatchMode; exits?: ExitedPosition[]; bars?: Bar1m[]; today?: number; oiFails?: boolean } = {}) {
  const bars = o.bars ?? niftyBars();
  let opened = 0;
  const repo = {
    exitsSince: jest.fn(async () => o.exits ?? [niftyExit]),
    reentriesSince: jest.fn(async () => (o.today ?? 0) + opened),
    openOnUnderlying: jest.fn(async () => opened),
    reentriesOf: jest.fn(async () => ({ count: opened, lastExitAt: null })),
    insertDecision: jest.fn(async () => undefined),
    settleDecision: jest.fn(async () => undefined),
  };
  const engineRepo = {
    hubBars: jest.fn(async () => [] as Bar1m[]),
    tableBars: jest.fn(async (_e: string, _t: string, from: Date, to: Date) => bars.filter((b) => b.ts >= from.getTime() && b.ts <= to.getTime())),
    strikeLiquidity: jest.fn(async () => new Map()),
  };
  const signalRepo = { nearestFuture: jest.fn(async () => null) };
  const oi = { input: jest.fn(async () => { throw new Error('no chain'); }) };
  const paper = {
    open: jest.fn(async (_i: EnginePaperInput) => {
      opened++;
      return { ok: true as const, tradeId: `t${opened}`, entryPrice: 150 };
    }),
  };
  const clock = { isOpen: jest.fn(() => true), minutesToClose: jest.fn((_x: string, at?: Date) => Math.round((istTs(DAY, '15:30') - (at ?? new Date()).getTime()) / MIN)) };
  const master = { getInstrumentMaster: jest.fn(async () => masterRows()) };
  const quotes = { ltp: jest.fn(async () => 150) };
  const alert = jest.fn(async () => true);
  const svc = new ReentryWatchService(
    parseReentryWatchConfig({ REENTRY_WATCH: o.mode ?? 'paper' }),
    { ...parseSignalTraderConfig({}), ownerUserId: 'owner' },
    clock, master, quotes, repo as never, engineRepo as never, signalRepo as never, oi as never, paper as never, alert,
  );
  return { svc, repo, paper, alert, quotes };
}

/** Run the cron every 2 min from `from` to `to` IST. */
async function session(svc: ReentryWatchService, from: string, to: string) {
  for (let t = istTs(DAY, from); t <= istTs(DAY, to); t += 2 * MIN) await svc.run(new Date(t));
}

const firstOpen = (paper: { open: jest.Mock }) => paper.open.mock.calls[0][0] as EnginePaperInput;

describe('ReentryWatchService', () => {
  it('REENTRY_WATCH defaults to paper; off ⇒ the watch reads and opens nothing', async () => {
    expect(parseReentryWatchConfig({}).mode).toBe('paper');
    // 2026-11-23: 'live' is a mode now (reentry-watch.service.live.spec.ts); anything unrecognised is still paper.
    expect(parseReentryWatchConfig({ REENTRY_WATCH: 'yes please' })).toMatchObject({ mode: 'paper' });
    const { svc, repo, paper, alert } = make({ mode: 'off' });
    expect(await svc.run(new Date(istTs(DAY, '11:00')))).toEqual([]);
    await svc.tick();
    expect(repo.exitsSince).not.toHaveBeenCalled();
    expect(repo.insertDecision).not.toHaveBeenCalled();
    expect(paper.open).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it('2026-11-05 NIFTY09NOV2624400CE exit 10:01: one SAME re-entry (paper CE, REENTRY_WATCH) + Telegram, rows only on change', async () => {
    const { svc, repo, paper, alert } = make();
    await session(svc, '10:03', '13:00');
    expect(paper.open).toHaveBeenCalledTimes(1);
    const i = firstOpen(paper);
    expect(i).toMatchObject({ underlying: 'NIFTY', kind: 'CE', expiry: '2026-11-10' });
    expect(i.plan.tradingsymbol).toMatch(/^NIFTY10NOV2624[45]\d0CE$/);
    expect(i.brand).toMatchObject({ strategy: REENTRY_STRATEGY, source: 'reentry-watch / paper' });
    expect(i.brand!.tags).toEqual(expect.arrayContaining(['reentry-watch', 'underlying:NIFTY', 'reentry-of:trades:p-nifty', 'reentry:same']));
    expect(alert).toHaveBeenCalledTimes(1);
    expect((alert.mock.calls[0] as unknown as [string, string])[1]).toMatch(/^Re-entry \(paper\): NIFTY CE same direction — NIFTY [\d,.]+ back above the 10:01 exit point [\d,.]+ with the trend bullish; bought NIFTY10NOV26\d+CE @ 150$/);
    const rows = repo.insertDecision.mock.calls.map((c) => (c as unknown as [{ action: string; category: string; at: Date }])[0]);
    expect(rows[0].category).toBe('cooldown');
    const sig = rows.find((r) => r.action === 'SIGNAL')!;
    expect(sig.category).toBe('signal-same');
    expect(sig.at.getTime()).toBeGreaterThanOrEqual(istTs(DAY, '10:11'));
    // Category changes only (90 ticks → a handful of rows); after the open the watch waits on the open position.
    expect(rows.length).toBeLessThan(15);
    expect(rows[rows.indexOf(sig) + 1]?.category).toBe('position-open');
    expect(repo.settleDecision).toHaveBeenCalledWith(expect.any(String), 't1', expect.stringContaining('paper: opened NIFTY10NOV26'), expect.objectContaining({ exchange: 'NFO' }));
  });

  it('2026-11-05 BANKNIFTY23NOV2656900CE exit 10:07: SAME re-entry once the index resumes up', async () => {
    const { svc, paper, alert } = make({ exits: [bankExit], bars: bankNiftyBars() });
    await session(svc, '10:09', '13:43');
    expect(paper.open).toHaveBeenCalledTimes(1);
    expect(firstOpen(paper)).toMatchObject({ underlying: 'BANKNIFTY', kind: 'CE' });
    expect((alert.mock.calls[0] as unknown as [string, string])[1]).toContain('Re-entry (paper): BANKNIFTY CE same direction');
  });

  it('reversal: the CE exit, then the index falls ⇒ OPPOSITE re-entry buys a PE (OI unreadable does not block)', async () => {
    const { svc, paper, alert } = make({ bars: niftyReversalBars() });
    await session(svc, '10:03', '14:00');
    expect(paper.open).toHaveBeenCalledTimes(1);
    const i = firstOpen(paper);
    expect(i.kind).toBe('PE');
    expect(i.brand!.tags).toContain('reentry:opposite');
    expect((alert.mock.calls[0] as unknown as [string, string])[1]).toContain('NIFTY PE opposite direction');
  });

  it('the daily cap: 5 re-entries already today ⇒ recorded as CAP once, nothing opened', async () => {
    const { svc, repo, paper } = make({ today: 5 });
    await session(svc, '10:03', '12:00');
    expect(paper.open).not.toHaveBeenCalled();
    const cats = repo.insertDecision.mock.calls.map((c) => (c as unknown as [{ category: string }])[0].category);
    expect(cats).toEqual(['cap-day']);
  });

  it('a PAPER exit outside the universe is recorded once as SKIP', async () => {
    const stock: ExitedPosition = { ...niftyExit, refId: 'p-rel', symbol: 'RELIANCE25NOV261500CE', underlying: 'RELIANCE' };
    const { svc, repo, paper } = make({ exits: [stock] });
    await session(svc, '10:03', '10:30');
    expect(repo.insertDecision).toHaveBeenCalledTimes(1);
    expect((repo.insertDecision.mock.calls[0] as unknown as [{ action: string }])[0].action).toBe('SKIP');
    expect(paper.open).not.toHaveBeenCalled();
  });

  it('a REAL stock exit is watched by zones since 7 Dec: with no zone watch wired it waits (no-zones), nothing opens', async () => {
    const stock: ExitedPosition = { ...niftyExit, refTable: 'trade_trackers', refId: 'tr1', origin: 'REAL', symbol: 'RELIANCE25NOV261500CE', underlying: 'RELIANCE' };
    const { svc, repo, paper } = make({ exits: [stock] });
    await session(svc, '10:03', '10:30');
    const cats = repo.insertDecision.mock.calls.map((c) => (c as unknown as [{ category: string }])[0].category);
    expect(cats).toEqual(['cooldown', 'stock-no-zones']);
    expect(paper.open).not.toHaveBeenCalled();
  });

  describe('one decider per trade (M1 Task 16): a plan owns re-entry, the entry judge stays out of it', () => {
    const realExit: ExitedPosition = { ...niftyExit, refTable: 'trade_trackers', refId: 'tr-nifty', origin: 'REAL', userId: 'owner' };
    type Own = { ownsTracker: jest.Mock; ownsReentry: jest.Mock };
    const owning = (v: boolean | 'throw'): Own => ({
      ownsTracker: jest.fn(async () => false),
      ownsReentry: jest.fn(async (_x: unknown) => {
        if (v === 'throw') throw new Error('plans db down');
        return v;
      }),
    });

    /** The watch with an AI judge (ENTER), a fake live executor and (optionally) the plan-ownership port. */
    function makeOwned(o: { mode?: ReentryWatchMode; exits?: ExitedPosition[]; ownership?: Own } = {}) {
      const base = make({ mode: o.mode ?? 'paper', exits: o.exits });
      const repo = Object.assign(base.repo, {
        liveCountsFor: jest.fn(async () => ({ reentriesOfWatch: 0, liveToday: 0, liveLossesToday: 0, lastLiveExitAt: null })),
        underlyingOpenOrInFlight: jest.fn(async () => false),
        settleLiveDecision: jest.fn(async (_id: string, _p: Record<string, unknown>) => undefined),
      });
      const judge = { judge: jest.fn(async (_i: unknown, _at: Date) => ({ ok: true, mode: 'on', verdict: { decision: 'ENTER' }, latencyMs: 1, open: true, note: 'judge on ENTER' })) };
      const executor = { resume: jest.fn(async () => undefined), place: jest.fn(async () => ({ kind: 'PLACED', orderRowId: 'so1', brokerOrderId: 'B1' })) };
      const funds = { available: jest.fn(async () => 500_000) };
      const s = base.svc as unknown as Record<string, unknown>;
      Object.assign(s.signalRepo as object, { signalLossToday: jest.fn(async () => 0) });
      const svc = new ReentryWatchService(
        parseReentryWatchConfig({ REENTRY_WATCH: o.mode ?? 'paper' }),
        { ...parseSignalTraderConfig({}), ownerUserId: 'owner' },
        s.clock as never, s.master as never, s.quotes as never, repo as never, s.engineRepo as never, s.signalRepo as never, s.oi as never, s.paper as never, base.alert,
        judge as never, executor as never, funds as never, {}, undefined, o.ownership as never,
      );
      const signalLive = jest.spyOn(svc as unknown as { signalLive: (...a: unknown[]) => Promise<unknown> }, 'signalLive');
      return { svc, repo, judge, executor, paper: base.paper, alert: base.alert, signalLive };
    }

    async function sessionResults(svc: ReentryWatchService, from: string, to: string) {
      const out: Awaited<ReturnType<ReentryWatchService['run']>> = [];
      for (let t = istTs(DAY, from); t <= istTs(DAY, to); t += 2 * MIN) out.push(...(await svc.run(new Date(t))));
      return out;
    }

    const limitsOf = (repo: { settleLiveDecision: jest.Mock }) => repo.settleLiveDecision.mock.calls.map((c) => (c[1] as { limit?: string }).limit);

    it('ownsReentry true (live mode, REAL exit) ⇒ SKIP PLAN_OWNS_REENTRY: recorded, judge NOT called, no paper / no live', async () => {
      const ownership = owning(true);
      const h = makeOwned({ mode: 'live', exits: [realExit], ownership });
      const results = await sessionResults(h.svc, '10:03', '13:00');
      const owned = results.filter((r) => r.note?.includes('PLAN_OWNS_REENTRY'));
      expect(owned.length).toBeGreaterThanOrEqual(1);
      for (const r of owned) expect(r).toMatchObject({ action: 'SKIP', opened: null });
      expect(owned.every((r) => !r.live)).toBe(true);
      // M1 Task 27 carry (T20): the exited position's underlying direction (bought CE = LONG) — else a WATCHING plan never owns.
      expect(ownership.ownsReentry).toHaveBeenCalledWith({ userId: 'owner', underlying: 'NIFTY', trackerId: 'tr-nifty', direction: 'LONG' });
      expect(h.judge.judge).not.toHaveBeenCalled();
      expect(h.signalLive).not.toHaveBeenCalled();
      expect(h.executor.place).not.toHaveBeenCalled();
      expect(h.paper.open).not.toHaveBeenCalled();
      expect(h.alert).not.toHaveBeenCalled();
      // Recorded as today: the SIGNAL row is written, then settled with the reason (limit PLAN_OWNS_REENTRY).
      const sig = h.repo.insertDecision.mock.calls.map((c) => (c as unknown as [{ action: string; id: string }])[0]).filter((r) => r.action === 'SIGNAL');
      expect(sig.length).toBe(owned.length);
      expect(limitsOf(h.repo)).toEqual(owned.map(() => 'PLAN_OWNS_REENTRY'));
      // The row's mode is left as written (not forced to 'paper'): nothing was opened in any mode.
      for (const c of h.repo.settleLiveDecision.mock.calls) expect((c[1] as { mode?: string }).mode).toBeUndefined();
      expect(h.repo.settleDecision).toHaveBeenCalledWith(sig[0].id, null, expect.stringContaining('PLAN_OWNS_REENTRY'), null);
    });

    it('ownsReentry true (paper mode, paper exit) ⇒ nothing opened, judge not asked; trackerId null for a paper trade', async () => {
      const ownership = owning(true);
      const h = makeOwned({ ownership });
      const results = await sessionResults(h.svc, '10:03', '13:00');
      expect(results.some((r) => r.action === 'SKIP' && r.note?.includes('PLAN_OWNS_REENTRY'))).toBe(true);
      expect(ownership.ownsReentry).toHaveBeenCalledWith({ userId: 'owner', underlying: 'NIFTY', trackerId: null, direction: 'LONG' });
      expect(h.judge.judge).not.toHaveBeenCalled();
      expect(h.paper.open).not.toHaveBeenCalled();
      expect(h.signalLive).not.toHaveBeenCalled();
    });

    it('asks with the exited position direction: bought PE / sold CE = SHORT, sold PE = LONG (M1 Task 27 carry)', async () => {
      type Asker = { planOwnership: (x: ExitedPosition, key: string, at: Date) => Promise<unknown> };
      for (const [kind, side, want] of [['CE', 'BUY', 'LONG'], ['PE', 'BUY', 'SHORT'], ['CE', 'SELL', 'SHORT'], ['PE', 'SELL', 'LONG']] as const) {
        const ownership = owning(false);
        const h = makeOwned({ ownership });
        await (h.svc as unknown as Asker).planOwnership({ ...niftyExit, kind, side }, 'k', new Date(istTs(DAY, '10:05')));
        expect(ownership.ownsReentry).toHaveBeenCalledWith(expect.objectContaining({ underlying: 'NIFTY', direction: want }));
      }
    });

    it('the port throws ⇒ SKIP PLAN_OWNERSHIP_UNKNOWN: no entry of any kind, never two deciders', async () => {
      const ownership = owning('throw');
      const h = makeOwned({ mode: 'live', exits: [realExit], ownership });
      const results = await sessionResults(h.svc, '10:03', '13:00');
      const unknown = results.filter((r) => r.note?.includes('PLAN_OWNERSHIP_UNKNOWN'));
      expect(unknown.length).toBeGreaterThanOrEqual(1);
      for (const r of unknown) expect(r).toMatchObject({ action: 'SKIP', opened: null });
      expect(h.judge.judge).not.toHaveBeenCalled();
      expect(h.signalLive).not.toHaveBeenCalled();
      expect(h.executor.place).not.toHaveBeenCalled();
      expect(h.paper.open).not.toHaveBeenCalled();
      expect(limitsOf(h.repo).every((l) => l === 'PLAN_OWNERSHIP_UNKNOWN')).toBe(true);
      for (const c of h.repo.settleLiveDecision.mock.calls) expect((c[1] as { mode?: string }).mode).toBeUndefined();
    });

    it('the port says not owned (TRADE_PLAN_REENTRY=off) ⇒ exactly today: the judge decides, the live path runs', async () => {
      const ownership = owning(false);
      const h = makeOwned({ mode: 'live', exits: [realExit], ownership });
      await sessionResults(h.svc, '10:03', '13:00');
      expect(ownership.ownsReentry).toHaveBeenCalled();
      expect(h.judge.judge).toHaveBeenCalledTimes(1);
      expect((h.judge.judge.mock.calls[0] as unknown as [{ source: string }])[0].source).toBe('REENTRY_WATCH');
      expect(h.signalLive).toHaveBeenCalledTimes(1);
      expect(limitsOf(h.repo)).not.toContain('PLAN_OWNS_REENTRY');
    });

    it('the port says not owned in paper mode ⇒ the paper re-entry opens as today (judge asked first)', async () => {
      const h = makeOwned({ ownership: owning(false) });
      await sessionResults(h.svc, '10:03', '13:00');
      expect(h.judge.judge).toHaveBeenCalledTimes(1);
      expect(h.paper.open).toHaveBeenCalledTimes(1);
    });

    it('port absent (not wired) ⇒ the existing SIGNAL path calls the judge as before and opens the paper re-entry', async () => {
      const h = makeOwned();
      await sessionResults(h.svc, '10:03', '13:00');
      expect(h.judge.judge).toHaveBeenCalledTimes(1);
      expect(h.paper.open).toHaveBeenCalledTimes(1);
      expect(h.repo.settleLiveDecision).not.toHaveBeenCalled();
    });
  });

  it('never a real order: paper path only, isPaper: true, the module never touches broker / order code', () => {
    expect(PAPER_WATCH_STRATEGIES).toContain(REENTRY_STRATEGY);
    expect(ISOLATED_PAPER_STRATEGIES.has(REENTRY_STRATEGY)).toBe(true);
    const plan = { tradingsymbol: 'NIFTY10NOV2624450CE', token: 'x', exchange: 'NFO', side: 'BUY', qty: 75, ltp: 150, limitPrice: 151, sl: 112.5, targets: [225], lotSize: 75, tickSize: 0.05 };
    const dto = enginePaperDto({ decisionId: 'd', plan: plan as never, underlying: 'NIFTY', kind: 'CE', strike: 24450, expiry: '2026-11-10', why: '', brand: { strategy: REENTRY_STRATEGY, source: 'reentry-watch / paper', tags: ['reentry-watch'], label: 'Re-entry watch' } }) as unknown as Record<string, unknown>;
    expect(dto).toMatchObject({ isPaper: true, strategy: REENTRY_STRATEGY, source: 'reentry-watch / paper', entryTags: ['reentry-watch'] });
    for (const f of ['reentry-watch.service.ts', 'reentry-watch.module.ts', 'reentry-watch.repository.ts', 'domain/reentry-rules.ts']) {
      const src = readFileSync(join(__dirname, f), 'utf8');
      expect(src).not.toMatch(/placeOrder|OrderService|order-placement|smartapi|BrokerAdapter|LiveOrder/i);
      expect(src).not.toMatch(/isPaper:\s*false/);
    }
  });
});
