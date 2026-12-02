import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { runInSharedSlot, type SharedSlotRunner } from '../../ai-assist/assist-slot';
import { withAiCallContext } from '../../ai-gateway/audit/ai-call-context';
import { AiCallRepository } from '../../ai-gateway/audit/ai-call.repository';
import { aiCallsRecordingOn, directRecordedTransport } from '../../ai-gateway/audit/recorded-transport';
import { ClaudeCliTransport } from '../../ai-gateway/providers/claude-cli.provider';
import type { MessagesTransport, TransportMessage, TransportRequest } from '../../ai-gateway/transport.types';
import { judgeTransportFrom } from '../../trade-sentinel/services/llm-transport';
import { SentinelCycleService } from '../../trade-sentinel/services/sentinel-cycle.service';
import { parsePlanReply } from '../domain/plan-agent-schema';
import type { PlanReply } from '../domain/plan.types';
import { PLAN_PROMPT_VERSION, planAgentSystemPrompt } from '../prompts/plan-agent-prompt';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { PLAN_LOOK_JOB, TRADE_PLANS_CONFIG } from '../trade-plans.tokens';

/** Whole look budget (slot wait + call + the one retry), matching config/ai-agents.json trade.plan timeoutMs. */
export const PLAN_AGENT_TIMEOUT_MS = 120_000;
/** Longest wait for a free model slot / limiter admission. */
export const PLAN_AGENT_SLOT_WAIT_MS = 60_000;
/** The one transport retry is made only while at least this much of the budget is left. */
export const PLAN_AGENT_RETRY_MIN_LEFT_MS = 15_000;
const MAX_TOKENS = 4_000;
const DEFAULT_MODEL = 'claude-opus-5';

/** Why a look produced no decision. The look (Task 21) records a NO_LOOK decision row; nothing is guessed. */
export type PlanNoLookCause = 'OFF' | 'NOT_WIRED' | 'BUSY' | 'TIMEOUT' | 'TRANSPORT' | 'REFUSED' | 'MALFORMED' | 'INTERNAL';

export type PlanAgentResult =
  | { ok: true; reply: PlanReply; latencyMs: number; model: string; promptVersion: string }
  | { ok: false; kind: 'NO_LOOK'; cause: PlanNoLookCause; reason: string; latencyMs: number; model: string; promptVersion: string };

export interface PlanAgentCap {
  /** The hard ₹ risk cap for the order (≤ TRADE_PLAN_RISK_RUPEES; a larger value is clamped, never loosened). */
  capRupees?: number;
  /** capRupees ÷ (qty × |delta|): the cap as an underlying distance, computed by the look. null = unknown. */
  capDistanceUnderlying?: number | null;
}

/** Reports the ACTUAL wait: the look's elapsed time and, when shorter (a retry), this attempt's own wait. */
class PlanTimeoutError extends Error {
  constructor(lookMs: number, attemptMs: number) {
    const look = Math.round(lookMs / 1000);
    const attempt = Math.round(attemptMs / 1000);
    super(`no plan decision within ${look} s${attempt < look ? ` (this attempt waited ${attempt} s)` : ''}`);
    this.name = 'PlanTimeoutError';
  }
}

class PlanReplyError extends Error {
  constructor(
    readonly noLook: 'REFUSED' | 'MALFORMED',
    message: string,
  ) {
    super(message);
    this.name = 'PlanReplyError';
  }
}

const DETERMINISTIC_STATUS: ReadonlySet<number> = new Set([400, 401, 403, 404]);

/** An error that a resend of the same request would hit again: HTTP 400/401/403/404, invalid_request or a grammar refusal. */
function isDeterministic(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && DETERMINISTIC_STATUS.has(status)) return true;
  }
  return /invalid_request|grammar/i.test(msgOf(err));
}

function isBusy(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AssistBusyError' || err.name === 'AgentBusyError');
}

/**
 * THE TRADING AGENT'S MODEL CALL (job `trade.plan`, spec 2026-11-30 §6.3). One plan packet + the plan agent's
 * system prompt → one strictly parsed PlanReply, or a typed NO_LOOK. Trading rules are NOT checked here: the look
 * runs validatePlanDecision with the plan context.
 *
 * - Transport: the entry judge's stack — directRecordedTransport(judgeTransportFrom(SENTINEL_JUDGE)), one
 *   ai_calls row per attempt with job 'trade.plan' and the user id; capacity via runInSharedSlot (job
 *   'trade.plan' = the global limiter's capped plan tier, never the exit lane).
 * - Prompt version: in the system prompt AND as the FIRST key of the user turn, which ai_calls always stores
 *   (the system prompt is stored by hash after its first full write), so every row names its version.
 * - The reply is untrusted: strict parse, no re-asking. One bounded retry on a transport error only (same
 *   request object, inside the same 120 s budget); busy, timeout, refusal and a malformed reply are not retried.
 * - Never throws. TRADE_PLANS=off → NO_LOOK with no model call.
 */
@Injectable()
export class PlanAgentLlmService {
  private readonly logger = new Logger(PlanAgentLlmService.name);
  private transport: MessagesTransport | null = null;
  private readonly cfg: TradePlansConfig;
  private readonly systems = new Map<number, string>();

  constructor(
    private readonly config: ConfigService,
    private readonly cycle: SentinelCycleService,
    @Optional() private readonly cli?: ClaudeCliTransport,
    @Optional() private readonly calls?: AiCallRepository,
    @Optional() @Inject('PLAN_AGENT_TRANSPORT') private readonly injected?: MessagesTransport,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig,
  ) {
    this.cfg = cfg ?? parseTradePlansConfig(process.env);
  }

  get model(): string {
    return this.config.get<string>('TRADE_PLAN_MODEL') || this.cfg.model || this.config.get<string>('SENTINEL_MODEL_TRIGGERED') || DEFAULT_MODEL;
  }

  /** The system prompt for a ₹ cap (cached per cap value: identical for every look, so the provider can cache it). */
  systemPrompt(capRupees: number): string {
    let s = this.systems.get(capRupees);
    if (s === undefined) {
      s = planAgentSystemPrompt({ maxLots: this.cfg.maxLots, reentriesPerPlan: this.cfg.reentriesPerPlan, riskRupees: capRupees });
      this.systems.set(capRupees, s);
    }
    return s;
  }

  /** The ₹ cap in force: the caller's value only when it is tighter than the configured one. */
  private capOf(cap: PlanAgentCap): number {
    const c = cap.capRupees;
    return typeof c === 'number' && Number.isFinite(c) && c > 0 ? Math.min(c, this.cfg.riskRupees) : this.cfg.riskRupees;
  }

  /** The user turn: version first (always stored on ai_calls), the code-set cap, then the packet. Code wins on key clashes. */
  userMessage(packet: Record<string, unknown>, capRupees: number, capDistanceUnderlying: number | null): string {
    const dist = typeof capDistanceUnderlying === 'number' && Number.isFinite(capDistanceUnderlying) && capDistanceUnderlying > 0 ? capDistanceUnderlying : null;
    const hardCap = {
      rupeesPerOrder: capRupees,
      capDistanceUnderlying: dist,
      note: 'capDistanceUnderlying = the hard ₹ cap for the lots in question as an underlying distance (null = unknown). Within one N15 the stop is inside the noise: no ENTER / RE_ENTER / ADD.',
    };
    const msg: Record<string, unknown> = { promptVersion: PLAN_PROMPT_VERSION, hardCap, ...packet };
    msg.promptVersion = PLAN_PROMPT_VERSION;
    msg.hardCap = hardCap;
    return JSON.stringify(msg);
  }

  async decide(packet: Record<string, unknown>, userId: string, cap: PlanAgentCap = {}): Promise<PlanAgentResult> {
    const started = Date.now();
    const model = this.model;
    const base = { model, promptVersion: PLAN_PROMPT_VERSION };
    const noLook = (cause: PlanNoLookCause, reason: string): PlanAgentResult => {
      this.logger.warn(`[trade.plan] no look (${cause}): ${reason}`);
      return { ok: false, kind: 'NO_LOOK', cause, reason, latencyMs: Date.now() - started, ...base };
    };
    try {
      if (this.cfg.mode === 'off') return noLook('OFF', 'TRADE_PLANS off');
      let transport: MessagesTransport;
      try {
        transport = this.transportFor();
      } catch (err) {
        return noLook('NOT_WIRED', msgOf(err));
      }
      const capRupees = this.capOf(cap);
      const request = {
        model,
        max_tokens: MAX_TOKENS,
        // No output_config.format: the reply contract is in the prompt and parsePlanReply re-checks it (as the
        // desk manager; Vertex can refuse a large compiled grammar).
        output_config: { effort: 'high' },
        system: [{ type: 'text', text: this.systemPrompt(capRupees), cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: this.userMessage(packet, capRupees, cap.capDistanceUnderlying ?? null) }],
        cli: { effort: 'high' },
      } as unknown as TransportRequest;

      const deadline = started + PLAN_AGENT_TIMEOUT_MS;
      let message: TransportMessage;
      try {
        message = await this.attempt(transport, request, userId, deadline);
      } catch (err) {
        if (isBusy(err)) return noLook('BUSY', msgOf(err));
        if (err instanceof PlanTimeoutError) return noLook('TIMEOUT', err.message);
        // A deterministic refusal (bad request, auth, not found, grammar) fails the same way twice: no retry.
        if (isDeterministic(err)) return noLook('TRANSPORT', msgOf(err));
        const left = deadline - Date.now();
        if (left < PLAN_AGENT_RETRY_MIN_LEFT_MS) return noLook('TRANSPORT', msgOf(err));
        this.logger.warn(`[trade.plan] transport error, one retry: ${msgOf(err)}`);
        try {
          message = await this.attempt(transport, request, userId, deadline);
        } catch (err2) {
          if (isBusy(err2)) return noLook('BUSY', msgOf(err2));
          if (err2 instanceof PlanTimeoutError) return noLook('TIMEOUT', err2.message);
          return noLook('TRANSPORT', `${msgOf(err2)} (after one retry; first: ${msgOf(err)})`);
        }
      }

      try {
        const reply = replyOf(message);
        return { ok: true, reply, latencyMs: Date.now() - started, ...base };
      } catch (err) {
        if (err instanceof PlanReplyError) return noLook(err.noLook, err.message);
        return noLook('MALFORMED', `malformed: ${msgOf(err)}`);
      }
    } catch (err) {
      // Our own code failed (prompt build, packet serialisation, ...), not the provider.
      return noLook('INTERNAL', msgOf(err));
    }
  }

  /** One call through the shared slot, bounded by what is left of the look's budget. */
  private async attempt(transport: MessagesTransport, request: TransportRequest, userId: string, deadline: number): Promise<TransportMessage> {
    const left = Math.max(1, deadline - Date.now());
    const attemptStart = Date.now();
    const lookStart = deadline - PLAN_AGENT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PlanTimeoutError(Date.now() - lookStart, Date.now() - attemptStart)), left);
      timer.unref?.();
    });
    const call = runInSharedSlot(
      this.cycle as unknown as SharedSlotRunner,
      () => withAiCallContext({ userId }, () => transport.messages.create(request)),
      { maxWaitMs: Math.min(PLAN_AGENT_SLOT_WAIT_MS, left), job: PLAN_LOOK_JOB, timeoutMs: left },
    );
    call.catch(() => undefined);
    try {
      return await Promise.race([call, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private transportFor(): MessagesTransport {
    if (this.injected) return this.injected;
    if (!this.transport) {
      if (!this.cli || !this.calls) throw new Error('the AI gateway is not wired into the trade-plans module');
      this.transport = directRecordedTransport({
        judge: judgeTransportFrom(this.config.get<string>('SENTINEL_JUDGE')),
        cli: this.cli,
        apiKey: this.config.get<string>('ANTHROPIC_API_KEY'),
        record: aiCallsRecordingOn(this.config.get<string>('AI_CALLS_RECORD')),
        audit: this.calls,
        jobOf: () => PLAN_LOOK_JOB,
      });
    }
    return this.transport;
  }
}

/** The model's message → a strictly parsed PlanReply (throws PlanReplyError). */
function replyOf(message: TransportMessage): PlanReply {
  const m = message as { stop_reason?: string | null; content?: Array<{ type: string; text?: string }> } | null;
  if (!m) throw new PlanReplyError('MALFORMED', 'malformed: no reply');
  if (m.stop_reason === 'refusal') throw new PlanReplyError('REFUSED', 'the model declined');
  if (m.stop_reason === 'max_tokens') throw new PlanReplyError('MALFORMED', 'malformed: the reply was cut off (max_tokens)');
  const text = (m.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('')
    .trim();
  if (!text) throw new PlanReplyError('MALFORMED', 'malformed: empty reply');
  const parsed = parsePlanReply(text);
  if (!parsed.ok) throw new PlanReplyError('MALFORMED', `malformed: ${parsed.error}`);
  return parsed.reply;
}

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
