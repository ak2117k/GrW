import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { normaliseUnderlyingKey, underlyingFromSymbol } from '../../desk-manager/domain/packet-blocks';
import { NEWS_IMPACT_HIGH_EVENT, type NewsImpactHighEvent } from '../../news-impact/news-impact.ports';
import { parseOptionSymbol } from '../../trade-sentinel/overnight/overnight-evidence';
import type { Corroboration, NewsEngineMode, NewsKindState, NewsThreadRow, NewsThreadViewRow, ThreadView } from '../domain/news-engine.types';
import { NEWS_ENGINE_MODE } from '../news-engine.tokens';
import { NewsEngineRepository } from '../repositories/news-engine.repository';

/**
 * News engine → sentinel rejudge trigger (spec §7 "Sentinel / trade agents", plan Task 9).
 *
 * A thread view is a reason for the sentinel to LOOK NOW — never an exit — when all of:
 *  - its kind is promoted (`paper` or `live`; a `context` kind never wakes anything),
 *  - corroborated: an official source, or ≥ {@link NEWS_THREAD_WAKE_MIN_CORROBORATION} non-derivative sources,
 *  - probability ≥ {@link NEWS_THREAD_WAKE_MIN_PROBABILITY},
 *  - its horizon has not ended, and
 *  - it points against an open position's direction on the same underlying.
 *
 * It emits a {@link NEWS_IMPACT_HIGH_EVENT}-shaped event, so the existing NewsWakeService path does the rest
 * unchanged: the HighImpactNewsBook shows it to the news sensor as one fresh headline (`impact:news-thread:<id>:r<rev>`),
 * the per-tracker seen-set and the news-wake cooldown / observe mode apply, and the material-change rule counts it once.
 * At most one emit per thread per {@link NEWS_THREAD_WAKE_COOLDOWN_MS}.
 *
 * NEWS_ENGINE: off → nothing read or emitted; shadow → logs the wake it would make (no live effect: a sentinel wake can
 * lead to a real AI exit); on → emits.
 */

export const NEWS_THREAD_WAKE_MIN_PROBABILITY = 0.65;
export const NEWS_THREAD_WAKE_MIN_CORROBORATION = 2;
export const NEWS_THREAD_WAKE_COOLDOWN_MS = 30 * 60_000;
export const NEWS_THREAD_WAKE_CRON = '50 */5 * * * *';
export const NEWS_THREAD_WAKE_JOB = 'news-engine-sentinel-wake';
const PROMOTED: ReadonlySet<NewsKindState> = new Set<NewsKindState>(['paper', 'live']);
const DAY_MS = 24 * 3_600_000;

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

/**
 * Which way an open position wins: long CE / short PE / long future / long cash → UP; the reverse → DOWN.
 * `qty` is the broker's signed net quantity. Null when flat or the symbol has no readable underlying.
 */
export function exposureOf(symbol: string, qty: number): OpenExposure | null {
  if (!Number.isFinite(qty) || qty === 0) return null;
  const s = String(symbol ?? '').trim().toUpperCase();
  const opt = parseOptionSymbol(s);
  const raw = opt?.underlying ?? underlyingFromSymbol(s);
  const underlying = normaliseUnderlyingKey(raw);
  if (!underlying) return null;
  const long = qty > 0;
  const up = opt?.optionType === 'PE' ? !long : long;
  return { underlying, direction: up ? 'UP' : 'DOWN', symbol: s };
}

export interface WakeMatch {
  view: ThreadView;
  /** The open positions the view points against. */
  exposures: OpenExposure[];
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

/** The views[] entries of `row` that should wake the sentinel, with the positions each points against. */
export function wakeMatches(row: NewsThreadViewRow, kindState: NewsKindState, exposures: readonly OpenExposure[], now: Date): WakeMatch[] {
  if (!PROMOTED.has(kindState)) return [];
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

/** The sentinel event for one matching view entry. */
export function wakeEvent(thread: NewsThreadRow, row: NewsThreadViewRow, kindState: NewsKindState, m: WakeMatch, now: Date): NewsImpactHighEvent {
  const v = m.view;
  const u = normaliseUnderlyingKey(v.underlying) ?? v.underlying.toUpperCase();
  const targets = [u];
  for (const e of m.exposures) {
    const own = (parseOptionSymbol(e.symbol)?.underlying ?? underlyingFromSymbol(e.symbol) ?? '').toUpperCase();
    if (own && !targets.includes(own)) targets.push(own);
  }
  const n = row.corroboration.independent;
  return {
    clusterId: `news-thread:${thread.id}:r${row.revision}`,
    impactId: row.id,
    headline: thread.title,
    direction: v.direction === 'UP' ? 'BULL' : 'BEAR',
    magnitude: MAGNITUDE[v.moveBand] ?? 'MED',
    horizon: horizonOf(row.madeAt, v.horizonEnd),
    oneLine: `news thread ${thread.kind} (${kindState}): ${u} ${v.direction} p ${Number(v.probability).toFixed(2)}, ${n} independent source${n === 1 ? '' : 's'}, until ${v.horizonEnd} — against an open position`,
    targets,
    analysedAt: now.toISOString(),
  };
}

/** Open positions and holdings from trade_trackers (all users; the sentinel's own watch book narrows per tracker). */
@Injectable()
export class TrackerExposureReader implements OpenExposureReader {
  constructor(private readonly prisma: PrismaService) {}

  async openExposures(): Promise<OpenExposure[]> {
    const rows: Array<{ symbol: string; qty: number }> = await this.prisma.tradeTracker.findMany({
      where: { status: 'OPEN' },
      select: { symbol: true, qty: true },
    });
    return rows.map((r) => exposureOf(r.symbol, Number(r.qty))).filter((x): x is OpenExposure => x !== null);
  }
}

@Injectable()
export class NewsThreadWakeService {
  private readonly logger = new Logger(NewsThreadWakeService.name);
  private readonly lastWake = new Map<string, number>();
  private running = false;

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

  /** One pass over the open threads' latest views. Never throws. */
  async tick(now: Date): Promise<{ woke: number; observed: number }> {
    const res = { woke: 0, observed: 0 };
    if (this.mode === 'off') return res;
    try {
      const exposures = await this.positions.openExposures();
      if (exposures.length === 0) return res;
      const states = new Map<string, NewsKindState>();
      for (const thread of await this.repo.openThreads()) {
        if (now.getTime() - (this.lastWake.get(thread.id) ?? -Infinity) < NEWS_THREAD_WAKE_COOLDOWN_MS) continue;
        const row = await this.repo.latestView(thread.id);
        if (!row || row.views.length === 0) continue;
        let state = states.get(thread.kind);
        if (!state) {
          state = (await this.repo.kindStatus(thread.kind)).state;
          states.set(thread.kind, state);
        }
        const matches = wakeMatches(row, state, exposures, now);
        if (matches.length === 0) continue;
        this.lastWake.set(thread.id, now.getTime());
        for (const m of matches) {
          const evt = wakeEvent(thread, row, state, m, now);
          if (this.mode !== 'on') {
            this.logger.log(`[news-thread-wake] shadow: would wake the sentinel for ${evt.targets.join('/')} — ${evt.oneLine}`);
            res.observed++;
            continue;
          }
          this.events?.emit(NEWS_IMPACT_HIGH_EVENT, evt);
          res.woke++;
        }
      }
    } catch (err) {
      this.logger.warn(`[news-thread-wake] tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return res;
  }
}
