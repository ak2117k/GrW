import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import { REPAIR_IDS } from '../repairs';
import type { HealthContract, ProbeDeps } from '../domain/ops.types';
import { HEALTH_CONTRACTS, KNOWN_REPAIR_IDS } from './index';
import { PINNED_INDEX_NAMES } from './data';
import { BOOT, BOOT_GRACE_MIN, REALERT_MIN } from './probe-kit';
import { AI_SKIP_ERROR_CLASSES } from '../domain/ops.types';
import { RETIRED_JOB_NAMES, isRerunTriggered, learnSchedule, rerunSlotRows } from './jobs';
import { mcxCalendarGap } from './infra';

const ist = (s: string) => new Date(`${s}+05:30`);
/** Wed 2026-12-02 11:00 IST: NSE and MCX both open for over an hour. */
const NOW = ist('2026-12-02T11:00:00');
const MIN = 60_000;
const ago = (min: number) => new Date(NOW.getTime() - min * MIN);
/** Tue 2026-12-01 = the last trading day every "due" rule expects at NOW. */
const TUE_MIDNIGHT = ist('2026-12-01T00:00:00');
/** A job_runs hour slot as Prisma returns a naive IST timestamp: the Date's UTC fields are the IST wall clock. */
const slot = (s: string) => new Date(`${s}Z`);
const AGENT = 'v12+l1+d1+e1+s2+a2/t2';

type Scenario = 'fresh' | 'stale';
type Rows = Array<Record<string, unknown>>;

const indexTokens = PINNED_INDEX_NAMES.map((n) => INDEX_UNDERLYINGS[n].token);

/** One job_runs (jobName, IST date, weekday, hour) row — the job-runs query's shape. `at` is IST wall clock. */
const jobSlot = (name: string, at: string, kind: 'ok' | 'running' | 'triggered' = 'ok', startedAt?: string) => ({
  name,
  ymd: at.slice(0, 10),
  dow: slot(`${at.slice(0, 13)}:00:00`).getUTCDay(),
  hour: Number(at.slice(11, 13)),
  first: ist(startedAt ?? at),
  ok: BigInt(kind === 'running' ? 0 : 1),
  failed: BigInt(0),
  running: BigInt(kind === 'running' ? 1 : 0),
  /** runs that may teach the schedule (not started by an ops-manager rerun) */
  learn: BigInt(kind === 'ok' ? 1 : 0),
  lastOk: kind === 'running' ? null : ist(startedAt ?? at),
  lastRunning: kind === 'running' ? ist(startedAt ?? at) : null,
});

/** IST dates from `from` for `days` days whose weekday is in `dows` (0 = Sunday). */
function datesFrom(from: string, days: number, dows: number[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.parse(`${from}T12:00:00Z`) + i * 86_400_000);
    if (dows.includes(d.getUTCDay())) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const WEEKDAYS = [1, 2, 3, 4, 5];

/** A Mon–Fri 08:00 job over the 30-day learning window, last run Friday 11-27. */
const weekdayDaily = (name: string): Rows => datesFrom('2026-11-02', 26, WEEKDAYS).map((d) => jobSlot(name, `${d}T08:00:30`));

/**
 * candles_1m rows of one line: a bar per minute from `startIst` (IST wall clock), one per close.
 * `name` is set only for MCX rows (the MCX query joins the instrument name; index names come from the token).
 */
const lineBars = (exchange: string, token: string, startIst: string, closes: number[], name?: string): Rows =>
  closes.map((close, i) => ({
    exchange,
    token,
    ...(name ? { name } : {}),
    ts: new Date(ist(startIst).getTime() + i * 60_000),
    close,
  }));
/** n closes that move every minute. */
const moving = (n: number, base = 100) => Array.from({ length: n }, (_, i) => base + (i % 2 === 0 ? i : -i) * 0.05);
const flat = (n: number, at = 25971.55) => Array.from({ length: n }, () => at);
const IDX = (name: 'NIFTY' | 'BANKNIFTY' | 'FINNIFTY' | 'SENSEX') => INDEX_UNDERLYINGS[name];
/** Every pinned index line moving 10:30–10:59 IST (30 bars). */
const indexMoving = (startIst = '2026-12-02T10:30:00', n = 30): Rows =>
  PINNED_INDEX_NAMES.flatMap((nm) => lineBars(IDX(nm).exchange, IDX(nm).token, startIst, moving(n, 1000 + nm.length)));
const GOLD_FUT = '495213';

/** Rows each tagged query returns, per scenario. */
const FIXTURES: Record<string, Record<Scenario, Rows>> = {
  'candles-1m-index': { fresh: [{ last: ago(4) }], stale: [{ last: ago(20) }] },
  'candles-1m-mcx': { fresh: [{ token: '576264', last: ago(4) }], stale: [{ token: '576264', last: ago(20) }] },
  'index-bars-stored': { fresh: [{ bars: BigInt(3000), last: ago(1) }], stale: [{ bars: BigInt(0), last: null }] },
  'hub-fixup-1d': {
    fresh: indexTokens.map((token) => ({ token, last: TUE_MIDNIGHT })),
    stale: indexTokens.map((token) => ({ token, last: new Date('2026-09-30T18:30:00Z') })),
  },
  'hub-fixup-1h': {
    fresh: indexTokens.map((token) => ({ token, last: new Date(TUE_MIDNIGHT.getTime() + 15 * 60 * MIN) })),
    stale: indexTokens.map((token) => ({ token, last: new Date('2026-10-08T17:30:00Z') })),
  },
  'legacy-candles-1d': { fresh: [{ last: TUE_MIDNIGHT }], stale: [{ last: ist('2026-11-20T00:00:00') }] },
  'option-chain': { fresh: [{ last: ago(2), rows: BigInt(500) }], stale: [{ last: null, rows: BigInt(0) }] },
  'nifty-oi-history': { fresh: [{ last: ist('2026-12-01T15:35:00') }], stale: [{ last: ist('2026-11-27T15:35:00') }] },
  'mbm-predictions': { fresh: [{ n: BigInt(73) }], stale: [{ n: BigInt(0) }] },
  'news-ingest': { fresh: [{ last: ago(10) }], stale: [{ last: ago(600) }] },
  'news-engine-grades': {
    fresh: [{ kind: 'rates', closed: BigInt(20), no_data: BigInt(3) }, { kind: 'flows', closed: BigInt(4), no_data: BigInt(4) }],
    stale: [{ kind: 'rates', closed: BigInt(20), no_data: BigInt(15) }, { kind: 'flows', closed: BigInt(12), no_data: BigInt(2) }],
  },
  'news-sentiment': {
    fresh: [{ articles: BigInt(50), calls: BigInt(20), ok: BigInt(20) }],
    stale: [{ articles: BigInt(50), calls: BigInt(6), ok: BigInt(0) }],
  },
  'desk-run-recent': {
    fresh: [{ last: ago(3), started: BigInt(40), errors: BigInt(0), aiRunsToday: BigInt(40) }],
    stale: [{ last: ago(50), started: BigInt(5), errors: BigInt(3), aiRunsToday: BigInt(40) }],
  },
  'desk-cap': { fresh: [{ aiRunsToday: BigInt(40) }], stale: [{ aiRunsToday: BigInt(40) }] },
  'desk-run-unfinished': { fresh: [{ n: BigInt(0), oldest: null }], stale: [{ n: BigInt(2), oldest: ago(3000) }] },
  'level-book': {
    fresh: [{ startedAt: ago(2), underlying: 'NIFTY', levels: 6 }, { startedAt: ago(2), underlying: 'CRUDEOIL', levels: 4 }],
    stale: [{ startedAt: ago(2), underlying: 'NIFTY', levels: 6 }, { startedAt: ago(2), underlying: 'GOLD', levels: 0 }],
  },
  'sentinel-cadence': {
    fresh: [{ id: 't1', symbol: 'NIFTY08DEC2625750PE', exchange: 'NFO', entryTime: ago(90), promptVersion: AGENT, last: ago(3) }],
    // A code-rule row 2 min ago and a desk row 1 min ago are NOT looks; the agent's last look is 25 min old.
    stale: [
      { id: 't1', symbol: 'NIFTY08DEC2625750PE', exchange: 'NFO', entryTime: ago(90), promptVersion: AGENT, last: ago(25) },
      { id: 't1', symbol: 'NIFTY08DEC2625750PE', exchange: 'NFO', entryTime: ago(90), promptVersion: 'rule:floor-hard/1', last: ago(2) },
      { id: 't1', symbol: 'NIFTY08DEC2625750PE', exchange: 'NFO', entryTime: ago(90), promptVersion: 'desk-manager/1', last: ago(1) },
    ],
  },
  'exit-daily-cap': {
    fresh: [{ n: BigInt(0), last: null, symbols: BigInt(0) }],
    stale: [{ n: BigInt(12), last: ago(5), symbols: BigInt(1) }],
  },
  'exit-stuck': { fresh: [{ n: BigInt(0), oldest: null }], stale: [{ n: BigInt(1), oldest: ago(60 * 24 * 40) }] },
  'telegram-fresh': { fresh: [{ last: ago(5), lastPosted: ago(5) }], stale: [{ last: ago(120), lastPosted: ago(120) }] },
  'signal-classified': {
    fresh: [{ total: BigInt(30), unclassed: BigInt(0) }],
    stale: [{ total: BigInt(30), unclassed: BigInt(4) }],
  },
  'job-runs': {
    // ran this morning (Wed 08:00) → nothing missed
    fresh: [...weekdayDaily('core-mtf-interest'), jobSlot('core-mtf-interest', '2026-12-02T08:00:30')],
    // last ran Friday: Mon, Tue and Wed 08:00 missed
    stale: weekdayDaily('core-mtf-interest'),
  },
  'job-runs-rerun': { fresh: [], stale: [] },
  'rerun-actions': { fresh: [], stale: [] },
  'output-count': {
    fresh: [{ startedAt: ist('2026-12-02T00:15:00'), outputCount: 81 }],
    stale: [{ startedAt: ist('2026-12-02T00:15:00'), outputCount: 0 }],
  },
  'billing-sweep': {
    fresh: [{ outcome: 'SUCCESS', startedAt: ist('2026-12-02T02:00:00'), error: null }],
    stale: [{ outcome: 'FAILED', startedAt: ist('2026-12-02T02:00:00'), error: 'Cannot set the key "tenant". No CLS context available' }],
  },
  'self-review-run': {
    fresh: [{ status: 'DONE', error: null, sessionDate: '2026-12-01', startedAt: ist('2026-12-02T00:30:00') }],
    stale: [{ status: 'DONE', error: 'diagnosis: reply stopped: max_tokens', sessionDate: '2026-12-01', startedAt: ist('2026-12-02T00:30:00') }],
  },
  'self-review-diagnose': {
    fresh: [{ stopReason: 'end_turn', outputTokens: 9000, createdAt: ist('2026-12-02T00:31:00') }],
    stale: [{ stopReason: 'max_tokens', outputTokens: 3000, createdAt: ist('2026-12-02T00:31:00') }],
  },
  'fix-tickets': { fresh: [{ n: BigInt(0), oldest: null, cost: 0 }], stale: [{ n: BigInt(14), oldest: ago(60 * 24 * 20), cost: 100000 }] },
  'swing-plan': { fresh: [{ last: '20261201' }], stale: [{ last: '20261130' }] },
  'exit-noise': { fresh: [{ total: BigInt(66), missing: BigInt(0) }], stale: [{ total: BigInt(66), missing: BigInt(9) }] },
  'ai-failure-trading': {
    fresh: [{ job: 'desk.manager', calls: BigInt(20), errors: BigInt(0), maxErrorClass: null }],
    stale: [{ job: 'desk.manager', calls: BigInt(20), errors: BigInt(5), maxErrorClass: 'BadRequestError' }],
  },
  'ai-failure-other': {
    fresh: [{ job: 'news.sentiment', calls: BigInt(30), errors: BigInt(1), maxErrorClass: 'TimeoutError' }],
    stale: [{ job: 'news.sentiment', calls: BigInt(30), errors: BigInt(9), maxErrorClass: 'TimeoutError' }],
  },
  'telegram-outbox': {
    fresh: [{ total: BigInt(10), failed: BigInt(0), lastFailedAt: null, lastError: null }],
    stale: [{ total: BigInt(10), failed: BigInt(2), lastFailedAt: ago(30), lastError: 'ETIMEDOUT' }],
  },
  // F10 outcome contracts
  'reentry-signals': {
    fresh: [{ signals: BigInt(14), entries: BigInt(1), underlyings: BigInt(3), lastSignalAt: ago(5) }],
    stale: [{ signals: BigInt(14), entries: BigInt(0), underlyings: BigInt(3), lastSignalAt: ago(5) }],
  },
  'gate-blocks': {
    fresh: [{ underlying: 'GOLD', blocks: BigInt(20), limits: 'JUDGE' }, { underlying: 'NIFTY', blocks: BigInt(3), limits: 'MAX_PER_DAY' }],
    stale: [{ underlying: 'GOLD', blocks: BigInt(21), limits: 'JUDGE,MAX_PER_DAY' }, { underlying: 'NIFTY', blocks: BigInt(3), limits: 'MAX_PER_DAY' }],
  },
  'flat-feed-index': {
    fresh: indexMoving(),
    // NIFTY's closes identical 10:50–10:59 IST (10 consecutive minutes, continuous session)
    stale: [
      ...indexMoving().filter((r) => r.token !== IDX('NIFTY').token),
      ...lineBars(IDX('NIFTY').exchange, IDX('NIFTY').token, '2026-12-02T10:30:00', [...moving(20, 25900), ...flat(10)]),
    ],
  },
  'flat-feed-mcx': {
    fresh: lineBars('MCX', GOLD_FUT, '2026-12-02T10:30:00', moving(30, 131000), 'GOLD'),
    // GOLD's closes identical 10:50–10:59 IST (so the generic stale → RED check covers the MCX query too)
    stale: lineBars('MCX', GOLD_FUT, '2026-12-02T10:30:00', [...moving(20, 131000), ...flat(10, 131250)], 'GOLD'),
  },
  // M1 Task 26 plan result alarms (TRADE_PLANS=shadow, TRADE_PLAN_REENTRY=paper below); edge cases in plans.spec.ts
  'plan-silent': {
    fresh: [{ id: 'plan-1', underlying: 'NIFTY', status: 'WATCHING', mode: 'shadow', venue: 'NSE', lastLookAt: ago(10), createdAt: ago(300) }],
    stale: [{ id: 'plan-1', underlying: 'NIFTY', status: 'WATCHING', mode: 'shadow', venue: 'NSE', lastLookAt: ago(45), createdAt: ago(300) }],
  },
  'plan-waits-met': {
    fresh: [{ waitsMet: BigInt(3), plans: BigInt(2), lastMetAt: ago(5), paperLegs: BigInt(1), liveLegs: BigInt(0) }],
    stale: [{ waitsMet: BigInt(3), plans: BigInt(2), lastMetAt: ago(5), paperLegs: BigInt(0), liveLegs: BigInt(0) }],
  },
  'plan-order-gate-blocks': {
    fresh: [{ blocks: BigInt(5), underlyings: BigInt(2), names: 'GOLD,NIFTY', lastAt: ago(3) }],
    stale: [{ blocks: BigInt(6), underlyings: BigInt(2), names: 'GOLD,NIFTY', lastAt: ago(3) }],
  },
  'plan-scheduler-heartbeat': {
    fresh: [{ venue: 'NSE', plans: BigInt(2), heartbeatAt: ago(10) }],
    stale: [{ venue: 'NSE', plans: BigInt(2), heartbeatAt: ago(40) }],
  },
};

const sqlOf = (strings: TemplateStringsArray | string[]) => Array.from(strings).join('?');
const tagOf = (sql: string) => /\/\*\s*ops:([a-z0-9-]+)\s*\*\//.exec(sql)?.[1] ?? null;

function prismaFor(fixtures: Record<string, Rows>, seen: string[] = []) {
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
    const sql = sqlOf(strings);
    seen.push(sql);
    const tag = tagOf(sql);
    if (!tag || !fixtures[tag]) throw new Error(`no fixture for query tag ${tag}: ${sql.slice(0, 120)}`);
    return fixtures[tag];
  });
  return { $queryRaw } as unknown as ProbeDeps['prisma'];
}

function deps(scenario: Scenario, seen: string[] = [], now: Date = NOW, override: Record<string, Rows> = {}): ProbeDeps {
  const fixtures = Object.fromEntries(Object.entries(FIXTURES).map(([k, v]) => [k, v[scenario]]));
  return { prisma: prismaFor({ ...fixtures, ...override }, seen), now };
}

const calls = (d: ProbeDeps) => (d.prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw.mock.calls.length;

const ENV_KEYS = ['DESK_MANAGER', 'DESK_MANAGER_MAX_CALLS', 'AI_AUTO_EXIT_HOLD', 'HUB_MCX_LATE_CLOSE', 'SENTINEL_LIVE_MAX_GAP_MIN', 'HUB_OWNER_USER_ID', 'OPS_RETIRED_JOBS', 'NEWS_ENGINE', 'TRADE_PLANS', 'TRADE_PLAN_REENTRY', 'SWING_PLAN'] as const;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.DESK_MANAGER = 'live';
  for (const k of ENV_KEYS.slice(1)) delete process.env[k];
  process.env.HUB_OWNER_USER_ID = 'owner-1';
  process.env.NEWS_ENGINE = 'shadow';
  process.env.TRADE_PLANS = 'shadow';
  process.env.TRADE_PLAN_REENTRY = 'paper';
  process.env.SWING_PLAN = 'paper';
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const hasNumbers = (n: Record<string, unknown>) => Object.values(n).some((v) => typeof v === 'number' || typeof v === 'string');
const byId = (id: string): HealthContract => {
  const c = HEALTH_CONTRACTS.find((x) => x.id === id);
  if (!c) throw new Error(`no contract ${id}`);
  return c;
};

/** Contracts whose probe reads no table (judged by date only), tested on their own below. */
const NO_DB = new Set(['infra.holiday-calendar-present']);

describe('HEALTH_CONTRACTS registry', () => {
  it('has unique ids', () => {
    const ids = HEALTH_CONTRACTS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("names only repair ids Task 4's buildRepairs provides", () => {
    expect([...KNOWN_REPAIR_IDS].sort()).toEqual([...REPAIR_IDS].sort());
    for (const c of HEALTH_CONTRACTS) for (const r of c.repairs) expect(REPAIR_IDS).toContain(r);
  });

  it('uses the severity re-alert minutes', () => {
    for (const c of HEALTH_CONTRACTS) expect(c.realertMin).toBe(REALERT_MIN[c.severity]);
  });

  it('covers every contract the brief requires', () => {
    const ids = HEALTH_CONTRACTS.map((c) => c.id);
    const required = [
      'data.candles-1m-fresh.NIFTY',
      'data.candles-1m-fresh.CRUDEOILM',
      'data.index-bars-stored.MIDCPNIFTY',
      'data.index-bars-stored.BANKEX',
      'data.hub-fixup-1d',
      'data.hub-fixup-1h',
      'data.option-chain-fresh.CRUDEOILM',
      'data.option-chain-fresh.COPPER',
      'trading.level-book-present',
      'trading.desk-run-recent',
      'trading.desk-run-unfinished',
      'trading.sentinel-look-cadence',
      'trading.telegram-reader-receiving',
      'jobs.self-review-diagnosis-complete',
      'jobs.fix-tickets-not-stale',
      'jobs.job-runs-succeed',
      'jobs.output-count.hub-candle-fixup',
      'jobs.output-count.oi-history-backfill',
      'jobs.output-count.self-review',
      'jobs.billing-sweep-succeeds',
      'jobs.swing-plan-processed',
      'data.news-sentiment-up',
      'data.news-engine-grades-no-data',
      'infra.ai-calls-failure-rate.trading',
      'trading.exit-daily-cap-skips',
      'infra.telegram-outbox-delivered',
      'infra.holiday-calendar-present',
      'trading.reentry-signals-no-entries',
      'trading.gate-blocks-high',
      'data.flat-feed-continuous',
    ];
    for (const id of required) expect(ids).toContain(id);
  });

  it('drops the host-side mbm-export job (not an app cron)', () => {
    expect(HEALTH_CONTRACTS.map((c) => c.id)).not.toContain('jobs.output-count.mbm-export');
  });

  it('builds MCX candle freshness from HUB_LINE_FUTURES (default list: no COPPER line)', () => {
    const mcx = HEALTH_CONTRACTS.filter((c) => c.id.startsWith('data.candles-1m-fresh.') && c.when === 'mcx-session').map((c) => c.id);
    expect(mcx.sort()).toEqual(['CRUDEOIL', 'CRUDEOILM', 'GOLD', 'SILVER', 'NATURALGAS'].map((n) => `data.candles-1m-fresh.${n}`).sort());
  });

  it('judges exits and trading-agent AI failures only while a venue is open', () => {
    expect(byId('trading.exit-daily-cap-skips').when).toBe('any-venue');
    expect(byId('infra.ai-calls-failure-rate.trading').when).toBe('any-venue');
  });

  it('desk-run-recent does not offer mark-stuck-desk-run', () => {
    expect(byId('trading.desk-run-recent').repairs).not.toContain('mark-stuck-desk-run');
  });

  it('has a purpose, module and files on every contract', () => {
    for (const c of HEALTH_CONTRACTS) {
      expect(c.purpose.length).toBeGreaterThan(10);
      expect(c.module).toBeTruthy();
      expect(c.files.length).toBeGreaterThan(0);
    }
  });
});

describe.each(HEALTH_CONTRACTS.filter((c) => !NO_DB.has(c.id)).map((c) => [c.id, c] as [string, HealthContract]))('%s', (_id, contract) => {
  it('is GREEN on fresh data', async () => {
    const r = await contract.probe(deps('fresh'));
    expect({ status: r.status, note: r.note }).toEqual({ status: 'GREEN', note: expect.any(String) });
  });

  it('is RED on stale data, with the numbers present', async () => {
    const r = await contract.probe(deps('stale'));
    expect(r.status).toBe('RED');
    expect(hasNumbers(r.numbers)).toBe(true);
    expect(r.note.length).toBeGreaterThan(0);
  });

  it('only reads (every query is a single tagged SELECT)', async () => {
    const seen: string[] = [];
    await contract.probe(deps('fresh', seen));
    expect(seen.length).toBeGreaterThan(0);
    for (const sql of seen) {
      expect(sql).toMatch(/^\s*\/\*\s*ops:[a-z0-9-]+\s*\*\/\s*SELECT\b/);
      expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|GRANT)\b/i);
    }
  });
});

describe('probe edge cases', () => {
  it('news-engine-grades-no-data: DATA, re-alert 120 min, always', () => {
    const c = byId('data.news-engine-grades-no-data');
    expect({ severity: c.severity, realertMin: c.realertMin, when: c.when }).toEqual({ severity: 'DATA', realertMin: 120, when: 'always' });
  });

  it('news-engine-grades-no-data: RED names the kind over 50 % no-data with its numbers; a kind under 10 views is not judged', async () => {
    const r = await byId('data.news-engine-grades-no-data').probe(deps('stale'));
    expect(r.status).toBe('RED');
    expect(r.numbers).toMatchObject({ 'rates.closed': 20, 'rates.noData': 15, 'flows.closed': 12, 'flows.noData': 2 });
    expect(r.note).toMatch(/rates 15\/20/);
    expect(r.note).not.toMatch(/flows/);
    // fresh: rates 3/20, flows 4/4 (under 10 views) → GREEN
    expect((await byId('data.news-engine-grades-no-data').probe(deps('fresh'))).status).toBe('GREEN');
    // exactly half is not over half
    const half = await byId('data.news-engine-grades-no-data').probe(deps('stale', [], NOW, { 'news-engine-grades': [{ kind: 'rates', closed: BigInt(10), no_data: BigInt(5) }] }));
    expect(half.status).toBe('GREEN');
  });

  it('news-engine-grades-no-data is GREEN without querying when NEWS_ENGINE=off (or unset)', async () => {
    for (const v of ['off', undefined]) {
      if (v === undefined) delete process.env.NEWS_ENGINE;
      else process.env.NEWS_ENGINE = v;
      try {
        const seen: string[] = [];
        const r = await byId('data.news-engine-grades-no-data').probe(deps('stale', seen));
        expect(r.status).toBe('GREEN');
        expect(r.note).toMatch(/NEWS_ENGINE off/);
        expect(seen).toHaveLength(0);
      } finally {
        process.env.NEWS_ENGINE = 'shadow';
      }
    }
  });

  it('candles freshness: limit 5 min, numbers carry the exchange', async () => {
    const r = await byId('data.candles-1m-fresh.NIFTY').probe(deps('fresh'));
    expect(r.status).toBe('GREEN');
    expect(r.numbers).toMatchObject({ exchange: 'NSE', maxMin: 5 });
    const m = await byId('data.candles-1m-fresh.CRUDEOIL').probe(deps('stale'));
    expect(m.numbers).toMatchObject({ exchange: 'MCX' });
  });

  it('candles freshness is GREEN in the first minutes after the open', async () => {
    const r = await byId('data.candles-1m-fresh.NIFTY').probe(deps('stale', [], ist('2026-12-02T09:17:00')));
    expect(r.status).toBe('GREEN');
  });

  it('desk-run-recent is GREEN without querying when DESK_MANAGER=off', async () => {
    process.env.DESK_MANAGER = 'off';
    try {
      const seen: string[] = [];
      const r = await byId('trading.desk-run-recent').probe(deps('stale', seen));
      expect(r.status).toBe('GREEN');
      expect(seen).toHaveLength(0);
    } finally {
      process.env.DESK_MANAGER = 'live';
    }
  });

  it('desk-run-recent is GREEN when the desk hit its daily AI call cap', async () => {
    process.env.DESK_MANAGER_MAX_CALLS = '40';
    try {
      const r = await byId('trading.desk-run-recent').probe(deps('stale'));
      expect(r.status).toBe('GREEN');
      expect(r.numbers).toMatchObject({ aiRunsToday: 40, maxCalls: 40 });
    } finally {
      delete process.env.DESK_MANAGER_MAX_CALLS;
    }
  });

  it('level-book: names in missing/underlyings, counts apart', async () => {
    const r = await byId('trading.level-book-present').probe(deps('stale'));
    expect(r.numbers).toMatchObject({ missing: 'GOLD', missingCount: 1, underlyings: 'NIFTY,GOLD', underlyingCount: 2 });
  });

  it('level-book: RED when no desk packet in 30 min while the desk runs', async () => {
    const r = await byId('trading.level-book-present').probe(deps('fresh', [], NOW, { 'level-book': [] }));
    expect(r.status).toBe('RED');
  });

  it('level-book: GREEN with no packet in the 30-min warm-up after the first venue opens', async () => {
    const r = await byId('trading.level-book-present').probe(deps('fresh', [], ist('2026-12-02T09:20:00'), { 'level-book': [] }));
    expect(r.status).toBe('GREEN');
    expect(r.note).toContain('desk-run-recent covers absence');
  });

  it('level-book: GREEN with no packet when the desk hit its daily cap', async () => {
    process.env.DESK_MANAGER_MAX_CALLS = '40';
    try {
      const r = await byId('trading.level-book-present').probe(deps('fresh', [], NOW, { 'level-book': [] }));
      expect(r.status).toBe('GREEN');
      expect(r.note).toContain('desk-run-recent covers absence');
    } finally {
      delete process.env.DESK_MANAGER_MAX_CALLS;
    }
  });

  it('desk-run-recent counts the cap for the owner only, and is GREEN with no owner set', async () => {
    const seen: string[] = [];
    await byId('trading.desk-run-recent').probe(deps('fresh', seen));
    expect(seen.join('\n')).toMatch(/user_id = \?/);
    delete process.env.HUB_OWNER_USER_ID;
    try {
      const none: string[] = [];
      const r = await byId('trading.desk-run-recent').probe(deps('stale', none));
      expect(r.status).toBe('GREEN');
      expect(none).toHaveLength(0);
    } finally {
      process.env.HUB_OWNER_USER_ID = 'owner-1';
    }
  });

  it('level-book: GREEN with no packet when the desk is off', async () => {
    process.env.DESK_MANAGER = 'off';
    try {
      const r = await byId('trading.level-book-present').probe(deps('fresh', [], NOW, { 'level-book': [] }));
      expect(r.status).toBe('GREEN');
    } finally {
      process.env.DESK_MANAGER = 'live';
    }
  });

  it('sentinel cadence ignores a position on the owner hold list', async () => {
    process.env.AI_AUTO_EXIT_HOLD = 'NIFTY08DEC2625750PE';
    try {
      const r = await byId('trading.sentinel-look-cadence').probe(deps('stale'));
      expect(r.status).toBe('GREEN');
      expect(r.numbers.held).toBe(1);
    } finally {
      delete process.env.AI_AUTO_EXIT_HOLD;
    }
  });

  it('sentinel cadence: limit is SENTINEL_LIVE_MAX_GAP_MIN + 3', async () => {
    process.env.SENTINEL_LIVE_MAX_GAP_MIN = '30';
    try {
      const r = await byId('trading.sentinel-look-cadence').probe(deps('stale'));
      expect(r.status).toBe('GREEN');
      expect(r.numbers.maxMin).toBe(33);
    } finally {
      delete process.env.SENTINEL_LIVE_MAX_GAP_MIN;
    }
    const d = await byId('trading.sentinel-look-cadence').probe(deps('fresh'));
    expect(d.numbers.maxMin).toBe(13);
  });

  it('sentinel cadence: SENTINEL_LIVE_MAX_GAP_MIN=0 (off) is GREEN', async () => {
    process.env.SENTINEL_LIVE_MAX_GAP_MIN = '0';
    try {
      const r = await byId('trading.sentinel-look-cadence').probe(deps('stale'));
      expect(r.status).toBe('GREEN');
    } finally {
      delete process.env.SENTINEL_LIVE_MAX_GAP_MIN;
    }
  });

  it('sentinel cadence: an agent look 12 min ago is within 10 + 3', async () => {
    const rows = [{ id: 't1', symbol: 'X', exchange: 'NFO', entryTime: ago(90), promptVersion: AGENT, last: ago(12) }];
    const r = await byId('trading.sentinel-look-cadence').probe(deps('fresh', [], NOW, { 'sentinel-cadence': rows }));
    expect(r.status).toBe('GREEN');
  });

  it('output-count skips a run after a non-trading day', async () => {
    const r = await byId('jobs.output-count.oi-history-backfill').probe(
      deps('fresh', [], ist('2026-11-29T12:00:00'), { 'output-count': [{ startedAt: ist('2026-11-29T01:30:00'), outputCount: 0 }] }),
    );
    expect(r.status).toBe('GREEN');
  });

  it('output-count is RED when the job never recorded a SUCCESS', async () => {
    const r = await byId('jobs.output-count.self-review').probe(deps('fresh', [], NOW, { 'output-count': [] }));
    expect(r.status).toBe('RED');
  });

  it('job-runs: a weekday daily job last run Friday is RED on Tuesday 10:00', async () => {
    const r = await byId('jobs.job-runs-succeed').probe(deps('stale', [], ist('2026-12-01T10:00:00')));
    expect(r.status).toBe('RED');
    expect(String(r.numbers.lateJobs)).toContain('core-mtf-interest');
  });

  it('job-runs: the same job is GREEN on Monday 08:30 (one slot, not yet over)', async () => {
    const r = await byId('jobs.job-runs-succeed').probe(deps('stale', [], ist('2026-11-30T08:30:00')));
    expect(r.status).toBe('GREEN');
  });

  it('job-runs gives a Tue–Sat nightly job the weekend', async () => {
    const rows = datesFrom('2026-11-03', 26, [2, 3, 4, 5, 6]).map((d) => jobSlot('hub-candle-fixup', `${d}T00:15:00`));
    for (const at of ['2026-11-30T23:00:00', '2026-12-01T00:14:00']) {
      const r = await byId('jobs.job-runs-succeed').probe(deps('fresh', [], ist(at), { 'job-runs': rows }));
      expect(r.status).toBe('GREEN');
    }
  });

  it('job-runs judges every job in the 8-day lookback (no 48 h HAVING)', async () => {
    const seen: string[] = [];
    await byId('jobs.job-runs-succeed').probe(deps('fresh', seen));
    expect(seen.join('\n')).not.toMatch(/HAVING/i);
  });

  it('job-runs: an orphaned RUNNING row is not a death; a young RUNNING row covers a long run', async () => {
    const tue = ist('2026-12-01T10:00:00');
    const healthy = [
      ...weekdayDaily('core-mtf-interest'),
      jobSlot('core-mtf-interest', '2026-11-30T08:00:30'),
      jobSlot('core-mtf-interest', '2026-12-01T08:00:30'),
      jobSlot('core-mtf-interest', '2026-11-28T13:31:00', 'running'),
    ];
    expect((await byId('jobs.job-runs-succeed').probe(deps('fresh', [], tue, { 'job-runs': healthy }))).status).toBe('GREEN');
    const running = [...weekdayDaily('core-mtf-interest'), jobSlot('core-mtf-interest', '2026-12-01T09:40:00', 'running')];
    expect((await byId('jobs.job-runs-succeed').probe(deps('fresh', [], tue, { 'job-runs': running }))).status).toBe('GREEN');
  });

  it('job-runs: learns from 30 days, so a daily job stopped 7 (or 20) days ago stays RED', async () => {
    // weekday 08:00 job over Oct 26 – Nov 25, last run Wed 11-25
    const stopped7 = datesFrom('2026-10-26', 31, WEEKDAYS).map((d) => jobSlot('core-recon-nightly', `${d}T08:00:30`));
    const r7 = await byId('jobs.job-runs-succeed').probe(deps('fresh', [], ist('2026-12-02T11:00:00'), { 'job-runs': stopped7 }));
    expect(r7.status).toBe('RED');
    // last run 11-11: nothing of it is inside the 8-day judging window, yet it is still RED
    const stopped20 = datesFrom('2026-11-02', 10, WEEKDAYS).map((d) => jobSlot('core-recon-nightly', `${d}T08:00:30`));
    const r20 = await byId('jobs.job-runs-succeed').probe(deps('fresh', [], ist('2026-12-01T11:00:00'), { 'job-runs': stopped20 }));
    expect(r20.status).toBe('RED');
  });

  it('job-runs: a weekly job is judged, RED once its slot is missed', async () => {
    // Sunday 23:00 weekly report, last run Sun 11-22
    const weekly = datesFrom('2026-11-01', 22, [0]).map((d) => jobSlot('weekly-report', `${d}T23:00:10`));
    const before = await byId('jobs.job-runs-succeed').probe(deps('fresh', [], ist('2026-11-29T22:00:00'), { 'job-runs': weekly }));
    expect(before.status).toBe('GREEN');
    const after = await byId('jobs.job-runs-succeed').probe(deps('fresh', [], ist('2026-11-30T01:00:00'), { 'job-runs': weekly }));
    expect(after.status).toBe('RED');
  });

  it('job-runs: two days of 16:00 ops-manager reruns do not create a 16:00 slot', () => {
    const rows = [
      ...weekdayDaily('hub-candle-fixup'),
      jobSlot('hub-candle-fixup', '2026-11-16T16:00:20', 'triggered'),
      jobSlot('hub-candle-fixup', '2026-11-23T16:00:20', 'triggered'),
    ];
    const schedule = learnSchedule(rows as never);
    expect(schedule.has('1:16')).toBe(false);
    expect(schedule.has('1:8')).toBe(true);
  });

  it('job-runs: stray runs on two different weekdays do not create a slot', () => {
    const rows = [
      ...weekdayDaily('hub-candle-fixup'),
      jobSlot('hub-candle-fixup', '2026-11-16T16:00:20'),
      jobSlot('hub-candle-fixup', '2026-11-24T16:00:20'),
    ];
    const schedule = learnSchedule(rows as never);
    expect(schedule.has('1:16')).toBe(false);
    expect(schedule.has('2:16')).toBe(false);
  });

  it('job-runs reads rerun actions, converts timestamptz explicitly, and aggregates by IST date/weekday/hour', async () => {
    const seen: string[] = [];
    await byId('jobs.job-runs-succeed').probe(deps('fresh', seen));
    const sql = seen.join('\n');
    expect(sql).toMatch(/ops_actions/);
    expect(sql).toMatch(/rerun-job:/);
    expect(sql).toMatch(/AT TIME ZONE 'UTC'/);
    expect(sql).toMatch(/GROUP BY 1, 2, 3, 4/);
  });

  it('triggeredBy: a run starting 40 s BEFORE its ops_actions row (stamped after the repair returns) is the rerun', () => {
    const at = ist('2026-11-24T16:01:00');
    const actions = [{ repairId: 'rerun-job:hub-candle-fixup', at }];
    const run = (s: string, name = 'hub-candle-fixup') => ({ name, startedAt: ist(s), outcome: 'SUCCESS' });
    expect(isRerunTriggered(run('2026-11-24T16:00:20'), actions)).toBe(true);
    expect(isRerunTriggered(run('2026-11-24T16:01:00'), actions)).toBe(true);
    // the Class.method name of the same alias matches too
    expect(isRerunTriggered(run('2026-11-24T16:00:20', 'MarketHubService.nightlyCandleFixup'), actions)).toBe(true);
    expect(isRerunTriggered(run('2026-11-24T15:57:30'), actions)).toBe(false); // > 3 min before
    expect(isRerunTriggered(run('2026-11-24T16:01:30'), actions)).toBe(false); // after the action
    expect(isRerunTriggered(run('2026-11-24T16:00:20', 'billing-sweep'), actions)).toBe(false); // other job
  });

  it('job-runs: rerun-set runs are judged from raw rows + actions — reruns teach nothing, still count as success', async () => {
    const tue = ist('2026-12-01T10:00:00');
    const raw = [
      ...datesFrom('2026-11-03', 26, [2, 3, 4, 5, 6]).map((d) => ({ name: 'hub-candle-fixup', startedAt: ist(`${d}T00:15:00`), outcome: 'SUCCESS' })),
      // two Monday 16:00 reruns by the ops manager, 40 s before their action rows
      { name: 'hub-candle-fixup', startedAt: ist('2026-11-16T16:00:20'), outcome: 'SUCCESS' },
      { name: 'hub-candle-fixup', startedAt: ist('2026-11-23T16:00:20'), outcome: 'SUCCESS' },
    ];
    const actions = [
      { repairId: 'rerun-job:hub-candle-fixup', at: ist('2026-11-16T16:01:00') },
      { repairId: 'rerun-job:hub-candle-fixup', at: ist('2026-11-23T16:01:00') },
    ];
    const slots = rerunSlotRows(raw, actions);
    expect(learnSchedule(slots).has('1:16')).toBe(false);
    // Mon 11-30 16:00 is not a slot, so a Tuesday check with the nightly on time is GREEN
    const r = await byId('jobs.job-runs-succeed').probe(
      deps('fresh', [], tue, { 'job-runs': [], 'job-runs-rerun': raw, 'rerun-actions': actions }),
    );
    expect(r.status).toBe('GREEN');
    // without the action rows those two reruns WOULD form a Monday 16:00 slot
    expect(learnSchedule(rerunSlotRows(raw, [])).has('1:16')).toBe(true);
  });

  it('job-runs: a retired job (RETIRED_JOB_NAMES or OPS_RETIRED_JOBS) is never judged', async () => {
    expect(Array.isArray(RETIRED_JOB_NAMES)).toBe(true);
    process.env.OPS_RETIRED_JOBS = ' other-job , core-mtf-interest ';
    try {
      const r = await byId('jobs.job-runs-succeed').probe(deps('stale'));
      expect(r.status).toBe('GREEN');
      expect(r.numbers.retired).toBe(1);
    } finally {
      delete process.env.OPS_RETIRED_JOBS;
    }
  });

  it("job-runs: the period comes from the job's own history span, not a fixed 30 d", async () => {
    // a 15-min job seen only since Wed 11-18 00:00 (4 runs an hour, every weekday-hour twice), last success
    // Tue 12-01 23:00; RUNNING since 10:00 today
    const rows: Rows = [];
    for (const d of datesFrom('2026-11-18', 14, [0, 1, 2, 3, 4, 5, 6])) {
      for (let h = 0; h < 24; h++) {
        const at = `${d}T${String(h).padStart(2, '0')}:00:30`;
        rows.push({ ...jobSlot('core-skip-followup', at), ok: BigInt(4), learn: BigInt(4) });
      }
    }
    rows.push(jobSlot('core-skip-followup', '2026-12-02T10:00:00', 'running'));
    // own span ≈ 14.5 d / 1344 runs ≈ 15.5 min ⇒ grace 31 min: a RUNNING row an hour old does not cover 10 missed
    // hours (a fixed 30 d / 1344 ≈ 32 min period would give 64 min and wrongly cover it)
    const r = await byId('jobs.job-runs-succeed').probe(deps('fresh', [], NOW, { 'job-runs': rows }));
    expect(r.status).toBe('RED');
  });

  it('self-review: numbers carry session/sessionDate; RED when the last closed session has no diagnose call', async () => {
    const r = await byId('jobs.self-review-diagnosis-complete').probe(deps('fresh'));
    expect(r.numbers).toMatchObject({ session: '2026-12-01', sessionDate: '2026-12-01' });
    const none = await byId('jobs.self-review-diagnosis-complete').probe(deps('fresh', [], NOW, { 'self-review-diagnose': [] }));
    expect(none.status).toBe('RED');
  });

  it('nifty-oi-history runs its SQL at most every 30 min (per prisma)', async () => {
    const d = deps('fresh');
    const c = byId('data.nifty-oi-history-current');
    await c.probe(d);
    await c.probe({ ...d, now: new Date(NOW.getTime() + 10 * MIN) });
    expect(calls(d)).toBe(1);
    await c.probe({ ...d, now: new Date(NOW.getTime() + 31 * MIN) });
    expect(calls(d)).toBe(2);
  });

  it('ai failure numbers name the max error class', async () => {
    const r = await byId('infra.ai-calls-failure-rate.trading').probe(deps('stale'));
    expect(r.numbers.maxErrorClass).toBe('BadRequestError');
  });

  it('I2: ai failure rate leaves by-design skips (AgentBusyError, AiQueueTimeout) out of calls, errors and the max class', async () => {
    expect([...AI_SKIP_ERROR_CLASSES].sort()).toEqual(['AgentBusyError', 'AiQueueTimeout']);
    for (const id of ['infra.ai-calls-failure-rate.trading', 'infra.ai-calls-failure-rate.other']) {
      const seen: Array<{ sql: string; values: unknown[] }> = [];
      const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        seen.push({ sql: sqlOf(strings), values });
        // The SQL already split skips out: 20 real attempts, 0 errors, 12 busy skips (reported, not judged).
        return [{ job: 'desk.manager', calls: BigInt(20), errors: BigInt(0), skipped: BigInt(12), maxErrorClass: null }];
      });
      const r = await byId(id).probe({ prisma: { $queryRaw } as never, now: NOW });
      expect(r.status).toBe('GREEN');
      expect(r.numbers.skipped1h).toBe(12);
      const { sql, values } = seen[0];
      // calls / errors / maxErrorClass are each filtered to non-skip rows (NULL errorClass = a success, kept).
      expect(sql).toMatch(/count\(\*\) FILTER \(WHERE "errorClass" IS NULL OR NOT \("errorClass" = ANY\(\?\)\)\) AS calls/);
      expect(sql).toMatch(/count\("errorClass"\) FILTER \(WHERE NOT \("errorClass" = ANY\(\?\)\)\) AS errors/);
      expect(sql).toMatch(/count\(\*\) FILTER \(WHERE "errorClass" = ANY\(\?\)\) AS skipped/);
      expect(sql).toMatch(/max\("errorClass"\) FILTER \(WHERE NOT \("errorClass" = ANY\(\?\)\)\) AS "maxErrorClass"/);
      const lists = values.filter(Array.isArray);
      expect(lists.length).toBe(4);
      for (const l of lists) expect(l).toEqual([...AI_SKIP_ERROR_CLASSES]);
    }
  });
});

describe('F10 outcome contracts', () => {
  const reentry = () => byId('trading.reentry-signals-no-entries');
  const gate = () => byId('trading.gate-blocks-high');
  const flatFeed = () => byId('data.flat-feed-continuous');
  const signalsRow = (signals: number, entries: number) => [{ signals: BigInt(signals), entries: BigInt(entries), underlyings: BigInt(2), lastSignalAt: ago(5) }];

  it('severities: signals-without-entries RED → TRADING, gate blocks AMBER → DATA, flat feed RED → TRADING; judged while a venue is open', () => {
    expect({ s: reentry().severity, w: reentry().when }).toEqual({ s: 'TRADING', w: 'any-venue' });
    expect({ s: gate().severity, w: gate().when }).toEqual({ s: 'DATA', w: 'any-venue' });
    expect({ s: flatFeed().severity, w: flatFeed().when }).toEqual({ s: 'TRADING', w: 'any-venue' });
  });

  it('reentry-signals-no-entries: > 10 SIGNALs and 0 entries fires; exactly 10, or any entry, does not', async () => {
    const at = (s: number, e: number) => reentry().probe(deps('fresh', [], NOW, { 'reentry-signals': signalsRow(s, e) }));
    const fired = await at(11, 0);
    expect(fired.status).toBe('RED');
    expect(fired.numbers).toMatchObject({ signals: 11, entries: 0, session: '2026-12-02' });
    expect(fired.note).toMatch(/11 re-entry SIGNAL/);
    expect((await at(10, 0)).status).toBe('GREEN');
    expect((await at(40, 1)).status).toBe('GREEN');
    expect((await at(0, 0)).status).toBe('GREEN');
  });

  it('reentry-signals-no-entries counts the IST session (from IST midnight) and entries by trade_id or signal_order_id', async () => {
    const seen: string[] = [];
    const d = deps('fresh', seen);
    await reentry().probe(d);
    expect(seen[0]).toMatch(/reentry_watch_decisions/);
    expect(seen[0]).toMatch(/action = 'SIGNAL'/);
    expect(seen[0]).toMatch(/trade_id IS NOT NULL OR signal_order_id IS NOT NULL/);
    const params = (d.prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw.mock.calls[0].slice(1);
    expect(params).toContainEqual(ist('2026-12-02T00:00:00'));
  });

  it('gate-blocks-high: > 20 limit_hit rows on ONE underlying fires and names it; 20, or many spread thin, does not', async () => {
    const r = await gate().probe(deps('stale'));
    expect(r.status).toBe('RED');
    expect(r.numbers).toMatchObject({ worstUnderlying: 'GOLD', worstBlocks: 21, heavy: 1 });
    expect(r.note).toMatch(/GOLD 21/);
    expect((await gate().probe(deps('fresh'))).status).toBe('GREEN'); // GOLD exactly 20
    const thin = [
      { underlying: 'GOLD', blocks: BigInt(15), limits: 'JUDGE' },
      { underlying: 'SILVER', blocks: BigInt(15), limits: 'JUDGE' },
    ];
    expect((await gate().probe(deps('fresh', [], NOW, { 'gate-blocks': thin }))).status).toBe('GREEN');
    expect((await gate().probe(deps('fresh', [], NOW, { 'gate-blocks': [] }))).status).toBe('GREEN');
  });

  it('gate-blocks-high reads only limit_hit rows of the session, per underlying', async () => {
    const seen: string[] = [];
    await gate().probe(deps('fresh', seen));
    expect(seen[0]).toMatch(/limit_hit IS NOT NULL/);
    expect(seen[0]).toMatch(/GROUP BY underlying/);
  });

  describe('data.flat-feed-continuous', () => {
    const nifty = IDX('NIFTY');
    const others = (startIst: string, n: number) => indexMoving(startIst, n).filter((r) => r.token !== nifty.token);
    const probeAt = (now: Date, index: Rows, mcx: Rows = []) =>
      flatFeed().probe(deps('fresh', [], now, { 'flat-feed-index': index, 'flat-feed-mcx': mcx }));

    it('fires on 10 identical consecutive closes, not on 9', async () => {
      const ten = await probeAt(NOW, [...others('2026-12-02T10:30:00', 30), ...lineBars(nifty.exchange, nifty.token, '2026-12-02T10:30:00', [...moving(20, 25900), ...flat(10)])]);
      expect(ten.status).toBe('RED');
      expect(ten.numbers).toMatchObject({ flatLines: 1, worstLine: 'NIFTY', worstBars: 10 });
      expect(ten.note).toMatch(/NIFTY/);
      const nine = await probeAt(NOW, [...others('2026-12-02T10:30:00', 30), ...lineBars(nifty.exchange, nifty.token, '2026-12-02T10:30:00', [...moving(21, 25900), ...flat(9)])]);
      expect(nine.status).toBe('GREEN');
    });

    it('the NSE closing auction 15:15–15:29 frozen print does NOT fire', async () => {
      // 11-30: NIFTY flat at 25971.55 from 15:15 to 15:29; MCX still open at 15:31.
      const index = [
        ...others('2026-12-02T15:00:00', 30),
        ...lineBars(nifty.exchange, nifty.token, '2026-12-02T15:00:00', [...moving(15, 25900), ...flat(15)]),
      ];
      const r = await probeAt(ist('2026-12-02T15:31:00'), index, lineBars('MCX', GOLD_FUT, '2026-12-02T15:01:00', moving(30, 131000), 'GOLD'));
      expect(r.status).toBe('GREEN');
    });

    it('a flat run that starts before 15:15 counts only its continuous-session part', async () => {
      // flat 15:10–15:29: 5 continuous minutes + the auction → GREEN
      const r = await probeAt(ist('2026-12-02T15:31:00'), lineBars(nifty.exchange, nifty.token, '2026-12-02T15:00:00', [...moving(10, 25900), ...flat(20)]));
      expect(r.status).toBe('GREEN');
      // flat 15:05–15:14: 10 continuous minutes → RED
      const r2 = await probeAt(ist('2026-12-02T15:20:00'), lineBars(nifty.exchange, nifty.token, '2026-12-02T14:55:00', [...moving(10, 25900), ...flat(10), ...moving(5, 26000)]));
      expect(r2.status).toBe('RED');
    });

    it('the NSE cut is dated (NSE_AUCTION_REGIME): flat 15:15–15:24 fires from 2026-12-07 (continuous to 15:30), not on 2026-12-01', async () => {
      const bars = (ymd: string) => lineBars(nifty.exchange, nifty.token, `${ymd}T15:00:00`, [...moving(15, 25900), ...flat(10)]);
      expect((await probeAt(ist('2026-12-07T15:26:00'), bars('2026-12-07'))).status).toBe('RED');
      expect((await probeAt(ist('2026-12-01T15:26:00'), bars('2026-12-01'))).status).toBe('GREEN');
    });

    it('the post-close tail (15:30 onwards) does not fire', async () => {
      const r = await probeAt(ist('2026-12-02T15:50:00'), lineBars(nifty.exchange, nifty.token, '2026-12-02T15:30:00', flat(20)));
      expect(r.status).toBe('GREEN');
    });

    it('MCX keeps its venue hours: a flat GOLD 15:15–15:24 fires, and so does a flat evening', async () => {
      const day = await probeAt(ist('2026-12-02T15:26:00'), [], lineBars('MCX', GOLD_FUT, '2026-12-02T15:00:00', [...moving(15, 131000), ...flat(10, 131250)], 'GOLD'));
      expect(day.status).toBe('RED');
      expect(day.numbers).toMatchObject({ worstLine: 'GOLD' });
      const evening = await probeAt(ist('2026-12-02T21:11:00'), [], lineBars('MCX', GOLD_FUT, '2026-12-02T20:50:00', [...moving(11, 131000), ...flat(10, 131250)], 'GOLD'));
      expect(evening.status).toBe('RED');
    });

    it('a missing minute breaks the run (staleness is the freshness contract’s job)', async () => {
      const a = lineBars(nifty.exchange, nifty.token, '2026-12-02T10:40:00', flat(5));
      const b = lineBars(nifty.exchange, nifty.token, '2026-12-02T10:46:00', flat(5));
      expect((await probeAt(ist('2026-12-02T10:52:00'), [...a, ...b])).status).toBe('GREEN');
    });

    it('reads only the pinned index tokens and the near-month MCX line futures', async () => {
      const seen: string[] = [];
      await flatFeed().probe(deps('fresh', seen));
      expect(seen).toHaveLength(2);
      const mcx = seen.find((s) => /ops:flat-feed-mcx/.test(s)) ?? '';
      expect(mcx).toMatch(/DISTINCT ON \(i\.name\)/);
      expect(mcx).toMatch(/ORDER BY i\.name, i\.expiry/);
    });
  });
});

describe('M7: boot grace for TRADING freshness contracts', () => {
  const FRESHNESS = [
    'data.candles-1m-fresh.NIFTY',
    'data.candles-1m-fresh.CRUDEOIL',
    'trading.telegram-reader-receiving',
    'trading.desk-run-recent',
    'trading.sentinel-look-cadence',
  ];
  const saved = BOOT.startedAtMs;
  afterEach(() => {
    BOOT.startedAtMs = saved;
  });

  it('every freshness contract is GREEN "boot grace" without querying in the first 10 min after process start', async () => {
    expect(BOOT_GRACE_MIN).toBe(10);
    BOOT.startedAtMs = NOW.getTime() - 9 * MIN;
    for (const id of FRESHNESS) {
      const d = deps('stale');
      const r = await byId(id).probe(d);
      expect({ id, status: r.status }).toEqual({ id, status: 'GREEN' });
      expect(r.note).toContain('boot grace');
      expect(calls(d)).toBe(0);
    }
  });

  it('judged normally from minute 10 (stale → RED)', async () => {
    BOOT.startedAtMs = NOW.getTime() - 10 * MIN;
    for (const id of FRESHNESS) {
      const r = await byId(id).probe(deps('stale'));
      expect({ id, status: r.status }).toEqual({ id, status: 'RED' });
    }
  });

  it('non-freshness contracts get no grace', async () => {
    BOOT.startedAtMs = NOW.getTime() - 1 * MIN;
    expect((await byId('trading.signal-intake-classified').probe(deps('stale'))).status).toBe('RED');
    expect((await byId('trading.exit-daily-cap-skips').probe(deps('stale'))).status).toBe('RED');
  });
});

describe('infra.holiday-calendar-present', () => {
  const c = () => byId('infra.holiday-calendar-present');

  it('is DATA, always', () => {
    expect(c().severity).toBe('DATA');
    expect(c().when).toBe('always');
  });

  it('is GREEN in November with this year listed', async () => {
    const r = await c().probe(deps('fresh', [], ist('2026-11-15T12:00:00')));
    expect(r.status).toBe('GREEN');
  });

  it("is RED in December when next year's holiday list is missing", async () => {
    const r = await c().probe(deps('fresh', [], ist('2026-12-02T12:00:00')));
    expect(r.status).toBe('RED');
    expect(r.numbers.missingYear).toBe(2027);
  });
});

describe('mcxCalendarGap (mirrors how the clock reads MCX_HOLIDAYS)', () => {
  const dec = ist('2026-12-02T12:00:00');
  const nov = ist('2026-11-15T12:00:00');
  it('a listed year counts as present even when its list is empty (no MCX-only closures)', () => {
    expect(mcxCalendarGap(nov, { 2026: [] })).toBeNull();
  });
  it("from December, next year's key must exist", () => {
    expect(mcxCalendarGap(dec, { 2026: [] })).toBe(2027);
    expect(mcxCalendarGap(dec, { 2026: [], 2027: [] })).toBeNull();
  });
  it('a missing current year is a gap', () => {
    expect(mcxCalendarGap(nov, {})).toBe(2026);
  });
});
