import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import type { HealthContract, ProbeDeps } from '../domain/ops.types';
import { HEALTH_CONTRACTS, KNOWN_REPAIR_IDS } from './index';
import { PINNED_INDEX_NAMES } from './data';
import { REALERT_MIN } from './probe-kit';

const ist = (s: string) => new Date(`${s}+05:30`);
/** Wed 2026-12-02 11:00 IST: NSE and MCX both open for over an hour. */
const NOW = ist('2026-12-02T11:00:00');
const MIN = 60_000;
const ago = (min: number) => new Date(NOW.getTime() - min * MIN);
/** Tue 2026-12-01 = the last trading day every "due" rule expects at NOW. */
const TUE_MIDNIGHT = ist('2026-12-01T00:00:00');

type Scenario = 'fresh' | 'stale';
type Rows = Array<Record<string, unknown>>;

const indexTokens = PINNED_INDEX_NAMES.map((n) => INDEX_UNDERLYINGS[n].token);

/** Rows each tagged query returns, per scenario. */
const FIXTURES: Record<string, Record<Scenario, Rows>> = {
  'candles-1m-index': { fresh: [{ last: ago(1) }], stale: [{ last: ago(20) }] },
  'candles-1m-mcx': { fresh: [{ token: '576264', last: ago(1) }], stale: [{ token: '576264', last: ago(20) }] },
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
  'news-sentiment': {
    fresh: [{ articles: BigInt(50), calls: BigInt(20), ok: BigInt(20) }],
    stale: [{ articles: BigInt(50), calls: BigInt(6), ok: BigInt(0) }],
  },
  'desk-run-recent': {
    fresh: [{ last: ago(3), started: BigInt(40), errors: BigInt(0) }],
    stale: [{ last: ago(50), started: BigInt(5), errors: BigInt(3) }],
  },
  'desk-run-unfinished': { fresh: [{ n: BigInt(0), oldest: null }], stale: [{ n: BigInt(2), oldest: ago(3000) }] },
  'level-book': {
    fresh: [{ startedAt: ago(2), underlying: 'NIFTY', levels: 6 }, { startedAt: ago(2), underlying: 'CRUDEOIL', levels: 4 }],
    stale: [{ startedAt: ago(2), underlying: 'NIFTY', levels: 6 }, { startedAt: ago(2), underlying: 'GOLD', levels: 0 }],
  },
  'sentinel-cadence': {
    fresh: [{ id: 't1', symbol: 'NIFTY08DEC2625750PE', exchange: 'NFO', entryTime: ago(90), lastLook: ago(3) }],
    stale: [{ id: 't1', symbol: 'NIFTY08DEC2625750PE', exchange: 'NFO', entryTime: ago(90), lastLook: ago(25) }],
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
    fresh: [{ name: 'hub-candle-fixup', runs: BigInt(5), first: ago(60 * 24 * 4), last: ago(60 * 11), lastOk: ago(60 * 11), lastFailed: null }],
    stale: [{ name: 'core-mtf-interest', runs: BigInt(100), first: ago(60 * 99), last: ago(10), lastOk: ago(60 * 5), lastFailed: ago(10) }],
  },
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
  'exit-noise': { fresh: [{ total: BigInt(66), missing: BigInt(0) }], stale: [{ total: BigInt(66), missing: BigInt(9) }] },
  'ai-failure-trading': {
    fresh: [{ job: 'desk.manager', calls: BigInt(20), errors: BigInt(0), lastError: null }],
    stale: [{ job: 'desk.manager', calls: BigInt(20), errors: BigInt(5), lastError: 'BadRequestError' }],
  },
  'ai-failure-other': {
    fresh: [{ job: 'news.sentiment', calls: BigInt(30), errors: BigInt(1), lastError: 'TimeoutError' }],
    stale: [{ job: 'news.sentiment', calls: BigInt(30), errors: BigInt(9), lastError: 'TimeoutError' }],
  },
  'telegram-outbox': {
    fresh: [{ total: BigInt(10), failed: BigInt(0), lastFailedAt: null, lastError: null }],
    stale: [{ total: BigInt(10), failed: BigInt(2), lastFailedAt: ago(30), lastError: 'ETIMEDOUT' }],
  },
};

const sqlOf = (strings: TemplateStringsArray | string[]) => Array.from(strings).join('?');
const tagOf = (sql: string) => /\/\*\s*ops:([a-z0-9-]+)\s*\*\//.exec(sql)?.[1] ?? null;

function deps(scenario: Scenario, seen: string[]): ProbeDeps {
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
    const sql = sqlOf(strings);
    seen.push(sql);
    const tag = tagOf(sql);
    if (!tag || !FIXTURES[tag]) throw new Error(`no fixture for query tag ${tag}: ${sql.slice(0, 120)}`);
    return FIXTURES[tag][scenario];
  });
  return { prisma: { $queryRaw } as unknown as ProbeDeps['prisma'], now: NOW };
}

const ENV_KEYS = ['DESK_MANAGER', 'AI_AUTO_EXIT_HOLD', 'HUB_MCX_LATE_CLOSE'] as const;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.DESK_MANAGER = 'live';
  delete process.env.AI_AUTO_EXIT_HOLD;
  delete process.env.HUB_MCX_LATE_CLOSE;
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const hasNumbers = (n: Record<string, unknown>) => Object.values(n).some((v) => typeof v === 'number' || typeof v === 'string');

describe('HEALTH_CONTRACTS registry', () => {
  it('has unique ids', () => {
    const ids = HEALTH_CONTRACTS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('names only known repair ids', () => {
    for (const c of HEALTH_CONTRACTS) for (const r of c.repairs) expect(KNOWN_REPAIR_IDS).toContain(r);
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
      'jobs.output-count.mbm-export',
      'jobs.output-count.self-review',
      'jobs.billing-sweep-succeeds',
      'data.news-sentiment-up',
      'infra.ai-calls-failure-rate.trading',
      'trading.exit-daily-cap-skips',
      'infra.telegram-outbox-delivered',
    ];
    for (const id of required) expect(ids).toContain(id);
  });

  it('has a purpose, module and files on every contract', () => {
    for (const c of HEALTH_CONTRACTS) {
      expect(c.purpose.length).toBeGreaterThan(10);
      expect(c.module).toBeTruthy();
      expect(c.files.length).toBeGreaterThan(0);
    }
  });
});

describe.each(HEALTH_CONTRACTS.map((c) => [c.id, c] as [string, HealthContract]))('%s', (_id, contract) => {
  it('is GREEN on fresh data', async () => {
    const r = await contract.probe(deps('fresh', []));
    expect({ status: r.status, note: r.note }).toEqual({ status: 'GREEN', note: expect.any(String) });
  });

  it('is RED on stale data, with the numbers present', async () => {
    const r = await contract.probe(deps('stale', []));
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
  const byId = (id: string) => {
    const c = HEALTH_CONTRACTS.find((x) => x.id === id);
    if (!c) throw new Error(id);
    return c;
  };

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

  it('sentinel cadence ignores a position on the owner hold list', async () => {
    process.env.AI_AUTO_EXIT_HOLD = 'NIFTY08DEC2625750PE';
    try {
      const r = await byId('trading.sentinel-look-cadence').probe(deps('stale', []));
      expect(r.status).toBe('GREEN');
      expect(r.numbers.held).toBe(1);
    } finally {
      delete process.env.AI_AUTO_EXIT_HOLD;
    }
  });

  it('candles freshness is GREEN in the first minutes after the open', async () => {
    const early = ist('2026-12-02T09:17:00');
    const prisma = { $queryRaw: jest.fn(async () => [{ last: new Date(early.getTime() - 60 * 60 * MIN) }]) };
    const r = await byId('data.candles-1m-fresh.NIFTY').probe({ prisma: prisma as never, now: early });
    expect(r.status).toBe('GREEN');
  });

  it('output-count skips a run after a non-trading day', async () => {
    const sunday = ist('2026-11-29T12:00:00');
    const prisma = { $queryRaw: jest.fn(async () => [{ startedAt: ist('2026-11-29T01:30:00'), outputCount: 0 }]) };
    const r = await byId('jobs.output-count.oi-history-backfill').probe({ prisma: prisma as never, now: sunday });
    expect(r.status).toBe('GREEN');
  });

  it('output-count is RED when the job never recorded a SUCCESS', async () => {
    const prisma = { $queryRaw: jest.fn(async () => []) };
    const r = await byId('jobs.output-count.mbm-export').probe({ prisma: prisma as never, now: NOW });
    expect(r.status).toBe('RED');
  });

  it('job-runs gives a Tue–Sat nightly job the weekend', async () => {
    const tueEarly = ist('2026-12-01T00:14:00');
    const prisma = {
      $queryRaw: jest.fn(async () => [
        {
          name: 'hub-candle-fixup',
          runs: BigInt(5),
          first: ist('2026-11-24T00:15:00'),
          last: ist('2026-11-28T00:15:00'),
          lastOk: ist('2026-11-28T00:15:00'),
          lastFailed: null,
        },
      ]),
    };
    const r = await byId('jobs.job-runs-succeed').probe({ prisma: prisma as never, now: tueEarly });
    expect(r.status).toBe('GREEN');
  });
});
