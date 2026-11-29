import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { contractsByTokens, type InstrumentReader } from '../../../common/instruments/contract-by-token';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { normaliseUnderlyingKey, underlyingFromSymbol } from '../../desk-manager/domain/packet-blocks';
import { NEWS_IMPACT_HIGH_EVENT, type NewsImpactHighEvent } from '../../news-impact/news-impact.ports';
import type { Corroboration, NewsEngineMode, NewsKindState, NewsThreadRow, NewsThreadViewRow, ThreadView } from '../domain/news-engine.types';
import { NEWS_ENGINE_MODE } from '../news-engine.tokens';
import { NewsEngineRepository } from '../repositories/news-engine.repository';

/**
 * News engine → sentinel rejudge trigger (spec §7 "Sentinel / trade agents", plan Task 9).
 *
 * A thread view is a reason for the sentinel to LOOK NOW — never an exit — when all of:
 *  - its kind is `live` (controller ruling: a `paper` or `context` kind never wakes a live position),
 *  - corroborated: an official source, or ≥ {@link NEWS_THREAD_WAKE_MIN_CORROBORATION} non-derivative sources,
 *  - probability ≥ {@link NEWS_THREAD_WAKE_MIN_PROBABILITY},
 *  - its horizon has not ended, and
 *  - it points against an open position's direction on the same underlying.
 *
 * It emits a {@link NEWS_IMPACT_HIGH_EVENT}-shaped event, so the existing NewsWakeService path does the rest
 * unchanged: the HighImpactNewsBook shows it to the news sensor as one fresh headline, the per-tracker seen-set and the
 * news-wake cooldown / observe mode apply, and the material-change rule counts it once. The event id is
 * `news-thread:<threadId>:<underlying>:<direction>`: one call per (thread, underlying, direction). It is emitted again
 * only when the probability moves ≥ {@link NEWS_THREAD_WAKE_REEMIT_DELTA} or the direction flips — never just because a
 * new revision was written — and at most once per thread per {@link NEWS_THREAD_WAKE_COOLDOWN_MS}.
 * State is memory only. A restart wakes nothing: the first successful tick after boot seeds the state from the views
 * standing then without emitting; afterwards only a revision made after boot, a new call or a real change emits.
 * State of a thread not in the open list for 24 h is pruned.
 *
 * NEWS_ENGINE: off → nothing read or emitted; shadow → logs the wake it would make (no live effect: a sentinel wake can
 * lead to a real AI exit); on → emits.
 */

export const NEWS_THREAD_WAKE_MIN_PROBABILITY = 0.65;
export const NEWS_THREAD_WAKE_MIN_CORROBORATION = 2;
export const NEWS_THREAD_WAKE_COOLDOWN_MS = 30 * 60_000;
/** A standing call is emitted again only when its probability moved at least this much. */
export const NEWS_THREAD_WAKE_REEMIT_DELTA = 0.05;
/** State of a thread that has not been in the open list for this long is dropped. */
export const NEWS_THREAD_WAKE_STATE_TTL_MS = 24 * 3_600_000;
export const NEWS_THREAD_WAKE_CRON ='50 */5 * * * *';
export const NEWS_THREAD_WAKE_JOB = 'news-engine-sentinel-wake';
const DAY_MS = 24 * 3_600_000;
const EPS = 1e-9;

/** DI token for the open-position reader (default: {@link TrackerExposureReader}). */
export const NEWS_THREAD_WAKE_POSITIONS = 'NEWS_THREAD_WAKE_POSITIONS';

/** An open position's exposure to its underlying. */
export interface OpenExposure {
  /** Data underlying (minis mapped to the parent: GOLDM → GOLD). */
  underlying: string;
  direction: 'UP' | 'DOWN';
  symbol: string;
}

export interface OpenExposureReader {
  openExposures(): Promise<OpenExposure[]>;
}

/** The instrument-master facts about a leg, when its (exchange, token) resolved. */
export interface LegContract {
  name: string;
  optionType: string | null;
}

const optionTypeOf = (s: string | null | undefined): 'CE' | 'PE' | null => {
  const v = String(s ?? '').trim().toUpperCase();
  return v === 'CE' || v === 'PE' ? v : null;
};

/**
 * Which way an open position wins: long CE / short PE / long future / long cash → UP; the reverse → DOWN.
 * `qty` is the broker's signed net quantity. The resolved contract (token → master row) wins; without one the
 * option type is the symbol's trailing CE/PE after a digit (SENSEX26N0574500CE, BANKEX2610362000PE). A symbol that
 * ends CE/PE but is not readable that way is skipped (null) — it never falls back to the futures rule.
 */
export function exposureOf(symbol: string, qty: number, contract?: LegContract | null): OpenExposure | null {
  if (!Number.isFinite(qty) || qty === 0) return null;
  const s = String(symbol ?? '').trim().toUpperCase();
  let optType: 'CE' | 'PE' | null;
  let raw: string | null;
  if (contract && String(contract.name ?? '').trim()) {
    optType = optionTypeOf(contract.optionType) ?? optionTypeOf(/\d(CE|PE)$/.exec(s)?.[1]);
    raw = contract.name;
  } else {
    if (/(CE|PE)$/.test(s) && !/\d(CE|PE)$/.test(s)) return null;
    optType = optionTypeOf(/\d(CE|PE)$/.exec(s)?.[1]);
    raw = underlyingFromSymbol(s);
  }
  const underlying = normaliseUnderlyingKey(raw);
  if (!underlying) return null;
  const long = qty > 0;
  const up = optType === 'PE' ? !long : long;
  return { underlying, direction: up ? 'UP' : 'DOWN', symbol: s };
}

/**
 * "Corroboration ≥ 2" (controller rule): an official source, or ≥ 2 non-derivative sources — an NSE filing plus a
 * newspaper rewrite of it is one. `nonDerivative` comes from Task 3; until it is present, `independent` stands in.
 */
export function corroboratedEnough(c: Corroboration | null | undefined): boolean {
  if (!c) return false;
  if (c.official === true) return true;
  const n = (c as { nonDerivative?: number }).nonDerivative ?? c.independent;
  return Number(n) >= NEWS_THREAD_WAKE_MIN_CORROBORATION;
}

export interface WakeMatch {
  view: ThreadView;
  /** The open positions the view points against. */
  exposures: OpenExposure[];
}

/** The views[] entries of `row` that should wake the sentinel, with the positions each points against. */
export function wakeMatches(row: NewsThreadViewRow, kindState: NewsKindState, exposures: readonly OpenExposure[], now: Date): WakeMatch[] {
  if (kindState !== 'live') return [];
  if (!corroboratedEnough(row.corroboration)) return [];
  const out: WakeMatch[] = [];
  for (const v of row.views ?? []) {
    if (!(Number(v.probability) >= NEWS_THREAD_WAKE_MIN_PROBABILITY)) continue;
    const end = Date.parse(v.horizonEnd);
    if (!Number.isFinite(end) || end <= now.getTime()) continue;
    const u = normaliseUnderlyingKey(v.underlying);
    if (!u) continue;
    const against = exposures.filter((e) => e.underlying === u && e.direction !== v.direction);
    if (against.length > 0) out.push({ view: v, exposures: against });
  }
  return out;
}

const MAGNITUDE: Record<ThreadView['moveBand'], string> = { SMALL: 'LOW', MEDIUM: 'MED', LARGE: 'HIGH' };

function horizonOf(madeAt: Date, horizonEnd: string): string {
  const span = Date.parse(horizonEnd) - madeAt.getTime();
  if (span <= DAY_MS) return 'INTRADAY';
  return span > 7 * DAY_MS ? 'WEEKS' : 'DAYS';
}

/** The sentinel event id for one call: (thread, underlying, direction). */
export function wakeId(threadId: string, underlying: string, direction: 'UP' | 'DOWN'): string {
  return `news-thread:${threadId}:${underlying}:${direction}`;
}

/** The sentinel event for one matching view entry. States the view only. */
export function wakeEvent(thread: NewsThreadRow, row: NewsThreadViewRow, m: WakeMatch, now: Date): NewsImpactHighEvent {
  const v = m.view;
  const u = normaliseUnderlyingKey(v.underlying) ?? v.underlying.toUpperCase();
  const targets = [u];
  for (const e of m.exposures) if (e.underlying && !targets.includes(e.underlying)) targets.push(e.underlying);
  return {
    clusterId: wakeId(thread.id, u, v.direction),
    impactId: row.id,
    headline: thread.title,
    direction: v.direction === 'UP' ? 'BULL' : 'BEAR',
    magnitude: MAGNITUDE[v.moveBand] ?? 'MED',
    horizon: horizonOf(row.madeAt, v.horizonEnd),
    oneLine: `${u} ${v.direction} p ${Number(v.probability).toFixed(2)} until ${v.horizonEnd} — ${thread.kind} news thread`,
    targets,
    analysedAt: now.toISOString(),
  };
}

/** Open positions (kind POSITION, no holdings) from trade_trackers, each leg resolved token → contract. */
@Injectable()
export class TrackerExposureReader implements OpenExposureReader {
  constructor(private readonly prisma: PrismaService) {}

  async openExposures(): Promise<OpenExposure[]> {
    const rows: Array<{ symbol: string; qty: number; exchange: string; token: string }> = await this.prisma.tradeTracker.findMany({
      where: { status: 'OPEN', kind: 'POSITION' },
      select: { symbol: true, qty: true, exchange: true, token: true },
    });
    if (rows.length === 0) return [];
    const contracts = await contractsByTokens(
      this.prisma as unknown as InstrumentReader,
      rows.map((r) => ({ exchange: r.exchange, token: r.token, symbol: r.symbol })),
    );
    return rows
      .map((r, i) => exposureOf(r.symbol, Number(r.qty), contracts[i]))
      .filter((x): x is OpenExposure => x !== null);
  }
}

@Injectable()
export class NewsThreadWakeService {
  private readonly logger = new Logger(NewsThreadWakeService.name);
  /** Last emit per thread (the 30-minute cooldown). */
  private readonly lastWake = new Map<string, number>();
  /**
   * Last call per (thread, underlying, direction). `emitted:false` = seeded at boot from a view that was standing
   * then (not emitted by this process).
   */
  private readonly lastCall = new Map<string, { probability: number; emitted: boolean }>();
  /** When each thread was last in the open list (state of threads unseen for 24 h is pruned). */
  private readonly threadSeen = new Map<string, number>();
  /** The first successful tick's time; null until then (that tick seeds, never emits). */
  private bootAt: number | null = null;
  private running = false;
  private warnedNoEmitter = false;

  constructor(
    private readonly repo: NewsEngineRepository,
    @Inject(NEWS_ENGINE_MODE) private readonly mode: NewsEngineMode,
    @Inject(NEWS_THREAD_WAKE_POSITIONS) private readonly positions: OpenExposureReader,
    @Optional() private readonly events?: EventEmitter2,
  ) {}

  @Cron(NEWS_THREAD_WAKE_CRON, { name: NEWS_THREAD_WAKE_JOB, timeZone: 'Asia/Kolkata' })
  async run(): Promise<void> {
    if (this.mode === 'off' || !bootJobsEnabled() || this.running) return;
    this.running = true;
    try {
      await this.tick(new Date());
    } finally {
      this.running = false;
    }
  }

  /**
   * One pass over the open threads' latest views. Never throws. The first successful pass after boot only seeds the
   * state from the views standing then (a restart wakes nothing); later passes emit for a new call, a revision made
   * after boot, or a real change (Δp ≥ 0.05; a flip is a new direction key).
   */
  async tick(now: Date): Promise<{ woke: number; observed: number }> {
    const res = { woke: 0, observed: 0 };
    if (this.mode === 'off') return res;
    try {
      this.prune(now.getTime());
      const seeding = this.bootAt === null;
      const exposures = await this.positions.openExposures();
      if (exposures.length === 0) {
        if (seeding) this.bootAt = now.getTime();
        return res;
      }
      const states = new Map<string, NewsKindState>();
      const threads = await this.repo.openThreads();
      for (const thread of threads) this.threadSeen.set(thread.id, now.getTime());
      for (const thread of threads) {
        if (!seeding && now.getTime() - (this.lastWake.get(thread.id) ?? -Infinity) < NEWS_THREAD_WAKE_COOLDOWN_MS) continue;
        const row = await this.repo.latestView(thread.id);
        if (!row || row.views.length === 0) continue;
        let state = states.get(thread.kind);
        if (!state) {
          state = (await this.repo.kindStatus(thread.kind)).state;
          states.set(thread.kind, state);
        }
        const matches = wakeMatches(row, state, exposures, now);
        if (seeding) {
          for (const m of matches) this.lastCall.set(this.legKey(thread.id, m.view), { probability: Number(m.view.probability), emitted: false });
          continue;
        }
        const fresh = matches.filter((m) => this.changed(thread.id, m.view, row.madeAt));
        if (fresh.length === 0) continue;
        this.lastWake.set(thread.id, now.getTime());
        for (const m of fresh) {
          const evt = wakeEvent(thread, row, m, now);
          this.lastCall.set(this.legKey(thread.id, m.view), { probability: Number(m.view.probability), emitted: true });
          if (this.mode !== 'on') {
            this.logger.log(`[news-thread-wake] shadow: would wake the sentinel for ${evt.targets.join('/')} — ${evt.oneLine}`);
            res.observed++;
            continue;
          }
          if (!this.events) {
            if (!this.warnedNoEmitter) this.logger.warn('[news-thread-wake] NEWS_ENGINE=on but no event emitter is wired; sentinel wakes are dropped');
            this.warnedNoEmitter = true;
            continue;
          }
          this.events.emit(NEWS_IMPACT_HIGH_EVENT, evt);
          res.woke++;
        }
      }
      if (seeding) {
        this.bootAt = now.getTime();
        this.logger.log(`[news-thread-wake] seeded ${this.lastCall.size} standing call(s) at boot; none emitted`);
      }
    } catch (err) {
      this.logger.warn(`[news-thread-wake] tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return res;
  }

  /** (thread, underlying, direction) — the same key as the event id. */
  private legKey(threadId: string, v: ThreadView): string {
    return `${threadId}:${normaliseUnderlyingKey(v.underlying) ?? v.underlying.toUpperCase()}:${v.direction}`;
  }

  /**
   * No entry for this (thread, underlying, direction) → new call (a flip lands here). A seeded entry → only a
   * revision made after boot or Δp ≥ the re-emit delta. An emitted entry → only Δp ≥ the re-emit delta.
   */
  private changed(threadId: string, v: ThreadView, madeAt: Date): boolean {
    const prev = this.lastCall.get(this.legKey(threadId, v));
    if (!prev) return true;
    const moved = Math.abs(Number(v.probability) - prev.probability) >= NEWS_THREAD_WAKE_REEMIT_DELTA - EPS;
    if (prev.emitted) return moved;
    return moved || new Date(madeAt).getTime() > (this.bootAt ?? Infinity);
  }

  /** Drop all state of threads not in the open list for {@link NEWS_THREAD_WAKE_STATE_TTL_MS}. */
  private prune(now: number): void {
    for (const [id, at] of [...this.threadSeen]) {
      if (now - at < NEWS_THREAD_WAKE_STATE_TTL_MS) continue;
      this.threadSeen.delete(id);
      this.lastWake.delete(id);
      for (const k of [...this.lastCall.keys()]) if (k.startsWith(`${id}:`)) this.lastCall.delete(k);
    }
  }
}
