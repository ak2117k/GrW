/**
 * ENTRY_PENDING whose plan entry order died unfilled → WATCHING (shared by boot recovery, Task 24, and the 15m
 * scheduler, Task 23). The STATUS event carries `status`, NEVER `to`: a dead entry is not an exit, so repo.lastExitAt
 * (the one-continuation-fire-per-exit guard) does not move and the dead re-entry is not re-fired by it.
 */
import type { PrismaService } from '../../../common/prisma/prisma.service';
import { isTerminal } from '../domain/plan-transitions';
import type { TradePlanRow } from '../domain/plan.types';
import type { TradePlanRepository } from '../repositories/trade-plan.repository';

/** signal_orders statuses that never filled into a position. */
export const DEAD_ENTRY_ORDER_STATUSES = ['FAILED', 'REJECTED', 'CANCELLED'];

interface OrderRow {
  id: string;
  status: string;
  fillQty: number | null;
  createdAt: Date | null;
}

export interface DeadEntryDeps {
  prisma: Pick<PrismaService, 'signalOrder'>;
  repo: Pick<TradePlanRepository, 'updateWithEvents' | 'byId'>;
}

export interface DeadEntryOptions {
  /** Only when the newest order is at least this old (the scheduler: one bar). Default 0. */
  minAgeMs?: number;
  /** Who released it, for the event note ('recovery' / 'scheduler'). */
  by: string;
  barTs?: number | null;
}

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Returns the WATCHING row, or null when the plan is not ENTRY_PENDING / its order is alive / too young / missing. */
export async function releaseDeadEntry(deps: DeadEntryDeps, plan: TradePlanRow, now: Date, opts: DeadEntryOptions): Promise<TradePlanRow | null> {
  if (plan.status !== 'ENTRY_PENDING') return null;
  const o = (await deps.prisma.signalOrder.findFirst({
    where: { planId: plan.id, planIntent: { in: ['ENTRY', 'REENTRY'] } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true, fillQty: true, createdAt: true },
  })) as OrderRow | null;
  if (!o || !DEAD_ENTRY_ORDER_STATUSES.includes(o.status) || (fin(o.fillQty) && o.fillQty > 0)) return null;
  const minAge = opts.minAgeMs ?? 0;
  if (minAge > 0) {
    const created = o.createdAt instanceof Date ? o.createdAt.getTime() : Date.parse(String(o.createdAt ?? ''));
    if (!Number.isFinite(created) || now.getTime() - created < minAge) return null;
  }
  let p: TradePlanRow | null = plan;
  for (let i = 0; i < 2 && p && !isTerminal(p.status); i++) {
    if (p.status !== 'ENTRY_PENDING') return null;
    const written = await deps.repo.updateWithEvents(p.id, p.version, { status: 'WATCHING' }, [
      {
        planId: p.id,
        at: now,
        actor: 'code',
        kind: 'STATUS',
        payload: { from: 'ENTRY_PENDING', status: 'WATCHING', cause: `ENTRY_ORDER_${o.status}`, orderId: o.id, note: `${opts.by}: the entry order died unfilled; not an exit` },
        barTs: opts.barTs ?? null,
        version: p.version,
      },
    ]);
    if (written) return written;
    p = await deps.repo.byId(plan.id);
  }
  return null;
}
