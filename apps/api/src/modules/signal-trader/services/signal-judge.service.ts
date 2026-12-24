import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClaudeCliTransport } from '../../ai-gateway/providers/claude-cli.provider';
import { AiCallRepository } from '../../ai-gateway/audit/ai-call.repository';
import { directOrFailoverTransport, failoverEnv } from '../../ai-gateway/audit/failover-transport';
import { aiCallsRecordingOn, directRecordedTransport } from '../../ai-gateway/audit/recorded-transport';
import { withAiCallContext } from '../../ai-gateway/audit/ai-call-context';
import type { MessagesTransport, TransportRequest } from '../../ai-gateway/transport.types';
import { judgeTransportFrom } from '../../trade-sentinel/services/llm-transport';
import { SentinelCycleService } from '../../trade-sentinel/services/sentinel-cycle.service';
import { runInSharedSlot, type SharedSlotRunner } from '../../ai-assist/assist-slot';
import { SIGNAL_JUDGE_JOB, SIGNAL_JUDGE_SCHEMA, SIGNAL_JUDGE_SYSTEM, parseJudgeVerdict, type JudgeVerdict } from '../domain/judge';

/** DI seam: the transport the judge uses (tests inject a fake). */
export const SIGNAL_JUDGE_TRANSPORT = Symbol('SIGNAL_JUDGE_TRANSPORT');

export type JudgeOutcome =
  | { ok: true; verdict: JudgeVerdict; latencyMs: number }
  | { ok: false; reason: 'judge_unavailable' | 'judge_invalid'; detail: string; latencyMs: number };

const JUDGE_MAX_TOKENS = 4_000;

/**
 * The signal entry judge. Same transport as the sentinel (SENTINEL_JUDGE=api|cli, ledgered in
 * ai_calls as job 'signal.judge') and the SAME capacity door as the user-facing calls:
 * `SentinelCycleService.runShared` through `runInSharedSlot` — it starts only when a NON-reserved
 * slot is free, so a live sentinel exit always keeps its reserved slot. Priority is therefore below
 * live exits by construction. No slot within `slotWaitMs`, or no answer within `timeoutMs` →
 * `judge_unavailable` (the caller SKIPs). A late answer after a timeout is discarded.
 */
@Injectable()
export class SignalJudgeService {
  private readonly logger = new Logger(SignalJudgeService.name);
  /** One per job label: the label decides which AI container serves the call. */
  private readonly transports = new Map<string, MessagesTransport>();

  constructor(
    private readonly config: ConfigService,
    private readonly cycle: SentinelCycleService,
    @Optional() private readonly cli?: ClaudeCliTransport,
    @Optional() private readonly calls?: AiCallRepository,
    @Optional() @Inject(SIGNAL_JUDGE_TRANSPORT) private readonly injected?: MessagesTransport,
  ) {}

  async judge(
    packet: Record<string, unknown>,
    /** `system`: the SIGNAL_JUDGE_DEFAULT prompt (signalJudgeSystem); unset = SIGNAL_JUDGE_SYSTEM (v5). */
    opts: { model: string; timeoutMs: number; slotWaitMs: number; userId: string | null; system?: string; /** Default: the real judge's job. */ job?: string },
  ): Promise<JudgeOutcome> {
    const started = Date.now();
    const job = opts.job ?? SIGNAL_JUDGE_JOB;
    const effort = signalJudgeEffort(this.config.get<string>('SIGNAL_JUDGE_EFFORT'));
    const request: TransportRequest = {
      model: opts.model,
      max_tokens: JUDGE_MAX_TOKENS,
      output_config: { effort: effort ?? 'high', format: { type: 'json_schema', schema: SIGNAL_JUDGE_SCHEMA } },
      system: [{ type: 'text', text: opts.system ?? SIGNAL_JUDGE_SYSTEM }],
      messages: [{ role: 'user', content: JSON.stringify(packet) }],
      ...(effort ? { cli: { effort } } : {}),
    } as TransportRequest;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no verdict within ${Math.round(opts.timeoutMs / 1000)} s`)), opts.timeoutMs);
    });
    try {
      const transport = this.transportFor(job);
      const call = runInSharedSlot(
        this.cycle as unknown as SharedSlotRunner,
        () => withAiCallContext({ userId: opts.userId ?? undefined }, () => transport.messages.create(request)),
        { maxWaitMs: Math.min(opts.slotWaitMs, opts.timeoutMs), lane: 'signals', job, timeoutMs: opts.timeoutMs },
      );
      call.catch(() => undefined); // a late rejection after the timeout is noise
      const message = await Promise.race([call, timeout]);
      try {
        return { ok: true, verdict: parseJudgeVerdict(message), latencyMs: Date.now() - started };
      } catch (err) {
        return { ok: false, reason: 'judge_invalid', detail: errText(err), latencyMs: Date.now() - started };
      }
    } catch (err) {
      this.logger.warn(`[signal-judge] ${job} unavailable: ${errText(err)}`);
      return { ok: false, reason: 'judge_unavailable', detail: errText(err), latencyMs: Date.now() - started };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private transportFor(job: string): MessagesTransport {
    if (this.injected) return this.injected;
    let transport = this.transports.get(job);
    if (!transport) {
      if (!this.cli || !this.calls) throw new Error('the AI gateway is not wired into this module');
      const route = {
        judge: judgeTransportFrom(this.config.get<string>('SENTINEL_JUDGE')),
        cli: this.cli,
        apiKey: this.config.get<string>('ANTHROPIC_API_KEY'),
        record: aiCallsRecordingOn(this.config.get<string>('AI_CALLS_RECORD')),
        audit: this.calls,
        jobOf: () => job,
      };
      // Only the real judge may use the Claude login: the silent second check must not take its turn.
      transport = job === SIGNAL_JUDGE_JOB ? directOrFailoverTransport({ ...route, env: failoverEnv(this.config), caller: job, cliTurn: 'judge' }) : directRecordedTransport(route);
      this.transports.set(job, transport);
    }
    return transport;
  }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * SIGNAL_JUDGE_EFFORT (owner 2026-11-20, "faster decisions"): low | medium | high. Unset/junk = null = today's
 * behaviour (API effort 'high', the CLI at its own default). Prod 2026-11-17..20: the judge took 21–23 s median,
 * ~1,330 output tokens of which ~200 are the visible verdict — the time is the model's thinking, not the reply.
 */
export function signalJudgeEffort(raw: string | undefined): 'low' | 'medium' | 'high' | null {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'low' || v === 'medium' || v === 'high' ? v : null;
}
