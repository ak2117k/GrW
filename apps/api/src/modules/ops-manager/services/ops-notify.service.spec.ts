jest.mock('../../../common/utils/ops-alert', () => ({ sendOpsAlert: jest.fn(async () => true) }));

import { sendOpsAlert } from '../../../common/utils/ops-alert';
import type { OpsIncident } from '../domain/ops.types';
import { digestSlotAt, OpsNotifyService, previousSlotStart } from './ops-notify.service';

const inc = (over: Partial<OpsIncident> = {}): OpsIncident => ({
  id: 'inc-1', contractId: 'candles-1m-fresh', severity: 'TRADING', status: 'DIAGNOSING',
  openedAt: new Date('2026-11-30T04:00:00Z'), closedAt: null, lastRedAt: new Date('2026-11-30T04:05:00Z'), lastPagedAt: null,
  greenStreak: 0, numbers: { ageMin: 12 }, diagnosis: null, diagnosisStatus: null, codeFix: null, prUrl: null, prState: null, ownerNote: null,
  ...over,
});

const repoWith = (open: OpsIncident[], closed: OpsIncident[] = []) => ({
  listIncidents: jest.fn(async (f: any) => open.filter((r) => !f.status || f.status.includes(r.status))),
  listClosedSince: jest.fn(async () => closed),
});

const CONFIGURED = { TELEGRAM_ALERT_BOT_TOKEN: 't', TELEGRAM_ALERT_CHAT_ID: 'c' };

function svcOf(repo: any, prisma?: any, env: Record<string, string | undefined> = CONFIGURED) {
  const s = new OpsNotifyService(repo as never, prisma as never);
  s.env = env;
  return s;
}

beforeEach(() => (sendOpsAlert as jest.Mock).mockReset().mockResolvedValue(true));

describe('digestSlotAt / previousSlotStart', () => {
  it('08:15 and 21:00 IST open a slot for 60 min; other times none', () => {
    expect(digestSlotAt(new Date('2026-11-30T02:45:00Z'))?.key).toBe('ops-manager:digest:2026-11-30-0815');
    expect(digestSlotAt(new Date('2026-11-30T03:44:00Z'))?.key).toBe('ops-manager:digest:2026-11-30-0815');
    expect(digestSlotAt(new Date('2026-11-30T03:45:00Z'))).toBeNull();
    expect(digestSlotAt(new Date('2026-11-30T02:44:00Z'))).toBeNull();
    expect(digestSlotAt(new Date('2026-11-30T15:30:00Z'))).toEqual({ key: 'ops-manager:digest:2026-11-30-2100', start: new Date('2026-11-30T15:30:00Z') });
  });

  it('the slot before 08:15 is yesterday 21:00; before 21:00 is today 08:15', () => {
    expect(previousSlotStart(new Date('2026-11-30T02:45:00Z'))).toEqual(new Date('2026-11-29T15:30:00Z'));
    expect(previousSlotStart(new Date('2026-11-30T15:30:00Z'))).toEqual(new Date('2026-11-30T02:45:00Z'));
  });
});

describe('OpsNotifyService pages', () => {
  it('pageNow sends through sendOpsAlert with a per-incident key and the numbers', async () => {
    await svcOf(repoWith([])).pageNow(inc(), { purpose: 'candles fresh', note: 'NIFTY 12 min stale' });
    const [key, text] = (sendOpsAlert as jest.Mock).mock.calls[0];
    expect(key).toBe('ops-manager:page:inc-1');
    expect(text).toContain('TRADING contract candles-1m-fresh is RED');
    expect(text).toContain('ageMin=12');
  });

  it('pageBatch sends ONE message for several incidents, keyed by all their ids', async () => {
    const ok = await svcOf(repoWith([])).pageBatch([
      { incident: inc({ id: 'inc-2', contractId: 'b' }) },
      { incident: inc({ id: 'inc-1', contractId: 'a' }) },
    ]);
    expect(ok).toBe(true);
    expect(sendOpsAlert).toHaveBeenCalledTimes(1);
    const [key, text] = (sendOpsAlert as jest.Mock).mock.calls[0];
    expect(key).toBe('ops-manager:page:inc-1+inc-2');
    expect(text).toContain('contract a');
    expect(text).toContain('contract b');
  });

  it('a retry uses the `:retry` key so the per-key cooldown in sendOpsAlert does not swallow it', async () => {
    await svcOf(repoWith([])).pageBatch([{ incident: inc() }], { retry: true });
    expect((sendOpsAlert as jest.Mock).mock.calls[0][0]).toBe('ops-manager:page:inc-1:retry');
  });

  it('alertConfigured reflects the alert bot env', () => {
    expect(svcOf(repoWith([])).alertConfigured()).toBe(true);
    expect(svcOf(repoWith([]), undefined, {}).alertConfigured()).toBe(false);
  });
});

describe('OpsNotifyService digest', () => {
  it('once per slot; outside a slot nothing', async () => {
    const svc = svcOf(repoWith([inc({ status: 'CODE_FIX', codeFix: { summary: 'fix the fixup', files: [] } })]));
    expect(await svc.digest(new Date('2026-11-30T06:00:00Z'))).toBe(false);
    expect(await svc.digest(new Date('2026-11-30T15:31:00Z'))).toBe(true);
    expect(await svc.digest(new Date('2026-11-30T16:00:00Z'))).toBe(false);
    expect(sendOpsAlert).toHaveBeenCalledTimes(1);
    expect((sendOpsAlert as jest.Mock).mock.calls[0][1]).toContain('Code fix waiting (1)');
  });

  it('a failed send is retried by the next pass in the slot (slot marked only after success)', async () => {
    (sendOpsAlert as jest.Mock).mockResolvedValueOnce(false);
    const svc = svcOf(repoWith([]));
    await svc.digest(new Date('2026-11-30T15:31:00Z'));
    await svc.digest(new Date('2026-11-30T16:01:00Z'));
    await svc.digest(new Date('2026-11-30T16:20:00Z'));
    expect(sendOpsAlert).toHaveBeenCalledTimes(2);
  });

  it('not re-sent after a restart when telegram_outbox has an ok=true row for the slot key', async () => {
    const prisma = { telegramOutbox: { findFirst: jest.fn(async () => ({ id: 'x' })) } };
    const svc = svcOf(repoWith([]), prisma);
    expect(await svc.digest(new Date('2026-11-30T02:50:00Z'))).toBe(false);
    expect(sendOpsAlert).not.toHaveBeenCalled();
    expect(prisma.telegramOutbox.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ kind: 'ops', source: 'ops-manager:digest:2026-11-30-0815', ok: true }) }),
    );
  });

  it('repaired / resolved sections read incidents closed since the previous slot', async () => {
    const closed = [inc({ id: 'r1', contractId: 'fixed-one', status: 'REPAIRED', closedAt: new Date('2026-11-30T01:00:00Z') })];
    const repo = repoWith([], closed);
    const text = await svcOf(repo).digestText(new Date('2026-11-30T02:45:00Z'));
    expect(repo.listClosedSince).toHaveBeenCalledWith(new Date('2026-11-29T15:30:00Z'), 50);
    expect(text).toContain('Repaired since last digest (1)');
    expect(text).toContain('fixed-one');
  });

  it('digest text with nothing open says all green', async () => {
    expect(await svcOf(repoWith([])).digestText(new Date('2026-11-30T02:45:00Z'))).toContain('All contracts green');
  });
});
