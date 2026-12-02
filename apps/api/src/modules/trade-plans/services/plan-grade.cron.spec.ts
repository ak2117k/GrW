import { Logger } from '@nestjs/common';
import { runInOutputScope, type RunScope } from '../../../common/job-registry/output-count';
import { analysisSession } from '../../exit-discipline/session-bars';
import { BAR_MS, type Bar15, type TradePlanRow } from '../domain/plan.types';
import type { PlanDecisionRow, PlanEventRow } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig } from '../trade-plans.config';
import { CATCH_UP_DAYS, PLAN_GRADE_CRON, PLAN_GRADE_JOB, PROMOTION_LOOKBACK_DAYS, PlanGradeCron } from './plan-grade.cron';

// Decision day 2026-12-01 (Tue). 09:15 IST = 03:45 UTC.
const YMD = '2026-12-01';
const T0 = Date.UTC(2026, 11, 1, 3, 45);
const AFTER = new Date(Date.UTC(2026, 11, 1, 18, 40)); // 00:10 IST on 12-02
const bar = (i: number, close: number, o: Partial<Bar15> = {}): Bar15 => ({ ts: T0 + i * BAR_MS, open: close, high: close, low: close, close, ...o });
/** Buckets from 09:15 to the venue's (dated) analysis close. */
const BUCKETS = (() => {
  const s = analysisSession('NFO', T0)!;
  return Math.ceil(((s.toMin - s.fromMin) * 60_000) / BAR_MS);
})();
const fullDay = (head: number[], rest: number): Bar15[] => Array.from({ length: BUCKETS }, (_, i) => bar(i, i < head.length ? head[i] : rest));

const plan = (o: Partial<TradePlanRow> = {}): TradePlanRow =>
  ({
    id: 'p1',
    userId: 'u1',
    underlying: 'NIFTY',
    direction: 'LONG',
    setup: 'RANGE',
    status: 'IN_TRADE',
    ownerAgent: 'trade-agent',
    trackerId: 't1',
    createdBy: 'code',
    mode: 'paper',
    body: {
      underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
      contract: { exchange: 'NFO', token: 'C1', tradingsymbol: 'NIFTY02DEC2624000CE', lotSize: 75, tick: 0.05, kind: 'CE', expiry: null },
    },
    currentSl: 23900,
    currentTargets: [],
    lotsOpen: 1,
    lotsMax: 2,
    reEntriesUsed: 0,
    version: 3,
    validUntil: new Date(),
    lastLookAt: null,
    nextLookAt: null,
    createdAt: new Date(T0 - 3_600_000),
    updatedAt: new Date(),
    ...o,
  }) as unknown as TradePlanRow;

let seq = 0;
const decision = (o: Partial<PlanDecisionRow> & { decision?: Record<string, unknown>; warnings?: string[] } = {}): PlanDecisionRow => {
  const action = o.action ?? 'HOLD';
  return {
    id: o.id ?? `d${++seq}`,
    planId: 'p1',
    userId: 'u1',
    at: o.at ?? new Date(T0 + BAR_MS + 20_000),
    barTs: o.barTs ?? T0,
    action,
    mode: 'paper',
    underlying: 'NIFTY',
    direction: 'LONG',
    underlyingPrice: 24000,
    payload: { decision: { action, ...(o.decision ?? {}) }, meta: { warnings: o.warnings ?? [] } },
    applied: o.applied ?? true,
    applyNote: null,
    legacy: null,
    latencyMs: 100,
    grade: o.grade ?? null,
    gradedAt: o.gradedAt ?? null,
  };
};

interface M0 {
  ref_id: string;
  source: string;
  move_60m_n15: number | null;
  move_close_n15: number | null;
  graded_at: Date | null;
}

function harness(opts: {
  rows: PlanDecisionRow[];
  m0?: M0[];
  mode?: 'off' | 'shadow' | 'on';
  now?: Date;
  bars?: Record<string, Bar15[]>;
  setGradeFails?: string;
  stale?: { n: number; oldest: Date | null };
  alertResult?: boolean;
}) {
  const rows = opts.rows;
  const grades = new Map<string, Record<string, unknown>>();
  const m0 = opts.m0 ?? [];
  const bars = opts.bars ?? {
    'NFO:C1': fullDay([120, 130, 145, 160], 150),
    'NSE:26000': fullDay([24000, 24040, 24080, 24120], 24100),
  };
  const repo = {
    decisionsOn: jest.fn(async (ymd: string) => (ymd === YMD ? rows.map((r) => ({ ...r })) : [])),
    setGrade: jest.fn(async (id: string, g: object) => {
      if (opts.setGradeFails === id) throw new Error('db down');
      grades.set(id, g as Record<string, unknown>);
      const r = rows.find((x) => x.id === id)!;
      r.grade = g as Record<string, unknown>;
      r.gradedAt = new Date();
    }),
    closed15mBars: jest.fn(async (exchange: string, token: string) => bars[`${exchange}:${token}`] ?? []),
    byId: jest.fn(async (id: string) => (id === 'p1' ? plan() : null)),
    events: jest.fn(async (): Promise<PlanEventRow[]> => []),
  };
  const legs = [
    { id: 'l1', planId: 'p1', kind: 'ENTRY', mode: 'LIVE', trackerId: 't1', exchange: 'NFO', token: 'C1', tradingsymbol: 'NIFTY02DEC2624000CE', lots: 1, qty: 75, price: 110, underlyingPrice: 23990, at: new Date(T0 - 600_000), closedAt: null },
  ];
  const sqls: Array<{ sql: string; values: unknown[] }> = [];
  const queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?');
    sqls.push({ sql, values });
    if (sql.includes('gate_block_grades')) return m0;
    if (sql.includes('count(')) return [{ n: opts.stale?.n ?? 0, oldest: opts.stale?.oldest ?? null }];
    if (sql.includes('JOIN "trade_plans"')) {
      return rows.filter((r) => r.gradedAt).map((r) => ({ at: r.at, grade: r.grade, setup: 'RANGE', plan_id: r.planId }));
    }
    throw new Error(`unexpected SQL ${sql}`);
  });
  const prisma = {
    $queryRaw: queryRaw,
    tradePlanLeg: { findMany: jest.fn(async () => legs) },
    tradeTracker: { findUnique: jest.fn(async () => ({ id: 't1', exitTime: new Date(T0 + 4 * BAR_MS), exitPrice: 160, pnl: 3750, status: 'CLOSED' })) },
  };
  const gateBlocks = { record: jest.fn(async () => undefined) };
  const alert = jest.fn(async () => opts.alertResult ?? true);
  const cfg = parseTradePlansConfig({ TRADE_PLANS: opts.mode ?? 'shadow' });
  const cron = new PlanGradeCron(repo as never, prisma as never, cfg, gateBlocks as never, null, () => opts.now ?? AFTER, alert);
  return { cron, repo, prisma, gateBlocks, alert, grades, rows, sqls };
}

describe('PlanGradeCron (Task 25): nightly grade of every plan decision, shadow vs legacy, promotion readiness', () => {
  beforeEach(() => {
    delete process.env.BOOT_JOBS;
  });
  afterEach(() => jest.restoreAllMocks());

  it('runs at 00:10 IST Tue–Sat (after M0 23:58), under a NAME', () => {
    expect(PLAN_GRADE_CRON).toBe('10 0 * * 2-6');
    expect(PLAN_GRADE_JOB).toBe('plan-grade');
  });

  it("WAIT_FOR graded from the M0 row move_60m_n15 1.4 → COST, basis '15m-from-1m' (M0 rolls 1m rows to 15m)", async () => {
    const w = decision({ id: 'w1', action: 'WAIT_FOR' });
    const h = harness({ rows: [w], m0: [{ ref_id: 'w1', source: 'plan.wait', move_60m_n15: 1.4, move_close_n15: 0.3, graded_at: new Date() }] });
    expect(await h.cron.gradeDay(YMD)).toEqual({ graded: 1, pending: 0 });
    expect(h.grades.get('w1')).toMatchObject({ status: 'GRADED', kind: 'WAIT', verdict: 'COST', rightCall: false, move60mN15: 1.4, basis: '15m-from-1m', netOfCharges: true, m0Source: 'plan.wait' });
  });

  it('a refused RE_ENTER is graded as proposed: COST (moved in favour) → the proposal was the right call', async () => {
    const r = decision({ id: 'r9', action: 'RE_ENTER', applied: false });
    const h = harness({ rows: [r], m0: [{ ref_id: 'r9', source: 'plan.grade.re_enter', move_60m_n15: 2, move_close_n15: 2, graded_at: new Date() }] });
    await h.cron.gradeDay(YMD);
    expect(h.grades.get('r9')).toMatchObject({ verdict: 'COST', rightCall: true, applied: false });
  });

  it('M0 row not graded → pending, no grade written', async () => {
    const w = decision({ id: 'w2', action: 'STAND_ASIDE' });
    const h = harness({ rows: [w], m0: [{ ref_id: 'w2', source: 'plan.stand_aside', move_60m_n15: null, move_close_n15: null, graded_at: null }] });
    expect(await h.cron.gradeDay(YMD)).toEqual({ graded: 0, pending: 1 });
    expect(h.repo.setGrade).not.toHaveBeenCalled();
  });

  it('a wait-type decision without any M0 row (refused WAIT / RE_ENTER) gets one recorded for the M0 grader; pending tonight', async () => {
    const r = decision({ id: 'r1', action: 'RE_ENTER', applied: false });
    const h = harness({ rows: [r], m0: [] });
    expect(await h.cron.gradeDay(YMD)).toEqual({ graded: 0, pending: 1 });
    expect(h.gateBlocks.record).toHaveBeenCalledWith({ source: 'plan.grade.re_enter', refId: 'r1', underlying: 'NIFTY', direction: 'LONG', at: r.at, refPrice: 24000 });
    expect(h.repo.setGrade).not.toHaveBeenCalled();
  });

  it('in-trade EXIT graded vs the tracker (legacy exit 160, qty 75; plan fills at the next bar open 145) — delta ≈ −1,125; CAP_INSIDE_NOISE + fill convention carried', async () => {
    const e = decision({ id: 'e1', action: 'EXIT', warnings: ['CAP_INSIDE_NOISE'] });
    const h = harness({ rows: [e] });
    expect(await h.cron.gradeDay(YMD)).toEqual({ graded: 1, pending: 0 });
    const g = h.grades.get('e1')!;
    expect(g).toMatchObject({ status: 'GRADED', kind: 'IN_TRADE', basis: '15m', netOfCharges: true, capInsideNoise: true, qty: 75, trackerId: 't1', staleRef: false, positionKey: `p1:C1:${T0 - 600_000}` });
    expect(String(g.fillConvention)).toMatch(/gap/);
    expect(g.planExit).toMatchObject({ price: 145, fill: 'NEXT_OPEN' });
    expect(Math.abs((g.deltaVsLegacy as number) + 1125)).toBeLessThan(60);
    expect(g.ignoresLaterManagement).toBeUndefined();
  });

  it('a HOLD grade is marked ignoresLaterManagement (it rides the levels in force, not later looks)', async () => {
    const h = harness({ rows: [decision({ id: 'h1', action: 'HOLD' })] });
    await h.cron.gradeDay(YMD);
    expect(h.grades.get('h1')).toMatchObject({ kind: 'IN_TRADE', ignoresLaterManagement: true });
  });

  it('bars missing → stays UNGRADED (pending, never graded as 0)', async () => {
    const h = harness({ rows: [decision({ id: 'e2', action: 'HOLD' })], bars: {} });
    expect(await h.cron.gradeDay(YMD)).toEqual({ graded: 0, pending: 1 });
    expect(h.repo.setGrade).not.toHaveBeenCalled();
  });

  it('a truncated feed (contract stops before the analysis close) → pending BARS_INCOMPLETE, not a CLOSE grade', async () => {
    const h = harness({
      rows: [decision({ id: 'tr', action: 'HOLD' })],
      bars: { 'NFO:C1': fullDay([120, 130], 150).slice(0, 6), 'NSE:26000': fullDay([24000], 24050) },
    });
    expect(await h.cron.gradeDay(YMD)).toEqual({ graded: 0, pending: 1 });
    expect(h.repo.setGrade).not.toHaveBeenCalled();
    await h.cron.run(AFTER);
    expect((h.alert.mock.calls[0] as unknown as [string, string])[1]).toMatch(/BARS_INCOMPLETE 1/);
  });

  it('gradeDay twice → second run grades 0', async () => {
    const h = harness({
      rows: [decision({ id: 'a', action: 'EXIT' }), decision({ id: 'b', action: 'WAIT_FOR' })],
      m0: [{ ref_id: 'b', source: 'plan.wait', move_60m_n15: -1, move_close_n15: -1, graded_at: new Date() }],
    });
    expect((await h.cron.gradeDay(YMD)).graded).toBe(2);
    expect(await h.cron.gradeDay(YMD)).toEqual({ graded: 0, pending: 0 });
    expect(h.repo.setGrade).toHaveBeenCalledTimes(2);
  });

  it('the day is not over yet → nothing graded (pending)', async () => {
    const h = harness({ rows: [decision({ id: 'x', action: 'EXIT' })], now: new Date(T0 + 3 * BAR_MS) });
    expect(await h.cron.gradeDay(YMD)).toEqual({ graded: 0, pending: 1 });
    expect(h.repo.setGrade).not.toHaveBeenCalled();
  });

  it('a failure is not swallowed: the other rows are graded, then gradeDay throws', async () => {
    const h = harness({ rows: [decision({ id: 'bad', action: 'EXIT' }), decision({ id: 'good', action: 'EXIT' })], setGradeFails: 'bad' });
    await expect(h.cron.gradeDay(YMD)).rejects.toThrow(/bad.*db down/);
    expect(h.grades.has('good')).toBe(true);
  });

  it('nightly: grades, reports outputCount, sends ONE owner digest with per-position readiness (report only)', async () => {
    const h = harness({
      rows: [decision({ id: 'n1', action: 'HOLD' }), decision({ id: 'n2', action: 'EXIT', barTs: T0 + BAR_MS, at: new Date(T0 + 2 * BAR_MS + 20_000) }), decision({ id: 'n3', action: 'WAIT_FOR' })],
      m0: [{ ref_id: 'n3', source: 'plan.wait', move_60m_n15: 0.2, move_close_n15: 0.1, graded_at: new Date() }],
    });
    const scope: RunScope = {};
    await runInOutputScope(scope, () => h.cron.nightly());
    expect(scope.outputCount).toBe(3);
    expect(h.alert).toHaveBeenCalledTimes(1);
    const [key, text] = h.alert.mock.calls[0] as unknown as [string, string];
    expect(key).toBe(`plan-grade:${YMD}`);
    // HOLD then EXIT on one position: counted once — exit at 130 from the first ref 120 on 75, charges once.
    expect(text).toMatch(/RANGE: 1 session\(s\), 2 graded \(\+1 waits\/no-looks; 0 refused, not counted\), 1 position\(s\), net ₹[67][0-9]{2},/);
    expect(text).toMatch(/not ready/);
    expect(text).toMatch(/no flag changed/i);
  });

  it('readiness reads only shadow/paper rows of the last PROMOTION_LOOKBACK_DAYS', async () => {
    const h = harness({ rows: [decision({ id: 'q', action: 'EXIT' })] });
    await h.cron.run(AFTER);
    const q = h.sqls.find((s) => s.sql.includes('JOIN "trade_plans"'))!;
    expect(q.sql).toMatch(/"mode" IN \('shadow', 'paper'\)/);
    expect(q.values).toContainEqual(new Date(AFTER.getTime() - PROMOTION_LOOKBACK_DAYS * 86_400_000));
  });

  it('B8: a refused decision is graded as proposed but reported separately and never counted toward the 20 / the rupees', async () => {
    const h = harness({
      rows: [decision({ id: 'a1', action: 'HOLD' }), decision({ id: 'r1', action: 'EXIT', applied: false, barTs: T0 + BAR_MS, at: new Date(T0 + 2 * BAR_MS + 20_000) })],
    });
    await h.cron.nightly();
    expect(h.grades.get('r1')).toMatchObject({ status: 'GRADED', applied: false });
    const [, text] = h.alert.mock.calls[0] as unknown as [string, string];
    expect(text).toMatch(/Per decision in a trade: 2 graded \(1 applied, 1 refused/);
    expect(text).toMatch(/RANGE: 1 session\(s\), 1 graded \(\+0 waits\/no-looks; 1 refused, not counted\), 1 position\(s\)/);
  });

  it('stale ungraded rows (older than the catch-up window) get their own digest line', async () => {
    const h = harness({ rows: [], stale: { n: 4, oldest: new Date('2026-11-20T05:00:00Z') } });
    await h.cron.run(AFTER);
    const [, text] = h.alert.mock.calls[0] as unknown as [string, string];
    expect(text).toMatch(new RegExp(`STALE: 4 decision\\(s\\) still ungraded past the ${CATCH_UP_DAYS}-day retry window \\(oldest 2026-11-20\\)`));
  });

  it('a digest Telegram that is not sent is logged as a warning', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const h = harness({ rows: [], alertResult: false });
    await h.cron.run(AFTER);
    expect(warn.mock.calls.some(([m]) => /digest NOT sent/.test(String(m)))).toBe(true);
  });

  it('nightly surfaces a failure (throws → job_runs FAILED) after the digest', async () => {
    const h = harness({ rows: [decision({ id: 'bad', action: 'EXIT' })], setGradeFails: 'bad' });
    await expect(h.cron.nightly()).rejects.toThrow(/db down/);
    expect(h.alert).toHaveBeenCalledTimes(1);
  });

  it('TRADE_PLANS=off → nothing runs (no reads, no writes, no alert)', async () => {
    const h = harness({ rows: [decision({ action: 'EXIT' })], mode: 'off' });
    await h.cron.nightly();
    expect(await h.cron.gradeDay(YMD)).toEqual({ graded: 0, pending: 0 });
    expect(h.repo.decisionsOn).not.toHaveBeenCalled();
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
    expect(h.alert).not.toHaveBeenCalled();
  });

  it('1-minute bars from the reader → the run fails loudly (NOT_15M is a bug, not a data gap)', async () => {
    const oneMin = [bar(0, 120), { ...bar(0, 121), ts: T0 + 60_000 }];
    const h = harness({ rows: [decision({ id: 'm', action: 'HOLD' })], bars: { 'NFO:C1': oneMin, 'NSE:26000': [bar(0, 24000)] } });
    await expect(h.cron.gradeDay(YMD)).rejects.toThrow(/NOT_15M/);
    expect(h.repo.setGrade).not.toHaveBeenCalled();
  });
});
