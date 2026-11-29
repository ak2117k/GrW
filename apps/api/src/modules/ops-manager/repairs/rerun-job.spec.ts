import { buildRepairs } from './index';
import { RERUN_JOBS, settleWithin } from './rerun-job';
import type { JobTriggers, RepairContext } from '../domain/ops.types';

const ctx = (now: Date): RepairContext => ({ incidentId: 'i', contractId: 'c', numbers: {}, now });
const repo = { actionsToday: jest.fn(async () => 0), lastAction: jest.fn(async () => null) };

function triggers(names: string[], result: 'RAN' | 'UNKNOWN_JOB' | 'FAILED' = 'RAN'): JobTriggers & { run: jest.Mock } {
  return { names: () => names, run: jest.fn(async () => result) };
}
const repair = (t: JobTriggers, venueOpen: boolean, id = 'rerun-job:hub-candle-fixup', waitMs?: number) =>
  buildRepairs({ repo, triggers: t, venueOpen: () => venueOpen, waitMs }).find((r) => r.id === id)!;

describe('rerun-job', () => {
  it('returns SKIPPED during a venue session and never triggers the job', async () => {
    const t = triggers(['hub-candle-fixup']);
    // Wed 2026-11-25 11:00 IST, NSE open — with the real calendar, not a fake
    const realOpen = buildRepairs({ repo, triggers: t }).find((r) => r.id === 'rerun-job:hub-candle-fixup')!;
    const out = await realOpen.run(ctx(new Date('2026-11-25T05:30:00Z')));
    expect(out).toEqual({ outcome: 'SKIPPED', detail: { actionKey: 'rerun-job:hub-candle-fixup', reason: 'outside window off-session' } });
    expect((await repair(t, true).run(ctx(new Date()))).outcome).toBe('SKIPPED');
    expect(t.run).not.toHaveBeenCalled();
  });

  it('off-session: re-runs the job by its job_runs name; RAN → DONE', async () => {
    const t = triggers(['hub-candle-fixup', 'x']);
    const out = await repair(t, false).run(ctx(new Date('2026-11-29T10:00:00Z')));
    expect(t.run).toHaveBeenCalledWith('hub-candle-fixup');
    expect(out).toEqual({ outcome: 'DONE', detail: { actionKey: 'rerun-job:hub-candle-fixup', jobName: 'hub-candle-fixup', result: 'RAN' } });
  });

  it('an unnamed cron is found under its Class.method name', async () => {
    const t = triggers(['InstrumentMasterRefreshCron.refreshDaily', 'BillingSweepService.runDailySweep']);
    await repair(t, false, 'rerun-job:instrument-master-refresh').run(ctx(new Date()));
    await repair(t, false, 'rerun-job:billing-sweep').run(ctx(new Date()));
    expect(t.run.mock.calls.map((c) => c[0])).toEqual(['InstrumentMasterRefreshCron.refreshDaily', 'BillingSweepService.runDailySweep']);
    expect(RERUN_JOBS['oi-history-backfill'][0]).toBe('oi-history-backfill');
  });

  it('a job the triggers do not know → SKIPPED; FAILED → FAILED', async () => {
    expect((await repair(triggers([]), false).run(ctx(new Date()))).detail.reason).toBe('job not registered');
    expect((await repair(triggers(['hub-candle-fixup'], 'FAILED'), false).run(ctx(new Date()))).outcome).toBe('FAILED');
  });

  it('a long job is reported started (pending) after the wait, so the check loop keeps its heartbeat', async () => {
    const t: JobTriggers = { names: () => ['hub-candle-fixup'], run: () => new Promise(() => undefined) };
    const out = await repair(t, false, 'rerun-job:hub-candle-fixup', 5).run(ctx(new Date()));
    expect(out.outcome).toBe('DONE');
    expect(out.detail.pending).toBe(true);
  });

  it('settleWithin returns the value when it settles in time', async () => {
    expect(await settleWithin(Promise.resolve(3), 50)).toEqual({ pending: false, value: 3 });
  });
});
