import { Test } from '@nestjs/testing';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { SignalSheet } from '../../market-sheet/services/market-sheet.service';
import { SHEET_SECTION } from '../domain/second-check';
import { parseSignalTraderConfig } from '../domain/signal-trader.config';
import { SIGNAL_TRADER_CONFIG, SIGNAL_TRADER_ENV } from '../signal-trader.tokens';
import { SignalJudgeService } from './signal-judge.service';
import { SignalSecondCheckService, type SecondCheckInput } from './signal-second-check.service';

const NOW = new Date('2026-12-24T05:00:00Z');
const none = { status: 'unavailable', reason: 'x' };
const SHEET = { mode: 'shadow', levels: { status: 'present', support: 98 }, today: none, oi: none, clues: { missing: ['sl'] } } as unknown as SignalSheet;
const verdict = (v: 'TAKE' | 'SKIP', confidence: number) => ({ verdict: v, confidence, reasons: ['r'], entry: null, sl: null, targets: [], lots: null });

function make(env: Record<string, string> = { SIGNAL_SECOND_CHECK: 'shadow' }, reply: () => Promise<unknown> = async () => ({ ok: true, verdict: verdict('SKIP', 70), latencyMs: 9 })) {
  const judge = { judge: jest.fn(async (..._a: unknown[]) => reply()) };
  const create = jest.fn(async (_a: { data: Record<string, unknown> }) => undefined);
  const svc = new SignalSecondCheckService(judge as never, { signalSecondCheck: { create } } as never, parseSignalTraderConfig({ HUB_OWNER_USER_ID: 'owner' }), env);
  svc.ownContainer = () => true;
  return { svc, judge, create };
}
const input = (over: Partial<SecondCheckInput> = {}): SecondCheckInput => ({
  decisionId: 'd1', signalId: 's1', now: NOW, packet: { promptVersion: 'v6', plan: { sl: 90 } }, system: 'REAL PROMPT',
  first: { verdict: verdict('TAKE', 80), take: true, effectiveConfidence: 80, latencyMs: 5 }, cluster: { agreeCount: 1, conflict: false }, sheet: Promise.resolve(SHEET), ...over,
});

describe('SignalSecondCheckService', () => {
  it('Nest can build it from the module tokens (a wrong token stops the whole API from starting)', async () => {
    const mod = await Test.createTestingModule({
      providers: [
        SignalSecondCheckService,
        { provide: SignalJudgeService, useValue: {} },
        { provide: PrismaService, useValue: {} },
        { provide: SIGNAL_TRADER_CONFIG, useValue: parseSignalTraderConfig({ HUB_OWNER_USER_ID: 'owner' }) },
        { provide: SIGNAL_TRADER_ENV, useValue: { SIGNAL_SECOND_CHECK: 'shadow' } },
      ],
    }).compile();
    const svc = mod.get(SignalSecondCheckService);
    svc.ownContainer = () => true;
    expect(svc.enabled()).toBe(true);
  });

  it('asks the same question plus the sheet, on its own job, and stores both answers', async () => {
    const t = make();
    const i = input();
    await t.svc.run(i);
    const [packet, opts] = t.judge.judge.mock.calls[0] as [Record<string, unknown>, Record<string, unknown>];
    expect(packet).toMatchObject({ promptVersion: 'v6+sheet1', plan: { sl: 90 }, sheet: { levels: { support: 98 } } });
    expect(packet.sheet).not.toHaveProperty('mode');
    expect(i.packet).toEqual({ promptVersion: 'v6', plan: { sl: 90 } });
    expect(opts).toMatchObject({ job: 'signal.second-check', system: `REAL PROMPT\n\n${SHEET_SECTION}` });
    expect(t.create.mock.calls[0][0].data).toMatchObject({ decisionId: 'd1', signalId: 's1', at: NOW, first: { verdict: 'TAKE', take: true }, second: { verdict: 'SKIP', take: false } });
  });

  it('a TAKE below the confidence floor counts as not taken, by the real rule', async () => {
    const t = make(undefined, async () => ({ ok: true, verdict: verdict('TAKE', 1), latencyMs: 9 }));
    await t.svc.run(input());
    expect(t.create.mock.calls[0][0].data.second).toMatchObject({ verdict: 'TAKE', take: false });
  });

  it('off by default, and off without a separate AI container', async () => {
    const off = make({});
    await off.svc.run(input());
    const shared = make();
    shared.svc.ownContainer = () => false;
    await shared.svc.run(input());
    expect(off.judge.judge).not.toHaveBeenCalled();
    expect(shared.judge.judge).not.toHaveBeenCalled();
  });

  it('a sheet with no data, or none, is not worth a call', async () => {
    const t = make();
    await t.svc.run(input({ sheet: Promise.resolve(null) }));
    await t.svc.run(input({ sheet: Promise.resolve({ ...SHEET, levels: none } as never) }));
    expect(t.judge.judge).not.toHaveBeenCalled();
  });

  it('an unavailable answer is stored as such; a failed sheet, call or write never escapes', async () => {
    const t = make(undefined, async () => ({ ok: false, reason: 'judge_unavailable', detail: 'busy', latencyMs: 3 }));
    await t.svc.run(input());
    expect(t.create.mock.calls[0][0].data.second).toEqual({ unavailable: 'judge_unavailable', detail: 'busy' });
    t.create.mockRejectedValueOnce(new Error('db down'));
    await expect(t.svc.run(input())).resolves.toBeUndefined();
    await expect(t.svc.run(input({ sheet: Promise.reject(new Error('x')) }))).resolves.toBeUndefined();
    await expect(make(undefined, async () => { throw new Error('x'); }).svc.run(input())).resolves.toBeUndefined();
  });
});
