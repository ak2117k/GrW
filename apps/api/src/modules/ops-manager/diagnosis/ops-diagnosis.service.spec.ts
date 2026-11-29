import { RecentLogBuffer } from '../../../common/logging/recent-log-buffer';
import type { HealthContract, OpsIncident, Repair } from '../domain/ops.types';
import { OPS_DIAGNOSIS_DAILY_CAP, OPS_DIAGNOSE_JOB, OpsDiagnosisService } from './ops-diagnosis.service';
import { OPS_DIAGNOSIS_SCHEMA } from './ops-diagnosis.schema';

const NOW = new Date('2026-11-30T05:00:00Z'); // 10:30 IST

const contract: HealthContract = {
  id: 'candles-1d-fixup',
  module: 'market-data',
  files: ['apps/api/src/modules/market-data/hub-candle-fixup.service.ts'],
  purpose: 'hub-candle-fixup writes one 1d bar per pinned token for the last trading day',
  when: 'always',
  severity: 'DATA',
  realertMin: 120,
  repairs: ['rerun-job:hub-candle-fixup'],
  probe: async () => ({ status: 'RED', numbers: {}, note: '' }),
};

const incident: OpsIncident = {
  id: 'inc1',
  contractId: 'candles-1d-fixup',
  severity: 'DATA',
  status: 'DIAGNOSING',
  openedAt: new Date('2026-11-30T04:00:00Z'),
  closedAt: null,
  lastRedAt: new Date('2026-11-30T04:55:00Z'),
  lastPagedAt: null,
  greenStreak: 0,
  numbers: { staleTokens: 3, maxTs: '2026-11-26' },
  diagnosis: null,
  diagnosisStatus: null,
  codeFix: null,
  prUrl: null,
  prState: null,
  ownerNote: null,
};

const reply = (body: unknown, stop: string | null = 'end_turn') => ({
  content: [{ type: 'text', text: typeof body === 'string' ? body : JSON.stringify(body) }],
  stop_reason: stop,
});

const GOOD = { cause: 'fix-up job never ran since 11-26', confidence: 0.8, evidence: ['no SUCCESS since 11-26'], action: 'CODE_FIX', codeFix: { summary: 'register the cron', files: ['a.ts'] } };

function build(opts: { reply?: unknown; create?: jest.Mock; aiCallsToday?: number | Error; repairs?: Repair[]; logs?: RecentLogBuffer } = {}) {
  const create = opts.create ?? jest.fn().mockResolvedValue(opts.reply ?? reply(GOOD));
  const prisma = {
    aiCall: {
      count: jest.fn().mockImplementation(async () => {
        if (opts.aiCallsToday instanceof Error) throw opts.aiCallsToday;
        return opts.aiCallsToday ?? 0;
      }),
    },
    jobRun: {
      findMany: jest.fn().mockImplementation(async (args: { distinct?: string[] }) =>
        args.distinct
          ? [{ jobName: 'HubCandleFixupService.run' }, { jobName: 'BillingSweep.run' }]
          : [{ jobName: 'HubCandleFixupService.run', startedAt: new Date('2026-11-30T03:00:00Z'), finishedAt: null, outcome: 'FAILED', error: 'boom', durationMs: 5, outputCount: 0 }],
      ),
    },
  };
  const logs = opts.logs ?? new RecentLogBuffer();
  const svc = new OpsDiagnosisService({ messages: { create } }, prisma as never, [contract], opts.repairs, logs);
  return { svc, create, prisma };
}

describe('OpsDiagnosisService', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    jest.setSystemTime(NOW);
  });
  afterEach(() => jest.useRealTimers());

  it('returns the parsed Diagnosis on an end_turn reply', async () => {
    const { svc, create } = build();
    await expect(svc.diagnose(incident)).resolves.toEqual({
      cause: 'fix-up job never ran since 11-26', confidence: 0.8, evidence: ['no SUCCESS since 11-26'], action: 'CODE_FIX',
      codeFix: { summary: 'register the cron', files: ['a.ts'] }, logLines: [],
    });
    const req = create.mock.calls[0][0];
    expect(req.output_config.format.schema).toBe(OPS_DIAGNOSIS_SCHEMA);
    expect(req.max_tokens).toBeGreaterThan(0);
  });

  it('also parses a stop_sequence reply', async () => {
    const { svc } = build({ reply: reply(GOOD, 'stop_sequence') });
    await expect(svc.diagnose(incident)).resolves.toMatchObject({ action: 'CODE_FIX' });
  });

  it('sends contract, numbers, related job runs, matching log lines and the allowed repair ids', async () => {
    const logs = new RecentLogBuffer();
    logs.push('warn', 'hub-candle-fixup wrote 0 bars for NIFTY', 'HubCandleFixupService');
    logs.push('warn', 'billing sweep slow', 'Billing');
    const repairs = [{ id: 'reseed-levels' }, { id: 'rerun-job:hub-candle-fixup' }] as Repair[];
    logs.push('error', 'hub-candle-fixup upstream said Bearer abc', 'HubCandleFixupService');
    const { svc, create, prisma } = build({ logs, repairs });
    const d = await svc.diagnose(incident);
    // the stored diagnosis carries the redacted log lines the model saw (for the code-fix queue)
    expect(d !== 'PENDING_AI' && d.logLines).toHaveLength(2);
    expect(d !== 'PENDING_AI' && d.logLines.join('\n')).toContain('wrote 0 bars for NIFTY');
    expect(d !== 'PENDING_AI' && d.logLines.join('\n')).not.toContain('abc');
    const user: string = create.mock.calls[0][0].messages[0].content;
    expect(user).toContain('candles-1d-fixup');
    expect(user).toContain(contract.purpose);
    expect(user).toContain('hub-candle-fixup.service.ts');
    expect(user).toContain('staleTokens');
    expect(user).toContain('wrote 0 bars for NIFTY');
    expect(user).not.toContain('billing sweep slow');
    expect(user).toContain('reseed-levels');
    // job runs: only the related job name is fetched, 10 newest
    const runsCall = prisma.jobRun.findMany.mock.calls.find(([a]: [{ distinct?: string[] }]) => !a.distinct)[0];
    expect(runsCall.where.jobName.in).toEqual(['HubCandleFixupService.run']);
    expect(runsCall.take).toBe(10);
    expect(user).toContain('"outcome": "FAILED"');
  });

  it('max_tokens reply → PENDING_AI, never parsed', async () => {
    const { svc } = build({ reply: reply(GOOD, 'max_tokens') });
    await expect(svc.diagnose(incident)).resolves.toBe('PENDING_AI');
  });

  it.each(['refusal', 'pause_turn', 'model_context_window_exceeded'])('%s reply → PENDING_AI', async (stop) => {
    const { svc } = build({ reply: reply(GOOD, stop) });
    await expect(svc.diagnose(incident)).resolves.toBe('PENDING_AI');
  });

  it('invalid JSON → PENDING_AI', async () => {
    const { svc } = build({ reply: reply('the feed is down, sorry no json') });
    await expect(svc.diagnose(incident)).resolves.toBe('PENDING_AI');
  });

  it('schema-invalid reply (CODE_FIX without codeFix) → PENDING_AI', async () => {
    const { svc } = build({ reply: reply({ cause: 'x', confidence: 0.5, evidence: [], action: 'CODE_FIX' }) });
    await expect(svc.diagnose(incident)).resolves.toBe('PENDING_AI');
  });

  it('AI down (transport throws) → PENDING_AI, never throws', async () => {
    const { svc } = build({ create: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) });
    await expect(svc.diagnose(incident)).resolves.toBe('PENDING_AI');
  });

  it('budget spent: 40 ops.diagnose ai_calls today (IST) → PENDING_AI without calling the AI', async () => {
    const { svc, create, prisma } = build({ aiCallsToday: OPS_DIAGNOSIS_DAILY_CAP });
    await expect(svc.diagnose(incident)).resolves.toBe('PENDING_AI');
    expect(create).not.toHaveBeenCalled();
    const where = prisma.aiCall.count.mock.calls[0][0].where;
    expect(where.job).toBe(OPS_DIAGNOSE_JOB);
    expect(where.createdAt.gte.toISOString()).toBe('2026-11-29T18:30:00.000Z'); // IST midnight 30 Nov
  });

  it('39 calls today → still calls', async () => {
    const { svc, create } = build({ aiCallsToday: OPS_DIAGNOSIS_DAILY_CAP - 1 });
    await expect(svc.diagnose(incident)).resolves.toMatchObject({ action: 'CODE_FIX' });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('the in-process count caps too when ai_calls is not recorded / unreadable', async () => {
    const { svc, create } = build({ aiCallsToday: new Error('db down') });
    for (let i = 0; i < OPS_DIAGNOSIS_DAILY_CAP; i++) await svc.diagnose(incident);
    expect(create).toHaveBeenCalledTimes(OPS_DIAGNOSIS_DAILY_CAP);
    await expect(svc.diagnose(incident)).resolves.toBe('PENDING_AI');
    expect(create).toHaveBeenCalledTimes(OPS_DIAGNOSIS_DAILY_CAP);
    // next IST day the in-process count resets
    jest.setSystemTime(new Date('2026-11-30T19:00:00Z'));
    await expect(svc.diagnose(incident)).resolves.toMatchObject({ action: 'CODE_FIX' });
  });

  it('a repair id not on the allowed list is passed through but flagged in reason', async () => {
    const { svc } = build({ reply: reply({ cause: 'c', confidence: 0.6, evidence: [], action: 'RUNTIME_REPAIR', repairId: 'restart-api' }) });
    const d = await svc.diagnose(incident);
    expect(d).toMatchObject({ action: 'RUNTIME_REPAIR', repairId: 'restart-api' });
    expect(d !== 'PENDING_AI' && d.reason).toMatch(/restart-api.*not on the allowed list/);
  });

  it('an allowed repair id (incl. per-target form) carries no flag', async () => {
    const repairs = [{ id: 'reseed-levels' }] as Repair[];
    const { svc } = build({ repairs, reply: reply({ cause: 'c', confidence: 0.6, evidence: [], action: 'RUNTIME_REPAIR', repairId: 'reseed-levels:NIFTY' }) });
    const d = await svc.diagnose(incident);
    expect(d).toMatchObject({ action: 'RUNTIME_REPAIR', repairId: 'reseed-levels:NIFTY' });
    expect(d !== 'PENDING_AI' && d.reason).toBeUndefined();
  });

  it('evidence lookups failing still diagnoses (job runs unreadable)', async () => {
    const { svc, prisma } = build();
    prisma.jobRun.findMany.mockRejectedValue(new Error('db slow'));
    await expect(svc.diagnose(incident)).resolves.toMatchObject({ action: 'CODE_FIX' });
  });

  it('unknown contract → still diagnoses with what the incident has', async () => {
    const { svc, create } = build();
    await expect(svc.diagnose({ ...incident, contractId: 'gone' })).resolves.toMatchObject({ action: 'CODE_FIX' });
    expect(create.mock.calls[0][0].messages[0].content).toContain('gone');
  });
});
