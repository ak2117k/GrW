import { readFile } from 'node:fs/promises';
import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { directOrFailoverTransport, failoverEnv } from '../../ai-gateway/audit/failover-transport';
import { aiCallsRecordingOn } from '../../ai-gateway/audit/recorded-transport';
import { AiCallRepository } from '../../ai-gateway/audit/ai-call.repository';
import { ClaudeCliTransport } from '../../ai-gateway/providers/claude-cli.provider';
import type { MessagesTransport, TransportImage, TransportRequest } from '../../ai-gateway/transport.types';
import { runInSharedSlot } from '../../ai-assist/assist-slot';
import { judgeTransportFrom, vertexModelId, vertexModelMapFrom } from '../../trade-sentinel/services/llm-transport';
import { SentinelCycleService } from '../../trade-sentinel/services/sentinel-cycle.service';
import { readVisionReply, SIGNAL_VISION_SCHEMA, SIGNAL_VISION_SCHEMA_LEGACY, SIGNAL_VISION_SYSTEM, SIGNAL_VISION_SYSTEM_LEGACY, type VisionReply } from '../domain/llm-schema';
import type { TelegramMediaRef } from '../domain/types';
import { SignalIntakeRepository } from '../repositories/signal-intake.repository';
import { SIGNAL_INTAKE_CONFIG, type SignalIntakeConfig } from '../signal-intake.config';

/** `ai_calls.job` for every image read (the daily cap counts these rows). */
export const SIGNAL_VISION_JOB = 'signal.vision';
/** 1 200 before the image description (owner 2026-11-27) was added to every reply. */
const MAX_TOKENS = 1_600;
/** The pre-describe budget, sent with the legacy schema (SIGNAL_VISION_DESCRIBE=off / provider fallback). */
const LEGACY_MAX_TOKENS = 1_200;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The provider refused the request itself (HTTP 400 / invalid_request_error) — e.g. a structured-output schema it
 * does not accept. Busy slots, timeouts, 429 / 5xx are not this.
 */
export function isRequestRejected(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  if ((e as { status?: unknown }).status === 400) return true;
  const msg = e instanceof Error ? e.message : String((e as { message?: unknown }).message ?? '');
  return /invalid_request_error|\b400\b/.test(msg);
}
/** Never send more than this to the model (the reader keeps photos ≤ ~1 MB, documents ≤ 2 MB). */
export const VISION_MAX_BYTES = 2 * 1024 * 1024;
const MEDIA_TYPES = new Set<TransportImage['mediaType']>(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/** The port the intake service calls (a fake in tests). `classify` throws on failure / busy slot. */
export interface SignalVision {
  /** null when images can be read; otherwise why not (logged once at boot). */
  unavailable(): string | null;
  /** `signal.vision` ai_calls rows since `since` (the daily cap). */
  usedSince(since: Date): Promise<number>;
  /** `ctx.channelId` picks the model: a trusted channel's image is read with the trusted model. */
  classify(caption: string, image: TelegramMediaRef, ctx?: { channelId?: string }): Promise<VisionReply>;
  /**
   * The next read uses the describe schema (its reply always carries a description). False with SIGNAL_VISION_DESCRIBE=off
   * or after the provider rejected that schema; absent (a fake) = follow SIGNAL_VISION_DESCRIBE.
   */
  describes?(): boolean;
}
export const SIGNAL_VISION = Symbol('SIGNAL_VISION');

/** The model for a channel's images: the trusted model when the title contains a trusted substring (case-insensitive). */
export function visionModelFor(channelTitle: string | null | undefined, cfg: Pick<SignalIntakeConfig, 'visionModel' | 'visionTrustedChannels' | 'visionTrustedModel'>): string {
  const title = String(channelTitle ?? '').toLowerCase();
  return title && cfg.visionTrustedChannels.some((s) => title.includes(s)) ? cfg.visionTrustedModel : cfg.visionModel;
}

/**
 * Which transport can carry an image under the current config, or why none can.
 *
 * - `SENTINEL_JUDGE=cli` → ClaudeCliTransport, image as a stream-json `image` content block
 *   (`--input-format stream-json`, tools still disabled). Verified 2026-10-23 on CLI 2.1.309 with
 *   claude-haiku-5-5; the image is never a file the CLI reads.
 * - `api` → the Anthropic SDK with an `image` block — only when ANTHROPIC_API_KEY is set.
 * - `vertex` → the Vertex SDK with the same `image` block (Messages API shape); credentials are Google's.
 * - `bedrock` → not wired for images here.
 */
export function visionTransportState(env: { judge: string | undefined; apiKey: string | undefined }): { via: 'cli' | 'api' | 'vertex' | null; reason: string | null } {
  const judge = judgeTransportFrom(env.judge);
  if (judge === 'cli') return { via: 'cli', reason: null };
  if (judge === 'vertex') return { via: 'vertex', reason: null };
  if (judge === 'api') return (env.apiKey ?? '').trim() ? { via: 'api', reason: null } : { via: null, reason: 'SENTINEL_JUDGE=api but no ANTHROPIC_API_KEY' };
  return { via: null, reason: `SENTINEL_JUDGE=${judge} cannot carry images` };
}

/**
 * The model id a configured id is actually served as: Vertex maps ids (claude-haiku-5-5 → claude-sonnet-5-5 by
 * default, VERTEX_MODEL_MAP overrides — the ids ai_calls records); the CLI and the API serve the id as named.
 */
export function servedVisionModel(model: string, via: 'cli' | 'api' | 'vertex' | null, vertexMap: string | undefined): string {
  return via === 'vertex' ? vertexModelId(model, vertexModelMapFrom(vertexMap)) : model;
}

/**
 * Image posts (MCX / tip channels often post the call as a picture): one cheap vision call per image —
 * classify (SIGNAL / UPDATE / VIEW / NOISE) and, for a SIGNAL, extract with the text fallback's schema.
 * Same transport binding and recorder as the text fallback (job 'signal.vision'), same shared slot —
 * NEVER the live reserved slot.
 */
@Injectable()
export class SignalVisionService implements SignalVision, OnApplicationBootstrap {
  private readonly logger = new Logger(SignalVisionService.name);
  private transport: MessagesTransport | null = null;
  private readonly state: ReturnType<typeof visionTransportState>;
  /** Sticky: the provider rejected the describe schema once (400) — the legacy schema from then on. */
  private describeRejected = false;

  constructor(
    private readonly config: ConfigService,
    private readonly cli: ClaudeCliTransport,
    private readonly calls: AiCallRepository,
    private readonly cycle: SentinelCycleService,
    private readonly repo: SignalIntakeRepository,
    @Inject(SIGNAL_INTAKE_CONFIG) private readonly cfg: SignalIntakeConfig,
  ) {
    this.state = visionTransportState({ judge: this.config.get<string>('SENTINEL_JUDGE'), apiKey: this.config.get<string>('ANTHROPIC_API_KEY') });
  }

  onApplicationBootstrap(): void {
    if (!this.cfg.enabled) return;
    if (!this.cfg.visionEnabled) this.logger.log('[signal-intake] vision: off (SIGNAL_VISION=off) — image posts are not read');
    else if (this.state.reason) this.logger.warn(`[signal-intake] vision: UNAVAILABLE — ${this.state.reason}; image posts are not read`);
    else {
      // The served id, not only the configured one: on Vertex haiku is served by sonnet-5-5 (audit 2026-11-27).
      const named = (model: string) => {
        const served = servedVisionModel(model, this.state.via, this.config.get<string>('VERTEX_MODEL_MAP'));
        return served === model ? model : `${model} served as ${served}`;
      };
      const trusted = this.cfg.visionTrustedChannels.length ? `; ${named(this.cfg.visionTrustedModel)} for ${this.cfg.visionTrustedChannels.join(' / ')}` : '';
      this.logger.log(`[signal-intake] vision: on via ${this.state.via} (${named(this.cfg.visionModel)}${trusted}, cap ${this.cfg.visionDailyCap}/day)`);
    }
  }

  unavailable(): string | null {
    return this.state.reason;
  }

  usedSince(since: Date): Promise<number> {
    return this.repo.aiCallsSince(SIGNAL_VISION_JOB, since);
  }

  describes(): boolean {
    return this.cfg.visionDescribe && !this.describeRejected;
  }

  async classify(caption: string, image: TelegramMediaRef, ctx: { channelId?: string } = {}): Promise<VisionReply> {
    if (this.state.reason) throw new Error(`vision unavailable: ${this.state.reason}`);
    const mediaType = image.mimeType as TransportImage['mediaType'];
    if (!MEDIA_TYPES.has(mediaType)) throw new Error(`unsupported image type ${image.mimeType}`);
    const bytes = await readFile(image.path);
    if (bytes.length > VISION_MAX_BYTES) throw new Error(`image too large (${bytes.length} bytes)`);
    const model = await this.modelFor(ctx.channelId);
    const requestOf = (describe: boolean): TransportRequest => ({
      model,
      max_tokens: describe ? MAX_TOKENS : LEGACY_MAX_TOKENS,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: (describe ? SIGNAL_VISION_SCHEMA : SIGNAL_VISION_SCHEMA_LEGACY) as unknown as Record<string, unknown> } },
      system: [{ type: 'text', text: describe ? SIGNAL_VISION_SYSTEM : SIGNAL_VISION_SYSTEM_LEGACY }],
      messages: [
        {
          role: 'user',
          content: caption.trim() ? `Telegram post caption:\n"""\n${caption.slice(0, 2000)}\n"""\nThe image above is the post.` : 'Telegram post with no caption: the image above is the post.',
          images: [{ mediaType, data: bytes.toString('base64'), sha256: image.sha256 }],
        },
      ],
    });
    const t = this.transportOf();
    const send = (describe: boolean) =>
      runInSharedSlot(this.cycle, () => t.messages.create(requestOf(describe)), { maxWaitMs: this.cfg.llmMaxWaitMs, lane: 'signals', job: SIGNAL_VISION_JOB });
    const describe = this.describes();
    let message: Awaited<ReturnType<typeof send>>;
    try {
      message = await send(describe);
    } catch (e) {
      if (!describe || !isRequestRejected(e)) throw e;
      // The provider refused the describe schema: never let that stop image reads — the old schema, for the rest of the process.
      if (!this.describeRejected) this.logger.error(`[signal-intake] vision describe schema rejected — falling back to the pre-2026-11-27 schema for this process: ${errText(e)}`);
      this.describeRejected = true;
      message = await send(false);
    }
    if (message.stop_reason === 'refusal') throw new Error('the model declined');
    if (message.stop_reason === 'max_tokens') throw new Error('vision reply truncated at max_tokens');
    const out = (message.content ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
    const reply = readVisionReply(out);
    if (!reply) throw new Error('reply is not the vision schema JSON');
    // An empty description is left empty here: the intake marks a stand-in where it applies the reply.
    return reply;
  }

  /** The trusted model for a trusted channel; the default model when the title is unknown or its lookup fails. */
  private async modelFor(channelId: string | undefined): Promise<string> {
    if (!channelId || this.cfg.visionTrustedChannels.length === 0) return this.cfg.visionModel;
    try {
      return visionModelFor(await this.repo.channelTitle(channelId), this.cfg);
    } catch (e) {
      this.logger.warn(`[signal-intake] vision: channel title lookup failed (default model): ${errText(e)}`);
      return this.cfg.visionModel;
    }
  }

  private transportOf(): MessagesTransport {
    this.transport ??= directOrFailoverTransport({
      judge: judgeTransportFrom(this.config.get<string>('SENTINEL_JUDGE')),
      cli: this.cli,
      apiKey: this.config.get<string>('ANTHROPIC_API_KEY'),
      record: aiCallsRecordingOn(this.config.get<string>('AI_CALLS_RECORD')),
      audit: this.calls,
      jobOf: () => SIGNAL_VISION_JOB,
      env: failoverEnv(this.config),
      caller: SIGNAL_VISION_JOB,
      cliTurn: 'reader',
    });
    return this.transport;
  }
}
