/**
 * TRADING contracts: the live pipeline — signal ingest, desk manager, sentinel looks, exit execution
 * (seeded from docs/reviews/2026-11-29-full-check/trading.md). Money is at risk when these break.
 */
import { parseDeskManagerConfig } from '../../desk-manager/desk-manager.config';
import { isHeld } from '../../sentinel-executor/domain/guards';
import { isAgentLookRow } from '../../trade-sentinel/services/alarm-look';
import type { HealthContract, ProbeDeps } from '../domain/ops.types';
import { DAY_MS, HOUR_MS, MIN_MS, REALERT_MIN, ageMin, asDate, asNum, green, iso, red, withBootGrace } from './probe-kit';
import { istMidnight, istMinutes, istYmd, minutesSinceAnyOpen, minutesSinceOpen } from './window';

/** A desk manager run must complete at least this often while a venue is open (brief: 15 min). */
export const DESK_RUN_MAX_GAP_MIN = 15;
/** After the first venue opens, the desk is not expected to have run for this long (first closed 15 m bars). */
export const DESK_WARMUP_MIN = 30;
/** A desk run unfinished for longer than this is stuck (brief: 60 min). */
export const DESK_RUN_STUCK_MIN = 60;
/** Slack on top of SENTINEL_LIVE_MAX_GAP_MIN before a missing look is a breach (one cycle + a judge call). */
export const SENTINEL_LOOK_SLACK_MIN = 3;

/**
 * SENTINEL_LIVE_MAX_GAP_MIN as the sentinel reads it (trade-sentinel/services/judge-gate.ts nonNegative:
 * default 10, 0 = off, garbage = default). Returns null when the forced live look is off.
 */
export function sentinelLiveMaxGapMin(raw: string | undefined = process.env.SENTINEL_LIVE_MAX_GAP_MIN): number | null {
  let n = 10;
  if (raw !== undefined && raw.trim() !== '') {
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 0) n = v;
  }
  return n === 0 ? null : n;
}
/** NSE-session silence on every channel longer than this = the reader is not receiving (11-27 max gap: 40 min). */
export const TELEGRAM_SILENCE_MAX_MIN = 90;
/** A stored telegram post must be classified within this long. */
const CLASSIFY_GRACE_MIN = 10;

const DESK_FILES = [
  'apps/api/src/modules/desk-manager/services/manager-runner.service.ts',
  'apps/api/src/modules/desk-manager/services/manager-llm.service.ts',
];

const deskRunRecent: HealthContract = {
  id: 'trading.desk-run-recent',
  module: 'desk-manager',
  files: DESK_FILES,
  purpose: `a desk manager run completes (no error) at least every ${DESK_RUN_MAX_GAP_MIN} min while a venue is open`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const cfg = parseDeskManagerConfig(process.env);
    const mode = cfg.mode;
    if (mode === 'off') return green({ mode }, 'DESK_MANAGER=off — not expected to run');
    const owner = cfg.ownerUserId;
    if (!owner) return green({ mode }, 'HUB_OWNER_USER_ID unset — the desk manager does not run');
    const open = minutesSinceAnyOpen(now);
    if (open !== null && open < DESK_WARMUP_MIN) return green({ mode, minSinceOpen: open }, 'venue just opened — warming up');
    const since = new Date(now.getTime() - 2 * HOUR_MS);
    const today = istMidnight(istYmd(now));
    const from = new Date(Math.min(since.getTime(), today.getTime()));
    // aiRunsToday = the runner's own cap counter (desk-manager.repository countAiCallsSince: the OWNER's runs today with ai_ms).
    const rows = await prisma.$queryRaw<Array<{ last: unknown; started: unknown; errors: unknown; aiRunsToday: unknown }>>`
      /* ops:desk-run-recent */
      SELECT max(finished_at) FILTER (WHERE error IS NULL AND started_at >= ${since}) AS last,
             count(*) FILTER (WHERE started_at >= ${since}) AS started,
             count(*) FILTER (WHERE error IS NOT NULL AND started_at >= ${since}) AS errors,
             count(*) FILTER (WHERE started_at >= ${today} AND ai_ms IS NOT NULL AND user_id = ${owner}) AS "aiRunsToday"
      FROM "desk_manager_runs" WHERE started_at >= ${from}`;
    const last = asDate(rows[0]?.last);
    const gap = ageMin(last, now);
    const aiRunsToday = asNum(rows[0]?.aiRunsToday);
    const numbers = {
      mode,
      aiRunsToday,
      maxCalls: cfg.maxCalls,
      lastCompletedAt: iso(last),
      gapMin: gap,
      maxMin: DESK_RUN_MAX_GAP_MIN,
      runs2h: asNum(rows[0]?.started),
      errors2h: asNum(rows[0]?.errors),
    };
    if (aiRunsToday >= cfg.maxCalls) {
      return green(numbers, `desk hit its daily cap (${aiRunsToday}/${cfg.maxCalls} AI runs) — stopped by design`);
    }
    return gap !== null && gap <= DESK_RUN_MAX_GAP_MIN
      ? green(numbers, `last completed run ${gap} min ago`)
      : red(numbers, `no completed desk run for ${gap ?? '> 120'} min while a venue is open`);
  },
};

const deskRunStuck: HealthContract = {
  id: 'trading.desk-run-unfinished',
  module: 'desk-manager',
  files: DESK_FILES,
  purpose: `no desk_manager_runs row left unfinished for more than ${DESK_RUN_STUCK_MIN} min`,
  when: 'always',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: ['mark-stuck-desk-run'],
  async probe({ prisma, now }: ProbeDeps) {
    const from = new Date(now.getTime() - 14 * DAY_MS);
    const before = new Date(now.getTime() - DESK_RUN_STUCK_MIN * MIN_MS);
    const rows = await prisma.$queryRaw<Array<{ n: unknown; oldest: unknown }>>`
      /* ops:desk-run-unfinished */
      SELECT count(*) AS n, min(started_at) AS oldest FROM "desk_manager_runs"
      WHERE started_at >= ${from} AND started_at < ${before} AND finished_at IS NULL`;
    const n = asNum(rows[0]?.n);
    const numbers = { unfinished: n, oldestStartedAt: iso(asDate(rows[0]?.oldest)), stuckAfterMin: DESK_RUN_STUCK_MIN };
    return n === 0 ? green(numbers, 'no stuck desk run') : red(numbers, `${n} desk run(s) unfinished > ${DESK_RUN_STUCK_MIN} min`);
  },
};

/** The desk packet's level block: every packet underlying must carry a level book. */
const levelBooks: HealthContract = {
  id: 'trading.level-book-present',
  module: 'market-hub',
  files: ['apps/api/src/modules/signal-generator/services/level-book.cron.ts', 'apps/api/src/modules/desk-manager/adapters/desk-market.adapter.ts'],
  purpose: 'every underlying in the latest desk packet has a level book (levels non-empty)',
  when: 'any-venue',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: ['reseed-levels'],
  async probe({ prisma, now }: ProbeDeps) {
    const since = new Date(now.getTime() - 30 * MIN_MS);
    const rows = await prisma.$queryRaw<Array<{ startedAt: unknown; underlying: string; levels: unknown }>>`
      /* ops:level-book */
      SELECT r.started_at AS "startedAt", k.key AS underlying,
             CASE WHEN jsonb_typeof(k.value->'levels') = 'array' THEN jsonb_array_length(k.value->'levels') ELSE 0 END AS levels
      FROM (SELECT started_at, packet FROM "desk_manager_runs"
            WHERE started_at >= ${since} AND packet IS NOT NULL
            ORDER BY started_at DESC LIMIT 1) r,
           jsonb_each(CASE WHEN jsonb_typeof(r.packet->'instruments'->'value') = 'object'
                           THEN r.packet->'instruments'->'value' ELSE '{}'::jsonb END) k`;
    if (rows.length === 0) {
      const cfg = parseDeskManagerConfig(process.env);
      const empty = { mode: cfg.mode, underlyingCount: 0, missingCount: 0, underlyings: null, missing: null };
      if (cfg.mode === 'off' || !cfg.ownerUserId) return green(empty, 'desk manager not running (off / no owner) — no desk packet to read');
      // Same gates as trading.desk-run-recent: while the desk is not expected to have run, its absence is that contract's.
      const open = minutesSinceAnyOpen(now);
      if (open !== null && open < DESK_WARMUP_MIN) return green({ ...empty, minSinceOpen: open }, 'venue just opened — desk-run-recent covers absence');
      const today = istMidnight(istYmd(now));
      const cap = await prisma.$queryRaw<Array<{ aiRunsToday: unknown }>>`
        /* ops:desk-cap */
        SELECT count(*) AS "aiRunsToday" FROM "desk_manager_runs"
        WHERE started_at >= ${today} AND ai_ms IS NOT NULL AND user_id = ${cfg.ownerUserId}`;
      const aiRunsToday = asNum(cap[0]?.aiRunsToday);
      if (aiRunsToday >= cfg.maxCalls) {
        return green({ ...empty, aiRunsToday, maxCalls: cfg.maxCalls }, 'desk at its daily call cap — desk-run-recent covers absence');
      }
      return red({ ...empty, aiRunsToday, maxCalls: cfg.maxCalls }, 'no desk packet in 30 min while a venue is open and the desk runs — level books cannot be checked');
    }
    const names = rows.map((r) => String(r.underlying));
    const missing = rows.filter((r) => asNum(r.levels) === 0).map((r) => String(r.underlying));
    const numbers = {
      packetAt: iso(asDate(rows[0].startedAt)),
      underlyingCount: rows.length,
      underlyings: names.join(','),
      missingCount: missing.length,
      missing: missing.join(',') || null,
    };
    return missing.length === 0
      ? green(numbers, `${rows.length} packet underlyings all have levels`)
      : red(numbers, `${missing.length}/${rows.length} packet underlyings have no level book: ${missing.join(', ')}`);
  },
};

/** NFO/BFO/MCX positions the sentinel must watch; trackers on cash venues are not exit-sentinel scope. */
const SENTINEL_EXCHANGES = ['NFO', 'BFO', 'MCX'];
const VENUE_OF: Record<string, string> = { NFO: 'NSE', BFO: 'BSE', MCX: 'MCX' };

const sentinelCadence: HealthContract = {
  id: 'trading.sentinel-look-cadence',
  module: 'trade-sentinel',
  files: ['apps/api/src/modules/trade-sentinel/services/sentinel-cycle.service.ts'],
  purpose: `every live, non-held open position gets an agent sentinel look within SENTINEL_LIVE_MAX_GAP_MIN + ${SENTINEL_LOOK_SLACK_MIN} min while its venue is open`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const gapMin = sentinelLiveMaxGapMin();
    if (gapMin === null) return green({ liveMaxGapMin: 0 }, 'SENTINEL_LIVE_MAX_GAP_MIN=0 — forced live looks are off');
    const maxMin = gapMin + SENTINEL_LOOK_SLACK_MIN;
    const since = new Date(now.getTime() - DAY_MS);
    // Newest verdict per (tracker, stamp); which stamps are agent looks is decided by isAgentLookRow below.
    const raw = await prisma.$queryRaw<
      Array<{ id: string; symbol: string; exchange: string; entryTime: unknown; promptVersion: string | null; last: unknown }>
    >`
      /* ops:sentinel-cadence */
      SELECT t.id, t.symbol, t.exchange, t."entryTime", v."promptVersion", max(v."createdAt") AS last
      FROM "trade_trackers" t
      LEFT JOIN "sentinel_verdicts" v ON v."trackerId" = t.id AND v."createdAt" >= (${since}::timestamptz AT TIME ZONE 'UTC')
      WHERE t.status = 'OPEN' AND t.kind = 'POSITION' AND t.exchange IN ('NFO', 'BFO', 'MCX')
      GROUP BY t.id, t.symbol, t.exchange, t."entryTime", v."promptVersion"`;
    const byTracker = new Map<string, { id: string; symbol: string; exchange: string; entryTime: unknown; lastLook: Date | null }>();
    for (const r of raw) {
      const cur = byTracker.get(r.id) ?? { id: r.id, symbol: r.symbol, exchange: r.exchange, entryTime: r.entryTime, lastLook: null };
      const at = asDate(r.last);
      // A LEFT JOIN miss has last = null; rule:/desk-manager/signal-trader stamps are not agent looks.
      if (at && isAgentLookRow({ promptVersion: r.promptVersion }) && (!cur.lastLook || at > cur.lastLook)) cur.lastLook = at;
      byTracker.set(r.id, cur);
    }
    const rows = [...byTracker.values()];
    const hold = String(process.env.AI_AUTO_EXIT_HOLD ?? '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const todayMidnight = istMidnight(istYmd(now)).getTime();
    let watched = 0;
    let held = 0;
    const late: Array<{ symbol: string; gap: number }> = [];
    for (const r of rows) {
      if (!SENTINEL_EXCHANGES.includes(r.exchange)) continue;
      if (isHeld(hold, { id: r.id, symbol: r.symbol })) {
        held++;
        continue;
      }
      const venue = VENUE_OF[r.exchange];
      const sinceOpen = minutesSinceOpen(venue, now);
      if (sinceOpen === null) continue; // its venue is closed now
      watched++;
      const openedAt = todayMidnight + (istMinutes(now) - sinceOpen) * MIN_MS;
      const ref = Math.max(r.lastLook?.getTime() ?? 0, asDate(r.entryTime)?.getTime() ?? 0, openedAt);
      const gap = Math.round(((now.getTime() - ref) / MIN_MS) * 10) / 10;
      if (gap > maxMin) late.push({ symbol: r.symbol, gap });
    }
    late.sort((a, b) => b.gap - a.gap);
    const numbers = {
      openPositions: rows.length,
      watched,
      held,
      late: late.length,
      worstGapMin: late[0]?.gap ?? 0,
      worstSymbol: late[0]?.symbol ?? null,
      maxMin,
    };
    return late.length === 0
      ? green(numbers, `${watched} live position(s) looked at within ${maxMin} min`)
      : red(numbers, `${late.length} live position(s) without an agent sentinel look for > ${maxMin} min: ${late.map((l) => `${l.symbol} ${l.gap}m`).join(', ')}`);
  },
};

/** AI_AUTO_EXIT_DAILY_CAP must never be what stops an exit (11-20: 205 DAILY_CAP skips over 5 h). */
const exitDailyCap: HealthContract = {
  id: 'trading.exit-daily-cap-skips',
  module: 'sentinel-executor',
  files: ['apps/api/src/modules/sentinel-executor/domain/guards.ts', 'apps/api/src/modules/sentinel-executor/domain/auto-exit.config.ts'],
  purpose: 'no AI exit skipped by the daily cap today (ai_exit_executions SKIPPED reason DAILY_CAP = 0)',
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const from = istMidnight(istYmd(now));
    const rows = await prisma.$queryRaw<Array<{ n: unknown; last: unknown; symbols: unknown }>>`
      /* ops:exit-daily-cap */
      SELECT count(*) AS n, max("createdAt") AS last, count(DISTINCT symbol) AS symbols
      FROM "ai_exit_executions"
      WHERE status = 'SKIPPED' AND "createdAt" >= (${from}::timestamptz AT TIME ZONE 'UTC') AND reason = 'DAILY_CAP'`;
    const n = asNum(rows[0]?.n);
    const numbers = { dailyCapSkipsToday: n, symbols: asNum(rows[0]?.symbols), lastAt: iso(asDate(rows[0]?.last)) };
    return n === 0
      ? green(numbers, 'no exit blocked by the daily cap today')
      : red(numbers, `${n} AI exit(s) on ${numbers.symbols} position(s) SKIPPED by DAILY_CAP today — exits are disabled`);
  },
};

/** ai_exit_executions left PLACED > 24 h (10-14 CRUDEOIL row: order complete, tracker closed, never reconciled). */
const exitStuck: HealthContract = {
  id: 'trading.exit-execution-reconciled',
  module: 'sentinel-executor',
  files: ['apps/api/src/modules/sentinel-executor/services/sentinel-exit-executor.service.ts'],
  purpose: 'no ai_exit_executions row stays PLACED for more than 24 h',
  when: 'always',
  severity: 'HYGIENE',
  realertMin: REALERT_MIN.HYGIENE,
  repairs: ['mark-stuck-exit-execution'],
  async probe({ prisma, now }: ProbeDeps) {
    const from = new Date(now.getTime() - 90 * DAY_MS);
    const before = new Date(now.getTime() - DAY_MS);
    const rows = await prisma.$queryRaw<Array<{ n: unknown; oldest: unknown }>>`
      /* ops:exit-stuck */
      SELECT count(*) AS n, min("createdAt") AS oldest FROM "ai_exit_executions"
      WHERE status = 'PLACED' AND "createdAt" >= (${from}::timestamptz AT TIME ZONE 'UTC') AND "createdAt" < (${before}::timestamptz AT TIME ZONE 'UTC')`;
    const n = asNum(rows[0]?.n);
    const numbers = { placedOver24h: n, oldestAt: iso(asDate(rows[0]?.oldest)) };
    return n === 0 ? green(numbers, 'no stuck PLACED exit') : red(numbers, `${n} exit execution(s) PLACED for > 24 h`);
  },
};

const telegramFresh: HealthContract = {
  id: 'trading.telegram-reader-receiving',
  module: 'telegram-reader',
  files: ['apps/api/src/modules/telegram-reader/services/telegram-listener.service.ts'],
  purpose: `the Telegram reader stores channel posts during the NSE session (silence > ${TELEGRAM_SILENCE_MAX_MIN} min = not receiving)`,
  when: 'nse-session',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: ['reconnect-telegram-reader'],
  async probe({ prisma, now }: ProbeDeps) {
    const open = minutesSinceOpen('NSE', now);
    const since = new Date(now.getTime() - DAY_MS);
    const rows = await prisma.$queryRaw<Array<{ last: unknown; lastPosted: unknown }>>`
      /* ops:telegram-fresh */
      SELECT max("receivedAt") AS last, max("postedAt") AS "lastPosted" FROM "telegram_messages" WHERE "receivedAt" >= (${since}::timestamptz AT TIME ZONE 'UTC')`;
    const last = asDate(rows[0]?.last);
    const age = ageMin(last, now);
    const numbers = { lastReceivedAt: iso(last), lastPostedAt: iso(asDate(rows[0]?.lastPosted)), ageMin: age, maxMin: TELEGRAM_SILENCE_MAX_MIN, minSinceOpen: open };
    // Silence is judged only once the session has run long enough to be silent for the limit.
    if (open !== null && open < TELEGRAM_SILENCE_MAX_MIN && (age === null || age > open)) {
      return green(numbers, `NSE opened ${open} min ago — too early to call silence`);
    }
    return age !== null && age <= TELEGRAM_SILENCE_MAX_MIN
      ? green(numbers, `last post stored ${age} min ago`)
      : red(numbers, `no Telegram post stored for ${age ?? '> 1440'} min during the NSE session`);
  },
};

const signalClassified: HealthContract = {
  id: 'trading.signal-intake-classified',
  module: 'signal-intake',
  files: ['apps/api/src/modules/signal-intake/'],
  purpose: `every stored Telegram post is classified (signal_message_classes) within ${CLASSIFY_GRACE_MIN} min`,
  when: 'always',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const from = new Date(now.getTime() - 3 * HOUR_MS);
    const to = new Date(now.getTime() - CLASSIFY_GRACE_MIN * MIN_MS);
    const rows = await prisma.$queryRaw<Array<{ total: unknown; unclassed: unknown }>>`
      /* ops:signal-classified */
      SELECT count(*) AS total, count(*) FILTER (WHERE c.message_id IS NULL) AS unclassed
      FROM "telegram_messages" m LEFT JOIN "signal_message_classes" c ON c.message_id = m.id
      WHERE m."receivedAt" >= (${from}::timestamptz AT TIME ZONE 'UTC') AND m."receivedAt" < (${to}::timestamptz AT TIME ZONE 'UTC')`;
    const total = asNum(rows[0]?.total);
    const unclassed = asNum(rows[0]?.unclassed);
    const numbers = { stored3h: total, unclassified: unclassed };
    return unclassed === 0
      ? green(numbers, `${total} posts in 3 h, all classified`)
      : red(numbers, `${unclassed}/${total} Telegram posts unclassified > ${CLASSIFY_GRACE_MIN} min after arrival`);
  },
};

// ---------------------------------------------------------------- outcome contracts (M0 F10, 2026-11-30)
// Correct code that silently does nothing: the re-entry watcher signalled every session from 11-23 and opened 0 trades
// for 6 sessions, unnoticed. These contracts watch OUTCOMES (entries per signal, blocks per underlying), not liveness.

/** RED when an IST session has more than this many re-entry SIGNAL decisions and no entry. */
export const REENTRY_SIGNALS_MAX_WITHOUT_ENTRY = 10;
/** AMBER (DATA severity: digest, not a page) when one underlying collects more than this many limit_hit rows in a session. */
export const GATE_BLOCKS_MAX_PER_UNDERLYING = 20;

const REENTRY_FILES = [
  'apps/api/src/modules/reentry-watch/reentry-watch.service.ts',
  'apps/api/src/modules/reentry-watch/domain/reentry-rules.ts',
  'apps/api/src/modules/trade-sentinel/services/entry-judge.service.ts',
];

/**
 * Re-entry signals that never become entries. "Entry" = a reentry_watch_decisions row of the session with trade_id
 * (paper/live trade) or signal_order_id (live broker order) set. Brief severity RED → TRADING (paged at once).
 */
const reentrySignalsNoEntries: HealthContract = {
  id: 'trading.reentry-signals-no-entries',
  module: 'reentry-watch',
  files: REENTRY_FILES,
  purpose: `an IST session with > ${REENTRY_SIGNALS_MAX_WITHOUT_ENTRY} re-entry SIGNAL decisions opens at least one entry (trade_id or signal_order_id set)`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const day = istYmd(now);
    const from = istMidnight(day);
    const rows = await prisma.$queryRaw<Array<{ signals: unknown; entries: unknown; underlyings: unknown; lastSignalAt: unknown }>>`
      /* ops:reentry-signals */
      SELECT count(*) FILTER (WHERE action = 'SIGNAL') AS signals,
             count(*) FILTER (WHERE trade_id IS NOT NULL OR signal_order_id IS NOT NULL) AS entries,
             count(DISTINCT underlying) FILTER (WHERE action = 'SIGNAL') AS underlyings,
             max(at) FILTER (WHERE action = 'SIGNAL') AS "lastSignalAt"
      FROM "reentry_watch_decisions" WHERE at >= ${from} AND at <= ${now}`;
    const signals = asNum(rows[0]?.signals);
    const entries = asNum(rows[0]?.entries);
    const numbers = {
      session: day,
      signals,
      entries,
      underlyings: asNum(rows[0]?.underlyings),
      lastSignalAt: iso(asDate(rows[0]?.lastSignalAt)),
      maxSignalsWithoutEntry: REENTRY_SIGNALS_MAX_WITHOUT_ENTRY,
    };
    if (signals > REENTRY_SIGNALS_MAX_WITHOUT_ENTRY && entries === 0) {
      return red(numbers, `${signals} re-entry SIGNALs on ${numbers.underlyings} underlying(s) this session and 0 entries — every signal is being refused`);
    }
    return green(numbers, `${signals} re-entry SIGNAL(s), ${entries} entr${entries === 1 ? 'y' : 'ies'} this session`);
  },
};

/**
 * One underlying blocked by a re-entry limit (limit_hit set: MAX_PER_DAY, RISK_OVER_LIMIT, JUDGE …) again and again in a
 * session: the gate, not the market, is deciding. Brief severity AMBER → DATA (digest, 120-min re-alert).
 */
const gateBlocksHigh: HealthContract = {
  id: 'trading.gate-blocks-high',
  module: 'reentry-watch',
  files: REENTRY_FILES,
  purpose: `no underlying collects more than ${GATE_BLOCKS_MAX_PER_UNDERLYING} limit_hit re-entry decisions in one IST session`,
  when: 'any-venue',
  severity: 'DATA',
  realertMin: REALERT_MIN.DATA,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const day = istYmd(now);
    const from = istMidnight(day);
    const rows = await prisma.$queryRaw<Array<{ underlying: unknown; blocks: unknown; limits: unknown }>>`
      /* ops:gate-blocks */
      SELECT underlying, count(*) AS blocks, string_agg(DISTINCT limit_hit, ',') AS limits
      FROM "reentry_watch_decisions" WHERE at >= ${from} AND at <= ${now} AND limit_hit IS NOT NULL
      GROUP BY underlying ORDER BY count(*) DESC`;
    const all = rows
      .map((r) => ({ underlying: String(r.underlying), blocks: asNum(r.blocks), limits: r.limits == null ? '' : String(r.limits) }))
      .sort((a, b) => b.blocks - a.blocks);
    const heavy = all.filter((r) => r.blocks > GATE_BLOCKS_MAX_PER_UNDERLYING);
    const numbers = {
      session: day,
      underlyingsBlocked: all.length,
      totalBlocks: all.reduce((s, r) => s + r.blocks, 0),
      worstUnderlying: all[0]?.underlying ?? null,
      worstBlocks: all[0]?.blocks ?? 0,
      heavy: heavy.length,
      heavyNames: heavy.map((h) => `${h.underlying} ${h.blocks} (${h.limits})`).join(', ') || null,
      maxPerUnderlying: GATE_BLOCKS_MAX_PER_UNDERLYING,
    };
    return heavy.length === 0
      ? green(numbers, `${numbers.totalBlocks} limit_hit decision(s) this session; none over ${GATE_BLOCKS_MAX_PER_UNDERLYING} on one underlying`)
      : red(numbers, `gate blocking heavily this session (> ${GATE_BLOCKS_MAX_PER_UNDERLYING} limit_hit rows): ${numbers.heavyNames}`);
  },
};

/** The TRADING freshness contracts (last run / look / post age) get the boot grace; the rest are judged at once. */
export const TRADING_CONTRACTS: HealthContract[] = [
  withBootGrace(deskRunRecent),
  deskRunStuck,
  levelBooks,
  withBootGrace(sentinelCadence),
  exitDailyCap,
  exitStuck,
  withBootGrace(telegramFresh),
  signalClassified,
  reentrySignalsNoEntries,
  gateBlocksHigh,
];
