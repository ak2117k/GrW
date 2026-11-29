import { REPAIR_IDS, buildRepairs, guarded, type RepairSpec } from './index';
import type { OpsAction, RepairContext } from '../domain/ops.types';

const NOW = new Date('2026-11-29T10:00:00Z'); // Sunday 15:30 IST
const ctx = (numbers: RepairContext['numbers'] = {}): RepairContext => ({ incidentId: 'inc1', contractId: 'c1', numbers, now: NOW });

/** A fake ops_actions store: what the Task 3 loop would have recorded (SKIPPED rows excluded, like the repo). */
function repoOf(rows: Array<{ repairId: string; at: Date; outcome: OpsAction['outcome'] }> = []) {
  const counted = () => rows.filter((r) => r.outcome !== 'SKIPPED');
  return {
    rows,
    actionsToday: jest.fn(async (id: string) => counted().filter((r) => r.repairId === id).length),
    lastAction: jest.fn(async (id: string) => {
      const mine = counted().filter((r) => r.repairId === id).sort((a, b) => b.at.getTime() - a.at.getTime());
      return mine[0] ? ({ id: 'x', incidentId: null, detail: {}, ...mine[0] } as OpsAction) : null;
    }),
  };
}

const spec = (over: Partial<RepairSpec> = {}): RepairSpec => ({
  id: 'demo',
  window: 'always',
  maxPerDay: 2,
  cooldownMin: 0,
  act: jest.fn(async () => ({ outcome: 'DONE' as const, detail: { did: 1 } })),
  ...over,
});

describe('repair guard (Review Focus 4)', () => {
  it('a repair that does not help is not retried beyond its maxPerDay', async () => {
    const repo = repoOf();
    const s = spec({ act: jest.fn(async () => ({ outcome: 'FAILED' as const, detail: {} })) });
    const r = guarded(s, { repo });
    for (let i = 0; i < 4; i++) {
      const out = await r.run(ctx());
      // the loop records each run: repair_id = detail.actionKey ?? repair.id
      repo.rows.push({ repairId: String(out.detail.actionKey ?? r.id), at: NOW, outcome: out.outcome });
    }
    expect(s.act).toHaveBeenCalledTimes(2);
    expect(repo.rows.map((x) => x.outcome)).toEqual(['FAILED', 'FAILED', 'SKIPPED', 'SKIPPED']);
    const last = await r.run(ctx());
    expect(last.detail.reason).toMatch(/maxPerDay 2 reached \(2 today\)/);
  });

  it('a repair outside its window is skipped with the reason and never acts', async () => {
    const s = spec({ window: 'off-session' });
    const out = await guarded(s, { repo: repoOf(), venueOpen: () => true }).run(ctx());
    expect(out).toEqual({ outcome: 'SKIPPED', detail: { actionKey: 'demo', reason: 'outside window off-session' } });
    expect(s.act).not.toHaveBeenCalled();
  });

  it('a ContractWindow other than always uses the injected windowOpen; without one it counts as closed', async () => {
    const s = spec({ window: 'nightly' });
    expect((await guarded(s, { repo: repoOf() }).run(ctx())).outcome).toBe('SKIPPED');
    expect((await guarded(s, { repo: repoOf(), windowOpen: (w) => w === 'nightly' }).run(ctx())).outcome).toBe('DONE');
  });

  it('cool-down: inside it → SKIPPED with the reason; after it → acts', async () => {
    const s = spec({ cooldownMin: 10 });
    const recent = guarded(s, { repo: repoOf([{ repairId: 'demo', at: new Date(NOW.getTime() - 4 * 60_000), outcome: 'DONE' }]) });
    const out = await recent.run(ctx());
    expect(out.outcome).toBe('SKIPPED');
    expect(out.detail.reason).toMatch(/cooldown 10 min \(last attempt 4 min ago\)/);
    const old = guarded(s, { repo: repoOf([{ repairId: 'demo', at: new Date(NOW.getTime() - 11 * 60_000), outcome: 'DONE' }]) });
    expect((await old.run(ctx())).outcome).toBe('DONE');
  });

  it('per-target limits: the guard reads actionsToday(<id>:<target>), passes over a spent target and acts on the next', async () => {
    const repo = repoOf([
      { repairId: 'demo:NIFTY', at: NOW, outcome: 'FAILED' },
      { repairId: 'demo:NIFTY', at: NOW, outcome: 'FAILED' },
    ]);
    const act = jest.fn(async () => ({ outcome: 'DONE' as const, detail: {} }));
    const out = await guarded(spec({ targets: () => ['NIFTY', 'SENSEX'], act }), { repo }).run(ctx());
    expect(repo.actionsToday).toHaveBeenCalledWith('demo:NIFTY', NOW);
    expect(act).toHaveBeenCalledWith(expect.anything(), 'SENSEX');
    expect(out.detail.actionKey).toBe('demo:SENSEX');
  });

  it('keyOf: the key the run for this ctx acted under (the passed-over target is not it); before a run, the first target', async () => {
    const repo = repoOf([
      { repairId: 'demo:NIFTY', at: NOW, outcome: 'FAILED' },
      { repairId: 'demo:NIFTY', at: NOW, outcome: 'FAILED' },
    ]);
    let release!: () => void;
    const act = jest.fn(() => new Promise<{ outcome: 'DONE'; detail: Record<string, unknown> }>((r) => (release = () => r({ outcome: 'DONE', detail: {} }))));
    const r = guarded(spec({ targets: () => ['NIFTY', 'SENSEX'], act }), { repo });
    const c = ctx();
    expect(r.keyOf!(c)).toBe('demo:NIFTY');
    const running = r.run(c);
    await new Promise((res) => setImmediate(res));
    expect(r.keyOf!(c)).toBe('demo:SENSEX'); // still running: a loop timeout records it under this key
    release();
    await running;
    expect(guarded(spec(), { repo }).keyOf!(c)).toBe('demo');
  });

  it('no target named → SKIPPED; a throwing action → FAILED with the error, never a throw', async () => {
    expect((await guarded(spec({ targets: () => [] }), { repo: repoOf() }).run(ctx())).detail.reason).toBe('no target named by the incident');
    const boom = spec({ act: async () => { throw new Error('broker down'); } });
    expect(await guarded(boom, { repo: repoOf() }).run(ctx())).toEqual({ outcome: 'FAILED', detail: { actionKey: 'demo', error: 'broker down' } });
  });

  it('the guard writes nothing (the loop records ops_actions)', async () => {
    const repo = { ...repoOf(), recordAction: jest.fn() };
    await guarded(spec(), { repo }).run(ctx());
    expect(repo.recordAction).not.toHaveBeenCalled();
  });
});

describe('buildRepairs', () => {
  it('returns exactly the allowlist ids with the brief limits, even with no dependency wired', () => {
    const repairs = buildRepairs({ repo: repoOf() });
    expect(repairs.map((r) => r.id)).toEqual([...REPAIR_IDS]);
    expect(REPAIR_IDS).toEqual([
      'rerun-job:hub-candle-fixup',
      'rerun-job:instrument-master-refresh',
      'rerun-job:oi-history-backfill',
      'rerun-job:billing-sweep',
      'reseed-levels',
      'reconnect-telegram-reader',
      'resubscribe-feed-token',
      'rerun-self-review-stage',
      'mark-stuck-exit-execution',
      'mark-stuck-desk-run',
    ]);
    const by = Object.fromEntries(repairs.map((r) => [r.id, r]));
    for (const id of REPAIR_IDS.filter((i) => i.startsWith('rerun-job:'))) {
      expect(by[id]).toMatchObject({ window: 'off-session', maxPerDay: 2, cooldownMin: 60 });
    }
    expect(by['reseed-levels']).toMatchObject({ window: 'always', maxPerDay: 3 });
    expect(by['reconnect-telegram-reader']).toMatchObject({ window: 'always', maxPerDay: 6, cooldownMin: 10 });
    expect(by['resubscribe-feed-token']).toMatchObject({ window: 'always', maxPerDay: 6 });
    expect(by['rerun-self-review-stage']).toMatchObject({ window: 'off-session', maxPerDay: 1 });
  });

  it('a repair whose dependency is not wired SKIPs with the reason', async () => {
    const r = buildRepairs({ repo: repoOf(), venueOpen: () => false }).find((x) => x.id === 'rerun-job:billing-sweep')!;
    expect(await r.run(ctx())).toEqual({ outcome: 'SKIPPED', detail: { actionKey: 'rerun-job:billing-sweep', reason: 'JOB_TRIGGERS not wired' } });
  });
});
