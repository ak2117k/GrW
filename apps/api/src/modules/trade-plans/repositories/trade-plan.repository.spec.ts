import { Prisma } from '@prisma/client';
import { bucketEnd, LATE_GRACE_MS, SETTLE_MS, TradePlanRepository } from './trade-plan.repository';
import { capturedSql } from '../../market-hub/testing/captured-sql';
import { analysisMinuteFilter } from '../../market-hub/candles/session-sql';
import type { NewPlan, PlanBody } from '../domain/plan.types';

const BODY: PlanBody = {
  setup: 'DEFAULT',
  underlyingRef: null,
  contract: null,
  entry: null,
  sl: { underlying: 24500, premium: null, rule: 'swing' },
  targets: { underlying: [24700], premium: [], rule: 'r' },
  trail: { rule: 'NONE' },
  add: { allowed: false, minProfitRisk: 1, maxLots: 2 },
  book: { rule: 'none' },
  reentry: { max: 4 },
  waitFor: null,
  standAside: null,
  range: null,
  expiresAt: '2026-12-01T10:00:00Z',
  source: 'DEFAULT_SIGNAL',
};

const NEW_PLAN: NewPlan = {
  userId: 'owner',
  underlying: 'NIFTY',
  direction: 'LONG',
  setup: 'DEFAULT',
  status: 'IN_TRADE',
  ownerAgent: 'trade-agent:t1',
  trackerId: 't1',
  createdBy: 'handoff',
  mode: 'shadow',
  body: BODY,
  currentSl: 24500,
  currentTargets: [24700],
  lotsOpen: 1,
  lotsMax: 2,
  reEntriesUsed: 0,
  validUntil: new Date('2026-12-01T10:00:00Z'),
  lastLookAt: null,
  nextLookAt: null,
};

function dbPlan(over: Record<string, unknown> = {}) {
  return {
    id: 'p1',
    ...NEW_PLAN,
    body: BODY as unknown,
    currentTargets: [24700] as unknown,
    version: 3,
    createdAt: new Date('2026-12-01T04:00:00Z'),
    updatedAt: new Date('2026-12-01T04:00:00Z'),
    ...over,
  };
}

function prismaMock() {
  const d = () => ({
    create: jest.fn(async (a: { data: Record<string, unknown> }) => ({ ...a.data })),
    findFirst: jest.fn(async () => null as unknown),
    findUnique: jest.fn(async () => null as unknown),
    findMany: jest.fn(async () => [] as unknown[]),
    updateMany: jest.fn(async () => ({ count: 0 })),
    update: jest.fn(async (a: { data: Record<string, unknown> }) => ({ ...a.data })),
    upsert: jest.fn(async () => ({})),
    count: jest.fn(async () => 0),
  });
  return {
    tradePlan: d(),
    tradePlanLeg: d(),
    tradePlanEvent: d(),
    tradePlanDecision: d(),
    agentInstance: d(),
    signalOrder: d(),
    instrument: d(),
    $queryRaw: jest.fn(async () => [] as unknown[]),
  };
}

/** prismaMock + an interactive $transaction that runs the callback on the same mock (rollback is the DB's job). */
function txMock() {
  const p = prismaMock() as ReturnType<typeof prismaMock> & { $transaction: jest.Mock };
  p.$transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(p));
  return p;
}

const IST = (s: string) => new Date(`${s}+05:30`);

describe('TradePlanRepository', () => {
  describe('update (optimistic version lock)', () => {
    it('a stale version → null, updateMany called with { id, version: 3 }', async () => {
      const p = prismaMock();
      p.tradePlan.updateMany.mockResolvedValueOnce({ count: 0 });
      const r = await new TradePlanRepository(p as never).update('p1', 3, { status: 'DONE' });
      expect(r).toBeNull();
      const arg = (p.tradePlan.updateMany.mock.calls[0] as unknown as [{ where: unknown; data: Record<string, unknown> }])[0];
      expect(arg.where).toEqual({ id: 'p1', version: 3 });
      expect(arg.data).toMatchObject({ status: 'DONE', version: { increment: 1 } });
      expect(p.tradePlan.findUnique).not.toHaveBeenCalled();
    });

    it('the current version → the row with version 4', async () => {
      const p = prismaMock();
      p.tradePlan.updateMany.mockResolvedValueOnce({ count: 1 });
      p.tradePlan.findUnique.mockResolvedValueOnce(dbPlan({ version: 4, currentSl: 24550 }));
      const r = await new TradePlanRepository(p as never).update('p1', 3, { currentSl: 24550, currentTargets: [24800] });
      expect(r?.version).toBe(4);
      expect(r?.currentSl).toBe(24550);
      expect(r?.body.sl.underlying).toBe(24500);
      const arg = (p.tradePlan.updateMany.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0];
      expect(arg.data.currentTargets).toEqual([24800]);
    });
  });

  describe('createForTracker', () => {
    it('the partial unique index rejects → the existing non-terminal plan, created false', async () => {
      const p = prismaMock();
      p.tradePlan.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'x' }),
      );
      p.tradePlan.findFirst.mockResolvedValueOnce(dbPlan({ id: 'existing' }));
      const r = await new TradePlanRepository(p as never).createForTracker({ ...NEW_PLAN, trackerId: 't1' });
      expect(r.created).toBe(false);
      expect(r.row.id).toBe('existing');
      const where = (p.tradePlan.findFirst.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
      expect(where).toEqual({ trackerId: 't1', status: { notIn: ['DONE', 'CANCELLED'] } });
    });

    it('a fresh tracker → created true, version 1 from the insert', async () => {
      const p = prismaMock();
      p.tradePlan.create.mockImplementationOnce(async (a: { data: Record<string, unknown> }) => ({ ...dbPlan(), ...a.data, version: 1 }));
      const r = await new TradePlanRepository(p as never).createForTracker({ ...NEW_PLAN, trackerId: 't9' });
      expect(r.created).toBe(true);
      expect(r.row.trackerId).toBe('t9');
      expect(r.row.version).toBe(1);
    });

    it('any other error is rethrown', async () => {
      const p = prismaMock();
      p.tradePlan.create.mockRejectedValueOnce(new Error('db down'));
      await expect(new TradePlanRepository(p as never).createForTracker({ ...NEW_PLAN, trackerId: 't1' })).rejects.toThrow('db down');
    });
  });

  describe('closed15mBars', () => {
    const bucketRow = (istHm: string, c: number, lastMin = 14) => {
      const b = IST(`2026-12-01T${istHm}:00`);
      return { b, last: new Date(b.getTime() + lastMin * 60_000), open: c, high: c + 5, low: c - 5, close: c };
    };

    it('SETTLE_MS is 15 s', () => {
      expect(SETTLE_MS).toBe(15_000);
    });

    it('at 10:15:03 IST the 10:00 bucket is dropped (the hub may still be flushing its 10:14 minute)', async () => {
      const p = prismaMock();
      p.$queryRaw.mockResolvedValueOnce([bucketRow('09:45', 101), bucketRow('10:00', 102)]);
      const bars = await new TradePlanRepository(p as never).closed15mBars('NSE', '26000', IST('2026-12-01T09:15:00'), IST('2026-12-01T10:15:03'));
      expect(bars.map((b) => b.ts)).toEqual([IST('2026-12-01T09:45:00').getTime()]);
    });

    it('at 10:15:16 IST with the 10:14 minute present the 10:00 bucket is kept', async () => {
      const p = prismaMock();
      p.$queryRaw.mockResolvedValueOnce([bucketRow('10:00', 102)]);
      const bars = await new TradePlanRepository(p as never).closed15mBars('NSE', '26000', IST('2026-12-01T09:15:00'), IST('2026-12-01T10:15:16'));
      expect(bars.map((b) => b.ts)).toEqual([IST('2026-12-01T10:00:00').getTime()]);
    });

    it('LATE_GRACE_MS is 2 min', () => {
      expect(LATE_GRACE_MS).toBe(120_000);
    });

    it('an illiquid bucket missing its 14th minute: not closed at +15 s, closed at +2 min (never stuck)', async () => {
      const read = async (now: string) => {
        const p = prismaMock();
        p.$queryRaw.mockResolvedValueOnce([bucketRow('09:45', 101), bucketRow('10:00', 102, 13)]);
        const bars = await new TradePlanRepository(p as never).closed15mBars('NFO', '777', IST('2026-12-01T09:15:00'), IST(`2026-12-01T${now}`));
        return bars.map((b) => b.ts);
      };
      const t0945 = IST('2026-12-01T09:45:00').getTime();
      const t1000 = IST('2026-12-01T10:00:00').getTime();
      expect(await read('10:15:16')).toEqual([t0945]);
      expect(await read('10:16:59')).toEqual([t0945]);
      expect(await read('10:17:00')).toEqual([t0945, t1000]);
    });

    it('MCX 23:45 bucket ends at the 23:55 session close: last minute 23:54 → closed at 23:55:16, not at 23:55:10', async () => {
      const b = IST('2026-12-01T23:45:00');
      const row = { b, last: IST('2026-12-01T23:54:00'), open: 1, high: 2, low: 1, close: 2 };
      const read = async (now: string) => {
        const p = prismaMock();
        p.$queryRaw.mockResolvedValueOnce([row]);
        return (await new TradePlanRepository(p as never).closed15mBars('MCX', '1234', IST('2026-12-01T23:00:00'), IST(`2026-12-01T${now}`))).length;
      };
      expect(await read('23:55:10')).toBe(0);
      expect(await read('23:55:16')).toBe(1);
    });

    it('NSE analysis regime unchanged: the 2026-12-01 15:00 bucket (cut 15:15) needs its 15:14 minute', async () => {
      const read = async (lastMin: number, now: string) => {
        const p = prismaMock();
        p.$queryRaw.mockResolvedValueOnce([bucketRow('15:00', 100, lastMin)]);
        return (await new TradePlanRepository(p as never).closed15mBars('NSE', '26000', IST('2026-12-01T14:00:00'), IST(`2026-12-01T${now}`))).length;
      };
      expect(await read(14, '15:15:16')).toBe(1);
      expect(await read(13, '15:15:16')).toBe(0);
      expect(await read(13, '15:17:00')).toBe(1);
    });

    it('`from` is floored to its 15m boundary', async () => {
      const p = prismaMock();
      await new TradePlanRepository(p as never).closed15mBars('NSE', '26000', IST('2026-12-01T09:22:31'), IST('2026-12-01T10:30:00'));
      const q = capturedSql(p.$queryRaw.mock.calls as unknown as unknown[][]);
      expect(q.values).toContain(IST('2026-12-01T09:15:00').toISOString());
      expect(q.text).toMatch(/max\(ts\) AS last/);
    });

    it('at 10:14:50 IST drops the 10:00 bucket (end 10:15 > now)', async () => {
      const p = prismaMock();
      p.$queryRaw.mockResolvedValueOnce([bucketRow('09:30', 100), bucketRow('09:45', 101), bucketRow('10:00', 102)]);
      const now = IST('2026-12-01T10:14:50');
      const bars = await new TradePlanRepository(p as never).closed15mBars('NSE', '26000', IST('2026-12-01T09:15:00'), now);
      expect(bars.map((b) => b.ts)).toEqual([IST('2026-12-01T09:30:00').getTime(), IST('2026-12-01T09:45:00').getTime()]);
      expect(bars[1]).toEqual({ ts: IST('2026-12-01T09:45:00').getTime(), open: 101, high: 106, low: 96, close: 101 });
    });

    it("SQL includes the session (dated analysis) filter for 'NSE', bounded [from, now)", async () => {
      const p = prismaMock();
      const from = IST('2026-12-01T09:15:00');
      const now = IST('2026-12-01T10:14:50');
      await new TradePlanRepository(p as never).closed15mBars('NSE', '26000', from, now);
      const q = capturedSql(p.$queryRaw.mock.calls as unknown as unknown[][]);
      const f = analysisMinuteFilter('NSE');
      expect(q.text).toMatch(/FROM "candles_1m"/);
      expect(q.text).toMatch(/date_bin\('15 minutes'/);
      expect(q.text.replace(/\$\d+/g, '?')).toContain(f.sql);
      expect(q.values.join('|')).toContain(f.values.join('|'));
      expect(q.values).toContain('NSE');
      expect(q.values).toContain('26000');
      expect(q.values).toContain(from.toISOString());
      expect(q.values).toContain(now.toISOString());
      expect(q.text).toMatch(/ts < \$\d+::timestamptz/);
    });

    it('MCX uses its own session filter (no NSE auction cut)', async () => {
      const p = prismaMock();
      await new TradePlanRepository(p as never).closed15mBars('MCX', '1234', IST('2026-12-01T09:00:00'), IST('2026-12-01T20:00:00'));
      const q = capturedSql(p.$queryRaw.mock.calls as unknown as unknown[][]);
      const f = analysisMinuteFilter('MCX');
      expect(q.text.replace(/\$\d+/g, '?')).toContain(f.sql);
      expect(q.values).toContain('09:00');
      expect(q.values).toContain('23:55');
    });
  });

  describe('facts', () => {
    const now = IST('2026-12-01T11:00:00');

    it('counts 2 live + 1 paper re-entries today and ignores a FAILED order and yesterday’s leg', async () => {
      const p = prismaMock();
      p.tradePlan.findUnique.mockResolvedValueOnce(dbPlan({ reEntriesUsed: 1 }));
      p.signalOrder.findMany.mockResolvedValueOnce([
        { status: 'FILLED', createdAt: IST('2026-12-01T09:40:00') },
        { status: 'PLACED', createdAt: IST('2026-12-01T10:40:00') },
        { status: 'FAILED', createdAt: IST('2026-12-01T10:41:00') },
      ]);
      // REENTRY legs (both modes, opened or closed today): planId resolves to the user via tradePlan.findMany.
      p.tradePlanLeg.findMany
        .mockResolvedValueOnce([
          { id: 'l1', planId: 'p1', kind: 'REENTRY', mode: 'PAPER', at: IST('2026-12-01T10:00:00'), closedAt: IST('2026-12-01T10:30:00'), pnl: -500 },
          { id: 'l2', planId: 'p1', kind: 'REENTRY', mode: 'PAPER', at: IST('2026-11-30T14:00:00'), closedAt: IST('2026-11-30T14:30:00'), pnl: -700 },
          { id: 'l3', planId: 'p1', kind: 'REENTRY', mode: 'LIVE', at: IST('2026-12-01T09:41:00'), closedAt: IST('2026-12-01T09:55:00'), pnl: -300 },
          { id: 'l4', planId: 'pOther', kind: 'REENTRY', mode: 'PAPER', at: IST('2026-12-01T09:50:00'), closedAt: null, pnl: null },
        ])
        // open entry-side legs of this plan (avg entry on the underlying)
        .mockResolvedValueOnce([
          { id: 'e1', kind: 'ENTRY', lots: 1, underlyingPrice: 24600, closedAt: null },
        ]);
      p.tradePlan.findMany.mockResolvedValueOnce([{ id: 'p1' }]);
      const f = await new TradePlanRepository(p as never).facts('p1', 'owner', now);
      expect(f).not.toBeNull();
      expect(f!.reentriesToday).toBe(3);
      expect(f!.reentryLossesToday).toBe(2);
      expect(f!.ownerRestingOrder).toBeNull();
      expect(f!.reEntriesUsed).toBe(1);
      expect(f!.currentSlUnderlying).toBe(24500);
      expect(f!.avgEntryUnderlying).toBe(24600);
      const so = (p.signalOrder.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
      expect(so).toEqual({
        userId: 'owner',
        planIntent: 'REENTRY',
        createdAt: { gte: IST('2026-12-01T00:00:00') },
        status: { notIn: ['FAILED', 'REJECTED', 'CANCELLED'] },
      });
    });

    it('excludeOrderId: the gated order’s own CLAIMED row is excluded by id; another order’s row still counts', async () => {
      const p = prismaMock();
      p.tradePlan.findUnique.mockResolvedValueOnce(dbPlan({ reEntriesUsed: 1 }));
      // The mock ignores `where`, so the JS re-check must drop the own row too.
      p.signalOrder.findMany.mockResolvedValueOnce([
        { id: 'own', status: 'CLAIMED', createdAt: IST('2026-12-01T10:59:00') },
        { id: 'other', status: 'PLACED', createdAt: IST('2026-12-01T10:40:00') },
      ]);
      p.tradePlanLeg.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      const f = await new TradePlanRepository(p as never).facts('p1', 'owner', now, 'own');
      expect(f!.reentriesToday).toBe(1);
      const so = (p.signalOrder.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
      expect(so).toMatchObject({ id: { not: 'own' }, planIntent: 'REENTRY', userId: 'owner' });

      const q = prismaMock();
      q.tradePlan.findUnique.mockResolvedValueOnce(dbPlan({ reEntriesUsed: 1 }));
      q.signalOrder.findMany.mockResolvedValueOnce([
        { id: 'own', status: 'CLAIMED', createdAt: IST('2026-12-01T10:59:00') },
        { id: 'other', status: 'PLACED', createdAt: IST('2026-12-01T10:40:00') },
      ]);
      q.tradePlanLeg.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      expect((await new TradePlanRepository(q as never).facts('p1', 'owner', now))!.reentriesToday).toBe(2);
      const w = (q.signalOrder.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
      expect(w).not.toHaveProperty('id');
    });

    it('lotsOpen counts in-flight + filled-unbound plan orders on top of the held lots, the gated row excluded (item 2)', async () => {
      const p = prismaMock();
      p.tradePlan.findUnique.mockResolvedValueOnce(dbPlan({ lotsOpen: 1 }));
      p.signalOrder.findMany
        // REENTRY day count
        .mockResolvedValueOnce([])
        // the plan's own lot-adding orders (committed lots)
        .mockResolvedValueOnce([
          { id: 'own', status: 'CLAIMED', lots: 1, qty: 75, planIntent: 'ADD', filledAt: null, fillQty: null },
          { id: 'w1', status: 'PLACED', lots: 1, qty: 75, planIntent: 'ADD', filledAt: null, fillQty: null },
          { id: 'f1', status: 'FILLED', lots: 1, qty: 75, planIntent: 'ENTRY', filledAt: IST('2026-12-01T10:00:00'), fillQty: 75 },
          { id: 'f2', status: 'FILLED', lots: 1, qty: 75, planIntent: 'REENTRY', filledAt: IST('2026-12-01T10:10:00'), fillQty: 75 },
          { id: 'x', status: 'PLACED', lots: 1, qty: 75, planIntent: 'EXIT', filledAt: null, fillQty: null },
        ]);
      p.tradePlanLeg.findMany
        .mockResolvedValueOnce([]) // REENTRY legs today
        .mockResolvedValueOnce([{ id: 'e1', kind: 'ENTRY', lots: 1, underlyingPrice: 24600, closedAt: null }]) // open legs
        .mockResolvedValueOnce([{ signalOrderId: 'f1' }]); // f1 bound to a leg, f2 not
      const f = await new TradePlanRepository(p as never).facts('p1', 'owner', now, 'own');
      // held 1 + in flight 1 (w1; 'own' excluded) + filled unbound 1 (f2) = 3
      expect(f!.lotsOpen).toBe(3);
      const w = (p.signalOrder.findMany.mock.calls[1] as unknown as [{ where: Record<string, unknown> }])[0].where;
      expect(w).toMatchObject({ planId: 'p1', id: { not: 'own' } });
    });

    it('lotsOpen: no plan orders → the held lots (plan.lotsOpen / open legs)', async () => {
      const p = prismaMock();
      p.tradePlan.findUnique.mockResolvedValueOnce(dbPlan({ lotsOpen: 1 }));
      p.tradePlanLeg.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
        { id: 'e1', kind: 'ENTRY', lots: 1, underlyingPrice: 24600, closedAt: null },
        { id: 'a1', kind: 'ADD', lots: 1, underlyingPrice: 24700, closedAt: null },
      ]);
      const f = await new TradePlanRepository(p as never).facts('p1', 'owner', now);
      expect(f!.lotsOpen).toBe(2);
    });

    it('another user’s plan or a missing plan → null', async () => {
      const p = prismaMock();
      p.tradePlan.findUnique.mockResolvedValueOnce(dbPlan({ userId: 'someone' }));
      expect(await new TradePlanRepository(p as never).facts('p1', 'owner', now)).toBeNull();
      expect(await new TradePlanRepository(p as never).facts('nope', 'owner', now)).toBeNull();
    });
  });

  it('heartbeat upserts on (kind, subject_id)', async () => {
    const p = prismaMock();
    await new TradePlanRepository(p as never).heartbeat('trade-agent', 'p1', 'RUNNING', 'boom');
    const arg = (p.agentInstance.upsert.mock.calls[0] as unknown as [
      { where: unknown; create: Record<string, unknown>; update: Record<string, unknown> },
    ])[0];
    expect(arg.where).toEqual({ kind_subjectId: { kind: 'trade-agent', subjectId: 'p1' } });
    expect(arg.create).toMatchObject({ kind: 'trade-agent', subjectId: 'p1', status: 'RUNNING', lastError: 'boom' });
    expect(typeof arg.create.id).toBe('string');
    expect(arg.create.startedAt).toBeInstanceOf(Date);
    expect(arg.update).toMatchObject({ status: 'RUNNING', lastError: 'boom' });
    expect(arg.update.heartbeatAt).toBeInstanceOf(Date);
    expect(arg.update).not.toHaveProperty('startedAt');
  });

  it('heartbeat without an error leaves last_error untouched on update', async () => {
    const p = prismaMock();
    await new TradePlanRepository(p as never).heartbeat('supreme', 'owner', 'IDLE');
    const arg = (p.agentInstance.upsert.mock.calls[0] as unknown as [{ update: Record<string, unknown> }])[0];
    expect(arg.update).not.toHaveProperty('lastError');
  });

  describe('bar_ts epoch-ms ⇄ TIMESTAMPTZ', () => {
    it('event barTs round-trips: written as a Date, read back as the same epoch ms', async () => {
      const p = prismaMock();
      const repo = new TradePlanRepository(p as never);
      const barTs = IST('2026-12-01T10:00:00').getTime();
      await repo.appendEvent({ planId: 'p1', at: IST('2026-12-01T10:15:02'), actor: 'code', kind: 'WAIT_MET', payload: { x: 1 }, barTs, version: 3 });
      const data = (p.tradePlanEvent.create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
      expect(data.barTs).toBeInstanceOf(Date);
      expect((data.barTs as Date).getTime()).toBe(barTs);
      p.tradePlanEvent.findMany.mockResolvedValueOnce([{ ...data }]);
      const [ev] = await repo.events('p1', 10);
      expect(ev.barTs).toBe(barTs);
      expect(ev.payload).toEqual({ x: 1 });
      const ord = (p.tradePlanEvent.findMany.mock.calls[0] as unknown as [{ orderBy: unknown; take: number }])[0];
      expect(ord.orderBy).toEqual([{ at: 'desc' }, { version: 'desc' }, { id: 'desc' }]);
      expect(ord.take).toBe(10);
    });

    it('a null event barTs stays null', async () => {
      const p = prismaMock();
      const repo = new TradePlanRepository(p as never);
      await repo.appendEvent({ planId: 'p1', at: new Date(), actor: 'owner', kind: 'REPORT', payload: { text: 'x' }, barTs: null, version: 1 });
      const data = (p.tradePlanEvent.create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
      expect(data.barTs).toBeNull();
    });

    it('decision barTs round-trips through recordDecision / decisionsOn', async () => {
      const p = prismaMock();
      const repo = new TradePlanRepository(p as never);
      const barTs = IST('2026-12-01T10:00:00').getTime();
      const id = await repo.recordDecision({
        planId: 'p1', userId: 'owner', at: IST('2026-12-01T10:15:05'), barTs, action: 'HOLD', mode: 'shadow', underlying: 'NIFTY',
        direction: 'LONG', underlyingPrice: 24610, payload: { a: 1 }, applied: false, applyNote: null, legacy: null, latencyMs: 900,
      });
      const data = (p.tradePlanDecision.create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
      expect(data.id).toBe(id);
      expect((data.barTs as Date).getTime()).toBe(barTs);
      p.tradePlanDecision.findMany.mockResolvedValueOnce([{ ...data, grade: null, gradedAt: null }]);
      const [d] = await repo.decisionsOn('2026-12-01');
      expect(d.barTs).toBe(barTs);
      const where = (p.tradePlanDecision.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
      expect(where).toEqual({ at: { gte: IST('2026-12-01T00:00:00'), lt: IST('2026-12-02T00:00:00') } });
    });
  });

  it('reportsSince reads REPORT events of the user’s plans via a join, newest first', async () => {
    const p = prismaMock();
    const at = IST('2026-12-01T10:20:00');
    p.$queryRaw.mockResolvedValueOnce([{ id: 'e1', plan_id: 'p1', at, actor: 'trade-agent', kind: 'REPORT', payload: { text: 'hi' }, bar_ts: null, version: 2 }]);
    const since = IST('2026-12-01T08:00:00');
    const rows = await new TradePlanRepository(p as never).reportsSince('owner', since, 20);
    expect(rows).toEqual([{ id: 'e1', planId: 'p1', at, actor: 'trade-agent', kind: 'REPORT', payload: { text: 'hi' }, barTs: null, version: 2 }]);
    const q = capturedSql(p.$queryRaw.mock.calls as unknown as unknown[][]);
    expect(q.text).toMatch(/JOIN "trade_plans"/);
    expect(q.text).toMatch(/ORDER BY e\.at DESC/);
    expect(q.values).toEqual(expect.arrayContaining(['owner', 'REPORT', since, 20]));
  });

  it('openLegs: entry-side legs of the plan with no close, oldest first', async () => {
    const p = prismaMock();
    await new TradePlanRepository(p as never).openLegs('p1');
    const arg = (p.tradePlanLeg.findMany.mock.calls[0] as unknown as [{ where: unknown; orderBy: unknown }])[0];
    expect(arg.where).toEqual({ planId: 'p1', closedAt: null, kind: { in: ['ENTRY', 'ADD', 'REENTRY'] } });
    expect(arg.orderBy).toEqual({ at: 'asc' });
  });

  it('nonTerminal / active / activeOnUnderlying exclude DONE and CANCELLED', async () => {
    const p = prismaMock();
    const repo = new TradePlanRepository(p as never);
    await repo.nonTerminal();
    await repo.active('owner');
    await repo.activeOnUnderlying('owner', 'nifty');
    const wheres = (p.tradePlan.findMany.mock.calls as unknown as Array<[{ where: Record<string, unknown> }]>).map((c) => c[0].where);
    expect(wheres).toEqual([
      { status: { notIn: ['DONE', 'CANCELLED'] } },
      { userId: 'owner', status: { notIn: ['DONE', 'CANCELLED'] } },
      { userId: 'owner', underlying: 'NIFTY', status: { notIn: ['DONE', 'CANCELLED'] } },
    ]);
  });

  it('nearestFuture: the same master query as the signal trader (nearest active FUT on NFO/BFO/MCX)', async () => {
    const p = prismaMock();
    p.instrument.findFirst.mockResolvedValueOnce({ id: 'i1', symbol: 'NIFTY30DEC26FUT', exchange: 'NFO', token: '555' });
    const from = IST('2026-12-01T00:00:00');
    const r = await new TradePlanRepository(p as never).nearestFuture('nifty', from);
    expect(r).toEqual({ exchange: 'NFO', token: '555', symbol: 'NIFTY30DEC26FUT' });
    const arg = (p.instrument.findFirst.mock.calls[0] as unknown as [{ where: unknown; orderBy: unknown }])[0];
    expect(arg.where).toEqual({
      name: 'NIFTY', exchange: { in: ['NFO', 'BFO', 'MCX'] }, optionType: null, symbol: { endsWith: 'FUT' }, isActive: true, expiry: { gte: from },
    });
    expect(arg.orderBy).toEqual({ expiry: 'asc' });
  });

  describe('atomic writes (plan + its events in one transaction)', () => {
    const ev = { at: new Date('2026-12-01T07:30:20Z'), actor: 'trade-agent' as const, kind: 'SL_MOVED' as const, payload: { to: 24550 }, barTs: 1764574200000 };

    it('updateWithEvents: version lock, events and the re-read all inside one $transaction', async () => {
      const p = txMock();
      p.tradePlan.updateMany.mockResolvedValueOnce({ count: 1 });
      p.tradePlan.findUnique.mockResolvedValueOnce(dbPlan({ version: 4, currentSl: 24550 }));
      const r = await new TradePlanRepository(p as never).updateWithEvents('p1', 3, { currentSl: 24550 }, [{ planId: 'p1', version: 3, ...ev }]);
      expect(p.$transaction).toHaveBeenCalledTimes(1);
      expect(r?.version).toBe(4);
      const arg = (p.tradePlan.updateMany.mock.calls[0] as unknown as [{ where: unknown; data: Record<string, unknown> }])[0];
      expect(arg.where).toEqual({ id: 'p1', version: 3 });
      const created = (p.tradePlanEvent.create.mock.calls as unknown as Array<[{ data: Record<string, unknown> }]>).map((c) => c[0].data);
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ planId: 'p1', kind: 'SL_MOVED', version: 3, actor: 'trade-agent' });
      expect((created[0].barTs as Date).getTime()).toBe(ev.barTs);
    });

    it('updateWithEvents: stale version → null and no event written', async () => {
      const p = txMock();
      p.tradePlan.updateMany.mockResolvedValueOnce({ count: 0 });
      const r = await new TradePlanRepository(p as never).updateWithEvents('p1', 3, { currentSl: 24550 }, [{ planId: 'p1', version: 3, ...ev }]);
      expect(r).toBeNull();
      expect(p.tradePlanEvent.create).not.toHaveBeenCalled();
    });

    it('updateWithEvents: an event insert failure rejects the transaction (the DB rolls the plan update back)', async () => {
      const p = txMock();
      p.tradePlan.updateMany.mockResolvedValueOnce({ count: 1 });
      p.tradePlanEvent.create.mockRejectedValueOnce(new Error('insert failed'));
      await expect(new TradePlanRepository(p as never).updateWithEvents('p1', 3, { currentSl: 24550 }, [{ planId: 'p1', version: 3, ...ev }])).rejects.toThrow('insert failed');
      expect(p.$transaction).toHaveBeenCalledTimes(1);
    });

    it('createWithEvent: the plan and its PLAN_SET event in one $transaction, stamped with the new id and version', async () => {
      const p = txMock();
      p.tradePlan.create.mockImplementationOnce(async (a: { data: Record<string, unknown> }) => ({ ...a.data, version: 1, createdAt: new Date(), updatedAt: new Date() }));
      const row = await new TradePlanRepository(p as never).createWithEvent(NEW_PLAN, { at: ev.at, actor: 'supreme', kind: 'PLAN_SET', payload: {}, barTs: null });
      expect(p.$transaction).toHaveBeenCalledTimes(1);
      const data = (p.tradePlanEvent.create.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;
      expect(data).toMatchObject({ planId: row.id, version: 1, kind: 'PLAN_SET', barTs: null });
    });
  });

  describe('plan look reads (Task 21): dedicated queries, never a recent-events slice', () => {
    it('lastExitAt: the newest STATUS event whose payload.to is WATCHING', async () => {
      const p = prismaMock();
      const at = IST('2026-12-01T12:05:00');
      p.tradePlanEvent.findFirst.mockResolvedValueOnce({ at });
      expect(await new TradePlanRepository(p as never).lastExitAt('p1')).toEqual(at);
      const arg = (p.tradePlanEvent.findFirst.mock.calls[0] as unknown as [{ where: unknown; orderBy: unknown }])[0];
      expect(arg.where).toEqual({ planId: 'p1', kind: 'STATUS', payload: { path: ['to'], equals: 'WATCHING' } });
      expect(arg.orderBy).toEqual([{ at: 'desc' }, { version: 'desc' }]);
      expect(await new TradePlanRepository(prismaMock() as never).lastExitAt('p1')).toBeNull();
    });

    it('lastActuation: the newest REPORT event carrying payload.actuation.effect', async () => {
      const p = prismaMock();
      const at = IST('2026-12-01T12:20:00');
      p.tradePlanEvent.findFirst.mockResolvedValueOnce({ id: 'e9', planId: 'p1', at, actor: 'code', kind: 'REPORT', payload: { actuation: { effect: 'EXIT', status: 'FAILED' } }, barTs: null, version: 4 });
      const row = await new TradePlanRepository(p as never).lastActuation('p1', 'EXIT');
      expect(row?.payload).toEqual({ actuation: { effect: 'EXIT', status: 'FAILED' } });
      const arg = (p.tradePlanEvent.findFirst.mock.calls[0] as unknown as [{ where: unknown }])[0];
      expect(arg.where).toEqual({ planId: 'p1', kind: 'REPORT', payload: { path: ['actuation', 'effect'], equals: 'EXIT' } });
    });

    it('lastEventOfKind: the newest event of that kind by a dedicated query (no window)', async () => {
      const p = prismaMock();
      const at = IST('2026-12-01T12:20:00');
      p.tradePlanEvent.findFirst.mockResolvedValueOnce({ id: 'e3', planId: 'p1', at, actor: 'trade-agent', kind: 'STAND_ASIDE', payload: { reason: 'r' }, barTs: null, version: 2 });
      const row = await new TradePlanRepository(p as never).lastEventOfKind('p1', 'STAND_ASIDE');
      expect(row).toMatchObject({ id: 'e3', kind: 'STAND_ASIDE' });
      const arg = (p.tradePlanEvent.findFirst.mock.calls[0] as unknown as [{ where: unknown; orderBy: unknown }])[0];
      expect(arg.where).toEqual({ planId: 'p1', kind: 'STAND_ASIDE' });
      expect(arg.orderBy).toEqual([{ at: 'desc' }, { version: 'desc' }, { id: 'desc' }]);
      expect(await new TradePlanRepository(prismaMock() as never).lastEventOfKind('p1', 'STAND_ASIDE')).toBeNull();
    });

    it('continuationFiredSince: a code-fired RE_ENTER row (meta.source LEGACY_CONTINUATION) at/after the exit', async () => {
      const p = prismaMock();
      const since = IST('2026-12-01T12:05:00');
      p.tradePlanDecision.count.mockResolvedValueOnce(1);
      expect(await new TradePlanRepository(p as never).continuationFiredSince('p1', since)).toBe(true);
      const arg = (p.tradePlanDecision.count.mock.calls[0] as unknown as [{ where: unknown }])[0];
      expect(arg.where).toEqual({ planId: 'p1', action: 'RE_ENTER', at: { gte: since }, payload: { path: ['meta', 'source'], equals: 'LEGACY_CONTINUATION' } });
      expect(await new TradePlanRepository(prismaMock() as never).continuationFiredSince('p1', since)).toBe(false);
    });
  });
});

describe('TradePlanRepository.touchSchedule / bucketEnd (Task 23 r1)', () => {
  it('touchSchedule: updateMany on a non-terminal row, NO version increment', async () => {
    const p = prismaMock();
    p.tradePlan.updateMany.mockResolvedValueOnce({ count: 1 });
    const at = new Date('2026-12-02T05:30:20Z');
    const next = new Date('2026-12-02T05:45:00Z');
    expect(await new TradePlanRepository(p as never).touchSchedule('p1', { lastLookAt: at, nextLookAt: next })).toBe(true);
    const arg = (p.tradePlan.updateMany.mock.calls[0] as unknown as [{ where: unknown; data: Record<string, unknown> }])[0];
    expect(arg.where).toEqual({ id: 'p1', status: { notIn: ['DONE', 'CANCELLED'] } });
    expect(arg.data).toEqual({ lastLookAt: at, nextLookAt: next });
    expect(arg.data).not.toHaveProperty('version');
  });
  it('touchSchedule without lastLookAt writes only nextLookAt; a terminal / missing row → false', async () => {
    const p = prismaMock();
    const next = new Date('2026-12-02T05:45:00Z');
    expect(await new TradePlanRepository(p as never).touchSchedule('p1', { nextLookAt: next })).toBe(false);
    const arg = (p.tradePlan.updateMany.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0];
    expect(arg.data).toEqual({ nextLookAt: next });
  });
  it('bucketEnd: an MCX 23:45 bucket ends 23:55; an NSE 10:45 bucket ends 11:00', () => {
    expect(bucketEnd('MCX', IST('2026-12-02T23:45:00').getTime())).toBe(IST('2026-12-02T23:55:00').getTime());
    expect(bucketEnd('NSE', IST('2026-12-02T10:45:00').getTime())).toBe(IST('2026-12-02T11:00:00').getTime());
  });
});
