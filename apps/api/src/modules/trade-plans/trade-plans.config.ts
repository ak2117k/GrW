/**
 * Trade-plan settings. Env-only, parsed once. Every flag defaults to off; with TRADE_PLANS, TRADE_PLAN_ADD and
 * TRADE_PLAN_REENTRY unset nothing in M1 acts. Limit values can only TIGHTEN: a value above the owner-decided cap
 * (or malformed) falls back to the default and is listed in `problems`.
 */

export type TradePlansMode = 'off' | 'shadow' | 'on';
export type TradePlanStageMode = 'off' | 'paper' | 'on';

export interface TradePlansConfig {
  /** TRADE_PLANS — off (default) | shadow | on. */
  mode: TradePlansMode;
  /** TRADE_PLAN_ADD — off (default) | paper | on. Never above TRADE_PLANS: off when plans are off, paper when shadow. */
  add: TradePlanStageMode;
  /** TRADE_PLAN_REENTRY — off (default) | paper | on. Same ceiling as `add`. */
  reentry: TradePlanStageMode;
  /** TRADE_PLAN_MAX_LIVE — max non-terminal plans per user (≤ 8). */
  maxLivePlans: number;
  /** TRADE_PLAN_MAX_LOTS — max lots per plan when adding (owner cap 2). */
  maxLots: number;
  /** TRADE_PLAN_REENTRIES_PER_PLAN (≤ 4). */
  reentriesPerPlan: number;
  /** TRADE_PLAN_REENTRIES_PER_DAY (≤ 6). */
  reentriesPerDay: number;
  /** TRADE_PLAN_REENTRY_LOSS_STOP — stop re-entering after this many losing re-entries (≤ 3). */
  reentryLossStop: number;
  /** TRADE_PLAN_RISK_RUPEES — ₹ risk per plan order (≤ 2000). */
  riskRupees: number;
  /** No new entry / re-entry / add in the venue's last N minutes (fixed 30). */
  noEntryLastMin: number;
  /** TRADE_PLAN_FNO_STOCK_CUTOFF_IST — no F&O-stock entry at/after this IST HH:MM (≤ '15:10'). */
  fnoStockCutoffIst: string;
  /** Paper before live: 5 sessions or 20 graded decisions, whichever is later (owner 2026-11-30, fixed). */
  promoteSessions: number;
  promoteDecisions: number;
  /** TRADE_PLAN_MODEL — null = caller's default model. */
  model: string | null;
  /** HUB_OWNER_USER_ID. */
  ownerUserId: string | null;
  /** Human-readable notes on env values that were ignored or clamped. Empty when env is clean. */
  problems: string[];
}

export const TRADE_PLAN_DEFAULTS = Object.freeze({
  maxLivePlans: 8,
  maxLots: 2,
  reentriesPerPlan: 4,
  reentriesPerDay: 6,
  reentryLossStop: 3,
  riskRupees: 2000,
  noEntryLastMin: 30,
  fnoStockCutoffIst: '15:10',
  promoteSessions: 5,
  promoteDecisions: 20,
});

type Env = Record<string, string | undefined>;

const MODES: readonly TradePlansMode[] = ['off', 'shadow', 'on'];
const STAGES: readonly TradePlanStageMode[] = ['off', 'paper', 'on'];

const norm = (v: string | undefined) => String(v ?? '').trim().toLowerCase();

function pick<T extends string>(env: Env, name: string, allowed: readonly T[], problems: string[]): T {
  const raw = norm(env[name]);
  if (!raw) return 'off' as T;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  problems.push(`${name}='${env[name]}' is not one of ${allowed.join('|')}; using off`);
  return 'off' as T;
}

/** A stage flag (add / re-entry) can never run above the plans flag. */
function capStage(name: string, v: TradePlanStageMode, mode: TradePlansMode, problems: string[]): TradePlanStageMode {
  if (v === 'off') return v;
  if (mode === 'off') {
    problems.push(`${name}=${v} ignored: TRADE_PLANS is off`);
    return 'off';
  }
  if (mode === 'shadow' && v === 'on') {
    problems.push(`${name}=on capped to paper: TRADE_PLANS is shadow`);
    return 'paper';
  }
  return v;
}

/** Integer limit that may only tighten: within [min, max], else the default (= max) plus a problem. */
function limit(env: Env, name: string, def: number, min: number, problems: string[]): number {
  const raw = String(env[name] ?? '').trim();
  if (!raw) return def;
  const n = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n) || n < min) {
    problems.push(`${name}='${raw}' is not an integer ≥ ${min}; using ${def}`);
    return def;
  }
  if (n > def) {
    problems.push(`${name}=${n} would loosen the cap ${def}; using ${def}`);
    return def;
  }
  return n;
}

function cutoff(env: Env, name: string, def: string, problems: string[]): string {
  const raw = String(env[name] ?? '').trim();
  if (!raw) return def;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(raw);
  if (!m) {
    problems.push(`${name}='${raw}' is not HH:MM; using ${def}`);
    return def;
  }
  if (raw > def) {
    problems.push(`${name}=${raw} is later than ${def} (closing auction); using ${def}`);
    return def;
  }
  if (raw < '09:15') problems.push(`${name}=${raw} is before the 09:15 open: no F&O-stock entries all session`);
  return raw;
}

export function parseTradePlansConfig(env: Env): TradePlansConfig {
  const problems: string[] = [];
  const d = TRADE_PLAN_DEFAULTS;
  const mode = pick(env, 'TRADE_PLANS', MODES, problems);
  const add = capStage('TRADE_PLAN_ADD', pick(env, 'TRADE_PLAN_ADD', STAGES, problems), mode, problems);
  const reentry = capStage('TRADE_PLAN_REENTRY', pick(env, 'TRADE_PLAN_REENTRY', STAGES, problems), mode, problems);
  const model = String(env.TRADE_PLAN_MODEL ?? '').trim();
  const owner = String(env.HUB_OWNER_USER_ID ?? '').trim();
  return {
    mode,
    add,
    reentry,
    maxLivePlans: limit(env, 'TRADE_PLAN_MAX_LIVE', d.maxLivePlans, 0, problems),
    maxLots: limit(env, 'TRADE_PLAN_MAX_LOTS', d.maxLots, 1, problems),
    reentriesPerPlan: limit(env, 'TRADE_PLAN_REENTRIES_PER_PLAN', d.reentriesPerPlan, 0, problems),
    reentriesPerDay: limit(env, 'TRADE_PLAN_REENTRIES_PER_DAY', d.reentriesPerDay, 0, problems),
    reentryLossStop: limit(env, 'TRADE_PLAN_REENTRY_LOSS_STOP', d.reentryLossStop, 1, problems),
    riskRupees: limit(env, 'TRADE_PLAN_RISK_RUPEES', d.riskRupees, 1, problems),
    noEntryLastMin: d.noEntryLastMin,
    fnoStockCutoffIst: cutoff(env, 'TRADE_PLAN_FNO_STOCK_CUTOFF_IST', d.fnoStockCutoffIst, problems),
    promoteSessions: d.promoteSessions,
    promoteDecisions: d.promoteDecisions,
    model: model || null,
    ownerUserId: owner || null,
    problems,
  };
}
