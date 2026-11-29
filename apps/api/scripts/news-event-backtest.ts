/**
 * Backtest of the event-risk rule "skip new entries 1 trading day before a high-impact event for the affected
 * underlyings" (news engine Task 8; owner 2026-11-29: the rule may act only after a backtest and the shadow record
 * both show that skipping helped). How to run: docs/reviews/news-event-backtest-README.md.
 *
 *   1. npx tsx apps/api/scripts/news-event-backtest.ts --print-sql [--since 2026-09-01] > q.sql
 *   2. run q.sql READ-ONLY on prod (psql -At; SELECT only) → data.json
 *   3. npx tsx apps/api/scripts/news-event-backtest.ts --data data.json --out docs/reviews/<date>-news-event-backtest.md [--headline "…"]
 *
 * Compares entries inside the window vs outside it, for the same underlyings, from the date the stored calendar
 * covers each underlying (the window start of the first stored row of every event family that moves it):
 *   - the app's own decisions: signal_decisions TAKE (live orders → trade_trackers P&L) and PAPER (unfunded TAKE →
 *     trades P&L), desk_manager_decisions OPEN, other closed paper trades. Realised P&L as stored (gross), and NET of
 *     the app's own charge model (trade-sentinel/charges estimateCharges, segment from the tradingsymbol, MCX value
 *     factor from @td/shared contractValueFactor).
 *   - a mechanical baseline on the underlying's own 15m bars (from candles_1m, session only, MCX to 23:55 in the
 *     US-winter late close), per exchange: BASELINE_PARAMS (frozen). R units, no costs. 15m is the smallest unit.
 * Each comparison is also cut by underlying (stratified), energy (CRUDEOIL / NATURALGAS), exposure (held through the
 * event vs exited before it) and event timing (NSE hours / evening–overnight / all-day).
 * Stats: n, mean with t 95% CI, median, win rate with Wilson 95% CI, inside − outside Welch CI and a clustered
 * bootstrap CI (inside clustered by event window, outside by IST day). Verdict only with ≥ 20 closed entries per side
 * and ≥ 5 distinct in-window clusters.
 */
import { readFileSync, writeFileSync } from 'fs';
import { contractValueFactor } from '../../../packages/shared/src/utils/contract-value';
import { eventAffects, eventRiskWindow, exchangeOf, familyOf, holidayCoverage, inEventRiskWindow, type EventRiskHit, type RiskEvent } from '../src/modules/news-engine/event-risk/event-risk';
import { estimateCharges, segmentFor } from '../src/modules/trade-sentinel/charges';

// ─── Data ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Bar {
  u: string;
  /** Bar open, UTC ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** What the charge model needs for one closed trade. qty is the absolute unit count. */
export interface CostInput {
  symbol: string;
  exchange: string;
  entryPrice: number;
  exitPrice: number;
  qty: number;
  side: 'LONG' | 'SHORT';
}

export interface AppEntry {
  id: string;
  underlying: string;
  at: Date;
  exitAt: Date | null;
  /** Realised gross P&L, ₹ (null = not closed / never a trade). */
  pnl: number | null;
  closed: boolean;
  cost: CostInput | null;
}
export interface SignalEntry extends AppEntry {
  decision: string;
  mode: string;
}
export interface DeskEntry extends AppEntry {
  status: string;
}
export interface PaperEntry extends AppEntry {
  strategy: string;
}

export interface BacktestData {
  generatedAt: Date;
  since: string;
  events: RiskEvent[];
  signals: SignalEntry[];
  desk: DeskEntry[];
  paper: PaperEntry[];
  bars: Bar[];
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const ymdUtc = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** n-th Sunday of a month (UTC date math on calendar dates). */
function nthSunday(year: number, month0: number, n: number): number {
  const first = Date.UTC(year, month0, 1);
  const dow = new Date(first).getUTCDay();
  return first + (((7 - dow) % 7) + (n - 1) * 7) * DAY_MS;
}

/**
 * MCX US-winter late close (23:55 instead of 23:30): from the Monday after US DST ends (first Sunday of November) to
 * the Friday before it starts again (second Sunday of March).
 */
export function usWinterRanges(fromYear: number, toYear: number): Array<{ from: string; to: string }> {
  const out: Array<{ from: string; to: string }> = [];
  for (let y = fromYear; y <= toYear; y++) {
    out.push({ from: ymdUtc(nthSunday(y, 10, 1) + DAY_MS), to: ymdUtc(nthSunday(y + 1, 2, 2) - 2 * DAY_MS) });
  }
  return out;
}

/** The single read-only query: one JSON document on stdout (psql -At). */
export function buildExportSql(since: string): string {
  if (!YMD.test(since)) throw new Error(`--since must be YYYY-MM-DD, got ${since}`);
  const s = `'${since}'::timestamptz`;
  const z = (col: string) => `to_char(${col}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  const y = Number(since.slice(0, 4));
  const late = usWinterRanges(y - 1, y + 2).map((r) => `d BETWEEN '${r.from}' AND '${r.to}'`).join(' OR ');
  const signedQty = (q: string, side: string) => `CASE WHEN ${side} = 'SELL' THEN -${q} ELSE ${q} END`;
  return `-- news-event-backtest export (READ-ONLY: SELECT only). since ${since}
WITH ev AS (
  SELECT id, kind, scope, key, title, "startsAt", "allDay", impact FROM market_events
   WHERE impact = 'high' AND "startsAt" < now() + interval '10 days'
), tok AS (
  SELECT 'NSE'::text AS ex, '99926000'::text AS token, 'NIFTY'::text AS u
  UNION ALL SELECT 'NSE', '99926009', 'BANKNIFTY'
  UNION ALL SELECT 'BSE', '99919000', 'SENSEX'
  UNION ALL SELECT DISTINCT i.exchange, i.token, i.name FROM instruments i
   WHERE i.exchange = 'MCX' AND i.symbol LIKE '%FUT' AND i.name IN ('CRUDEOIL', 'GOLD', 'SILVER', 'NATURALGAS')
  UNION ALL SELECT DISTINCT i.exchange, i.token, e.key FROM instruments i JOIN ev e ON e.scope = 'company' AND i.symbol = e.key || '-EQ'
   WHERE i.exchange = 'NSE'
), m AS (
  SELECT t.u, t.ex, c.token, c.ts, c.open, c.high, c.low, c.close,
         (c.ts AT TIME ZONE 'Asia/Kolkata')::date AS d, (c.ts AT TIME ZONE 'Asia/Kolkata')::time AS tm
    FROM candles_1m c JOIN tok t ON t.ex = c.exchange AND t.token = c.token
   WHERE c.ts >= ${s}
), ms AS (
  SELECT * FROM m
   WHERE (ex = 'MCX' AND tm >= '09:00' AND (tm < '23:30' OR (tm < '23:55' AND (${late}))))
      OR (ex <> 'MCX' AND tm >= '09:15' AND tm < '15:30')
), pick AS (
  SELECT DISTINCT ON (u, d) u, d, token FROM (SELECT u, d, token, count(*) AS n FROM ms GROUP BY 1, 2, 3) x ORDER BY u, d, n DESC
), b AS (
  SELECT ms.u, floor(extract(epoch FROM ms.ts) / 900) * 900000 AS bt,
         (array_agg(ms.open ORDER BY ms.ts))[1] AS o, max(ms.high) AS h, min(ms.low) AS l,
         (array_agg(ms.close ORDER BY ms.ts DESC))[1] AS c, count(*) AS n
    FROM ms JOIN pick p ON p.u = ms.u AND p.d = ms.d AND p.token = ms.token
   GROUP BY 1, 2
)
SELECT json_build_object(
  'generatedAt', ${z('now()')},
  'since', '${since}',
  'events', (SELECT json_agg(json_build_object('id', id, 'kind', kind, 'scope', scope, 'key', key, 'title', title,
      'startsAt', ${z('"startsAt"')}, 'allDay', "allDay", 'impact', impact) ORDER BY "startsAt") FROM ev),
  'signals', (SELECT json_agg(json_build_object('id', sd.id, 'decision', sd.decision, 'mode', sd.mode, 'underlying', sd.underlying,
      'at', ${z('sd.decided_at')},
      'exitAt', CASE WHEN sd.decision = 'TAKE' THEN ${z('tt."exitTime"')} ELSE ${z('t."exitTime"')} END,
      'pnl', CASE WHEN sd.decision = 'TAKE' THEN tt.pnl ELSE t.pnl END,
      'closed', CASE WHEN sd.decision = 'TAKE' THEN tt.status = 'CLOSED' ELSE t.status = 'CLOSED' END,
      'symbol', CASE WHEN sd.decision = 'TAKE' THEN tt.symbol ELSE ti.symbol END,
      'exchange', CASE WHEN sd.decision = 'TAKE' THEN tt.exchange ELSE ti.exchange END,
      'entryPrice', CASE WHEN sd.decision = 'TAKE' THEN tt."entryPrice" ELSE t."entryPrice" END,
      'exitPrice', CASE WHEN sd.decision = 'TAKE' THEN tt."exitPrice" ELSE t."exitPrice" END,
      'qty', CASE WHEN sd.decision = 'TAKE' THEN tt.qty ELSE ${signedQty('t.quantity', 't.side')} END) ORDER BY sd.decided_at)
    FROM signal_decisions sd
    LEFT JOIN signal_orders so ON so.decision_id = sd.id
    LEFT JOIN trade_trackers tt ON tt.id = so.tracker_id AND tt.status = 'CLOSED'
    LEFT JOIN trades t ON t.id = sd.plan->'paper'->>'tradeId' AND t.status = 'CLOSED'
    LEFT JOIN instruments ti ON ti.id = t."instrumentId"
   WHERE sd.decision IN ('TAKE', 'PAPER') AND sd.underlying IS NOT NULL AND sd.decided_at >= ${s}),
  'desk', (SELECT json_agg(json_build_object('id', d.id, 'underlying', COALESCE(d.underlying, d.payload->>'underlying'), 'status', d.status,
      'at', ${z('d.created_at')}, 'exitAt', COALESCE(${z('t."exitTime"')}, ${z('tt."exitTime"')}),
      'pnl', COALESCE(t.pnl, tt.pnl), 'closed', COALESCE(t.status = 'CLOSED', false) OR COALESCE(tt.status = 'CLOSED', false),
      'symbol', COALESCE(ti.symbol, tt.symbol), 'exchange', COALESCE(ti.exchange, tt.exchange),
      'entryPrice', COALESCE(t."entryPrice", tt."entryPrice"), 'exitPrice', COALESCE(t."exitPrice", tt."exitPrice"),
      'qty', COALESCE(${signedQty('t.quantity', 't.side')}, tt.qty)) ORDER BY d.created_at)
    FROM desk_manager_decisions d
    LEFT JOIN trades t ON t.id = d.trade_id
    LEFT JOIN instruments ti ON ti.id = t."instrumentId"
    LEFT JOIN signal_orders so ON so.id = d.order_row_id
    LEFT JOIN trade_trackers tt ON tt.id = so.tracker_id
   WHERE d.action = 'OPEN' AND d.created_at >= ${s}),
  'paper', (SELECT json_agg(json_build_object('id', t.id, 'strategy', COALESCE(NULLIF(t.strategy, ''), '(none)'), 'underlying', i.name,
      'at', ${z('t."entryTime"')}, 'exitAt', ${z('t."exitTime"')}, 'pnl', t.pnl, 'closed', t.status = 'CLOSED',
      'symbol', i.symbol, 'exchange', i.exchange, 'entryPrice', t."entryPrice", 'exitPrice', t."exitPrice",
      'qty', ${signedQty('t.quantity', 't.side')}) ORDER BY t."entryTime")
    FROM trades t JOIN instruments i ON i.id = t."instrumentId"
   WHERE t."isPaperTrade" AND t."entryTime" >= ${s}::timestamp AT TIME ZONE 'UTC'
     AND COALESCE(t.strategy, '') <> 'TELEGRAM_SIGNAL_NO_FUNDS'
     AND NOT EXISTS (SELECT 1 FROM signal_decisions x WHERE x.plan->'paper'->>'tradeId' = t.id)
     AND NOT EXISTS (SELECT 1 FROM desk_manager_decisions y WHERE y.trade_id = t.id)),
  'bars', (SELECT json_agg(json_build_array(u, bt::bigint, o, h, l, c) ORDER BY u, bt) FROM b WHERE n >= 5)
);
`;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const date = (v: unknown): Date => new Date(String(v));
const dateOrNull = (v: unknown): Date | null => (v === null || v === undefined || v === '' ? null : date(v));
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

function costOf(r: any): CostInput | null {
  const entryPrice = num(r.entryPrice);
  const exitPrice = num(r.exitPrice);
  const qty = num(r.qty);
  if (!r.symbol || !r.exchange || entryPrice === null || exitPrice === null || qty === null || qty === 0) return null;
  return { symbol: String(r.symbol), exchange: String(r.exchange), entryPrice, exitPrice, qty: Math.abs(qty), side: qty < 0 ? 'SHORT' : 'LONG' };
}

export function parseExport(text: string): BacktestData {
  const j = JSON.parse(text.trim());
  const entry = (r: any): AppEntry => ({
    id: String(r.id),
    underlying: String(r.underlying ?? '').toUpperCase(),
    at: date(r.at),
    exitAt: dateOrNull(r.exitAt),
    pnl: num(r.pnl),
    closed: !!r.closed,
    cost: costOf(r),
  });
  return {
    generatedAt: date(j.generatedAt),
    since: String(j.since),
    events: arr(j.events).map((e) => ({ id: String(e.id), kind: String(e.kind), scope: String(e.scope), key: String(e.key), title: String(e.title), startsAt: date(e.startsAt), allDay: !!e.allDay, impact: String(e.impact) })),
    signals: arr(j.signals).map((r) => ({ ...entry(r), decision: String(r.decision), mode: String(r.mode) })),
    desk: arr(j.desk).map((r) => ({ ...entry(r), status: String(r.status) })),
    paper: arr(j.paper).map((r) => ({ ...entry(r), strategy: String(r.strategy) })),
    bars: arr(j.bars).map((b) => ({ u: String(b[0]), t: Number(b[1]), o: Number(b[2]), h: Number(b[3]), l: Number(b[4]), c: Number(b[5]) })),
  };
}

/** Round-trip charges by the app's own model (trade-sentinel/charges). */
export function chargesOf(c: CostInput): number {
  return estimateCharges({
    segment: segmentFor({ exchange: c.exchange, symbol: c.symbol, kind: 'POSITION' }),
    entryPrice: c.entryPrice,
    exitPrice: c.exitPrice,
    qty: c.qty,
    side: c.side,
    valueFactor: contractValueFactor(c.exchange, c.symbol),
  });
}

// ─── Stats ───────────────────────────────────────────────────────────────────────────────────────────────────

const T95: Array<[number, number]> = [
  [1, 12.706], [2, 4.303], [3, 3.182], [4, 2.776], [5, 2.571], [6, 2.447], [7, 2.365], [8, 2.306], [9, 2.262], [10, 2.228],
  [12, 2.179], [15, 2.131], [20, 2.086], [25, 2.06], [30, 2.042], [40, 2.021], [60, 2.0], [120, 1.98],
];
/** Two-sided 95% t critical value (conservative: the table row at or below df). */
export function t95(df: number): number {
  if (!Number.isFinite(df) || df > 120) return 1.96;
  let v = T95[0][1];
  for (const [d, t] of T95) if (df >= d) v = t;
  return v;
}

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const variance = (xs: readonly number[]) => {
  const m = mean(xs);
  return xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1);
};

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const h = Math.floor(s.length / 2);
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
}

export function meanCi(xs: readonly number[]): { mean: number | null; lo: number | null; hi: number | null } {
  if (xs.length === 0) return { mean: null, lo: null, hi: null };
  const m = mean(xs);
  if (xs.length < 2) return { mean: m, lo: null, hi: null };
  const half = t95(xs.length - 1) * Math.sqrt(variance(xs) / xs.length);
  return { mean: m, lo: m - half, hi: m + half };
}

export function wilson(k: number, n: number): { lo: number | null; hi: number | null } {
  if (n === 0) return { lo: null, hi: null };
  const z = 1.96;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / den;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return { lo: Math.max(0, c - h), hi: Math.min(1, c + h) };
}

function welch(a: readonly number[], b: readonly number[]): { lo: number | null; hi: number | null } {
  if (a.length < 2 || b.length < 2) return { lo: null, hi: null };
  const va = variance(a) / a.length;
  const vb = variance(b) / b.length;
  const se = Math.sqrt(va + vb);
  const d = mean(a) - mean(b);
  if (se === 0) return { lo: d, hi: d };
  const df = (va + vb) ** 2 / (va ** 2 / (a.length - 1) + vb ** 2 / (b.length - 1));
  return { lo: d - t95(df) * se, hi: d + t95(df) * se };
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One closed observation: its value and its cluster (inside: the event window; outside: the IST day). */
interface Obs {
  v: number;
  cluster: string;
  u: string;
}
const clustersOf = (xs: readonly Obs[]) => [...xs.reduce((m, o) => m.set(o.cluster, [...(m.get(o.cluster) ?? []), o.v]), new Map<string, number[]>()).values()];
function drawMean(g: number[][], r: () => number): number {
  let s = 0;
  let n = 0;
  for (let i = 0; i < g.length; i++) {
    const pick = g[Math.floor(r() * g.length)];
    for (const v of pick) s += v;
    n += pick.length;
  }
  return s / n;
}
const REPS = 2000;
const pct95 = (diffs: number[]) => {
  diffs.sort((a, b) => a - b);
  return { lo: diffs[Math.floor(0.025 * diffs.length)], hi: diffs[Math.ceil(0.975 * diffs.length) - 1] };
};

/** Percentile 95% CI of mean(inside) − mean(outside), resampling whole clusters within each side. */
function clusteredBootstrap(inside: readonly Obs[], outside: readonly Obs[]): { lo: number | null; hi: number | null } {
  const gi = clustersOf(inside);
  const go = clustersOf(outside);
  if (gi.length < 2 || go.length < 2) return { lo: null, hi: null };
  const r = rng(20261129);
  const diffs: number[] = [];
  for (let i = 0; i < REPS; i++) diffs.push(drawMean(gi, r) - drawMean(go, r));
  return pct95(diffs);
}

// ─── Calendar coverage ───────────────────────────────────────────────────────────────────────────────────────

/** The calendar family an event row belongs to (company rows share one family: the results/board calendar). */
export function eventFamily(e: Pick<RiskEvent, 'scope' | 'kind'>): string {
  const scope = String(e.scope).toLowerCase();
  if (scope === 'company') return 'company';
  if (scope === 'commodity') return String(e.kind).toLowerCase();
  return 'macro';
}

/**
 * The first moment the stored calendar covers `underlying`: for every event family that moves it, the window start
 * of that family's first stored high-impact row; the latest of those. null = no event in the data moves it.
 */
export function coverageStartFor(underlying: string, events: readonly RiskEvent[]): number | null {
  const fam = familyOf(underlying);
  const ex = exchangeOf(fam);
  const families = new Set(events.filter((e) => eventAffects(e).includes(fam)).map(eventFamily));
  if (families.size === 0) return null;
  let start = -Infinity;
  for (const f of families) {
    const first = events.filter((e) => eventFamily(e) === f && eventAffects(e).length > 0).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())[0];
    start = Math.max(start, eventRiskWindow(first, ex).from);
  }
  return start;
}

// ─── Mechanical baseline ─────────────────────────────────────────────────────────────────────────────────────

export interface BaselineParams {
  /** Breakout = a 15m close beyond the high/low of this many prior bars of the session. */
  lookbackBars: number;
  /** ATR = mean 15m true range over this many prior bars. */
  atrBars: number;
  /** Sessions with fewer bars are skipped. */
  minSessionBars: number;
  /** No entry in the last N bars of a session. */
  skipLastBars: number;
  /** Stop distance in ATRs. */
  stopAtr: number;
}
/**
 * FROZEN for every future run. Note: atrBars (14 → 56) and minSessionBars (0 → 20) were changed AFTER seeing the
 * 2026-11-29 prod data (a 14-bar ATR gave 25–30R outliers on thin MCX evening sessions on NSE holidays); the original
 * values are kept below and reported as a sensitivity row.
 */
export const BASELINE_PARAMS: Readonly<BaselineParams> = Object.freeze({ lookbackBars: 4, atrBars: 56, minSessionBars: 20, skipLastBars: 2, stopAtr: 1 });
export const ORIGINAL_BASELINE_PARAMS: Readonly<BaselineParams> = Object.freeze({ lookbackBars: 4, atrBars: 14, minSessionBars: 0, skipLastBars: 2, stopAtr: 1 });

const MIN15 = 15 * 60_000;
const IST_MS = 330 * 60_000;
const istDay = (ms: number) => new Date(ms + IST_MS).toISOString().slice(0, 10);
const istHm = (ms: number) => new Date(ms + IST_MS).toISOString().slice(11, 16);

export interface BaselineEntry {
  u: string;
  ex: 'NSE' | 'MCX';
  /** Entry time (the breakout bar's close), UTC ms. */
  at: number;
  /** Exit time (the close of the stop bar, or of the session's last bar), UTC ms. */
  exitAt: number;
  dir: 1 | -1;
  r: number;
  inside: boolean;
  eventId: string | null;
}

/** First 15m breakout per underlying-session, stop `stopAtr` × ATR, session-end exit; R units. */
export function baselineEntries(bars: readonly Bar[], events: readonly RiskEvent[], p: Readonly<BaselineParams> = BASELINE_PARAMS): BaselineEntry[] {
  const byU = new Map<string, Bar[]>();
  for (const b of bars) byU.set(b.u, [...(byU.get(b.u) ?? []), b]);
  const out: BaselineEntry[] = [];
  for (const [u, raw] of byU) {
    const bs = [...raw].sort((a, b) => a.t - b.t);
    const tr = bs.map((b, i) => (i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bs[i - 1].c), Math.abs(b.l - bs[i - 1].c))));
    const sessions = new Map<string, number[]>();
    bs.forEach((b, i) => sessions.set(istDay(b.t), [...(sessions.get(istDay(b.t)) ?? []), i]));
    for (const idx of sessions.values()) {
      if (idx.length < p.minSessionBars) continue;
      for (let k = p.lookbackBars; k < idx.length - p.skipLastBars; k++) {
        const i = idx[k];
        if (i < p.atrBars) continue;
        const prior = idx.slice(k - p.lookbackBars, k).map((j) => bs[j]);
        const hi = Math.max(...prior.map((x) => x.h));
        const lo = Math.min(...prior.map((x) => x.l));
        const b = bs[i];
        const dir: 1 | -1 | 0 = b.c > hi ? 1 : b.c < lo ? -1 : 0;
        if (!dir) continue;
        const atr = tr.slice(i - p.atrBars, i).reduce((a, x) => a + x, 0) / p.atrBars;
        if (!(atr > 0)) break;
        const stop = b.c - dir * p.stopAtr * atr;
        let r: number | null = null;
        let exitAt = bs[idx[idx.length - 1]].t + MIN15;
        for (let q = k + 1; q < idx.length; q++) {
          const n = bs[idx[q]];
          if ((dir === 1 && n.l <= stop) || (dir === -1 && n.h >= stop)) {
            r = -p.stopAtr;
            exitAt = n.t + MIN15;
            break;
          }
        }
        if (r === null) r = ((bs[idx[idx.length - 1]].c - b.c) * dir) / atr;
        const at = b.t + MIN15;
        const hit = inEventRiskWindow(u, new Date(at), events);
        out.push({ u, ex: exchangeOf(u), at, exitAt, dir, r, inside: !!hit, eventId: hit?.event.id ?? null });
        break;
      }
    }
  }
  return out.sort((a, b) => a.at - b.at || a.u.localeCompare(b.u));
}

// ─── Comparison ──────────────────────────────────────────────────────────────────────────────────────────────

export interface SideStats {
  n: number;
  mean: number | null;
  lo: number | null;
  hi: number | null;
  median: number | null;
  sum: number;
  winRate: number | null;
  winLo: number | null;
  winHi: number | null;
  /** Distinct clusters (inside: event windows; outside: IST days). */
  clusters: number;
  /** Results at or below −1 (R groups: full-stop losses). */
  minusOne: number;
}

export interface Cmp {
  inside: SideStats;
  outside: SideStats;
  welchLo: number | null;
  welchHi: number | null;
  bootLo: number | null;
  bootHi: number | null;
  verdict: string;
}

export interface Stratum {
  u: string;
  nIn: number;
  meanIn: number | null;
  nOut: number;
  meanOut: number | null;
  diff: number | null;
}

export interface GroupResult {
  name: string;
  unit: '₹' | 'R';
  entriesInside: number;
  entriesOutside: number;
  excludedUnaffected: number;
  excludedBeforeCoverage: number;
  noOutcome: number;
  /** Closed with P&L but no usable price/qty for the charge model. */
  noCost: number;
  main: Cmp;
  /** Net of charges (₹ groups only). */
  net: Cmp | null;
  /** Net inside mean is below 0 with its whole 95% CI. */
  netInsideBelowZero: boolean;
  strata: Stratum[];
  /** Inside-n-weighted mean of the per-underlying differences, with a stratified clustered bootstrap CI. */
  stratified: { diff: number | null; lo: number | null; hi: number | null };
  energy: Cmp;
  /** EIA-only: inside EIA (petroleum / natural gas) windows vs every energy entry outside a window. */
  eia: Cmp;
  exposure: { held: Cmp; notHeld: Cmp; unknownExit: number };
  timing: { nseHours: Cmp; evening: Cmp; allDay: Cmp };
}

export interface EventRow {
  id: string;
  kind: string;
  family: string;
  title: string;
  startsAt: Date;
  past: boolean;
  affects: string[];
  appInside: number;
  baselineInside: number;
  baselineMeanR: number | null;
}

export interface BacktestResult {
  generatedAt: Date;
  since: string;
  groups: GroupResult[];
  events: EventRow[];
  families: Array<{ family: string; first: Date; pastInPeriod: number; upcoming: number }>;
  holidayGaps: Array<{ year: number; nse: boolean; mcx: boolean }>;
  barsUnderlyings: Array<{ u: string; bars: number; from: string; to: string; sessions: number; sessionsInside: number }>;
}

/** One entry ready to compare. */
interface Row {
  u: string;
  at: number;
  exitAt: number | null;
  v: number | null;
  net: number | null;
  hit: EventRiskHit | null;
}

const MIN_N = 20;
const MIN_CLUSTERS = 5;
const ENERGY = new Set(['CRUDEOIL', 'NATURALGAS']);

function side(obs: readonly Obs[]): SideStats {
  const xs = obs.map((o) => o.v);
  const m = meanCi(xs);
  const wins = xs.filter((x) => x > 0).length;
  const w = wilson(wins, xs.length);
  return { n: xs.length, mean: m.mean, lo: m.lo, hi: m.hi, median: median(xs), sum: xs.reduce((a, b) => a + b, 0), winRate: xs.length ? wins / xs.length : null, winLo: w.lo, winHi: w.hi, clusters: new Set(obs.map((o) => o.cluster)).size, minusOne: xs.filter((x) => x <= -0.999).length };
}

function verdictOf(c: Pick<Cmp, 'inside' | 'outside' | 'bootLo' | 'bootHi'>): string {
  if (c.inside.n < MIN_N || c.outside.n < MIN_N || c.inside.clusters < MIN_CLUSTERS) {
    return `too few to say (${c.inside.n} inside in ${c.inside.clusters} windows / ${c.outside.n} outside; need ≥ ${MIN_N} per side and ≥ ${MIN_CLUSTERS} windows)`;
  }
  if (c.bootHi !== null && c.bootHi < 0) return 'inside did WORSE (CI below 0) — skipping would have helped';
  if (c.bootLo !== null && c.bootLo > 0) return 'inside did BETTER (CI above 0) — skipping would have hurt';
  return 'no detectable difference (CI spans 0)';
}

function obsOf(rows: readonly Row[], key: 'v' | 'net'): Obs[] {
  return rows
    .filter((r) => r[key] !== null)
    .map((r) => ({ v: r[key] as number, u: r.u, cluster: r.hit ? `ev:${r.hit.event.id}` : `day:${istDay(r.at)}` }));
}

function compare(rows: readonly Row[], key: 'v' | 'net' = 'v'): Cmp {
  const oi = obsOf(rows.filter((r) => r.hit), key);
  const oo = obsOf(rows.filter((r) => !r.hit), key);
  const w = welch(oi.map((o) => o.v), oo.map((o) => o.v));
  const b = clusteredBootstrap(oi, oo);
  const c = { inside: side(oi), outside: side(oo), welchLo: w.lo, welchHi: w.hi, bootLo: b.lo, bootHi: b.hi, verdict: '' };
  c.verdict = verdictOf(c);
  return c;
}

function stratify(rows: readonly Row[]): { strata: Stratum[]; diff: number | null; lo: number | null; hi: number | null } {
  const us = [...new Set(rows.map((r) => r.u))].sort();
  const strata: Stratum[] = [];
  const both: Array<{ w: number; gi: number[][]; go: number[][] }> = [];
  for (const u of us) {
    const oi = obsOf(rows.filter((r) => r.u === u && r.hit), 'v');
    const oo = obsOf(rows.filter((r) => r.u === u && !r.hit), 'v');
    const mi = oi.length ? mean(oi.map((o) => o.v)) : null;
    const mo = oo.length ? mean(oo.map((o) => o.v)) : null;
    strata.push({ u, nIn: oi.length, meanIn: mi, nOut: oo.length, meanOut: mo, diff: mi !== null && mo !== null ? mi - mo : null });
    if (oi.length && oo.length) both.push({ w: oi.length, gi: clustersOf(oi), go: clustersOf(oo) });
  }
  const used = strata.filter((s) => s.diff !== null);
  if (used.length === 0) return { strata, diff: null, lo: null, hi: null };
  const wsum = used.reduce((a, s) => a + s.nIn, 0);
  const diff = used.reduce((a, s) => a + s.nIn * (s.diff as number), 0) / wsum;
  if (both.every((s) => s.gi.length < 2 && s.go.length < 2)) return { strata, diff, lo: null, hi: null };
  const r = rng(20261130);
  const diffs: number[] = [];
  for (let i = 0; i < REPS; i++) {
    let acc = 0;
    for (const s of both) acc += s.w * (drawMean(s.gi, r) - drawMean(s.go, r));
    diffs.push(acc / wsum);
  }
  return { strata, diff, ...pct95(diffs) };
}

/** NSE hours = a timed event starting 09:15–15:30 IST; all-day = time unknown; else evening / overnight. */
function timingOf(e: RiskEvent): 'nseHours' | 'evening' | 'allDay' {
  if (e.allDay) return 'allDay';
  const hm = istHm(e.startsAt.getTime());
  return hm >= '09:15' && hm < '15:30' ? 'nseHours' : 'evening';
}

function group(name: string, unit: '₹' | 'R', rows: readonly Row[], extra: { excludedUnaffected: number; excludedBeforeCoverage: number }): GroupResult {
  const inside = rows.filter((r) => r.hit);
  const outside = rows.filter((r) => !r.hit);
  const held = (r: Row) => r.exitAt !== null && r.exitAt >= eventRiskWindow(r.hit!.event, exchangeOf(r.u)).to;
  const net = unit === '₹' ? compare(rows, 'net') : null;
  const st = stratify(rows);
  return {
    name,
    unit,
    entriesInside: inside.length,
    entriesOutside: outside.length,
    ...extra,
    noOutcome: rows.filter((r) => r.v === null).length,
    noCost: unit === '₹' ? rows.filter((r) => r.v !== null && r.net === null).length : 0,
    main: compare(rows),
    net,
    netInsideBelowZero: !!net && net.inside.hi !== null && net.inside.hi < 0,
    strata: st.strata,
    stratified: { diff: st.diff, lo: st.lo, hi: st.hi },
    energy: compare(rows.filter((r) => ENERGY.has(familyOf(r.u)))),
    eia: compare(rows.filter((r) => ENERGY.has(familyOf(r.u)) && (!r.hit || r.hit.event.kind.startsWith('eia_')))),
    exposure: {
      held: compare([...inside.filter((r) => r.v !== null && r.exitAt !== null && held(r)), ...outside]),
      notHeld: compare([...inside.filter((r) => r.v !== null && r.exitAt !== null && !held(r)), ...outside]),
      unknownExit: inside.filter((r) => r.v !== null && r.exitAt === null).length,
    },
    timing: {
      nseHours: compare([...inside.filter((r) => timingOf(r.hit!.event) === 'nseHours'), ...outside]),
      evening: compare([...inside.filter((r) => timingOf(r.hit!.event) === 'evening'), ...outside]),
      allDay: compare([...inside.filter((r) => timingOf(r.hit!.event) === 'allDay'), ...outside]),
    },
  };
}

export function runBacktest(d: BacktestData): BacktestResult {
  const sinceMs = Date.parse(`${d.since}T00:00:00+05:30`);
  const nowMs = d.generatedAt.getTime();
  const covCache = new Map<string, number | null>();
  const cov = (u: string) => {
    if (!covCache.has(u)) covCache.set(u, coverageStartFor(u, d.events));
    return covCache.get(u) as number | null;
  };
  const appEventHits = new Map<string, number>();

  const appGroup = (name: string, entries: readonly AppEntry[]): GroupResult => {
    let excludedUnaffected = 0;
    let excludedBeforeCoverage = 0;
    const rows: Row[] = [];
    for (const e of entries) {
      const at = e.at.getTime();
      if (!Number.isFinite(at) || at < sinceMs || at > nowMs) continue;
      const start = cov(e.underlying);
      if (start === null) {
        excludedUnaffected++;
        continue;
      }
      if (at < start) {
        excludedBeforeCoverage++;
        continue;
      }
      const hit = inEventRiskWindow(e.underlying, e.at, d.events);
      if (hit) appEventHits.set(hit.event.id, (appEventHits.get(hit.event.id) ?? 0) + 1);
      const v = e.closed ? e.pnl : null;
      rows.push({ u: familyOf(e.underlying), at, exitAt: e.exitAt ? e.exitAt.getTime() : null, v, net: v !== null && e.cost ? v - chargesOf(e.cost) : null, hit });
    }
    return group(name, '₹', rows, { excludedUnaffected, excludedBeforeCoverage });
  };

  const bars = d.bars.filter((b) => b.t >= sinceMs - 14 * DAY_MS);
  const baseRows = (p: Readonly<BaselineParams>, ex: 'NSE' | 'MCX') => {
    let excludedBeforeCoverage = 0;
    let excludedUnaffected = 0;
    const rows: Row[] = [];
    for (const b of baselineEntries(bars, d.events, p)) {
      if (b.ex !== ex || b.at < sinceMs || b.at > nowMs) continue;
      const start = cov(b.u);
      if (start === null) {
        excludedUnaffected++;
        continue;
      }
      if (b.at < start) {
        excludedBeforeCoverage++;
        continue;
      }
      rows.push({ u: b.u, at: b.at, exitAt: b.exitAt, v: b.r, net: null, hit: inEventRiskWindow(b.u, new Date(b.at), d.events) });
    }
    return { rows, extra: { excludedBeforeCoverage, excludedUnaffected } };
  };
  const baseNse = baseRows(BASELINE_PARAMS, 'NSE');
  const baseMcx = baseRows(BASELINE_PARAMS, 'MCX');
  const origNse = baseRows(ORIGINAL_BASELINE_PARAMS, 'NSE');
  const origMcx = baseRows(ORIGINAL_BASELINE_PARAMS, 'MCX');

  const groups = [
    appGroup('Signal TAKE (live orders, trade_trackers P&L)', d.signals.filter((s) => s.decision === 'TAKE')),
    appGroup('Signal PAPER (unfunded TAKE, paper ledger)', d.signals.filter((s) => s.decision === 'PAPER')),
    appGroup('Desk OPEN (supreme manager)', d.desk),
    appGroup('Other paper trades (engine, re-entry, scanner, …)', d.paper),
    group('Baseline NSE (frozen params)', 'R', baseNse.rows, baseNse.extra),
    group('Baseline MCX (frozen params)', 'R', baseMcx.rows, baseMcx.extra),
    group('Baseline NSE (original params: ATR14, no session minimum)', 'R', origNse.rows, origNse.extra),
    group('Baseline MCX (original params: ATR14, no session minimum)', 'R', origMcx.rows, origMcx.extra),
  ];

  const frozen = [...baseNse.rows, ...baseMcx.rows];
  const events: EventRow[] = d.events.map((e) => {
    const bi = frozen.filter((b) => b.hit?.event.id === e.id);
    return {
      id: e.id,
      kind: e.kind,
      family: eventFamily(e),
      title: e.title,
      startsAt: e.startsAt,
      past: e.startsAt.getTime() <= nowMs,
      affects: eventAffects(e),
      appInside: appEventHits.get(e.id) ?? 0,
      baselineInside: bi.length,
      baselineMeanR: bi.length ? mean(bi.map((b) => b.v as number)) : null,
    };
  });

  const famNames = [...new Set(d.events.filter((e) => eventAffects(e).length > 0).map(eventFamily))].sort();
  const families = famNames.map((family) => {
    const es = d.events.filter((e) => eventFamily(e) === family && eventAffects(e).length > 0);
    return {
      family,
      first: new Date(Math.min(...es.map((e) => e.startsAt.getTime()))),
      pastInPeriod: es.filter((e) => e.startsAt.getTime() >= sinceMs && e.startsAt.getTime() <= nowMs).length,
      upcoming: es.filter((e) => e.startsAt.getTime() > nowMs).length,
    };
  });
  const y0 = Number(d.since.slice(0, 4));
  const y1 = new Date(nowMs + 10 * DAY_MS).getUTCFullYear() + 1;
  const holidayGaps: BacktestResult['holidayGaps'] = [];
  for (let y = y0; y <= y1; y++) holidayGaps.push({ year: y, ...holidayCoverage(y) });

  const byU = new Map<string, number[]>();
  for (const b of bars) byU.set(b.u, [...(byU.get(b.u) ?? []), b.t]);
  const barsUnderlyings = [...byU]
    .map(([u, ts]) => {
      const days = new Map<string, boolean>();
      const start = cov(u);
      for (const t of ts) if (start !== null && t >= start) days.set(istDay(t), (days.get(istDay(t)) ?? false) || !!inEventRiskWindow(u, new Date(t), d.events));
      return { u, bars: ts.length, from: istDay(Math.min(...ts)), to: istDay(Math.max(...ts)), sessions: days.size, sessionsInside: [...days.values()].filter(Boolean).length };
    })
    .sort((a, b) => a.u.localeCompare(b.u));

  return { generatedAt: d.generatedAt, since: d.since, groups, events, families, holidayGaps, barsUnderlyings };
}

// ─── Report ──────────────────────────────────────────────────────────────────────────────────────────────────

const f = (v: number | null, unit: '₹' | 'R') => (v === null ? '—' : unit === '₹' ? `₹${Math.round(v).toLocaleString('en-IN')}` : `${v.toFixed(2)}R`);
const pc = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const istStamp = (d: Date) => `${new Date(d.getTime() + IST_MS).toISOString().slice(0, 16).replace('T', ' ')} IST`;
const ci = (lo: number | null, hi: number | null, unit: '₹' | 'R') => (lo === null ? '—' : `${f(lo, unit)} … ${f(hi, unit)}`);

function sideRow(label: string, window: string, s: SideStats, unit: '₹' | 'R'): string {
  return `| ${label} | ${window} | ${s.n} | ${f(s.mean, unit)} | ${ci(s.lo, s.hi, unit)} | ${pc(s.winRate)} (${pc(s.winLo)}–${pc(s.winHi)}) | ${f(s.median, unit)} | ${f(s.sum, unit)} | ${s.clusters} |`;
}
const SIDE_HEAD = ['| Group | Window | n | Mean | 95% CI | Win rate (95% CI) | Median | Total | Clusters |', '|---|---|---|---|---|---|---|---|---|'];
const cmpRow = (label: string, c: Cmp, unit: '₹' | 'R') =>
  `| ${label} | ${c.inside.n} (${c.inside.clusters} win.) | ${f(c.inside.mean, unit)} | ${c.outside.n} | ${f(c.outside.mean, unit)} | ${ci(c.welchLo, c.welchHi, unit)} | ${ci(c.bootLo, c.bootHi, unit)} | ${c.verdict} |`;
const CMP_HEAD = ['| Group | Inside n | Inside mean | Outside n | Outside mean | Inside − outside, Welch 95% CI | Clustered bootstrap 95% CI | Verdict |', '|---|---|---|---|---|---|---|---|'];

export function renderReport(r: BacktestResult, headline?: string): string {
  const L: string[] = [];
  L.push('# News event-risk backtest — "skip new entries 1 trading day before a high-impact event"', '');
  if (headline) L.push(`**Headline:** ${headline}`, '');
  L.push(`Generated ${istStamp(r.generatedAt)} from prod (read-only SELECTs). Export period: ${r.since} → ${istStamp(r.generatedAt)}; each underlying is compared only from the date the stored calendar covers it (below). Script: \`apps/api/scripts/news-event-backtest.ts\` (how to run: \`docs/reviews/news-event-backtest-README.md\`). The rule is **shadow only** — this report decides nothing.`, '');

  L.push('## Rule tested', '');
  L.push('An entry is *inside* when it falls from IST 00:00 of the last trading day before a high-impact `market_events` row up to the event start (all-day events: through the end of the event day), for the underlyings that event moves (US macro → Indian indices + MCX bullion/energy; India macro → Indian indices; EIA/OPEC → their commodity; company events → that stock). Entries on underlyings no event moves are excluded; so are entries before the calendar covers the underlying.', '');

  L.push('## Calendar coverage', '');
  L.push('Coverage start per underlying = the latest, over every event family that moves it, of the window start of that family\'s first stored row.', '');
  L.push('| Family | First stored row | Past rows in period | Upcoming rows |', '|---|---|---|---|');
  for (const fm of r.families) L.push(`| ${fm.family} | ${istStamp(fm.first)} | ${fm.pastInPeriod} | ${fm.upcoming} |`);
  L.push('');
  L.push('## Holiday calendar gaps', '');
  L.push('| Year | NSE holiday list | MCX holiday list |', '|---|---|---|');
  for (const h of r.holidayGaps) L.push(`| ${h.year} | ${h.nse ? 'yes' : '**missing** (weekends only)'} | ${h.mcx ? 'yes' : '**empty** (weekends + NSE-listed MCX closures only)'} |`);
  L.push('');

  L.push('## Results (gross P&L as stored; baseline in R)', '');
  L.push(...SIDE_HEAD);
  for (const g of r.groups) {
    L.push(sideRow(g.name, 'inside', g.main.inside, g.unit));
    L.push(sideRow(g.name, 'outside', g.main.outside, g.unit));
  }
  L.push('');
  L.push('Clusters: inside = distinct event windows, outside = distinct IST days. The bootstrap resamples whole clusters.', '');
  L.push('| Group | Entries inside / outside | No closed outcome | Excluded: unaffected / before coverage | Inside − outside, Welch 95% CI | Clustered bootstrap 95% CI | Verdict |', '|---|---|---|---|---|---|---|');
  for (const g of r.groups) {
    L.push(`| ${g.name} | ${g.entriesInside} / ${g.entriesOutside} | ${g.noOutcome} | ${g.excludedUnaffected} / ${g.excludedBeforeCoverage} | ${ci(g.main.welchLo, g.main.welchHi, g.unit)} | ${ci(g.main.bootLo, g.main.bootHi, g.unit)} | ${g.main.verdict} |`);
  }
  L.push('');

  L.push('## Net of costs (app decisions)', '');
  L.push('Charges from the app\'s own model, `trade-sentinel/charges.estimateCharges` (Angel One / NSE 2026-08 rates; segment from the tradingsymbol — options flat ₹20/leg brokerage, STT 0.1 % on the sell leg, NSE exchange rates also used for BSE/MCX; MCX turnover scaled by `contractValueFactor`). The question: is the inside mean NET of costs below 0 with its whole 95 % CI?', '');
  L.push(...SIDE_HEAD);
  for (const g of r.groups.filter((x) => x.net)) {
    L.push(sideRow(g.name, 'inside (net)', g.net!.inside, '₹'));
    L.push(sideRow(g.name, 'outside (net)', g.net!.outside, '₹'));
  }
  L.push('');
  L.push('| Group | Inside net mean < 0 (whole CI)? | Net inside − outside, clustered CI | Closed but no cost data |', '|---|---|---|---|');
  for (const g of r.groups.filter((x) => x.net)) L.push(`| ${g.name} | ${g.netInsideBelowZero ? '**yes**' : 'no'} | ${ci(g.net!.bootLo, g.net!.bootHi, '₹')} | ${g.noCost} |`);
  L.push('');

  L.push('## By underlying (stratified)', '');
  L.push('Per-underlying inside − outside difference; the stratified estimate weights each underlying by its inside n (bootstrap resamples clusters within each underlying).', '');
  L.push('| Group | Stratified inside − outside | 95% CI | Per underlying (u: n in / n out, diff) |', '|---|---|---|---|');
  for (const g of r.groups) {
    const parts = g.strata.filter((s) => s.nIn > 0).map((s) => `${s.u}: ${s.nIn}/${s.nOut}, ${f(s.diff, g.unit)}`).join('; ') || '—';
    L.push(`| ${g.name} | ${f(g.stratified.diff, g.unit)} | ${ci(g.stratified.lo, g.stratified.hi, g.unit)} | ${parts} |`);
  }
  L.push('');

  L.push('## Energy: CRUDEOIL / NATURALGAS (EIA, OPEC and US macro windows)', '');
  L.push(...CMP_HEAD);
  for (const g of r.groups) L.push(cmpRow(g.name, g.energy, g.unit));
  L.push('');
  L.push('### EIA-only windows', '');
  L.push('Inside = entries in an EIA petroleum / natural gas window only (OPEC and US-macro windows dropped); outside = every energy entry outside any window. "≤ −1" counts results at or below −1 (for R rows: a full stop-out).', '');
  L.push('| Group | Inside n (≤ −1) | Inside mean | Outside n (≤ −1) | Outside mean | Inside − outside, Welch 95% CI | Clustered bootstrap 95% CI | Verdict |', '|---|---|---|---|---|---|---|---|');
  for (const g of r.groups) {
    const c = g.eia;
    L.push(`| ${g.name} | ${c.inside.n} (${c.inside.minusOne}) | ${f(c.inside.mean, g.unit)} | ${c.outside.n} (${c.outside.minusOne}) | ${f(c.outside.mean, g.unit)} | ${ci(c.welchLo, c.welchHi, g.unit)} | ${ci(c.bootLo, c.bootHi, g.unit)} | ${c.verdict} |`);
  }
  L.push('');
  L.push('Full-stop losses in the energy cut (all windows): ' + r.groups.filter((g) => g.unit === 'R').map((g) => `${g.name}: inside ${g.energy.inside.minusOne}/${g.energy.inside.n}, outside ${g.energy.outside.minusOne}/${g.energy.outside.n}`).join('; ') + '.', '');

  L.push('## Exposure: held through the event vs exited before it', '');
  L.push('Inside entries split by whether the position was still open at the event time (exit ≥ the window end); each half against all outside entries. The window definition is unchanged.', '');
  L.push(...CMP_HEAD);
  for (const g of r.groups) {
    L.push(cmpRow(`${g.name} — held through the event`, g.exposure.held, g.unit));
    L.push(cmpRow(`${g.name} — exited before the event`, g.exposure.notHeld, g.unit));
  }
  L.push('');
  L.push(`Inside closed entries with no exit time: ${r.groups.map((g) => `${g.name.split(' (')[0]} ${g.exposure.unknownExit}`).join(', ')}.`, '');

  L.push('## Event timing: NSE hours vs evening / overnight vs all-day', '');
  L.push('NSE hours = a timed event starting 09:15–15:30 IST; evening / overnight = any other timed event (US data, EIA, FOMC, India CPI at 16:00); all-day = company rows with no time (results estimates, board meetings).', '');
  L.push(...CMP_HEAD);
  for (const g of r.groups) {
    L.push(cmpRow(`${g.name} — NSE hours`, g.timing.nseHours, g.unit));
    L.push(cmpRow(`${g.name} — evening / overnight`, g.timing.evening, g.unit));
    L.push(cmpRow(`${g.name} — all-day`, g.timing.allDay, g.unit));
  }
  L.push('');

  L.push('## Mechanical baseline', '');
  L.push(`Frozen parameters: breakout = first 15m close beyond the prior ${BASELINE_PARAMS.lookbackBars} bars of the session (none in the last ${BASELINE_PARAMS.skipLastBars}), stop ${BASELINE_PARAMS.stopAtr} × ATR (mean 15m true range of the prior ${BASELINE_PARAMS.atrBars} bars), else exit at the session's last bar; one entry per underlying per session; sessions with < ${BASELINE_PARAMS.minSessionBars} bars skipped; R units, no costs. **The ATR window (14 → 56) and the minimum session length (0 → 20 bars) were changed after seeing this data** (a 14-bar ATR gave 25–30R outliers on thin MCX evening-only sessions on NSE holidays); the original-parameter rows are reported as a sensitivity check. NSE and MCX are reported separately — R is not comparable across them.`, '');

  L.push('## Events', '');
  L.push('| Event | Family | Starts | Affects | App entries inside | Baseline entries inside | Baseline mean R inside |', '|---|---|---|---|---|---|---|');
  for (const e of r.events) {
    L.push(`| ${e.title} (${e.kind}) | ${e.family} | ${istStamp(e.startsAt)}${e.past ? '' : ' (upcoming)'} | ${e.affects.length > 4 ? `${e.affects.length} underlyings` : e.affects.join(', ')} | ${e.appInside} | ${e.baselineInside} | ${f(e.baselineMeanR, 'R')} |`);
  }
  L.push('');
  L.push('## Candle coverage (15m bars built from candles_1m, session only)', '');
  L.push('"Sessions" counts sessions from the underlying\'s calendar coverage start; "Sessions touching a window" = those with at least one 15m bar inside an event-risk window — roughly how often the rule would block it.', '');
  L.push('| Underlying | 15m bars | From | To | Sessions | Sessions touching a window |', '|---|---|---|---|---|---|');
  for (const b of r.barsUnderlyings) L.push(`| ${b.u} | ${b.bars} | ${b.from} | ${b.to} | ${b.sessions} | ${b.sessionsInside} (${pc(b.sessions ? b.sessionsInside / b.sessions : null)}) |`);
  L.push('');
  return L.join('\n');
}

// ─── CLI ─────────────────────────────────────────────────────────────────────────────────────────────────────

/* eslint-disable no-console */
function main(argv: string[]): number {
  const get = (k: string) => {
    const i = argv.indexOf(`--${k}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (argv.includes('--print-sql')) {
    process.stdout.write(buildExportSql(get('since') ?? '2026-09-01'));
    return 0;
  }
  const data = get('data');
  const out = get('out');
  if (!data || !out) {
    console.error('usage: news-event-backtest.ts --print-sql [--since YYYY-MM-DD] | --data <export.json> --out <report.md> [--headline "…"]');
    return 1;
  }
  const res = runBacktest(parseExport(readFileSync(data, 'utf8')));
  writeFileSync(out, renderReport(res, get('headline')));
  for (const g of res.groups) {
    console.log(`${g.name}: in n=${g.main.inside.n} ${f(g.main.inside.mean, g.unit)} | out n=${g.main.outside.n} ${f(g.main.outside.mean, g.unit)} | boot ${ci(g.main.bootLo, g.main.bootHi, g.unit)} | strat ${f(g.stratified.diff, g.unit)} ${ci(g.stratified.lo, g.stratified.hi, g.unit)} | energy in ${g.energy.inside.n} ${f(g.energy.inside.mean, g.unit)} out ${g.energy.outside.n} ${f(g.energy.outside.mean, g.unit)} boot ${ci(g.energy.bootLo, g.energy.bootHi, g.unit)}${g.net ? ` | net in ${f(g.net.inside.mean, '₹')} ${ci(g.net.inside.lo, g.net.inside.hi, '₹')}` : ''}`);
  }
  console.log(`wrote ${out}`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
