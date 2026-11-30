import type { Bar1m } from '../entry-engine/domain/entry-decision';
import { parseSignalTraderConfig } from '../signal-trader/domain/signal-trader.config';
import { istTs, niftyBars } from './domain/reentry-fixtures';
import type { ExitedPosition } from './domain/reentry-rules';
import { parseReentryWatchConfig, type ReentryWatchMode } from './reentry-watch.config';
import { judgeGateBlock, REENTRY_JUDGE_GATE_SOURCE, ReentryWatchService } from './reentry-watch.service';

/**
 * M0 F7 (2026-11-30): every AI entry judge refusal (WAIT or SKIP) stores limit_hit 'JUDGE' — paper-source watches and
 * paper mode too, not only live-eligible ones — and writes one gate_block_grades row (source 'reentry-judge').
 */
const MIN = 60_000;
const DAY = '2026-11-05';

const paperExit: ExitedPosition = {
  refTable: 'trades', refId: 'p-nifty', origin: 'SIGNAL_PAPER', symbol: 'NIFTY09NOV2624400CE', exchange: 'NFO', underlying: 'NIFTY',
  kind: 'CE', side: 'BUY', entryAt: new Date(istTs(DAY, '09:40')), exitAt: new Date(istTs(DAY, '10:01')), exitPrice: 147.15,
};

type Row = { id: string; action: string };

function make(o: { mode: ReentryWatchMode; decision: 'WAIT' | 'SKIP'; gate?: boolean; unavailable?: boolean }) {
  const bars: Bar1m[] = niftyBars();
  const repo = {
    exitsSince: jest.fn(async () => [paperExit]),
    reentriesSince: jest.fn(async () => 0),
    openOnUnderlying: jest.fn(async () => 0),
    reentriesOf: jest.fn(async () => ({ count: 0, lastExitAt: null })),
    insertDecision: jest.fn(async (_r: Row) => undefined),
    settleDecision: jest.fn(async () => undefined),
    settleLiveDecision: jest.fn(async (_id: string, _p: { mode?: string; limit?: string | null; detail?: string | null }) => undefined),
    liveCountsFor: jest.fn(async () => ({ reentriesOfWatch: 0, liveToday: 0, liveLossesToday: 0 })),
    underlyingOpenOrInFlight: jest.fn(async () => false),
    pendingLiveReentryOrders: jest.fn(async () => []),
  };
  const engineRepo = {
    hubBars: jest.fn(async () => [] as Bar1m[]),
    tableBars: jest.fn(async (_e: string, _t: string, from: Date, to: Date) => bars.filter((b) => b.ts >= from.getTime() && b.ts <= to.getTime())),
    strikeLiquidity: jest.fn(async () => new Map()),
  };
  const signalRepo = { nearestFuture: jest.fn(async () => null), signalLossToday: jest.fn(async () => 0) };
  const oi = { input: jest.fn(async () => { throw new Error('no chain'); }) };
  const paper = { open: jest.fn(async () => ({ ok: true as const, tradeId: 't1', entryPrice: 100 })) };
  const clock = { isOpen: jest.fn(() => true), minutesToClose: jest.fn((_x: string, at?: Date) => Math.round((istTs(DAY, '15:30') - (at ?? new Date()).getTime()) / MIN)) };
  const judge = {
    judge: jest.fn(async () =>
      o.unavailable
        ? { ok: false, mode: 'on', reason: 'timeout', latencyMs: 1, open: false, note: 'AI entry judge unavailable (timeout) — not opened' }
        : { ok: true, mode: 'on', verdict: { decision: o.decision }, latencyMs: 1, open: false, note: `AI entry judge ${o.decision} (high): chasing` }),
  };
  const gateBlocks = { record: jest.fn(async (_r: unknown) => undefined) };
  const svc = new ReentryWatchService(
    parseReentryWatchConfig({ REENTRY_WATCH: o.mode }),
    { ...parseSignalTraderConfig({}), ownerUserId: 'owner' },
    clock, { getInstrumentMaster: jest.fn(async () => []) }, { ltp: jest.fn(async () => 100) },
    repo as never, engineRepo as never, signalRepo as never, oi as never, paper as never, jest.fn(async () => true),
    judge as never, undefined, undefined, {}, (o.gate === false ? undefined : gateBlocks) as never,
  );
  return { svc, repo, judge, paper, gateBlocks };
}

async function session(svc: ReentryWatchService, from: string, to: string) {
  for (let t = istTs(DAY, from); t <= istTs(DAY, to); t += 2 * MIN) await svc.run(new Date(t));
}

const signalIds = (repo: ReturnType<typeof make>['repo']) => repo.insertDecision.mock.calls.map((c) => c[0]).filter((r) => r.action === 'SIGNAL').map((r) => r.id);

describe('ReentryWatchService — every judge refusal is limit JUDGE + a gate block row (M0 F7)', () => {
  it.each([
    ['paper mode, WAIT', 'paper', 'WAIT'],
    ['paper mode, SKIP', 'paper', 'SKIP'],
    ['live mode, paper-source watch, WAIT', 'live', 'WAIT'],
  ] as const)('every entry-judge refusal (WAIT or SKIP) writes limit_hit=JUDGE — paper-source watches too (%s)', async (_n, mode, decision) => {
    const { svc, repo, judge, paper } = make({ mode, decision });
    await session(svc, '10:03', '13:00');
    expect(paper.open).not.toHaveBeenCalled();
    const refusals = judge.judge.mock.calls.length;
    expect(refusals).toBeGreaterThan(1); // re-asked after REENTRY_JUDGE_RETRY_MS while the trigger stands
    const judgeSettles = repo.settleLiveDecision.mock.calls.filter((c) => c[1].limit === 'JUDGE');
    expect(judgeSettles).toHaveLength(refusals);
    expect(judgeSettles.map((c) => c[0])).toEqual(signalIds(repo));
    for (const [, p] of judgeSettles) {
      expect(p).toMatchObject({ mode: 'paper', limit: 'JUDGE' });
      expect(p.detail).toContain(`AI entry judge ${decision}`);
    }
  });

  it("each refusal records one gate_block_grades row (source 'reentry-judge')", async () => {
    const { svc, repo, judge, gateBlocks } = make({ mode: 'paper', decision: 'WAIT' });
    await session(svc, '10:03', '13:00');
    const refusals = judge.judge.mock.calls.length;
    expect(gateBlocks.record).toHaveBeenCalledTimes(refusals);
    const rows = gateBlocks.record.mock.calls.map((c) => c[0] as { source: string; refId: string; underlying: string; direction: string; at: Date; refPrice: number });
    expect(rows.map((r) => r.refId)).toEqual(signalIds(repo));
    expect(new Set(rows.map((r) => r.refId)).size).toBe(refusals);
    for (const r of rows) {
      expect(r).toMatchObject({ source: REENTRY_JUDGE_GATE_SOURCE, underlying: 'NIFTY', direction: 'LONG' });
      expect(r.source).toBe('reentry-judge');
      expect(r.refPrice).toBeGreaterThan(24_000);
      expect(r.at).toBeInstanceOf(Date);
    }
  });

  it('a failing gate-block write never breaks the watch', async () => {
    const { svc, repo, gateBlocks } = make({ mode: 'paper', decision: 'WAIT' });
    gateBlocks.record.mockRejectedValue(new Error('db down'));
    const out: unknown[] = [];
    for (let t = istTs(DAY, '10:03'); t <= istTs(DAY, '11:00'); t += 2 * MIN) out.push(...(await svc.run(new Date(t))));
    expect(out.some((r) => (r as { category: string }).category === 'error')).toBe(false);
    expect(repo.settleLiveDecision.mock.calls.some((c) => c[1].limit === 'JUDGE')).toBe(true);
  });

  it('a judge OUTAGE (unavailable / timeout) is not a refusal: limit still JUDGE, but no gate_block_grades row', async () => {
    const { svc, repo, judge, gateBlocks } = make({ mode: 'paper', decision: 'WAIT', unavailable: true });
    await session(svc, '10:03', '12:00');
    expect(judge.judge).toHaveBeenCalled();
    expect(repo.settleLiveDecision.mock.calls.filter((c) => c[1].limit === 'JUDGE')).toHaveLength(judge.judge.mock.calls.length);
    expect(gateBlocks.record).not.toHaveBeenCalled();
  });

  it('judgeGateBlock: a row only for a real WAIT/SKIP with a direction and a price', () => {
    const at = new Date(istTs(DAY, '10:30'));
    const refused = { ok: true, mode: 'on', verdict: { decision: 'WAIT' }, latencyMs: 1, open: false, note: 'n' } as never;
    const down = { ok: false, mode: 'on', reason: 'timeout', latencyMs: 1, open: false, note: 'n' } as never;
    const base = { id: 'd1', underlying: 'NIFTY', at };
    expect(judgeGateBlock({ ...base, judged: refused, enter: 'BEARISH', price: 24400 })).toEqual({ source: 'reentry-judge', refId: 'd1', underlying: 'NIFTY', direction: 'SHORT', at, refPrice: 24400 });
    expect(judgeGateBlock({ ...base, judged: down, enter: 'BULLISH', price: 24400 })).toBeNull();
    expect(judgeGateBlock({ ...base, judged: refused, enter: null, price: 24400 })).toBeNull();
    expect(judgeGateBlock({ ...base, judged: refused, enter: 'BULLISH', price: null })).toBeNull();
    expect(judgeGateBlock({ ...base, judged: refused, enter: 'BULLISH', price: 0 })).toBeNull();
  });
});
