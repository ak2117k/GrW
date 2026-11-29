/**
 * Backtest of the event-risk rule "skip new entries 1 trading day before a high-impact event for the affected
 * underlyings" (news engine Task 8; owner 2026-11-29: the rule may act only after a backtest and the shadow record
 * both show that skipping helped). How to run: docs/reviews/news-event-backtest-README.md.
 *
 *   1. npx tsx apps/api/scripts/news-event-backtest.ts --print-sql [--since 2026-09-01] > q.sql
 *   2. run q.sql READ-ONLY on prod (psql -At; SELECT only) → data.json
 *   3. npx tsx apps/api/scripts/news-event-backtest.ts --data data.json --out docs/reviews/<date>-news-event-backtest.md
 *
 * Compares entries inside the window vs outside it, for the same underlyings and period:
 *   - the app's own decisions: signal_decisions TAKE (live orders → trade_trackers P&L) and PAPER (unfunded TAKE →
 *     trades P&L), desk_manager_decisions OPEN, other closed paper trades (engine, re-entry, scanner …). Realised
 *     P&L as stored (gross of charges, like the rest of the app's ledgers).
 *   - a mechanical baseline on the underlying's own 15m bars (aggregated from candles_1m, session only): the first
 *     15m close beyond the prior 4 bars' high/low each session (none in the last 2 bars), stop 1 × ATR(15m, mean true range of the prior 56 bars)
 *     against the entry (adverse extreme walked first), else exit at the session's last bar close; result in R
 *     (multiples of that ATR), no costs. 15m is the smallest unit — nothing is decided on 1m.
 * Stats: n, mean, t-based 95% CI, win rate with Wilson 95% CI, inside−outside difference with a Welch CI and a
 * day-clustered bootstrap CI (entries on one day are not independent). Verdict only with ≥ 20 closed entries per
 * side and ≥ 5 distinct in-window days.
 */
import { readFileSync, writeFileSync } from 'fs';
import { eventAffects, inEventRiskWindow, type RiskEvent } from '../src/modules/news-engine/event-risk/event-risk';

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

export interface AppEntry {
  id: string;
  underlying: string;
  at: Date;
  /** Realised P&L, ₹ (null = not closed / never a trade). */
  pnl: number | null;
  closed: boolean;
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

/** The single read-only query: one JSON document on stdout (psql -At). */
export function buildExportSql(since: string): string {
  if (!YMD.test(since)) throw new Error(`--since must be YYYY-MM-DD, got ${since}`);
  const s = `'${since}'::timestamptz`;
  const z = (col: string) => `to_char(${col}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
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
  SELECT * FROM m WHERE (ex = 'MCX' AND tm >= '09:00' AND tm < '23:30') OR (ex <> 'MCX' AND tm >= '09:15' AND tm < '15:30')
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
      'pnl', CASE WHEN sd.decision = 'TAKE' THEN tt.pnl ELSE t.pnl END,
      'closed', CASE WHEN sd.decision = 'TAKE' THEN tt.status = 'CLOSED' ELSE t.status = 'CLOSED' END) ORDER BY sd.decided_at)
    FROM signal_decisions sd
    LEFT JOIN signal_orders so ON so.decision_id = sd.id
    LEFT JOIN trade_trackers tt ON tt.id = so.tracker_id AND tt.status = 'CLOSED'
    LEFT JOIN trades t ON t.id = sd.plan->'paper'->>'tradeId' AND t.status = 'CLOSED'
   WHERE sd.decision IN ('TAKE', 'PAPER') AND sd.underlying IS NOT NULL AND sd.decided_at >= ${s}),
  'desk', (SELECT json_agg(json_build_object('id', d.id, 'underlying', COALESCE(d.underlying, d.payload->>'underlying'), 'status', d.status,
      'at', ${z('d.created_at')},
      'pnl', COALESCE(t.pnl, tt.pnl), 'closed', COALESCE(t.status = 'CLOSED', false) OR COALESCE(tt.status = 'CLOSED', false)) ORDER BY d.created_at)
    FROM desk_manager_decisions d
    LEFT JOIN trades t ON t.id = d.trade_id
    LEFT JOIN signal_orders so ON so.id = d.order_row_id
    LEFT JOIN trade_trackers tt ON tt.id = so.tracker_id
   WHERE d.action = 'OPEN' AND d.created_at >= ${s}),
  'paper', (SELECT json_agg(json_build_object('id', t.id, 'strategy', COALESCE(NULLIF(t.strategy, ''), '(none)'), 'underlying', i.name,
      'at', ${z('t."entryTime"')}, 'pnl', t.pnl, 'closed', t.status = 'CLOSED') ORDER BY t."entryTime")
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
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

export function parseExport(text: string): BacktestData {
  const j = JSON.parse(text.trim());
  const entry = (r: any): AppEntry => ({ id: String(r.id), underlying: String(r.underlying ?? '').toUpperCase(), at: date(r.at), pnl: num(r.pnl), closed: !!r.closed });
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
  if (se === 0) return { lo: mean(a) - mean(b), hi: mean(a) - mean(b) };
  const df = (va + vb) ** 2 / (va ** 2 / (a.length - 1) + vb ** 2 / (b.length - 1));
  const d = mean(a) - mean(b);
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

interface Obs {
  v: number;
  day: string;
}
/** Percentile 95% CI of mean(inside) − mean(outside), resampling whole IST days within each side. */
function clusteredBootstrap(inside: readonly Obs[], outside: readonly Obs[], reps = 2000): { lo: number | null; hi: number | null } {
  const groups = (xs: readonly Obs[]) => [...xs.reduce((m, o) => m.set(o.day, [...(m.get(o.day) ?? []), o.v]), new Map<string, number[]>()).values()];
  const gi = groups(inside);
  const go = groups(outside);
  if (gi.length < 2 || go.length < 2) return { lo: null, hi: null };
  const r = rng(20261129);
  const draw = (g: number[][]) => {
    let s = 0;
    let n = 0;
    for (let i = 0; i < g.length; i++) {
      const pick = g[Math.floor(r() * g.length)];
      for (const v of pick) s += v;
      n += pick.length;
    }
    return s / n;
  };
  const diffs: number[] = [];
  for (let i = 0; i < reps; i++) diffs.push(draw(gi) - draw(go));
  diffs.sort((a, b) => a - b);
  return { lo: diffs[Math.floor(0.025 * reps)], hi: diffs[Math.ceil(0.975 * reps) - 1] };
}

// ─── Mechanical baseline ─────────────────────────────────────────────────────────────────────────────────────

const MIN15 = 15 * 60_000;
/** ATR = mean 15m true range over this many prior bars (robust to thin or stale bars). */
const ATR_BARS = 56;
/** Thin sessions (MCX evening-only on NSE holidays, partial data) are skipped. */
const MIN_SESSION_BARS = 20;
const IST_MS = 330 * 60_000;
const istDay = (ms: number) => new Date(ms + IST_MS).toISOString().slice(0, 10);

export interface BaselineEntry {
  u: string;
  /** Entry time (the breakout bar's close), UTC ms. */
  at: number;
  dir: 1 | -1;
  r: number;
  inside: boolean;
  eventId: string | null;
}

/** First 15m breakout per underlying-session, 1 ATR stop, session-end exit; R units. */
export function baselineEntries(bars: readonly Bar[], events: readonly RiskEvent[]): BaselineEntry[] {
  const byU = new Map<string, Bar[]>();
  for (const b of bars) byU.set(b.u, [...(byU.get(b.u) ?? []), b]);
  const out: BaselineEntry[] = [];
  for (const [u, raw] of byU) {
    const bs = [...raw].sort((a, b) => a.t - b.t);
    const tr = bs.map((b, i) => (i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bs[i - 1].c), Math.abs(b.l - bs[i - 1].c))));
    const sessions = new Map<string, number[]>();
    bs.forEach((b, i) => sessions.set(istDay(b.t), [...(sessions.get(istDay(b.t)) ?? []), i]));
    for (const idx of sessions.values()) {
      if (idx.length < MIN_SESSION_BARS) continue;
      for (let k = 4; k < idx.length - 2; k++) {
        const i = idx[k];
        if (i < ATR_BARS) continue;
        const prior = idx.slice(k - 4, k).map((j) => bs[j]);
        const hi = Math.max(...prior.map((p) => p.h));
        const lo = Math.min(...prior.map((p) => p.l));
        const b = bs[i];
        const dir: 1 | -1 | 0 = b.c > hi ? 1 : b.c < lo ? -1 : 0;
        if (!dir) continue;
        const atr = tr.slice(i - ATR_BARS, i).reduce((a, x) => a + x, 0) / ATR_BARS;
        if (!(atr > 0)) break;
        const stop = b.c - dir * atr;
        let r: number | null = null;
        for (let q = k + 1; q < idx.length; q++) {
          const n = bs[idx[q]];
          if ((dir === 1 && n.l <= stop) || (dir === -1 && n.h >= stop)) {
            r = -1;
            break;
          }
        }
        if (r === null) r = ((bs[idx[idx.length - 1]].c - b.c) * dir) / atr;
        const at = b.t + MIN15;
        const hit = inEventRiskWindow(u, new Date(at), events);
        out.push({ u, at, dir, r, inside: !!hit, eventId: hit?.event.id ?? null });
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
  sum: number;
  winRate: number | null;
  winLo: number | null;
  winHi: number | null;
  median: number | null;
  days: number;
}

export interface GroupResult {
  name: string;
  unit: '₹' | 'R';
  entriesInside: number;
  entriesOutside: number;
  excludedUnaffected: number;
  noOutcome: number;
  inside: SideStats;
  outside: SideStats;
  welchLo: number | null;
  welchHi: number | null;
  bootLo: number | null;
  bootHi: number | null;
  verdict: string;
}

export interface EventRow {
  id: string;
  kind: string;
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
  affected: string[];
  barsUnderlyings: Array<{ u: string; bars: number; from: string; to: string }>;
}

function side(obs: readonly Obs[]): SideStats {
  const xs = obs.map((o) => o.v);
  const m = meanCi(xs);
  const wins = xs.filter((x) => x > 0).length;
  const w = wilson(wins, xs.length);
  return { n: xs.length, mean: m.mean, lo: m.lo, hi: m.hi, sum: xs.reduce((a, b) => a + b, 0), winRate: xs.length ? wins / xs.length : null, winLo: w.lo, winHi: w.hi, days: new Set(obs.map((o) => o.day)).size, median: xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : null };
}

const MIN_N = 20;
const MIN_DAYS = 5;

function verdictOf(g: Pick<GroupResult, 'inside' | 'outside' | 'bootLo' | 'bootHi'>): string {
  if (g.inside.n < MIN_N || g.outside.n < MIN_N || g.inside.days < MIN_DAYS) {
    return `too few to say (have ${g.inside.n} inside on ${g.inside.days} days / ${g.outside.n} outside; need ≥ ${MIN_N} closed per side and ≥ ${MIN_DAYS} in-window days)`;
  }
  if (g.bootHi !== null && g.bootHi < 0) return 'inside the window did WORSE — skipping would have helped';
  if (g.bootLo !== null && g.bootLo > 0) return 'inside the window did BETTER — skipping would have hurt';
  return 'no detectable difference (CI spans 0) — no evidence that skipping helps';
}

function compare(name: string, unit: '₹' | 'R', rows: ReadonlyArray<{ at: number; inside: boolean; v: number | null }>, extra: { excludedUnaffected: number }): GroupResult {
  const ins = rows.filter((r) => r.inside);
  const outs = rows.filter((r) => !r.inside);
  const obs = (xs: typeof rows): Obs[] => xs.filter((r) => r.v !== null).map((r) => ({ v: r.v as number, day: istDay(r.at) }));
  const oi = obs(ins);
  const oo = obs(outs);
  const w = welch(oi.map((o) => o.v), oo.map((o) => o.v));
  const b = clusteredBootstrap(oi, oo);
  const g = {
    name,
    unit,
    entriesInside: ins.length,
    entriesOutside: outs.length,
    excludedUnaffected: extra.excludedUnaffected,
    noOutcome: rows.filter((r) => r.v === null).length,
    inside: side(oi),
    outside: side(oo),
    welchLo: w.lo,
    welchHi: w.hi,
    bootLo: b.lo,
    bootHi: b.hi,
    verdict: '',
  };
  g.verdict = verdictOf(g);
  return g;
}

export function runBacktest(d: BacktestData): BacktestResult {
  const sinceMs = Date.parse(`${d.since}T00:00:00+05:30`);
  const nowMs = d.generatedAt.getTime();
  const affected = new Set<string>();
  for (const e of d.events) for (const u of eventAffects(e)) affected.add(u);
  const appEventHits = new Map<string, number>();

  const appGroup = (name: string, entries: readonly AppEntry[]): GroupResult => {
    let excluded = 0;
    const rows: Array<{ at: number; inside: boolean; v: number | null }> = [];
    for (const e of entries) {
      const at = e.at.getTime();
      if (!Number.isFinite(at) || at < sinceMs || at > nowMs) continue;
      const hit = inEventRiskWindow(e.underlying, e.at, d.events);
      if (!hit && !affected.has(familyRoot(e.underlying))) {
        excluded++;
        continue;
      }
      if (hit) appEventHits.set(hit.event.id, (appEventHits.get(hit.event.id) ?? 0) + 1);
      rows.push({ at, inside: !!hit, v: e.closed ? e.pnl : null });
    }
    return compare(name, '₹', rows, { excludedUnaffected: excluded });
  };

  const bars = d.bars.filter((b) => b.t >= sinceMs - 7 * 86_400_000);
  const base = baselineEntries(bars, d.events).filter((b) => b.at >= sinceMs && b.at <= nowMs);
  const groups = [
    appGroup('Signal TAKE (live orders, trade_trackers P&L)', d.signals.filter((s) => s.decision === 'TAKE')),
    appGroup('Signal PAPER (unfunded TAKE, paper ledger)', d.signals.filter((s) => s.decision === 'PAPER')),
    appGroup('Desk OPEN (supreme manager)', d.desk),
    appGroup('Other paper trades (engine, re-entry, scanner, …)', d.paper),
    compare('Mechanical baseline: 15m breakout, 1 ATR stop, session-end exit', 'R', base.map((b) => ({ at: b.at, inside: b.inside, v: b.r })), { excludedUnaffected: 0 }),
  ];

  const events: EventRow[] = d.events.map((e) => {
    const bi = base.filter((b) => b.eventId === e.id);
    return {
      id: e.id,
      kind: e.kind,
      title: e.title,
      startsAt: e.startsAt,
      past: e.startsAt.getTime() <= nowMs,
      affects: eventAffects(e),
      appInside: appEventHits.get(e.id) ?? 0,
      baselineInside: bi.length,
      baselineMeanR: bi.length ? mean(bi.map((b) => b.r)) : null,
    };
  });

  const byU = new Map<string, number[]>();
  for (const b of bars) byU.set(b.u, [...(byU.get(b.u) ?? []), b.t]);
  const barsUnderlyings = [...byU].map(([u, ts]) => ({ u, bars: ts.length, from: istDay(Math.min(...ts)), to: istDay(Math.max(...ts)) })).sort((a, b) => a.u.localeCompare(b.u));

  return { generatedAt: d.generatedAt, since: d.since, groups, events, affected: [...affected].sort(), barsUnderlyings };
}

function familyRoot(u: string): string {
  const fams = eventAffects({ kind: 'x', scope: 'company', key: u, impact: 'high' });
  return fams[0] ?? u.toUpperCase();
}

// ─── Report ──────────────────────────────────────────────────────────────────────────────────────────────────

const f = (v: number | null, unit: '₹' | 'R') => (v === null ? '—' : unit === '₹' ? `₹${Math.round(v).toLocaleString('en-IN')}` : `${v.toFixed(2)}R`);
const pc = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const istStamp = (d: Date) => `${new Date(d.getTime() + IST_MS).toISOString().slice(0, 16).replace('T', ' ')} IST`;

export function renderReport(r: BacktestResult): string {
  const L: string[] = [];
  L.push('# News event-risk backtest — "skip new entries 1 trading day before a high-impact event"', '');
  L.push(`Generated ${istStamp(r.generatedAt)} from prod (read-only SELECTs). Period: ${r.since} → ${istStamp(r.generatedAt)}. Script: \`apps/api/scripts/news-event-backtest.ts\` (how to run: \`docs/reviews/news-event-backtest-README.md\`).`, '');
  L.push('## Rule tested', '');
  L.push('An entry is *inside* when it falls from IST 00:00 of the last trading day before a high-impact `market_events` row up to the event start (all-day events: through the end of the event day), for the underlyings that event moves (US macro → Indian indices + MCX bullion/energy; India macro → Indian indices; EIA/OPEC → their commodity; company events → that stock). Trading calendar = NSE holidays / MCX calendar. Only underlyings that at least one event in the period affects are compared; entries on other underlyings are counted as excluded. The rule is **shadow only** — this report decides nothing.', '');
  L.push('## Results', '');
  L.push('| Group | Window | n | Mean | 95% CI | Win rate (95% CI) | Median | Total | Days |', '|---|---|---|---|---|---|---|---|---|');
  for (const g of r.groups) {
    for (const [lab, s] of [['inside', g.inside], ['outside', g.outside]] as const) {
      L.push(`| ${g.name} | ${lab} | ${s.n} | ${f(s.mean, g.unit)} | ${s.lo === null ? '—' : `${f(s.lo, g.unit)} … ${f(s.hi, g.unit)}`} | ${pc(s.winRate)} (${pc(s.winLo)}–${pc(s.winHi)}) | ${f(s.median, g.unit)} | ${f(s.sum, g.unit)} | ${s.days} |`);
    }
  }
  L.push('');
  L.push('| Group | Entries inside / outside | No closed outcome | Excluded (unaffected underlying) | Inside − outside, Welch 95% CI | Day-clustered bootstrap 95% CI | Verdict |', '|---|---|---|---|---|---|---|');
  for (const g of r.groups) {
    const ci = (lo: number | null, hi: number | null) => (lo === null ? '—' : `${f(lo, g.unit)} … ${f(hi, g.unit)}`);
    L.push(`| ${g.name} | ${g.entriesInside} / ${g.entriesOutside} | ${g.noOutcome} | ${g.excludedUnaffected} | ${ci(g.welchLo, g.welchHi)} | ${ci(g.bootLo, g.bootHi)} | ${g.verdict} |`);
  }
  L.push('');
  L.push('P&L is realised and gross of charges as stored in the app ledgers (trade_trackers / trades). The mechanical baseline (first 15m close beyond the prior 4 bars, stop 1 × ATR = mean 15m true range of the prior 56 bars, else session-end exit, one entry per underlying per session, sessions with < 20 bars skipped) is in R = multiples of that ATR, without costs; it shows whether the window itself is worse for a plain breakout, independent of the app\'s judgement.', '');
  L.push('## Events', '');
  L.push('| Event | Starts | Affects | App entries inside | Baseline entries inside | Baseline mean R inside |', '|---|---|---|---|---|---|');
  for (const e of r.events) {
    L.push(`| ${e.title} (${e.kind}) | ${istStamp(e.startsAt)}${e.past ? '' : ' (upcoming)'} | ${e.affects.length > 4 ? `${e.affects.length} underlyings` : e.affects.join(', ')} | ${e.appInside} | ${e.baselineInside} | ${f(e.baselineMeanR, 'R')} |`);
  }
  L.push('');
  L.push('## Candle coverage (15m bars built from candles_1m, session only)', '');
  L.push('| Underlying | 15m bars | From | To |', '|---|---|---|---|');
  for (const b of r.barsUnderlyings) L.push(`| ${b.u} | ${b.bars} | ${b.from} | ${b.to} |`);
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
    console.error('usage: news-event-backtest.ts --print-sql [--since YYYY-MM-DD] | --data <export.json> --out <report.md>');
    return 1;
  }
  const res = runBacktest(parseExport(readFileSync(data, 'utf8')));
  writeFileSync(out, renderReport(res));
  for (const g of res.groups) console.log(`${g.name}: inside n=${g.inside.n} mean=${f(g.inside.mean, g.unit)} | outside n=${g.outside.n} mean=${f(g.outside.mean, g.unit)} → ${g.verdict}`);
  console.log(`wrote ${out}`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
