import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../../common/prisma/prisma.service';
import type { AiCallRepository } from '../../ai-gateway/audit/ai-call.repository';
import type { ClaudeCliTransport } from '../../ai-gateway/providers/claude-cli.provider';
import type { SentinelCycleService } from '../../trade-sentinel/services/sentinel-cycle.service';
import { NEWS_CLAIM_SCHEMA } from './claim.schema';
import { ClaimExtractorService, NEWS_CLAIM_DAILY_CAP, NewsClaimBudgetError, NewsClaimReplyError } from './claim-extractor.service';
import type { ThreadArticle } from './threader.domain';

const create = jest.fn();
const transportOpts: Array<{ judge: string; jobOf: () => string }> = [];

jest.mock('../../ai-gateway/audit/recorded-transport', () => ({
  aiCallsRecordingOn: () => true,
  directRecordedTransport: (opts: { judge: string; jobOf: () => string }) => {
    transportOpts.push(opts);
    return { messages: { create } };
  },
}));

const okReply = (o: Record<string, unknown> = {}) => ({
  content: [{ type: 'text', text: JSON.stringify({ existingKey: null, subject: 'RBI', event: 'DEC-MPC', topic: 'POLICY-RATE', stance: 'HIKE', kind: 'rates', eventKind: 'rbi_mpc', ...o }) }],
  stop_reason: 'end_turn',
});

const article: ThreadArticle = {
  id: 'cmx1o487p1rl3tf01rnnfxk3l',
  title: 'RBI likely to raise rates by 50 bps in December policy: SBI Research',
  summary: null,
  source: 'Economic Times',
  publishedAt: new Date('2026-11-29T09:34:44Z'),
  fetchedAt: new Date('2026-11-29T09:40:00Z'),
  importance: 78,
  takeaway: null,
  sourceType: null,
};

function svc(opts: { ledger?: number | (() => Promise<number>); env?: Record<string, string> } = {}) {
  const env: Record<string, string> = { SENTINEL_JUDGE: 'vertex', ...(opts.env ?? {}) };
  const config = { get: (k: string) => env[k] } as unknown as ConfigService;
  const ledger = opts.ledger ?? 0;
  const count = jest.fn(typeof ledger === 'function' ? ledger : async () => ledger);
  const prisma = { aiCall: { count } } as unknown as PrismaService;
  const s = new ClaimExtractorService(config, {} as ClaudeCliTransport, {} as AiCallRepository, {} as SentinelCycleService, prisma);
  return { s, count };
}

describe('ClaimExtractorService (fake transport, no real AI)', () => {
  beforeEach(() => {
    create.mockReset();
    transportOpts.length = 0;
  });

  it('job news.claim, Haiku, effort low, json_schema output; returns the claim key', async () => {
    create.mockResolvedValue(okReply());
    const { s, count } = svc();
    await expect(s.claimKey(article)).resolves.toEqual({ key: 'RBI|DEC-MPC|HIKE', kind: 'rates', eventKind: 'rbi_mpc', topic: 'POLICY-RATE' });
    const req = create.mock.calls[0][0];
    expect(req.model).toBe('claude-haiku-5-5');
    expect(req.output_config).toEqual({ effort: 'low', format: { type: 'json_schema', schema: NEWS_CLAIM_SCHEMA } });
    expect(req.messages[0].content).toContain(JSON.stringify(article.title));
    expect(transportOpts[0].jobOf()).toBe('news.claim');
    expect((count.mock.calls[0] as unknown as [{ where: { job: string } }])[0].where.job).toBe('news.claim');
  });

  it('NEWS_CLAIM_MODEL overrides the model', async () => {
    create.mockResolvedValue(okReply());
    await svc({ env: { NEWS_CLAIM_MODEL: 'claude-sonnet-5' } }).s.claimKey(article);
    expect(create.mock.calls[0][0].model).toBe('claude-sonnet-5');
  });

  it('reserves the cap synchronously: two concurrent calls at 399 recorded → one call, one NewsClaimBudgetError', async () => {
    create.mockResolvedValue(okReply());
    const { s } = svc({ ledger: NEWS_CLAIM_DAILY_CAP - 1 });
    const results = await Promise.allSettled([s.claimKey(article), s.claimKey(article)]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(NewsClaimBudgetError);
  });

  it('the in-process count caps even when ai_calls is unreadable', async () => {
    create.mockResolvedValue(okReply());
    const { s } = svc({ ledger: () => Promise.reject(new Error('db down')) });
    for (let i = 0; i < NEWS_CLAIM_DAILY_CAP; i++) await s.claimKey(article);
    await expect(s.claimKey(article)).rejects.toBeInstanceOf(NewsClaimBudgetError);
    expect(create).toHaveBeenCalledTimes(NEWS_CLAIM_DAILY_CAP);
  });

  it('a call refused before dispatch (agent busy) gives its slot back; a provider error does not', async () => {
    const busy = Object.assign(new Error('busy'), { name: 'AgentBusyError' });
    const { s } = svc({ ledger: NEWS_CLAIM_DAILY_CAP - 1 });
    create.mockRejectedValueOnce(busy);
    await expect(s.claimKey(article)).rejects.toBe(busy);
    create.mockRejectedValueOnce(new Error('529 overloaded'));
    await expect(s.claimKey(article)).rejects.toThrow('529');
    await expect(s.claimKey(article)).rejects.toBeInstanceOf(NewsClaimBudgetError);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('only a finished reply is parsed; non-JSON or invalid replies are NewsClaimReplyError', async () => {
    const { s } = svc();
    create.mockResolvedValueOnce({ ...okReply(), stop_reason: 'max_tokens' });
    await expect(s.claimKey(article)).rejects.toBeInstanceOf(NewsClaimReplyError);
    create.mockResolvedValueOnce({ content: [{ type: 'text', text: 'Sure, here it is' }], stop_reason: 'end_turn' });
    await expect(s.claimKey(article)).rejects.toBeInstanceOf(NewsClaimReplyError);
    create.mockResolvedValueOnce(okReply({ kind: 'macro' }));
    await expect(s.claimKey(article)).rejects.toBeInstanceOf(NewsClaimReplyError);
    create.mockResolvedValueOnce({ ...okReply(), stop_reason: null });
    await expect(s.claimKey(article)).resolves.toMatchObject({ key: 'RBI|DEC-MPC|HIKE' });
  });

  it('offers the known keys and honours a reuse', async () => {
    create.mockResolvedValue(okReply({ existingKey: 'RBI|RBI_MPC-20261204|HIKE' }));
    const { s } = svc();
    const c = await s.claimKey(article, [{ key: 'RBI|RBI_MPC-20261204|HIKE', kind: 'rates', title: 'Indian bonds steady after RBI minutes signal more rate hikes' }]);
    expect(c.key).toBe('RBI|RBI_MPC-20261204|HIKE');
    expect(create.mock.calls[0][0].messages[0].content).toContain('RBI|RBI_MPC-20261204|HIKE');
  });
});
