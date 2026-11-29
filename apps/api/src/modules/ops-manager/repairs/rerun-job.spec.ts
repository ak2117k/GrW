import { buildRepairs, type RepairDeps } from './index';
import { RERUN_JOBS, dayOf, settleWithin } from './rerun-job';
import type { JobTriggers, RepairContext } from '../domain/ops.types';

const SUNDAY = new Date('2026-11-29T10:00:00Z'); // Sun 15:30 IST: every venue closed, next open Mon 09:00
const ctx = (now: Date, numbers: RepairContext['numbers'] = {}): RepairContext => ({ incidentId: 'i', contractId: 'c', numbers, now });
const repo = { actionsToday: jest.fn(async () => 0), lastAction: jest.fn(async () => null) };

function triggers(names: string[], result: 'RAN' | 'UNKNOWN_JOB' | 'FAILED' = 'RAN'): JobTriggers & { run: jest.Mock } {
  return { names: () => names, run: jest.fn(async () => result) };
}
const repair = (t: JobTriggers, venueOpen: boolean, id = 'rerun-job:hub-candle-fixup', extra: Partial<RepairDeps> = {}) =>
  buildRepairs({ repo, triggers: t, venueOpen: () => venueOpen, nextVenueOpen: () => null, ...extra }).find((r) => r.id === id)!;

describe('rerun-job', () => {
  it('returns SKIPPED during a venue session and never triggers the job', async () => {
    const t = triggers(['hub-candle-fixup']);
    // Wed 2026-11-25 11:00 IST, NSE open — with the real calendar, not a fake
    const realOpen = buildRepairs({ repo, triggers: t }).find((r) => r.id === 'rerun-job:hub-candle-fixup')!;
    const out = await realOpen.run(ctx(new Date('2026-11-25T05:30:00Z')));
    expect(out).toEqual({ outcome: 'SKIPPED', detail: { actionKey: 'rerun-job:hub-candle-fixup', reason: 'outside window off-session' } });
    expect((await repair(t, true).run(ctx(SUNDAY))).outcome).toBe('SKIPPED');
    expect(t.run).not.toHaveBeenCalled();
  });

  it('08:30 IST on a trading day (MCX opens 09:00) → SKIPPED, not started; 07:30 IST → runs (real calendar)', async () => {
    const t = triggers(['hub-candle-fixup']);
    const real = buildRepairs({ repo, triggers: t }).find((r) => r.id === 'rerun-job:hub-candle-fixup')!;
    const out = await real.run(ctx(new Date('2026-11-25T03:00:00Z'))); // Wed 08:30 IST
    expect(out.outcome).toBe('SKIPPED');
    expect(out.detail.reason).toBe('next venue opens in 30 min (< 60): not starting');
    expect(t.run).not.toHaveBeenCalled();
    expect((await real.run(ctx(new Date('2026-11-25T02:00:00Z')))).outcome).toBe('DONE'); // Wed 07:30 IST
  });

  it('generally: nextOpen - now < 60 min → SKIPPED', async () => {
    const t = triggers(['hub-candle-fixup']);
    const r = repair(t, false, 'rerun-job:hub-candle-fixup', { nextVenueOpen: (now) => new Date(now.getTime() + 59 * 60_000) });
    expect((await r.run(ctx(SUNDAY))).outcome).toBe('SKIPPED');
    expect(t.run).not.toHaveBeenCalled();
  });

  it('off-session: re-runs the job by its job_runs name; RAN → DONE', async () => {
    const t = triggers(['hub-candle-fixup', 'x']);
    const out = await repair(t, false).run(ctx(SUNDAY));
    expect(t.run).toHaveBeenCalledWith('hub-candle-fixup');
    expect(out).toEqual({ outcome: 'DONE', detail: { actionKey: 'rerun-job:hub-candle-fixup', jobName: 'hub-candle-fixup', result: 'RAN' } });
  });

  it('hub-candle-fixup with numbers.day (or sessionDate) → candleFixup(day), not the nightly trigger', async () => {
    const t = triggers(['hub-candle-fixup']);
    const candleFixup = jest.fn(async () => ({ day: '2026-11-27', filled: 12 }));
    const out = await repair(t, false, 'rerun-job:hub-candle-fixup', { candleFixup }).run(ctx(SUNDAY, { day: '2026-11-27' }));
    expect(candleFixup).toHaveBeenCalledWith('2026-11-27');
    expect(t.run).not.toHaveBeenCalled();
    expect(out).toMatchObject({ outcome: 'DONE', detail: { jobName: 'candleFixup', day: '2026-11-27' } });
    await repair(t, false, 'rerun-job:hub-candle-fixup', { candleFixup }).run(ctx(SUNDAY, { sessionDate: '2026-11-26' }));
    expect(candleFixup).toHaveBeenLastCalledWith('2026-11-26');
    expect(dayOf({ day: 'bad', sessionDate: null })).toBeNull();
  });

  it('numbers.expectedDay (what the data.hub-fixup-1d/1h contracts emit) names the fix-up day too', async () => {
    const t = triggers(['hub-candle-fixup']);
    const candleFixup = jest.fn(async () => ({ day: '2026-11-27', filled: 4 }));
    await repair(t, false, 'rerun-job:hub-candle-fixup', { candleFixup }).run(ctx(SUNDAY, { expectedDay: '2026-11-27', missing: 4 }));
    expect(candleFixup).toHaveBeenCalledWith('2026-11-27');
    expect(t.run).not.toHaveBeenCalled();
    expect(dayOf({ expectedDay: null })).toBeNull();
  });

  it('a fix-up that did not run (null) → SKIPPED; the day is not passed to other jobs', async () => {
    const candleFixup = jest.fn(async () => null);
    expect((await repair(triggers(['hub-candle-fixup']), false, 'rerun-job:hub-candle-fixup', { candleFixup }).run(ctx(SUNDAY, { day: '2026-11-27' }))).outcome).toBe('SKIPPED');
    const t = triggers(['oi-history-backfill']);
    await repair(t, false, 'rerun-job:oi-history-backfill', { candleFixup }).run(ctx(SUNDAY, { day: '2026-11-27' }));
    expect(t.run).toHaveBeenCalledWith('oi-history-backfill');
    expect(candleFixup).toHaveBeenCalledTimes(1);
  });

  it('an unnamed cron is found under its Class.method name', async () => {
    const t = triggers(['InstrumentMasterRefreshCron.refreshDaily', 'BillingSweepService.runDailySweep']);
    await repair(t, false, 'rerun-job:instrument-master-refresh').run(ctx(SUNDAY));
    await repair(t, false, 'rerun-job:billing-sweep').run(ctx(SUNDAY));
    expect(t.run.mock.calls.map((c) => c[0])).toEqual(['InstrumentMasterRefreshCron.refreshDaily', 'BillingSweepService.runDailySweep']);
    expect(RERUN_JOBS['oi-history-backfill'][0]).toBe('oi-history-backfill');
  });

  it('a job the triggers do not know → SKIPPED; FAILED → FAILED', async () => {
    expect((await repair(triggers([]), false).run(ctx(SUNDAY))).detail.reason).toBe('job not registered');
    expect((await repair(triggers(['hub-candle-fixup'], 'FAILED'), false).run(ctx(SUNDAY))).outcome).toBe('FAILED');
  });

  it('a long job is reported started (detail.pending) after the wait, so the check loop keeps its heartbeat', async () => {
    const t: JobTriggers = { names: () => ['hub-candle-fixup'], run: () => new Promise(() => undefined) };
    const out = await repair(t, false, 'rerun-job:hub-candle-fixup', { waitMs: 5 }).run(ctx(SUNDAY));
    expect(out.outcome).toBe('DONE');
    expect(out.detail.pending).toBe(true);
  });

  it('settleWithin returns the value when it settles in time', async () => {
    expect(await settleWithin(Promise.resolve(3), 50)).toEqual({ pending: false, value: 3 });
  });
});
