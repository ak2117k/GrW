import type { HealthContract, ProbeDeps } from '../domain/ops.types';
import { TERMINAL_PLAN_STATUSES } from '../../trade-plans/domain/plan.types';
import { HEALTH_CONTRACTS } from './index';
import {
  NON_TERMINAL_PLAN_STATUSES,
  ORDER_GATE_BLOCKS_MAX_PER_SESSION,
  PLAN_CONTRACTS,
  PLAN_SCHEDULER_SILENT_MIN,
  PLAN_SILENT_MIN,
  WAITS_MET_MIN_WITHOUT_LEG,
} from './plans';
import { BOOT, REALERT_MIN } from './probe-kit';

const ist = (s: string) => new Date(`${s}+05:30`);
const MIN = 60_000;
/** Wed 2026-12-02 11:00 IST: NSE and MCX both open. */
const NOW = ist('2026-12-02T11:00:00');
/** Wed 2026-12-02 22:00 IST: MCX open, NSE closed. */
const NIGHT = ist('2026-12-02T22:00:00');
const before = (now: Date, min: number) => new Date(now.getTime() - min * MIN);

type Rows = Array<Record<string, unknown>>;
const tagOf = (sql: string) => /\/\*\s*ops:([a-z0-9-]+)\s*\*\//.exec(sql)?.[1] ?? null;

function deps(fixtures: Record<string, Rows | Error>, now: Date = NOW, seen: string[] = []): ProbeDeps {
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
    const sql = Array.from(strings).join('?');
    seen.push(sql);
    const f = fixtures[tagOf(sql) ?? ''];
    if (f === undefined) throw new Error(`no fixture for ${tagOf(sql)}`);
    if (f instanceof Error) throw f;
    return f;
  });
  return { prisma: { $queryRaw } as unknown as ProbeDeps['prisma'], now };
}
const calls = (d: ProbeDeps) => (d.prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw.mock.calls.length;

/** What Prisma throws for a $queryRaw on a table that is not migrated yet (current prod). */
const missingRelation = (table: string) =>
  Object.assign(new Error(`Invalid \`prisma.$queryRaw()\` invocation: Raw query failed. Code: \`42P01\`. Message: \`relation "${table}" does not exist\``), {
    code: 'P2010',
    meta: { code: '42P01', message: `relation "${table}" does not exist` },
  });

const byId = (id: string): HealthContract => {
  const c = PLAN_CONTRACTS.find((x) => x.id === id);
  if (!c) throw new Error(`no contract ${id}`);
  return c;
};

const plan = (over: Record<string, unknown> = {}) => ({
  id: 'plan-1',
  underlying: 'NIFTY',
  status: 'WATCHING',
  mode: 'shadow',
  venue: 'NSE',
  lastLookAt: before(NOW, 10),
  createdAt: before(NOW, 300),
  ...over,
});

const ENV = ['TRADE_PLANS', 'TRADE_PLAN_REENTRY'] as const;
const savedEnv: Record<string, string | undefined> = {};
const savedBoot = BOOT.startedAtMs;
beforeAll(() => {
  for (const k of ENV) savedEnv[k] = process.env[k];
});
beforeEach(() => {
  process.env.TRADE_PLANS = 'shadow';
  process.env.TRADE_PLAN_REENTRY = 'paper';
  BOOT.startedAtMs = 0; // long past: no boot grace unless a test sets it
});
afterAll(() => {
  for (const k of ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  BOOT.startedAtMs = savedBoot;
});

const IDS = ['trading.plan-silent', 'trading.plan-waits-met-no-entries', 'trading.order-gate-blocks-high', 'trading.plan-scheduler-heartbeat'];

describe('PLAN_CONTRACTS registry', () => {
  it('HEALTH_CONTRACTS includes the 4 ids', () => {
    const ids = HEALTH_CONTRACTS.map((c) => c.id);
    for (const id of IDS) expect(ids).toContain(id);
    expect(PLAN_CONTRACTS.map((c) => c.id).sort()).toEqual([...IDS].sort());
  });

  it('every plan contract is TRADING (paged), judged while a venue is open, no repairs', () => {
    for (const c of PLAN_CONTRACTS) {
      expect({ id: c.id, severity: c.severity, realert: c.realertMin, when: c.when, repairs: c.repairs }).toEqual({
        id: c.id,
        severity: 'TRADING',
        realert: REALERT_MIN.TRADING,
        when: 'any-venue',
        repairs: [],
      });
      expect(c.files.length).toBeGreaterThan(0);
      expect(c.purpose.length).toBeGreaterThan(10);
    }
  });

  it('the limits are the brief values', () => {
    expect(PLAN_SILENT_MIN).toBe(30);
    expect(WAITS_MET_MIN_WITHOUT_LEG).toBe(3);
    expect(ORDER_GATE_BLOCKS_MAX_PER_SESSION).toBe(5);
    expect(PLAN_SCHEDULER_SILENT_MIN).toBe(35);
  });

  it('non-terminal statuses are exactly the plan statuses that are not DONE / CANCELLED', () => {
    expect([...TERMINAL_PLAN_STATUSES].sort()).toEqual(['CANCELLED', 'DONE']);
    expect([...NON_TERMINAL_PLAN_STATUSES].sort()).toEqual(['ENTRY_PENDING', 'IN_TRADE', 'STOOD_ASIDE', 'WATCHING']);
  });

  it('every query is a single tagged read-only SELECT', async () => {
    const fixtures = {
      'plan-silent': [plan()],
      'plan-waits-met': [{ waitsMet: BigInt(0), plans: BigInt(0), lastMetAt: null, paperLegs: BigInt(0), liveLegs: BigInt(0) }],
      'plan-order-gate-blocks': [{ blocks: BigInt(0), underlyings: BigInt(0), names: null, lastAt: null }],
      'plan-scheduler-heartbeat': [{ venue: 'NSE', plans: BigInt(1), heartbeatAt: before(NOW, 5) }],
    };
    for (const c of PLAN_CONTRACTS) {
      const seen: string[] = [];
      await c.probe(deps(fixtures, NOW, seen));
      expect(seen.length).toBeGreaterThan(0);
      for (const sql of seen) {
        expect(sql).toMatch(/^\s*\/\*\s*ops:[a-z0-9-]+\s*\*\/\s*SELECT\b/);
        expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|GRANT)\b/i);
      }
    }
  });

  it('a missing relation (tables not migrated yet) reads GREEN "not deployed" on every contract, never throws', async () => {
    const fixtures = {
      'plan-silent': missingRelation('trade_plans'),
      'plan-waits-met': missingRelation('trade_plan_events'),
      'plan-order-gate-blocks': missingRelation('gate_block_grades'),
      'plan-scheduler-heartbeat': missingRelation('agent_instances'),
    };
    for (const c of PLAN_CONTRACTS) {
      const r = await c.probe(deps(fixtures));
      expect({ id: c.id, status: r.status }).toEqual({ id: c.id, status: 'GREEN' });
      expect(r.note).toContain('not deployed');
    }
  });

  it('any other query error still throws (the loop records PROBE_ERROR)', async () => {
    await expect(byId('trading.plan-silent').probe(deps({ 'plan-silent': new Error('connection reset') }))).rejects.toThrow('connection reset');
  });

  it('with TRADE_PLANS unset, the plan contracts are GREEN and read nothing; empty tables are GREEN', async () => {
    delete process.env.TRADE_PLANS;
    delete process.env.TRADE_PLAN_REENTRY;
    for (const id of ['trading.plan-silent', 'trading.plan-waits-met-no-entries', 'trading.plan-scheduler-heartbeat']) {
      const d = deps({});
      const r = await byId(id).probe(d);
      expect({ id, status: r.status, calls: calls(d) }).toEqual({ id, status: 'GREEN', calls: 0 });
    }
    // order-gate rows can come from ORDER_GATE=enforce on legacy orders too: it reads, and an empty table is GREEN
    const r = await byId('trading.order-gate-blocks-high').probe(
      deps({ 'plan-order-gate-blocks': [{ blocks: BigInt(0), underlyings: BigInt(0), names: null, lastAt: null }] }),
    );
    expect(r.status).toBe('GREEN');
  });
});

describe('trading.plan-silent', () => {
  const c = () => byId('trading.plan-silent');

  it('fires when a non-terminal plan in an open venue has no look for > 30 min; 30 or less does not', async () => {
    const red = await c().probe(deps({ 'plan-silent': [plan({ lastLookAt: before(NOW, 31) })] }));
    expect(red.status).toBe('RED');
    expect(red.numbers).toMatchObject({ silent: 1, worstPlan: 'plan-1', worstGapMin: 31, maxMin: 30 });
    expect(red.note).toContain('NIFTY');
    expect((await c().probe(deps({ 'plan-silent': [plan({ lastLookAt: before(NOW, 30) })] }))).status).toBe('GREEN');
    expect((await c().probe(deps({ 'plan-silent': [plan({ lastLookAt: before(NOW, 20) })] }))).status).toBe('GREEN');
  });

  it('no plans → GREEN', async () => {
    expect((await c().probe(deps({ 'plan-silent': [] }))).status).toBe('GREEN');
  });

  it('a plan created 5 min ago with no look yet is not silent; one never looked at for 40 min is', async () => {
    expect((await c().probe(deps({ 'plan-silent': [plan({ lastLookAt: null, createdAt: before(NOW, 5) })] }))).status).toBe('GREEN');
    expect((await c().probe(deps({ 'plan-silent': [plan({ lastLookAt: null, createdAt: before(NOW, 40) })] }))).status).toBe('RED');
  });

  it('silence counts from today\'s venue open, not from yesterday\'s last look', async () => {
    const at = ist('2026-12-02T09:35:00'); // NSE opened 09:15 → 20 min of session
    const r = await c().probe(deps({ 'plan-silent': [plan({ lastLookAt: ist('2026-12-01T15:15:00'), createdAt: ist('2026-12-01T10:00:00') })] }, at));
    expect(r.status).toBe('GREEN');
  });

  it('MCX plan at 22:00 IST is judged, an NSE plan (venue closed) is skipped', async () => {
    const rows = [
      plan({ id: 'mcx-1', underlying: 'CRUDEOIL', venue: 'MCX', lastLookAt: before(NIGHT, 45) }),
      plan({ id: 'nse-1', underlying: 'NIFTY', venue: 'NSE', lastLookAt: ist('2026-12-02T15:15:00') }),
    ];
    const r = await c().probe(deps({ 'plan-silent': rows }, NIGHT));
    expect(r.status).toBe('RED');
    expect(r.numbers).toMatchObject({ watched: 1, silent: 1, worstPlan: 'mcx-1' });
    const ok = await c().probe(deps({ 'plan-silent': [rows[1]] }, NIGHT));
    expect(ok.status).toBe('GREEN');
    expect(ok.numbers).toMatchObject({ watched: 0 });
  });

  it('NSE closing-auction regime is dated: before 2026-12-07 silence is judged only up to the 15:15 analysis close', async () => {
    // 12-02 15:25 IST, last look 14:50: judged at 15:15 → 25 min → GREEN
    const pre = await c().probe(deps({ 'plan-silent': [plan({ lastLookAt: ist('2026-12-02T14:50:00') })] }, ist('2026-12-02T15:25:00')));
    expect(pre.status).toBe('GREEN');
    // 12-08 15:25 IST (CAS moved; analysis runs to 15:30), last look 14:50 → 35 min → RED
    const post = await c().probe(
      deps({ 'plan-silent': [plan({ lastLookAt: ist('2026-12-08T14:50:00'), createdAt: ist('2026-12-08T09:00:00') })] }, ist('2026-12-08T15:25:00')),
    );
    expect(post.status).toBe('RED');
  });

  it('reads only non-terminal plans', async () => {
    const seen: string[] = [];
    await c().probe(deps({ 'plan-silent': [] }, NOW, seen));
    for (const s of NON_TERMINAL_PLAN_STATUSES) expect(seen[0]).toContain(`'${s}'`);
    expect(seen[0]).not.toMatch(/'DONE'|'CANCELLED'/);
  });

  it('boot grace: GREEN without a query in the first 10 min after process start', async () => {
    BOOT.startedAtMs = NOW.getTime() - 5 * MIN;
    const d = deps({ 'plan-silent': [plan({ lastLookAt: before(NOW, 60) })] });
    const r = await c().probe(d);
    expect(r.status).toBe('GREEN');
    expect(r.note).toContain('boot grace');
    expect(calls(d)).toBe(0);
  });
});

describe('trading.plan-waits-met-no-entries', () => {
  const c = () => byId('trading.plan-waits-met-no-entries');
  const row = (met: number, paper: number, live: number) => [
    { waitsMet: BigInt(met), plans: BigInt(Math.min(met, 2)), lastMetAt: before(NOW, 5), paperLegs: BigInt(paper), liveLegs: BigInt(live) },
  ];

  it('≥ 3 WAIT_MET (then RE_ENTER) and 0 REENTRY legs fires; 2, or any paper / live leg, does not', async () => {
    const red = await c().probe(deps({ 'plan-waits-met': row(3, 0, 0) }));
    expect(red.status).toBe('RED');
    expect(red.numbers).toMatchObject({ waitsMet: 3, reentryLegs: 0 });
    expect((await c().probe(deps({ 'plan-waits-met': row(2, 0, 0) }))).status).toBe('GREEN');
    expect((await c().probe(deps({ 'plan-waits-met': row(5, 1, 0) }))).status).toBe('GREEN');
    expect((await c().probe(deps({ 'plan-waits-met': row(5, 0, 1) }))).status).toBe('GREEN');
    expect((await c().probe(deps({ 'plan-waits-met': [] }))).status).toBe('GREEN');
  });

  it('reads the IST session: WAIT_MET events with then RE_ENTER and REENTRY legs from IST midnight', async () => {
    const seen: string[] = [];
    const d = deps({ 'plan-waits-met': row(0, 0, 0) }, NOW, seen);
    await c().probe(d);
    expect(seen[0]).toMatch(/kind = 'WAIT_MET'/);
    expect(seen[0]).toMatch(/payload->>'then' = 'RE_ENTER'/);
    expect(seen[0]).toMatch(/kind = 'REENTRY'/);
    const args = (d.prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw.mock.calls[0].slice(1);
    expect(args).toContainEqual(ist('2026-12-02T00:00:00'));
  });

  it('TRADE_PLAN_REENTRY=off → GREEN without a query (no re-entry legs are expected)', async () => {
    process.env.TRADE_PLAN_REENTRY = 'off';
    const d = deps({ 'plan-waits-met': row(9, 0, 0) });
    const r = await c().probe(d);
    expect(r.status).toBe('GREEN');
    expect(calls(d)).toBe(0);
  });
});

describe('trading.order-gate-blocks-high', () => {
  const c = () => byId('trading.order-gate-blocks-high');
  const row = (n: number) => [{ blocks: BigInt(n), underlyings: BigInt(2), names: 'NIFTY,GOLD', lastAt: before(NOW, 3) }];

  it('> 5 order-gate rows in the session fires; 5 does not', async () => {
    const red = await c().probe(deps({ 'plan-order-gate-blocks': row(6) }));
    expect(red.status).toBe('RED');
    expect(red.numbers).toMatchObject({ blocks: 6, maxPerSession: 5 });
    expect((await c().probe(deps({ 'plan-order-gate-blocks': row(5) }))).status).toBe('GREEN');
  });

  it("counts only source 'order-gate' (enforced) rows of the IST session", async () => {
    const seen: string[] = [];
    const d = deps({ 'plan-order-gate-blocks': row(0) }, NOW, seen);
    await c().probe(d);
    expect(seen[0]).toMatch(/source = 'order-gate'/);
    expect(seen[0]).not.toMatch(/observe/);
    const args = (d.prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw.mock.calls[0].slice(1);
    expect(args).toContainEqual(ist('2026-12-02T00:00:00'));
  });
});

describe('trading.plan-scheduler-heartbeat', () => {
  const c = () => byId('trading.plan-scheduler-heartbeat');

  it('no non-terminal plans → plan-scheduler-heartbeat green', async () => {
    const r = await c().probe(deps({ 'plan-scheduler-heartbeat': [] }));
    expect(r.status).toBe('GREEN');
    expect(r.numbers).toMatchObject({ plans: 0 });
  });

  it('heartbeat 36 min old during MCX hours with an MCX plan fires; 20 min does not', async () => {
    const red = await c().probe(deps({ 'plan-scheduler-heartbeat': [{ venue: 'MCX', plans: BigInt(1), heartbeatAt: before(NIGHT, 36) }] }, NIGHT));
    expect(red.status).toBe('RED');
    expect(red.numbers).toMatchObject({ gapMin: 36, maxMin: 35, plansInOpenVenue: 1 });
    const ok = await c().probe(deps({ 'plan-scheduler-heartbeat': [{ venue: 'MCX', plans: BigInt(1), heartbeatAt: before(NIGHT, 20) }] }, NIGHT));
    expect(ok.status).toBe('GREEN');
  });

  it('only NSE plans at 22:00 IST (venue closed) → GREEN', async () => {
    const r = await c().probe(deps({ 'plan-scheduler-heartbeat': [{ venue: 'NSE', plans: BigInt(3), heartbeatAt: before(NIGHT, 300) }] }, NIGHT));
    expect(r.status).toBe('GREEN');
  });

  it('never beaten: RED once the venue has been open > 35 min, GREEN just after the open', async () => {
    const rows = [{ venue: 'NSE', plans: BigInt(2), heartbeatAt: null }];
    expect((await c().probe(deps({ 'plan-scheduler-heartbeat': rows }))).status).toBe('RED');
    expect((await c().probe(deps({ 'plan-scheduler-heartbeat': rows }, ist('2026-12-02T09:40:00')))).status).toBe('GREEN');
  });

  it('reads agent_instances (plan-scheduler, main) and non-terminal plans only', async () => {
    const seen: string[] = [];
    const d = deps({ 'plan-scheduler-heartbeat': [] }, NOW, seen);
    await c().probe(d);
    expect(seen[0]).toMatch(/"agent_instances"/);
    const args = (d.prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw.mock.calls[0].slice(1);
    expect(args).toEqual(expect.arrayContaining(['plan-scheduler', 'main']));
    for (const s of NON_TERMINAL_PLAN_STATUSES) expect(seen[0]).toContain(`'${s}'`);
  });
});
