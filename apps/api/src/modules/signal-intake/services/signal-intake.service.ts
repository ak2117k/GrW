import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { AssistBusyError } from '../../ai-assist/assist-slot';
import { dedupKey, planCluster } from '../domain/cluster';
import { findContract, listedExpiries, segmentOf } from '../domain/contract';
import { inferExpiry } from '../domain/expiry';
import { classifyCommentary, hasBias, recapReason, type CommentaryClass, type InfoItem, type RefPrices } from '../domain/info';
import { cachedVisionReply, CALL_AT_TAG, clockOrNull, hasImageDescription, readImageDescription, validateInfoItems, validateLlmSignal, withDescription, type InfoLlmReply, type LlmParseReply, type VisionReply } from '../domain/llm-schema';
import { prefilter, type PrefilterResult } from '../domain/prefilter';
import { hasNewCall, resultPostReason } from '../domain/result-post';
import { parseSignal } from '../domain/rule-parser';
import { expiryHintOfText, normalise } from '../domain/text';
import { expiryOwner } from '../domain/expiry-owner';
import { rematchStrike } from '../domain/strike-sanity';
import {
  directionOf,
  SIGNAL_READY_EVENT,
  SIGNAL_UPDATE_EVENT,
  SIGNAL_VISION_DONE_EVENT,
  TELEGRAM_MESSAGE_EVENT,
  type MessageStatus,
  type ParsedSignal,
  type ParsedUpdate,
  type SignalReadyEvent,
  type SignalUpdateEvent,
  type TelegramMediaRef,
  type TelegramMessageEvent,
  type VisionDoneEvent,
} from '../domain/types';
import { detectUpdate } from '../domain/updates';
import type { Vocabulary } from '../domain/vocabulary';
import type { ClassRow, ReclassRow, SignalIntakeRepository } from '../repositories/signal-intake.repository';
import { SIGNAL_INTAKE_CONFIG, type SignalIntakeConfig } from '../signal-intake.config';
import { SIGNAL_INFO_LLM, SIGNAL_LLM, type SignalInfoLlm, type SignalLlm } from './signal-parse-llm.service';
import { SIGNAL_VISION, type SignalVision } from './signal-vision.service';

export const SIGNAL_INTAKE_REPO = Symbol('SIGNAL_INTAKE_REPO');
export const SIGNAL_VOCAB = Symbol('SIGNAL_VOCAB');
export const SIGNAL_MASTER = Symbol('SIGNAL_MASTER');
export const SIGNAL_EMITTER = Symbol('SIGNAL_EMITTER');
export const SIGNAL_NOW = Symbol('SIGNAL_NOW');

export type IntakeStore = Pick<
  SignalIntakeRepository,
  | 'classOf' | 'saveClass' | 'cachedLlm' | 'cachedVision' | 'llmPending' | 'duplicateOf' | 'signalByMessage' | 'createSignal' | 'updateSignal'
  | 'setSignalCluster' | 'messageText' | 'clusters' | 'recentSignals' | 'createCluster' | 'updateCluster' | 'flagConflict' | 'signalsByIds' | 'latestInChannel'
  | 'saveInfo' | 'cachedInfoLlm' | 'refCloses' | 'reclassCandidates' | 'backfilledImagesSince'
>;
export interface VocabularySource {
  get(): Promise<Vocabulary>;
}
/** Raw Angel scrip-master rows; null when unavailable (expiry falls back to the calendar rule). */
export interface MasterSource {
  rows(): Promise<readonly unknown[] | null>;
}
export interface Emitter {
  emit(event: string, payload: unknown): unknown;
}

const IST_OFFSET_MS = 330 * 60_000;
const istYmd = (d: Date) => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** An update links to the channel's signals of the last few days. */
const UPDATE_LOOKBACK_MS = 4 * 86_400_000;
/** Describe-only image reads may use this share of the daily vision cap; the rest is kept for images that are the call. */
const VISION_DESCRIBE_SHARE = 0.7;
/** A busy-slot parse is retried at most this many times. */
const LLM_MAX_ATTEMPTS = 3;
/** The one-off re-classification reads at most this many stored rows per boot. */
const RECLASS_MAX_ROWS = 20_000;
const RECLASS_PAGE = 200;

/** A strike-sanity re-match, kept machine-readable in signal_message_classes.llm_result.reMatched. */
type ReMatched = { from: string; to: string; candidates: string[] };
/** llm_result with `reMatched` added: merged into an object reply, or `{ reMatched }` alone when there is none. */
function withReMatched(llmResult: unknown, reMatched: ReMatched | null): unknown {
  if (!reMatched) return llmResult;
  if (llmResult && typeof llmResult === 'object' && !Array.isArray(llmResult)) return { ...(llmResult as Record<string, unknown>), reMatched };
  return { reMatched };
}

export const textHash = (text: string) => createHash('sha256').update(String(text ?? '').trim()).digest('hex');

/**
 * Stream S: every `telegram.message` → classified (NOISE / SIGNAL / UPDATE / DUPLICATE / LLM_*), a
 * TradeSignal + SignalCluster for each call, `signal.ready` / `signal.update` for stream X.
 *
 * Order per message: free pre-filter → rule parser → update detector → (pre-filter positives only)
 * LLM fallback. Handling is serialised through one promise chain so two channels posting the same
 * idea at once cluster correctly; the LLM call itself runs OUTSIDE the chain and re-enters it.
 */
@Injectable()
export class SignalIntakeService {
  private readonly logger = new Logger(SignalIntakeService.name);
  private chain: Promise<unknown> = Promise.resolve();
  private llmDay = '';
  private llmUsed = 0;
  private readonly inflight = new Set<string>();
  /** In-process count of vision calls today: a floor under the ai_calls count (recording can be off / lag). */
  private visionDay = '';
  private visionUsed = 0;
  private visionInflight = 0;
  /** The IST day the vision reserve was last logged (once per day). */
  private visionReserveLoggedDay = '';
  /** Image sha256s sent to vision by this process: a cached reply without a description is re-read at most once. */
  private readonly visionReadShas = new Set<string>();
  /** In-flight re-describes by image sha256 (null: that read failed): back-to-back posts of one stale image share it. */
  private readonly visionShaReads = new Map<string, Promise<VisionReply | null>>();
  /** In-process count of INFO extractions today (a floor under the ai_calls count). */
  private infoDay = '';
  private infoUsed = 0;
  private infoInflight = 0;
  /** Reference closes per IST day of the post ("X se dur nahi"), read once per day. */
  private readonly refCache = new Map<string, Promise<RefPrices>>();

  constructor(
    @Inject(SIGNAL_INTAKE_REPO) private readonly repo: IntakeStore,
    @Inject(SIGNAL_VOCAB) private readonly vocab: VocabularySource,
    @Inject(SIGNAL_MASTER) private readonly master: MasterSource,
    @Inject(SIGNAL_LLM) private readonly llm: SignalLlm,
    @Inject(SIGNAL_INTAKE_CONFIG) private readonly config: SignalIntakeConfig,
    @Optional() @Inject(SIGNAL_EMITTER) private readonly emitter?: Emitter,
    @Optional() @Inject(SIGNAL_NOW) private readonly nowFn?: () => Date,
    @Optional() @Inject(SIGNAL_VISION) private readonly vision?: SignalVision,
    @Optional() @Inject(SIGNAL_INFO_LLM) private readonly infoLlm?: SignalInfoLlm,
  ) {}

  private now(): Date {
    return this.nowFn ? this.nowFn() : new Date();
  }

  @OnEvent(TELEGRAM_MESSAGE_EVENT, { async: true })
  onTelegramMessage(evt: TelegramMessageEvent & { edited?: boolean }): Promise<void> {
    return this.handle(evt).catch((e) => this.logger.warn(`[signal-intake] message ${evt?.messageId} failed: ${errText(e)}`));
  }

  /** Serialised entry point (tests await it). */
  handle(evt: TelegramMessageEvent & { edited?: boolean }): Promise<void> {
    const run = this.chain.then(() => this.classify(evt));
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * A valid, fresh NEW_SETUP read from a chart screenshot (image-setup service, IMAGE_SETUPS=signal) → a normal
   * parsed signal through the SAME path as a text call: dedup, cluster, signal_message_classes, `signal.ready`
   * (judge, OI check, learning paper trade, fair score) under the same age rule. The signal's rawText is
   * `signalText` ("[image] SELL NIFTY …") and its tags carry IMAGE_SETUP, so image calls split from text ones.
   * Serialised with the message chain. Returns the signal id (the earlier one when the same idea was already
   * posted), null when the message is already a call or intake is off.
   */
  ingestImageSetup(evt: TelegramMessageEvent, p: ParsedSignal, signalText: string): Promise<string | null> {
    return this.serial(async () => {
      if (!this.config.enabled) return null;
      const prior = await this.repo.classOf(evt.messageId);
      if (prior?.status === 'SIGNAL' && prior.signalId) return null;
      const postedAt = new Date(evt.postedAt);
      const text = String(evt.text ?? '');
      const hash = prior?.textHash ?? (evt.media ? textHash(`${text}\n#img:${evt.media.sha256}`) : textHash(text));
      const base = { messageId: evt.messageId, channelId: evt.channelId, postedAt, textHash: hash };
      await this.createFromParsed({ ...evt, text: signalText }, postedAt, p, 'llm', base, null);
      return (await this.repo.classOf(evt.messageId))?.signalId ?? null;
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Classifies one message; an image post whose image will not be read is then announced to the AI reader. */
  private async classify(evt: TelegramMessageEvent & { edited?: boolean }): Promise<void> {
    const imageSkipped = await this.classifyPost(evt);
    if (imageSkipped && evt.media) this.visionSkipped(evt, new Date(evt.postedAt), imageSkipped);
  }

  /** `signal.vision.done` with no reading: the image was not / could not be read (after the class row is saved). */
  private visionSkipped(evt: TelegramMessageEvent, postedAt: Date, reason: string): void {
    const payload: VisionDoneEvent = { messageId: evt.messageId, channelId: evt.channelId, postedAt, text: String(evt.text ?? ''), reading: null, skipped: reason };
    this.emit(SIGNAL_VISION_DONE_EVENT, payload);
  }

  /** Returns why an image post's image is not sent to vision here (null: vision runs, or not applicable). */
  private async classifyPost(evt: TelegramMessageEvent & { edited?: boolean }): Promise<string | null> {
    if (!this.config.enabled || !evt?.messageId || !evt.channelId) return null;
    const text = String(evt.text ?? '');
    const postedAt = new Date(evt.postedAt);
    // An image post's identity is its caption AND its image (an image swap is a different post).
    const hash = evt.media ? textHash(`${text}\n#img:${evt.media.sha256}`) : textHash(text);
    const base = { messageId: evt.messageId, channelId: evt.channelId, postedAt, textHash: hash };

    const prior = await this.repo.classOf(evt.messageId);
    // A missed image re-downloaded by R (backfill): read the image for a post filed NOISE / not read.
    if (evt.backfill && evt.media) {
      if (prior && prior.status !== 'NOISE' && prior.status !== 'LLM_SKIPPED') return null;
      if (this.visionBlocked()) return null;
      await this.startVision(evt, postedAt, evt.media, base, { backfill: true });
      return null;
    }
    if (prior && prior.textHash === hash) return null; // the same event again
    const vocab = await this.vocab.get();
    const pf = prefilter(text, vocab);
    const parsed = pf.pass ? parseSignal(text, vocab, pf.norm) : null;

    // "gains done" / "target hit" / "x to y++ done": a completed outcome is never a new signal (audit 2026-11-27).
    // A result that ALSO gives a new call AFTER its outcome (verb + stop / target price) is that call (ruling and
    // review 2026-11-28); a reposted call with its outcome carries only the old call's levels: still a result.
    const result = hasNewCall(pf.norm) ? null : resultPostReason(pf.norm);
    if (prior) {
      await this.reclassifyEdit(evt, prior, result ? null : parsed, base);
      return null;
    }
    if (parsed && !result) {
      await this.createFromParsed(evt, postedAt, parsed, 'rule', base, null);
      return this.describeImage(evt, postedAt, base);
    }
    // The channel's own results of past calls: kept to score its claims later, never a signal or an update.
    const upd = detectUpdate(text, vocab, pf.norm);
    const recap = recapReason(text, pf.norm, vocab) ?? (result && !upd ? result : null);
    if (recap) {
      await this.repo.saveClass({ ...base, status: 'RECAP', reason: recap });
      return this.describeImage(evt, postedAt, base);
    }
    if (upd) {
      // A result that links to no earlier call of the channel is a recap, not an orphan update.
      await this.linkUpdate(evt, postedAt, upd, base, result ? { orphanRecap: result } : {});
      return this.describeImage(evt, postedAt, base);
    }
    if (result) {
      await this.repo.saveClass({ ...base, status: 'RECAP', reason: result });
      return this.describeImage(evt, postedAt, base);
    }
    const info = await this.commentary(text, pf, vocab, postedAt);
    if (evt.hasMedia && !evt.media && pf.reason === 'empty') {
      // R could not save the image (a failed / empty download; R's backfill may fetch it again): nothing to read yet.
      await this.repo.saveClass({ ...base, status: 'NOISE', reason: 'empty caption; image not downloaded' });
      return null;
    }
    // An image post whose caption alone is not a call: the image may be the call (MCX / tip channels).
    // A caption that already carries a directional view is the post's class; the image is still read for its description.
    let imageSkipped: string | null = null;
    if (evt.media && !(info?.kind === 'INFO' && info.items.some(hasBias))) {
      const blocked = this.visionBlocked();
      if (!blocked) {
        await this.startVision(evt, postedAt, evt.media, base);
        return null;
      }
      if (info?.kind !== 'INFO') {
        await this.repo.saveClass({ ...base, status: 'LLM_SKIPPED', parser: 'vision', reason: `image not read: ${blocked}` });
        return `image not read: ${blocked}`;
      }
      imageSkipped = `image not read: ${blocked}`;
    }
    if (info?.kind === 'INFO') {
      await this.saveInfo(evt, postedAt, base, info);
      return imageSkipped ?? this.describeImage(evt, postedAt, base);
    }
    // Only text posts reach below (an image post has started vision or returned above).
    if (info) {
      await this.repo.saveClass({ ...base, status: info.kind, reason: info.reason });
      if (info.unsure) await this.startInfoLlm(evt, postedAt, base, info);
      return null;
    }
    if (!pf.pass) {
      await this.repo.saveClass({ ...base, status: 'NOISE', reason: pf.reason });
      return null;
    }
    await this.startLlm(evt, postedAt, base);
    return null;
  }

  // ─── Vision (image posts) ──────────────────────────────────────────────────

  /**
   * Every image post is read (audit 2026-11-27): when the caption already decided the class (a call, a recap, an
   * update, a view), the image is read for its description only — the class row keeps the caption's class and gains
   * the reading (sha256 + description in llm_result), and `signal.vision.done` carries it. Returns why the image is
   * not read (the caller announces that), null when the read started or there is no image.
   */
  private async describeImage(evt: TelegramMessageEvent, postedAt: Date, base: Omit<ClassRow, 'status'>): Promise<string | null> {
    if (!evt.media) return null;
    const blocked = this.visionBlocked();
    if (blocked) return `image not read: ${blocked}`;
    await this.startVision(evt, postedAt, evt.media, base, { describeOnly: true });
    return null;
  }

  /**
   * A stale cached reply with a re-read's description: the class (kind / isSignal / signals / items / shownTime) is
   * the cached one — a re-read never makes a new call — and only the descriptive fields come from the re-read.
   */
  private redescribed(cached: VisionReply, fresh: VisionReply): VisionReply {
    return {
      kind: cached.kind,
      isSignal: cached.isSignal,
      signals: cached.signals,
      ...(cached.items ? { items: cached.items } : {}),
      ...(cached.shownTime ? { shownTime: cached.shownTime } : {}),
      ...readImageDescription(fresh as unknown as Record<string, unknown>),
    };
  }

  /**
   * A describe read always stores a description: an empty one gets a marked stand-in (descriptionSource 'stand-in',
   * which the cache treats as missing). A read under the legacy schema (describe off / rejected) is left as it is.
   */
  private standIn(reply: VisionReply): VisionReply {
    return this.visionDescribes() ? withDescription(reply) : reply;
  }

  /** The next vision read carries a description (the describe schema is on and the provider has not rejected it). */
  private visionDescribes(): boolean {
    return this.config.visionDescribe && (this.vision?.describes?.() ?? true);
  }

  private visionBlocked(): string | null {
    if (!this.config.visionEnabled) return 'SIGNAL_VISION=off';
    if (!this.vision) return 'no vision transport';
    return this.vision.unavailable();
  }

  private async visionUsedToday(): Promise<number> {
    const now = this.now();
    const day = istYmd(now);
    if (day !== this.visionDay) {
      this.visionDay = day;
      this.visionUsed = 0;
    }
    const midnight = new Date(`${day}T00:00:00+05:30`);
    let recorded = 0;
    try {
      recorded = (await this.vision?.usedSince(midnight)) ?? 0;
      // Backfilled images are read under the same job label; they are not the live cap's.
      recorded = Math.max(0, recorded - ((await this.repo.backfilledImagesSince?.(midnight)) ?? 0));
    } catch (e) {
      this.logger.warn(`[signal-intake] vision cap count failed (using the in-process count): ${errText(e)}`);
    }
    return Math.max(recorded + this.visionInflight, this.visionUsed);
  }

  /**
   * `describeOnly`: the caption already decided the class — the read only adds the image's description to that row
   * (never LLM_PENDING / LLM_SKIPPED / LLM_FAILED over it); a skipped or failed read is only announced.
   */
  private async startVision(
    evt: TelegramMessageEvent,
    postedAt: Date,
    media: TelegramMediaRef,
    base: Omit<ClassRow, 'status'>,
    opts: { backfill?: boolean; describeOnly?: boolean } = {},
  ): Promise<void> {
    const describeOnly = !!opts.describeOnly;
    const cached = cachedVisionReply(await this.repo.cachedVision(media.sha256));
    // Fix 4 (prod 2026-11-28 14:55 UTC): a reply cached before the describe schema (or with only a stand-in) has no
    // description — a miss for a describe read, re-read once per process. The re-read only adds the description: the
    // class (kind / signals / items / shownTime) stays the cached one. Whatever stops it (age, cap, reserve, a failure)
    // uses the old reply.
    const needsDescription = !!cached && !hasImageDescription(cached) && this.visionDescribes();
    const sharedRead = needsDescription ? this.visionShaReads.get(media.sha256) : undefined;
    if (cached && sharedRead) {
      // The same stale image is being re-read for another post: wait for that one reply (outside the serial chain).
      if (this.inflight.has(evt.messageId)) return;
      this.inflight.add(evt.messageId);
      try {
        if (!describeOnly) await this.repo.saveClass({ ...base, status: 'LLM_PENDING', parser: 'vision', attempts: 1 });
      } catch (e) {
        this.inflight.delete(evt.messageId); // never stuck in flight: a later delivery is processed
        throw e;
      }
      void sharedRead
        .then((fresh) => this.serial(() => this.applyVision(evt, postedAt, media, fresh ? this.redescribed(cached, fresh) : cached, base, fresh ? 're-read' : 'cache', describeOnly)))
        .catch((e) => this.logger.warn(`[signal-intake] vision read of ${evt.messageId} failed: ${errText(e)}`))
        .finally(() => this.inflight.delete(evt.messageId));
      return;
    }
    const stale = needsDescription && !this.visionReadShas.has(media.sha256);
    if (cached && !stale) {
      await this.applyVision(evt, postedAt, media, cached, base, 'cache', describeOnly);
      return;
    }
    const useCached = stale && cached ? () => this.applyVision(evt, postedAt, media, cached, base, 'cache', describeOnly) : null;
    const skip = async (reason: string, announced = reason) => {
      if (useCached) return useCached();
      if (!describeOnly) await this.repo.saveClass({ ...base, status: 'LLM_SKIPPED', parser: 'vision', reason });
      this.visionSkipped(evt, postedAt, announced);
    };
    // A backfilled image is read whatever its age (R paces it: 6 per 5 min); its reads are not the live cap's.
    if (!opts.backfill && this.now().getTime() - postedAt.getTime() > this.config.visionMaxAgeMs) {
      await skip('image too old for the model (history)', 'image too old for the model');
      return;
    }
    if (this.inflight.has(evt.messageId)) return;
    const used = opts.backfill ? 0 : await this.visionUsedToday();
    if (used >= this.config.visionDailyCap) {
      await skip(`daily vision cap ${this.config.visionDailyCap} reached`);
      return;
    }
    // VISION RESERVE (final review 2026-11-28, item 3): a describe-only read (the caption already decided the class:
    // a call, a recap / P&L screenshot, an update, a view) stops once the day's live reads pass 70% of the cap, so
    // posts whose image IS the call always have budget. Logged once per IST day when it kicks in.
    const reserveAt = Math.floor(this.config.visionDailyCap * VISION_DESCRIBE_SHARE);
    if (describeOnly && !opts.backfill && used >= reserveAt) {
      const day = istYmd(this.now());
      if (this.visionReserveLoggedDay !== day) {
        this.visionReserveLoggedDay = day;
        this.logger.warn(`[signal-intake] vision reserve: ${used}/${this.config.visionDailyCap} live reads today — describe-only image reads stop at ${reserveAt}; the rest is kept for images that are the call`);
      }
      await skip(`vision reserve: describe-only reads stop at ${reserveAt} of the daily cap ${this.config.visionDailyCap}`);
      return;
    }
    if (!opts.backfill) {
      this.visionUsed = used + 1;
      this.visionInflight++;
    }
    this.inflight.add(evt.messageId);
    if (this.visionReadShas.size >= 20_000) this.visionReadShas.clear();
    this.visionReadShas.add(media.sha256);
    // LLM_PENDING also during a re-describe: a duplicate delivery is then deduped (a failure still applies the old reply over it).
    try {
      if (!describeOnly) await this.repo.saveClass({ ...base, status: 'LLM_PENDING', parser: 'vision', attempts: 1 });
    } catch (e) {
      // Nothing was sent: release the message (a later delivery is processed), the spend and the sha.
      this.inflight.delete(evt.messageId);
      this.visionReadShas.delete(media.sha256);
      if (!opts.backfill) {
        this.visionInflight = Math.max(0, this.visionInflight - 1);
        this.visionUsed = Math.max(0, this.visionUsed - 1);
      }
      throw e;
    }
    // Outside the serial chain, like the text fallback.
    const read = (this.vision as SignalVision)
      .classify(String(evt.text ?? ''), media, { channelId: evt.channelId })
      .then((reply) => this.standIn(reply));
    if (useCached) {
      // Other posts of this image while it is re-read share the one reply (null: the re-read failed).
      const sha = media.sha256;
      const shared = read.then(
        (r) => r as VisionReply | null,
        () => null,
      );
      this.visionShaReads.set(sha, shared);
      void shared.finally(() => {
        if (this.visionShaReads.get(sha) === shared) this.visionShaReads.delete(sha);
      });
    }
    void read
      .then(
        (reply) =>
          this.serial(() =>
            cached && useCached
              ? this.applyVision(evt, postedAt, media, this.redescribed(cached, reply), base, 're-read', describeOnly)
              : this.applyVision(evt, postedAt, media, reply, base, 'llm', describeOnly),
          ),
        (e) =>
          this.serial(async () => {
            if (e instanceof AssistBusyError && !opts.backfill) this.visionUsed = Math.max(0, this.visionUsed - 1); // never started: no spend
            if (useCached) {
              this.logger.warn(`[signal-intake] vision re-describe of ${evt.messageId} failed (the cached reply is used): ${errText(e)}`);
              return useCached();
            }
            if (!describeOnly) await this.repo.saveClass({ ...base, status: 'LLM_FAILED', parser: 'vision', attempts: 1, reason: `vision: ${errText(e)}`.slice(0, 500) });
            this.visionSkipped(evt, postedAt, `vision failed: ${errText(e)}`.slice(0, 300));
          }),
      )
      .catch((e) => this.logger.warn(`[signal-intake] vision read of ${evt.messageId} failed: ${errText(e)}`))
      .finally(() => {
        this.inflight.delete(evt.messageId);
        if (!opts.backfill) this.visionInflight = Math.max(0, this.visionInflight - 1);
      });
  }

  /**
   * Only kind SIGNAL can become a TradeSignal (and so `signal.ready`, under the same age rule as text);
   * UPDATE / INFO (legacy VIEW) / NOISE are stored and never emitted; INFO items go to channel_infos. The reply is kept with the image's sha256 —
   * that is the cache. Every exit that saves a result then emits `signal.vision.done` (the AI message reader).
   */
  private async applyVision(
    evt: TelegramMessageEvent,
    postedAt: Date,
    media: TelegramMediaRef,
    reply: VisionReply,
    base: Omit<ClassRow, 'status'>,
    /** 're-read': a stale cached reply re-described (its class is the cached one), countable apart from cache hits. */
    via: 'llm' | 'cache' | 're-read',
    describeOnly = false,
  ): Promise<void> {
    const prior = await this.repo.classOf(evt.messageId);
    // The chart-setup reader (image-setup) may already have made this post a call: never overwrite that class row.
    if (!describeOnly && prior?.status === 'SIGNAL' && prior.signalId) {
      this.visionSkipped(evt, postedAt, 'the chart-setup reader already made this post a call; the generic image read was not applied');
      return;
    }
    const shown = clockOrNull(reply.shownTime);
    // What the image shows, in words, is kept for EVERY kind (owner 2026-11-27): the message reader reads it even for NOISE.
    const described = readImageDescription(reply as unknown as Record<string, unknown>);
    const stored = { kind: reply.kind, isSignal: reply.isSignal, signals: reply.signals, ...(reply.items ? { items: reply.items } : {}), ...(shown ? { shownTime: shown } : {}), ...described, imageSha256: media.sha256 };
    // The AI message reader reads image posts from this stored result: emitted after every exit that saves one.
    const done = () => {
      const payload: VisionDoneEvent = { messageId: evt.messageId, channelId: evt.channelId, postedAt, text: String(evt.text ?? ''), reading: stored };
      this.emit(SIGNAL_VISION_DONE_EVENT, payload);
    };
    if (describeOnly) {
      // The caption's class stands; the row gains the image reading (an edit since then owns the row: leave it).
      if (prior && prior.textHash === base.textHash) {
        const priorResult = prior.llmResult && typeof prior.llmResult === 'object' && !Array.isArray(prior.llmResult) ? (prior.llmResult as Record<string, unknown>) : null;
        await this.repo.saveClass({
          ...base,
          status: prior.status as MessageStatus,
          parser: prior.parser,
          signalId: prior.signalId,
          updateKind: prior.updateKind,
          attempts: prior.attempts,
          reason: prior.reason,
          // A model reply already on the row (an LLM parse) is kept whole; the image reading rides under `image`.
          // The top-level copy carries its source too, so a stand-in is never read there as the model's words.
          llmResult: priorResult
            ? { ...priorResult, image: stored, description: stored.description ?? null, ...(stored.descriptionSource ? { descriptionSource: stored.descriptionSource } : {}), imageSha256: media.sha256 }
            : stored,
        });
      }
      done();
      return;
    }
    const saveClass = (status: MessageStatus, reason: string) =>
      this.repo.saveClass({ ...base, status, parser: 'vision', llmResult: stored, reason: `vision (${via}): ${reason}`.slice(0, 500) });
    const save = async (status: MessageStatus, reason: string) => {
      await saveClass(status, reason);
      done();
    };
    if (reply.kind === 'INFO' || reply.kind === 'VIEW') {
      const vocab = await this.vocab.get();
      const items = validateInfoItems(reply.items ?? [], vocab);
      await saveClass('INFO', `image is market information (${items.length} item${items.length === 1 ? '' : 's'})`);
      if (items.length) {
        await this.repo.saveInfo({
          messageId: evt.messageId, channelId: evt.channelId, postedAt, sessionDate: istYmd(postedAt), textHash: base.textHash, items, extractor: 'llm', confidence: 0.6,
        });
      }
      done();
      return;
    }
    if (reply.kind === 'NOISE') return save('NOISE', 'image is noise');
    if (reply.kind === 'UPDATE') return save('UPDATE_ORPHAN', 'image is an update (not linked)');
    if (!reply.isSignal || reply.signals.length === 0) return save('LLM_NOT_SIGNAL', 'no call in the image');
    const vocab = await this.vocab.get();
    const reasons: string[] = [];
    for (const raw of reply.signals) {
      const v = validateLlmSignal(raw, vocab);
      if (v.ok) {
        // CALL_AT: the call's own time on a screenshot; signal-trader measures a re-post's delay from it.
        const tags = [...v.signal.tags, 'VISION', ...(shown ? [`${CALL_AT_TAG}${shown}`] : [])];
        await this.createFromParsed(evt, postedAt, { ...v.signal, tags }, 'llm', base, stored);
        done();
        return;
      }
      reasons.push(v.reason);
    }
    await save('LLM_NOT_SIGNAL', `invalid: ${reasons.join('; ')}`);
  }

  // ─── INFO (market information) ─────────────────────────────────────────────

  /** The commentary class, re-run with reference closes when an index target would decide the bias. */
  private async commentary(text: string, pf: PrefilterResult, vocab: Vocabulary, postedAt: Date): Promise<CommentaryClass | null> {
    const c = classifyCommentary(text, pf, vocab);
    if (c?.kind !== 'INFO' || !c.wantsRefs) return c;
    return classifyCommentary(text, pf, vocab, await this.refs(postedAt));
  }

  /** Index reference closes for the strike-sanity check; empty (no check) when they cannot be read. */
  private async spots(at: Date): Promise<RefPrices> {
    try {
      return await this.refs(at);
    } catch {
      return new Map<string, number>();
    }
  }

  private refs(at: Date): Promise<RefPrices> {
    const day = istYmd(at);
    let hit = this.refCache.get(day);
    if (!hit) {
      hit = this.repo.refCloses(at).catch((e) => {
        this.logger.warn(`[signal-intake] reference closes unavailable: ${errText(e)}`);
        this.refCache.delete(day);
        return new Map<string, number>();
      });
      if (this.refCache.size > 40) this.refCache.clear();
      this.refCache.set(day, hit);
    }
    return hit;
  }

  /** INFO: the class row, the items (channel_infos), and — only when no item got a bias — the cheap-LLM fallback. */
  private async saveInfo(
    evt: TelegramMessageEvent,
    postedAt: Date,
    base: Omit<ClassRow, 'status'>,
    info: CommentaryClass,
    opts: { llm?: boolean; keep?: Partial<ClassRow> } = {},
  ): Promise<void> {
    await this.repo.saveClass({ ...base, ...opts.keep, status: 'INFO', parser: opts.keep?.parser ?? 'rule', reason: info.reason });
    if (info.items.length) {
      await this.repo.saveInfo({
        messageId: evt.messageId, channelId: evt.channelId, postedAt, sessionDate: istYmd(postedAt), textHash: base.textHash, items: info.items, extractor: 'rule', confidence: info.confidence,
      });
    }
    if (info.needsLlm && opts.llm !== false) await this.startInfoLlm(evt, postedAt, base, info);
  }

  private async infoUsedToday(): Promise<number> {
    const day = istYmd(this.now());
    if (day !== this.infoDay) {
      this.infoDay = day;
      this.infoUsed = 0;
    }
    let recorded = 0;
    try {
      recorded = (await this.infoLlm?.usedSince?.(new Date(`${day}T00:00:00+05:30`))) ?? 0;
    } catch (e) {
      this.logger.warn(`[signal-intake] info cap count failed (using the in-process count): ${errText(e)}`);
    }
    return Math.max(recorded + this.infoInflight, this.infoUsed);
  }

  /**
   * The cheap-LLM INFO extraction (job 'signal.info', the parse fallback's transport and shared slot):
   * cached by text hash, never for posts older than SIGNAL_INFO_LLM_MAX_AGE_MIN, at most
   * SIGNAL_INFO_LLM_DAILY_CAP a day. A busy slot or a failure keeps the rule items; nothing is retried.
   */
  private async startInfoLlm(evt: TelegramMessageEvent, postedAt: Date, base: Omit<ClassRow, 'status'>, info: CommentaryClass): Promise<void> {
    const cached = await this.repo.cachedInfoLlm(base.textHash);
    if (cached) {
      await this.applyInfoLlm(evt, postedAt, base, info, cached as InfoLlmReply, 'cache');
      return;
    }
    if (!this.config.infoLlmEnabled || !this.infoLlm) return;
    if (this.now().getTime() - postedAt.getTime() > this.config.infoLlmMaxAgeMs) return;
    const key = `info:${evt.messageId}`;
    if (this.inflight.has(key)) return;
    const used = await this.infoUsedToday();
    if (used >= this.config.infoLlmDailyCap) return;
    this.infoUsed = used + 1;
    this.infoInflight++;
    this.inflight.add(key);
    const llm = this.infoLlm;
    void llm
      .info(String(evt.text ?? ''))
      .then(
        (reply) => this.serial(() => this.applyInfoLlm(evt, postedAt, base, info, reply, 'llm')),
        (e) => {
          if (e instanceof AssistBusyError) this.infoUsed = Math.max(0, this.infoUsed - 1); // never started: no spend
          this.logger.warn(`[signal-intake] info extraction of ${evt.messageId} failed (rule items kept): ${errText(e)}`);
        },
      )
      .catch((e) => this.logger.warn(`[signal-intake] info extraction of ${evt.messageId} failed: ${errText(e)}`))
      .finally(() => {
        this.inflight.delete(key);
        this.infoInflight = Math.max(0, this.infoInflight - 1);
      });
  }

  private async applyInfoLlm(
    evt: TelegramMessageEvent,
    postedAt: Date,
    base: Omit<ClassRow, 'status'>,
    info: CommentaryClass,
    reply: InfoLlmReply,
    via: 'llm' | 'cache',
  ): Promise<void> {
    const vocab = await this.vocab.get();
    const items: InfoItem[] = reply?.isInfo ? validateInfoItems(reply.items, vocab) : [];
    if (info.unsure) {
      // NOISE the rules could not place: the model's answer is the class.
      if (!reply?.isInfo) {
        await this.repo.saveClass({ ...base, status: 'NOISE', parser: 'llm', reason: `${info.reason}; llm (${via}): not information`.slice(0, 500) });
        return;
      }
      if (items.length) {
        await this.repo.saveInfo({
          messageId: evt.messageId, channelId: evt.channelId, postedAt, sessionDate: istYmd(postedAt), textHash: base.textHash, items, extractor: 'llm', confidence: 0.6, llmReply: reply,
        });
      }
      await this.repo.saveClass({ ...base, status: 'INFO', parser: 'llm', reason: `${info.reason}; llm (${via}): ${items.length} item(s)`.slice(0, 500) });
      return;
    }
    const useLlm = items.some(hasBias);
    await this.repo.saveInfo({
      messageId: evt.messageId, channelId: evt.channelId, postedAt, sessionDate: istYmd(postedAt), textHash: base.textHash,
      items: useLlm ? items : info.items, extractor: useLlm ? 'llm' : 'rule', confidence: useLlm ? 0.6 : info.confidence, llmReply: reply,
    });
    const what = useLlm ? `${items.length} item(s)` : 'no bias';
    await this.repo.saveClass({ ...base, status: 'INFO', parser: useLlm ? 'llm' : 'rule', reason: `${info.reason}; llm (${via}): ${what}`.slice(0, 500) });
  }

  /**
   * One-off (boot, idempotent, SIGNAL_INFO_RECLASSIFY): stored NOISE / VIEW / unread-image rows written
   * before the INFO classifier are classified again with the free rules only — INFO (+ items), RECAP or
   * unchanged. No LLM, no event, no signal. Every visited row gets the class version, so a second run
   * finds nothing.
   */
  async reclassifyStored(): Promise<{ scanned: number; info: number; recap: number; noise: number; kept: number }> {
    const out = { scanned: 0, info: 0, recap: 0, noise: 0, kept: 0 };
    if (!this.config.enabled || !this.config.infoReclassify) return out;
    const vocab = await this.vocab.get();
    while (out.scanned < RECLASS_MAX_ROWS) {
      const rows = await this.repo.reclassCandidates(RECLASS_PAGE);
      if (rows.length === 0) break;
      for (const r of rows) {
        out.scanned++;
        const text = (await this.repo.messageText(r.messageId)) ?? '';
        const res = await this.serial(() => this.reclassOne(r, text, vocab));
        out[res]++;
      }
    }
    if (out.scanned) this.logger.log(`[signal-intake] re-classified ${out.scanned} stored rows: ${out.info} INFO, ${out.recap} RECAP, ${out.noise} NOISE, ${out.kept} unchanged`);
    return out;
  }

  private async reclassOne(r: ReclassRow, text: string, vocab: Vocabulary): Promise<'info' | 'recap' | 'noise' | 'kept'> {
    const base = { messageId: r.messageId, channelId: r.channelId, postedAt: r.postedAt, textHash: r.textHash };
    const keep: Partial<ClassRow> = { parser: r.parser, llmResult: r.llmResult, signalId: r.signalId, updateKind: r.updateKind, attempts: r.attempts };
    const pf = prefilter(text, vocab);
    const info = await this.commentary(text, pf, vocab, r.postedAt);
    const evt: TelegramMessageEvent = { messageId: r.messageId, channelId: r.channelId, postedAt: r.postedAt, text };
    if (info?.kind === 'INFO') {
      await this.saveInfo(evt, r.postedAt, base, info, { llm: false, keep });
      return 'info';
    }
    if (info?.kind === 'RECAP') {
      await this.repo.saveClass({ ...base, ...keep, status: 'RECAP', reason: info.reason });
      return 'recap';
    }
    if (info?.unsure && r.status === 'NOISE' && r.parser !== 'vision') {
      // Market talk the rules could not place: the model decides (inside SIGNAL_INFO_LLM_MAX_AGE_MIN and the daily cap).
      await this.repo.saveClass({ ...base, ...keep, status: 'NOISE', reason: info.reason });
      await this.startInfoLlm(evt, r.postedAt, base, info);
      return 'kept';
    }
    if (r.status === 'VIEW') {
      // Legacy VIEW is INFO by definition (an image the model called a view stays INFO whatever its caption);
      // a text VIEW that is now an ad / a P&L brag is NOISE.
      if (info?.kind === 'NOISE' && !info.unsure && r.parser !== 'vision') {
        await this.repo.saveClass({ ...base, ...keep, status: 'NOISE', reason: info.reason });
        return 'noise';
      }
      await this.repo.saveClass({ ...base, ...keep, status: 'INFO', reason: `${r.reason ?? 'view'} (migrated from VIEW)`.slice(0, 500) });
      return 'info';
    }
    await this.repo.saveClass({ ...base, ...keep, status: r.status as MessageStatus, reason: r.reason });
    return 'kept';
  }

  // ─── Edits ─────────────────────────────────────────────────────────────────

  /**
   * An edit of a stored message never creates a second signal and never re-counts the cluster: the
   * existing signal's levels are corrected in place (typo fixes are the common case). An edit that
   * turns chatter into a call is treated as a new message.
   */
  private async reclassifyEdit(
    evt: TelegramMessageEvent,
    prior: { status: string; signalId: string | null },
    parsed: ParsedSignal | null,
    base: Omit<ClassRow, 'status'>,
  ): Promise<void> {
    if (prior.signalId && prior.status === 'SIGNAL') {
      if (!parsed) {
        await this.repo.saveClass({ ...base, status: 'SIGNAL', parser: 'rule', signalId: prior.signalId, reason: 'edited: new text unparsed, levels kept' });
        return;
      }
      // The stored call may have been re-matched (SENSEX 25850 PE → NIFTY): the edit resolves the same way.
      const sane = await this.strikeSane(parsed, base.postedAt);
      const p = sane.p;
      const ex = await this.expiryAndContract(p, base.postedAt, evt.text);
      await this.repo.updateSignal(prior.signalId, {
        entryLow: p.entryLow, entryHigh: p.entryHigh, entryType: p.entryType, sl: p.sl, targets: p.targets,
        qty: p.qty, strike: ex.strike, expiry: ex.expiry, expirySource: ex.source, exchange: ex.contract?.exchange ?? null,
        token: ex.contract?.token ?? null, tradingsymbol: ex.contract?.tradingsymbol ?? null, rawText: evt.text, confidence: p.confidence,
      });
      await this.repo.saveClass({
        ...base, status: 'SIGNAL', parser: 'rule', signalId: prior.signalId,
        reason: sane.reMatched ? `edited; reMatched ${JSON.stringify(sane.reMatched)}` : 'edited',
        ...(sane.reMatched ? { llmResult: withReMatched(null, sane.reMatched) } : {}),
      });
      return;
    }
    if (prior.status === 'NOISE' && parsed) {
      await this.createFromParsed(evt, base.postedAt, parsed, 'rule', base, null);
      return;
    }
    await this.repo.saveClass({ ...base, status: prior.status as MessageStatus, signalId: prior.signalId, reason: 'edited (no change in classification)' });
  }

  // ─── Signals ───────────────────────────────────────────────────────────────

  /**
   * The expiry is the one the post names: the parser's own, else (an LLM / image parse that returned none) the one
   * written in the text (audit 2026-11-28: Mr P "December 29" was traded on the 01-Dec weekly). A named expiry the
   * master does not list comes back with `mismatch` and no contract — never another listed expiry.
   */
  private async expiryAndContract(p: ParsedSignal, postedAt: Date, text?: string | null) {
    const vocab = await this.vocab.get();
    if (!p.expiryHint && p.instrumentKind !== 'EQ' && text) {
      // A post naming several underlyings: the written expiry belongs only to the one it sits next to (the strike
      // re-match keeps the post's own name in REMATCHED_FROM).
      const textHint = expiryHintOfText(text);
      if (textHint) {
        const { owner, named } = expiryOwner(text, vocab);
        const from = p.tags.find((t) => t.startsWith('REMATCHED_FROM:'))?.slice('REMATCHED_FROM:'.length);
        if (named.length <= 1 || owner === p.underlying || (from && owner === from)) p = { ...p, expiryHint: textHint };
      }
    }
    const seg = segmentOf(p.underlying, p.instrumentKind, vocab.classOf.get(p.underlying));
    let rows: readonly unknown[] | null = null;
    try {
      rows = await this.master.rows();
    } catch (e) {
      this.logger.warn(`[signal-intake] instrument master unavailable (calendar-rule expiry): ${errText(e)}`);
    }
    const listed = rows ? listedExpiries(rows, p.underlying, p.instrumentKind, seg) : null;
    const ex = inferExpiry(p.underlying, p.instrumentKind, p.expiryHint, postedAt, listed && listed.length ? listed : null, { exchange: seg });
    const find = (strike: number | null) =>
      rows ? findContract(rows, { underlying: p.underlying, instrumentKind: p.instrumentKind, strike, expiry: ex.expiry }, seg) : null;
    let strike = p.strike;
    let contract = find(strike);
    // "SENSEX 832000 PE", "CRUDE OIL 74500 PE": an extra zero. Only when the strike without it is a listed contract.
    if (!contract && strike) {
      contract = find(strike / 10);
      if (contract) strike = strike / 10;
    }
    if (ex.mismatch) this.logger.warn(`[signal-intake] ${p.underlying} ${p.strike ?? ''} ${p.instrumentKind}: ${ex.mismatch} — left unresolved`);
    if (ex.expiryShifted) this.logger.log(`[signal-intake] ${p.underlying} ${p.strike ?? ''} ${p.instrumentKind}: named expiry ${ex.expiryShifted.named} not listed — holiday-shifted to ${ex.expiryShifted.listed}`);
    return { ...ex, strike, contract, listed: listed ?? [] };
  }

  /**
   * The same idea re-posted in this channel (Fix 3 re-review 2026-11-29). The stored key is the plain idea key, plus
   * `|N:<expiry>` when the post named an expiry that resolved, or `|U:<expiry>` when it named an unlisted one. A post
   * is a DUPLICATE of an earlier one unless the earlier was EXPIRY_UNLISTED (and this post is not the same unlisted
   * call again) or both posts named different expiries: a bare repost of a named call stays a DUPLICATE, and an
   * expiry-correcting repost ("EXPIRY - NOVEMBER" → "EXPIRY - DECEMBER" 33 s later, MCX COMMODITY 2026-11-18) is new.
   */
  private async duplicateIdea(idea: string, ex: { expiry: string | null; source: string; mismatch?: string; listed: readonly string[] }, since: Date) {
    const named = ex.source === 'message' && ex.expiry ? ex.expiry : null;
    const key = ex.mismatch && named ? `${idea}|U:${named}` : named ? `${idea}|N:${named}` : idea;
    // Earlier keys this post duplicates: a bare earlier one always; the same named / unlisted one; for a bare post,
    // any earlier named one (its expiry is one of the listed ones).
    const candidates = ex.mismatch && named ? [idea, key] : named ? [idea, key] : [idea, ...ex.listed.map((e) => `${idea}|N:${e}`)];
    for (const k of candidates) {
      const dup = await this.repo.duplicateOf(k, since);
      if (dup) return { key, dup };
    }
    return { key, dup: null };
  }

  /**
   * Strike sanity (audit 2026-11-27): "SENSEX 25850 PE" — a strike > 15% from its index — goes to the index it fits
   * (rematchStrike). The new call and the edit of a stored call both run it, so an edit keeps the re-matched contract.
   */
  private async strikeSane(p: ParsedSignal, postedAt: Date): Promise<{ p: ParsedSignal; reMatched: ReMatched | null }> {
    const check = rematchStrike(p, await this.spots(postedAt));
    if (check.action !== 'rematch') return { p, reMatched: null };
    return {
      p: { ...p, underlying: check.underlying, tags: [...p.tags, `REMATCHED_FROM:${check.from}`] },
      reMatched: { from: check.from, to: check.underlying, candidates: check.candidates },
    };
  }

  /**
   * The same channel's earlier signal this call re-posts: same underlying, strike, instrument kind and side, received
   * in the CURRENT session (since IST midnight of the post's day), before this post. Null when none.
   */
  private async channelRepostOf(channelId: string, p: ParsedSignal, postedAt: Date): Promise<{ id: string; receivedAt: Date } | null> {
    const since = new Date(`${istYmd(postedAt)}T00:00:00+05:30`);
    const rows = await this.repo.latestInChannel(channelId, since, 50);
    const hit = rows.find(
      (s) =>
        s.receivedAt.getTime() <= postedAt.getTime() &&
        s.underlying === p.underlying &&
        (s.strike ?? null) === (p.strike ?? null) &&
        s.instrumentKind === p.instrumentKind &&
        s.side === p.side,
    );
    return hit ? { id: hit.id, receivedAt: hit.receivedAt } : null;
  }

  private async createFromParsed(
    evt: TelegramMessageEvent,
    postedAt: Date,
    p: ParsedSignal,
    parser: 'rule' | 'llm',
    base: Omit<ClassRow, 'status'>,
    llmResult: unknown,
  ): Promise<void> {
    const sane = await this.strikeSane(p, postedAt);
    p = sane.p;
    const reMatched = sane.reMatched ? `reMatched ${JSON.stringify(sane.reMatched)}` : null;
    llmResult = withReMatched(llmResult, sane.reMatched);
    const W = this.config.clusterWindowMs;
    // A named expiry is part of the idea only when it matters (see duplicateIdea).
    const ex = await this.expiryAndContract(p, postedAt, evt.text);
    p = { ...p, strike: ex.strike };
    const idea = dedupKey({ channelId: evt.channelId, underlying: p.underlying, instrumentKind: p.instrumentKind, strike: p.strike, side: p.side, entryLow: p.entryLow, entryHigh: p.entryHigh });
    const { key, dup } = await this.duplicateIdea(idea, ex, new Date(postedAt.getTime() - W));
    if (dup) {
      await this.repo.saveClass({ ...base, status: 'DUPLICATE', parser, signalId: dup, llmResult, reason: reMatched ? `same idea re-posted in this channel; ${reMatched}` : 'same idea re-posted in this channel' });
      return;
    }
    // REPOST OF THE CHANNEL'S OWN CALL WITH ITS OUTCOME (final review 2026-11-28, item 9, narrowed by the controller):
    // RECAP only when BOTH the post carries an outcome phrase (the result-post matcher, anywhere in the text) AND it
    // matches one of the SAME channel's signals from the CURRENT IST session (same underlying, strike, option type,
    // side) — "TARGET ACHIEVED 🎯 BUY NIFTY 24000 CE ABOVE 120 SL 100 TGT 140". A matching call without an outcome,
    // or one matching only an earlier session's call (a deliberate re-issue), stays a SIGNAL. RECAP is inert.
    const outcome = resultPostReason(normalise(String(evt.text ?? ''), await this.vocab.get()));
    const repost = outcome ? await this.channelRepostOf(evt.channelId, p, postedAt) : null;
    if (outcome && repost) {
      const why = `${outcome}; repost of this channel's call ${repost.id} (same session: same underlying, strike, type and side)`;
      await this.repo.saveClass({ ...base, status: 'RECAP', parser, llmResult, reason: why.slice(0, 500) });
      return;
    }
    const direction = directionOf(p.instrumentKind, p.side);
    let confidence = p.confidence;
    if (ex.source === 'rule') confidence -= 0.05;
    const signalId = await this.repo.createSignal({
      messageId: evt.messageId,
      channelId: evt.channelId,
      receivedAt: postedAt,
      sessionDate: istYmd(postedAt),
      parser,
      underlying: p.underlying,
      instrumentKind: p.instrumentKind,
      strike: p.strike,
      expiry: ex.expiry,
      expirySource: ex.source,
      exchange: ex.contract?.exchange ?? null,
      token: ex.contract?.token ?? null,
      tradingsymbol: ex.contract?.tradingsymbol ?? null,
      side: p.side,
      direction,
      entryLow: p.entryLow,
      entryHigh: p.entryHigh,
      entryType: p.entryType,
      sl: p.sl,
      targets: p.targets,
      qty: p.qty,
      horizon: p.horizon,
      tags: ex.mismatch ? [...p.tags, 'EXPIRY_UNLISTED'] : ex.expiryShifted ? [...p.tags, 'EXPIRY_SHIFTED'] : p.tags,
      confidence: Math.round(Math.max(0, confidence) * 100) / 100,
      rawText: String(evt.text ?? ''),
      dedupKey: key,
    });

    const since = new Date(postedAt.getTime() - W);
    const [sameSide, recent] = await Promise.all([this.repo.clusters(p.underlying, direction, since), this.repo.recentSignals(p.underlying, since)]);
    const plan = planCluster(
      { id: signalId, channelId: evt.channelId, underlying: p.underlying, direction, receivedAt: postedAt },
      sameSide,
      recent.filter((r) => r.id !== signalId),
      W,
    );
    let clusterId: string;
    if (plan.action === 'create') {
      const { id: _drop, ...c } = plan.cluster;
      clusterId = await this.repo.createCluster(c);
    } else {
      clusterId = plan.cluster.id as string;
      await this.repo.updateCluster({ ...plan.cluster, id: clusterId });
    }
    await this.repo.flagConflict(plan.conflictClusterIds.filter((id) => id !== clusterId));
    await this.repo.setSignalCluster(signalId, clusterId);
    const shiftedWhy = ex.expiryShifted ? `expiryShifted ${JSON.stringify(ex.expiryShifted)}` : null;
    const why = [reMatched, ex.mismatch ? `expiry unresolved: ${ex.mismatch}` : null, shiftedWhy].filter(Boolean).join('; ');
    await this.repo.saveClass({ ...base, status: 'SIGNAL', parser, signalId, llmResult, ...(why ? { reason: why.slice(0, 500) } : {}) });

    if (this.now().getTime() - postedAt.getTime() > this.config.readyMaxAgeMs) return; // history: stored, not traded
    const ready = (id: string): SignalReadyEvent => ({ signalId: id, clusterId, agreeCount: plan.cluster.agreeCount, conflict: plan.cluster.conflict });
    this.emit(SIGNAL_READY_EVENT, ready(signalId));
    if (plan.corroborated) {
      // A new channel joined: re-emit the cluster's earlier signals (latest per other channel) with the higher agreeCount.
      const earlier = await this.repo.signalsByIds(plan.cluster.signalIds.filter((id) => id !== signalId));
      const seen = new Set<string>([evt.channelId]);
      for (const s of earlier) {
        if (seen.has(s.channelId)) continue;
        seen.add(s.channelId);
        this.emit(SIGNAL_READY_EVENT, ready(s.id));
      }
    }
  }

  // ─── Updates ───────────────────────────────────────────────────────────────

  private async linkUpdate(evt: TelegramMessageEvent, postedAt: Date, u: ParsedUpdate, base: Omit<ClassRow, 'status'>, opts: { orphanRecap?: string } = {}): Promise<void> {
    const recent = await this.repo.latestInChannel(evt.channelId, new Date(postedAt.getTime() - UPDATE_LOOKBACK_MS));
    const before = recent.filter((s) => s.receivedAt.getTime() <= postedAt.getTime());
    const target =
      before.find((s) => (u.underlying ? s.underlying === u.underlying : true) && (u.strike !== null ? s.strike === u.strike : true)) ??
      (u.underlying === null && u.strike === null ? before[0] : undefined);
    if (!target && opts.orphanRecap) {
      await this.repo.saveClass({ ...base, status: 'RECAP', updateKind: u.kind, reason: opts.orphanRecap });
      return;
    }
    if (!target) {
      await this.repo.saveClass({ ...base, status: 'UPDATE_ORPHAN', updateKind: u.kind, reason: `no earlier signal in this channel (${u.kinds.join(',')})` });
      return;
    }
    await this.repo.saveClass({ ...base, status: 'UPDATE', updateKind: u.kind, signalId: target.id, reason: u.kinds.join(',') });
    if (this.now().getTime() - postedAt.getTime() > this.config.readyMaxAgeMs) return;
    const payload: SignalUpdateEvent & { channelId: string; postedAt: Date; targetIndex: number | null } = {
      signalId: target.id,
      kind: u.kind,
      text: String(evt.text ?? ''),
      channelId: evt.channelId,
      postedAt,
      targetIndex: u.targetIndex,
    };
    this.emit(SIGNAL_UPDATE_EVENT, payload);
  }

  // ─── LLM fallback ──────────────────────────────────────────────────────────

  private async startLlm(evt: TelegramMessageEvent, postedAt: Date, base: Omit<ClassRow, 'status'>, attempts = 0): Promise<void> {
    const cached = await this.repo.cachedLlm(base.textHash);
    if (cached) {
      await this.applyLlm(evt, postedAt, cached as LlmParseReply, base, 'cache');
      return;
    }
    if (!this.config.llmEnabled) {
      await this.repo.saveClass({ ...base, status: 'LLM_SKIPPED', reason: 'SIGNAL_PARSE_LLM=off' });
      return;
    }
    if (this.now().getTime() - postedAt.getTime() > this.config.llmMaxAgeMs) {
      await this.repo.saveClass({ ...base, status: 'LLM_SKIPPED', reason: 'too old for the LLM (history)' });
      return;
    }
    if (!this.takeBudget()) {
      await this.repo.saveClass({ ...base, status: 'LLM_SKIPPED', reason: `daily LLM cap ${this.config.llmDailyCap} reached` });
      return;
    }
    await this.repo.saveClass({ ...base, status: 'LLM_PENDING', attempts: attempts + 1 });
    if (this.inflight.has(evt.messageId)) return;
    this.inflight.add(evt.messageId);
    // Outside the serial chain: a slow model call must not hold up other channels' messages.
    void this.llm
      .parse(String(evt.text ?? ''))
      .then(
        (reply) => this.serial(() => this.applyLlm(evt, postedAt, reply, base, 'llm')),
        (e) =>
          this.serial(async () => {
            const busy = e instanceof AssistBusyError;
            if (busy) this.llmUsed = Math.max(0, this.llmUsed - 1); // never started: no spend
            const status: MessageStatus = busy && attempts + 1 < LLM_MAX_ATTEMPTS ? 'LLM_PENDING' : 'LLM_FAILED';
            await this.repo.saveClass({ ...base, status, attempts: attempts + 1, reason: errText(e).slice(0, 500) });
          }),
      )
      .catch((e) => this.logger.warn(`[signal-intake] LLM parse of ${evt.messageId} failed: ${errText(e)}`))
      .finally(() => this.inflight.delete(evt.messageId));
  }

  private async applyLlm(evt: TelegramMessageEvent, postedAt: Date, reply: LlmParseReply, base: Omit<ClassRow, 'status'>, via: 'llm' | 'cache'): Promise<void> {
    const vocab = await this.vocab.get();
    if (!reply.isSignal || reply.signals.length === 0) {
      await this.repo.saveClass({ ...base, status: 'LLM_NOT_SIGNAL', parser: 'llm', llmResult: reply, reason: via });
      return;
    }
    const reasons: string[] = [];
    for (const raw of reply.signals) {
      const v = validateLlmSignal(raw, vocab);
      if (v.ok) {
        // One TradeSignal per message (messageId is unique); further calls stay in llm_result.
        await this.createFromParsed(evt, postedAt, v.signal, 'llm', base, reply);
        return;
      }
      reasons.push(v.reason);
    }
    await this.repo.saveClass({ ...base, status: 'LLM_NOT_SIGNAL', parser: 'llm', llmResult: reply, reason: `invalid: ${reasons.join('; ')}`.slice(0, 500) });
  }

  private takeBudget(): boolean {
    const day = istYmd(this.now());
    if (day !== this.llmDay) {
      this.llmDay = day;
      this.llmUsed = 0;
    }
    if (this.llmUsed >= this.config.llmDailyCap) return false;
    this.llmUsed += 1;
    return true;
  }

  /** Retry parses that found the shared slot busy, while they are still fresh (cron, every few minutes). */
  async retryPending(): Promise<number> {
    if (!this.config.enabled || !this.config.llmEnabled) return 0;
    const rows = await this.repo.llmPending(new Date(this.now().getTime() - this.config.llmMaxAgeMs));
    let n = 0;
    for (const r of rows) {
      if (r.parser === 'vision') continue; // image reads are never retried as a text parse
      if (this.inflight.has(r.messageId) || r.attempts >= LLM_MAX_ATTEMPTS) continue;
      const msg = await this.repo.messageText(r.messageId);
      if (msg === null) continue;
      const evt: TelegramMessageEvent = { messageId: r.messageId, channelId: r.channelId, postedAt: r.postedAt, text: msg };
      await this.serial(() =>
        this.startLlm(evt, r.postedAt, { messageId: r.messageId, channelId: r.channelId, postedAt: r.postedAt, textHash: r.textHash }, r.attempts),
      );
      n++;
    }
    return n;
  }

  private emit(event: string, payload: unknown): void {
    try {
      this.emitter?.emit(event, payload);
    } catch (e) {
      this.logger.warn(`[signal-intake] emit ${event} failed: ${errText(e)}`);
    }
  }
}

/** Nest EventEmitter2 as the stream-S emitter. */
export const eventEmitterAdapter = (ee: EventEmitter2): Emitter => ({ emit: (event, payload) => ee.emit(event, payload) });
