import { DeskActionsRepository } from './desk-actions.repository';

const NOW = new Date('2026-11-26T05:30:00.000Z');

function prismaWith(o: { trackers?: unknown[]; orders?: unknown[]; pending?: unknown[]; filled?: unknown[]; trades?: unknown[]; instruments?: unknown[] }) {
  return {
    tradeTracker: { findMany: jest.fn(async () => o.trackers ?? []) },
    signalOrder: { findMany: jest.fn(async () => o.orders ?? []) },
    deskManagerPendingEntry: {
      findMany: jest.fn(async (args: { where: { status: string } }) => (args.where.status === 'PENDING' ? o.pending ?? [] : o.filled ?? [])),
      count: jest.fn(async () => 2),
    },
    trade: { findMany: jest.fn(async () => o.trades ?? []) },
    instrument: { findMany: jest.fn(async () => o.instruments ?? []) },
  };
}

const inst = (token: string, name: string, symbol: string) => ({
  id: `i-${token}`, symbol, name, exchange: 'NFO', token, lotSize: 75, tickSize: 0.05, expiry: new Date('2026-12-02T00:00:00+05:30'), strike: 26000, optionType: 'CE', isActive: true, createdAt: new Date('2026-11-01'), updatedAt: new Date('2026-11-01'),
});

describe('DeskActionsRepository.busyUnderlyings', () => {
  it('names the underlying of an open tracker of any source (via the contract resolver)', async () => {
    const prisma = prismaWith({ trackers: [{ id: 't1', symbol: 'NIFTY02DEC2626000CE', exchange: 'NFO', token: '502' }], instruments: [inst('502', 'NIFTY', 'NIFTY02DEC2626000CE')] });
    const busy = await new DeskActionsRepository(prisma as never).busyUnderlyings('u', NOW);
    expect(busy.get('NIFTY')).toContain('tracker t1');
  });

  it('counts in-flight orders, pending entries (own excluded) and open manager paper trades', async () => {
    const prisma = prismaWith({
      orders: [{ id: 'o1', tradingsymbol: 'BANKNIFTY30DEC2659000PE', exchange: 'NFO', token: '900', source: 'signal' }],
      pending: [{ decisionId: 'd2', underlying: 'SENSEX' }],
      filled: [{ underlying: 'GOLD', tradeId: 'tr1' }, { underlying: 'SILVER', tradeId: 'tr2' }],
      trades: [{ id: 'tr1' }],
    });
    const busy = await new DeskActionsRepository(prisma as never).busyUnderlyings('u', NOW, 'd1');
    expect([...busy.keys()].sort()).toEqual(['BANKNIFTY', 'GOLD', 'SENSEX']);
    const pendingWhere = (prisma.deskManagerPendingEntry.findMany.mock.calls[0] as any[])[0].where;
    expect(pendingWhere.decisionId).toEqual({ not: 'd1' });
  });

  it('entriesToday counts PENDING and FILLED rows from the IST day start', async () => {
    const prisma = prismaWith({});
    expect(await new DeskActionsRepository(prisma as never).entriesToday('u', NOW, 'd1')).toBe(2);
    const where = (prisma.deskManagerPendingEntry.count.mock.calls[0] as any[])[0].where;
    expect(where).toMatchObject({ userId: 'u', status: { in: ['PENDING', 'FILLED'] }, decisionId: { not: 'd1' } });
    expect(where.createdAt.gte.toISOString()).toBe('2026-11-25T18:30:00.000Z');
  });
});

describe('DeskActionsRepository scopes (news engine C1: paper news leads never count against the live caps)', () => {
  type Row = { decisionId: string; underlying: string; mode: string; status: string; tradeId: string | null; createdAt: Date };
  const rows: Row[] = [
    { decisionId: 'n1', underlying: 'NIFTY', mode: 'paper-news', status: 'FILLED', tradeId: 'pt1', createdAt: NOW },
    { decisionId: 'n2', underlying: 'GOLD', mode: 'paper-news', status: 'PENDING', tradeId: null, createdAt: NOW },
    { decisionId: 'm1', underlying: 'SENSEX', mode: 'live', status: 'PENDING', tradeId: null, createdAt: NOW },
    // 12-10: a live-desk BREAKOUT on paper — its own bucket, never a live slot.
    { decisionId: 'b1', underlying: 'CRUDEOILM', mode: 'paper-desk', status: 'PENDING', tradeId: null, createdAt: NOW },
  ];
const modeOk = (r: Row, m: any) => m === undefined || (typeof m === 'string' ? r.mode === m : m.notIn ? !m.notIn.includes(r.mode) : r.mode !== m.not);
  const matches = (r: Row, w: any) =>
    r.status === w.status &&
    modeOk(r, w.mode) &&
    (w.tradeId === undefined || r.tradeId !== null);
  const countOf = (w: any) => rows.filter((r) => w.status.in.includes(r.status) && modeOk(r, w.mode)).length;
  const prisma = () => ({
    tradeTracker: { findMany: jest.fn(async () => [{ id: 'paper:pt1', symbol: 'NIFTY02DEC2626000CE', exchange: 'NFO', token: '502' }]) },
    signalOrder: { findMany: jest.fn(async () => []) },
    deskManagerPendingEntry: {
      findMany: jest.fn(async (args: { where: any }) => rows.filter((r) => matches(r, args.where))),
      count: jest.fn(async (args: { where: any }) => countOf(args.where)),
    },
    trade: { findMany: jest.fn(async () => [{ id: 'pt1' }]) },
    instrument: { findMany: jest.fn(async () => [inst('502', 'NIFTY', 'NIFTY02DEC2626000CE')]) },
  });

  it('desk scope (default): paper news-lead rows, trades and their paper tracker are left out', async () => {
    const p = prisma();
    const repo = new DeskActionsRepository(p as never);
    expect(await repo.entriesToday('u', NOW)).toBe(1);
    expect([...(await repo.busyUnderlyings('u', NOW)).keys()]).toEqual(['SENSEX']);
  });

  it('round 2: desk scope makes no extra read (the two pending-entry queries it always made)', async () => {
    const p = prisma();
    await new DeskActionsRepository(p as never).busyUnderlyings('u', NOW);
    expect(p.deskManagerPendingEntry.findMany).toHaveBeenCalledTimes(2);
    expect(p.tradeTracker.findMany).toHaveBeenCalledTimes(1);
  });

  it('desk-paper scope (12-10): only paper breakout rows; live and news rows never count, and it never blocks a live entry', async () => {
    const p = prisma();
    const repo = new DeskActionsRepository(p as never);
    expect(await repo.entriesToday('u', NOW, undefined, 'desk-paper')).toBe(1);
    const busy = await repo.busyUnderlyings('u', NOW, undefined, 'desk-paper');
    expect([...busy.keys()]).toEqual(['CRUDEOILM']);
    expect(busy.get('CRUDEOILM')).toContain('pending paper breakout entry');
    expect([...(await repo.busyUnderlyings('u', NOW)).keys()]).not.toContain('CRUDEOILM');
  });

  it('news-paper scope: only the paper news-lead rows (own cap, own one-per-underlying)', async () => {
    const p = prisma();
    const repo = new DeskActionsRepository(p as never);
    expect(await repo.entriesToday('u', NOW, undefined, 'news-paper')).toBe(2);
    const busy = await repo.busyUnderlyings('u', NOW, undefined, 'news-paper');
    expect([...busy.keys()].sort()).toEqual(['GOLD', 'NIFTY']);
    expect(busy.get('NIFTY')).toContain('paper news-lead trade pt1');
    expect(p.tradeTracker.findMany).not.toHaveBeenCalled();
  });
});
