jest.mock('../contracts/window', () => ({ windowOpen: jest.fn(() => true) }), { virtual: true });
jest.mock('../../../common/utils/ops-alert', () => ({ sendOpsAlert: jest.fn(async () => true) }));

import { windowOpen } from '../contracts/window';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import type {
  Diagnosis,
  HealthContract,
  OpsAction,
  OpsDiagnoser,
  OpsIncident,
  OpsMode,
  ProbeResult,
  Repair,
} from '../domain/ops.types';
import { OPEN_INCIDENT_STATUSES } from '../domain/ops.types';
import { OpsLoopService } from './ops-loop.service';
import { OpsNotifyService } from './ops-notify.service';

const T0 = new Date('2026-11-30T05:30:00.000Z'); // Mon 11:00 IST
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

/** In-memory OpsRepository with the Task 1 semantics (openIncident returns the existing open row unchanged). */
function fakeRepo() {
  const incidents: OpsIncident[] = [];
  const actions: OpsAction[] = [];
  const checks: any[] = [];
  const beats: Array<{ passCount: number; lastError?: string }> = [];
  let seq = 0;
  const isOpen = (i: OpsIncident) => OPEN_INCIDENT_STATUSES.includes(i.status);
  const repo = {
    incidents,
    actions,
    checks,
    beats,
    recordCheck: jest.fn(async (c: any) => void checks.push(c)),
    findOpenIncident: jest.fn(async (id: string) => incidents.find((i) => i.contractId === id && isOpen(i)) ?? null),
    openIncident: jest.fn(async ({ contractId, severity, numbers, now }: any) => {
      const ex = incidents.find((i) => i.contractId === contractId && isOpen(i));
      if (ex) return { ...ex };
      const row: OpsIncident = {
        id: `inc-${++seq}`, contractId, severity, status: 'OPEN', openedAt: now, closedAt: null, lastRedAt: now, lastPagedAt: null,
        greenStreak: 0, numbers, diagnosis: null, diagnosisStatus: null, codeFix: null, prUrl: null, prState: null, ownerNote: null,
      };
      incidents.push(row);
      return { ...row };
    }),
    updateIncident: jest.fn(async (id: string, patch: any) => {
      const row = incidents.find((i) => i.id === id)!;
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) (row as any)[k] = v;
      return { ...row };
    }),
    listIncidents: jest.fn(async (f: any = {}) =>
      incidents
        .filter((i) => (!f.contractId || i.contractId === f.contractId) && (!f.status || f.status.includes(i.status)))
        .sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime())
        .slice(0, f.limit ?? 100)
        .map((i) => ({ ...i })),
    ),
    recordAction: jest.fn(async (a: any) => {
      const row = { id: `act-${++seq}`, ...a };
      actions.push(row);
      return row;
    }),
    actionsToday: jest.fn(async () => 0),
    lastAction: jest.fn(async () => null),
    beat: jest.fn(async (passCount: number, lastError?: string) => void beats.push({ passCount, lastError })),
    pruneChecks: jest.fn(async () => 0),
  };
  return repo;
}

function contract(over: Partial<HealthContract> & { probe?: HealthContract['probe'] } = {}): HealthContract {
  return {
    id: 'c1', module: 'market-hub', files: ['a.ts'], purpose: 'candles fresh', when: 'nse-session', severity: 'DATA', realertMin: 120,
    repairs: [], probe: async () => ({ status: 'GREEN', numbers: {}, note: '' }), ...over,
  };
}

/** A probe that answers from a queue (last value sticks). */
function scripted(...statuses: Array<'GREEN' | 'RED' | 'THROW' | 'HANG'>): jest.Mock<Promise<ProbeResult>> {
  let i = 0;
  return jest.fn(async () => {
    const s = statuses[Math.min(i++, statuses.length - 1)];
    if (s === 'THROW') throw new Error('db down');
    if (s === 'HANG') return new Promise<ProbeResult>(() => undefined);
    return { status: s, numbers: { ageMin: s === 'RED' ? 42 : 1 }, note: s };
  });
}

function build(opts: { mode?: OpsMode; contracts: HealthContract[]; repairs?: Repair[]; diagnoser?: OpsDiagnoser }) {
  const repo = fakeRepo();
  const notify = { pageNow: jest.fn(async () => true), digest: jest.fn(async () => false) };
  const svc = new OpsLoopService(repo as never, notify as never, {} as never, opts.mode ?? 'on', opts.contracts, opts.repairs ?? [], opts.diagnoser);
  svc.probeTimeoutMs = 50;
  return { svc, repo, notify };
}

const repairOf = (id: string, outcome: 'DONE' | 'SKIPPED' | 'FAILED' = 'DONE'): Repair & { run: jest.Mock } => ({
  id, window: 'always', maxPerDay: 2, cooldownMin: 0, run: jest.fn(async () => ({ outcome, detail: { via: id } })),
});

const diagnoserOf = (d: Diagnosis | 'PENDING_AI'): OpsDiagnoser & { diagnose: jest.Mock } => ({ diagnose: jest.fn(async () => d) });

beforeEach(() => {
  (windowOpen as jest.Mock).mockReset().mockReturnValue(true);
  (sendOpsAlert as jest.Mock).mockClear();
});

describe('OpsLoopService — Review Focus 1: market closed', () => {
  it('a contract whose window is not open is SKIPPED, never probed, and opens no incident', async () => {
    (windowOpen as jest.Mock).mockReturnValue(false);
    const probe = scripted('RED');
    const { svc, repo } = build({ contracts: [contract({ probe })] });
    const s = await svc.pass(T0);
    expect(s.results[0].status).toBe('SKIPPED');
    expect(probe).not.toHaveBeenCalled();
    expect(repo.openIncident).not.toHaveBeenCalled();
    expect(repo.checks[0]).toMatchObject({ contractId: 'c1', status: 'SKIPPED' });
  });
});

describe('OpsLoopService — Review Focus 2: probe throws / DB slow', () => {
  it('a throwing probe is PROBE_ERROR (red: opens an incident), never green', async () => {
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('THROW') })] });
    const s = await svc.pass(T0);
    expect(s.results[0].status).toBe('PROBE_ERROR');
    expect(repo.incidents).toHaveLength(1);
    expect(repo.checks[0].numbers).toEqual({ error: 'db down' });
  });

  it('a hung probe times out as PROBE_ERROR and does not block the other probes', async () => {
    const slow = contract({ id: 'slow', probe: scripted('HANG') });
    const fast = contract({ id: 'fast', probe: scripted('GREEN') });
    const { svc } = build({ mode: 'observe', contracts: [slow, fast] });
    const s = await svc.pass(T0);
    expect(s.results.find((r) => r.contractId === 'slow')!.status).toBe('PROBE_ERROR');
    expect(s.results.find((r) => r.contractId === 'fast')!.status).toBe('GREEN');
    expect(s.counts).toMatchObject({ GREEN: 1, PROBE_ERROR: 1 });
  });
});

describe('OpsLoopService — Review Focus 3: flapping contract', () => {
  it('red/green/red keeps ONE incident and pages once inside realertMin', async () => {
    const probe = scripted('RED', 'GREEN', 'RED');
    const c = contract({ severity: 'TRADING', realertMin: 30, probe });
    const { svc, repo, notify } = build({ mode: 'observe', contracts: [c] });
    await svc.pass(T0);
    await svc.pass(min(5));
    await svc.pass(min(10));
    expect(repo.incidents).toHaveLength(1);
    expect(repo.incidents[0].greenStreak).toBe(0);
    expect(repo.incidents[0].lastRedAt).toEqual(min(10));
    expect(notify.pageNow).toHaveBeenCalledTimes(1);
  });

  it('pages again once realertMin has passed while still red', async () => {
    const c = contract({ severity: 'TRADING', realertMin: 30, probe: scripted('RED') });
    const { svc, notify, repo } = build({ mode: 'observe', contracts: [c] });
    await svc.pass(T0);
    await svc.pass(min(25));
    await svc.pass(min(31));
    expect(notify.pageNow).toHaveBeenCalledTimes(2);
    expect(repo.incidents[0].lastPagedAt).toEqual(min(31));
  });

  it('a new incident right after a resolved one inherits the last page time (no second page inside realertMin)', async () => {
    const c = contract({ severity: 'TRADING', realertMin: 30, probe: scripted('RED', 'GREEN', 'GREEN', 'RED') });
    const { svc, repo, notify } = build({ mode: 'observe', contracts: [c] });
    for (const m of [0, 5, 10, 15]) await svc.pass(min(m));
    expect(repo.incidents.map((i) => i.status)).toEqual(['RESOLVED', 'DIAGNOSING']);
    expect(notify.pageNow).toHaveBeenCalledTimes(1);
  });

  it('a DATA contract never pages at once', async () => {
    const { svc, notify } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })] });
    await svc.pass(T0);
    expect(notify.pageNow).not.toHaveBeenCalled();
  });

  it('two green passes close the incident as RESOLVED', async () => {
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED', 'GREEN', 'GREEN') })] });
    await svc.pass(T0);
    await svc.pass(min(5));
    expect(repo.incidents[0].status).toBe('DIAGNOSING');
    await svc.pass(min(10));
    expect(repo.incidents[0]).toMatchObject({ status: 'RESOLVED', closedAt: min(10), greenStreak: 2 });
  });
});

describe('OpsLoopService — repairs', () => {
  it('mode on: repairs in listed order, re-probe after each; GREEN → REPAIRED and recorded in ops_actions', async () => {
    const probe = scripted('RED', 'RED', 'GREEN');
    const a = repairOf('rerun-job:hub-candle-fixup');
    const b = repairOf('reseed-levels');
    const { svc, repo } = build({ contracts: [contract({ repairs: [a.id, b.id], probe })], repairs: [a, b] });
    await svc.pass(T0);
    expect(a.run).toHaveBeenCalledTimes(1);
    expect(b.run).toHaveBeenCalledTimes(1);
    expect(repo.actions.map((x) => [x.repairId, x.outcome])).toEqual([['rerun-job:hub-candle-fixup', 'DONE'], ['reseed-levels', 'DONE']]);
    expect(repo.incidents[0]).toMatchObject({ status: 'REPAIRED', closedAt: T0 });
  });

  it('a repair may key its ops_actions row per target via detail.actionKey', async () => {
    const r: Repair = { id: 'reseed-levels', window: 'always', maxPerDay: 3, cooldownMin: 0, run: async () => ({ outcome: 'DONE', detail: { actionKey: 'reseed-levels:NIFTY' } }) };
    const { svc, repo } = build({ contracts: [contract({ repairs: [r.id], probe: scripted('RED', 'GREEN') })], repairs: [r] });
    await svc.pass(T0);
    expect(repo.actions[0].repairId).toBe('reseed-levels:NIFTY');
  });

  it('a SKIPPED repair (its guard) is recorded and not re-probed; still red → DIAGNOSING', async () => {
    const probe = scripted('RED', 'GREEN');
    const a = repairOf('rerun-job:billing-sweep', 'SKIPPED');
    const { svc, repo } = build({ contracts: [contract({ repairs: [a.id], probe })], repairs: [a], diagnoser: diagnoserOf('PENDING_AI') });
    await svc.pass(T0);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(repo.actions[0].outcome).toBe('SKIPPED');
    expect(repo.incidents[0].status).toBe('DIAGNOSING');
  });

  it('a throwing repair is FAILED, never stops the pass', async () => {
    const r: Repair = { id: 'x', window: 'always', maxPerDay: 1, cooldownMin: 0, run: async () => { throw new Error('boom'); } };
    const { svc, repo } = build({ contracts: [contract({ repairs: ['x'], probe: scripted('RED') })], repairs: [r] });
    const s = await svc.pass(T0);
    expect(s.errors).toEqual([]);
    expect(repo.actions[0]).toMatchObject({ outcome: 'FAILED', detail: { error: 'boom' } });
  });

  it('mode observe never calls repair.run', async () => {
    const a = repairOf('reseed-levels');
    const d = diagnoserOf({ cause: 'stale', confidence: 0.9, evidence: [], action: 'RUNTIME_REPAIR', repairId: 'reseed-levels' });
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ repairs: [a.id], probe: scripted('RED') })], repairs: [a], diagnoser: d });
    await svc.pass(T0);
    await svc.pass(min(5));
    expect(a.run).not.toHaveBeenCalled();
    expect(repo.actions).toHaveLength(0);
    expect(repo.incidents[0].status).toBe('OWNER_ACTION');
  });
});

describe('OpsLoopService — diagnosis', () => {
  it('PENDING_AI stays DIAGNOSING and is retried next pass', async () => {
    const d = diagnoserOf('PENDING_AI');
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: d });
    await svc.pass(T0);
    expect(repo.incidents[0]).toMatchObject({ status: 'DIAGNOSING', diagnosisStatus: 'PENDING_AI' });
    await svc.pass(min(5));
    expect(d.diagnose).toHaveBeenCalledTimes(2);
  });

  it('a throwing diagnoser counts as PENDING_AI', async () => {
    const d: OpsDiagnoser = { diagnose: async () => { throw new Error('vertex 503'); } };
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: d });
    const s = await svc.pass(T0);
    expect(s.errors).toEqual([]);
    expect(repo.incidents[0].diagnosisStatus).toBe('PENDING_AI');
  });

  it('CODE_FIX → status CODE_FIX with codeFix stored; not re-diagnosed', async () => {
    const d = diagnoserOf({ cause: 'bug', confidence: 0.8, evidence: ['e'], action: 'CODE_FIX', codeFix: { summary: 'fix it', files: ['a.ts'] } });
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: d });
    await svc.pass(T0);
    await svc.pass(min(5));
    expect(repo.incidents[0]).toMatchObject({ status: 'CODE_FIX', codeFix: { summary: 'fix it', files: ['a.ts'] }, diagnosisStatus: 'DONE' });
    expect(d.diagnose).toHaveBeenCalledTimes(1);
  });

  it('OWNER_ACTION → status OWNER_ACTION with the owner note', async () => {
    const d = diagnoserOf({ cause: 'margin', confidence: 0.9, evidence: [], action: 'OWNER_ACTION', ownerAction: 'free margin' });
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: d });
    await svc.pass(T0);
    expect(repo.incidents[0]).toMatchObject({ status: 'OWNER_ACTION', ownerNote: 'free margin' });
  });

  it('RUNTIME_REPAIR with an id not on the allowlist is refused → OWNER_ACTION, repair never run', async () => {
    const a = repairOf('reseed-levels');
    const d = diagnoserOf({ cause: 'x', confidence: 0.5, evidence: [], action: 'RUNTIME_REPAIR', repairId: 'restart-api' });
    const { svc, repo } = build({ contracts: [contract({ probe: scripted('RED') })], repairs: [a], diagnoser: d });
    await svc.pass(T0);
    expect(a.run).not.toHaveBeenCalled();
    expect(repo.incidents[0].status).toBe('OWNER_ACTION');
    expect(repo.incidents[0].ownerNote).toContain('not on the allowlist');
    expect(repo.actions[0]).toMatchObject({ repairId: 'restart-api', outcome: 'SKIPPED' });
  });

  it('RUNTIME_REPAIR on the allowlist (mode on) runs once; GREEN → REPAIRED', async () => {
    const a = repairOf('reconnect-telegram-reader');
    const d = diagnoserOf({ cause: 'reader dropped', confidence: 0.9, evidence: [], action: 'RUNTIME_REPAIR', repairId: a.id });
    const { svc, repo } = build({ contracts: [contract({ probe: scripted('RED', 'GREEN') })], repairs: [a], diagnoser: d });
    await svc.pass(T0);
    expect(a.run).toHaveBeenCalledTimes(1);
    expect(repo.incidents[0].status).toBe('REPAIRED');
  });

  it('RUNTIME_REPAIR that does not help → OWNER_ACTION, not run again next pass', async () => {
    const a = repairOf('reconnect-telegram-reader');
    const d = diagnoserOf({ cause: 'reader dropped', confidence: 0.9, evidence: [], action: 'RUNTIME_REPAIR', repairId: a.id });
    const { svc, repo } = build({ contracts: [contract({ probe: scripted('RED') })], repairs: [a], diagnoser: d });
    await svc.pass(T0);
    await svc.pass(min(5));
    expect(a.run).toHaveBeenCalledTimes(1);
    expect(repo.incidents[0].status).toBe('OWNER_ACTION');
  });
});

describe('OpsLoopService — mode, heartbeat, cadence', () => {
  it('mode off: no pass, no probe, no heartbeat', async () => {
    const probe = scripted('RED');
    const { svc, repo } = build({ mode: 'off', contracts: [contract({ probe })] });
    const s = await svc.pass(T0);
    await svc.tick();
    expect(s.ran).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    expect(repo.beat).not.toHaveBeenCalled();
  });

  it('writes the heartbeat, prunes and asks for the digest every pass', async () => {
    const { svc, repo, notify } = build({ mode: 'observe', contracts: [contract()] });
    await svc.pass(T0);
    await svc.pass(min(5));
    expect(repo.beats).toEqual([{ passCount: 1, lastError: undefined }, { passCount: 2, lastError: undefined }]);
    expect(repo.pruneChecks).toHaveBeenCalledTimes(2);
    expect(notify.digest).toHaveBeenCalledTimes(2);
  });

  it('a pass is due every 5 min while a venue is open, every 30 min otherwise', async () => {
    const { svc } = build({ mode: 'observe', contracts: [] });
    expect(svc.isDue(T0)).toBe(true);
    await svc.pass(T0); // Mon 11:00 IST — NSE open
    expect(svc.isDue(min(4))).toBe(false);
    expect(svc.isDue(min(5))).toBe(true);
    const sun = new Date('2026-11-29T05:30:00.000Z'); // Sunday 11:00 IST — all closed
    await svc.pass(sun);
    expect(svc.isDue(new Date(sun.getTime() + 10 * 60_000))).toBe(false);
    expect(svc.isDue(new Date(sun.getTime() + 30 * 60_000))).toBe(true);
  });
});

describe('OpsNotifyService wiring with the loop', () => {
  it('digest is sent once per slot even with two passes in the slot', async () => {
    const repo = fakeRepo();
    const notify = new OpsNotifyService(repo as never);
    const svc = new OpsLoopService(repo as never, notify, {} as never, 'observe', [contract()], [], undefined);
    const at0815 = new Date('2026-11-30T02:45:00.000Z'); // 08:15 IST
    await svc.pass(at0815);
    await svc.pass(new Date(at0815.getTime() + 30 * 60_000));
    const digests = (sendOpsAlert as jest.Mock).mock.calls.filter(([k]) => String(k).startsWith('ops-manager:digest:'));
    expect(digests).toHaveLength(1);
    expect(digests[0][0]).toBe('ops-manager:digest:2026-11-30-0815');
  });
});
