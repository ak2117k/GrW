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
 *  - Paper P&L = the window's NEWS_LEAD PAPER trades (strategy NEWS_LEAD, isPaperTrade — Task 7 brands only the
 *    `paper` path that way) net of fees. The live bar needs ≥ 5 closed paper trades and a positive sum.
 *    Live leads are real trades on the normal path (no NEWS_LEAD paper brand): they are not in paper P&L, so once a
 *    kind is live its paper trades stop and its live bar is re-checked on the calibration part only (n, Brier,
 *    buckets) — a live kind is never demoted just because it no longer has paper trades — PLUS a real-money check:
 *    its live news-lead trades since it went live (tagged news-lead-live + thread:<id> by the desk, P&L from the
 *    trade tracker minus estimated charges, newest 30) must not net ≤ 0 over ≥ 5 closed trades, else live → paper.
 *  - Open paper trades mean WAIT, never fail: while any window trade is open (and the calibration part holds) the
 *    kind neither promotes nor demotes, and the awaiting note / owner OK stay as they are.
 *  - Owner's OK: when the live bar is met the note becomes "awaiting owner OK since <t>; asked=no" at once; the
 *    Telegram question is sent and, when accepted, asked=yes (until then it is re-sent each tick, behind the
 *    ops-alert cooldown). approveLive accepts whenever the live bar holds at that moment (it returns the facts it
 *    checked), stamps the OK and the approver; an OK counts only after the kind entered paper and after the awaiting
 *    note (never without one). A real bar break clears the awaiting note and the OK; a demotion clears the OK.
 *    approveLive applies the same staleness as evaluate (a stale kind is never approved).
 *  - Staleness: a paper/live kind with no new live-made grade for 15 NSE trading days is demoted one step, and after
 *    such a demotion it needs ≥ 5 new grades before it may be promoted or asked about again.
 *  - Writes are compare-and-set (repo.casKindStatus on state + ownerOkAt + note), re-read and re-decided on a lost
 *    race; evaluate never writes ownerOkAt except to clear it on a demotion.
 */

export const PAPER_MIN_GRADED = 10;
export const LIVE_MIN_GRADED = 30;
export const ROLLING_WINDOW = 30;
export const BRIER_BAR = 0.25;
export const BUCKET_MIN_N = 5;
export const BUCKET_TOLERANCE = 0.1;
export const LIVE_MIN_CLOSED_TRADES = 5;
export const STALE_TRADING_DAYS = 15;
/** New grades needed after a staleness demotion before promoting / asking again. */
export const FRESH_AFTER_STALE = 5;
/** Grade rows read per evaluation (several underlyings per view; enough for 30 views). */
export const GRADES_READ = 300;
const CAS_ATTEMPTS = 3;

export const NEWS_PROMOTION_ALERT = 'NEWS_PROMOTION_ALERT';
export const NEWS_PROMOTION_CLOCK = 'NEWS_PROMOTION_CLOCK';
export type PromotionAlert = (key: string, text: string) => Promise<boolean>;

export const AWAITING_OWNER_OK = 'awaiting owner OK since';
export const STALE_NOTE = 'demoted: no new grade in';
const AWAITING_RE = /awaiting owner OK since (\S+?)(?:;|$)/;
const APPROVER_RE = /OK by (.+?) at (\S+?)(?:;|$)/;

export function awaitingSince(note: string | null): Date | null {
  const m = note ? AWAITING_RE.exec(note) : null;
  const t = m ? Date.parse(m[1]) : NaN;
  return Number.isFinite(t) ? new Date(t) : null;
}
export const askedOwner = (note: string | null): boolean => !!note && /asked=yes/.test(note);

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

/** The calibration part of the live bar: ≥ 30 views, Brier < 0.25, every big bucket calibrated. */
export const meetsLiveCalibration = (r: KindRecord): boolean => r.n >= LIVE_MIN_GRADED && meetsPaperBar(r) && bucketsCalibrated(r.buckets);

export type LiveBar = 'met' | 'wait' | 'broken';

/** The live bar for a paper kind: met; wait (calibration holds but paper trades are still open); broken. */
export function liveBarOf(r: KindRecord): LiveBar {
  if (!meetsLiveCalibration(r)) return 'broken';
  if (r.openTrades > 0) return 'wait';
  return r.closedTrades >= LIVE_MIN_CLOSED_TRADES && r.paperPnl > 0 ? 'met' : 'broken';
}

export const meetsLiveBar = (r: KindRecord): boolean => liveBarOf(r) === 'met';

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

export interface PromotionContext {
  /** No new live-made grade for STALE_TRADING_DAYS. */
  stale: boolean;
  /** Live-made grades written after status.since. */
  freshGrades: number;
  /** Live kinds: the real-money news-lead trades since the kind went live (rolling window, net of charges). */
  live?: { closed: number; open: number; net: number };
}

/** Real-money news-lead trades of a kind (live path, tagged news-lead-live + thread:<id>); net = pnl − charges. */
export interface LiveLeadTrade {
  id: string;
  netPnl: number | null;
  closed: boolean;
}
export interface LiveLeadSource {
  /** The kind's live news-lead trades opened at/after `since`, newest first, at most `limit`. */
  liveLeadTrades(kind: NewsKind, since: Date, limit: number): Promise<LiveLeadTrade[]>;
}
export const NEWS_LIVE_LEADS = 'NEWS_LIVE_LEADS';
export const LIVE_TRADES_WINDOW = 30;
export const LIVE_MIN_CLOSED_LIVE_TRADES = 5;

/** True after a staleness demotion until FRESH_AFTER_STALE new grades arrived. */
export const isBlockedByStale = (status: Pick<NewsKindStatusRow, 'note'>, ctx: Pick<PromotionContext, 'freshGrades'>): boolean =>
  (status.note ?? '').startsWith(STALE_NOTE) && ctx.freshGrades < FRESH_AFTER_STALE;

export interface PromotionDecision {
  state: NewsKindState;
  changed: boolean;
  /** Clear owner_ok_at (demotion only). */
  clearOwnerOk: boolean;
  note: string | null;
  /** Telegram line for a state change (sent after the write). */
  alert: { key: string; text: string } | null;
  /** The live-bar question to the owner (re-sent until accepted); `noteIfSent` marks it asked=yes. */
  ask: { key: string; text: string; noteIfSent: string } | null;
}

const fmt = (x: number | null) => (x === null ? 'n/a' : x.toFixed(3));
const describe = (r: KindRecord) =>
  `n=${r.n} views, Brier ${fmt(r.brier)}, buckets ${r.buckets.map((b) => `${Math.round(b.lo * 100)}-${Math.round(b.hi * 100)}%:${b.n}@${Math.round(b.hitRate * 100)}%(p ${Math.round((b.meanP ?? 0) * 100)}%)`).join(' ') || 'none'}, paper P&L ₹${r.paperPnl} (${r.closedTrades} closed, ${r.openTrades} open)`;

const askOf = (kind: NewsKind, since: Date, r: KindRecord, note: string): PromotionDecision['ask'] => ({
  key: `news-engine:kind:${kind}:paper->owner-ok:${since.getTime()}`,
  text: `News engine: kind "${kind}" clears the LIVE bar (${describe(r)}). Live needs your OK: POST /api/news-engine/kinds/${kind}/approve-live (owner login).`,
  noteIfSent: note.replace('asked=no', 'asked=yes'),
});

/** Pure: the next state of a kind given its stored status, its record and context. */
export function decidePromotion(status: NewsKindStatusRow, r: KindRecord, now: Date, ctx: PromotionContext = { stale: false, freshGrades: Infinity }): PromotionDecision {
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
  // After a staleness demotion the same old record may not promote / ask again.
  const blockedByStale = isBlockedByStale(status, ctx);
  const staleNote = `${STALE_NOTE} ${STALE_TRADING_DAYS} trading days`;

  if (status.state === 'context') {
    if (!ctx.stale && !blockedByStale && meetsPaperBar(r)) {
      return move('paper', 'promoted to paper', `News engine: kind "${kind}" promoted context → PAPER (${describe(r)}). Its news leads may now open paper trades (NEWS_ENGINE=on).`, false);
    }
    return stay(status.note);
  }

  if (status.state === 'paper') {
    if (ctx.stale) return move('context', staleNote, `News engine: kind "${kind}" DEMOTED paper → context (no new graded view in ${STALE_TRADING_DAYS} trading days).`, true);
    if (r.n >= PAPER_MIN_GRADED && !meetsPaperBar(r)) {
      return move('context', 'demoted: rolling record broke the paper bar', `News engine: kind "${kind}" DEMOTED paper → context (${describe(r)}; bar: ≥ ${PAPER_MIN_GRADED} views, Brier < ${BRIER_BAR}).`, true);
    }
    const bar = liveBarOf(r);
    const asked = awaitingSince(status.note);
    if (bar === 'wait') return stay(status.note); // open paper trades: wait, change nothing
    // A real break voids the question and the OK (an OK given for a record that no longer holds never carries over).
    if (bar === 'broken') return { ...stay(asked ? null : status.note), clearOwnerOk: status.ownerOkAt !== null };
    if (blockedByStale) return stay(status.note);
    const ok = status.ownerOkAt;
    if (asked && ok && ok.getTime() >= status.since.getTime() && ok.getTime() >= asked.getTime()) {
      const who = APPROVER_RE.exec(status.note ?? '');
      return move('live', `promoted to live (owner OK${who ? ` by ${who[1]} at ${who[2]}` : ''})`, `News engine: kind "${kind}" promoted paper → LIVE with the owner's OK (${describe(r)}).`, false);
    }
    const note = asked ? (status.note as string) : `${AWAITING_OWNER_OK} ${now.toISOString()}; asked=no`;
    return { ...stay(note), ask: askedOwner(note) ? null : askOf(kind, status.since, r, note) };
  }

  // live: re-checked on the calibration part only (live leads are real trades, not paper P&L).
  if (ctx.stale) return move('paper', staleNote, `News engine: kind "${kind}" DEMOTED live → paper (no new graded view in ${STALE_TRADING_DAYS} trading days). The owner's OK is cleared.`, true);
  if (!meetsLiveCalibration(r)) {
    return move('paper', 'demoted: rolling record broke the live bar', `News engine: kind "${kind}" DEMOTED live → paper (${describe(r)}). The owner's OK is cleared; a new one is needed after it re-qualifies.`, true);
  }
  // Real money: net P&L after charges over ≥ 5 closed live news-lead trades must stay positive.
  if (ctx.live && ctx.live.closed >= LIVE_MIN_CLOSED_LIVE_TRADES && ctx.live.net <= 0) {
    return move(
      'paper',
      `demoted: live P&L ₹${ctx.live.net} over ${ctx.live.closed} closed live trades`,
      `News engine: kind "${kind}" DEMOTED live → paper: live P&L ₹${ctx.live.net} after charges over ${ctx.live.closed} closed live news-lead trades (≤ 0). The owner's OK is cleared.`,
      true,
    );
  }
  return stay(status.note);
}

export interface EvaluateResult {
  kind: NewsKind;
  state: NewsKindState;
  changed: boolean;
  record: KindRecord;
}

export interface LiveBarFacts {
  state: NewsKindState;
  liveBar: LiveBar;
  record: KindRecord;
  stale: boolean;
  blockedByStale: boolean;
  freshGrades: number;
}

export type ApproveResult =
  | { approved: true; facts: LiveBarFacts; status: NewsKindStatusRow; result: EvaluateResult }
  | { approved: false; reason: 'not-paper' | 'live-bar-not-met' | 'stale' | 'busy'; facts: LiveBarFacts };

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
    @Optional() @Inject(NEWS_LIVE_LEADS) private readonly liveLeads?: LiveLeadSource,
  ) {
    this.alert = alert ?? ((key, text) => sendOpsAlert(key, text));
    this.clock = clock ?? liveSessionClock();
  }

  private async send(key: string, text: string): Promise<boolean> {
    return this.alert(key, text).catch(() => false);
  }

  private async record(kind: NewsKind): Promise<{ grades: NewsViewGradeRow[]; record: KindRecord }> {
    const grades = await this.repo.listGrades({ kind, backfilled: false, limit: GRADES_READ });
    return { grades, record: kindRecord(grades) };
  }

  /** Staleness exactly as evaluate and approveLive both see it. */
  private staleness(status: NewsKindStatusRow, grades: readonly NewsViewGradeRow[], record: KindRecord, now: Date): Pick<PromotionContext, 'stale' | 'freshGrades'> {
    const last = Math.max((record.newestGradedAt ?? status.since).getTime(), status.since.getTime());
    const stale = status.state !== 'context' && tradingDaysBetween(this.clock, new Date(last), now) > STALE_TRADING_DAYS;
    const freshGrades = grades.filter((g) => g.gradedAt.getTime() > status.since.getTime()).length;
    return { stale, freshGrades };
  }

  /** A live kind's real-money record since it went live; undefined when unknown (no source / read failed → no P&L demotion). */
  private async liveRecord(status: NewsKindStatusRow): Promise<PromotionContext['live']> {
    if (status.state !== 'live' || !this.liveLeads) return undefined;
    try {
      const trades = await this.liveLeads.liveLeadTrades(status.kind, status.since, LIVE_TRADES_WINDOW);
      const closed = trades.filter((t) => t.closed && t.netPnl !== null && Number.isFinite(t.netPnl));
      return { closed: closed.length, open: trades.length - closed.length, net: Math.round(closed.reduce((a, t) => a + (t.netPnl as number), 0) * 100) / 100 };
    } catch (err) {
      this.logger.warn(`[news-engine] kind ${status.kind}: live trades unreadable (${err instanceof Error ? err.message : String(err)}) — live P&L check skipped this tick`);
      return undefined;
    }
  }

  /** Re-reads the kind's live-made record and applies the bars (compare-and-set; re-decides on a lost race). */
  async evaluate(kind: NewsKind, now: Date = new Date()): Promise<EvaluateResult> {
    const { grades, record } = await this.record(kind);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const status = await this.repo.kindStatus(kind);
      if (!status.stored && record.n === 0) return { kind, state: status.state, changed: false, record };
      const d = decidePromotion(status, record, now, { ...this.staleness(status, grades, record, now), live: await this.liveRecord(status) });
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
        // asked=yes only when Telegram accepted; until then the next tick re-sends (behind the cooldown).
        await this.repo.casKindStatus(kind, written, { note: d.ask.noteIfSent }, now);
      }
      return { kind, state: d.state, changed: d.changed, record };
    }
    this.logger.warn(`[news-engine] kind ${kind}: status kept changing under evaluate (${CAS_ATTEMPTS} attempts); next tick retries`);
    const s = await this.repo.kindStatus(kind);
    return { kind, state: s.state, changed: false, record };
  }

  /**
   * The owner's OK for paper → live. Accepted whenever the kind is in `paper` and its live bar holds at this moment
   * (whether or not the Telegram question went out); returns the bar facts it checked either way. Stamps owner_ok_at
   * and the approver, then re-evaluates (promotes at once).
   */
  async approveLive(kind: NewsKind, now: Date = new Date(), by = 'owner'): Promise<ApproveResult> {
    const { grades, record } = await this.record(kind);
    const liveBar = liveBarOf(record);
    const factsOf = (status: NewsKindStatusRow): LiveBarFacts => {
      const st = this.staleness(status, grades, record, now);
      return { state: status.state, liveBar, record, stale: st.stale, blockedByStale: isBlockedByStale(status, st), freshGrades: st.freshGrades };
    };
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const status = await this.repo.kindStatus(kind);
      const facts = factsOf(status);
      if (status.state !== 'paper') return { approved: false, reason: 'not-paper', facts };
      if (facts.stale || facts.blockedByStale) return { approved: false, reason: 'stale', facts };
      if (liveBar !== 'met') return { approved: false, reason: 'live-bar-not-met', facts };
      const asked = awaitingSince(status.note) ? (status.note as string) : `${AWAITING_OWNER_OK} ${now.toISOString()}; asked=no`;
      const note = `${asked}; OK by ${String(by).replace(/[;\s]+/g, '_').slice(0, 80)} at ${now.toISOString()}`;
      const written = await this.repo.casKindStatus(kind, status, { ownerOkAt: now, note }, now);
      if (!written) continue;
      this.logger.log(`[news-engine] kind ${kind}: owner OK for live recorded (${by})`);
      const result = await this.evaluate(kind, now);
      return { approved: true, facts, status: await this.repo.kindStatus(kind), result };
    }
    return { approved: false, reason: 'busy', facts: factsOf(await this.repo.kindStatus(kind)) };
  }
}
