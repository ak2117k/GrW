import type { RepairContext, RepairOutcome } from '../domain/ops.types';
import type { RepairSpec } from './index';

const HOUR = 3_600_000;
/** An ai_exit_executions row PLACED longer than this, with a COMPLETE order and a CLOSED tracker, is provably stuck. */
export const STUCK_EXIT_AGE_MS = 24 * HOUR;
/** A desk_manager_runs row unfinished longer than this is abandoned. */
export const STUCK_DESK_RUN_MS = 60 * 60_000;
const BATCH = 20;

/** The only tables these repairs touch: one bookkeeping column set each; trackers are read, never written. */
export interface StuckRowsDb {
  aiExitExecution: {
    findMany(args: unknown): Promise<Array<{ id: string; trackerId: string; symbol: string; brokerOrderId: string | null; orderStatus: string | null; createdAt: Date; mode: string }>>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  tradeTracker: { findUnique(args: unknown): Promise<{ id: string; status: string; exitTime: Date | null } | null> };
  deskManagerRun: {
    findMany(args: unknown): Promise<Array<{ id: string; startedAt: Date; mode: string; error: string | null; wakeReasons: unknown }>>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
}

/** The broker order-book status Angel reports for a fully executed order. */
const isComplete = (s: string | null) => typeof s === 'string' && s.trim().toLowerCase() === 'complete';

/**
 * `mark-stuck-exit-execution`: PLACED > 24 h rows whose broker order is COMPLETE in the stored order-book status
 * (orderStatus) AND whose tracker is CLOSED → FILLED (reason OPS_RECONCILED). Every other row is refused with why.
 * The write re-checks status PLACED and the same orderStatus, so a row the executor moved meanwhile is left alone.
 */
export function markStuckExitExecutionSpec(deps: { db?: StuckRowsDb }): RepairSpec {
  return {
    id: 'mark-stuck-exit-execution',
    window: 'always',
    maxPerDay: 4,
    cooldownMin: 60,
    async act(ctx: RepairContext): Promise<RepairOutcome> {
      const db = deps.db;
      if (!db) return { outcome: 'SKIPPED', detail: { reason: 'database not wired' } };
      const rows = await db.aiExitExecution.findMany({
        where: { status: 'PLACED', createdAt: { lt: new Date(ctx.now.getTime() - STUCK_EXIT_AGE_MS) } },
        orderBy: { createdAt: 'asc' },
        take: BATCH,
        select: { id: true, trackerId: true, symbol: true, brokerOrderId: true, orderStatus: true, createdAt: true, mode: true },
      });
      const marked: Array<Record<string, unknown>> = [];
      const refused: Array<{ id: string; reason: string }> = [];
      for (const r of rows) {
        if (!r.brokerOrderId) {
          refused.push({ id: r.id, reason: 'no broker order id' });
          continue;
        }
        if (!isComplete(r.orderStatus)) {
          refused.push({ id: r.id, reason: `order not COMPLETE in the order book (orderStatus=${r.orderStatus ?? 'null'})` });
          continue;
        }
        const tracker = await db.tradeTracker.findUnique({ where: { id: r.trackerId }, select: { id: true, status: true, exitTime: true } });
        if (!tracker || tracker.status !== 'CLOSED') {
          refused.push({ id: r.id, reason: `tracker not CLOSED (${tracker ? tracker.status : 'missing'})` });
          continue;
        }
        const evidence = {
          executionId: r.id,
          symbol: r.symbol,
          mode: r.mode,
          brokerOrderId: r.brokerOrderId,
          orderStatus: r.orderStatus,
          placedAt: r.createdAt.toISOString(),
          ageHours: Math.round((ctx.now.getTime() - r.createdAt.getTime()) / HOUR),
          trackerId: tracker.id,
          trackerStatus: tracker.status,
          trackerExitTime: tracker.exitTime ? tracker.exitTime.toISOString() : null,
        };
        const u = await db.aiExitExecution.updateMany({
          where: { id: r.id, status: 'PLACED', orderStatus: r.orderStatus },
          data: { status: 'FILLED', reason: 'OPS_RECONCILED' },
        });
        if (u.count > 0) marked.push({ ...evidence, from: 'PLACED', to: 'FILLED' });
        else refused.push({ id: r.id, reason: 'row changed before the write' });
      }
      if (marked.length === 0) return { outcome: 'SKIPPED', detail: { reason: 'no provably stuck row', refused } };
      return { outcome: 'DONE', detail: { evidence: marked, refused } };
    },
  };
}

/**
 * `mark-stuck-desk-run`: desk_manager_runs unfinished > 60 min → finished now with error `ABANDONED …` (the
 * runner's own abandon convention; the table has no status column). The write re-checks finishedAt IS NULL.
 */
export function markStuckDeskRunSpec(deps: { db?: StuckRowsDb }): RepairSpec {
  return {
    id: 'mark-stuck-desk-run',
    window: 'always',
    maxPerDay: 6,
    cooldownMin: 30,
    async act(ctx: RepairContext): Promise<RepairOutcome> {
      const db = deps.db;
      if (!db) return { outcome: 'SKIPPED', detail: { reason: 'database not wired' } };
      const rows = await db.deskManagerRun.findMany({
        where: { finishedAt: null, startedAt: { lt: new Date(ctx.now.getTime() - STUCK_DESK_RUN_MS) } },
        orderBy: { startedAt: 'asc' },
        take: BATCH,
        select: { id: true, startedAt: true, mode: true, error: true, wakeReasons: true },
      });
      const marked: Array<Record<string, unknown>> = [];
      for (const r of rows) {
        const ageMin = Math.round((ctx.now.getTime() - r.startedAt.getTime()) / 60_000);
        const note = `ABANDONED: unfinished ${ageMin} min (ops-manager mark-stuck-desk-run)`;
        const u = await db.deskManagerRun.updateMany({
          where: { id: r.id, finishedAt: null },
          data: { finishedAt: ctx.now, error: r.error ? `${r.error}; ${note}` : note },
        });
        if (u.count > 0) marked.push({ runId: r.id, startedAt: r.startedAt.toISOString(), ageMin, mode: r.mode, wakeReasons: r.wakeReasons ?? null, to: 'ABANDONED' });
      }
      if (marked.length === 0) return { outcome: 'SKIPPED', detail: { reason: 'no desk run unfinished > 60 min' } };
      return { outcome: 'DONE', detail: { evidence: marked } };
    },
  };
}
