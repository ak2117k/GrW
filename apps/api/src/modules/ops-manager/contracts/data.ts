/**
 * DATA contracts: the candle stores, option-chain capture, OI history, MBM and news inputs every
 * trading decision reads (seeded from docs/reviews/2026-11-29-full-check/data.md).
 */
import { Prisma } from '@prisma/client';
import { nseAnalysisToMin } from '../../exit-discipline/session-bars';
import { futureExchangeFor, parseLineFutures } from '../../market-hub/hub-lines';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import { liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import { newsEngineModeFrom } from '../../news-engine/domain/news-engine.types';
import type { HealthContract, ProbeDeps, ProbeResult } from '../domain/ops.types';
import { DAY_MS, HOUR_MS, MIN_MS, REALERT_MIN, ageMin, asDate, asNum, green, iso, red, rerunJobId, withBootGrace } from './probe-kit';
import { istMidnight, istMinutes, istYmd, lastDueTradingDay, minutesSinceOpen } from './window';

/** Index lines the hub pins for the whole session (always subscribed, not on demand). */
export const PINNED_INDEX_NAMES = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'SENSEX'] as const;
/** Index underlyings that are tradable but only pinned on demand; they must still have stored bars. */
export const ON_DEMAND_INDEX_NAMES = ['MIDCPNIFTY', 'BANKEX'] as const;
/**
 * MCX names the hub pins as line futures: the SAME parse the hub uses (HUB_LINE_FUTURES, else its default
 * list), read when this module loads. COPPER is a line only when configured.
 */
export function mcxLineNames(raw: string | undefined = process.env.HUB_LINE_FUTURES): string[] {
  return parseLineFutures(raw).filter((n) => futureExchangeFor(n) === 'MCX');
}
/** MCX underlyings the app trades options on (chain capture is checked whether or not they are lines). */
export const MCX_CHAIN_NAMES = ['CRUDEOIL', 'CRUDEOILM', 'GOLD', 'SILVER', 'NATURALGAS', 'COPPER'] as const;
type Venue = 'NSE' | 'BSE' | 'MCX';
/** Underlyings the app trades options on: their chain (oi_snapshots) must be captured in session. */
export const CHAIN_UNDERLYINGS: ReadonlyArray<{ name: string; venue: Venue }> = [
  ...['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY'].map((name) => ({ name, venue: 'NSE' as const })),
  ...['SENSEX', 'BANKEX'].map((name) => ({ name, venue: 'BSE' as const })),
  ...MCX_CHAIN_NAMES.map((name) => ({ name, venue: 'MCX' as const })),
];

/**
 * BSE has no ContractWindow of its own: SENSEX/BANKEX contracts ride 'nse-session' and their probe is GREEN
 * (not judged) while BSE itself is closed — the clock keeps BSE's own holiday list.
 */
function bseClosed(venue: Venue, now: Date): boolean {
  return venue === 'BSE' && !liveSessionClock().isOpen('BSE', now);
}

/** In-session candles_1m staleness limit (review round 1: 5 min). */
export const CANDLE_STALE_MAX_MIN = 5;
/** First minutes after a venue opens in which the first bars may still be landing. */
export const CANDLE_OPEN_GRACE_MIN = 5;
/** In-session option-chain snapshot age limit (brief: ≤ 10 min). */
export const CHAIN_STALE_MAX_MIN = 10;
export const CHAIN_OPEN_GRACE_MIN = 15;
/** How far back the chain probe looks (bounded scan of the oi_snapshots timestamp index). */
const CHAIN_LOOKBACK_MS = 30 * MIN_MS;
/** Hub nightly fix-up 00:15 IST (Tue–Sat) for the previous trading day: due by 00:45 IST on D+1. */
const FIXUP_DUE_MIN = 24 * 60 + 45;
/** Legacy daily backfill 15:35 IST: D's 1d bar due by 16:30 IST on D. */
const LEGACY_1D_DUE_MIN = 16 * 60 + 30;
/** oi-history-backfill 01:30 IST: D's rows due by 03:00 IST on D+1. */
const OI_HISTORY_DUE_MIN = 27 * 60;
/** MBM shadow predictions are written through the NSE session: due by 16:00 IST on D. */
const MBM_DUE_MIN = 16 * 60;

const CANDLE_FILES = [
  'apps/api/src/modules/market-hub/live-feed.ts',
  'apps/api/src/modules/market-hub/hub-lines.ts',
  'apps/api/src/modules/market-hub/candles/candle-store.ts',
];

function indexRef(name: string): { exchange: string; token: string } {
  const r = INDEX_UNDERLYINGS[name];
  return { exchange: r.exchange, token: r.token };
}

// ---------------------------------------------------------------- candles_1m freshness

function staleness(now: Date, last: Date | null, exchange: string, token: string | null, venue: Venue, grace: number): ProbeResult {
  const since = minutesSinceOpen(venue, now);
  const stale = ageMin(last, now);
  const numbers = { exchange, token, lastBarAt: iso(last), staleMin: stale, maxMin: CANDLE_STALE_MAX_MIN, minSinceOpen: since };
  if (bseClosed(venue, now)) return green(numbers, 'BSE closed — not judged');
  if (since !== null && since < grace) return green(numbers, `${venue} opened ${since} min ago — warming up`);
  if (stale === null) return red(numbers, `no candles_1m bar in the last 24 h for token ${token}`);
  return stale <= CANDLE_STALE_MAX_MIN
    ? green(numbers, `last bar ${stale} min old`)
    : red(numbers, `last candles_1m bar is ${stale} min old (limit ${CANDLE_STALE_MAX_MIN})`);
}

function indexFreshness(name: string): HealthContract {
  const ref = indexRef(name);
  const venue: Venue = ref.exchange === 'BSE' ? 'BSE' : 'NSE';
  return withBootGrace({
    id: `data.candles-1m-fresh.${name}`,
    module: 'market-hub',
    files: CANDLE_FILES,
    purpose: `${name} index line (${ref.exchange}:${ref.token}) writes a candles_1m bar every minute in session`,
    when: 'nse-session',
    severity: 'TRADING',
    realertMin: REALERT_MIN.TRADING,
    repairs: ['resubscribe-feed-token'],
    async probe({ prisma, now }: ProbeDeps) {
      const since = new Date(now.getTime() - DAY_MS);
      const rows = await prisma.$queryRaw<Array<{ last: unknown }>>`
        /* ops:candles-1m-index */
        SELECT max(ts) AS last FROM "candles_1m"
        WHERE exchange = ${ref.exchange} AND token = ${ref.token} AND ts >= ${since}`;
      return staleness(now, asDate(rows[0]?.last), ref.exchange, ref.token, venue, CANDLE_OPEN_GRACE_MIN);
    },
  });
}

function mcxFreshness(name: string): HealthContract {
  return withBootGrace({
    id: `data.candles-1m-fresh.${name}`,
    module: 'market-hub',
    files: [...CANDLE_FILES, 'apps/api/src/modules/market-data/services/market-feed.service.ts'],
    purpose: `${name} near-month FUT line writes a candles_1m bar every minute in the MCX session`,
    when: 'mcx-session',
    severity: 'TRADING',
    realertMin: REALERT_MIN.TRADING,
    repairs: ['resubscribe-feed-token'],
    async probe({ prisma, now }: ProbeDeps) {
      const since = new Date(now.getTime() - DAY_MS);
      const today = istMidnight(istYmd(now));
      // Freshest bar over the underlying's live FUT contracts (the near month the feed pins, or its roll).
      const rows = await prisma.$queryRaw<Array<{ token: string; last: unknown }>>`
        /* ops:candles-1m-mcx */
        SELECT c.token, max(c.ts) AS last FROM "candles_1m" c
        WHERE c.exchange = 'MCX' AND c.ts >= ${since}
          AND c.token IN (
            SELECT i.token FROM "instruments" i
            WHERE i.exchange = 'MCX' AND i.name = ${name} AND i."isActive" AND i.symbol LIKE '%FUT'
              AND i.expiry >= (${today}::timestamptz AT TIME ZONE 'UTC'))
        GROUP BY c.token ORDER BY last DESC LIMIT 1`;
      return staleness(now, asDate(rows[0]?.last), 'MCX', rows[0]?.token ?? null, 'MCX', CANDLE_OPEN_GRACE_MIN);
    },
  });
}

/** MIDCPNIFTY / BANKEX: tradable index underlyings with no stored history (data.md problem 1). */
function onDemandStored(name: string): HealthContract {
  const ref = indexRef(name);
  return {
    id: `data.index-bars-stored.${name}`,
    module: 'market-hub',
    files: ['apps/api/src/modules/market-hub/underlying.ts', 'apps/api/src/modules/market-hub/hub-lines.ts'],
    purpose: `${name} index line (${ref.exchange}:${ref.token}) has stored candles_1m bars (spot history for sentinel, noise unit, levels)`,
    when: 'always',
    severity: 'DATA',
    realertMin: REALERT_MIN.DATA,
    repairs: ['resubscribe-feed-token'],
    async probe({ prisma, now }: ProbeDeps) {
      const since = new Date(now.getTime() - 10 * DAY_MS);
      const rows = await prisma.$queryRaw<Array<{ bars: unknown; last: unknown }>>`
        /* ops:index-bars-stored */
        SELECT count(*) AS bars, max(ts) AS last FROM "candles_1m"
        WHERE exchange = ${ref.exchange} AND token = ${ref.token} AND ts >= ${since}`;
      const bars = asNum(rows[0]?.bars);
      const numbers = { token: ref.token, exchange: ref.exchange, bars10d: bars, lastBarAt: iso(asDate(rows[0]?.last)) };
      return bars > 0
        ? green(numbers, `${bars} bars in 10 days`)
        : red(numbers, `${name} (${ref.exchange}:${ref.token}) has 0 candles_1m bars in 10 days`);
    },
  };
}

// ---------------------------------------------------------------- hub nightly fix-up (1d / 1h)

function hubFixupTable(table: 'candles_1d' | 'candles_1h'): HealthContract {
  const interval = table === 'candles_1d' ? '1d' : '1h';
  const refs = PINNED_INDEX_NAMES.map((n) => ({ name: n, ...indexRef(n) }));
  return {
    id: `data.hub-fixup-${interval}`,
    module: 'market-hub',
    files: ['apps/api/src/modules/market-hub/candles/candle-store.ts', 'apps/api/src/modules/market-hub/market-hub.service.ts'],
    purpose: `hub-candle-fixup writes ≥ 1 ${table} bar per pinned index token for the last trading day (charts ${interval === '1d' ? '1d/1w/1mo' : '1h'} read it)`,
    when: 'always',
    severity: 'DATA',
    realertMin: REALERT_MIN.DATA,
    repairs: [rerunJobId('hub-candle-fixup')],
    async probe({ prisma, now }: ProbeDeps) {
      const day = lastDueTradingDay(now, FIXUP_DUE_MIN);
      if (!day) return green({ expectedDay: null }, 'no trading day due');
      const dayStart = istMidnight(day);
      const since = new Date(dayStart.getTime() - 30 * DAY_MS);
      const tokens = Prisma.join(refs.map((r) => r.token));
      const rows =
        table === 'candles_1d'
          ? await prisma.$queryRaw<Array<{ token: string; last: unknown }>>`
              /* ops:hub-fixup-1d */
              SELECT token, max(ts) AS last FROM "candles_1d"
              WHERE exchange IN ('NSE', 'BSE') AND token IN (${tokens}) AND ts >= ${since}
              GROUP BY token`
          : await prisma.$queryRaw<Array<{ token: string; last: unknown }>>`
              /* ops:hub-fixup-1h */
              SELECT token, max(ts) AS last FROM "candles_1h"
              WHERE exchange IN ('NSE', 'BSE') AND token IN (${tokens}) AND ts >= ${since}
              GROUP BY token`;
      const lastBy = new Map(rows.map((r) => [String(r.token), asDate(r.last)]));
      const missing = refs.filter((r) => {
        const last = lastBy.get(r.token);
        return !last || last.getTime() < dayStart.getTime();
      });
      const newest = [...lastBy.values()].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
      const numbers = {
        expectedDay: day,
        tokens: refs.length,
        missing: missing.length,
        missingNames: missing.map((m) => m.name).join(',') || null,
        newestBarAt: iso(newest),
      };
      return missing.length === 0
        ? green(numbers, `${table} has ${day} for every pinned index`)
        : red(numbers, `${table}: ${missing.length}/${refs.length} pinned index tokens have no bar for ${day} (newest ${iso(newest) ?? 'none in 30 d'})`);
    },
  };
}

/** Legacy Prisma `candles` 1d (chart-context S/R, scanners): NIFTY current to the last trading day. */
const legacyDaily: HealthContract = {
  id: 'data.legacy-candles-1d',
  module: 'market-data',
  files: ['apps/api/src/modules/market-data/services/daily-candle-backfill.cron.ts'],
  purpose: 'legacy candles table holds NIFTY 1d bar for the last trading day (chart-context S/R reads it)',
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const day = lastDueTradingDay(now, LEGACY_1D_DUE_MIN);
    if (!day) return green({ expectedDay: null }, 'no trading day due');
    const dayStart = istMidnight(day);
    const since = new Date(dayStart.getTime() - 30 * DAY_MS);
    const ref = indexRef('NIFTY');
    const rows = await prisma.$queryRaw<Array<{ last: unknown }>>`
      /* ops:legacy-candles-1d */
      SELECT max(c."timestamp") AS last FROM "candles" c JOIN "instruments" i ON i.id = c."instrumentId"
      WHERE i.exchange = ${ref.exchange} AND i.token = ${ref.token} AND c.timeframe = '1d' AND c."timestamp" >= (${since}::timestamptz AT TIME ZONE 'UTC')`;
    const last = asDate(rows[0]?.last);
    const numbers = { expectedDay: day, lastBarAt: iso(last) };
    return last && last.getTime() >= dayStart.getTime()
      ? green(numbers, `NIFTY 1d current to ${day}`)
      : red(numbers, `legacy candles NIFTY 1d newest ${iso(last) ?? 'none in 30 d'}, expected ${day}`);
  },
};

// ---------------------------------------------------------------- option chain capture

function chainFreshness(name: string, venue: Venue): HealthContract {
  return {
    id: `data.option-chain-fresh.${name}`,
    module: 'options-chain',
    files: ['apps/api/src/modules/market-hub/chain/oi-snapshot-job.ts', 'apps/api/src/modules/market-hub/chain/chain-service.ts'],
    purpose: `${name} option chain (oi_snapshots on its CE/PE) is captured at least every ${CHAIN_STALE_MAX_MIN} min in session (OI walls for exits and entries)`,
    when: venue === 'MCX' ? 'mcx-session' : 'nse-session',
    severity: 'DATA',
    realertMin: REALERT_MIN.DATA,
    repairs: [],
    async probe({ prisma, now }: ProbeDeps) {
      if (bseClosed(venue, now)) return green({ venue }, 'BSE closed — not judged');
      const open = minutesSinceOpen(venue, now);
      const since = new Date(now.getTime() - CHAIN_LOOKBACK_MS);
      if (open !== null && open < CHAIN_OPEN_GRACE_MIN) {
        return green({ minSinceOpen: open }, `${venue} opened ${open} min ago — warming up`);
      }
      const rows = await prisma.$queryRaw<Array<{ last: unknown; rows: unknown }>>`
        /* ops:option-chain */
        SELECT max(o."timestamp") AS last, count(*) AS rows
        FROM "oi_snapshots" o JOIN "instruments" i ON i.id = o."instrumentId"
        WHERE o."timestamp" >= (${since}::timestamptz AT TIME ZONE 'UTC') AND i.name = ${name} AND i."optionType" IN ('CE', 'PE')`;
      const last = asDate(rows[0]?.last);
      const age = ageMin(last, now);
      const numbers = { lastSnapshotAt: iso(last), ageMin: age, rows30m: asNum(rows[0]?.rows), maxMin: CHAIN_STALE_MAX_MIN };
      if (age === null) return red(numbers, `no ${name} option snapshot in the last 30 min while ${venue} is open`);
      return age <= CHAIN_STALE_MAX_MIN
        ? green(numbers, `last snapshot ${age} min old`)
        : red(numbers, `${name} option snapshot is ${age} min old (limit ${CHAIN_STALE_MAX_MIN})`);
    },
  };
}

/** nifty_oi_history is a 1.7 M-row table: its probe result is reused for this long (per prisma client). */
export const OI_HISTORY_CACHE_MS = 30 * MIN_MS;
const oiHistoryCache = new WeakMap<object, { at: number; result: ProbeResult }>();

/** nifty_oi_history (MBM OI features): the nightly backfill brought the last trading day in. */
const oiHistory: HealthContract = {
  id: 'data.nifty-oi-history-current',
  module: 'mbm',
  files: ['apps/api/src/modules/mbm/services/oi-history-backfill.service.ts'],
  purpose: 'nifty_oi_history holds rows for the last trading day (oi-history-backfill 01:30 IST)',
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [rerunJobId('oi-history-backfill')],
  async probe({ prisma, now }: ProbeDeps) {
    const hit = oiHistoryCache.get(prisma);
    if (hit && now.getTime() - hit.at >= 0 && now.getTime() - hit.at < OI_HISTORY_CACHE_MS) return hit.result;
    const result = await probeOiHistory(prisma, now);
    oiHistoryCache.set(prisma, { at: now.getTime(), result });
    return result;
  },
};

async function probeOiHistory(prisma: ProbeDeps['prisma'], now: Date): Promise<ProbeResult> {
    const day = lastDueTradingDay(now, OI_HISTORY_DUE_MIN);
    if (!day) return green({ expectedDay: null }, 'no trading day due');
    const dayStart = istMidnight(day);
    const since = new Date(dayStart.getTime() - 5 * DAY_MS);
    // Bounded on the (expiry, kind, ts) index: only contracts live on the expected day.
    const rows = await prisma.$queryRaw<Array<{ last: unknown }>>`
      /* ops:nifty-oi-history */
      SELECT max(ts) AS last FROM "nifty_oi_history"
      WHERE expiry >= ${day}::date AND ts >= ${since}`;
    const last = asDate(rows[0]?.last);
    const numbers = { expectedDay: day, lastTs: iso(last) };
    return last && last.getTime() >= dayStart.getTime()
      ? green(numbers, `current to ${iso(last)}`)
      : red(numbers, `nifty_oi_history newest ${iso(last) ?? 'none in 5 d'}, expected rows on ${day}`);
}

/** MBM shadow (move-size model): predictions written for the last trading day. */
const mbmPredictions: HealthContract = {
  id: 'data.mbm-predictions-written',
  module: 'mbm',
  files: ['apps/api/src/modules/mbm/'],
  purpose: 'mbm_predictions has NIFTY predictions for the last trading day (any active horizon)',
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const day = lastDueTradingDay(now, MBM_DUE_MIN);
    if (!day) return green({ expectedDay: null }, 'no trading day due');
    const from = istMidnight(day);
    const to = new Date(from.getTime() + DAY_MS);
    const rows = await prisma.$queryRaw<Array<{ n: unknown }>>`
      /* ops:mbm-predictions */
      SELECT count(*) AS n FROM "mbm_predictions"
      WHERE instrument = 'NIFTY' AND as_of >= ${from} AND as_of < ${to}`;
    const n = asNum(rows[0]?.n);
    const numbers = { expectedDay: day, predictions: n };
    return n > 0 ? green(numbers, `${n} NIFTY predictions on ${day}`) : red(numbers, `0 NIFTY mbm_predictions on ${day}`);
  },
};

// ---------------------------------------------------------------- news

const NEWS_FETCH_MAX_MIN = 180;

const newsIngest: HealthContract = {
  id: 'data.news-ingest-fresh',
  module: 'news',
  files: ['apps/api/src/modules/news/'],
  purpose: `news_articles fetched within the last ${NEWS_FETCH_MAX_MIN} min`,
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const since = new Date(now.getTime() - DAY_MS);
    const rows = await prisma.$queryRaw<Array<{ last: unknown }>>`
      /* ops:news-ingest */
      SELECT max("fetchedAt") AS last FROM "news_articles" WHERE "fetchedAt" >= (${since}::timestamptz AT TIME ZONE 'UTC')`;
    const last = asDate(rows[0]?.last);
    const age = ageMin(last, now);
    const numbers = { lastFetchedAt: iso(last), ageMin: age, maxMin: NEWS_FETCH_MAX_MIN };
    return age !== null && age <= NEWS_FETCH_MAX_MIN
      ? green(numbers, `last fetch ${age} min ago`)
      : red(numbers, `no news article fetched for ${age ?? '> 1440'} min`);
  },
};

/**
 * News sentiment not in the engine-down state. The Python engine is retired by design (AI_ENGINE_URL
 * `.invalid` = keyword only); the live sentiment is the `news.sentiment` AI job. Down = articles keep
 * arriving but no `news.sentiment` call succeeded in the last 3 h.
 */
const newsSentiment: HealthContract = {
  id: 'data.news-sentiment-up',
  module: 'news',
  files: ['apps/api/src/modules/news/services/news-sentiment.service.ts', 'apps/api/src/modules/news-impact/'],
  purpose: 'news.sentiment AI job answers while articles arrive (else sentiment silently falls back to keywords)',
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const since = new Date(now.getTime() - 3 * HOUR_MS);
    const rows = await prisma.$queryRaw<Array<{ articles: unknown; calls: unknown; ok: unknown }>>`
      /* ops:news-sentiment */
      SELECT
        (SELECT count(*) FROM "news_articles" WHERE "fetchedAt" >= (${since}::timestamptz AT TIME ZONE 'UTC')) AS articles,
        (SELECT count(*) FROM "ai_calls" WHERE job = 'news.sentiment' AND "createdAt" >= (${since}::timestamptz AT TIME ZONE 'UTC')) AS calls,
        (SELECT count(*) FROM "ai_calls" WHERE job = 'news.sentiment' AND "createdAt" >= (${since}::timestamptz AT TIME ZONE 'UTC') AND "errorClass" IS NULL) AS ok`;
    const articles = asNum(rows[0]?.articles);
    const calls = asNum(rows[0]?.calls);
    const ok = asNum(rows[0]?.ok);
    const numbers = { articles3h: articles, sentimentCalls3h: calls, sentimentOk3h: ok };
    if (articles < 10) return green(numbers, `only ${articles} articles in 3 h — nothing to judge`);
    return ok > 0
      ? green(numbers, `${ok}/${calls} news.sentiment calls ok over ${articles} articles`)
      : red(numbers, `${articles} articles in 3 h but ${calls} news.sentiment calls and 0 succeeded — sentiment is keyword-only`);
  },
};

// ---------------------------------------------------------------- news engine grades

/** Look-back for the news engine's closed views. */
const NEWS_GRADES_WINDOW_MS = 7 * DAY_MS;
/** A kind is judged only with at least this many closed views in the window. */
export const NEWS_GRADES_MIN_VIEWS = 10;
/** RED when more than this share of a kind's closed views closed 'no-data'. */
export const NEWS_GRADES_NO_DATA_MAX = 0.5;

/**
 * News engine grading is not silently dead: views that can never be graded (no stored price / ATR 5 days after the
 * horizon) close 'no-data' (news_thread_views.grades_note), so a broken price line looks like "nothing graded" in the
 * calibration. RED when, over the last 7 days, > 50 % of one kind's closed live views (≥ 10) closed no-data. Judged
 * only while NEWS_ENGINE is shadow / on (read at probe time); off → GREEN, no query.
 */
const newsEngineGrades: HealthContract = {
  id: 'data.news-engine-grades-no-data',
  module: 'news-engine',
  files: ['apps/api/src/modules/news-engine/grading/grader.service.ts', 'apps/api/src/modules/news-engine/grading/grade-market.adapter.ts'],
  purpose: `news engine views get graded: per kind, at most ${NEWS_GRADES_NO_DATA_MAX * 100} % of closed views in 7 days closed 'no-data' (with >= ${NEWS_GRADES_MIN_VIEWS} views)`,
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const mode = newsEngineModeFrom(process.env.NEWS_ENGINE);
    if (mode === 'off') return green({ mode }, 'NEWS_ENGINE off — not judged');
    const since = new Date(now.getTime() - NEWS_GRADES_WINDOW_MS);
    const rows = await prisma.$queryRaw<Array<{ kind: unknown; closed: unknown; no_data: unknown }>>`
      /* ops:news-engine-grades */
      SELECT t.kind AS kind, count(*) AS closed,
             count(*) FILTER (WHERE 'no-data' = ANY(string_to_array(coalesce(v.grades_note, ''), ','))) AS no_data
      FROM news_thread_views v JOIN news_threads t ON t.id = v.thread_id
      WHERE v.grades_complete AND NOT v.backfilled AND v.first_due_at >= ${since} AND v.first_due_at <= ${now}
      GROUP BY t.kind`;
    const numbers: Record<string, number | string | null> = { mode, windowDays: 7, minViews: NEWS_GRADES_MIN_VIEWS };
    const bad: string[] = [];
    for (const r of rows) {
      const kind = String(r.kind);
      const closed = asNum(r.closed);
      const noData = asNum(r.no_data);
      numbers[`${kind}.closed`] = closed;
      numbers[`${kind}.noData`] = noData;
      if (closed >= NEWS_GRADES_MIN_VIEWS && noData / closed > NEWS_GRADES_NO_DATA_MAX) bad.push(`${kind} ${noData}/${closed}`);
    }
    return bad.length
      ? red(numbers, `news engine views closed 'no-data' (> ${NEWS_GRADES_NO_DATA_MAX * 100} % in 7 d): ${bad.join(', ')} — grading has no price line`)
      : green(numbers, `${rows.length} kind(s) with closed views in 7 d; none over ${NEWS_GRADES_NO_DATA_MAX * 100} % no-data`);
  },
};

// ---------------------------------------------------------------- flat feed (M0 F10, 2026-11-30)

/** RED when a pinned line's 1m closes are identical for at least this many consecutive minutes in the continuous session. */
export const FLAT_FEED_MIN_BARS = 10;
/** How far back the flat-feed probe reads (bounded scan of candles_1m by ts). */
export const FLAT_FEED_LOOKBACK_MIN = 30;
type FlatBar = { exchange: string; token: string; name?: unknown; ts: unknown; close: unknown };

/**
 * Is a bar starting at `ts` inside `venue`'s continuous session? NSE/BSE: open and before the DATED auction cut
 * (nseAnalysisToMin / NSE_AUCTION_REGIME: 15:15 from 2026-08-03, 15:30 from 2026-12-07), so the frozen closing-auction
 * prints never count; MCX: its venue hours (late close and evening session included).
 */
export function inContinuousSession(venue: Venue, ts: Date, clock = liveSessionClock()): boolean {
  if (!clock.isOpen(venue, ts)) return false;
  return venue === 'MCX' || istMinutes(ts) < nseAnalysisToMin(ts.getTime());
}

/**
 * Longest run of identical closes over consecutive minute bars of one line, counting only continuous-session bars.
 * A bar outside the continuous session (auction, post-close) or a missing minute ends the run.
 */
export function longestFlatRun(venue: Venue, bars: ReadonlyArray<{ ts: Date; close: number }>): { bars: number; close: number | null; from: Date | null } {
  const clock = liveSessionClock();
  let best = { bars: 0, close: null as number | null, from: null as Date | null };
  let run = 0;
  let runFrom: Date | null = null;
  let prev: { ts: Date; close: number } | null = null;
  for (const b of bars) {
    if (!inContinuousSession(venue, b.ts, clock)) {
      run = 0;
      prev = null;
      continue;
    }
    const continues = prev !== null && b.ts.getTime() - prev.ts.getTime() === MIN_MS && b.close === prev.close;
    if (continues) run++;
    else {
      run = 1;
      runFrom = b.ts;
    }
    if (run > best.bars) best = { bars: run, close: b.close, from: runFrom };
    prev = b;
  }
  return best;
}

const flatFeed: HealthContract = {
  id: 'data.flat-feed-continuous',
  module: 'market-hub',
  files: [...CANDLE_FILES, 'apps/api/src/modules/market-hub/quote-poller.ts', 'apps/api/src/modules/market-hub/hub-engine.ts'],
  purpose: `no pinned line's 1m closes stay identical for >= ${FLAT_FEED_MIN_BARS} consecutive minutes in the continuous session (NSE/BSE 09:15 to the dated auction cut — 15:15 from 2026-08-03, 15:30 from 2026-12-07; MCX venue hours; NSE closing auction excluded)`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  // No repair: the poller keeps flat lines 'fresh', so the hub never lists them stale and a resubscribe would only SKIP.
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const since = new Date(now.getTime() - FLAT_FEED_LOOKBACK_MIN * MIN_MS);
    const today = istMidnight(istYmd(now));
    const index = PINNED_INDEX_NAMES.map((n) => ({ name: n, ...indexRef(n) }));
    const tokens = Prisma.join(index.map((r) => r.token));
    const mcxNames = mcxLineNames();
    const idxRows = await prisma.$queryRaw<FlatBar[]>`
      /* ops:flat-feed-index */
      SELECT exchange, token, ts, close FROM "candles_1m"
      WHERE exchange IN ('NSE', 'BSE') AND token IN (${tokens}) AND ts >= ${since} AND ts <= ${now}
      ORDER BY exchange, token, ts`;
    // The hub's own line pick: the nearest active FUT of each name expiring on/after today's IST midnight.
    const mcxRows = mcxNames.length
      ? await prisma.$queryRaw<FlatBar[]>`
          /* ops:flat-feed-mcx */
          SELECT c.exchange, c.token, l.name, c.ts, c.close FROM "candles_1m" c
          JOIN (SELECT DISTINCT ON (i.name) i.name, i.token FROM "instruments" i
                WHERE i.exchange = 'MCX' AND i.name IN (${Prisma.join(mcxNames)}) AND i."isActive" AND i.symbol LIKE '%FUT'
                  AND i.expiry >= (${today}::timestamptz AT TIME ZONE 'UTC')
                ORDER BY i.name, i.expiry) l ON l.token = c.token
          WHERE c.exchange = 'MCX' AND c.ts >= ${since} AND c.ts <= ${now}
          ORDER BY c.token, c.ts`
      : [];
    const nameOf = new Map(index.map((r) => [`${r.exchange}:${r.token}`, r.name]));
    const lines = new Map<string, { name: string; venue: Venue; bars: Array<{ ts: Date; close: number }> }>();
    for (const r of [...idxRows, ...mcxRows]) {
      const ts = asDate(r.ts);
      if (!ts || r.close === null || r.close === undefined) continue;
      const key = `${r.exchange}:${r.token}`;
      const venue: Venue = r.exchange === 'MCX' ? 'MCX' : r.exchange === 'BSE' ? 'BSE' : 'NSE';
      const name = nameOf.get(key) ?? (r.name ? String(r.name) : key);
      const line = lines.get(key) ?? { name, venue, bars: [] };
      line.bars.push({ ts, close: Number(r.close) });
      lines.set(key, line);
    }
    const flat: Array<{ name: string; bars: number; close: number | null; from: Date | null }> = [];
    let worst: { name: string; bars: number; close: number | null; from: Date | null } | null = null;
    for (const line of lines.values()) {
      line.bars.sort((a, b) => a.ts.getTime() - b.ts.getTime());
      const run = longestFlatRun(line.venue, line.bars);
      const hit = { name: line.name, ...run };
      if (!worst || run.bars > worst.bars) worst = hit;
      if (run.bars >= FLAT_FEED_MIN_BARS) flat.push(hit);
    }
    flat.sort((a, b) => b.bars - a.bars);
    const numbers = {
      linesRead: lines.size,
      flatLines: flat.length,
      worstLine: worst?.name ?? null,
      worstBars: worst?.bars ?? 0,
      worstClose: worst?.close ?? null,
      worstFrom: iso(worst?.from ?? null),
      minBars: FLAT_FEED_MIN_BARS,
      lookbackMin: FLAT_FEED_LOOKBACK_MIN,
    };
    return flat.length === 0
      ? green(numbers, `${lines.size} pinned line(s) read; longest identical-close run ${numbers.worstBars} min (limit ${FLAT_FEED_MIN_BARS})`)
      : red(
          numbers,
          `feed flat in the continuous session: ${flat.map((f) => `${f.name} ${f.bars} min at ${f.close} from ${iso(f.from)}`).join(', ')}`,
        );
  },
};

export const DATA_CONTRACTS: HealthContract[] = [
  ...PINNED_INDEX_NAMES.map(indexFreshness),
  ...mcxLineNames().map(mcxFreshness),
  ...ON_DEMAND_INDEX_NAMES.map(onDemandStored),
  hubFixupTable('candles_1d'),
  hubFixupTable('candles_1h'),
  legacyDaily,
  ...CHAIN_UNDERLYINGS.map((u) => chainFreshness(u.name, u.venue)),
  oiHistory,
  mbmPredictions,
  newsIngest,
  newsSentiment,
  newsEngineGrades,
  flatFeed,
];
