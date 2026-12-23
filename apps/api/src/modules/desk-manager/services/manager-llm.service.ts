import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { runInSharedSlot } from '../../ai-assist/assist-slot';
import { withAiCallContext } from '../../ai-gateway/audit/ai-call-context';
import { AiCallRepository } from '../../ai-gateway/audit/ai-call.repository';
import { directOrFailoverTransport } from '../../ai-gateway/audit/failover-transport';
import { aiCallsRecordingOn } from '../../ai-gateway/audit/recorded-transport';
import { ClaudeCliTransport } from '../../ai-gateway/providers/claude-cli.provider';
import type { MessagesTransport, TransportRequest } from '../../ai-gateway/transport.types';
import { AUTHORITY_STATE, type AuthorityStatePort } from '../../exit-authority/exit-authority.tokens';
import { judgeTransportFrom } from '../../trade-sentinel/services/llm-transport';
import { SentinelCycleService } from '../../trade-sentinel/services/sentinel-cycle.service';
import { DESK_MANAGER_CONFIG, type DeskManagerConfig } from '../desk-manager.config';
import { authorityLive } from '../domain/authority';
import type { DeskPacket } from '../domain/desk.types';
import { signalsOnlyOn } from '../domain/signal-basis';
import { EVENTS_PROMPT_SUFFIX, EVENTS_SECTION, SIGNALS_PROMPT_SUFFIX, SIGNALS_SECTION, managerPromptVersion, managerSystemPrompt, managerUserMessage, type PlansPromptMode } from '../domain/manager-prompt';

/** `ai_calls.job` for every manager call; config/ai-agents.json routes it to the trading agent (1 at once, 120 s). */
export const MANAGER_JOB = 'desk.manager';
/**
 * `ai_calls.job` of the supreme confirm call (trade agent exit authority). config/ai-agents.json routes it to the
 * trading agent with its own semaphore and a 30 s timeout, so a confirm never waits behind a manager run.
 */
export const SUPREME_CONFIRM_JOB = 'desk.confirm';
/** Slot wait + call (matches config/ai-agents.json desk.manager timeoutMs). */
export const MANAGER_TIMEOUT_MS = 120_000;
const MAX_TOKENS = 12_000;

/** The raw reply text (UNPARSED: the runner parses it, so a malformed reply is stored with its text). */
export interface ManagerLlmReply {
  text: string;
  ms: number;
  model: string;
  /** The system prompt version sent: desk-manager-v6 without the NEWS section, v7 with it (final fix M3). */
  promptVersion?: string;
}

/**
 * The manager AI call: one desk packet → the reply text.
 *
 * - Model: DESK_MANAGER_MODEL (Opus 5.5), effort high. Reply contract in the prompt, checked by parseManagerReply
 *   (no structured-output schema: Vertex rejects its compiled grammar as too large).
 * - Prompt: the static system prompt (cache_control ephemeral), the packet last in the user message.
 * - Transport: the sentinel's direct binding wrapped in the ai_calls recorder, job 'desk.manager', userId = owner.
 * - Capacity: runInSharedSlot (lane 'signals'); with AI agents on, the trading agent serves it.
 * Throws on refusal, timeout or busy (the runner records the error and acts on nothing).
 */
@Injectable()
export class ManagerLlmService {
  private transport: MessagesTransport | null = null;
  private confirmTransport: MessagesTransport | null = null;
  private system: string | null = null;
  private authoritySystem: string | null = null;
  /** The news variants, keyed by the base prompt they extend. */
  private readonly newsSystem = new Map<string, string>();
  /** M1 Task 15: the PLANS variants (TRADE_PLANS shadow / on), keyed by authority|news. */
  private readonly plansSystem = new Map<string, string>();

  constructor(
    private readonly config: ConfigService,
    private readonly cli: ClaudeCliTransport,
    private readonly calls: AiCallRepository,
    private readonly cycle: SentinelCycleService,
    @Inject(DESK_MANAGER_CONFIG) private readonly cfg: DeskManagerConfig,
    // Trade agent exit authority: live adds the trade-agents / briefs section to the system prompt. Absent ⇒ off.
    @Optional() @Inject(AUTHORITY_STATE) private readonly authority?: AuthorityStatePort | null,
  ) {}

  /**
   * The system prompt in force: today's (off), or with the trade-agents / briefs section (authority live).
   * `news`: the packet carries a news block (NEWS_ENGINE shadow / on) ⇒ plus the NEWS section; else unchanged.
   */
  systemPrompt(opts: { news?: boolean; plans?: boolean | PlansPromptMode } = {}): string {
    // M1 Task 15: `plans` (the runner's PLAN_DESK is enabled) adds the PLANS section for that TRADE_PLANS mode
    // ('shadow' records only / 'on' live-plan ownership; true = 'on'); without it, unchanged.
    if (opts.plans) {
      const mode: PlansPromptMode = opts.plans === 'shadow' ? 'shadow' : 'on';
      const authority = authorityLive(this.authority);
      const key = `${authority}|${opts.news === true}|${mode}`;
      let hit = this.plansSystem.get(key);
      if (hit === undefined) {
        hit = managerSystemPrompt(this.cfg, { authority, news: opts.news === true, plans: mode });
        this.plansSystem.set(key, hit);
      }
      return hit;
    }
    const base = authorityLive(this.authority)
      ? (this.authoritySystem ??= managerSystemPrompt(this.cfg, { authority: true }))
      : (this.system ??= managerSystemPrompt(this.cfg));
    if (!opts.news) return base;
    let hit = this.newsSystem.get(base);
    if (hit === undefined) {
      hit = managerSystemPrompt(this.cfg, { authority: authorityLive(this.authority), news: true });
      this.newsSystem.set(base, hit);
    }
    return hit;
  }

  /**
   * One short supreme call outside the manager cycle (the supreme confirm): the caller's request through the same
   * recorded transport kind as decide() (job SUPREME_CONFIRM_JOB, so an AI agent gates it on its own semaphore and
   * it never queues behind a running manager call), bounded by `timeoutMs`. Returns the reply text; throws on
   * refusal, timeout or busy.
   */
  async send(userId: string, request: TransportRequest, timeoutMs: number): Promise<string> {
    const t = (this.confirmTransport ??= this.recorded(SUPREME_CONFIRM_JOB));
    const call = runInSharedSlot(this.cycle, () => withAiCallContext({ userId }, () => t.messages.create(request)), {
      maxWaitMs: timeoutMs,
      timeoutMs,
      lane: 'signals',
      job: SUPREME_CONFIRM_JOB,
    });
    const message = await withDeadline(call, timeoutMs);
    if (message.stop_reason === 'refusal') throw new Error('the model declined');
    return (message.content ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
  }

  async decide(userId: string, packet: DeskPacket, opts: { plans?: boolean | PlansPromptMode } = {}): Promise<ManagerLlmReply> {
    const started = Date.now();
    const news = packet.news !== undefined;
    const plans: PlansPromptMode | false = opts.plans === 'shadow' ? 'shadow' : opts.plans === true || opts.plans === 'on' ? 'on' : false;
    const base = plans ? this.systemPrompt({ news, plans }) : this.systemPrompt({ news });
    const events = packet.events !== undefined;
    const signals = signalsOnlyOn(process.env);
    const system = [base, ...(events ? [EVENTS_SECTION] : []), ...(signals ? [SIGNALS_SECTION] : [])].join('\n\n');
    const request: TransportRequest = {
      model: this.cfg.model,
      max_tokens: MAX_TOKENS,
      // No output_config.format: Vertex refused this schema ("compiled grammar is too large", 2026-11-27). The
      // prompt states the reply contract and parseManagerReply re-checks every field, so nothing is lost.
      output_config: { effort: 'high' },
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: managerUserMessage(packet) }],
      cli: { effort: 'high' },
    };
    const t = (this.transport ??= this.recorded());
    const call = runInSharedSlot(this.cycle, () => withAiCallContext({ userId }, () => t.messages.create(request)), {
      maxWaitMs: MANAGER_TIMEOUT_MS,
      timeoutMs: MANAGER_TIMEOUT_MS,
      lane: 'signals',
      job: MANAGER_JOB,
    });
    const message = await withDeadline(call, MANAGER_TIMEOUT_MS);
    if (message.stop_reason === 'refusal') throw new Error('the model declined');
    const text = (message.content ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
    return { text, ms: Date.now() - started, model: this.cfg.model, promptVersion: `${plans ? managerPromptVersion({ news, plans }) : managerPromptVersion({ news })}${events ? EVENTS_PROMPT_SUFFIX : ''}${signals ? SIGNALS_PROMPT_SUFFIX : ''}` };
  }

  /**
   * The recorded direct transport, with ROUTE FAILOVER (trade agent exit authority Task 2/7) when `AI_FAILOVER` is on
   * (default on when TRADE_AGENT_AUTHORITY=live): AI_FAILOVER_CHAIN routes (default vertex,cli; +api with a key), the
   * first answer wins. Off: exactly `directRecordedTransport(...)` as before. Serves decide() and send() (the supreme
   * confirm), so neither is lost to one provider's outage.
   */
  private recorded(job: string = MANAGER_JOB): MessagesTransport {
    return directOrFailoverTransport({
      judge: judgeTransportFrom(this.config.get<string>('SENTINEL_JUDGE')),
      cli: this.cli,
      apiKey: this.config.get<string>('ANTHROPIC_API_KEY'),
      record: aiCallsRecordingOn(this.config.get<string>('AI_CALLS_RECORD')),
      audit: this.calls,
      jobOf: () => job,
      env: {
        AI_FAILOVER: this.config.get<string>('AI_FAILOVER'),
        AI_FAILOVER_CHAIN: this.config.get<string>('AI_FAILOVER_CHAIN'),
        TRADE_AGENT_AUTHORITY: this.config.get<string>('TRADE_AGENT_AUTHORITY'),
        ANTHROPIC_API_KEY: this.config.get<string>('ANTHROPIC_API_KEY'),
      },
      caller: job,
    });
  }
}

/** Reject once `ms` has passed (the CLI path has no caller-side abort; the agent path aborts on its own budget). */
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`desk manager AI timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}
