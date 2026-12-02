/**
 * PLAN RESULT ALARMS (M1 Task 26, supreme trader 2026-11-30): same-day outcome contracts for the trade-plan agents, so a
 * plan agent that silently does nothing is caught within the session — a plan nobody looks at, waits that are met but
 * never trade, the order gate refusing everything, a scheduler that stopped beating.
 *
 * Every probe is a single read-only SELECT. With TRADE_PLANS unset (today's prod) the plan contracts are GREEN without
 * a query, and a table that is not migrated yet (missing relation, 42P01) reads GREEN "not deployed" ONLY while
 * TRADE_PLANS is off; with TRADE_PLANS shadow/on a missing table is a failed migration and the probe throws
 * (PROBE_ERROR). The outcome alarms judge a trailing 90-min window so a morning burst does not latch RED all day.
 * Severity TRADING (RED = paged), the accepted mapping for these alarms.
 */
import { NSE_SESSION, nseAnalysisToMin, venueSession } from '../../exit-discipline/session-bars';
import { planVenue } from '../../trade-plans/domain/plan-venue';
import type { PlanStatus, TerminalPlanStatus } from '../../trade-plans/domain/plan.types';
import { parseTradePlansConfig } from '../../trade-plans/trade-plans.config';
import type { HealthContract, ProbeDeps, ProbeResult } from '../domain/ops.types';
import { MIN_MS, REALERT_MIN, ageMin, asDate, asNum, green, iso, red, withBootGrace } from './probe-kit';
import { istMidnight, istMinutes, istYmd, minutesSinceOpen } from './window';

/** A non-terminal plan in an open venue must be looked at (scheduler pass) at least this often (brief: 30 min). */
export const PLAN_SILENT_MIN = 30;
/** RED when the trailing window has at least this many WAIT_MET (then RE_ENTER) events and no REENTRY leg (brief: ≥ 3). */
export const WAITS_MET_MIN_WITHOUT_LEG = 3;
/** RED when more than this many enforced order-gate blocks land in the trailing window (brief: > 5). */
export const ORDER_GATE_BLOCKS_MAX_PER_SESSION = 5;
/** RED when the plan scheduler's heartbeat is older than this while a plan lives in an open venue (brief: 35 min). */
export const PLAN_SCHEDULER_SILENT_MIN = 35;
/** The outcome alarms (waits met, order-gate blocks) judge this trailing window, not the whole session (review r1). */
export const RESULT_WINDOW_MIN = 90;
/** Row cap of the plan reads; hitting it sets `truncated: 'yes'`. */
export const PLAN_ROW_CAP = 500;

/** agent_instances row the plan scheduler beats (Task 23; same values as plan-recovery's PLAN_SCHEDULER_KIND/SUBJECT). */
const SCHEDULER_KIND = 'plan-scheduler';
const SCHEDULER_SUBJECT = 'main';

/**
 * The plan statuses that are not terminal (TERMINAL_PLAN_STATUSES = DONE, CANCELLED). Written as an IN list in the SQL
 * so the (status, next_look_at) index serves it; the type below breaks the build if PlanStatus grows a status.
 */
export const NON_TERMINAL_PLAN_STATUSES = ['WATCHING', 'ENTRY_PENDING', 'IN_TRADE', 'STOOD_ASIDE'] as const;
type MissingNonTerminal = Exclude<Exclude<PlanStatus, TerminalPlanStatus>, (typeof NON_TERMINAL_PLAN_STATUSES)[number]>;
const _exhaustive: [MissingNonTerminal] extends [never] ? true : never = true;
void _exhaustive;

const PLAN_FILES = {
  scheduler: 'apps/api/src/modules/trade-plans/services/plan-scheduler.service.ts',
  look: 'apps/api/src/modules/trade-plans/services/plan-look.service.ts',
  recovery: 'apps/api/src/modules/trade-plans/services/plan-recovery.service.ts',
  reentry: 'apps/api/src/modules/trade-plans/services/plan-reentry.service.ts',
  orderGate: 'apps/api/src/modules/signal-trader/services/order-gate.service.ts',
  orderGateDomain: 'apps/api/src/modules/signal-trader/domain/order-gate.ts',
};

/** Postgres "undefined_table": the M1 tables are not migrated on this database yet. */
export function isMissingRelation(err: unknown): boolean {
  const e = err as { meta?: { code?: unknown }; message?: unknown } | null;
  if (e?.meta?.code === '42P01') return true;
  return /42P01|relation "[^"]+" does not exist/.test(String(e?.message ?? ''));
}

/**
 * A missing table → GREEN "not deployed" while TRADE_PLANS is off (the M1 migration is not expected yet). With
 * TRADE_PLANS shadow/on it is a failed migration: re-thrown like every other error (the loop records PROBE_ERROR).
 */
function greenWhenNotDeployed(c: HealthContract): HealthContract {
  const probe = c.probe.bind(c);
  return {
    ...c,
    async probe(deps: ProbeDeps): Promise<ProbeResult> {
      try {
        return await probe(deps);
      } catch (err) {
        if (!isMissingRelation(err) || parseTradePlansConfig(process.env).mode !== 'off') throw err;
        const m = /relation "([^"]+)"/.exec(String((err as { message?: unknown })?.message ?? ''));
        return green({ deployed: 'no', table: m?.[1] ?? null }, `trade-plan tables not deployed on this database (${m?.[1] ?? 'missing relation'}) and TRADE_PLANS=off — nothing to judge`);
      }
    },
  };
}

/**
 * The instant (ms) silence is judged at on `venue`: now, except for the NSE family after the dated closing-auction cut
 * (nseAnalysisToMin — 15:15 IST until 2026-12-06, 15:30 from 2026-12-07), where no 15m analysis bar closes, so the
 * clock stops at the cut.
 */
export function judgeAtMs(venue: string, now: Date): number {
  if (venueSession(venue) !== NSE_SESSION) return now.getTime();
  const cut = istMidnight(istYmd(now)).getTime() + nseAnalysisToMin(now.getTime()) * MIN_MS;
  return Math.min(now.getTime(), cut);
}

/** Today's open (ms) of `venue` when it is open now, else null. */
function openedAtMs(venue: string, now: Date): number | null {
  const since = minutesSinceOpen(venue, now);
  if (since === null) return null;
  return istMidnight(istYmd(now)).getTime() + (istMinutes(now) - since) * MIN_MS;
}

/** A plan read's venue via the shared planVenue (underlyingRef → contract → MCX underlying name → NSE). */
function venueOfRow(r: { underlying?: unknown; refExchange?: unknown; contractExchange?: unknown }): string {
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  return planVenue({
    underlying: str(r.underlying),
    body: { underlyingRef: { exchange: str(r.refExchange) }, contract: { exchange: str(r.contractExchange) } },
  });
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const ms = (d: Date | null) => (d ? d.getTime() : 0);

const planSilent: HealthContract = {
  id: 'trading.plan-silent',
  module: 'trade-plans',
  files: [PLAN_FILES.scheduler, PLAN_FILES.look, PLAN_FILES.recovery],
  purpose: `every non-terminal, unexpired trade plan in an open venue is looked at (last_look_at) within ${PLAN_SILENT_MIN} min`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const mode = parseTradePlansConfig(process.env).mode;
    if (mode === 'off') return green({ mode }, 'TRADE_PLANS=off — no plan agent runs');
    const rows = await prisma.$queryRaw<
      Array<{
        id: string;
        underlying: string;
        status: string;
        mode: string;
        refExchange: string | null;
        contractExchange: string | null;
        lastLookAt: unknown;
        createdAt: unknown;
        validUntil: unknown;
      }>
    >`
      /* ops:plan-silent */
      SELECT id, underlying, status, mode,
             body->'underlyingRef'->>'exchange' AS "refExchange", body->'contract'->>'exchange' AS "contractExchange",
             last_look_at AS "lastLookAt", created_at AS "createdAt", valid_until AS "validUntil"
      FROM "trade_plans"
      WHERE status IN ('WATCHING', 'ENTRY_PENDING', 'IN_TRADE', 'STOOD_ASIDE')
      ORDER BY created_at LIMIT 500`;
    let watched = 0;
    let expired = 0;
    const silent: Array<{ id: string; label: string; gap: number; lastLookAt: Date | null }> = [];
    for (const r of rows) {
      const venue = venueOfRow(r);
      const opened = openedAtMs(venue, now);
      if (opened === null) continue; // its venue is closed now
      const validUntil = asDate(r.validUntil);
      if (validUntil && validUntil.getTime() <= now.getTime()) {
        expired++; // past validUntil: the scheduler's to close, not a silent agent (as plan-recovery's silentCheck)
        continue;
      }
      watched++;
      const last = asDate(r.lastLookAt);
      // Silence starts at the latest of: the last look, the plan's creation, today's venue open.
      const ref = Math.max(ms(last), ms(asDate(r.createdAt)), opened);
      const gap = round1((judgeAtMs(venue, now) - ref) / MIN_MS);
      if (gap > PLAN_SILENT_MIN) silent.push({ id: String(r.id), label: `${r.underlying} ${r.status} ${r.mode}`, gap, lastLookAt: last });
    }
    silent.sort((a, b) => b.gap - a.gap);
    const numbers = {
      mode,
      nonTerminal: rows.length,
      truncated: rows.length >= PLAN_ROW_CAP ? 'yes' : 'no',
      watched,
      expired,
      silent: silent.length,
      worstPlan: silent[0]?.id ?? null,
      worstGapMin: silent[0]?.gap ?? 0,
      worstLastLookAt: iso(silent[0]?.lastLookAt ?? null),
      maxMin: PLAN_SILENT_MIN,
    };
    return silent.length === 0
      ? green(numbers, `${watched} plan(s) in an open venue, all looked at within ${PLAN_SILENT_MIN} min`)
      : red(
          numbers,
          `${silent.length} trade plan(s) with no look for > ${PLAN_SILENT_MIN} min in an open venue: ${silent
            .slice(0, 5)
            .map((s) => `${s.id} (${s.label}) ${s.gap}m`)
            .join(', ')} — the plan agent is silent`,
        );
  },
};

const planWaitsMetNoEntries: HealthContract = {
  id: 'trading.plan-waits-met-no-entries',
  module: 'trade-plans',
  files: [PLAN_FILES.scheduler, PLAN_FILES.reentry, PLAN_FILES.orderGate],
  purpose:
    `>= ${WAITS_MET_MIN_WITHOUT_LEG} WAIT_MET (then RE_ENTER) plan events in the last ${RESULT_WINDOW_MIN} min are followed by at least one ` +
    `REENTRY leg (paper or live). Note: late-session waits refused by hard limits (no entry in the venue's last 30 min, ` +
    `no F&O-stock entry after 15:10 IST, re-entry caps) can trip it legitimately — read the refusals before acting. ` +
    `Code-fired continuation re-entries (the plan look's legacy continuation rule) write no WAIT_MET event and are not counted as waits met; ` +
    `their REENTRY legs do count as entries that answer the waits`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const cfg = parseTradePlansConfig(process.env);
    // reentry is capped at off when TRADE_PLANS is off; with the re-entry path off no leg is expected by design.
    if (cfg.reentry === 'off') return green({ mode: cfg.mode, reentry: cfg.reentry }, 'TRADE_PLAN_REENTRY=off — no re-entry legs are expected');
    const since = new Date(now.getTime() - RESULT_WINDOW_MIN * MIN_MS);
    // Legs count from the FIRST wait of the window: a leg before the waits does not answer them.
    const rows = await prisma.$queryRaw<
      Array<{ waitsMet: unknown; plans: unknown; firstMetAt: unknown; lastMetAt: unknown; paperLegs: unknown; liveLegs: unknown }>
    >`
      /* ops:plan-waits-met */
      SELECT w.n AS "waitsMet", w.plans, w.first AS "firstMetAt", w.last AS "lastMetAt", l.paper AS "paperLegs", l.live AS "liveLegs"
      FROM (SELECT count(*) AS n, count(DISTINCT plan_id) AS plans, min(at) AS first, max(at) AS last
            FROM "trade_plan_events"
            WHERE kind = 'WAIT_MET' AND at >= ${since} AND at <= ${now} AND payload->>'then' = 'RE_ENTER') w
      CROSS JOIN LATERAL
           (SELECT count(*) FILTER (WHERE mode = 'PAPER') AS paper, count(*) FILTER (WHERE mode = 'LIVE') AS live
            FROM "trade_plan_legs"
            WHERE kind = 'REENTRY' AND at >= w.first AND at <= ${now}) l`;
    const waitsMet = asNum(rows[0]?.waitsMet);
    const paper = asNum(rows[0]?.paperLegs);
    const live = asNum(rows[0]?.liveLegs);
    const numbers = {
      reentry: cfg.reentry,
      windowMin: RESULT_WINDOW_MIN,
      waitsMet,
      plans: asNum(rows[0]?.plans),
      firstMetAt: iso(asDate(rows[0]?.firstMetAt)),
      lastMetAt: iso(asDate(rows[0]?.lastMetAt)),
      paperLegs: paper,
      liveLegs: live,
      reentryLegs: paper + live,
      minWaitsMet: WAITS_MET_MIN_WITHOUT_LEG,
    };
    if (waitsMet >= WAITS_MET_MIN_WITHOUT_LEG && paper + live === 0) {
      return red(
        numbers,
        `${waitsMet} WAIT_MET (then RE_ENTER) on ${numbers.plans} plan(s) in the last ${RESULT_WINDOW_MIN} min and 0 REENTRY legs (paper or live) since — the plans are "safe" because they never trade (late-session hard-limit refusals can also cause this)`,
      );
    }
    return green(numbers, `${waitsMet} re-entry wait(s) met in the last ${RESULT_WINDOW_MIN} min, ${paper + live} REENTRY leg(s) since`);
  },
};

const orderGateBlocksHigh: HealthContract = {
  id: 'trading.order-gate-blocks-high',
  module: 'signal-trader',
  files: [PLAN_FILES.orderGate, PLAN_FILES.orderGateDomain],
  purpose: `no more than ${ORDER_GATE_BLOCKS_MAX_PER_SESSION} enforced order-gate blocks (gate_block_grades source 'order-gate') in the last ${RESULT_WINDOW_MIN} min`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    // Not gated on TRADE_PLANS: ORDER_GATE=enforce writes 'order-gate' rows for legacy orders too; no rows = GREEN.
    const since = new Date(now.getTime() - RESULT_WINDOW_MIN * MIN_MS);
    const rows = await prisma.$queryRaw<Array<{ blocks: unknown; underlyings: unknown; names: unknown; lastAt: unknown }>>`
      /* ops:plan-order-gate-blocks */
      SELECT count(*) AS blocks, count(DISTINCT underlying) AS underlyings,
             string_agg(DISTINCT underlying, ',') AS names, max(at) AS "lastAt"
      FROM "gate_block_grades"
      WHERE source = 'order-gate' AND at >= ${since} AND at <= ${now}`;
    const blocks = asNum(rows[0]?.blocks);
    const numbers = {
      windowMin: RESULT_WINDOW_MIN,
      blocks,
      underlyings: asNum(rows[0]?.underlyings),
      names: rows[0]?.names == null ? null : String(rows[0].names),
      lastAt: iso(asDate(rows[0]?.lastAt)),
      maxPerWindow: ORDER_GATE_BLOCKS_MAX_PER_SESSION,
    };
    return blocks > ORDER_GATE_BLOCKS_MAX_PER_SESSION
      ? red(
          numbers,
          `${blocks} orders blocked by the order gate in the last ${RESULT_WINDOW_MIN} min (> ${ORDER_GATE_BLOCKS_MAX_PER_SESSION}) on ${numbers.names ?? '?'} — the gate, not the market, is deciding`,
        )
      : green(numbers, `${blocks} order-gate block(s) in the last ${RESULT_WINDOW_MIN} min`);
  },
};

const planSchedulerHeartbeat: HealthContract = {
  id: 'trading.plan-scheduler-heartbeat',
  module: 'trade-plans',
  files: [PLAN_FILES.scheduler, PLAN_FILES.recovery],
  purpose: `the plan scheduler heartbeat (agent_instances plan-scheduler/main) is at most ${PLAN_SCHEDULER_SILENT_MIN} min old while a non-terminal, unexpired plan lives in an open venue`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const mode = parseTradePlansConfig(process.env).mode;
    if (mode === 'off') return green({ mode }, 'TRADE_PLANS=off — the plan scheduler does not run');
    const rows = await prisma.$queryRaw<
      Array<{ underlying: string | null; refExchange: string | null; contractExchange: string | null; plans: unknown; heartbeatAt: unknown }>
    >`
      /* ops:plan-scheduler-heartbeat */
      SELECT underlying, body->'underlyingRef'->>'exchange' AS "refExchange", body->'contract'->>'exchange' AS "contractExchange",
             count(*) AS plans,
             (SELECT max(heartbeat_at) FROM "agent_instances" WHERE kind = ${SCHEDULER_KIND} AND subject_id = ${SCHEDULER_SUBJECT}) AS "heartbeatAt"
      FROM "trade_plans"
      WHERE status IN ('WATCHING', 'ENTRY_PENDING', 'IN_TRADE', 'STOOD_ASIDE') AND valid_until > ${now}
      GROUP BY 1, 2, 3`;
    const plans = rows.reduce((s, r) => s + asNum(r.plans), 0);
    const heartbeat = asDate(rows[0]?.heartbeatAt);
    let inOpen = 0;
    let earliestOpen: number | null = null;
    let judgeAt: number | null = null;
    for (const r of rows) {
      const venue = venueOfRow(r);
      const opened = openedAtMs(venue, now);
      if (opened === null) continue;
      inOpen += asNum(r.plans);
      earliestOpen = earliestOpen === null ? opened : Math.min(earliestOpen, opened);
      judgeAt = Math.max(judgeAt ?? 0, judgeAtMs(venue, now));
    }
    const base = { mode, plans, plansInOpenVenue: inOpen, heartbeatAt: iso(heartbeat), heartbeatAgeMin: ageMin(heartbeat, now), maxMin: PLAN_SCHEDULER_SILENT_MIN };
    if (plans === 0) return green({ ...base, gapMin: null }, 'no non-terminal plan — the scheduler has nothing to evaluate');
    if (earliestOpen === null || judgeAt === null) return green({ ...base, gapMin: null }, `${plans} plan(s), none in an open venue`);
    // Expected beating since the later of the last heartbeat and today's first open among the plans' venues.
    const ref = Math.max(ms(heartbeat), earliestOpen);
    const gap = round1((judgeAt - ref) / MIN_MS);
    const numbers = { ...base, gapMin: gap };
    return gap > PLAN_SCHEDULER_SILENT_MIN
      ? red(
          numbers,
          `the plan scheduler has not beaten for ${gap} min (last heartbeat ${iso(heartbeat) ?? 'never'}) while ${inOpen} plan(s) live in an open venue — waits and looks are not evaluated`,
        )
      : green(numbers, `scheduler beat ${heartbeat ? `${ageMin(heartbeat, now)} min ago` : 'not yet (venue just opened)'}; ${inOpen} plan(s) in an open venue`);
  },
};

/** The freshness alarms get the boot grace; with TRADE_PLANS off a missing M1 table reads GREEN "not deployed". */
export const PLAN_CONTRACTS: HealthContract[] = [
  withBootGrace(greenWhenNotDeployed(planSilent)),
  greenWhenNotDeployed(planWaitsMetNoEntries),
  greenWhenNotDeployed(orderGateBlocksHigh),
  withBootGrace(greenWhenNotDeployed(planSchedulerHeartbeat)),
];
