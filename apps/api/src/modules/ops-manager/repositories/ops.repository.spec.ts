import { Prisma } from '@prisma/client';
import { opsModeFrom } from '../domain/ops.types';
import { OpsRepository } from './ops.repository';

const NOW = new Date('2026-11-29T05:30:00.000Z'); // 11:00 IST

type Row = Record<string, any>;

/** A tiny in-memory stand-in for the four ops tables (only the where-shapes the repository uses). */
function fakePrisma() {
  const incidents: Row[] = [];
  const actions: Row[] = [];
  let seq = 0;
  const matches = (r: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('in' in v) return (v.in as unknown[]).includes(r[k]);
        if ('not' in v) return r[k] !== v.not;
        if ('gte' in v) return r[k] >= v.gte;
        if ('lt' in v) return r[k] < v.lt;
      }
      return r[k] === v;
    });
  return {
    incidents,
    actions,
    opsIncident: {
      findFirst: jest.fn(async ({ where }: Row) => incidents.find((r) => matches(r, where)) ?? null),
      findMany: jest.fn(async ({ where }: Row) => incidents.filter((r) => matches(r, where))),
      create: jest.fn(async ({ data }: Row) => {
        const row = { id: `inc-${++seq}`, closedAt: null, lastPagedAt: null, greenStreak: 0, diagnosis: null, diagnosisStatus: null, codeFix: null, prUrl: null, prState: null, ownerNote: null, ...data };
        incidents.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: Row) => {
        const row = incidents.find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const rows = incidents.filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      }),
    },
    opsAction: {
      create: jest.fn(async ({ data }: Row) => {
        const row = { id: `act-${++seq}`, ...data };
        actions.push(row);
        return row;
      }),
      count: jest.fn(async ({ where }: Row) => actions.filter((r) => matches(r, where)).length),
      findFirst: jest.fn(async ({ where }: Row) => [...actions].reverse().find((r) => matches(r, where)) ?? null),
    },
    opsCheck: {
      create: jest.fn(async ({ data }: Row) => ({ id: 'chk', ...data })),
      deleteMany: jest.fn(async () => ({ count: 3 })),
    },
    opsHeartbeat: { upsert: jest.fn(async ({ create }: Row) => create) },
  };
}

const repoOf = (p: ReturnType<typeof fakePrisma>) => new OpsRepository(p as never);

describe('opsModeFrom', () => {
  it('trims and lower-cases; unknown or unset is off', () => {
    expect(opsModeFrom('ON ')).toBe('on');
    expect(opsModeFrom(' Observe')).toBe('observe');
    expect(opsModeFrom('off')).toBe('off');
    expect(opsModeFrom('x')).toBe('off');
    expect(opsModeFrom(undefined)).toBe('off');
    expect(opsModeFrom('')).toBe('off');
  });
});

describe('OpsRepository.openIncident', () => {
  it('a second open for the same contract while one is open returns the existing row', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    const a = await repo.openIncident({ contractId: 'candles-fresh', severity: 'TRADING', numbers: { ageMin: 9 }, now: NOW });
    const b = await repo.openIncident({ contractId: 'candles-fresh', severity: 'TRADING', numbers: { ageMin: 12 }, now: NOW });
    expect(b.id).toBe(a.id);
    expect(p.opsIncident.create).toHaveBeenCalledTimes(1);
    expect(a).toMatchObject({ status: 'OPEN', contractId: 'candles-fresh', severity: 'TRADING', openedAt: NOW, lastRedAt: NOW, greenStreak: 0, numbers: { ageMin: 9 } });
  });

  it('opens a new row once the previous incident is closed', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    const a = await repo.openIncident({ contractId: 'c', severity: 'DATA', numbers: {}, now: NOW });
    await repo.updateIncident(a.id, { status: 'RESOLVED', closedAt: NOW });
    const b = await repo.openIncident({ contractId: 'c', severity: 'DATA', numbers: {}, now: NOW });
    expect(b.id).not.toBe(a.id);
  });

  it('every open status counts as open (DIAGNOSING / CODE_FIX / OWNER_ACTION)', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    const a = await repo.openIncident({ contractId: 'c', severity: 'DATA', numbers: {}, now: NOW });
    for (const status of ['DIAGNOSING', 'CODE_FIX', 'OWNER_ACTION'] as const) {
      await repo.updateIncident(a.id, { status });
      expect((await repo.findOpenIncident('c'))?.id).toBe(a.id);
    }
    await repo.updateIncident(a.id, { status: 'REPAIRED' });
    expect(await repo.findOpenIncident('c')).toBeNull();
  });

  it('a racing insert that hits the partial unique index returns the winner row', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    const winner = await p.opsIncident.create({ data: { contractId: 'c', severity: 'DATA', status: 'OPEN', openedAt: NOW, lastRedAt: NOW, numbers: {} } });
    p.opsIncident.findFirst.mockResolvedValueOnce(null); // our read missed the winner
    p.opsIncident.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }));
    const got = await repo.openIncident({ contractId: 'c', severity: 'DATA', numbers: {}, now: NOW });
    expect(got.id).toBe(winner.id);
  });
});

describe('OpsRepository actions', () => {
  it('actionsToday counts attempts from the IST day start, skips excluded', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    const rec = (at: string, outcome: 'DONE' | 'SKIPPED' | 'FAILED', repairId = 'reseed-levels') =>
      repo.recordAction({ incidentId: 'i', repairId, at: new Date(at), outcome, detail: {} });
    await rec('2026-11-28T18:29:59.000Z', 'DONE'); // 23:59:59 IST on the 28th — yesterday
    await rec('2026-11-28T18:30:00.000Z', 'DONE'); // 00:00 IST on the 29th — today
    await rec('2026-11-29T04:00:00.000Z', 'FAILED');
    await rec('2026-11-29T04:10:00.000Z', 'SKIPPED');
    await rec('2026-11-29T04:20:00.000Z', 'DONE', 'other');
    expect(await repo.actionsToday('reseed-levels', NOW)).toBe(2);
    const where = (p.opsAction.count.mock.calls[0] as any[])[0].where;
    expect(where.at.gte.toISOString()).toBe('2026-11-28T18:30:00.000Z');
  });

  it('lastAction is the newest attempt (SKIPPED excluded), null when none', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    expect(await repo.lastAction('r')).toBeNull();
    await repo.recordAction({ incidentId: 'i', repairId: 'r', at: new Date('2026-11-29T04:00:00Z'), outcome: 'DONE', detail: { a: 1 } });
    await repo.recordAction({ incidentId: 'i', repairId: 'r', at: new Date('2026-11-29T04:05:00Z'), outcome: 'SKIPPED', detail: {} });
    const last = await repo.lastAction('r');
    expect(last).toMatchObject({ repairId: 'r', outcome: 'DONE', detail: { a: 1 } });
  });
});

describe('OpsRepository.updateIncidentIfStatus', () => {
  it('writes only while the row is in the expected status; returns whether it wrote', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    const a = await repo.openIncident({ contractId: 'a', severity: 'DATA', numbers: {}, now: NOW });
    await repo.updateIncident(a.id, { status: 'DIAGNOSING' });
    expect(await repo.updateIncidentIfStatus(a.id, 'DIAGNOSING', { status: 'CODE_FIX', codeFix: { summary: 's', files: [] } })).toBe(true);
    expect(p.incidents[0]).toMatchObject({ status: 'CODE_FIX', codeFix: { summary: 's', files: [] } });
    const where = (p.opsIncident.updateMany.mock.calls[0] as any[])[0].where;
    expect(where).toEqual({ id: a.id, status: { in: ['DIAGNOSING'] } });
    // a second writer that still thinks it is DIAGNOSING loses
    expect(await repo.updateIncidentIfStatus(a.id, 'DIAGNOSING', { status: 'OWNER_ACTION' })).toBe(false);
    expect(p.incidents[0].status).toBe('CODE_FIX');
    expect(await repo.updateIncidentIfStatus(a.id, ['CODE_FIX', 'OWNER_ACTION'], { prUrl: 'u' })).toBe(true);
  });
});

describe('OpsRepository.listClosedSince', () => {
  it('REPAIRED / RESOLVED incidents whose closed_at is at or after `since` (not opened_at)', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    const old = new Date('2026-11-20T00:00:00Z');
    const a = await repo.openIncident({ contractId: 'a', severity: 'DATA', numbers: {}, now: old });
    const b = await repo.openIncident({ contractId: 'b', severity: 'DATA', numbers: {}, now: old });
    const c = await repo.openIncident({ contractId: 'c', severity: 'DATA', numbers: {}, now: old });
    await repo.updateIncident(a.id, { status: 'RESOLVED', closedAt: NOW });
    await repo.updateIncident(b.id, { status: 'REPAIRED', closedAt: new Date(NOW.getTime() - 86_400_000) });
    await repo.updateIncident(c.id, { status: 'CODE_FIX' });
    const since = new Date(NOW.getTime() - 3_600_000);
    const got = await repo.listClosedSince(since);
    expect(got.map((r) => r.id)).toEqual([a.id]);
    const where = (p.opsIncident.findMany.mock.calls.at(-1) as any[])[0].where;
    expect(where).toEqual({ status: { in: ['REPAIRED', 'RESOLVED'] }, closedAt: { gte: since } });
  });
});

describe('OpsRepository misc', () => {
  it('pruneChecks deletes rows older than 14 days, at most once per 24 h per instance', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    expect(await repo.pruneChecks(NOW)).toBe(3);
    const where = (p.opsCheck.deleteMany.mock.calls[0] as any[])[0].where;
    expect(where.at.lt.toISOString()).toBe('2026-11-15T05:30:00.000Z');
    expect(await repo.pruneChecks(new Date(NOW.getTime() + 3_600_000))).toBe(0);
    expect(p.opsCheck.deleteMany).toHaveBeenCalledTimes(1);
    expect(await repo.pruneChecks(new Date(NOW.getTime() + 25 * 3_600_000))).toBe(3);
  });

  it('setPrState writes only pr_state and pr_url; codeFixQueue lists CODE_FIX incidents only', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    const a = await repo.openIncident({ contractId: 'a', severity: 'DATA', numbers: {}, now: NOW });
    const b = await repo.openIncident({ contractId: 'b', severity: 'DATA', numbers: {}, now: NOW });
    await repo.updateIncident(a.id, { status: 'CODE_FIX', codeFix: { summary: 's', files: ['f.ts'] } });
    await repo.updateIncident(b.id, { status: 'RESOLVED' });
    await repo.setPrState(a.id, 'OPENED', 'https://example/pr/1');
    const data = (p.opsIncident.update.mock.calls.at(-1) as any[])[0].data;
    expect(data).toEqual({ prState: 'OPENED', prUrl: 'https://example/pr/1' });
    const q = await repo.codeFixQueue();
    expect(q.map((r) => r.id)).toEqual([a.id]);
    expect(q[0]).toMatchObject({ prState: 'OPENED', codeFix: { summary: 's', files: ['f.ts'] } });
  });

  it('beat upserts the single ops-manager heartbeat row; recordCheck never throws', async () => {
    const p = fakePrisma();
    const repo = repoOf(p);
    await repo.beat(7);
    const arg = (p.opsHeartbeat.upsert.mock.calls[0] as any[])[0];
    expect(arg.where).toEqual({ id: 'ops-manager' });
    expect(arg.create).toMatchObject({ id: 'ops-manager', passCount: 7, lastError: null });
    p.opsCheck.create.mockRejectedValueOnce(new Error('db down'));
    await expect(repo.recordCheck({ contractId: 'c', at: NOW, status: 'GREEN', numbers: {}, note: '' })).resolves.toBeUndefined();
  });
});
