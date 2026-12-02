import { ConfigService } from '@nestjs/config';
import * as slot from '../../ai-assist/assist-slot';
import { AssistBusyError } from '../../ai-assist/assist-slot';
import type { MessagesTransport, TransportRequest } from '../../ai-gateway/transport.types';
import { PLAN_PROMPT_VERSION } from '../prompts/plan-agent-prompt';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { PLAN_LOOK_JOB } from '../trade-plans.tokens';
import { PlanAgentLlmService } from './plan-agent-llm.service';

jest.mock('../../ai-assist/assist-slot', () => {
  const actual = jest.requireActual('../../ai-assist/assist-slot');
  return { ...actual, runInSharedSlot: jest.fn(actual.runInSharedSlot) };
});

const BAR = Date.UTC(2026, 11, 1, 7, 15);
const hold = { action: 'HOLD', reason: 'holding above 25,850 swing low', evidence: ['12:45 close 25,912'], profitRisk: null, barTs: BAR };
const good = { decision: hold, report: 'trend intact', cancelWait: null };
const msg = (text: string, stop = 'end_turn') => ({ content: [{ type: 'text', text }], stop_reason: stop });

const runner = { runShared: jest.fn((_id: string, work: () => Promise<unknown>) => work()) };

function make(create: jest.Mock, env: Record<string, string> = {}, cfgOver: Partial<TradePlansConfig> = {}) {
  const config = new ConfigService({ SENTINEL_MODEL_TRIGGERED: 'claude-opus-5', ...env });
  const cfg = { ...parseTradePlansConfig({ TRADE_PLANS: 'shadow' }), ...cfgOver };
  const transport = { messages: { create } } as unknown as MessagesTransport;
  return new PlanAgentLlmService(config, runner as never, undefined, undefined, transport, cfg);
}

const packet = { plan: { id: 'p1', status: 'IN_TRADE' }, barTs: BAR };

describe('PlanAgentLlmService.decide', () => {
  const saved = process.env.AI_AGENTS;
  beforeAll(() => delete process.env.AI_AGENTS);
  afterAll(() => {
    if (saved !== undefined) process.env.AI_AGENTS = saved;
  });
  beforeEach(() => jest.clearAllMocks());

  it('valid JSON reply → ok with the decision', async () => {
    const create = jest.fn().mockResolvedValue(msg(JSON.stringify(good)));
    const r = await make(create).decide(packet, 'u1');
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.reply.decision).toEqual(hold);
    expect(r.reply.report).toBe('trend intact');
    expect(r.promptVersion).toBe(PLAN_PROMPT_VERSION);
    expect(typeof r.latencyMs).toBe('number');
  });

  it('transport throws twice → ok false NO_LOOK, reason contains the message; one bounded retry, same request', async () => {
    const create = jest.fn().mockRejectedValue(new Error('vertex 503 overloaded'));
    const r = await make(create).decide(packet, 'u1');
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.kind).toBe('NO_LOOK');
    expect(r.cause).toBe('TRANSPORT');
    expect(r.reason).toContain('vertex 503 overloaded');
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).toBe(create.mock.calls[0][0]);
  });

  it('transport error then a good reply → ok after the one retry', async () => {
    const create = jest.fn().mockRejectedValueOnce(new Error('socket hang up')).mockResolvedValueOnce(msg(JSON.stringify(good)));
    const r = await make(create).decide(packet, 'u1');
    expect(r.ok).toBe(true);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('deterministic transport error (status 400) → NO_LOOK TRANSPORT, no second call', async () => {
    const e = Object.assign(new Error('400 bad request'), { status: 400 });
    const create = jest.fn().mockRejectedValue(e);
    const r = await make(create).decide(packet, 'u1');
    expect(!r.ok && r.cause).toBe('TRANSPORT');
    expect(!r.ok && r.reason).toContain('400 bad request');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404])('status %s → no retry', async (status) => {
    const create = jest.fn().mockRejectedValue(Object.assign(new Error(`err ${status}`), { status }));
    await make(create).decide(packet, 'u1');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('invalid_request / grammar message → no retry', async () => {
    const create = jest.fn().mockRejectedValue(new Error('invalid_request_error: compiled grammar is too large'));
    const r = await make(create).decide(packet, 'u1');
    expect(!r.ok && r.cause).toBe('TRANSPORT');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('unexpected internal error (system prompt throws) → cause INTERNAL, no model call', async () => {
    const create = jest.fn();
    const svc = make(create);
    jest.spyOn(svc, 'systemPrompt').mockImplementation(() => {
      throw new Error('boom');
    });
    const r = await svc.decide(packet, 'u1');
    expect(!r.ok && r.cause).toBe('INTERNAL');
    expect(!r.ok && r.reason).toContain('boom');
    expect(create).not.toHaveBeenCalled();
  });

  it('reply with two decisions → ok false malformed, no retry', async () => {
    const create = jest.fn().mockResolvedValue(msg(JSON.stringify({ decisions: [hold, hold], report: 'x', cancelWait: null })));
    const r = await make(create).decide(packet, 'u1');
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('expected failure');
    expect(r.cause).toBe('MALFORMED');
    expect(r.reason).toContain('malformed');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('two JSON objects in the text → malformed', async () => {
    const create = jest.fn().mockResolvedValue(msg(JSON.stringify(good) + '\n' + JSON.stringify(good)));
    const r = await make(create).decide(packet, 'u1');
    expect(!r.ok && r.cause).toBe('MALFORMED');
  });

  it('refusal / cut-off reply → NO_LOOK, no retry', async () => {
    const create = jest.fn().mockResolvedValue(msg(JSON.stringify(good), 'max_tokens'));
    const r = await make(create).decide(packet, 'u1');
    expect(!r.ok && r.cause).toBe('MALFORMED');
    expect(create).toHaveBeenCalledTimes(1);
    const create2 = jest.fn().mockResolvedValue(msg('no', 'refusal'));
    const r2 = await make(create2).decide(packet, 'u1');
    expect(!r2.ok && r2.reason).toContain('declined');
  });

  it('limiter / slot busy → NO_LOOK cause BUSY, no retry', async () => {
    const create = jest.fn().mockRejectedValue(new AssistBusyError(60_000));
    const r = await make(create).decide(packet, 'u1');
    expect(!r.ok && r.cause).toBe('BUSY');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('request.system text contains the prompt version; user turn carries the version, the ₹ cap and the cap distance', async () => {
    const create = jest.fn().mockResolvedValue(msg(JSON.stringify(good)));
    await make(create).decide(packet, 'u1', { capRupees: 2000, capDistanceUnderlying: 41.5 });
    const req = create.mock.calls[0][0] as TransportRequest;
    const system = (req.system ?? []).map((s) => s.text).join('\n');
    expect(system).toContain(PLAN_PROMPT_VERSION);
    expect(system).toContain('trade-plan/');
    expect(system).toContain('₹2000');
    const user = JSON.parse(req.messages[0].content as string) as Record<string, unknown>;
    expect(Object.keys(user)[0]).toBe('promptVersion');
    expect(user.promptVersion).toBe(PLAN_PROMPT_VERSION);
    expect(user.hardCap).toEqual(expect.objectContaining({ rupeesPerOrder: 2000, capDistanceUnderlying: 41.5 }));
    expect(user.plan).toEqual(packet.plan);
    expect(req.model).toBe('claude-opus-5');
    expect((req as unknown as { output_config: { format?: unknown } }).output_config.format).toBeUndefined();
  });

  it('a cap above the configured ₹ risk never loosens the prompt; a packet cannot override the code-set fields', async () => {
    const create = jest.fn().mockResolvedValue(msg(JSON.stringify(good)));
    await make(create, {}, { riskRupees: 1500 }).decide({ ...packet, promptVersion: 'x', hardCap: { rupeesPerOrder: 99999 } }, 'u1', {
      capRupees: 5000,
      capDistanceUnderlying: null,
    });
    const req = create.mock.calls[0][0] as TransportRequest;
    const system = (req.system ?? []).map((s) => s.text).join('\n');
    expect(system).toContain('₹1500');
    expect(system).not.toContain('₹5000');
    const user = JSON.parse(req.messages[0].content as string) as Record<string, unknown>;
    expect(user.promptVersion).toBe(PLAN_PROMPT_VERSION);
    expect(user.hardCap).toEqual(expect.objectContaining({ rupeesPerOrder: 1500, capDistanceUnderlying: null }));
  });

  it('TRADE_PLAN_MODEL wins over SENTINEL_MODEL_TRIGGERED', async () => {
    const create = jest.fn().mockResolvedValue(msg(JSON.stringify(good)));
    await make(create, { TRADE_PLAN_MODEL: 'claude-sonnet-5' }).decide(packet, 'u1');
    expect((create.mock.calls[0][0] as TransportRequest).model).toBe('claude-sonnet-5');
  });

  it("runInSharedSlot called with job 'trade.plan', 60 s slot wait and 120 s timeout", async () => {
    const create = jest.fn().mockResolvedValue(msg(JSON.stringify(good)));
    await make(create).decide(packet, 'u1');
    const spy = slot.runInSharedSlot as unknown as jest.Mock;
    expect(spy).toHaveBeenCalledTimes(1);
    const opts = spy.mock.calls[0][2] as { job: string; maxWaitMs: number; timeoutMs: number };
    expect(opts).toEqual(expect.objectContaining({ job: PLAN_LOOK_JOB, maxWaitMs: 60_000 }));
    // The look's whole 120 s budget, less the few ms already spent.
    expect(opts.timeoutMs).toBeLessThanOrEqual(120_000);
    expect(opts.timeoutMs).toBeGreaterThan(119_000);
    expect(PLAN_LOOK_JOB).toBe('trade.plan');
  });

  it('a timeout after a retry reports the ACTUAL wait (the attempt and the look), not a flat 120 s', async () => {
    jest.useFakeTimers();
    try {
      const create = jest
        .fn()
        .mockImplementationOnce(() => new Promise((_, rej) => setTimeout(() => rej(new Error('ECONNRESET socket hang up')), 30_000)))
        .mockImplementationOnce(() => new Promise(() => undefined));
      const p = make(create).decide(packet, 'u1');
      await jest.advanceTimersByTimeAsync(120_001);
      const r = await p;
      expect(!r.ok && r.cause).toBe('TIMEOUT');
      expect(create).toHaveBeenCalledTimes(2);
      expect(!r.ok && r.reason).toMatch(/within 120 s \(this attempt waited 90 s\)/);
    } finally {
      jest.useRealTimers();
    }
  });

  it('timeout → NO_LOOK cause TIMEOUT, never throws', async () => {
    jest.useFakeTimers();
    try {
      const create = jest.fn(() => new Promise(() => undefined));
      const p = make(create).decide(packet, 'u1');
      await jest.advanceTimersByTimeAsync(120_001);
      const r = await p;
      expect(!r.ok && r.cause).toBe('TIMEOUT');
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('TRADE_PLANS off → NO_LOOK without any model call', async () => {
    const create = jest.fn();
    const r = await make(create, {}, { mode: 'off' }).decide(packet, 'u1');
    expect(!r.ok && r.cause).toBe('OFF');
    expect(create).not.toHaveBeenCalled();
    expect(runner.runShared).not.toHaveBeenCalled();
  });

  it('not wired (no injected transport, no cli/audit) → NO_LOOK, never throws', async () => {
    const config = new ConfigService({});
    const svc = new PlanAgentLlmService(config, runner as never, undefined, undefined, undefined, parseTradePlansConfig({ TRADE_PLANS: 'shadow' }));
    const r = await svc.decide(packet, 'u1');
    expect(!r.ok && r.cause).toBe('NOT_WIRED');
    expect(!r.ok && r.reason).toContain('not wired');
    expect(runner.runShared).not.toHaveBeenCalled();
  });
});
