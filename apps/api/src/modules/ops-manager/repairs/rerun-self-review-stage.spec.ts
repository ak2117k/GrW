import { buildRepairs } from './index';
import type { SelfReviewRerunner } from './rerun-self-review-stage';
import type { RepairContext } from '../domain/ops.types';

const NOW = new Date('2026-11-28T20:00:00Z'); // Sun 01:30 IST
const ctx = (numbers: RepairContext['numbers']): RepairContext => ({ incidentId: 'i', contractId: 'c', numbers, now: NOW });
const repo = { actionsToday: jest.fn(async () => 0), lastAction: jest.fn(async () => null) };

function runner(out: Awaited<ReturnType<SelfReviewRerunner['run']>>): SelfReviewRerunner & { run: jest.Mock } {
  return { run: jest.fn(async () => out) };
}
const repairOf = (r: SelfReviewRerunner, venueOpen = false, waitMs?: number) =>
  buildRepairs({ repo, selfReview: r, venueOpen: () => venueOpen, waitMs }).find((x) => x.id === 'rerun-self-review-stage')!;

describe('rerun-self-review-stage', () => {
  it('off-session: re-runs the named session through the runner backfill path → DONE', async () => {
    const r = runner({ started: true, runId: 'run9', session: '2026-11-27' });
    const out = await repairOf(r).run(ctx({ session: '2026-11-27', stage: 'diagnose' }));
    expect(r.run).toHaveBeenCalledWith(NOW, 'ops-repair', { session: '2026-11-27' });
    expect(out).toMatchObject({ outcome: 'DONE', detail: { runId: 'run9', session: '2026-11-27', actionKey: 'rerun-self-review-stage' } });
  });

  it('in a venue session → SKIPPED, the runner is not called', async () => {
    const r = runner({ started: true });
    expect((await repairOf(r, true).run(ctx({}))).outcome).toBe('SKIPPED');
    expect(r.run).not.toHaveBeenCalled();
  });

  it('a stage other than diagnose is refused; a run that does not start → SKIPPED with its reason', async () => {
    const r = runner({ started: false, reason: 'a run is already going' });
    expect((await repairOf(r).run(ctx({ stage: 'scoring' }))).detail.reason).toBe('stage scoring is not re-runnable');
    expect((await repairOf(r).run(ctx({ session: 'bad' }))).detail.reason).toBe('a run is already going');
    expect(r.run).toHaveBeenLastCalledWith(NOW, 'ops-repair', {});
  });

  it('a long run is reported started (pending) after the wait', async () => {
    const out = await repairOf({ run: () => new Promise(() => undefined) }, false, 5).run(ctx({}));
    expect(out).toMatchObject({ outcome: 'DONE', detail: { pending: true } });
  });
});
