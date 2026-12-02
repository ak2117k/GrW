/**
 * PLAN RESULT ALARMS (M1 Task 26, supreme trader 2026-11-30): same-day outcome contracts for the trade-plan agents, so a
 * plan agent that silently does nothing is caught within the session — a plan nobody looks at, waits that are met but
 * never trade, the order gate refusing everything, a scheduler that stopped beating.
 *
 * Every probe is a single read-only SELECT. With TRADE_PLANS unset (today's prod) the plan contracts are GREEN without
 * a query, and a table that is not migrated yet (missing relation, 42P01) reads GREEN "not deployed" — never a false
 * alarm and never a crashed probe loop. Severity TRADING (RED = paged), the accepted mapping for these alarms.
 */
import { NSE_SESSION, nseAnalysisToMin, venueSession } from '../../exit-discipline/session-bars';
import type { PlanStatus, TerminalPlanStatus } from '../../trade-plans/domain/plan.types';
import { parseTradePlansConfig } from '../../trade-plans/trade-plans.config';
import type { HealthContract, ProbeDeps, ProbeResult } from '../domain/ops.types';
import { MIN_MS, REALERT_MIN, ageMin, asDate, asNum, green, iso, red, withBootGrace } from './probe-kit';
import { istMidnight, istMinutes, istYmd, minutesSinceOpen } from './window';

/** A non-terminal plan in an open venue must be looked at (scheduler pass) at least this often (brief: 30 min). */
export const PLAN_SILENT_MIN = 30;
/** RED when an IST session has at least this many WAIT_MET (then RE_ENTER) events and no REENTRY leg (brief: ≥ 3). */
export const WAITS_MET_MIN_WITHOUT_LEG = 3;
/** RED when more than this many enforced order-gate blocks land in one IST session (brief: > 5). */
export const ORDER_GATE_BLOCKS_MAX_PER_SESSION = 5;
/** RED when the plan scheduler's heartbeat is older than this while a plan lives in an open venue (brief: 35 min). */
export const PLAN_SCHEDULER_SILENT_MIN = 35;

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

/** A missing table → GREEN "not deployed"; every other error is re-thrown (the loop records PROBE_ERROR). */
function greenWhenNotDeployed(c: HealthContract): HealthContract {
  const probe = c.probe.bind(c);
  return {
    ...c,
    async probe(deps: ProbeDeps): Promise<ProbeResult> {
      try {
        return await probe(deps);
      } catch (err) {
        if (!isMissingRelation(err)) throw err;
        const m = /relation "([^"]+)"/.exec(String((err as { message?: unknown })?.message ?? ''));
        return green({ deployed: 'no', table: m?.[1] ?? null }, `trade-plan tables not deployed on this database (${m?.[1] ?? 'missing relation'}) — nothing to judge`);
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

const round1 = (n: number) => Math.round(n * 10) / 10;
const ms = (d: Date | null) => (d ? d.getTime() : 0);

const planSilent: HealthContract = {
  id: 'trading.plan-silent',
  module: 'trade-plans',
  files: [PLAN_FILES.scheduler, PLAN_FILES.look, PLAN_FILES.recovery],
  purpose: `every non-terminal trade plan in an open venue is looked at (last_look_at) within ${PLAN_SILENT_MIN} min`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const mode = parseTradePlansConfig(process.env).mode;
    if (mode === 'off') return green({ mode }, 'TRADE_PLANS=off — no plan agent runs');
    const rows = await prisma.$queryRaw<
      Array<{ id: string; underlying: string; status: string; mode: string; venue: string; lastLookAt: unknown; createdAt: unknown }>
    >`
      /* ops:plan-silent */
      SELECT id, underlying, status, mode,
             COALESCE(NULLIF(body->'underlyingRef'->>'exchange', ''), NULLIF(body->'contract'->>'exchange', ''), 'NSE') AS venue,
             last_look_at AS "lastLookAt", created_at AS "createdAt"
      FROM "trade_plans"
      WHERE status IN ('WATCHING', 'ENTRY_PENDING', 'IN_TRADE', 'STOOD_ASIDE')
      ORDER BY created_at LIMIT 500`;
    let watched = 0;
    const silent: Array<{ id: string; label: string; gap: number; lastLookAt: Date | null }> = [];
    for (const r of rows) {
      const venue = String(r.venue || 'NSE').toUpperCase();
      const opened = openedAtMs(venue, now);
      if (opened === null) continue; // its venue is closed now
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
      watched,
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
  purpose: `an IST session with >= ${WAITS_MET_MIN_WITHOUT_LEG} WAIT_MET (then RE_ENTER) plan events opens at least one REENTRY leg (paper or live)`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const cfg = parseTradePlansConfig(process.env);
    // reentry is capped at off when TRADE_PLANS is off; with the re-entry path off no leg is expected by design.
    if (cfg.reentry === 'off') return green({ mode: cfg.mode, reentry: cfg.reentry }, 'TRADE_PLAN_REENTRY=off — no re-entry legs are expected');
    const day = istYmd(now);
    const from = istMidnight(day);
    const rows = await prisma.$queryRaw<Array<{ waitsMet: unknown; plans: unknown; lastMetAt: unknown; paperLegs: unknown; liveLegs: unknown }>>`
      /* ops:plan-waits-met */
      SELECT w.n AS "waitsMet", w.plans, w.last AS "lastMetAt", l.paper AS "paperLegs", l.live AS "liveLegs"
      FROM (SELECT count(*) AS n, count(DISTINCT plan_id) AS plans, max(at) AS last
            FROM "trade_plan_events"
            WHERE kind = 'WAIT_MET' AND at >= ${from} AND at <= ${now} AND payload->>'then' = 'RE_ENTER') w,
           (SELECT count(*) FILTER (WHERE mode = 'PAPER') AS paper, count(*) FILTER (WHERE mode = 'LIVE') AS live
            FROM "trade_plan_legs"
            WHERE kind = 'REENTRY' AND at >= ${from} AND at <= ${now}) l`;
    const waitsMet = asNum(rows[0]?.waitsMet);
    const paper = asNum(rows[0]?.paperLegs);
    const live = asNum(rows[0]?.liveLegs);
    const numbers = {
      session: day,
      reentry: cfg.reentry,
      waitsMet,
      plans: asNum(rows[0]?.plans),
      lastMetAt: iso(asDate(rows[0]?.lastMetAt)),
      paperLegs: paper,
      liveLegs: live,
      reentryLegs: paper + live,
      minWaitsMet: WAITS_MET_MIN_WITHOUT_LEG,
    };
    if (waitsMet >= WAITS_MET_MIN_WITHOUT_LEG && paper + live === 0) {
      return red(
        numbers,
        `${waitsMet} WAIT_MET (then RE_ENTER) on ${numbers.plans} plan(s) this session and 0 REENTRY legs (paper or live) — the plans are "safe" because they never trade`,
      );
    }
    return green(numbers, `${waitsMet} re-entry wait(s) met, ${paper + live} REENTRY leg(s) this session`);
  },
};

const orderGateBlocksHigh: HealthContract = {
  id: 'trading.order-gate-blocks-high',
  module: 'signal-trader',
  files: [PLAN_FILES.orderGate, PLAN_FILES.orderGateDomain],
  purpose: `no more than ${ORDER_GATE_BLOCKS_MAX_PER_SESSION} enforced order-gate blocks (gate_block_grades source 'order-gate') in one IST session`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    // Not gated on TRADE_PLANS: ORDER_GATE=enforce writes 'order-gate' rows for legacy orders too; no rows = GREEN.
    const day = istYmd(now);
    const from = istMidnight(day);
    const rows = await prisma.$queryRaw<Array<{ blocks: unknown; underlyings: unknown; names: unknown; lastAt: unknown }>>`
      /* ops:plan-order-gate-blocks */
      SELECT count(*) AS blocks, count(DISTINCT underlying) AS underlyings,
             string_agg(DISTINCT underlying, ',') AS names, max(at) AS "lastAt"
      FROM "gate_block_grades"
      WHERE source = 'order-gate' AND at >= ${from} AND at <= ${now}`;
    const blocks = asNum(rows[0]?.blocks);
    const numbers = {
      session: day,
      blocks,
      underlyings: asNum(rows[0]?.underlyings),
      names: rows[0]?.names == null ? null : String(rows[0].names),
      lastAt: iso(asDate(rows[0]?.lastAt)),
      maxPerSession: ORDER_GATE_BLOCKS_MAX_PER_SESSION,
    };
    return blocks > ORDER_GATE_BLOCKS_MAX_PER_SESSION
      ? red(numbers, `${blocks} orders blocked by the order gate this session (> ${ORDER_GATE_BLOCKS_MAX_PER_SESSION}) on ${numbers.names ?? '?'} — the gate, not the market, is deciding`)
      : green(numbers, `${blocks} order-gate block(s) this session`);
  },
};

const planSchedulerHeartbeat: HealthContract = {
  id: 'trading.plan-scheduler-heartbeat',
  module: 'trade-plans',
  files: [PLAN_FILES.scheduler, PLAN_FILES.recovery],
  purpose: `the plan scheduler heartbeat (agent_instances plan-scheduler/main) is at most ${PLAN_SCHEDULER_SILENT_MIN} min old while a non-terminal plan lives in an open venue`,
  when: 'any-venue',
  severity: 'TRADING',
  realertMin: REALERT_MIN.TRADING,
  repairs: [],
  async probe({ prisma, now }: ProbeDeps) {
    const mode = parseTradePlansConfig(process.env).mode;
    if (mode === 'off') return green({ mode }, 'TRADE_PLANS=off — the plan scheduler does not run');
    const rows = await prisma.$queryRaw<Array<{ venue: string; plans: unknown; heartbeatAt: unknown }>>`
      /* ops:plan-scheduler-heartbeat */
      SELECT COALESCE(NULLIF(body->'underlyingRef'->>'exchange', ''), NULLIF(body->'contract'->>'exchange', ''), 'NSE') AS venue,
             count(*) AS plans,
             (SELECT max(heartbeat_at) FROM "agent_instances" WHERE kind = ${SCHEDULER_KIND} AND subject_id = ${SCHEDULER_SUBJECT}) AS "heartbeatAt"
      FROM "trade_plans"
      WHERE status IN ('WATCHING', 'ENTRY_PENDING', 'IN_TRADE', 'STOOD_ASIDE')
      GROUP BY 1`;
    const plans = rows.reduce((s, r) => s + asNum(r.plans), 0);
    const heartbeat = asDate(rows[0]?.heartbeatAt);
    let inOpen = 0;
    let earliestOpen: number | null = null;
    let judgeAt: number | null = null;
    for (const r of rows) {
      const venue = String(r.venue || 'NSE').toUpperCase();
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

/** The freshness alarms get the boot grace; every contract reads a missing M1 table as GREEN "not deployed". */
export const PLAN_CONTRACTS: HealthContract[] = [
  withBootGrace(greenWhenNotDeployed(planSilent)),
  greenWhenNotDeployed(planWaitsMetNoEntries),
  greenWhenNotDeployed(orderGateBlocksHigh),
  withBootGrace(greenWhenNotDeployed(planSchedulerHeartbeat)),
];
