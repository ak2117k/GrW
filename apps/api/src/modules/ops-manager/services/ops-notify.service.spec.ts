jest.mock('../../../common/utils/ops-alert', () => ({ sendOpsAlert: jest.fn(async () => true) }));

import { sendOpsAlert } from '../../../common/utils/ops-alert';
import type { OpsIncident } from '../domain/ops.types';
import { digestSlotAt, OpsNotifyService } from './ops-notify.service';

const inc = (over: Partial<OpsIncident> = {}): OpsIncident => ({
  id: 'inc-1', contractId: 'candles-1m-fresh', severity: 'TRADING', status: 'DIAGNOSING',
  openedAt: new Date('2026-11-30T04:00:00Z'), closedAt: null, lastRedAt: new Date('2026-11-30T04:05:00Z'), lastPagedAt: null,
  greenStreak: 0, numbers: { ageMin: 12 }, diagnosis: null, diagnosisStatus: null, codeFix: null, prUrl: null, prState: null, ownerNote: null,
  ...over,
});

const repoWith = (rows: OpsIncident[]) => ({
  listIncidents: jest.fn(async (f: any) => rows.filter((r) => !f.status || f.status.includes(r.status))),
});

beforeEach(() => (sendOpsAlert as jest.Mock).mockClear());

describe('digestSlotAt', () => {
  it('08:15 and 21:00 IST open a slot for 60 min; other times none', () => {
    expect(digestSlotAt(new Date('2026-11-30T02:45:00Z'))?.key).toBe('ops-manager:digest:2026-11-30-0815');
    expect(digestSlotAt(new Date('2026-11-30T03:44:00Z'))?.key).toBe('ops-manager:digest:2026-11-30-0815');
    expect(digestSlotAt(new Date('2026-11-30T03:45:00Z'))).toBeNull();
    expect(digestSlotAt(new Date('2026-11-30T02:44:00Z'))).toBeNull();
    expect(digestSlotAt(new Date('2026-11-30T15:30:00Z'))).toEqual({ key: 'ops-manager:digest:2026-11-30-2100', start: new Date('2026-11-30T15:30:00Z') });
  });
});

describe('OpsNotifyService', () => {
  it('pageNow sends through sendOpsAlert with a per-contract key and the numbers', async () => {
    const svc = new OpsNotifyService(repoWith([]) as never);
    await svc.pageNow(inc(), { purpose: 'candles fresh', note: 'NIFTY 12 min stale' });
    const [key, text] = (sendOpsAlert as jest.Mock).mock.calls[0];
    expect(key).toBe('ops-manager:page:candles-1m-fresh');
    expect(text).toContain('TRADING contract candles-1m-fresh is RED');
    expect(text).toContain('ageMin=12');
  });

  it('digest: once per slot; outside a slot nothing', async () => {
    const svc = new OpsNotifyService(repoWith([inc({ status: 'CODE_FIX', codeFix: { summary: 'fix the fixup', files: [] } })]) as never);
    expect(await svc.digest(new Date('2026-11-30T06:00:00Z'))).toBe(false);
    expect(await svc.digest(new Date('2026-11-30T15:31:00Z'))).toBe(true);
    expect(await svc.digest(new Date('2026-11-30T16:00:00Z'))).toBe(false);
    expect(sendOpsAlert).toHaveBeenCalledTimes(1);
    expect((sendOpsAlert as jest.Mock).mock.calls[0][1]).toContain('Code fix waiting (1)');
  });

  it('digest after a restart is not re-sent when telegram_outbox already has the slot key', async () => {
    const prisma = { telegramOutbox: { findFirst: jest.fn(async () => ({ id: 'x' })) } };
    const svc = new OpsNotifyService(repoWith([]) as never, prisma as never);
    expect(await svc.digest(new Date('2026-11-30T02:50:00Z'))).toBe(false);
    expect(sendOpsAlert).not.toHaveBeenCalled();
    expect(prisma.telegramOutbox.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ kind: 'ops', source: 'ops-manager:digest:2026-11-30-0815' }) }));
  });

  it('digest text with nothing open says all green', async () => {
    const svc = new OpsNotifyService(repoWith([]) as never);
    expect(await svc.digestText(new Date('2026-11-30T02:45:00Z'))).toContain('All contracts green');
  });
});
