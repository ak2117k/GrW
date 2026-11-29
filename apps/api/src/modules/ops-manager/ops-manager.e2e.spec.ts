import { createHash } from 'crypto';
import { Global, Module, ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { MessagesTransport } from '../ai-gateway/transport.types';
import { MarketHubService } from '../market-hub/market-hub.service';
import { HEALTH_CONTRACTS } from './contracts';
import { OPS_DIAGNOSIS_LLM } from './diagnosis/ops-diagnosis.service';
import type { OpsMode } from './domain/ops.types';
import { OPS_FIX_TOKEN_ENV } from './guards/ops-fix-token.guard';
import { OpsManagerModule } from './ops-manager.module';
import { OPS_CONTRACTS, OPS_MODE } from './ops-manager.tokens';
import { OpsLoopService } from './services/ops-loop.service';

/**
 * End to end through the REAL OpsManagerModule (loop, repairs with their lazy ModuleRef wiring, OpsDiagnosisService,
 * code-fix queue controller + token guard over HTTP), with an in-memory Prisma, a fake AI transport and a fake
 * MarketHubService. The contract is the real data.hub-fixup-1d (candles_1d stale for the last trading day).
 *
 * Saturday 2026-11-28 12:00 IST: every venue is closed and the next open (Mon 09:00) is > 60 min away, so the
 * off-session rerun-job repair is allowed; the last due trading day is Fri 2026-11-27; not a digest slot.
 */
const T0 = new Date('2026-11-28T06:30:00.000Z');
const MIN = 60_000;
const CONTRACT_ID = 'data.hub-fixup-1d';
const TOKEN = 'e2e-fix-token';
const PR_URL = 'https://github.com/ak2117k/GrW/pull/4242';

type Row = Record<string, any>;

const dbValue = (v: unknown) => (v === Prisma.JsonNull || v === Prisma.DbNull ? null : v);

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const v = row[k];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('in' in cond && !(cond.in as unknown[]).includes(v)) return false;
      if ('not' in cond && v === cond.not) return false;
      if ('gte' in cond && !(v != null && +v >= +cond.gte)) return false;
      if ('lt' in cond && !(v != null && +v < +cond.lt)) return false;
      return true;
    }
    return v === cond;
  });
}

function sorted(rows: Row[], orderBy?: Row, take?: number): Row[] {
  const out = [...rows];
  if (orderBy) {
    const [[field, dir]] = Object.entries(orderBy);
    out.sort((a, b) => (+a[field] - +b[field]) * (dir === 'desc' ? -1 : 1));
  }
  return take ? out.slice(0, take) : out;
}

/** In-memory tables for the delegates the ops manager touches; `$queryRaw` serves the contract probe. */
function memoryPrisma() {
  let seq = 0;
  const tables: Record<string, Row[]> = { opsIncident: [], opsAction: [], opsCheck: [], opsHeartbeat: [] };
  const clean = (data: Row) => Object.fromEntries(Object.entries(data).map(([k, v]) => [k, dbValue(v)]));
  const delegate = (name: string, defaults: Row = {}) => ({
    create: async ({ data }: { data: Row }) => {
      const row = { id: `${name}-${++seq}`, ...defaults, ...clean(data) };
      tables[name].push(row);
      return { ...row };
    },
    findFirst: async ({ where, orderBy }: { where?: Row; orderBy?: Row }) => {
      const r = sorted(tables[name].filter((x) => matches(x, where)), orderBy)[0];
      return r ? { ...r } : null;
    },
    findMany: async ({ where, orderBy, take }: { where?: Row; orderBy?: Row; take?: number } = {}) =>
      sorted(tables[name].filter((x) => matches(x, where)), orderBy, take).map((r) => ({ ...r })),
    count: async ({ where }: { where?: Row }) => tables[name].filter((x) => matches(x, where)).length,
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const r = tables[name].find((x) => matches(x, where));
      if (!r) throw new Error(`${name} ${JSON.stringify(where)} not found`);
      Object.assign(r, clean(data));
      return { ...r };
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = tables[name].filter((x) => matches(x, where));
      for (const r of rows) Object.assign(r, clean(data));
      return { count: rows.length };
    },
    upsert: async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const r = tables[name].find((x) => matches(x, where));
      if (r) Object.assign(r, clean(update));
      else tables[name].push(clean(create));
      return {};
    },
    deleteMany: async ({ where }: { where?: Row }) => {
      const keep = tables[name].filter((x) => !matches(x, where));
      const n = tables[name].length - keep.length;
      tables[name] = keep;
      return { count: n };
    },
  });
  const state = { candlesFixed: false };
  /** candles_1d for the probe: nothing (all 4 pinned index tokens missing) until "fixed", then a bar on Fri 11-27. */
  const $queryRaw = jest.fn(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!state.candlesFixed) return [];
    // The token list is the one nested Prisma.join(...) fragment (an Sql object: { strings, values }).
    const isSql = (v: unknown): v is { values: unknown[] } => !!v && typeof v === 'object' && Array.isArray((v as { values?: unknown }).values);
    const tokens = values.flatMap((v) => (isSql(v) ? v.values : [])).map(String);
    return tokens.map((token) => ({ token, last: new Date('2026-11-27T00:00:00.000Z') }));
  });
  const prisma = {
    opsIncident: delegate('opsIncident', { closedAt: null, lastPagedAt: null, diagnosis: null, diagnosisStatus: null, codeFix: null, prUrl: null, prState: null, ownerNote: null }),
    opsAction: delegate('opsAction'),
    opsCheck: delegate('opsCheck'),
    opsHeartbeat: delegate('opsHeartbeat'),
    fixTicket: { findMany: async () => [], findUnique: async () => null },
    aiCall: { count: async () => 0 },
    jobRun: { findMany: async () => [] },
    $queryRaw,
  };
  return { prisma, tables, state };
}

/** The AI transport: a complete CODE_FIX answer for the stale-candles incident. */
function codeFixTransport(): MessagesTransport & { messages: { create: jest.Mock } } {
  const answer = {
    cause: 'candleFixup re-ran for 2026-11-27 but wrote no candles_1d rows: the 1d aggregation skips index tokens',
    confidence: 0.8,
    evidence: ['candles_1d missing 4/4 pinned index tokens for 2026-11-27 after the rerun'],
    action: 'CODE_FIX',
    codeFix: { summary: 'include index tokens in the 1d fix-up aggregation', files: ['apps/api/src/modules/market-hub/candles/candle-store.ts'] },
  };
  return {
    messages: {
      create: jest.fn(async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer) }] })),
    },
  } as unknown as MessagesTransport & { messages: { create: jest.Mock } };
}

async function start(mode: OpsMode) {
  const mem = memoryPrisma();
  const candleFixup = jest.fn(async (day: string) => ({ day, filled: 0 }));
  const llm = codeFixTransport();
  @Global()
  @Module({ providers: [{ provide: PrismaService, useValue: mem.prisma }], exports: [PrismaService] })
  class FakePrismaModule {}
  @Global()
  @Module({ providers: [{ provide: MarketHubService, useValue: { candleFixup } }], exports: [MarketHubService] })
  class FakeHubModule {}
  const contract = HEALTH_CONTRACTS.find((c) => c.id === CONTRACT_ID)!;
  const ref = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), FakePrismaModule, FakeHubModule, OpsManagerModule],
  })
    .overrideModule(PrismaModule)
    .useModule(FakePrismaModule)
    .overrideProvider(OPS_MODE)
    .useValue(mode)
    .overrideProvider(OPS_CONTRACTS)
    .useValue([contract])
    .overrideProvider(OPS_DIAGNOSIS_LLM)
    .useValue(llm)
    .compile();
  const app: INestApplication = ref.createNestApplication({ logger: false });
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
  await app.listen(0, '127.0.0.1');
  const base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const loop = ref.get(OpsLoopService);
  return { app, loop, mem, candleFixup, llm, base };
}

const http = (base: string, path: string, init: RequestInit & { token?: string | null } = {}) => {
  const { token = TOKEN, ...rest } = init;
  return fetch(`${base}/api/ops-manager/code-fix-queue${path}`, {
    ...rest,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
};

describe('ops manager end to end (stale candles → repair → CODE_FIX → queue → MERGED → RESOLVED)', () => {
  const savedToken = process.env[OPS_FIX_TOKEN_ENV];
  const savedRepo = process.env.OPS_FIX_REPO;
  let app: INestApplication | undefined;

  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    jest.setSystemTime(T0);
    process.env[OPS_FIX_TOKEN_ENV] = createHash('sha256').update(TOKEN, 'utf8').digest('hex');
    delete process.env.OPS_FIX_REPO;
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
    jest.useRealTimers();
    if (savedToken === undefined) delete process.env[OPS_FIX_TOKEN_ENV];
    else process.env[OPS_FIX_TOKEN_ENV] = savedToken;
    if (savedRepo === undefined) delete process.env.OPS_FIX_REPO;
    else process.env.OPS_FIX_REPO = savedRepo;
  });

  /** One pass at T0 + `min` minutes (the system clock moves with it), then every diagnosis in flight lands. */
  async function passAt(loop: OpsLoopService, min: number) {
    const at = new Date(T0.getTime() + min * MIN);
    jest.setSystemTime(at);
    const s = await loop.pass(at);
    await loop.whenIdle();
    return s;
  }

  async function codeFixToResolved(s: Awaited<ReturnType<typeof start>>, incidentId: string) {
    // Still red on the next pass: CODE_FIX holds, nothing is repaired or re-diagnosed again.
    await passAt(s.loop, 30);
    expect(s.mem.tables.opsIncident.find((i) => i.id === incidentId)!.status).toBe('CODE_FIX');
    expect(s.llm.messages.create).toHaveBeenCalledTimes(1);

    // The queue: dark to a wrong / missing token, the item for the right one.
    expect((await http(s.base, '', { token: 'wrong-token' })).status).toBe(401);
    expect((await http(s.base, '', { token: null })).status).toBe(401);
    const q = await http(s.base, '');
    expect(q.status).toBe(200);
    const body = (await q.json()) as { mergeWindowOpen: boolean; items: Array<Record<string, any>> };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      id: incidentId,
      contractId: CONTRACT_ID,
      severity: 'DATA',
      diagnosis: { action: 'CODE_FIX', codeFix: { summary: 'include index tokens in the 1d fix-up aggregation' } },
    });
    expect(body.items[0].files).toContain('apps/api/src/modules/market-hub/candles/candle-store.ts');
    expect(body.items[0].numbers).toMatchObject({ expectedDay: '2026-11-27', missing: 4 });

    // The worker reports the merge: the incident stays CODE_FIX until the probes say green.
    const merged = await http(s.base, `/${incidentId}/status`, { method: 'POST', body: JSON.stringify({ prState: 'MERGED', prUrl: PR_URL }) });
    expect(merged.status).toBe(200);
    expect(await merged.json()).toMatchObject({ id: incidentId, prState: 'MERGED', prUrl: PR_URL, status: 'CODE_FIX' });

    // The fix is deployed: candles_1d has Friday's bars. Two green passes close the incident.
    s.mem.state.candlesFixed = true;
    await passAt(s.loop, 60);
    let inc = s.mem.tables.opsIncident.find((i) => i.id === incidentId)!;
    expect(inc).toMatchObject({ status: 'CODE_FIX', greenStreak: 1, prState: 'MERGED' });
    await passAt(s.loop, 90);
    inc = s.mem.tables.opsIncident.find((i) => i.id === incidentId)!;
    expect(inc.status).toBe('RESOLVED');
    expect(inc.closedAt).toEqual(new Date(T0.getTime() + 90 * MIN));
    expect(inc.prUrl).toBe(PR_URL);
    // Gone from the queue; the heartbeat kept beating.
    expect(((await (await http(s.base, '')).json()) as { items: unknown[] }).items).toEqual([]);
    expect(s.mem.tables.opsHeartbeat[0]).toMatchObject({ id: 'ops-manager', passCount: 4 });
  }

  it('OPS_MANAGER=on: the incident opens, rerun-job:hub-candle-fixup runs for 2026-11-27, still red → AI CODE_FIX → queue → MERGED → RESOLVED', async () => {
    const s = await start('on');
    app = s.app;

    const p1 = await passAt(s.loop, 0);
    expect(p1.results).toEqual([expect.objectContaining({ contractId: CONTRACT_ID, status: 'RED' })]);
    expect(s.mem.tables.opsIncident).toHaveLength(1);
    const inc = s.mem.tables.opsIncident[0];
    expect(inc).toMatchObject({ contractId: CONTRACT_ID, severity: 'DATA', status: 'CODE_FIX', diagnosisStatus: 'DONE' });
    expect(inc.codeFix).toMatchObject({ summary: 'include index tokens in the 1d fix-up aggregation' });

    // The repair was attempted (through the lazily-found MarketHubService) for the day the contract names…
    expect(s.candleFixup).toHaveBeenCalledTimes(1);
    expect(s.candleFixup).toHaveBeenCalledWith('2026-11-27');
    expect(s.mem.tables.opsAction).toEqual([
      expect.objectContaining({ incidentId: inc.id, repairId: 'rerun-job:hub-candle-fixup', outcome: 'DONE', detail: expect.objectContaining({ jobName: 'candleFixup', day: '2026-11-27' }) }),
    ]);
    // …re-probed (still red) before the diagnosis.
    expect(s.mem.tables.opsCheck.map((c) => c.status)).toEqual(['RED', 'RED']);
    expect(s.mem.tables.opsCheck[1].note).toMatch(/^after repair rerun-job:hub-candle-fixup/);
    expect(s.llm.messages.create).toHaveBeenCalledTimes(1);

    await codeFixToResolved(s, inc.id);
    expect(s.candleFixup).toHaveBeenCalledTimes(1);
  });

  it('OPS_MANAGER=observe: the same path to RESOLVED, with no repair call and no ops_actions row', async () => {
    const s = await start('observe');
    app = s.app;

    await passAt(s.loop, 0);
    const inc = s.mem.tables.opsIncident[0];
    expect(inc).toMatchObject({ contractId: CONTRACT_ID, status: 'CODE_FIX', diagnosisStatus: 'DONE' });
    expect(s.mem.tables.opsCheck.map((c) => c.status)).toEqual(['RED']);

    await codeFixToResolved(s, inc.id);
    expect(s.candleFixup).not.toHaveBeenCalled();
    expect(s.mem.tables.opsAction).toEqual([]);
  });
});
