/**
 * FLOOR N15 REPLAY (M0 fix F8, spec 2026-11-30-supreme-trader-design.md §9a.8). Offline: reads a JSON fixture dumped
 * read-only from prod, never touches a database or the broker, writes markdown to stdout.
 *
 *   npx tsx apps/api/scripts/floor-n15-replay.ts --print-sql > export.sql          # the read-only export
 *   ssh … "docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' grw-postgres psql -U grw -d grw -At" < export.sql > fixture.json
 *   npx tsx apps/api/scripts/floor-n15-replay.ts fixture.json [--ceilings CLASS:₹,...] > replay.md
 *
 * THE QUESTION. Every November live floor / profit-lock exit that FILLED (one per position, ai_exit_executions FILLED
 * whose verdict is FLOOR_HARD_EXIT GREEN_TO_RED / FLOOR_BREAK_GREEN / HWM_UNDERLYING_MOVE, or TARGET_LADDER
 * TARGET_TRAIL): would FLOOR_CONFIRM_BASIS=n15 have held it, and what would that have been worth?
 *
 * AT THE TRIP (the verdict's own packet): adverse = the underlying's move against the position from its best point
 * (money.anchors.best.underlying → position.underlyingLtp), N15 = n15FromBars on the underlying's 15-minute buckets
 * closed by the decision (the cycle's own read). The n15 rule holds the trip when adverse < FLOOR_NOISE_CONFIRM_N (1.0)
 * × N15 — for a floor rule always, for a ladder trip only when it is the PROFIT LOCK's (the reason names the lock and
 * the premium is not through the target-stage stop). Unmeasurable (no best point / no N15) ⇒ the same exit.
 *
 * A HELD TRIP IS WALKED (15-minute windows from the decision; nothing decided on 1-minute bars — they are only rolled):
 *   1. HARD LOSS CAP — the window's adverse extreme touching net ≤ −cap exits at the price where net = −cap (at the
 *      window open when it opens through it). Cap/limit from lossLimitForTrade with HARD_LOSS_EXIT_RUPEES=2000 and
 *      HARD_LOSS_CEILING_BY_CLASS (--ceilings), as prod.
 *   2. At the window close, the hard-loss band (hardLossReading, N15, from the best point) ⇒ exit at the close.
 *   3. At the window close, the premium still through the trip's stop (the floor / the ladder stop on the packet, held
 *      fixed) AND the underlying ≥ 1 N15 against from the best ⇒ the n15 trip: exit at the close (N15_CONFIRMED).
 *   4. Otherwise the walk ends at the last close ≤ decision + 60 min (MARK_60) or the session's last bar (SESSION_END).
 * Approximations (stated in the review): the floor and the best point are held fixed during the walk (a new best would
 * ratchet both up); the 20-s two-read confirm and an AI EXIT_NOW during the walk are not modelled.
 *
 * VALUE: ₹ = net after charges (trade-sentinel/charges.ts estimateCharges, the app's round-trip charge model).
 * saved = alt net − actual net (actual = the executor's fill). PASS (§9a.8): ≥ 30 trips AND Σ saved ≥ ₹0;
 * fewer than 30 trips ⇒ INSUFFICIENT — NO-GO.
 */
import { readFileSync } from 'fs';
import { contractValueFactor } from '@td/shared';
import { lossLimitForTrade } from '../src/common/utils/loss-limit';
import { n15FromBars } from '../src/modules/exit-discipline/cut-loss-yardstick';
import { exposureOf } from '../src/modules/exit-discipline/exposure';
import { hardLossConfig, hardLossReading, underlyingAgainst } from '../src/modules/exit-discipline/hard-floor';
import type { MinuteBar } from '../src/modules/exit-discipline/types';
import { estimateCharges, segmentFor, type Segment } from '../src/modules/trade-sentinel/charges';

type Env = Record<string, string | undefined>;
/** [epoch ms, open, high, low, close] */
type RawBar = [number, number, number, number, number];

export interface TripFixture {
  execId: string;
  trackerId: string;
  symbol: string;
  exchange: string;
  reason: string;
  decisionAt: string;
  fillAt: string | null;
  fillPrice: number;
  side: 'LONG' | 'SHORT';
  qty: number;
  entryPrice: number;
  ltp: number | null;
  underlyingNow: number | null;
  bestUnderlying: number | null;
  floorPrice: number | null;
  ladder: { stop: number | null; stage: number | null; targets: number[] | null; entry: number | null } | null;
  underlyingRef: { exchange: string; token: string } | null;
  contract1m: RawBar[];
  underlying1m: RawBar[];
  underlying15m: RawBar[];
}

export const N15_REPLAY_CONFIRM_N = 1.0;
export const N15_REPLAY_HORIZON_MIN = 60;
export const N15_REPLAY_MIN_TRIPS = 30;
export const N15_REPLAY_DEFAULT_CEILINGS = 'INDEX_OPT:5000,STOCK_OPT:5000,GOLD:7500,SILVER:7500,MCX:5000';

const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const r2 = (x: number) => Math.round(x * 100) / 100;
const toBar = (b: RawBar): MinuteBar => ({ ts: b[0], open: b[1], high: b[2], low: b[3], close: b[4] });
const istHm = (ms: number) => new Date(ms + 5.5 * 3_600_000).toISOString().slice(11, 16);
const istDay = (ms: number) => new Date(ms + 5.5 * 3_600_000).toISOString().slice(0, 10);

export type TripRule = 'GREEN_TO_RED' | 'FLOOR_BREAK_GREEN' | 'HWM_UNDERLYING_MOVE' | 'TARGET_TRAIL';
export function ruleOf(reason: string): TripRule | null {
  const m = /^(?:FLOOR_HARD_EXIT|TARGET_LADDER) \(code rule, not a judgement\) (GREEN_TO_RED|FLOOR_BREAK_GREEN|HWM_UNDERLYING_MOVE|TARGET_TRAIL):/.exec(reason);
  return m ? (m[1] as TripRule) : null;
}

/** A ladder trip is the profit lock's when its reason names the lock and the premium is not through the target-stage stop. */
export function isLockTrip(t: Pick<TripFixture, 'reason' | 'ladder' | 'side' | 'entryPrice' | 'ltp'>): boolean {
  if (!/\(profit lock/.test(t.reason) && !/; profit lock/.test(t.reason)) return false;
  const k = t.ladder?.stage ?? 0;
  if (k <= 0) return true;
  const ts = t.ladder?.targets ?? [];
  if (ts.length === 1) return false; // one-target noise trail: not the lock's, never held (conservative)
  const stage = k === 1 ? t.entryPrice : ts[k - 2];
  const ltp = t.ltp ?? NaN;
  if (!fin(stage) || !fin(ltp)) return false;
  return t.side === 'LONG' ? ltp > stage : ltp < stage;
}

export interface TripResult {
  t: TripFixture;
  rule: TripRule | null;
  adverse: number | null;
  n15: number | null;
  adverseN15: number | null;
  /** SAME = n15 exits too; HELD = n15 holds it (walked); UNREPLAYABLE = held but no bars to walk. */
  decision: 'SAME' | 'HELD' | 'UNREPLAYABLE';
  why: string;
  altExit: number;
  altAt: number | null;
  altHow: string;
  netActual: number;
  netAlt: number;
  saved: number;
}

function net(seg: Segment, side: 'LONG' | 'SHORT', entry: number, exit: number, qty: number, vf: number): number {
  const gross = (side === 'LONG' ? exit - entry : entry - exit) * qty * vf;
  return gross - estimateCharges({ segment: seg, entryPrice: entry, exitPrice: exit, qty, side, valueFactor: vf });
}

/** The exit price at which net P&L = −cap (charges evaluated at the solved price; one refinement). */
function priceAtLoss(seg: Segment, side: 'LONG' | 'SHORT', entry: number, qty: number, vf: number, cap: number): number {
  let p = entry;
  for (let i = 0; i < 3; i++) {
    const ch = estimateCharges({ segment: seg, entryPrice: entry, exitPrice: p, qty, side, valueFactor: vf });
    p = side === 'LONG' ? entry - (cap - ch) / (qty * vf) : entry + (cap - ch) / (qty * vf);
  }
  return Math.max(0, r2(p));
}

/**
 * `checkEvery`: when steps 2–3 (the hard-loss band, the n15 trip) are evaluated. `window` (the default, the headline
 * result): at each 15-minute window close. `bar` (SENSITIVITY, review 2026-12-01): at every 1-minute bar close inside
 * the window — it models the live code checking on every ~30-s cycle pass (the rule itself is still read in N15; this
 * is not a 1-minute decision rule). Step 1 (the cap) is checked on every bar in both.
 */
export type CheckEvery = 'window' | 'bar';

export function replayTrip(t: TripFixture, env: Env, checkEvery: CheckEvery = 'window'): TripResult {
  const rule = ruleOf(t.reason);
  const vf = contractValueFactor(t.exchange, t.symbol);
  const seg = segmentFor({ exchange: t.exchange, symbol: t.symbol, kind: 'POSITION' });
  const qty = Math.abs(t.qty);
  const netActual = net(seg, t.side, t.entryPrice, t.fillPrice, qty, vf);
  const t0 = Date.parse(t.decisionAt);
  const exposure = exposureOf(t.symbol, t.side);
  const u15 = t.underlying15m.map(toBar);
  const uEx = t.underlyingRef?.exchange ?? null;
  const n15At = (ms: number) => n15FromBars(u15, uEx, ms)?.n ?? null;
  const n15 = n15At(t0);
  const adverse = underlyingAgainst(exposure, t.bestUnderlying, t.underlyingNow);
  const adverseN15 = adverse !== null && n15 !== null ? r2(adverse / n15) : null;
  const same = (why: string): TripResult => ({
    t, rule, adverse, n15, adverseN15, decision: 'SAME', why, altExit: t.fillPrice, altAt: null, altHow: 'ACTUAL', netActual, netAlt: netActual, saved: 0,
  });
  if (rule === null) return same('rule not recognised');
  const applies = rule === 'TARGET_TRAIL' ? isLockTrip(t) : true;
  if (!applies) return same('target-stage stop (never held)');
  if (adverse === null || n15 === null) return same(adverse === null ? 'no best point / underlying (unmeasurable ⇒ same exit)' : 'no N15 (⇒ the 1-minute confirm, today)');
  if (adverse >= N15_REPLAY_CONFIRM_N * n15 - 1e-9) return same(`underlying ${adverseN15} N15 against ⇒ n15 exits too`);

  // HELD: walk 15-minute windows from the decision.
  const stop = rule === 'TARGET_TRAIL' ? t.ladder?.stop ?? null : t.floorPrice;
  const c1 = t.contract1m.map(toBar).filter((b) => b.ts >= Math.floor(t0 / 60_000) * 60_000 + 60_000).sort((a, b) => a.ts - b.ts);
  const u1 = t.underlying1m.map(toBar).sort((a, b) => a.ts - b.ts);
  const horizon = t0 + N15_REPLAY_HORIZON_MIN * 60_000;
  const inHorizon = c1.filter((b) => b.ts < horizon && istDay(b.ts) === istDay(t0));
  const held = (altExit: number, altAt: number | null, altHow: string): TripResult => {
    const netAlt = net(seg, t.side, t.entryPrice, altExit, qty, vf);
    return { t, rule, adverse, n15, adverseN15, decision: 'HELD', why: `underlying ${adverseN15} N15 against (< ${N15_REPLAY_CONFIRM_N}) ⇒ held`, altExit, altAt, altHow, netActual, netAlt, saved: r2(netAlt - netActual) };
  };
  if (inHorizon.length === 0 || !fin(stop)) {
    return { ...same(`held, but ${!fin(stop) ? 'no stop on the packet' : 'no contract bars after the trip'}`), decision: 'UNREPLAYABLE' };
  }
  const lim = lossLimitForTrade(t.symbol, t.entryPrice * qty * vf, t.exchange, env);
  const hl = hardLossConfig(env, lim);
  const capRupees = hl.cap ?? hl.limit;
  const long = t.side === 'LONG';
  const uAt = (ms: number) => {
    let v: number | null = null;
    for (const b of u1) {
      if (b.ts + 60_000 > ms) break;
      v = b.close;
    }
    return v;
  };
  const capPx = capRupees !== null ? priceAtLoss(seg, t.side, t.entryPrice, qty, vf, capRupees) : null;
  // Steps 2–3 at one close (the window's last bar, or — per-bar sensitivity — every bar's close).
  const atClose = (close: number, closeAt: number): TripResult | null => {
    const uClose = uAt(closeAt);
    const nW = n15At(closeAt) ?? n15;
    const netClose = net(seg, t.side, t.entryPrice, close, qty, vf);
    // 2. the hard-loss band at the close (N15, from the best point — entry underlying not in the fixture).
    const band = hardLossReading({ netPnl: netClose, cfg: hl, exposure, underlying: uClose, entryUnderlying: null, bestUnderlying: t.bestUnderlying, nUnderlying: nW, noise: null });
    if (band.trip) return held(close, closeAt, `HARD_LOSS ${band.band}`);
    // 3. the n15 trip.
    const through = long ? close < (stop as number) : close > (stop as number);
    const adv = underlyingAgainst(exposure, t.bestUnderlying, uClose);
    if (through && adv !== null && nW !== null && adv >= N15_REPLAY_CONFIRM_N * nW - 1e-9) return held(close, closeAt, 'N15_CONFIRMED');
    return null;
  };
  for (let w = 0; w * 15 < N15_REPLAY_HORIZON_MIN; w++) {
    const from = t0 + w * 15 * 60_000;
    const to = from + 15 * 60_000;
    const bars = inHorizon.filter((b) => b.ts >= from && b.ts < to);
    if (bars.length === 0) continue;
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      // 1. the absolute cap, touched inside the window (a gap: the window's open; per-bar mode: any bar's open).
      if (capPx !== null) {
        if ((i === 0 || checkEvery === 'bar') && (long ? b.open <= capPx : b.open >= capPx)) return held(b.open, b.ts, 'HARD_LOSS_CAP (gap)');
        if (long ? b.low <= capPx : b.high >= capPx) return held(capPx, b.ts, 'HARD_LOSS_CAP');
      }
      if (checkEvery === 'bar' || i === bars.length - 1) {
        const r = atClose(b.close, b.ts + 60_000);
        if (r) return r;
      }
    }
  }
  const last = inHorizon[inHorizon.length - 1];
  const fullHorizon = last.ts + 60_000 >= horizon - 60_000;
  return held(last.close, last.ts + 60_000, fullHorizon ? 'MARK_60' : 'SESSION_END');
}

export interface ReplaySummary {
  trips: number;
  held: number;
  unreplayable: number;
  savedTotal: number;
  heldWins: number;
  heldLosses: number;
  verdict: 'PASS' | 'NO-GO' | 'INSUFFICIENT — NO-GO';
}

export function summarise(rs: TripResult[]): ReplaySummary {
  const counted = rs.filter((r) => r.decision !== 'UNREPLAYABLE');
  const held = counted.filter((r) => r.decision === 'HELD');
  const savedTotal = r2(counted.reduce((s, r) => s + r.saved, 0));
  const verdict = counted.length < N15_REPLAY_MIN_TRIPS ? 'INSUFFICIENT — NO-GO' : savedTotal >= 0 ? 'PASS' : 'NO-GO';
  return {
    trips: counted.length, held: held.length, unreplayable: rs.length - counted.length, savedTotal,
    heldWins: held.filter((r) => r.saved > 0).length, heldLosses: held.filter((r) => r.saved < 0).length, verdict,
  };
}

const rupee = (x: number) => `${x < 0 ? '−' : ''}₹${Math.abs(Math.round(x)).toLocaleString('en-IN')}`;

export function renderMarkdown(rs: TripResult[]): string {
  const s = summarise(rs);
  const lines: string[] = [];
  lines.push(`Trips counted: **${s.trips}** (unreplayable, not counted: ${s.unreplayable}). Held under n15: **${s.held}** ` +
    `(better ${s.heldWins}, worse ${s.heldLosses}). Net saved incl. charges: **${rupee(s.savedTotal)}**. Verdict: **${s.verdict}**.`);
  lines.push('');
  lines.push('| # | IST | Symbol | Rule | Side | Adverse (pts) | N15 | Adverse N15 | n15 | Alt exit | Fill | Alt | Net actual | Net alt | Saved |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  rs.forEach((r, i) => {
    const t0 = Date.parse(r.t.decisionAt);
    lines.push([
      i + 1, `${istDay(t0)} ${istHm(t0)}`, r.t.symbol, r.rule ?? '?', r.t.side, r.adverse ?? '—', r.n15 ?? '—', r.adverseN15 ?? '—',
      r.decision, r.decision === 'HELD' ? `${r.altHow}${r.altAt !== null ? ` ${istHm(r.altAt)}` : ''}` : r.why,
      r.t.fillPrice, r.decision === 'HELD' ? r.altExit : '—', rupee(r.netActual), rupee(r.netAlt), rupee(r.saved),
    ].map(String).join(' | ').replace(/^/, '| ').concat(' |'));
  });
  return lines.join('\n');
}

export const EXPORT_SQL = String.raw`-- Read-only export for apps/api/scripts/floor-n15-replay.ts (M0 F8). Output: ONE JSON array (-At).
-- ai_exit_executions / sentinel_verdicts / trade_trackers times are timestamp WITHOUT time zone holding UTC.
WITH e AS (
  SELECT DISTINCT ON (e."trackerId") e.id, e."trackerId", e.symbol, e.exchange, e.token, e."fillPrice",
         (e."fillAt" AT TIME ZONE 'UTC') AS fill_at, (coalesce(e."decisionAt", v."createdAt") AT TIME ZONE 'UTC') AS dec_at,
         v.reason, v.packet::jsonb AS p
  FROM ai_exit_executions e JOIN sentinel_verdicts v ON v.id = e."verdictId"
  WHERE e.mode = 'live' AND e.status = 'FILLED' AND e."fillPrice" IS NOT NULL
    AND e."createdAt" >= '2026-10-31 18:30' AND e."createdAt" < '2026-11-30 18:30'
    AND (v.reason ~ '^FLOOR_HARD_EXIT \(code rule, not a judgement\) (GREEN_TO_RED|FLOOR_BREAK_GREEN|HWM_UNDERLYING_MOVE):'
      OR v.reason ~ '^TARGET_LADDER \(code rule, not a judgement\) TARGET_TRAIL:')
  ORDER BY e."trackerId", e."createdAt"
), x AS (
  SELECT e.*, i.name,
         CASE WHEN i.name IN ('NIFTY','BANKNIFTY','FINNIFTY','SENSEX','MIDCPNIFTY','BANKEX') THEN
                (CASE i.name WHEN 'NIFTY' THEN '99926000' WHEN 'BANKNIFTY' THEN '99926009' WHEN 'FINNIFTY' THEN '99926037'
                             WHEN 'SENSEX' THEN '99919000' WHEN 'BANKEX' THEN '99919012' ELSE '99926074' END)
              WHEN e.exchange = 'MCX' THEN (SELECT f.token FROM instruments f WHERE f.name = i.name AND f.exchange = 'MCX' AND f.symbol LIKE '%FUT'
                                             AND f.expiry >= (e.dec_at AT TIME ZONE 'Asia/Kolkata')::date ORDER BY f.expiry LIMIT 1)
              ELSE (SELECT c.token FROM instruments c WHERE c.exchange = 'NSE' AND c.symbol IN (i.name || '-EQ', i.name) ORDER BY c.symbol DESC LIMIT 1) END AS u_token,
         CASE WHEN i.name IN ('SENSEX','BANKEX') THEN 'BSE' WHEN e.exchange = 'MCX' THEN 'MCX' ELSE 'NSE' END AS u_exchange
  FROM e LEFT JOIN LATERAL (SELECT i.name FROM instruments i WHERE i.exchange = e.exchange AND i.token = e.token LIMIT 1) i ON true
)
SELECT coalesce(json_agg(json_build_object(
  'execId', x.id, 'trackerId', x."trackerId", 'symbol', x.symbol, 'exchange', x.exchange, 'reason', x.reason,
  'decisionAt', to_char(x.dec_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'fillAt', to_char(x.fill_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'fillPrice', x."fillPrice",
  'side', x.p #>> '{position,side}', 'qty', (x.p #>> '{position,qty}')::float, 'entryPrice', (x.p #>> '{position,entryPrice}')::float,
  'ltp', (x.p #>> '{position,ltp}')::float, 'underlyingNow', (x.p #>> '{position,underlyingLtp,value}')::float,
  'bestUnderlying', (x.p #>> '{money,anchors,best,underlying}')::float, 'floorPrice', (x.p #>> '{money,greenFloorPrice}')::float,
  'ladder', CASE WHEN x.p #> '{money,ladder}' IS NULL THEN NULL ELSE json_build_object(
      'stop', (x.p #>> '{money,ladder,stop}')::float, 'stage', (x.p #>> '{money,ladder,stage}')::int,
      'targets', x.p #> '{money,ladder,targets}', 'entry', (x.p #>> '{money,ladder,entry}')::float) END,
  'underlyingRef', CASE WHEN x.u_token IS NULL THEN NULL ELSE json_build_object('exchange', x.u_exchange, 'token', x.u_token) END,
  'contract1m', (SELECT coalesce(json_agg(json_build_array((extract(epoch FROM c.ts) * 1000)::bigint, c.open, c.high, c.low, c.close) ORDER BY c.ts), '[]'::json)
                 FROM candles_1m c WHERE c.exchange = x.exchange AND c.token = x.token
                   AND c.ts >= date_trunc('minute', x.dec_at) AND c.ts < x.dec_at + interval '75 min'),
  'underlying1m', (SELECT coalesce(json_agg(json_build_array((extract(epoch FROM c.ts) * 1000)::bigint, c.open, c.high, c.low, c.close) ORDER BY c.ts), '[]'::json)
                   FROM candles_1m c WHERE c.exchange = x.u_exchange AND c.token = x.u_token
                     AND c.ts >= x.dec_at - interval '5 min' AND c.ts < x.dec_at + interval '75 min'),
  'underlying15m', (SELECT coalesce(json_agg(json_build_array((extract(epoch FROM b.ts) * 1000)::bigint, b.open, b.high, b.low, b.close) ORDER BY b.ts), '[]'::json)
                    FROM (SELECT date_bin('15 minutes', c.ts, '2000-01-03T09:15:00+05:30'::timestamptz) AS ts,
                                 (array_agg(c.open ORDER BY c.ts))[1] AS open, max(c.high) AS high, min(c.low) AS low,
                                 (array_agg(c.close ORDER BY c.ts DESC))[1] AS close
                          FROM candles_1m c WHERE c.exchange = x.u_exchange AND c.token = x.u_token
                            AND c.ts >= x.dec_at - interval '5 days' AND c.ts < x.dec_at + interval '75 min'
                            AND CASE WHEN c.exchange LIKE 'MCX%' THEN (c.ts AT TIME ZONE 'Asia/Kolkata')::time >= '09:00' AND (c.ts AT TIME ZONE 'Asia/Kolkata')::time < '23:55'
                                     ELSE (c.ts AT TIME ZONE 'Asia/Kolkata')::time >= '09:15' AND (c.ts AT TIME ZONE 'Asia/Kolkata')::time < '15:30' END
                          GROUP BY 1) b)
) ORDER BY x.dec_at), '[]'::json)
FROM x;
`;

const USAGE = 'Usage: npx tsx apps/api/scripts/floor-n15-replay.ts (--print-sql | <fixture.json> [--ceilings CLASS:₹,...] [--check-every window|bar])';

function main(argv: string[]): void {
  if (argv.includes('--print-sql')) {
    process.stdout.write(EXPORT_SQL);
    return;
  }
  const file = argv[0] && !argv[0].startsWith('--') ? argv[0] : undefined;
  if (!file) throw new Error(USAGE);
  const ci = argv.indexOf('--ceilings');
  const ceilings = ci >= 0 ? String(argv[ci + 1] ?? '') : N15_REPLAY_DEFAULT_CEILINGS;
  const env: Env = { HARD_LOSS_EXIT_RUPEES: '2000', HARD_LOSS_CEILING_BY_CLASS: ceilings };
  const trips = JSON.parse(readFileSync(file, 'utf8')) as TripFixture[];
  const ei = argv.indexOf('--check-every');
  const every: CheckEvery = ei >= 0 && argv[ei + 1] === 'bar' ? 'bar' : 'window';
  process.stdout.write(renderMarkdown(trips.map((t) => replayTrip(t, env, every))) + '\n');
}

if (require.main === module) main(process.argv.slice(2));
