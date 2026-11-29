// Not `virtual`: window.ts exists now, and a virtual mock of a real path is keyed differently from the import's
// resolved path, so it silently stopped applying when another suite had resolved window.ts first in the same worker.
jest.mock('../contracts/window', () => ({ windowOpen: jest.fn(() => true) }));
jest.mock('../../../common/utils/ops-alert', () => ({ sendOpsAlert: jest.fn(async () => true) }));

import { windowOpen } from '../contracts/window';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import type { Diagnosis, HealthContract, OpsAction, OpsDiagnoser, OpsIncident, OpsMode, ProbeResult, Repair } from '../domain/ops.types';
import { OPEN_INCIDENT_STATUSES } from '../domain/ops.types';
import * as loop from './ops-loop.service';
import { OpsLoopService } from './ops-loop.service';
import { OpsNotifyService } from './ops-notify.service';

const T0 = new Date('2026-11-30T05:30:00.000Z'); // Mon 11:00 IST
const min = (n: number) => new Date(T0.getTime() + n * 60_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** In-memory OpsRepository with the Task 1 semantics (openIncident returns the existing open row unchanged). */
function fakeRepo() {
  const incidents: OpsIncident[] = [];
  const actions: OpsAction[] = [];
  const checks: any[] = [];
  const beats: Array<{ passCount: number; lastError?: string }> = [];
  let seq = 0;
  const isOpen = (i: OpsIncident) => OPEN_INCIDENT_STATUSES.includes(i.status);
  return {
    incidents,
    actions,
    checks,
    beats,
    recordCheck: jest.fn(async (c: any) => void checks.push(c)),
    findOpenIncident: jest.fn(async (id: string) => {
      const r = incidents.find((i) => i.contractId === id && isOpen(i));
      return r ? { ...r } : null;
    }),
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
    updateIncidentIfStatus: jest.fn(async (id: string, status: any, patch: any) => {
      const row = incidents.find((i) => i.id === id);
      const want = Array.isArray(status) ? status : [status];
      if (!row || !want.includes(row.status)) return false;
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) (row as any)[k] = v;
      return true;
    }),
    listClosedSince: jest.fn(async () => []),
    recordAction: jest.fn(async (a: any) => {
      const row = { id: `act-${++seq}`, ...a };
      actions.push(row);
      return row;
    }),
    actionsToday: jest.fn(async (key: string) => actions.filter((a) => a.repairId === key && a.outcome !== 'SKIPPED').length),
    lastAction: jest.fn(async () => null),
    beat: jest.fn(async (passCount: number, lastError?: string) => void beats.push({ passCount, lastError })),
    pruneChecks: jest.fn(async () => 0),
  };
}

function contract(over: Partial<HealthContract> = {}): HealthContract {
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

function notifyMock() {
  return { pageBatch: jest.fn(async () => true), digest: jest.fn(async () => false), alertConfigured: jest.fn(() => true) };
}

function build(opts: { mode?: OpsMode; contracts: HealthContract[]; repairs?: Repair[]; diagnoser?: OpsDiagnoser; repo?: ReturnType<typeof fakeRepo> }) {
  const repo = opts.repo ?? fakeRepo();
  const notify = notifyMock();
  const svc = new OpsLoopService(repo as never, notify as never, {} as never, opts.mode ?? 'on', opts.contracts, opts.repairs ?? [], opts.diagnoser);
  svc.probeTimeoutMs = 50;
  return { svc, repo, notify };
}

/** A pass plus any fire-and-forget diagnosis it started. */
async function run(svc: OpsLoopService, at: Date) {
  const s = await svc.pass(at);
  await (svc as any).whenIdle?.();
  return s;
}

const repairOf = (id: string, outcome: 'DONE' | 'SKIPPED' | 'FAILED' = 'DONE', maxPerDay = 2): Repair & { run: jest.Mock } => ({
  id, window: 'always', maxPerDay, cooldownMin: 0, run: jest.fn(async () => ({ outcome, detail: { via: id, ...(outcome === 'SKIPPED' ? { reason: 'outside window' } : {}) } })),
});

const diagnoserOf = (d: Diagnosis | 'PENDING_AI'): OpsDiagnoser & { diagnose: jest.Mock } => ({ diagnose: jest.fn(async () => d) });
const aiRepair = (repairId: string): Diagnosis => ({ cause: 'reader dropped', confidence: 0.9, evidence: [], action: 'RUNTIME_REPAIR', repairId });

beforeEach(() => {
  (windowOpen as jest.Mock).mockReset().mockReturnValue(true);
  (sendOpsAlert as jest.Mock).mockClear();
});

describe('Review Focus 1: market closed', () => {
  it('a contract whose window is not open is SKIPPED, never probed, and opens no incident', async () => {
    (windowOpen as jest.Mock).mockReturnValue(false);
    const probe = scripted('RED');
    const { svc, repo } = build({ contracts: [contract({ probe })] });
    const s = await run(svc, T0);
    expect(s.results[0].status).toBe('SKIPPED');
    expect(probe).not.toHaveBeenCalled();
    expect(repo.openIncident).not.toHaveBeenCalled();
    expect(repo.checks[0]).toMatchObject({ contractId: 'c1', status: 'SKIPPED' });
  });
});

describe('Review Focus 2: probe throws / DB slow', () => {
  it('a throwing probe is PROBE_ERROR (red: opens an incident), never green', async () => {
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('THROW') })] });
    const s = await run(svc, T0);
    expect(s.results[0].status).toBe('PROBE_ERROR');
    expect(repo.incidents).toHaveLength(1);
    expect(repo.checks[0].numbers).toEqual({ error: 'db down' });
  });

  it('a hung probe times out as PROBE_ERROR and does not block the other probes', async () => {
    const { svc } = build({ mode: 'observe', contracts: [contract({ id: 'slow', probe: scripted('HANG') }), contract({ id: 'fast', probe: scripted('GREEN') })] });
    const s = await run(svc, T0);
    expect(s.results.find((r) => r.contractId === 'slow')!.status).toBe('PROBE_ERROR');
    expect(s.results.find((r) => r.contractId === 'fast')!.status).toBe('GREEN');
  });

  it('I1: a probe still running from an earlier pass is PROBE_ERROR "still running" and is not started again', async () => {
    const probe = scripted('HANG');
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe })] });
    await run(svc, T0);
    await run(svc, min(5));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(repo.checks[1]).toMatchObject({ status: 'PROBE_ERROR' });
    expect(repo.checks[1].note).toContain('still running');
  });
});

describe('Review Focus 3: flapping and pages', () => {
  it('red/green/red keeps ONE incident and pages once inside realertMin', async () => {
    const c = contract({ severity: 'TRADING', realertMin: 30, probe: scripted('RED', 'GREEN', 'RED') });
    const { svc, repo, notify } = build({ mode: 'observe', contracts: [c] });
    for (const m of [0, 5, 10]) await run(svc, min(m));
    expect(repo.incidents).toHaveLength(1);
    expect(repo.incidents[0]).toMatchObject({ greenStreak: 0, lastRedAt: min(10) });
    expect(notify.pageBatch).toHaveBeenCalledTimes(1);
  });

  it('pages again once realertMin has passed while still red', async () => {
    const c = contract({ severity: 'TRADING', realertMin: 30, probe: scripted('RED') });
    const { svc, notify, repo } = build({ mode: 'observe', contracts: [c] });
    for (const m of [0, 25, 31]) await run(svc, min(m));
    expect(notify.pageBatch).toHaveBeenCalledTimes(2);
    expect(repo.incidents[0].lastPagedAt).toEqual(min(31));
  });

  it('a new incident right after a resolved one inherits the last page time', async () => {
    const c = contract({ severity: 'TRADING', realertMin: 30, probe: scripted('RED', 'GREEN', 'GREEN', 'RED') });
    const { svc, repo, notify } = build({ mode: 'observe', contracts: [c] });
    for (const m of [0, 5, 10, 15]) await run(svc, min(m));
    expect(repo.incidents).toHaveLength(2);
    expect(repo.incidents[0].status).toBe('RESOLVED');
    expect(notify.pageBatch).toHaveBeenCalledTimes(1);
  });

  it('a DATA contract never pages at once', async () => {
    const { svc, notify } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })] });
    await run(svc, T0);
    expect(notify.pageBatch).not.toHaveBeenCalled();
  });

  it('two green passes close the incident as RESOLVED', async () => {
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED', 'GREEN', 'GREEN') })] });
    await run(svc, T0);
    await run(svc, min(5));
    expect(repo.incidents[0].status).toBe('DIAGNOSING');
    await run(svc, min(10));
    expect(repo.incidents[0]).toMatchObject({ status: 'RESOLVED', closedAt: min(10), greenStreak: 2 });
  });

  it('M5: TRADING pages in one pass go out as ONE batched message', async () => {
    const a = contract({ id: 'a', severity: 'TRADING', realertMin: 30, probe: scripted('RED') });
    const b = contract({ id: 'b', severity: 'TRADING', realertMin: 30, probe: scripted('RED') });
    const { svc, notify, repo } = build({ mode: 'observe', contracts: [a, b] });
    await run(svc, T0);
    expect(notify.pageBatch).toHaveBeenCalledTimes(1);
    expect((notify.pageBatch.mock.calls[0] as any[])[0].map((x: any) => x.incident.contractId)).toEqual(['a', 'b']);
    expect(repo.incidents.every((i) => i.lastPagedAt?.getTime() === T0.getTime())).toBe(true);
  });

  it('I2: a failed page does not stamp lastPagedAt; the next pass retries', async () => {
    const c = contract({ severity: 'TRADING', realertMin: 30, probe: scripted('RED') });
    const { svc, notify, repo } = build({ mode: 'observe', contracts: [c] });
    notify.pageBatch.mockResolvedValueOnce(false);
    await run(svc, T0);
    expect(repo.incidents[0].lastPagedAt).toBeNull();
    await run(svc, min(5));
    expect(notify.pageBatch).toHaveBeenCalledTimes(2);
    expect(repo.incidents[0].lastPagedAt).toEqual(min(5));
  });

  it('I2: Telegram unconfigured → stamped anyway (nothing can succeed; no retry every pass)', async () => {
    const c = contract({ severity: 'TRADING', realertMin: 30, probe: scripted('RED') });
    const { svc, notify, repo } = build({ mode: 'observe', contracts: [c] });
    notify.pageBatch.mockResolvedValue(false);
    notify.alertConfigured.mockReturnValue(false);
    await run(svc, T0);
    expect(repo.incidents[0].lastPagedAt).toEqual(T0);
  });

  it('pages BEFORE any repair runs (mode on)', async () => {
    const c = contract({ severity: 'TRADING', realertMin: 30, repairs: ['r'], probe: scripted('RED') });
    let pagedFirst: boolean | null = null;
    const r = repairOf('r');
    const { svc, notify } = build({ contracts: [c], repairs: [r] });
    r.run.mockImplementation(async () => {
      pagedFirst = notify.pageBatch.mock.calls.length === 1;
      return { outcome: 'FAILED', detail: {} };
    });
    await run(svc, T0);
    expect(pagedFirst).toBe(true);
  });
});

describe('C1: two phases, heartbeat after phase 1, diagnosis off the pass', () => {
  it('every contract is checked and the heartbeat written before any repair runs', async () => {
    const r = repairOf('r');
    const a = contract({ id: 'a', repairs: ['r'], probe: scripted('RED') });
    const b = contract({ id: 'b', probe: scripted('GREEN') });
    const { svc, repo } = build({ contracts: [a, b], repairs: [r] });
    let seen: { checks: number; beats: number } | null = null;
    r.run.mockImplementation(async () => {
      seen = { checks: repo.checks.length, beats: repo.beats.length };
      return { outcome: 'FAILED', detail: {} };
    });
    await run(svc, T0);
    expect(seen).toEqual({ checks: 2, beats: 1 });
  });

  it('a slow diagnosis does not hold the pass', async () => {
    const d = deferred<Diagnosis | 'PENDING_AI'>();
    const diag = { diagnose: jest.fn(() => d.promise) };
    const { svc } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: diag });
    const raced = await Promise.race([svc.pass(T0).then(() => 'done'), sleep(500).then(() => 'hung')]);
    expect(raced).toBe('done');
    d.resolve('PENDING_AI');
  });

  it('never two diagnoses in flight for one incident; the result is applied when it lands', async () => {
    const d = deferred<Diagnosis | 'PENDING_AI'>();
    const diag = { diagnose: jest.fn(() => d.promise) };
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: diag });
    await svc.pass(T0);
    await svc.pass(min(5));
    expect(diag.diagnose).toHaveBeenCalledTimes(1);
    d.resolve({ cause: 'bug', confidence: 0.8, evidence: [], action: 'CODE_FIX', codeFix: { summary: 's', files: [] } });
    await (svc as any).whenIdle?.();
    expect(repo.incidents[0].status).toBe('CODE_FIX');
  });

  it('a diagnosis that lands after the incident closed is dropped (incident re-read first)', async () => {
    const d = deferred<Diagnosis | 'PENDING_AI'>();
    const diag = { diagnose: jest.fn(() => d.promise) };
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED', 'GREEN', 'GREEN') })], diagnoser: diag });
    for (const m of [0, 5, 10]) await svc.pass(min(m));
    expect(repo.incidents[0].status).toBe('RESOLVED');
    d.resolve({ cause: 'bug', confidence: 0.8, evidence: [], action: 'CODE_FIX', codeFix: { summary: 's', files: [] } });
    await (svc as any).whenIdle?.();
    expect(repo.incidents[0].status).toBe('RESOLVED');
  });

  it('the in-loop guard time per repair is 120 s', () => {
    expect(loop.REPAIR_TIMEOUT_MS).toBe(120_000);
  });
});

describe('repairs', () => {
  it('mode on: listed repairs in order, re-probe after each; GREEN → REPAIRED, recorded in ops_actions', async () => {
    const a = repairOf('rerun-job:hub-candle-fixup');
    const b = repairOf('reseed-levels');
    const { svc, repo } = build({ contracts: [contract({ repairs: [a.id, b.id], probe: scripted('RED', 'RED', 'GREEN') })], repairs: [a, b] });
    await run(svc, T0);
    expect(repo.actions.map((x) => [x.repairId, x.outcome])).toEqual([['rerun-job:hub-candle-fixup', 'DONE'], ['reseed-levels', 'DONE']]);
    expect(repo.incidents[0].status).toBe('REPAIRED');
  });

  it('I4: ops_actions `at` and the re-probe use a fresh clock, not the pass start', async () => {
    const probe = scripted('RED', 'GREEN');
    const a = repairOf('r');
    const { svc, repo } = build({ contracts: [contract({ repairs: ['r'], probe })], repairs: [a] });
    const past = new Date(Date.now() - 3_600_000);
    await run(svc, past);
    expect(repo.actions[0].at.getTime()).toBeGreaterThan(past.getTime() + 1_000);
    expect((probe.mock.calls[1] as any[])[0].now.getTime()).toBeGreaterThan(past.getTime() + 1_000);
  });

  it('a repair may key its ops_actions row per target via detail.actionKey', async () => {
    const r: Repair = { id: 'reseed-levels', window: 'always', maxPerDay: 3, cooldownMin: 0, run: async () => ({ outcome: 'DONE', detail: { actionKey: 'reseed-levels:NIFTY' } }) };
    const { svc, repo } = build({ contracts: [contract({ repairs: [r.id], probe: scripted('RED', 'GREEN') })], repairs: [r] });
    await run(svc, T0);
    expect(repo.actions[0].repairId).toBe('reseed-levels:NIFTY');
  });

  it('I3: a guard-SKIPPED listed repair is not re-probed and is retried on later passes while the incident is open', async () => {
    const probe = scripted('RED');
    const a = repairOf('rerun-job:billing-sweep', 'SKIPPED');
    const { svc, repo } = build({ contracts: [contract({ repairs: [a.id], probe })], repairs: [a], diagnoser: diagnoserOf('PENDING_AI') });
    await run(svc, T0);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(repo.incidents[0].status).toBe('DIAGNOSING');
    a.run.mockResolvedValue({ outcome: 'FAILED', detail: {} });
    await run(svc, min(5));
    await run(svc, min(10));
    expect(a.run).toHaveBeenCalledTimes(2); // retried once it was skipped; not again after it really ran
  });

  it('I1: a repair still running from earlier is SKIPPED "still running", not started twice', async () => {
    const r = repairOf('shared');
    r.run.mockImplementation(() => new Promise(() => undefined));
    const a = contract({ id: 'a', repairs: ['shared'], probe: scripted('RED') });
    const b = contract({ id: 'b', repairs: ['shared'], probe: scripted('RED') });
    const { svc, repo } = build({ contracts: [a, b], repairs: [r] });
    svc.repairTimeoutMs = 30;
    await run(svc, T0);
    expect(r.run).toHaveBeenCalledTimes(1);
    const skipped = repo.actions.find((x) => x.outcome === 'SKIPPED')!;
    expect(String(skipped.detail.reason)).toContain('still running');
  });

  it('a throwing repair is FAILED, never stops the pass', async () => {
    const r: Repair = { id: 'x', window: 'always', maxPerDay: 1, cooldownMin: 0, run: async () => { throw new Error('boom'); } };
    const { svc, repo } = build({ contracts: [contract({ repairs: ['x'], probe: scripted('RED') })], repairs: [r] });
    const s = await run(svc, T0);
    expect(s.errors).toEqual([]);
    expect(repo.actions[0]).toMatchObject({ outcome: 'FAILED', detail: { error: 'boom' } });
  });

  it('mode observe never calls repair.run', async () => {
    const a = repairOf('reseed-levels');
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ repairs: [a.id], probe: scripted('RED') })], repairs: [a], diagnoser: diagnoserOf(aiRepair('reseed-levels')) });
    await run(svc, T0);
    await run(svc, min(5));
    expect(a.run).not.toHaveBeenCalled();
    expect(repo.actions).toHaveLength(0);
    expect(repo.incidents[0].status).toBe('OWNER_ACTION');
  });
});

describe('diagnosis', () => {
  it('PENDING_AI stays DIAGNOSING and is retried next pass', async () => {
    const d = diagnoserOf('PENDING_AI');
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: d });
    await run(svc, T0);
    expect(repo.incidents[0]).toMatchObject({ status: 'DIAGNOSING', diagnosisStatus: 'PENDING_AI' });
    await run(svc, min(5));
    expect(d.diagnose).toHaveBeenCalledTimes(2);
  });

  it('a throwing diagnoser counts as PENDING_AI', async () => {
    const d: OpsDiagnoser = { diagnose: async () => { throw new Error('vertex 503'); } };
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: d });
    const s = await run(svc, T0);
    expect(s.errors).toEqual([]);
    expect(repo.incidents[0].diagnosisStatus).toBe('PENDING_AI');
  });

  it('CODE_FIX → status CODE_FIX with codeFix stored; not re-diagnosed', async () => {
    const d = diagnoserOf({ cause: 'bug', confidence: 0.8, evidence: ['e'], action: 'CODE_FIX', codeFix: { summary: 'fix it', files: ['a.ts'] } });
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: d });
    await run(svc, T0);
    await run(svc, min(5));
    expect(repo.incidents[0]).toMatchObject({ status: 'CODE_FIX', codeFix: { summary: 'fix it', files: ['a.ts'] }, diagnosisStatus: 'DONE' });
    expect(d.diagnose).toHaveBeenCalledTimes(1);
  });

  it('OWNER_ACTION → status OWNER_ACTION with the owner note', async () => {
    const d = diagnoserOf({ cause: 'margin', confidence: 0.9, evidence: [], action: 'OWNER_ACTION', ownerAction: 'free margin' });
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: d });
    await run(svc, T0);
    expect(repo.incidents[0]).toMatchObject({ status: 'OWNER_ACTION', ownerNote: 'free margin' });
  });

  it('NO_ACTION → stays DIAGNOSING with the diagnosis stored, not re-diagnosed, closes on two greens', async () => {
    const d = diagnoserOf({ cause: 'transient', confidence: 0.6, evidence: [], action: 'NO_ACTION', reason: 'blip' });
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED', 'RED', 'GREEN', 'GREEN') })], diagnoser: d });
    for (const m of [0, 5]) await run(svc, min(m));
    expect(repo.incidents[0]).toMatchObject({ status: 'DIAGNOSING', diagnosisStatus: 'DONE', diagnosis: { action: 'NO_ACTION' } });
    expect(d.diagnose).toHaveBeenCalledTimes(1);
    for (const m of [10, 15]) await run(svc, min(m));
    expect(repo.incidents[0].status).toBe('RESOLVED');
  });

  it('RUNTIME_REPAIR with an id not on the allowlist is refused → OWNER_ACTION, repair never run', async () => {
    const a = repairOf('reseed-levels');
    const { svc, repo } = build({ contracts: [contract({ probe: scripted('RED') })], repairs: [a], diagnoser: diagnoserOf(aiRepair('restart-api')) });
    await run(svc, T0);
    await run(svc, min(5));
    expect(a.run).not.toHaveBeenCalled();
    expect(repo.incidents[0].status).toBe('OWNER_ACTION');
    expect(repo.incidents[0].ownerNote).toContain('not on the allowlist');
    expect(repo.actions[0]).toMatchObject({ repairId: 'restart-api', outcome: 'SKIPPED' });
  });

  it('RUNTIME_REPAIR on the allowlist (mode on) runs once; GREEN → REPAIRED', async () => {
    const a = repairOf('reconnect-telegram-reader');
    const { svc, repo } = build({ contracts: [contract({ probe: scripted('RED', 'RED', 'GREEN') })], repairs: [a], diagnoser: diagnoserOf(aiRepair(a.id)) });
    await run(svc, T0);
    await run(svc, min(5));
    expect(a.run).toHaveBeenCalledTimes(1);
    expect(repo.incidents[0].status).toBe('REPAIRED');
  });

  it('RUNTIME_REPAIR that ran and did not help → OWNER_ACTION, not run again', async () => {
    const a = repairOf('reconnect-telegram-reader');
    const { svc, repo } = build({ contracts: [contract({ probe: scripted('RED') })], repairs: [a], diagnoser: diagnoserOf(aiRepair(a.id)) });
    for (const m of [0, 5, 10]) await run(svc, min(m));
    expect(a.run).toHaveBeenCalledTimes(1);
    expect(repo.incidents[0].status).toBe('OWNER_ACTION');
  });

  it('I3: an AI repair SKIPPED by its guard stays pending (DIAGNOSING) and is retried; limit spent → OWNER_ACTION', async () => {
    const a = repairOf('reconnect-telegram-reader', 'SKIPPED', 1);
    const repo = fakeRepo();
    const { svc } = build({ repo, contracts: [contract({ probe: scripted('RED') })], repairs: [a], diagnoser: diagnoserOf(aiRepair(a.id)) });
    await run(svc, T0); // diagnosis lands → repair pending
    await run(svc, min(5)); // skipped by guard
    expect(repo.incidents[0].status).toBe('DIAGNOSING');
    await run(svc, min(10)); // retried
    expect(a.run).toHaveBeenCalledTimes(2);
    expect(repo.incidents[0].status).toBe('DIAGNOSING');
    // another incident spent today's limit for this repair
    repo.actions.push({ id: 'x', incidentId: 'other', repairId: a.id, at: min(11), outcome: 'DONE', detail: {} });
    await run(svc, min(15));
    expect(repo.incidents[0].status).toBe('OWNER_ACTION');
    expect(repo.incidents[0].ownerNote).toContain('limit');
  });

  it('M3: red again < 30 min after a resolve opens a NEW incident that reuses a < 6 h diagnosis (no AI call)', async () => {
    const repo = fakeRepo();
    const prev: OpsIncident = {
      id: 'old', contractId: 'c1', severity: 'DATA', status: 'RESOLVED', openedAt: min(-60), closedAt: min(-10), lastRedAt: min(-20), lastPagedAt: null,
      greenStreak: 2, numbers: {}, diagnosis: { cause: 'bug', confidence: 0.8, evidence: [], action: 'CODE_FIX', codeFix: { summary: 's', files: ['f.ts'] } },
      diagnosisStatus: 'DONE', codeFix: { summary: 's', files: ['f.ts'] }, prUrl: null, prState: null, ownerNote: null,
    };
    repo.incidents.push(prev);
    const d = diagnoserOf('PENDING_AI');
    const { svc } = build({ repo, mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: d });
    await run(svc, T0);
    expect(repo.incidents).toHaveLength(2);
    expect(repo.incidents[0].status).toBe('RESOLVED');
    expect(repo.incidents[1]).toMatchObject({ status: 'CODE_FIX', diagnosisStatus: 'DONE', codeFix: { summary: 's', files: ['f.ts'] } });
    expect(d.diagnose).not.toHaveBeenCalled();
  });

  it('M3: a resolve older than 30 min gets a fresh diagnosis', async () => {
    const repo = fakeRepo();
    repo.incidents.push({
      id: 'old', contractId: 'c1', severity: 'DATA', status: 'RESOLVED', openedAt: min(-120), closedAt: min(-40), lastRedAt: min(-50), lastPagedAt: null,
      greenStreak: 2, numbers: {}, diagnosis: { cause: 'bug', confidence: 0.8, evidence: [], action: 'CODE_FIX' }, diagnosisStatus: 'DONE',
      codeFix: null, prUrl: null, prState: null, ownerNote: null,
    });
    const d = diagnoserOf('PENDING_AI');
    const { svc } = build({ repo, mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: d });
    await run(svc, T0);
    expect(d.diagnose).toHaveBeenCalledTimes(1);
  });
});

describe('review round 2', () => {
  const pendingIncident = (over: Partial<OpsIncident> = {}): OpsIncident => ({
    id: 'pend', contractId: 'c1', severity: 'DATA', status: 'DIAGNOSING', openedAt: min(-30), closedAt: null, lastRedAt: min(-5), lastPagedAt: null,
    greenStreak: 0, numbers: {}, diagnosis: aiRepair('r'), diagnosisStatus: 'REPAIR_PENDING', codeFix: null, prUrl: null, prState: null, ownerNote: null,
    ...over,
  });

  it('I1: phase 2 re-reads the incident; one moved meanwhile (e.g. to CODE_FIX) is left alone', async () => {
    const repo = fakeRepo();
    const moveB = repairOf('ra');
    moveB.run.mockImplementation(async () => {
      const b = repo.incidents.find((i) => i.contractId === 'b')!;
      b.status = 'CODE_FIX';
      return { outcome: 'FAILED', detail: {} };
    });
    const d = diagnoserOf('PENDING_AI');
    const a = contract({ id: 'a', repairs: ['ra'], probe: scripted('RED') });
    const b = contract({ id: 'b', probe: scripted('RED') });
    const { svc } = build({ repo, contracts: [a, b], repairs: [moveB], diagnoser: d });
    await run(svc, T0);
    expect(repo.incidents.find((i) => i.contractId === 'b')!.status).toBe('CODE_FIX');
    expect(d.diagnose.mock.calls.map((x: any[]) => x[0].contractId)).toEqual(['a']);
  });

  it('I2: a REPAIR_PENDING incident in mode observe is left alone (repair.run never called)', async () => {
    const repo = fakeRepo();
    repo.incidents.push(pendingIncident());
    const r = repairOf('r');
    const { svc } = build({ repo, mode: 'observe', contracts: [contract({ probe: scripted('RED') })], repairs: [r], diagnoser: diagnoserOf('PENDING_AI') });
    await run(svc, T0);
    expect(r.run).not.toHaveBeenCalled();
    expect(repo.incidents[0]).toMatchObject({ status: 'DIAGNOSING', diagnosisStatus: 'REPAIR_PENDING' });
  });

  it('M1: a landed diagnosis is written compare-and-set: lost if the row left DIAGNOSING after the re-read', async () => {
    const dd = deferred<Diagnosis | 'PENDING_AI'>();
    const repo = fakeRepo();
    const { svc } = build({ repo, mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: { diagnose: jest.fn(() => dd.promise) } });
    await svc.pass(T0);
    const stale = { ...repo.incidents[0] };
    repo.incidents[0].status = 'CODE_FIX'; // e.g. the code-fix queue moved it
    repo.findOpenIncident.mockResolvedValueOnce(stale); // the re-read raced the move
    dd.resolve({ cause: 'x', confidence: 0.5, evidence: [], action: 'OWNER_ACTION', ownerAction: 'do y' });
    await (svc as any).whenIdle();
    expect(repo.incidents[0].status).toBe('CODE_FIX');
    expect(repo.updateIncidentIfStatus).toHaveBeenCalled();
  });

  it('M2: a diagnosis that overruns the loop timeout is dropped: in-flight cleared, PENDING_AI, retried next pass', async () => {
    expect(loop.DIAGNOSIS_TIMEOUT_MS).toBe(330_000);
    const diag = { diagnose: jest.fn(() => new Promise<Diagnosis>(() => undefined)) };
    const { svc, repo } = build({ mode: 'observe', contracts: [contract({ probe: scripted('RED') })], diagnoser: diag });
    (svc as any).diagnosisTimeoutMs = 30;
    await run(svc, T0);
    expect(repo.incidents[0].diagnosisStatus).toBe('PENDING_AI');
    await run(svc, min(5));
    expect(diag.diagnose).toHaveBeenCalledTimes(2);
  });

  it('M3: the post-repair re-probe is not blocked by a hung phase-1 probe', async () => {
    const probe = scripted('HANG', 'GREEN');
    const r = repairOf('r');
    const { svc, repo } = build({ contracts: [contract({ repairs: ['r'], probe })], repairs: [r] });
    await run(svc, T0);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(repo.incidents[0].status).toBe('REPAIRED');
  });

  it('M4: after a failed page the next pass retries once with the retry key (past sendOpsAlert cooldown)', async () => {
    const c = contract({ severity: 'TRADING', realertMin: 30, probe: scripted('RED') });
    const { svc, notify } = build({ mode: 'observe', contracts: [c] });
    notify.pageBatch.mockResolvedValueOnce(false);
    await run(svc, T0);
    await run(svc, min(5));
    expect((notify.pageBatch.mock.calls[0] as any[])[1]).toBeFalsy();
    expect((notify.pageBatch.mock.calls[1] as any[])[1]).toEqual({ retry: true });
  });

  it('M5: per-incident memory is pruned once the incident has not been seen in phase 1 for 24 h', async () => {
    const r = repairOf('r', 'FAILED');
    const repo = fakeRepo();
    const { svc } = build({ repo, contracts: [contract({ repairs: ['r'], probe: scripted('RED') })], repairs: [r], diagnoser: diagnoserOf('PENDING_AI') });
    await run(svc, T0);
    const id = repo.incidents[0].id;
    expect((svc as any).ranRepairs.has(id)).toBe(true);
    (windowOpen as jest.Mock).mockReturnValue(false); // contract out of window: incident not seen
    await run(svc, min(23 * 60));
    expect((svc as any).ranRepairs.has(id)).toBe(true);
    await run(svc, min(24 * 60 + 1));
    expect((svc as any).ranRepairs.has(id)).toBe(false);
  });
});

describe('review round 2 follow-up', () => {
  it('(a) a repair answering detail.pending=true is not re-probed, not diagnosed this pass, and is tried again next pass', async () => {
    const probe = scripted('RED', 'RED', 'GREEN');
    const r = repairOf('rerun-job:hub-candle-fixup');
    r.run.mockResolvedValueOnce({ outcome: 'DONE', detail: { pending: true } });
    const d = diagnoserOf('PENDING_AI');
    const { svc, repo } = build({ contracts: [contract({ repairs: [r.id], probe })], repairs: [r], diagnoser: d });
    await run(svc, T0);
    expect(probe).toHaveBeenCalledTimes(1); // phase-1 probe only
    expect(d.diagnose).not.toHaveBeenCalled();
    expect(repo.incidents[0].status).toBe('OPEN');
    await run(svc, min(5)); // phase-1 probe (RED), repair again → DONE, re-probe GREEN
    expect(r.run).toHaveBeenCalledTimes(2);
    expect(repo.incidents[0].status).toBe('REPAIRED');
  });

  it('(b) the loop timeout records FAILED under repair.keyOf(ctx) when the repair has one', async () => {
    const r: any = { id: 'reseed-levels', window: 'always', maxPerDay: 3, cooldownMin: 0, run: () => new Promise(() => undefined), keyOf: (ctx: any) => `reseed-levels:${ctx.contractId}` };
    const { svc, repo } = build({ contracts: [contract({ id: 'NIFTY', repairs: [r.id], probe: scripted('RED') })], repairs: [r] });
    svc.repairTimeoutMs = 30;
    await run(svc, T0);
    expect(repo.actions[0]).toMatchObject({ repairId: 'reseed-levels:NIFTY', outcome: 'FAILED' });
  });

  it('(b) without keyOf the timeout row is keyed by repair.id', async () => {
    const r: Repair = { id: 'reseed-levels', window: 'always', maxPerDay: 3, cooldownMin: 0, run: () => new Promise(() => undefined) };
    const { svc, repo } = build({ contracts: [contract({ repairs: [r.id], probe: scripted('RED') })], repairs: [r] });
    svc.repairTimeoutMs = 30;
    await run(svc, T0);
    expect(repo.actions[0]).toMatchObject({ repairId: 'reseed-levels', outcome: 'FAILED' });
  });
});

describe('mode, heartbeat, cadence, robustness', () => {
  it('mode off: no pass, no probe, no heartbeat', async () => {
    const probe = scripted('RED');
    const { svc, repo } = build({ mode: 'off', contracts: [contract({ probe })] });
    const s = await run(svc, T0);
    await svc.tick();
    expect(s.ran).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    expect(repo.beat).not.toHaveBeenCalled();
  });

  it('re-entrancy: two concurrent pass() calls → only one runs', async () => {
    const probe = scripted('GREEN');
    const { svc } = build({ mode: 'observe', contracts: [contract({ probe })] });
    const [a, b] = await Promise.all([svc.pass(T0), svc.pass(T0)]);
    expect([a.ran, b.ran].filter(Boolean)).toHaveLength(1);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('a throwing updateIncident for one contract does not stop the next; heartbeat carries lastError', async () => {
    const repo = fakeRepo();
    const a = contract({ id: 'a', probe: scripted('RED') });
    const b = contract({ id: 'b', probe: scripted('RED') });
    const { svc } = build({ repo, mode: 'observe', contracts: [a, b] });
    const real = repo.updateIncident.getMockImplementation()!;
    repo.updateIncident.mockImplementation(async (id: string, patch: any) => {
      const row = repo.incidents.find((i) => i.id === id)!;
      if (row.contractId === 'a') throw new Error('db hiccup');
      return real(id, patch);
    });
    repo.openIncident.mockImplementationOnce(async () => { throw new Error('db hiccup'); });
    const s = await run(svc, T0);
    expect(s.errors.join()).toContain('a: db hiccup');
    expect(repo.incidents.find((i) => i.contractId === 'b')).toBeDefined();
    expect(repo.beats[0].lastError).toContain('a: db hiccup');
  });

  it('writes the heartbeat, prunes and asks for the digest every pass', async () => {
    const { svc, repo, notify } = build({ mode: 'observe', contracts: [contract()] });
    await run(svc, T0);
    await run(svc, min(5));
    expect(repo.beats).toEqual([{ passCount: 1, lastError: undefined }, { passCount: 2, lastError: undefined }]);
    expect(repo.pruneChecks).toHaveBeenCalledTimes(2);
    expect(notify.digest).toHaveBeenCalledTimes(2);
  });

  it('a pass is due every 5 min while a venue is open, every 30 min otherwise', async () => {
    const { svc } = build({ mode: 'observe', contracts: [] });
    expect(svc.isDue(T0)).toBe(true);
    await run(svc, T0); // Mon 11:00 IST — NSE open
    expect(svc.isDue(min(4))).toBe(false);
    expect(svc.isDue(min(5))).toBe(true);
    const sun = new Date('2026-11-29T05:30:00.000Z'); // Sunday 11:00 IST — all closed
    await run(svc, sun);
    expect(svc.isDue(new Date(sun.getTime() + 10 * 60_000))).toBe(false);
    expect(svc.isDue(new Date(sun.getTime() + 30 * 60_000))).toBe(true);
  });

  it('digest is sent once per slot even with two passes in the slot', async () => {
    const repo = fakeRepo();
    const notify = new OpsNotifyService(repo as never);
    notify.env = { TELEGRAM_ALERT_BOT_TOKEN: 't', TELEGRAM_ALERT_CHAT_ID: 'c' };
    const svc = new OpsLoopService(repo as never, notify, {} as never, 'observe', [contract()], [], undefined);
    const at0815 = new Date('2026-11-30T02:45:00.000Z'); // 08:15 IST
    await run(svc, at0815);
    await run(svc, new Date(at0815.getTime() + 30 * 60_000));
    const digests = (sendOpsAlert as jest.Mock).mock.calls.filter(([k]) => String(k).startsWith('ops-manager:digest:'));
    expect(digests).toHaveLength(1);
    expect(digests[0][0]).toBe('ops-manager:digest:2026-11-30-0815');
  });
});

describe('final fix wave', () => {
  it('C1: an idle tick (no pass due, none running) writes the heartbeat, carrying the last pass error text', async () => {
    const { svc, repo } = build({ mode: 'observe', contracts: [contract()] });
    await svc.tick(); // first tick: a pass runs and beats
    expect(repo.beats).toHaveLength(1);
    await svc.tick(); // not due: idle beat
    await svc.tick();
    expect(repo.beats).toHaveLength(3);
    expect(repo.beats[2]).toEqual({ passCount: 1, lastError: undefined });
  });

  it('C1: a hung pass (running stays true) gets no idle heartbeat, so the watchdog sees it stale', async () => {
    const repo = fakeRepo();
    repo.recordCheck.mockImplementation(() => new Promise<undefined>(() => undefined)); // phase 1 never finishes
    const { svc } = build({ repo, mode: 'observe', contracts: [contract()] });
    void svc.tick();
    await sleep(10);
    await svc.tick();
    await svc.tick();
    expect(repo.beat).not.toHaveBeenCalled();
  });

  it('C1: mode off writes nothing on any tick', async () => {
    const { svc, repo } = build({ mode: 'off', contracts: [contract()] });
    await svc.tick();
    await svc.tick();
    expect(repo.beat).not.toHaveBeenCalled();
    expect(repo.recordCheck).not.toHaveBeenCalled();
  });

  it('I1: phase 1 runs at most 4 probes at once; a probe queued behind slow ones is not timed out by its queue wait', async () => {
    let active = 0;
    let peak = 0;
    const slowProbe = jest.fn(async (): Promise<ProbeResult> => {
      active++;
      peak = Math.max(peak, active);
      await sleep(60);
      active--;
      return { status: 'GREEN', numbers: {}, note: 'ok' };
    });
    const cs = Array.from({ length: 12 }, (_, i) => contract({ id: `c${i}`, probe: slowProbe }));
    const { svc } = build({ mode: 'observe', contracts: cs });
    svc.probeTimeoutMs = 100; // 3 waves x 60 ms: the last wave starts ~120 ms after the pass began
    const s = await run(svc, T0);
    expect(slowProbe).toHaveBeenCalledTimes(12);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBe(4);
    expect(s.results.map((r) => r.status)).toEqual(Array(12).fill('GREEN'));
  });

  it('I3: at most 2 diagnoses in flight across incidents; the rest wait for a later pass', async () => {
    const ds = [deferred<Diagnosis | 'PENDING_AI'>(), deferred<Diagnosis | 'PENDING_AI'>(), deferred<Diagnosis | 'PENDING_AI'>()];
    let n = 0;
    const diag = { diagnose: jest.fn(() => ds[n++].promise) };
    const cs = ['a', 'b', 'c'].map((id) => contract({ id, probe: scripted('RED') }));
    const { svc, repo } = build({ mode: 'observe', contracts: cs, diagnoser: diag });
    await svc.pass(T0);
    expect(diag.diagnose).toHaveBeenCalledTimes(2);
    await svc.pass(min(5)); // both still in flight: still no third
    expect(diag.diagnose).toHaveBeenCalledTimes(2);
    expect(repo.incidents.find((i) => i.contractId === 'c')!.status).toBe('DIAGNOSING');
    ds[0].resolve('PENDING_AI');
    ds[1].resolve('PENDING_AI');
    await (svc as any).whenIdle();
    await svc.pass(min(10));
    expect(diag.diagnose.mock.calls.map(([inc]: any[]) => inc.contractId)).toContain('c');
    ds[2].resolve('PENDING_AI');
    await (svc as any).whenIdle();
  });

  it('M4: Telegram unconfigured → pages still stamped, heartbeat lastError says telegramConfigured:false (also on idle beats)', async () => {
    const c = contract({ severity: 'TRADING', realertMin: 30, probe: scripted('RED') });
    const { svc, notify, repo } = build({ mode: 'observe', contracts: [c] });
    notify.pageBatch.mockResolvedValue(false);
    notify.alertConfigured.mockReturnValue(false);
    await svc.tick();
    await svc.tick();
    expect(repo.incidents[0].lastPagedAt).not.toBeNull();
    expect(repo.beats.length).toBeGreaterThanOrEqual(2);
    for (const b of repo.beats) expect(b.lastError).toContain('telegramConfigured:false');
  });

  it('M4: configured Telegram adds nothing to the heartbeat', async () => {
    const { svc, repo } = build({ mode: 'observe', contracts: [contract()] });
    await svc.tick();
    expect(repo.beats[0].lastError).toBeUndefined();
  });

  it('M4: observe/on log ONE boot warning when an alert env var is unset (names only, never values); off and configured log none', () => {
    const mk = (mode: OpsMode, configured: boolean) => {
      const { svc, notify } = build({ mode, contracts: [] });
      notify.alertConfigured.mockReturnValue(configured);
      const spy = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      (svc as any).onModuleInit();
      return spy;
    };
    const on = mk('on', false);
    expect(on).toHaveBeenCalledTimes(1);
    expect(String(on.mock.calls[0][0])).toMatch(/TELEGRAM_ALERT_BOT_TOKEN.*TELEGRAM_ALERT_CHAT_ID/);
    expect(mk('observe', false)).toHaveBeenCalledTimes(1);
    expect(mk('observe', true)).not.toHaveBeenCalled();
    expect(mk('off', false)).not.toHaveBeenCalled();
  });
});
