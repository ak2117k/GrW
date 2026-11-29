import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { AiCallRepository } from '../../ai-gateway/audit/ai-call.repository';
import { withAiCallContext } from '../../ai-gateway/audit/ai-call-context';
import { aiCallsRecordingOn, directRecordedTransport } from '../../ai-gateway/audit/recorded-transport';
import { ClaudeCliTransport } from '../../ai-gateway/providers/claude-cli.provider';
import type { MessagesTransport, TransportMessage, TransportRequest } from '../../ai-gateway/transport.types';
import { parseJsonReply } from '../../ai-assist/assist-llm.service';
import { AssistBusyError, runInSharedSlot } from '../../ai-assist/assist-slot';
import { istDayStart } from '../../signal-trader/domain/execution';
import { judgeTransportFrom } from '../../trade-sentinel/services/llm-transport';
import { SentinelCycleService } from '../../trade-sentinel/services/sentinel-cycle.service';
import { buildClaimMessage, CLAIM_KNOWN_KEYS_MAX, NEWS_CLAIM_SYSTEM, type KnownThreadKey } from './claim.prompt';
import { NEWS_CLAIM_SCHEMA, validateClaimReply } from './claim.schema';
import { normalizeClaimKey, type ClaimKey, type ThreadArticle } from './threader.domain';

/** The `ai_calls.job` label and `config/ai-agents.json` key (agent background). */
export const NEWS_CLAIM_JOB = 'news.claim';
/** NEWS_CLAIM_MODEL overrides. */
export const NEWS_CLAIM_DEFAULT_MODEL = 'claude-haiku-5-5';
/** At most this many claim calls per IST day (plan Global Constraints). */
export const NEWS_CLAIM_DAILY_CAP = 400;
const NEWS_CLAIM_MAX_TOKENS = 1_000;
/** Shared-slot wait when the transport is the CLI. */
const CLI_MAX_WAIT_MS = 60_000;
/** Stop reasons of a reply that finished; anything else is never parsed (null = a transport that reports none). */
const COMPLETE_STOPS: ReadonlySet<string> = new Set(['end_turn', 'stop_sequence']);
/** Refused before dispatch: nothing was spent (by class name, as the ops manager does). */
const PRE_DISPATCH_SKIPS: readonly string[] = ['AgentBusyError', 'AiQueueTimeout', 'AssistBusyError'];

/** The day's claim budget is spent: the caller keys the article by the fallback. */
export class NewsClaimBudgetError extends Error {
  constructor(cap: number) {
    super(`news.claim daily cap ${cap} reached`);
    this.name = 'NewsClaimBudgetError';
    Object.setPrototypeOf(this, NewsClaimBudgetError.prototype);
  }
}

/** The model answered but the reply is unusable (cut off, not JSON, failed validation). About this article. */
export class NewsClaimReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NewsClaimReplyError';
    Object.setPrototypeOf(this, NewsClaimReplyError.prototype);
  }
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isPreDispatchSkip = (e: unknown): boolean =>
  e instanceof AssistBusyError ||
  (!!e && typeof e === 'object' && [(e as Error).name, (e as object).constructor?.name].some((n) => !!n && PRE_DISPATCH_SKIPS.includes(n)));

function replyTextOf(m: TransportMessage): string {
  return (m.content ?? []).filter((b) => b.type === 'text').map((b) => (b as { text?: string }).text ?? '').join('');
}

/**
 * `news.claim` (news engine Task 2): one article → claim key SUBJECT|EVENT|STANCE, kind of news and event kind.
 * Transport as news-ai: `directRecordedTransport` (SENTINEL_JUDGE; one ai_calls row per call; AI_AGENTS=on routes the
 * job by config/ai-agents.json → background), the CLI takes the sentinel's SHARED slot. Default model Haiku, effort low.
 *
 * Budget: ≤ NEWS_CLAIM_DAILY_CAP calls per IST day. The cap is checked and a slot reserved in ONE synchronous step
 * (no await between), raised to the ai_calls count of successful calls today (max, never sum); a call refused before
 * dispatch (busy agent / shared slot) gives its slot back.
 *
 * Throws: NewsClaimBudgetError (cap spent), NewsClaimReplyError (unusable reply), or the provider / busy error
 * unchanged (says nothing about the article).
 */
@Injectable()
export class ClaimExtractorService {
  private readonly logger = new Logger(ClaimExtractorService.name);
  private transport: MessagesTransport | null = null;
  private callsDay = '';
  private callsToday = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly cli: ClaudeCliTransport,
    private readonly calls: AiCallRepository,
    private readonly cycle: SentinelCycleService,
    private readonly prisma: PrismaService,
  ) {}

  /** The claim of one article. `known` = open threads offered for key reuse (most recent first). */
  async claimKey(article: ThreadArticle, known: readonly KnownThreadKey[] = []): Promise<ClaimKey> {
    const dayStart = istDayStart(new Date());
    const recorded = await this.recordedToday(dayStart);
    const reservation = this.reserve(dayStart, recorded);
    if (!reservation) throw new NewsClaimBudgetError(NEWS_CLAIM_DAILY_CAP);

    const offered = known.slice(0, CLAIM_KNOWN_KEYS_MAX);
    const model = this.config.get<string>('NEWS_CLAIM_MODEL')?.trim() || NEWS_CLAIM_DEFAULT_MODEL;
    const request: TransportRequest = {
      model,
      max_tokens: NEWS_CLAIM_MAX_TOKENS,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: NEWS_CLAIM_SCHEMA as unknown as Record<string, unknown> } },
      system: [{ type: 'text', text: NEWS_CLAIM_SYSTEM, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: buildClaimMessage(article, offered) }],
      cli: { effort: 'low' },
    };
    let message: TransportMessage;
    try {
      const t = this.transportFor();
      const owner = this.config.get<string>('HUB_OWNER_USER_ID')?.trim() || undefined;
      const call = () => withAiCallContext({ userId: owner }, () => t.messages.create(request));
      message =
        judgeTransportFrom(this.config.get<string>('SENTINEL_JUDGE')) === 'cli'
          ? await runInSharedSlot(this.cycle, call, { maxWaitMs: CLI_MAX_WAIT_MS, job: NEWS_CLAIM_JOB })
          : await call();
    } catch (e) {
      if (isPreDispatchSkip(e)) this.release(reservation);
      throw e;
    }
    if (message.stop_reason != null && !COMPLETE_STOPS.has(message.stop_reason)) {
      throw new NewsClaimReplyError(`reply stopped (${message.stop_reason})`);
    }
    let parsed: unknown;
    try {
      parsed = parseJsonReply(message);
    } catch (e) {
      throw new NewsClaimReplyError(`${msg(e)}: ${replyTextOf(message).slice(0, 80)}`);
    }
    const v = validateClaimReply(
      parsed,
      offered.map((k) => normalizeClaimKey(k.key)).filter((k): k is string => !!k),
    );
    if (!v.ok) throw new NewsClaimReplyError(`invalid reply: ${v.error}`);
    return v.value;
  }

  /** Successful news.claim ai_calls rows since IST midnight; 0 when unreadable (the in-process count still caps). */
  private async recordedToday(dayStart: Date): Promise<number> {
    try {
      return await this.prisma.aiCall.count({ where: { job: NEWS_CLAIM_JOB, createdAt: { gte: dayStart }, errorClass: null } });
    } catch (e) {
      this.logger.warn(`[news-claim] ai_calls count unavailable, capping on the in-process count: ${msg(e)}`);
      return 0;
    }
  }

  /** Synchronous: roll the IST day, raise to the ledger count, then take one slot or refuse. */
  private reserve(dayStart: Date, recorded: number): { day: string } | null {
    const day = dayStart.toISOString();
    if (day !== this.callsDay) {
      this.callsDay = day;
      this.callsToday = 0;
    }
    this.callsToday = Math.max(this.callsToday, recorded);
    if (this.callsToday >= NEWS_CLAIM_DAILY_CAP) return null;
    this.callsToday++;
    return { day };
  }

  private release(reservation: { day: string }): void {
    if (reservation.day === this.callsDay && this.callsToday > 0) this.callsToday--;
  }

  private transportFor(): MessagesTransport {
    if (!this.transport) {
      this.transport = directRecordedTransport({
        judge: judgeTransportFrom(this.config.get<string>('SENTINEL_JUDGE')),
        cli: this.cli,
        apiKey: this.config.get<string>('ANTHROPIC_API_KEY'),
        record: aiCallsRecordingOn(this.config.get<string>('AI_CALLS_RECORD')),
        audit: this.calls,
        jobOf: () => NEWS_CLAIM_JOB,
      });
    }
    return this.transport;
  }
}
