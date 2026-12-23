import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Bar15m } from '../../ai-setups/domain/setup-watch';
import { BARS_RETRY_MS, DESK_GRADE_CRON, DESK_GRADE_LOOKBACK_MS, DeskGradeCron, summaryLine, type DeskGradeMarket } from './desk-grade.cron';

const IST = (hhmm: string, day = '2026-11-24') => new Date(`${day}T${hhmm}:00+05:30`);
const NIGHT = IST('23:45');

function flat(from: string, to: string, px: number): Bar15m[] {
  const out: Bar15m[] = [];
  for (let t = IST(from).getTime(); t < IST(to).getTime(); t += 15 * 60_000) out.push({ ts: t, open: px, high: px + 1, low: px - 1, close: px });
  return out;
}

interface DecisionRow {
  id: string; runId: string; userId: string; action: string; status: string; underlying: string | null; trackerId: string | null;
  result?: unknown; payload: unknown; tradeId: string | null; orderRowId: string | null; grade: unknown; createdAt: Date;
}

function decision(over: Partial<DecisionRow> = {}): DecisionRow {
  return {
    id: 'd1', runId: 'r1', userId: 'u1', action: 'OPEN', status: 'DONE', underlying: 'NIFTY', trackerId: null,
    payload: { action: 'OPEN', side: 'BUY_CE', stop: { underlying: 24000 }, targets: { underlying: [24100] } },
    tradeId: null, orderRowId: 'o1', grade: null, createdAt: IST('10:02'), ...over,
  };
}

function harness(rows: DecisionRow[], opts: { tracker?: Record<string, unknown> | null; bars?: Bar15m[] | Error } = {}) {
  type W = { grade?: { equals?: unknown; path?: string[] }; action?: { in?: string[]; notIn?: string[] }; createdAt?: { gte: Date } };
  const isNullGrade = (w: W) => w.grade?.equals === Prisma.AnyNull;
  const matches = (r: DecisionRow, w: W) =>
    (isNullGrade(w) ? r.grade === null : (r.grade as { version?: number } | null)?.version === w.grade?.equals) &&
    (!w.action?.in || w.action.in.includes(r.action)) && !w.action?.notIn?.includes(r.action) && (!w.createdAt || r.createdAt >= w.createdAt.gte);
  const prisma = {
    deskManagerDecision: {
      findMany: jest.fn(async ({ where, skip = 0, take = 1e9 }: { where: W; skip?: number; take?: number }) => rows.filter((r) => matches(r, where)).slice(skip, skip + take)),
      updateMany: jest.fn(async ({ where, data }: { where: W & { id: string }; data: { grade: unknown } }) => {
        const r = rows.find((x) => x.id === where.id && matches(x, where));
        if (!r) return { count: 0 };
        r.grade = data.grade;
        return { count: 1 };
      }),
      findFirst: jest.fn(async () => ({ underlying: 'NIFTY' })),
    },
    deskManagerPendingEntry: { findUnique: jest.fn(async () => null) },
    signalOrder: { findUnique: jest.fn(async () => ({ trackerId: 'k1' })) },
    tradeTracker: {
      findUnique: jest.fn(async () =>
        opts.tracker === undefined
          ? { id: 'k1', status: 'CLOSED', symbol: 'NIFTY25NOV2424050CE', exchange: 'NFO', kind: 'POSITION', entryPrice: 100, exitPrice: 140, qty: 75, entryTime: IST('10:05'), exitTime: IST('11:05'), pnl: 3000 }
          : opts.tracker),
    },
    trade: { findUnique: jest.fn(async () => null) },
    deskManagerRun: { findUnique: jest.fn(async () => null) },
    deskGuardEvent: { findMany: jest.fn(async (_args?: unknown) => [] as unknown[]) },
    $queryRaw: jest.fn(async (..._a: unknown[]) => [] as unknown[]),
  };
  const market: jest.Mocked<DeskGradeMarket> = {
    underlyingRef: jest.fn(async (_u: string, _n: Date) => ({ exchange: 'NSE', token: '99926000', symbol: 'Nifty 50' })),
    bars15m: jest.fn(async (_r: Parameters<DeskGradeMarket['bars15m']>[0], f: Date, n: Date) => {
      if (opts.bars instanceof Error) throw opts.bars;
      // Like the real loader: nothing that starts before the asked-for time.
      return (opts.bars ?? [...flat('10:00', '10:30', 24040), ...flat('10:30', '10:45', 24105), ...flat('10:45', '12:00', 24080)]).filter((b) => b.ts >= f.getTime() && b.ts <= n.getTime());
    }),
  };
  const cron = new DeskGradeCron(prisma as never, market, undefined, () => NIGHT);
  return { cron, prisma, market, rows };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('DeskGradeCron', () => {
  it('runs at 23:45 IST on weekdays', () => {
    expect(DESK_GRADE_CRON).toBe('45 23 * * 1-5');
  });

  it('grades a closed live OPEN via its signal order → tracker, net of estimated charges', async () => {
    const h = harness([decision()]);
    const r = await h.cron.grade(NIGHT);
    expect(r.graded).toBe(1);
    const g = h.rows[0].grade as { kind: string; pnl: number; netPnl: number; hit: string };
    expect(g).toMatchObject({ kind: 'OPEN', pnl: 3000, hit: 'TARGET' });
    expect(g.netPnl).toBeLessThan(3000);
    expect(g.netPnl).toBeGreaterThan(2800);
    expect(h.prisma.signalOrder.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'o1' } }));
    expect(h.market.bars15m).toHaveBeenCalled();
  });

  it('reads only ungraded rows of the last 7 days', async () => {
    const h = harness([decision({ id: 'old', createdAt: new Date(NIGHT.getTime() - DESK_GRADE_LOOKBACK_MS - 60_000) }), decision({ id: 'new' })]);
    await h.cron.grade(NIGHT);
    expect(h.prisma.deskManagerDecision.findMany.mock.calls[0][0].where.grade).toEqual({ equals: Prisma.AnyNull });
    expect(h.rows.find((r) => r.id === 'old')!.grade).toBeNull();
    expect(h.rows.find((r) => r.id === 'new')!.grade).not.toBeNull();
  });

  it('re-run does not overwrite an existing grade', async () => {
    const prior = { kind: 'OPEN', note: 'first night' };
    const h = harness([decision({ grade: prior })]);
    const r = await h.cron.grade(NIGHT);
    expect(r.graded).toBe(0);
    expect(h.rows[0].grade).toBe(prior);
    // A row graded by another instance between read and write: the conditional update writes nothing.
    const h2 = harness([decision()]);
    h2.prisma.deskManagerDecision.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await h2.cron.grade(NIGHT)).graded).toBe(0);
    expect(h2.prisma.deskManagerDecision.updateMany.mock.calls[0][0].where).toEqual({ id: 'd1', grade: { equals: Prisma.AnyNull } });
  });

  it('a trade still open stays ungraded (retried next night)', async () => {
    const h = harness([decision()], { tracker: { id: 'k1', status: 'OPEN', symbol: 'X25NOV100CE', exchange: 'NFO', kind: 'POSITION', entryPrice: 100, exitPrice: null, qty: 75, entryTime: IST('10:05'), exitTime: null, pnl: null } });
    const r = await h.cron.grade(NIGHT);
    expect(r).toMatchObject({ graded: 0, notReady: 1 });
    expect(h.prisma.deskManagerDecision.updateMany).not.toHaveBeenCalled();
  });

  it('the bar loader failing → tried again for 5 days, then graded with null bar fields and the reason', async () => {
    const h = harness([decision()], { bars: new Error('hub timeout') });
    expect(await h.cron.grade(NIGHT)).toMatchObject({ graded: 0, notReady: 1 });
    expect(h.rows[0].grade).toBeNull();
    const r = await h.cron.grade(new Date(IST('10:02').getTime() + BARS_RETRY_MS + 60_000));
    expect(r.graded).toBe(1);
    expect(h.rows[0].grade).toMatchObject({ kind: 'OPEN', pnl: 3000, mfe: null, hit: null });
    expect((h.rows[0].grade as { note: string }).note).toContain('hub timeout');
  });

  it('EXIT finds its underlying from the contract, else from the OPEN on the same tracker; one bad row does not stop the run', async () => {
    const h = harness([
      decision({ id: 'bad' }),
      decision({ id: 'x1', action: 'EXIT', underlying: null, trackerId: 'k1', payload: { action: 'EXIT', trackerId: 'k1' }, orderRowId: null }),
    ]);
    h.prisma.signalOrder.findUnique.mockRejectedValueOnce(new Error('db blip'));
    const r = await h.cron.grade(NIGHT);
    expect(r).toMatchObject({ graded: 1, failed: 1 });
    expect(h.market.underlyingRef).toHaveBeenCalledWith('NIFTY', expect.any(Date));
    expect(h.prisma.deskManagerDecision.findFirst).not.toHaveBeenCalled();
    expect(h.rows.find((x) => x.id === 'x1')!.grade).toMatchObject({ kind: 'EXIT' });
    const odd = harness([decision({ id: 'x2', action: 'EXIT', underlying: null, trackerId: 'k1', orderRowId: null })], { tracker: { id: 'k1', status: 'CLOSED', symbol: '???', exchange: 'NFO', kind: 'POSITION', entryPrice: 1, exitPrice: 1, qty: 1, entryTime: IST('10:05'), exitTime: IST('11:05'), pnl: 0 } });
    await odd.cron.grade(NIGHT);
    expect(odd.prisma.deskManagerDecision.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { trackerId: 'k1', underlying: { not: null } } }));
  });

  it('NO_ACTION reads the proposal from its run packet', async () => {
    const h = harness([decision({ id: 'n1', action: 'NO_ACTION', status: 'VALID', orderRowId: null, payload: { action: 'NO_ACTION', proposalRef: 'p1' } })], {
      bars: [...flat('10:00', '10:15', 24030), ...flat('10:15', '15:30', 24200)],
    });
    h.prisma.deskManagerRun.findUnique.mockResolvedValueOnce({
      packet: { proposals: { status: 'present', source: 'x', value: [{ ref: 'p1', kind: 'reading', at: '', underlying: 'NIFTY', text: '', detail: { sl: 24000, target: 24150 } }] } },
    } as never);
    await h.cron.grade(NIGHT);
    expect(h.rows[0].grade).toMatchObject({ kind: 'NO_ACTION', hit: 'TARGET' });
  });

  it('a backlog larger than one batch is finished the same night, entries first', async () => {
    const many = Array.from({ length: 1201 }, (_, i) => decision({ id: `w${i}`, action: 'WATCH', status: 'RECORDED', orderRowId: null }));
    const h = harness([...many, decision({ id: 'open' })]);
    const r = await h.cron.grade(NIGHT);
    expect(r.graded).toBe(1202);
    expect(r.grades[0].kind).toBe('OPEN');
  });

  it('an entry a v1 grade could not score is scored again, once', async () => {
    const h = harness([decision({ grade: { kind: 'OPEN', version: 1, hit: null } })]);
    expect((await h.cron.grade(NIGHT)).graded).toBe(1);
    expect(h.rows[0].grade).toMatchObject({ version: 2, hit: 'TARGET' });
    expect((await h.cron.grade(NIGHT)).graded).toBe(0);
  });

  it('our own recorded prices are used first, read once per underlying and day', async () => {
    const h = harness([decision(), decision({ id: 'd2' })]);
    h.prisma.$queryRaw.mockResolvedValue([...flat('10:00', '10:30', 24040), ...flat('10:30', '12:00', 24105)].map((b) => ({ ...b, ts: new Date(b.ts) })));
    expect((await h.cron.grade(NIGHT)).graded).toBe(2);
    expect(h.rows[1].grade).toMatchObject({ hit: 'TARGET' });
    expect(h.prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(h.market.bars15m).not.toHaveBeenCalled();
  });

  it('a refused idea is scored for what it would have done, with whether a signal stood behind it; a repeat is not', async () => {
    const payload = { action: 'OPEN', underlying: 'NIFTY', side: 'BUY_CE', proposalRef: 'engine:1', entry: { type: 'BREAKOUT', triggerAbove: 24050, validMin: 60 }, stop: { underlying: 24000 }, targets: { underlying: [24100] } };
    const h = harness([
      decision({ id: 'a', status: 'REFUSED', orderRowId: null, payload, result: { detail: 'EXPIRED' } }),
      decision({ id: 'b', status: 'REFUSED', orderRowId: null, payload: { ...payload, proposalRef: null }, result: { detail: 'NIFTY already has pending manager entry' } }),
    ]);
    h.prisma.deskManagerRun.findUnique.mockResolvedValue({ packet: { proposals: { status: 'present', value: [{ ref: 'engine:1', kind: 'engine', underlying: 'NIFTY', detail: { action: 'ENTER_CE' } }] } } } as never);
    await h.cron.grade(NIGHT);
    expect(h.rows[0].grade).toMatchObject({ kind: 'OPEN', pnl: null, signal: true, whatIf: { entered: true, hit: 'TARGET' } });
    expect(h.rows[1].grade).toMatchObject({ signal: false, note: expect.stringMatching(/repeat/) });
    expect(h.rows[1].grade).not.toHaveProperty('whatIf');
  });

  it('an exit the trade agent was asked for is judged from the moment of asking', async () => {
    const h = harness([decision({ id: 'x', action: 'EXIT', status: 'PENDING', trackerId: 'k1', payload: { action: 'EXIT' } })], { bars: [...flat('10:00', '10:15', 24100), ...flat('10:15', '12:00', 24060)] });
    await h.cron.grade(NIGHT);
    expect(h.rows[0].grade).toMatchObject({ kind: 'EXIT', asked: true, vsHold60: 40 });
  });

  it('PAUSE counts blocked guard events inside its window', async () => {
    const h = harness([decision({ id: 'p1', action: 'PAUSE_ENTRIES', orderRowId: null, payload: { action: 'PAUSE_ENTRIES', scope: 'all', minutes: 30 }, createdAt: IST('11:00') })]);
    h.prisma.deskGuardEvent.findMany.mockResolvedValueOnce([{ at: IST('11:10'), reasons: ['paused all'] }] as never);
    await h.cron.grade(NIGHT);
    expect((h.prisma.deskGuardEvent.findMany.mock.calls[0] as unknown[])[0]).toMatchObject({ where: { userId: 'u1', blocked: true, at: { gte: IST('11:00'), lt: IST('11:30') } } });
    expect(h.rows[0].grade).toMatchObject({ kind: 'PAUSE', blocked: 1 });
  });
});

describe('summaryLine: paper news-lead OPENs in their own bucket (news engine round 2)', () => {
  const g = (o: Record<string, unknown>) => ({ kind: 'OPEN', pnl: 0, netPnl: 0, hit: 'NEITHER', mfe: null, mae: null, vsHold60: null, note: '', version: 1, at: '', ...o }) as never;
  it('the manager OPEN line excludes them; a separate paper-news part counts them (absent when none)', () => {
    const line = summaryLine({ graded: 2, notReady: 0, failed: 0, grades: [g({ netPnl: 100 }), g({ netPnl: -900, bucket: 'paper-news' })] });
    expect(line).toContain('(OPEN 1: net ₹100,');
    expect(line).toContain('paper-news OPEN 1: net ₹-900');
    expect(summaryLine({ graded: 1, notReady: 0, failed: 0, grades: [g({ netPnl: 100 })] })).not.toContain('paper-news');
  });
});
