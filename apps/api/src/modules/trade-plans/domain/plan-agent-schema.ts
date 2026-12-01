import { toJson } from '../../desk-manager/domain/manager-schema';
import type { PlanDecision, PlanReply, WaitCondition, WaitFor } from './plan.types';
import { parseWaitCondition } from './wait-for';

/**
 * The plan agent's reply contract (spec 2026-11-30 §6.3): the JSON schema shown to the model in the system prompt (a
 * request, not a guarantee — like MANAGER_REPLY_SCHEMA it is not sent as a grammar) and parsePlanReply, which re-checks
 * the shape in code. Strict: exactly ONE decision, no unknown fields, numbers are real numbers, every WaitCondition goes
 * through wait-for.ts's parseWaitCondition. Shape only here; trading rules are plan-agent-validate.ts's job.
 *
 * `cancelWait` is the agent's WRITTEN REASON for dropping its stored WAIT_FOR (e.g. 'retest failed: 13:00 close 25,880'),
 * or null. A look that replaces an active WAIT_FOR without it is GOALPOST_WITHOUT_REASON.
 */

export const PLAN_REPORT_MAX_CHARS = 600;
/** A WAIT_FOR may live at most this many closed 15m bars (~3 NSE sessions). */
export const PLAN_WAIT_MAX_BARS = 75;
/** STAND_ASIDE by time: at most one full NSE session of minutes. */
export const PLAN_STAND_ASIDE_MAX_MIN = 375;

export const PLAN_ACTIONS = ['HOLD', 'MOVE_SL', 'MOVE_TARGET', 'ADD', 'BOOK', 'EXIT', 'RE_ENTER', 'WAIT_FOR', 'STAND_ASIDE'] as const;
const WAIT_THEN: readonly WaitFor['then'][] = ['RE_ENTER', 'ADD', 'EXIT', 'LOOK'];

const str = { type: 'string' } as const;
const num = { type: 'number' } as const;
const int = { type: 'integer' } as const;

const WAIT_CONDITION_SCHEMA = {
  anyOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'level', 'closes'],
      properties: { kind: { type: 'string', enum: ['CLOSE_ABOVE', 'CLOSE_BELOW'] }, level: num, closes: { type: 'integer', enum: [1, 2] } },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'side', 'level', 'withinBars'],
      properties: { kind: { type: 'string', enum: ['RETEST_HOLD'] }, side: { type: 'string', enum: ['ABOVE', 'BELOW'] }, level: num, withinBars: int },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'low', 'high'],
      properties: { kind: { type: 'string', enum: ['CLOSE_IN_ZONE'] }, low: num, high: num },
    },
  ],
} as const;

const COMMON = {
  reason: str,
  evidence: { type: 'array', items: str },
  profitRisk: { anyOf: [{ type: 'null' }, num] },
  barTs: int,
} as const;

const decision = (action: (typeof PLAN_ACTIONS)[number], props: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  required: ['action', ...Object.keys(props), ...Object.keys(COMMON)],
  properties: { action: { type: 'string', enum: [action] }, ...props, ...COMMON },
});

export const PLAN_REPLY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['decision', 'report', 'cancelWait'],
  properties: {
    decision: {
      anyOf: [
        decision('HOLD', {}),
        decision('MOVE_SL', { underlyingSl: num }),
        decision('MOVE_TARGET', { underlyingTargets: { type: 'array', items: num } }),
        decision('ADD', { lots: { type: 'integer', enum: [1] } }),
        decision('BOOK', { lots: { anyOf: [int, { type: 'string', enum: ['ALL'] }] } }),
        decision('EXIT', {}),
        decision('RE_ENTER', {}),
        decision('WAIT_FOR', { condition: WAIT_CONDITION_SCHEMA, then: { type: 'string', enum: [...WAIT_THEN] }, expiresInBars: int }),
        decision('STAND_ASIDE', { until: { anyOf: [{ type: 'null' }, WAIT_CONDITION_SCHEMA] }, untilMin: { anyOf: [{ type: 'null' }, int] } }),
      ],
    },
    report: { type: 'string', maxLength: PLAN_REPORT_MAX_CHARS },
    cancelWait: { anyOf: [{ type: 'null' }, str] },
  },
} as const;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v);
const isPrice = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isPosInt = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;

const ACTION_KEYS: Record<(typeof PLAN_ACTIONS)[number], readonly string[]> = {
  HOLD: [],
  MOVE_SL: ['underlyingSl'],
  MOVE_TARGET: ['underlyingTargets'],
  ADD: ['lots'],
  BOOK: ['lots'],
  EXIT: [],
  RE_ENTER: [],
  WAIT_FOR: ['condition', 'then', 'expiresInBars'],
  STAND_ASIDE: ['until', 'untilMin'],
};
const COMMON_KEYS = ['action', 'reason', 'evidence', 'profitRisk', 'barTs'];

/** The action-specific part of a decision (distributive Omit keeps the union). */
type Body = PlanDecision extends infer D ? (D extends PlanDecision ? Omit<D, 'reason' | 'evidence' | 'profitRisk' | 'barTs'> : never) : never;

function parseBody(action: (typeof PLAN_ACTIONS)[number], x: Rec): { b: Body } | { error: string } {
  switch (action) {
    case 'HOLD':
    case 'EXIT':
    case 'RE_ENTER':
      return { b: { action } };
    case 'MOVE_SL':
      if (!isPrice(x.underlyingSl)) return { error: 'MOVE_SL needs underlyingSl > 0' };
      return { b: { action, underlyingSl: x.underlyingSl } };
    case 'MOVE_TARGET': {
      const t = x.underlyingTargets;
      if (!Array.isArray(t) || t.length === 0 || !t.every(isPrice)) return { error: 'MOVE_TARGET needs underlyingTargets: non-empty array of prices' };
      return { b: { action, underlyingTargets: [...(t as number[])] } };
    }
    case 'ADD':
      if (x.lots !== 1) return { error: 'ADD lots must be 1' };
      return { b: { action, lots: 1 } };
    case 'BOOK':
      if (x.lots !== 'ALL' && !isPosInt(x.lots)) return { error: "BOOK lots must be a positive integer or 'ALL'" };
      return { b: { action, lots: x.lots as number | 'ALL' } };
    case 'WAIT_FOR': {
      const c = parseWaitCondition(x.condition);
      if (!c.ok) return { error: `BAD_WAIT:${c.error}` };
      if (!WAIT_THEN.includes(x.then as WaitFor['then'])) return { error: `bad then ${String(x.then)}` };
      if (!isPosInt(x.expiresInBars, PLAN_WAIT_MAX_BARS)) return { error: `expiresInBars must be an integer 1-${PLAN_WAIT_MAX_BARS}` };
      return { b: { action, condition: c.c, then: x.then as WaitFor['then'], expiresInBars: x.expiresInBars } };
    }
    case 'STAND_ASIDE': {
      let until: WaitCondition | null = null;
      if (x.until !== null) {
        const c = parseWaitCondition(x.until);
        if (!c.ok) return { error: `BAD_WAIT:${c.error}` };
        until = c.c;
      }
      if (x.untilMin !== null && !isPosInt(x.untilMin, PLAN_STAND_ASIDE_MAX_MIN)) return { error: `untilMin must be null or an integer 1-${PLAN_STAND_ASIDE_MAX_MIN}` };
      if (until === null && x.untilMin === null) return { error: 'STAND_ASIDE needs until or untilMin' };
      return { b: { action, until, untilMin: x.untilMin as number | null } };
    }
  }
}

function parseDecision(x: unknown): { d: PlanDecision } | { error: string } {
  if (Array.isArray(x)) return { error: 'exactly one decision, not an array' };
  if (!isRec(x)) return { error: 'decision is not an object' };
  const action = x.action;
  if (!PLAN_ACTIONS.includes(action as never)) return { error: `unknown action ${String(action)}` };
  const a = action as (typeof PLAN_ACTIONS)[number];
  const allowed = [...COMMON_KEYS, ...ACTION_KEYS[a]];
  const extra = Object.keys(x).find((k) => !allowed.includes(k));
  if (extra) return { error: `UNKNOWN_FIELD:${extra}` };
  const missing = allowed.find((k) => !(k in x));
  if (missing) return { error: `MISSING_FIELD:${missing}` };
  if (typeof x.reason !== 'string' || x.reason.trim().length === 0) return { error: 'missing reason' };
  if (!Array.isArray(x.evidence) || !x.evidence.every((e) => typeof e === 'string')) return { error: 'evidence must be an array of strings' };
  if (!(x.profitRisk === null || (typeof x.profitRisk === 'number' && Number.isFinite(x.profitRisk)))) return { error: 'profitRisk must be a number or null' };
  if (typeof x.barTs !== 'number' || !Number.isInteger(x.barTs) || x.barTs <= 0) return { error: 'barTs must be the 15m bar open time in epoch ms' };
  const body = parseBody(a, x);
  if ('error' in body) return body;
  const d = {
    ...body.b,
    reason: x.reason.trim(),
    evidence: (x.evidence as string[]).map((e) => e.trim()).filter((e) => e.length > 0),
    profitRisk: x.profitRisk as number | null,
    barTs: x.barTs,
  } as PlanDecision;
  return { d };
}

/**
 * Untrusted model output (text or object) → a typed PlanReply, or why not. Any problem rejects the whole reply, so an
 * off-contract answer acts on nothing.
 */
export function parsePlanReply(raw: unknown): { ok: true; reply: PlanReply } | { ok: false; error: string } {
  const x = toJson(raw);
  if (!isRec(x)) return { ok: false, error: 'reply is not a JSON object' };
  if ('decisions' in x) return { ok: false, error: 'exactly one decision: use "decision", not "decisions"' };
  const extra = Object.keys(x).find((k) => !['decision', 'report', 'cancelWait'].includes(k));
  if (extra) return { ok: false, error: `UNKNOWN_FIELD:${extra}` };
  if (typeof x.report !== 'string') return { ok: false, error: 'report must be a string' };
  if (x.report.length > PLAN_REPORT_MAX_CHARS) return { ok: false, error: `report is ${x.report.length} chars (max ${PLAN_REPORT_MAX_CHARS})` };
  if (!(x.cancelWait === null || typeof x.cancelWait === 'string')) return { ok: false, error: 'cancelWait must be a string or null' };
  const d = parseDecision(x.decision);
  if ('error' in d) return { ok: false, error: d.error };
  const cancel = typeof x.cancelWait === 'string' && x.cancelWait.trim().length > 0 ? x.cancelWait.trim() : null;
  return { ok: true, reply: { decision: d.d, report: x.report.trim(), cancelWait: cancel } };
}
