/**
 * PLAN REPLAY (M1 Task 18, spec 2026-11-30-supreme-trader-design.md). Offline and READ-ONLY: replays the M1 plan CODE
 * rules (RANGE + TREND_PULLBACK, trail on the underlying's 15m structure, WAIT_FOR on closed 15m bars, re-entry limits,
 * hard Rs cap, CAP_INSIDE_NOISE) on November 2026 15m bars. Never touches a database or the broker.
 *
 *   npx tsx apps/api/scripts/plan-replay.ts --print-sql > export.sql
 *   ssh -i ~/.ssh/grw_oracle root@157.10.98.70 "docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' grw-postgres psql -U grw -d grw -At" < export.sql > export.psv
 *   npx tsx apps/api/scripts/plan-replay.ts export.psv --out docs/reviews/2026-12-01-plan-replay.md
 *
 * BARS. 15m only, built with the DATED analysis cut: index / MCX lines are rolled from candles_1m with
 * rollToAnalysisBuckets (NSE/BSE 09:15–15:15 while the 15:15 closing-auction regime applies, i.e. no 15:15–15:29 bars
 * before 2026-12-07; MCX 09:00–23:55); LUPIN-EQ / MAZDOCK-EQ / the NIFTY 25800CE contract come from the broker's 15m
 * cache (`candles`, timeframe 15m — candles_1m only holds them from 11-25 / 11-30) filtered by analysisSessionOnlyBars.
 * A bucket still forming at export time is dropped.
 *
 * SIZING (fixed before the run): every order = 1 lot of an ATM OPTION proxy, delta 0.5, premium proxy 0.5 % of the
 * underlying (charges only). Rs per point per lot = lotSize x MCX value factor (prod instruments 2026-12-01):
 * NIFTY 65, BANKNIFTY 30, SENSEX 20, LUPIN 425, MAZDOCK 225, CRUDEOIL 100, GOLD traded as GOLDM (100 g lot, Rs 10/pt).
 * Hard cap Rs 2,000 per order; re-entries 4 per plan, stop after 3 losing; TREND retest window 8 bars.
 *
 * PASS RULE (stated before the run; ONE setting, no tuning on this data): per setup, on the November sessions
 * (2026-11-02..2026-11-30) with the shipped rules (1 lot, CAP_INSIDE_NOISE applied):
 *   trades >= 20  AND  net Rs after charges > 0  AND  net Rs > 0 with the single best trade removed  ⇒ PASS;
 *   fewer than 20 trades ⇒ INSUFFICIENT (NO-GO); otherwise FAIL (NO-GO).
 * The 2-lot and rule-off runs are information for the CAP_INSIDE_NOISE question, never used to pick a setting.
 */
import { readFileSync, writeFileSync } from 'fs';
import { istDayOf, rollToAnalysisBuckets, analysisSessionOnlyBars } from '../src/modules/exit-discipline/session-bars';
import { n15Of } from '../src/modules/trade-plans/domain/structure';
import { BAR_MS, type Bar15 } from '../src/modules/trade-plans/domain/plan.types';
import { replayDayDetailed, type ReplayDayResult, type ReplayTrade } from '../src/modules/trade-plans/replay/plan-replay';

type Spec = { sym: string; exchange: string; perPoint: number; perPointNote: string };
const SPECS: Spec[] = [
  { sym: 'NIFTY', exchange: 'NSE', perPoint: 65, perPointNote: 'NFO lot 65' },
  { sym: 'BANKNIFTY', exchange: 'NSE', perPoint: 30, perPointNote: 'NFO lot 30' },
  { sym: 'SENSEX', exchange: 'BSE', perPoint: 20, perPointNote: 'BFO lot 20' },
  { sym: 'CRUDEOIL', exchange: 'MCX', perPoint: 100, perPointNote: '100 bbl, factor 1' },
  { sym: 'GOLD', exchange: 'MCX', perPoint: 10, perPointNote: 'as GOLDM: lotSize 100 x factor 0.1' },
  { sym: 'LUPIN', exchange: 'NSE', perPoint: 425, perPointNote: 'NFO lot 425' },
  { sym: 'MAZDOCK', exchange: 'NSE', perPoint: 225, perPointNote: 'NFO lot 225' },
];
const CONTRACT = 'NIFTY01DEC2625800CE';
const RISK = 2000;
const DELTA = 0.5;
const PREMIUM_PCT = 0.005;
const MAX_REENTRIES = 4;
const NOV_FROM = '2026-11-02';
const NOV_TO = '2026-11-30';

export const EXPORT_SQL = `-- plan-replay export (READ-ONLY). One '|' row per line: kind|... ; timestamps epoch ms.
SELECT concat_ws('|','NOW',(extract(epoch from now())*1000)::bigint);
-- 1m rows of index / MCX lines (rolled to 15m analysis buckets in the script). CRUDEOIL rolls Nov -> Dec contract after 11-19 IST.
SELECT concat_ws('|','M1',s.sym,c.exchange,c.token,(extract(epoch from c.ts)*1000)::bigint,c.open,c.high,c.low,c.close)
FROM candles_1m c JOIN (VALUES
  ('NIFTY','NSE','99926000','2026-10-27'::date,'2026-12-01'::date),
  ('BANKNIFTY','NSE','99926009','2026-10-27','2026-12-01'),
  ('SENSEX','BSE','99919000','2026-10-27','2026-12-01'),
  ('CRUDEOIL','MCX','573422','2026-10-27','2026-11-19'),
  ('CRUDEOIL','MCX','576264','2026-11-20','2026-12-01'),
  ('GOLD','MCX','495213','2026-10-27','2026-12-01'),
  ('LUPIN','NSE','10440','2026-11-30','2026-12-01'),
  ('MAZDOCK','NSE','509','2026-11-25','2026-12-01')
) AS s(sym,exchange,token,d0,d1) ON c.exchange=s.exchange AND c.token=s.token
WHERE c.ts >= '2026-10-26 18:30+00' AND c.ts < '2026-12-01 18:30+00'
  AND (c.ts AT TIME ZONE 'Asia/Kolkata')::date BETWEEN s.d0 AND s.d1
ORDER BY 1;
-- broker 15m cache (timestamp w/o tz = UTC): the stock lines ONLY before candles_1m holds them (LUPIN 11-30, MAZDOCK 11-25),
-- and the 12-01 NIFTY 25800CE contract. The cache can hold a bar saved while still forming (see CACHECHK).
SELECT concat_ws('|','B15',CASE WHEN i.symbol='LUPIN-EQ' THEN 'LUPIN' WHEN i.symbol='MAZDOCK-EQ' THEN 'MAZDOCK' ELSE i.symbol END,
  i.exchange,i.token,(extract(epoch from c."timestamp")*1000)::bigint,c.open,c.high,c.low,c.close)
FROM candles c JOIN instruments i ON i.id=c."instrumentId"
WHERE c.timeframe='15m' AND c."timestamp" >= '2026-10-26 18:30' AND c."timestamp" < '2026-12-01 18:30'
  AND ((i.exchange='NSE' AND i.symbol='LUPIN-EQ' AND c."timestamp" < '2026-11-29 18:30')
    OR (i.exchange='NSE' AND i.symbol='MAZDOCK-EQ' AND c."timestamp" < '2026-11-24 18:30')
    OR (i.exchange='NFO' AND i.symbol='${CONTRACT}'))
ORDER BY 1;
-- cache vs candles_1m on the overlap (analysis session): buckets compared, buckets differing by > 0.05% in H, L or C.
WITH m AS (
  SELECT token, to_timestamp(floor(extract(epoch from ts)/900)*900) b, max(high) h, min(low) l, (array_agg(close ORDER BY ts DESC))[1] c
  FROM candles_1m WHERE exchange='NSE' AND token IN ('10440','509') AND ts >= '2026-11-25 03:45+00' AND ts < '2026-12-01 18:30+00'
    AND (ts AT TIME ZONE 'Asia/Kolkata')::time >= '09:15' AND (ts AT TIME ZONE 'Asia/Kolkata')::time < '15:15'
  GROUP BY 1,2),
k AS (SELECT i.token, (c."timestamp" AT TIME ZONE 'UTC') b, c.high h, c.low l, c.close cl FROM candles c JOIN instruments i ON i.id=c."instrumentId"
  WHERE c.timeframe='15m' AND i.exchange='NSE' AND i.symbol IN ('LUPIN-EQ','MAZDOCK-EQ') AND c."timestamp" >= '2026-11-25 03:45')
SELECT concat_ws('|','CACHECHK',CASE m.token WHEN '10440' THEN 'LUPIN' ELSE 'MAZDOCK' END,count(*),
  sum(CASE WHEN abs(m.c-k.cl) > 0.0005*m.c OR abs(m.h-k.h) > 0.0005*m.c OR abs(m.l-k.l) > 0.0005*m.c THEN 1 ELSE 0 END))
FROM m JOIN k ON k.token=m.token AND k.b=m.b GROUP BY m.token ORDER BY 1;
-- legacy re-entry watch paper record, November (trades.pnl is GROSS by design).
SELECT concat_ws('|','LEGACY',r.underlying,count(*),sum(CASE WHEN t.pnl>0 THEN 1 ELSE 0 END),round(sum(t.pnl)::numeric,2))
FROM trades t JOIN reentry_watch_decisions r ON r.trade_id=t.id
WHERE t.strategy='REENTRY_WATCH' AND t."isPaperTrade" AND t.status='CLOSED'
  AND t."entryTime" >= '2026-11-01 18:30' AND t."entryTime" < '2026-11-30 18:30'
GROUP BY r.underlying ORDER BY 1;
-- legacy SIGNALs per underlying per IST day and how many the AI entry judge vetoed.
SELECT concat_ws('|','VETO',underlying,(at AT TIME ZONE 'Asia/Kolkata')::date,count(*),sum(CASE WHEN limit_hit='JUDGE' THEN 1 ELSE 0 END),sum(CASE WHEN trade_id IS NOT NULL THEN 1 ELSE 0 END))
FROM reentry_watch_decisions WHERE action='SIGNAL' AND at >= '2026-11-01 18:30+00' AND at < '2026-12-01 18:30+00'
GROUP BY underlying,(at AT TIME ZONE 'Asia/Kolkata')::date ORDER BY 1;
`;

// ---------------------------------------------------------------------------------------------------------------
type Series = { sym: string; exchange: string; bars: Bar15[]; thinBuckets: number; cacheDays: Set<string> };
type Legacy = { underlying: string; n: number; wins: number; gross: number };
type Veto = { underlying: string; day: string; signals: number; judge: number; traded: number };

const ymdOfDay = (d: number): string => new Date(d * 86_400_000).toISOString().slice(0, 10);
const istYmd = (ts: number): string => ymdOfDay(istDayOf(ts));
const istHm = (ts: number): string => new Date(ts + 330 * 60_000).toISOString().slice(11, 16);
const rs = (x: number): string => `${x < 0 ? '−' : ''}Rs ${Math.abs(Math.round(x)).toLocaleString('en-IN')}`;
const pct = (a: number, b: number): string => (b ? `${Math.round((100 * a) / b)}%` : '—');

type CacheChk = { sym: string; compared: number; differing: number };
function parse(path: string): { now: number; series: Map<string, Series>; contract: Bar15[]; legacy: Legacy[]; veto: Veto[]; cacheChk: CacheChk[] } {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter((l) => l.includes('|'));
  let now = Date.now();
  const m1 = new Map<string, { exchange: string; byToken: Map<string, Bar15[]> }>();
  const b15 = new Map<string, { exchange: string; bars: Bar15[] }>();
  const legacy: Legacy[] = [];
  const veto: Veto[] = [];
  const cacheChk: CacheChk[] = [];
  for (const l of lines) {
    const f = l.split('|');
    if (f[0] === 'NOW') now = Number(f[1]);
    else if (f[0] === 'M1' || f[0] === 'B15') {
      const [, sym, exchange, token, ts, o, h, lo, c] = f;
      const bar = { ts: Number(ts), open: Number(o), high: Number(h), low: Number(lo), close: Number(c) };
      if (f[0] === 'M1') {
        const e = m1.get(sym) ?? { exchange, byToken: new Map() };
        e.byToken.set(token, [...(e.byToken.get(token) ?? []), bar]);
        m1.set(sym, e);
      } else {
        const e = b15.get(sym) ?? { exchange, bars: [] };
        e.bars.push(bar);
        b15.set(sym, e);
      }
    } else if (f[0] === 'LEGACY') legacy.push({ underlying: f[1], n: Number(f[2]), wins: Number(f[3]), gross: Number(f[4]) });
    else if (f[0] === 'CACHECHK') cacheChk.push({ sym: f[1], compared: Number(f[2]), differing: Number(f[3]) });
    else if (f[0] === 'VETO') veto.push({ underlying: f[1], day: f[2], signals: Number(f[3]), judge: Number(f[4]), traded: Number(f[5]) });
  }
  const closed = (bars: Bar15[]): Bar15[] => bars.filter((b) => b.ts + BAR_MS <= now);
  const series = new Map<string, Series>();
  for (const [sym, e] of m1) {
    const bars: Bar15[] = [];
    let thin = 0;
    // each contract rolled on its own (a bucket never mixes two contracts)
    for (const [, rows] of e.byToken) {
      const rolled = rollToAnalysisBuckets(rows, e.exchange, 15);
      const lastMinute = Math.max(...rows.map((r) => r.ts));
      for (const b of rolled) {
        if (b.ts + BAR_MS > Math.min(now, lastMinute + 60_000 + 1)) continue; // forming / cut-off bucket
        const n = rows.filter((r) => r.ts >= b.ts && r.ts < b.ts + BAR_MS).length;
        if (n < 10) thin++;
        bars.push({ ts: b.ts, open: b.open, high: b.high, low: b.low, close: b.close });
      }
    }
    bars.sort((a, b) => a.ts - b.ts);
    series.set(sym, { sym, exchange: e.exchange, bars, thinBuckets: thin, cacheDays: new Set() });
  }
  let contract: Bar15[] = [];
  for (const [sym, e] of b15) {
    const bars = closed(analysisSessionOnlyBars(e.bars.sort((a, b) => a.ts - b.ts), e.exchange, 15));
    if (sym === CONTRACT) {
      contract = bars;
      continue;
    }
    // stock lines: the cache fills only the sessions candles_1m does not hold
    const s = series.get(sym) ?? { sym, exchange: e.exchange, bars: [], thinBuckets: 0, cacheDays: new Set<string>() };
    const have = new Set(s.bars.map((b) => istYmd(b.ts)));
    const add = bars.filter((b) => !have.has(istYmd(b.ts)));
    for (const b of add) s.cacheDays.add(istYmd(b.ts));
    s.bars = [...s.bars, ...add].sort((a, b) => a.ts - b.ts);
    series.set(sym, s);
  }
  return { now, series, contract, legacy, veto, cacheChk };
}

type Row = ReplayTrade & { sym: string; day: string; expiry: boolean; cache: boolean };
type DayRun = { sym: string; day: string; res: ReplayDayResult };

/** Weekly expiry days: NIFTY Tuesday, SENSEX Thursday (moved to the previous session when that day has no bars). */
function expiryDays(days: string[], weekday: number): Set<string> {
  const have = new Set(days);
  const out = new Set<string>();
  for (let d = Date.UTC(2026, 10, 1); d <= Date.UTC(2026, 11, 1); d += 86_400_000) {
    if (new Date(d).getUTCDay() !== weekday) continue;
    let x = d;
    while (!have.has(new Date(x).toISOString().slice(0, 10)) && x > d - 4 * 86_400_000) x -= 86_400_000;
    const ymd = new Date(x).toISOString().slice(0, 10);
    if (have.has(ymd)) out.add(ymd);
  }
  return out;
}

function runAll(series: Map<string, Series>, contract: Bar15[], opts: { lots: number; applyCapNoiseRule: boolean }): { rows: Row[]; days: DayRun[] } {
  const rows: Row[] = [];
  const days: DayRun[] = [];
  for (const spec of SPECS) {
    const s = series.get(spec.sym);
    if (!s) continue;
    const byDay = new Map<string, Bar15[]>();
    for (const b of s.bars) byDay.set(istYmd(b.ts), [...(byDay.get(istYmd(b.ts)) ?? []), b]);
    const dayList = [...byDay.keys()].sort();
    const exp = spec.sym === 'NIFTY' ? expiryDays(dayList, 2) : spec.sym === 'SENSEX' ? expiryDays(dayList, 4) : new Set<string>();
    for (const day of dayList) {
      if (day < NOV_FROM) continue;
      const bars = byDay.get(day)!;
      if (bars.length < 8) continue;
      const prior = s.bars.filter((b) => b.ts < bars[0].ts).slice(-20);
      const contractBars = spec.sym === 'NIFTY' && day === '2026-12-01' && contract.length ? contract.filter((b) => istYmd(b.ts) === day) : undefined;
      const res = replayDayDetailed({
        underlying: spec.sym,
        bars,
        priorBars: prior,
        contractBars,
        exchange: s.exchange,
        lotQty: spec.perPoint,
        riskRupees: RISK,
        maxReentries: MAX_REENTRIES,
        lots: opts.lots,
        delta: DELTA,
        premium: Math.round(bars[0].open * PREMIUM_PCT * 100) / 100,
        applyCapNoiseRule: opts.applyCapNoiseRule,
      });
      days.push({ sym: spec.sym, day, res });
      for (const t of res.trades) rows.push({ ...t, sym: spec.sym, day, expiry: exp.has(day), cache: s.cacheDays.has(day) });
    }
  }
  return { rows, days };
}

type Agg = { n: number; wins: number; gross: number; charges: number; net: number; best: number; n15: number };
function agg(rows: Row[]): Agg {
  const a: Agg = { n: rows.length, wins: 0, gross: 0, charges: 0, net: 0, best: Number.NEGATIVE_INFINITY, n15: 0 };
  for (const t of rows) {
    if (t.netRupees > 0) a.wins++;
    a.gross += t.pnlRupees;
    a.charges += t.charges;
    a.net += t.netRupees;
    a.n15 += t.pnlUnderlyingN15;
    a.best = Math.max(a.best, t.netRupees);
  }
  if (!rows.length) a.best = 0;
  return a;
}
const aggLine = (label: string, a: Agg): string =>
  `| ${label} | ${a.n} | ${pct(a.wins, a.n)} | ${rs(a.gross)} | ${rs(a.charges)} | **${rs(a.net)}** | ${a.n ? (a.n15 / a.n).toFixed(2) : '—'} |`;
const AGG_HEAD = '| | trades | win (net>0) | gross | charges | net | avg N15 |\n|---|---|---|---|---|---|---|';

function verdict(a: Agg): string {
  if (a.n < 20) return `INSUFFICIENT (${a.n} trades < 20) — NO-GO`;
  const pass = a.net > 0 && a.net - a.best > 0;
  return pass ? 'PASS' : `FAIL — NO-GO (net ${rs(a.net)}, without best trade ${rs(a.net - a.best)})`;
}

function tradeTable(rows: Row[]): string {
  if (!rows.length) return '_no trades_\n';
  const head = '| sym | day | setup | dir | entry (IST) | entry | exit (IST) | exit | reason | SL / eff. | N15 | cap dist | noise | inside 1L/2L | re-entry | N15 P&L | net |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|';
  const body = rows
    .map(
      (t) =>
        `| ${t.sym} | ${t.day.slice(5)} | ${t.setup} | ${t.direction} | ${istHm(t.entryTs)} | ${t.entry} | ${istHm(t.exitTs)} | ${t.exit} | ${t.reason} | ${t.sl} / ${t.slEffective} | ${t.n15} | ${t.capDistance} | ${t.noiseUnit ?? '—'} ${t.noiseBasis === 'PREMIUM_N15' ? '(prem)' : ''} | ${t.capInsideNoise ? 'Y' : 'n'}/${t.capInsideNoise2Lots ? 'Y' : 'n'} | ${t.isReentry ? 'Y' : ''} | ${t.pnlUnderlyingN15} | ${rs(t.netRupees)} |`,
    )
    .join('\n');
  return `${head}\n${body}\n`;
}

export function buildReport(path: string): string {
  const { now, series, contract, legacy, veto, cacheChk } = parse(path);
  const A = runAll(series, contract, { lots: 1, applyCapNoiseRule: true });
  const B = runAll(series, contract, { lots: 1, applyCapNoiseRule: false });
  const C = runAll(series, contract, { lots: 2, applyCapNoiseRule: true });
  const D = runAll(series, contract, { lots: 2, applyCapNoiseRule: false });
  const nov = (r: Row[]) => r.filter((t) => t.day >= NOV_FROM && t.day <= NOV_TO);
  const a = nov(A.rows);
  const L: string[] = [];
  L.push(`# Plan replay — November 2026 (M1 Task 18)`);
  L.push('');
  L.push(`Generated ${new Date(now).toISOString()} by \`apps/api/scripts/plan-replay.ts\` from a read-only prod export. Code rules only (no AI): RANGE and TREND_PULLBACK (\`apps/api/src/modules/trade-plans/replay/plan-replay.ts\`).`);
  L.push('');
  L.push('## Pass rule (stated before the run)');
  L.push('');
  L.push('Per setup, November sessions 2026-11-02..2026-11-30, shipped rules (1 lot, CAP_INSIDE_NOISE applied): **trades ≥ 20 AND net Rs after charges > 0 AND net > 0 with the single best trade removed ⇒ PASS**; < 20 trades ⇒ INSUFFICIENT (NO-GO); else FAIL (NO-GO). One setting only — nothing was tuned on this data. The 2-lot / rule-off runs below are information.');
  L.push('');
  L.push('## Data');
  L.push('');
  L.push('| line | source | 15m bars | sessions replayed | thin buckets (<10 one-minute rows) | first | last |\n|---|---|---|---|---|---|---|');
  for (const spec of SPECS) {
    const s = series.get(spec.sym);
    if (!s) {
      L.push(`| ${spec.sym} | — | 0 | 0 | — | — | — |`);
      continue;
    }
    const sess = A.days.filter((d) => d.sym === spec.sym).length;
    const src = s.cacheDays.size ? `candles_1m → rollToAnalysisBuckets; broker 15m cache for ${s.cacheDays.size} earlier sessions` : 'candles_1m → rollToAnalysisBuckets';
    L.push(`| ${spec.sym} (${s.exchange}) | ${src} | ${s.bars.length} | ${sess} | ${s.thinBuckets} | ${s.bars.length ? istYmd(s.bars[0].ts) : '—'} | ${s.bars.length ? istYmd(s.bars[s.bars.length - 1].ts) : '—'} |`);
  }
  L.push(`| ${CONTRACT} | broker 15m cache | ${contract.length} | (cap check on 12-01 only) | — | ${contract.length ? istYmd(contract[0].ts) : '—'} | ${contract.length ? istYmd(contract[contract.length - 1].ts) : '—'} |`);
  L.push('');
  for (const c of cacheChk) L.push(`Broker 15m cache check, ${c.sym}: ${c.differing} of ${c.compared} overlapping buckets differ from candles_1m by > 0.05% in high, low or close (bars saved while still forming). Cache-built sessions are therefore lower quality; results are shown with and without them.`);
  L.push('');
  L.push(`Sizing: 1 lot ATM option proxy, delta ${DELTA}, premium proxy ${PREMIUM_PCT * 100}% of spot (charges only); Rs/point/lot: ${SPECS.map((s) => `${s.sym} ${s.perPoint} (${s.perPointNote})`).join(', ')}. Cap Rs ${RISK}/order, re-entries ${MAX_REENTRIES}/plan, stop after 3 losing, retest window 8 bars, no entry in the venue's last 30 min, square-off at the last analysis bar.`);
  L.push('');

  L.push('## Result by setup (November, shipped rules)');
  L.push('');
  L.push(AGG_HEAD);
  for (const setup of ['RANGE', 'TREND_PULLBACK'] as const) L.push(aggLine(setup, agg(a.filter((t) => t.setup === setup))));
  L.push(aggLine('ALL', agg(a)));
  for (const setup of ['RANGE', 'TREND_PULLBACK'] as const) L.push(aggLine(`${setup}, excl. broker-cache sessions`, agg(a.filter((t) => t.setup === setup && !t.cache))));
  L.push('');
  for (const setup of ['RANGE', 'TREND_PULLBACK'] as const) L.push(`- **${setup}: ${verdict(agg(a.filter((t) => t.setup === setup)))}** (excl. broker-cache sessions: ${verdict(agg(a.filter((t) => t.setup === setup && !t.cache)))})`);
  L.push('');
  L.push('### By line');
  L.push('');
  L.push(AGG_HEAD);
  for (const spec of SPECS) for (const setup of ['RANGE', 'TREND_PULLBACK'] as const) {
    const r = a.filter((t) => t.sym === spec.sym && t.setup === setup);
    if (r.length) L.push(aggLine(`${spec.sym} ${setup}`, agg(r)));
  }
  L.push('');
  L.push('### Exit reasons');
  L.push('');
  const reasons = new Map<string, Row[]>();
  for (const t of a) reasons.set(`${t.setup} ${t.reason}`, [...(reasons.get(`${t.setup} ${t.reason}`) ?? []), t]);
  L.push(AGG_HEAD);
  for (const [k, r] of [...reasons].sort()) L.push(aggLine(k, agg(r)));
  L.push('');
  L.push('### First entries vs re-entries');
  L.push('');
  L.push(AGG_HEAD);
  L.push(aggLine('first entry', agg(a.filter((t) => !t.isReentry))));
  L.push(aggLine('re-entry', agg(a.filter((t) => t.isReentry))));
  L.push('');
  const refA = A.days.filter((d) => d.day <= NOV_TO).reduce((s, d) => s + d.res.refusedCapNoise, 0);
  const limA = A.days.filter((d) => d.day <= NOV_TO).reduce((s, d) => s + d.res.refusedLimit, 0);
  L.push(`Re-entries refused in this run: CAP_INSIDE_NOISE ${refA}, re-entry count / losing-streak limit ${limA}.`);
  L.push('');

  L.push('## vs the legacy re-entry watch (paper, November)');
  L.push('');
  L.push('| underlying | legacy paper trades | legacy win | legacy GROSS | replay trades (all setups) | replay win | replay gross | replay net |\n|---|---|---|---|---|---|---|---|');
  const lsum = { n: 0, w: 0, g: 0 };
  for (const lg of legacy) {
    lsum.n += lg.n;
    lsum.w += lg.wins;
    lsum.g += lg.gross;
    const r = agg(a.filter((t) => t.sym === lg.underlying));
    L.push(`| ${lg.underlying} | ${lg.n} | ${pct(lg.wins, lg.n)} | ${rs(lg.gross)} | ${r.n} | ${pct(r.wins, r.n)} | ${rs(r.gross)} | ${rs(r.net)} |`);
  }
  const all = agg(a);
  L.push(`| **all** | ${lsum.n} | ${pct(lsum.w, lsum.n)} | ${rs(lsum.g)} | ${all.n} | ${pct(all.wins, all.n)} | ${rs(all.gross)} | ${rs(all.net)} |`);
  L.push('');
  L.push('Legacy figures are `trades.pnl` (GROSS by design, no charges) of closed REENTRY_WATCH paper trades entered in November, each a 1-lot real option fill model of the paper engine; replay figures are the delta-0.5 proxy. Different universes (legacy has SILVER, no stocks) and different sizing — read as a sanity comparison, not a contest.');
  L.push('');

  L.push('## CAP_INSIDE_NOISE — the hard Rs 2,000 cap inside one 15m swing');
  L.push('');
  const b = nov(B.rows);
  const d2 = nov(D.rows);
  const flagged1 = b.filter((t) => t.capInsideNoise);
  const flagged2 = d2.filter((t) => t.capInsideNoise);
  L.push(`Rule (plan-agent-validate.ts): RE_ENTER / ADD refused when the cap, as an underlying distance, is < 1 N15. Underlying basis here: cap distance = 2000 / (Rs per point x lots x delta ${DELTA}).`);
  L.push('');
  L.push('| run | trades taken (rule off) | flagged (cap < 1 N15) | flagged first entries | flagged re-entries (code refuses) | refused with rule on |\n|---|---|---|---|---|---|');
  const refC = C.days.filter((d) => d.day <= NOV_TO).reduce((s, d) => s + d.res.refusedCapNoise, 0);
  L.push(`| 1 lot | ${b.length} | ${flagged1.length} | ${flagged1.filter((t) => !t.isReentry).length} | ${flagged1.filter((t) => t.isReentry).length} | ${refA} |`);
  L.push(`| 2 lots | ${d2.length} | ${flagged2.length} | ${flagged2.filter((t) => !t.isReentry).length} | ${flagged2.filter((t) => t.isReentry).length} | ${refC} |`);
  L.push('');
  L.push('What the flagged trades did (rule off, so they were taken; the cap stop is the tighter of the structural SL and the cap):');
  L.push('');
  L.push(AGG_HEAD);
  L.push(aggLine('1 lot, flagged', agg(flagged1)));
  L.push(aggLine('1 lot, not flagged', agg(b.filter((t) => !t.capInsideNoise))));
  L.push(aggLine('2 lots, flagged', agg(flagged2)));
  L.push(aggLine('2 lots, flagged re-entries', agg(flagged2.filter((t) => t.isReentry))));
  L.push(aggLine('2 lots, not flagged', agg(d2.filter((t) => !t.capInsideNoise))));
  L.push('');
  L.push('By line (rule off):');
  L.push('');
  L.push('| line | 1 lot: trades | 1 lot: flagged | 1 lot: flagged net | 2 lots: trades | 2 lots: flagged | 2 lots: flagged on expiry day | 2 lots: flagged net | 2 lots: CAP_STOP exits among flagged |\n|---|---|---|---|---|---|---|---|---|');
  for (const spec of SPECS) {
    const r1 = b.filter((t) => t.sym === spec.sym);
    const r = d2.filter((t) => t.sym === spec.sym);
    if (!r.length && !r1.length) continue;
    const f1 = r1.filter((t) => t.capInsideNoise);
    const f = r.filter((t) => t.capInsideNoise);
    L.push(`| ${spec.sym} | ${r1.length} | ${f1.length} | ${rs(agg(f1).net)} | ${r.length} | ${f.length} | ${f.filter((t) => t.expiry).length} | ${rs(agg(f).net)} | ${f.filter((t) => t.reason === 'CAP_STOP').length} |`);
  }
  L.push('');
  const niftyExp = d2.filter((t) => t.sym === 'NIFTY' && t.expiry);
  L.push(`NIFTY on its weekly expiry days (2 lots, rule off): ${niftyExp.length} trades, ${niftyExp.filter((t) => t.capInsideNoise).length} flagged. Note: on the underlying basis an ATM option's premium swing on expiry day is understated (gamma) — the 12-01 contract row below measures it on premium directly.`);
  L.push('');
  L.push('Flagged trades, 2 lots (rule off):');
  L.push('');
  L.push(tradeTable(flagged2));

  // ---- named owner cases -------------------------------------------------------------------------------------
  L.push('## Named owner cases');
  L.push('');
  const allA = A.rows;
  L.push('### NIFTY 2026-11-30 (the legacy judge vetoed re-entries 25x)');
  L.push('');
  const v = veto.find((x) => x.underlying === 'NIFTY' && x.day === '2026-11-30');
  L.push(v ? `Legacy re-entry watch that day: ${v.signals} SIGNAL rows, ${v.judge} vetoed by the AI entry judge, ${v.traded} paper trades opened.` : 'Legacy: no SIGNAL rows found.');
  L.push('');
  const dn = A.days.find((d) => d.sym === 'NIFTY' && d.day === '2026-11-30');
  if (dn) {
    L.push(`Ranges read: ${dn.res.ranges.map((r) => `${istHm(r.ts)} ${r.range.low}–${r.range.high} (N15 ${r.n15})`).join('; ') || 'none'}. Breaks: ${dn.res.breaks.map((x) => `${istHm(x.ts)} ${x.direction} ${x.level}`).join('; ') || 'none'}.`);
    L.push('');
  }
  L.push(tradeTable(allA.filter((t) => t.sym === 'NIFTY' && t.day === '2026-11-30')));
  const n30 = (series.get('NIFTY')?.bars ?? []).filter((x) => istYmd(x.ts) === '2026-11-30');
  if (n30.length) {
    L.push('NIFTY 15m bars 2026-11-30 (analysis session):');
    L.push('');
    L.push('| bar (IST) | low | high | close |\n|---|---|---|---|');
    for (const x of n30) L.push(`| ${istHm(x.ts)} | ${x.low} | ${x.high} | ${x.close} |`);
    L.push('');
  }
  L.push('### LUPIN 2026-11-30 (owner: range 2092–2106.7, breakout 13:45)');
  L.push('');
  const dl = A.days.find((d) => d.sym === 'LUPIN' && d.day === '2026-11-30');
  if (dl) {
    L.push(`Ranges read: ${dl.res.ranges.map((r) => `${istHm(r.ts)} ${r.range.low}–${r.range.high} (touches ${r.range.touchesLow}/${r.range.touchesHigh}, N15 ${r.n15})`).join('; ') || 'none'}. Breaks: ${dl.res.breaks.map((x) => `${istHm(x.ts)} ${x.direction} ${x.level}`).join('; ') || 'none'}.`);
    L.push('');
  } else L.push('No LUPIN bars for 2026-11-30.\n');
  L.push(tradeTable(allA.filter((t) => t.sym === 'LUPIN' && t.day === '2026-11-30')));
  L.push(`### NIFTY 25800CE 2026-12-01 14:11–14:20 (expiry day, 2 lots)`);
  L.push('');
  const cday = contract.filter((b2) => istYmd(b2.ts) === '2026-12-01');
  if (cday.length) {
    L.push('| 15m bar (IST) | open | high | low | close | range |\n|---|---|---|---|---|---|');
    for (const x of cday.filter((x) => istHm(x.ts) >= '13:30')) L.push(`| ${istHm(x.ts)} | ${x.open} | ${x.high} | ${x.low} | ${x.close} | ${Math.round((x.high - x.low) * 100) / 100} |`);
    L.push('');
    const upTo = (hm: string) => cday.filter((x) => istHm(x.ts) < hm);
    for (const hm of ['14:00', '14:15', '14:30']) {
      const pn = n15Of(upTo(hm));
      L.push(`- premium N15 on bars closed by ${hm}: ${pn === null ? '—' : pn.toFixed(2)}; cap as premium distance: 1 lot ${(RISK / 65).toFixed(2)}, 2 lots ${(RISK / 130).toFixed(2)} ⇒ ${pn === null ? '—' : `1 lot ${RISK / 65 < pn ? 'INSIDE' : 'outside'}, 2 lots ${RISK / 130 < pn ? 'INSIDE' : 'outside'} the noise`}`);
    }
    L.push('');
  } else L.push('No contract bars for 12-01.\n');
  L.push('NIFTY 12-01 replay (cap judged on the CONTRACT premium N15), 1 lot and 2 lots:');
  L.push('');
  const n12 = (r: Row[]) => r.filter((t) => t.sym === 'NIFTY' && t.day === '2026-12-01');
  L.push(tradeTable([...n12(A.rows), ...n12(C.rows).map((t) => ({ ...t, sym: 'NIFTY x2' }))]));
  const d12 = A.days.find((d) => d.sym === 'NIFTY' && d.day === '2026-12-01');
  if (d12) L.push(`Ranges read 12-01: ${d12.res.ranges.map((r) => `${istHm(r.ts)} ${r.range.low}–${r.range.high}`).join('; ') || 'none'}; breaks: ${d12.res.breaks.map((x) => `${istHm(x.ts)} ${x.direction} ${x.level}`).join('; ') || 'none'}; refused CAP_INSIDE_NOISE (1 lot) ${d12.res.refusedCapNoise}.\n`);
  L.push('## Every November trade (shipped rules)');
  L.push('');
  L.push(tradeTable(a));
  return L.join('\n');
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--print-sql')) {
    process.stdout.write(EXPORT_SQL);
  } else {
    const file = args.find((x) => !x.startsWith('--'));
    if (!file) throw new Error('usage: plan-replay.ts <export.psv> [--out report.md] | --print-sql');
    const md = buildReport(file);
    const oi = args.indexOf('--out');
    if (oi >= 0 && args[oi + 1]) writeFileSync(args[oi + 1], md);
    else process.stdout.write(md);
  }
}
