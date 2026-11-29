import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import type { SessionClock } from '../../market-hub/session-clock';
import { liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import type { CalibrationBucket, NewsKind, NewsKindState, NewsKindStatusPatch, NewsKindStatusRow, NewsViewGradeRow } from '../domain/news-engine.types';
import { NewsEngineRepository } from '../repositories/news-engine.repository';
import { calibration, primaryPerView } from './calibration';

/**
 * Promotion of a kind of news by its graded record (Task 6; plan Global Constraints, verbatim):
 *  - context → paper automatic at ≥ 10 graded live-made views with Brier < 0.25;
 *  - paper → live needs ≥ 30 graded views, every calibration bucket with ≥ 5 views within ±10 pts, positive paper
 *    P&L after costs, and the owner's OK (Telegram + the admin endpoint);
 *  - auto-demotion when the rolling 30 breaks the bar (live → paper, paper → context);
 *  - backfilled grades never count.
 *
 * As built:
 *  - The record is the rolling window of the newest 30 live-made VIEWS (one outcome per view: its primary underlying,
 *    largest |p − 0.5|). Note: the n = 10 paper bar is noisy — a Brier on 10 forecasts has a wide spread, so a kind
 *    can reach paper by luck; paper costs no money and the live bar (30 views + calibration + P&L) is the real gate.
 *  - "Within ±10 pts" = |bucket hit rate − the bucket's mean stated probability| ≤ 0.10.
 *  - Paper P&L = the window's NEWS_LEAD paper trades net of fees; live needs ≥ 5 closed trades, none still open,
 *    and a positive sum.
 *  - Owner's OK: the live-bar message is sent first and, only when Telegram accepted it, the note records
 *    "awaiting owner OK since <t>". An OK counts only if given after that time (and after the kind entered paper);
 *    approveLive stores who approved. A demotion clears the OK.
 *  - Staleness: a paper/live kind with no new live-made grade for 15 NSE trading days is demoted one step.
 *  - Writes are compare-and-set (repo.casKindStatus on state + ownerOkAt + note), re-read and re-decided on a lost
 *    race, so evaluate and approveLive can never overwrite each other; evaluate never writes ownerOkAt except to
 *    clear it on a demotion.
 */

export const PAPER_MIN_GRADED = 10;
export const LIVE_MIN_GRADED = 30;
export const ROLLING_WINDOW = 30;
export const BRIER_BAR = 0.25;
export const BUCKET_MIN_N = 5;
export const BUCKET_TOLERANCE = 0.1;
export const LIVE_MIN_CLOSED_TRADES = 5;
export const STALE_TRADING_DAYS = 15;
/** Grade rows read per evaluation (several underlyings per view; enough for 30 views). */
export const GRADES_READ = 300;
const CAS_ATTEMPTS = 3;

export const NEWS_PROMOTION_ALERT = 'NEWS_PROMOTION_ALERT';
export const NEWS_PROMOTION_CLOCK = 'NEWS_PROMOTION_CLOCK';
export type PromotionAlert = (key: string, text: string) => Promise<boolean>;

export const AWAITING_OWNER_OK = 'awaiting owner OK since';
const AWAITING_RE = /awaiting owner OK since (\S+?)(?:;|$)/;
const APPROVER_RE = /OK by (.+?) at (\S+?)(?:;|$)/;

export function awaitingSince(note: string | null): Date | null {
  const m = note ? AWAITING_RE.exec(note) : null;
  const t = m ? Date.parse(m[1]) : NaN;
  return Number.isFinite(t) ? new Date(t) : null;
}

/** "1,2,3" → ['1','2','3'] (paper_trade_id holds every attributed trade id, comma-joined). */
export const tradeIds = (s: string | null): string[] => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []);

export interface KindRecord {
  /** Live-made views counted (≤ ROLLING_WINDOW). */
  n: number;
  brier: number | null;
  buckets: CalibrationBucket[];
  paperPnl: number;
  closedTrades: number;
  openTrades: number;
  newestGradedAt: Date | null;
}

export function kindRecord(gradesNewestFirst: readonly NewsViewGradeRow[]): KindRecord {
  const live = gradesNewestFirst.filter((g) => !g.backfilled);
  const views = primaryPerView(live).slice(0, ROLLING_WINDOW);
  const inWindow = new Set(views.map((g) => g.viewId));
  const cal = calibration(views);
  let pnl = 0;
  let closedTrades = 0;
  let openTrades = 0;
  for (const g of live) {
    if (!inWindow.has(g.viewId)) continue;
    const ids = tradeIds(g.paperTradeId);
    if (g.tradePnl !== null && Number.isFinite(g.tradePnl)) {
      pnl += g.tradePnl;
      closedTrades += Math.max(ids.length, 1);
    } else if (ids.length) {
      openTrades += ids.length;
    }
  }
  const newest = live.reduce<Date | null>((a, g) => (!a || g.gradedAt.getTime() > a.getTime() ? g.gradedAt : a), null);
  return { n: cal.n, brier: cal.brier, buckets: cal.buckets, paperPnl: Math.round(pnl * 100) / 100, closedTrades, openTrades, newestGradedAt: newest };
}

export const meetsPaperBar = (r: KindRecord): boolean => r.n >= PAPER_MIN_GRADED && r.brier !== null && r.brier < BRIER_BAR;

/** Every bucket with ≥ BUCKET_MIN_N views lies within ±10 pts of its mean stated probability; at least one such bucket. */
export function bucketsCalibrated(buckets: readonly CalibrationBucket[]): boolean {
  const big = buckets.filter((b) => b.n >= BUCKET_MIN_N);
  return big.length > 0 && big.every((b) => Math.abs(b.hitRate - (b.meanP ?? (b.lo + b.hi) / 2)) <= BUCKET_TOLERANCE + 1e-9);
}

export const meetsLiveBar = (r: KindRecord): boolean =>
  r.n >= LIVE_MIN_GRADED &&
  meetsPaperBar(r) &&
  bucketsCalibrated(r.buckets) &&
  r.closedTrades >= LIVE_MIN_CLOSED_TRADES &&
  r.openTrades === 0 &&
  r.paperPnl > 0;

/** NSE trading days after `from`'s IST date up to and including `to`'s (capped at 60 calendar days). */
export function tradingDaysBetween(clock: Pick<SessionClock, 'isTradingDay'>, from: Date, to: Date): number {
  const IST = 5.5 * 3_600_000;
  const day = (t: number) => Math.floor((t + IST) / 86_400_000);
  let n = 0;
  for (let d = day(from.getTime()) + 1; d <= day(to.getTime()) && d - day(from.getTime()) <= 60; d++) {
    if (clock.isTradingDay('NSE', new Date(d * 86_400_000 - IST + 12 * 3_600_000))) n++;
  }
  return n;
}

export interface PromotionDecision {
  state: NewsKindState;
  changed: boolean;
  /** Clear owner_ok_at (demotion only). */
  clearOwnerOk: boolean;
  note: string | null;
  /** Telegram line for a state change (sent after the write). */
  alert: { key: string; text: string } | null;
  /** The live-bar question to the owner; `noteIfSent` is written only when Telegram accepted it. */
  ask: { key: string; text: string; noteIfSent: string } | null;
}

const fmt = (x: number | null) => (x === null ? 'n/a' : x.toFixed(3));
const describe = (r: KindRecord) =>
  `n=${r.n} views, Brier ${fmt(r.brier)}, buckets ${r.buckets.map((b) => `${Math.round(b.lo * 100)}-${Math.round(b.hi * 100)}%:${b.n}@${Math.round(b.hitRate * 100)}%(p ${Math.round((b.meanP ?? 0) * 100)}%)`).join(' ') || 'none'}, paper P&L ₹${r.paperPnl} (${r.closedTrades} closed, ${r.openTrades} open)`;

/** Pure: the next state of a kind given its stored status, its record, and whether the record is stale. */
export function decidePromotion(status: NewsKindStatusRow, r: KindRecord, now: Date, stale = false): PromotionDecision {
  const kind = status.kind;
  const base = { changed: false, clearOwnerOk: false, alert: null, ask: null };
  const stay = (note: string | null): PromotionDecision => ({ ...base, state: status.state, note });
  const move = (to: NewsKindState, note: string, text: string, demotion: boolean): PromotionDecision => ({
    ...base,
    state: to,
    changed: true,
    clearOwnerOk: demotion,
    note,
    alert: { key: `news-engine:kind:${kind}:${status.state}->${to}:${now.getTime()}`, text },
  });

  if (status.state === 'context') {
    if (!stale && meetsPaperBar(r)) {
      return move('paper', 'promoted to paper', `News engine: kind "${kind}" promoted context → PAPER (${describe(r)}). Its news leads may now open paper trades (NEWS_ENGINE=on).`, false);
    }
    return stay(status.note);
  }

  if (status.state === 'paper') {
    if (stale) return move('context', `demoted: no new grade in ${STALE_TRADING_DAYS} trading days`, `News engine: kind "${kind}" DEMOTED paper → context (no new graded view in ${STALE_TRADING_DAYS} trading days).`, true);
    if (r.n >= PAPER_MIN_GRADED && !meetsPaperBar(r)) {
      return move('context', 'demoted: rolling record broke the paper bar', `News engine: kind "${kind}" DEMOTED paper → context (${describe(r)}; bar: ≥ ${PAPER_MIN_GRADED} views, Brier < ${BRIER_BAR}).`, true);
    }
    const asked = awaitingSince(status.note);
    if (meetsLiveBar(r)) {
      const ok = status.ownerOkAt;
      if (asked && ok && ok.getTime() >= asked.getTime() && ok.getTime() >= status.since.getTime()) {
        const who = APPROVER_RE.exec(status.note ?? '');
        const d = move('live', `promoted to live (owner OK${who ? ` by ${who[1]} at ${who[2]}` : ''})`, `News engine: kind "${kind}" promoted paper → LIVE with the owner's OK (${describe(r)}).`, false);
        return d;
      }
      if (asked) return stay(status.note);
      return {
        ...stay(status.note),
        ask: {
          key: `news-engine:kind:${kind}:paper->owner-ok:${status.since.getTime()}`,
          text: `News engine: kind "${kind}" clears the LIVE bar (${describe(r)}). Live needs your OK: POST /api/news-engine/kinds/${kind}/approve-live (owner login).`,
          noteIfSent: `${AWAITING_OWNER_OK} ${now.toISOString()}`,
        },
      };
    }
    // The bar slipped before an OK: the question is void (a new one is asked if it re-qualifies).
    return stay(asked ? null : status.note);
  }

  // live
  if (stale) return move('paper', `demoted: no new grade in ${STALE_TRADING_DAYS} trading days`, `News engine: kind "${kind}" DEMOTED live → paper (no new graded view in ${STALE_TRADING_DAYS} trading days). The owner's OK is cleared.`, true);
  if (!meetsLiveBar(r)) {
    return move('paper', 'demoted: rolling record broke the live bar', `News engine: kind "${kind}" DEMOTED live → paper (${describe(r)}). The owner's OK is cleared; a new one is needed after it re-qualifies.`, true);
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
  private readonly clock: Pick<SessionClock, 'isTradingDay'>;

  constructor(
    private readonly repo: NewsEngineRepository,
    @Optional() @Inject(NEWS_PROMOTION_ALERT) alert?: PromotionAlert,
    @Optional() @Inject(NEWS_PROMOTION_CLOCK) clock?: Pick<SessionClock, 'isTradingDay'>,
  ) {
    this.alert = alert ?? ((key, text) => sendOpsAlert(key, text));
    this.clock = clock ?? liveSessionClock();
  }

  private async send(key: string, text: string): Promise<boolean> {
    return this.alert(key, text).catch(() => false);
  }

  /** Re-reads the kind's live-made record and applies the bars (compare-and-set; re-decides on a lost race). */
  async evaluate(kind: NewsKind, now: Date = new Date()): Promise<EvaluateResult> {
    const grades = await this.repo.listGrades({ kind, backfilled: false, limit: GRADES_READ });
    const record = kindRecord(grades);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const status = await this.repo.kindStatus(kind);
      if (!status.stored && record.n === 0) return { kind, state: status.state, changed: false, record };
      const last = record.newestGradedAt ?? status.since;
      const stale = status.state !== 'context' && tradingDaysBetween(this.clock, new Date(Math.max(last.getTime(), status.since.getTime())), now) > STALE_TRADING_DAYS;
      const d = decidePromotion(status, record, now, stale);
      const patch: NewsKindStatusPatch = {
        state: d.changed ? d.state : undefined,
        since: d.changed ? now : undefined,
        ownerOkAt: d.clearOwnerOk ? null : undefined,
        graded: record.n,
        brier: record.brier,
        buckets: record.buckets,
        paperPnl: record.paperPnl,
        note: d.note,
      };
      const written = await this.repo.casKindStatus(kind, status, patch, now);
      if (!written) continue; // someone (approveLive / another tick) wrote first: re-read and decide again
      if (d.changed) {
        this.logger.log(`[news-engine] kind ${kind}: ${status.state} → ${d.state} (${d.note})`);
        if (d.alert) await this.send(d.alert.key, d.alert.text);
      }
      if (d.ask && (await this.send(d.ask.key, d.ask.text))) {
        // Recorded only when Telegram accepted the question; a lost race here just re-asks after the cooldown.
        await this.repo.casKindStatus(kind, written, { note: d.ask.noteIfSent }, now);
      }
      return { kind, state: d.state, changed: d.changed, record };
    }
    this.logger.warn(`[news-engine] kind ${kind}: status kept changing under evaluate (${CAS_ATTEMPTS} attempts); next tick retries`);
    const s = await this.repo.kindStatus(kind);
    return { kind, state: s.state, changed: false, record };
  }

  /**
   * The owner's OK for paper → live: only for a kind in `paper` whose live-bar question went out (awaiting note).
   * Stamps owner_ok_at and the approver into the note, then re-evaluates (promotes at once when the bar still holds).
   * Returns null when the kind is not awaiting an OK (the controller answers 409).
   */
  async approveLive(kind: NewsKind, now: Date = new Date(), by = 'owner'): Promise<{ status: NewsKindStatusRow; result: EvaluateResult } | null> {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const status = await this.repo.kindStatus(kind);
      if (status.state !== 'paper' || !awaitingSince(status.note)) return null;
      const note = `${status.note}; OK by ${String(by).replace(/[;\s]+/g, '_').slice(0, 80)} at ${now.toISOString()}`;
      const written = await this.repo.casKindStatus(kind, status, { ownerOkAt: now, note }, now);
      if (!written) continue;
      this.logger.log(`[news-engine] kind ${kind}: owner OK for live recorded (${by})`);
      const result = await this.evaluate(kind, now);
      return { status: await this.repo.kindStatus(kind), result };
    }
    return null;
  }
}
