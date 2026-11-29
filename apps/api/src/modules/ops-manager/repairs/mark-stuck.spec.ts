import { buildRepairs } from './index';
import type { StuckRowsDb } from './mark-stuck';
import type { RepairContext } from '../domain/ops.types';

const NOW = new Date('2026-11-29T10:00:00Z');
const ctx: RepairContext = { incidentId: 'i', contractId: 'c', numbers: {}, now: NOW };
const repo = { actionsToday: jest.fn(async () => 0), lastAction: jest.fn(async () => null) };

const exitRow = (over: Record<string, unknown> = {}) => ({
  id: 'e1',
  trackerId: 't1',
  symbol: 'CRUDEOIL17NOV269000CE',
  brokerOrderId: 'B1',
  orderStatus: 'complete',
  createdAt: new Date('2026-10-14T11:01:00Z'),
  mode: 'live',
  ...over,
});

function db(rows: ReturnType<typeof exitRow>[], tracker: { id: string; status: string; exitTime: Date | null } | null, deskRows: Array<Record<string, unknown>> = []) {
  return {
    aiExitExecution: { findMany: jest.fn(async () => rows), updateMany: jest.fn(async () => ({ count: 1 })) },
    tradeTracker: { findUnique: jest.fn(async () => tracker) },
    deskManagerRun: { findMany: jest.fn(async () => deskRows), updateMany: jest.fn(async () => ({ count: 1 })) },
  };
}
const repairOf = (d: unknown, id: string) => buildRepairs({ repo, db: d as StuckRowsDb }).find((r) => r.id === id)!;
const CLOSED = { id: 't1', status: 'CLOSED', exitTime: new Date('2026-10-14T11:02:00Z') };

describe('mark-stuck-exit-execution', () => {
  it('PLACED > 24 h, order COMPLETE, tracker CLOSED → FILLED with the evidence; the write re-checks PLACED', async () => {
    const d = db([exitRow()], CLOSED);
    const out = await repairOf(d, 'mark-stuck-exit-execution').run(ctx);
    expect(d.aiExitExecution.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'PLACED', createdAt: { lt: new Date(NOW.getTime() - 24 * 3_600_000) } } }));
    expect(d.aiExitExecution.updateMany).toHaveBeenCalledWith({ where: { id: 'e1', status: 'PLACED', orderStatus: 'complete' }, data: { status: 'FILLED', reason: 'OPS_RECONCILED' } });
    expect(out.outcome).toBe('DONE');
    expect(out.detail.evidence).toEqual([
      expect.objectContaining({ executionId: 'e1', brokerOrderId: 'B1', orderStatus: 'complete', trackerStatus: 'CLOSED', from: 'PLACED', to: 'FILLED' }),
    ]);
  });

  it('refuses a row whose order is not COMPLETE (nothing written)', async () => {
    const d = db([exitRow({ orderStatus: 'open' })], CLOSED);
    const out = await repairOf(d, 'mark-stuck-exit-execution').run(ctx);
    expect(out.outcome).toBe('SKIPPED');
    expect(out.detail.refused).toEqual([{ id: 'e1', reason: 'order not COMPLETE in the order book (orderStatus=open)' }]);
    expect(d.aiExitExecution.updateMany).not.toHaveBeenCalled();
    expect(d.tradeTracker.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a row whose tracker is not CLOSED, or with no broker order id; trackers are only read', async () => {
    const open = db([exitRow()], { id: 't1', status: 'OPEN', exitTime: null });
    expect((await repairOf(open, 'mark-stuck-exit-execution').run(ctx)).detail.refused).toEqual([{ id: 'e1', reason: 'tracker not CLOSED (OPEN)' }]);
    expect(open.aiExitExecution.updateMany).not.toHaveBeenCalled();
    const noId = db([exitRow({ brokerOrderId: null })], CLOSED);
    expect((await repairOf(noId, 'mark-stuck-exit-execution').run(ctx)).detail.refused).toEqual([{ id: 'e1', reason: 'no broker order id' }]);
    expect(Object.keys(open.tradeTracker)).toEqual(['findUnique']);
  });

  it('a row moved before the write is reported, not counted', async () => {
    const d = db([exitRow()], CLOSED);
    d.aiExitExecution.updateMany.mockResolvedValueOnce({ count: 0 });
    const out = await repairOf(d, 'mark-stuck-exit-execution').run(ctx);
    expect(out.outcome).toBe('SKIPPED');
    expect(out.detail.refused).toEqual([{ id: 'e1', reason: 'row changed before the write' }]);
  });
});

describe('mark-stuck-desk-run', () => {
  it('a run unfinished > 60 min → finished now with error ABANDONED, evidence returned; the write re-checks finishedAt null', async () => {
    const started = new Date(NOW.getTime() - 95 * 60_000);
    const d = db([], null, [{ id: 'r1', startedAt: started, mode: 'live', error: null, wakeReasons: ['TIMER'] }]);
    const out = await repairOf(d, 'mark-stuck-desk-run').run(ctx);
    expect(d.deskManagerRun.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { finishedAt: null, startedAt: { lt: new Date(NOW.getTime() - 60 * 60_000) } } }));
    expect(d.deskManagerRun.updateMany).toHaveBeenCalledWith({
      where: { id: 'r1', finishedAt: null },
      data: { finishedAt: NOW, error: 'ABANDONED: unfinished 95 min (ops-manager mark-stuck-desk-run)' },
    });
    expect(out.outcome).toBe('DONE');
    expect(out.detail.evidence).toEqual([expect.objectContaining({ runId: 'r1', ageMin: 95, to: 'ABANDONED' })]);
  });

  it('nothing stuck → SKIPPED', async () => {
    expect((await repairOf(db([], null, []), 'mark-stuck-desk-run').run(ctx)).outcome).toBe('SKIPPED');
  });
});
