import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import type { CalibrationBucket, NewsKind, NewsKindState, NewsKindStatusRow, NewsViewGradeRow } from '../domain/news-engine.types';
import { NewsEngineRepository } from '../repositories/news-engine.repository';
import { calibration } from './calibration';

/**
 * Promotion of a kind of news by its graded record (Task 6; plan Global Constraints, verbatim):
 *  - context → paper automatic at ≥ 10 graded live-made views with Brier < 0.25;
 *  - paper → live needs ≥ 30 graded views, every calibration bucket with ≥ 5 views within ±10 pts, positive paper
 *    P&L after costs, and the owner's OK (Telegram + the admin endpoint);
 *  - auto-demotion when the rolling 30 breaks the bar (live → paper, paper → context);
 *  - backfilled grades never count.
 *
 * The record evaluated is the rolling window: the newest 30 live-made grades of the kind (every grade row is one
 * underlying of one view). "Within ±10 pts" = |bucket hit rate − bucket midpoint| ≤ 0.10. Paper P&L = the sum of the
 * window's trade P&L (net of fees) where a NEWS_LEAD paper trade was graded; no graded trade → not positive.
 * The owner's OK counts only when given after the kind entered `paper` (a demotion clears it).
 */

export const PAPER_MIN_GRADED = 10;
export const LIVE_MIN_GRADED = 30;
export const ROLLING_WINDOW = 30;
export const BRIER_BAR = 0.25;
export const BUCKET_MIN_N = 5;
export const BUCKET_TOLERANCE = 0.1;

export const NEWS_PROMOTION_ALERT = 'NEWS_PROMOTION_ALERT';
export type PromotionAlert = (key: string, text: string) => Promise<boolean>;

export const AWAITING_OWNER_OK = 'live bar met: awaiting owner OK';

export interface KindRecord {
  /** Live-made grades counted (window size, ≤ ROLLING_WINDOW). */
  n: number;
  brier: number | null;
  buckets: CalibrationBucket[];
  paperPnl: number;
  /** Window grades that carry a trade P&L. */
  trades: number;
}

export function kindRecord(liveGradesNewestFirst: readonly NewsViewGradeRow[]): KindRecord {
  const window = liveGradesNewestFirst.filter((g) => !g.backfilled).slice(0, ROLLING_WINDOW);
  const cal = calibration(window);
  const withPnl = window.filter((g) => g.tradePnl !== null && Number.isFinite(g.tradePnl));
  const paperPnl = Math.round(withPnl.reduce((a, g) => a + (g.tradePnl as number), 0) * 100) / 100;
  return { n: cal.n, brier: cal.brier, buckets: cal.buckets, paperPnl, trades: withPnl.length };
}

export const meetsPaperBar = (r: KindRecord): boolean => r.n >= PAPER_MIN_GRADED && r.brier !== null && r.brier < BRIER_BAR;

/** Every bucket with ≥ BUCKET_MIN_N views lies within ±10 pts of its midpoint; at least one such bucket. */
export function bucketsCalibrated(buckets: readonly CalibrationBucket[]): boolean {
  const big = buckets.filter((b) => b.n >= BUCKET_MIN_N);
  return big.length > 0 && big.every((b) => Math.abs(b.hitRate - (b.lo + b.hi) / 2) <= BUCKET_TOLERANCE + 1e-9);
}

export const meetsLiveBar = (r: KindRecord): boolean =>
  r.n >= LIVE_MIN_GRADED && meetsPaperBar(r) && bucketsCalibrated(r.buckets) && r.trades > 0 && r.paperPnl > 0;

export interface PromotionDecision {
  state: NewsKindState;
  /** New since when the state changes. */
  changed: boolean;
  ownerOkAt: Date | null;
  note: string | null;
  /** What to tell the owner (null = nothing new). */
  alert: { key: string; text: string } | null;
}

const pct = (x: number | null) => (x === null ? 'n/a' : x.toFixed(3));
const describe = (r: KindRecord) =>
  `n=${r.n}, Brier ${pct(r.brier)}, buckets ${r.buckets.map((b) => `${Math.round(b.lo * 100)}-${Math.round(b.hi * 100)}%:${b.n}@${Math.round(b.hitRate * 100)}%`).join(' ') || 'none'}, paper P&L ₹${r.paperPnl} (${r.trades} trades)`;

/** Pure: the next state of a kind given its stored status and current record. */
export function decidePromotion(status: NewsKindStatusRow, r: KindRecord): PromotionDecision {
  const kind = status.kind;
  const stay = (note: string | null, alert: PromotionDecision['alert'] = null): PromotionDecision => ({
    state: status.state,
    changed: false,
    ownerOkAt: status.ownerOkAt,
    note,
    alert,
  });
  const move = (state: NewsKindState, note: string, text: string): PromotionDecision => ({
    state,
    changed: true,
    ownerOkAt: null,
    note,
    alert: { key: `news-engine:kind:${kind}:${state}`, text },
  });

  if (status.state === 'context') {
    if (meetsPaperBar(r)) {
      return move('paper', 'promoted to paper', `News engine: kind "${kind}" promoted context → PAPER (${describe(r)}). Its news leads may now open paper trades (NEWS_ENGINE=on).`);
    }
    return stay(null);
  }

  if (status.state === 'paper') {
    if (r.n >= PAPER_MIN_GRADED && !meetsPaperBar(r)) {
      return move('context', 'demoted: rolling record broke the paper bar', `News engine: kind "${kind}" DEMOTED paper → context (${describe(r)}; bar: ≥ ${PAPER_MIN_GRADED} graded, Brier < ${BRIER_BAR}).`);
    }
    if (meetsLiveBar(r)) {
      const ok = status.ownerOkAt !== null && status.ownerOkAt.getTime() >= status.since.getTime();
      if (ok) {
        return { ...move('live', 'promoted to live (owner OK)', `News engine: kind "${kind}" promoted paper → LIVE with the owner's OK (${describe(r)}).`), ownerOkAt: status.ownerOkAt };
      }
      // Ask once: the note records that the question went out; a repeat evaluate stays quiet.
      if (status.note === AWAITING_OWNER_OK) return stay(AWAITING_OWNER_OK);
      return stay(AWAITING_OWNER_OK, {
        key: `news-engine:kind:${kind}:owner-ok`,
        text: `News engine: kind "${kind}" clears the LIVE bar (${describe(r)}). Live needs your OK: POST /api/news-engine/kinds/${kind}/approve-live (owner login).`,
      });
    }
    return stay(status.note === AWAITING_OWNER_OK ? null : status.note);
  }

  // live
  if (!meetsLiveBar(r)) {
    return move('paper', 'demoted: rolling record broke the live bar', `News engine: kind "${kind}" DEMOTED live → paper (${describe(r)}). The owner's OK is cleared; a new one is needed after it re-qualifies.`);
  }
  return stay(status.note);
}

export interface EvaluateResult {
  kind: NewsKind;
  state: NewsKindState;
  changed: boolean;
  record: KindRecord;
}

/** Per-kind promotion bookkeeping on news_kind_status. Token NEWS_KIND_STATUS. */
@Injectable()
export class PromotionService {
  private readonly logger = new Logger(PromotionService.name);
  private readonly alert: PromotionAlert;

  constructor(
    private readonly repo: NewsEngineRepository,
    @Optional() @Inject(NEWS_PROMOTION_ALERT) alert?: PromotionAlert,
  ) {
    this.alert = alert ?? ((key, text) => sendOpsAlert(key, text));
  }

  /** Re-reads the kind's live-made record and applies the bars. Never throws on the alert. */
  async evaluate(kind: NewsKind, now: Date = new Date()): Promise<EvaluateResult> {
    const status = await this.repo.kindStatus(kind);
    const grades = await this.repo.listGrades({ kind, backfilled: false, limit: ROLLING_WINDOW });
    const record = kindRecord(grades);
    if (!status.stored && record.n === 0) return { kind, state: status.state, changed: false, record };
    const d = decidePromotion(status, record);
    await this.repo.upsertKindStatus(
      kind,
      {
        state: d.state,
        since: d.changed ? now : undefined,
        ownerOkAt: d.ownerOkAt,
        graded: record.n,
        brier: record.brier,
        buckets: record.buckets,
        paperPnl: record.paperPnl,
        note: d.note,
      },
      now,
    );
    if (d.changed) this.logger.log(`[news-engine] kind ${kind}: ${status.state} → ${d.state} (${d.note})`);
    if (d.alert) await this.alert(d.alert.key, d.alert.text).catch(() => false);
    return { kind, state: d.state, changed: d.changed, record };
  }

  /**
   * The owner's OK for paper → live: stamps owner_ok_at, then re-evaluates (promotes at once when the bar is met).
   * Only a kind in `paper` can be approved; anything else returns null (the controller answers 409).
   */
  async approveLive(kind: NewsKind, now: Date = new Date(), by = 'owner'): Promise<{ status: NewsKindStatusRow; result: EvaluateResult } | null> {
    const status = await this.repo.kindStatus(kind);
    if (status.state !== 'paper') return null;
    await this.repo.upsertKindStatus(kind, { ownerOkAt: now }, now);
    this.logger.log(`[news-engine] kind ${kind}: owner OK for live recorded (${by})`);
    const result = await this.evaluate(kind, now);
    return { status: await this.repo.kindStatus(kind), result };
  }
}
