import type { Diagnosis, DiagnosisAction, RepairId } from '../domain/ops.types';

/**
 * Output schema + validator of the ops diagnosis (ops manager Task 6, spec §5).
 *
 * The reply is one `Diagnosis` (domain/ops.types.ts). The validator is strict about shape (an unusable reply is
 * rejected so the incident stays `PENDING_AI` and is retried next pass) and lenient about policy: a `repairId` that
 * is not on the allowed list is passed through — the check loop (Task 3) is the gate that refuses it — but the
 * diagnosis carries a `reason` saying so, so the owner sees why the repair did not run.
 */

/**
 * What the diagnoser returns and the loop stores on `incident.diagnosis`: the Diagnosis plus the (already redacted,
 * at most 80) log lines the model was given, which the code-fix queue (Task 7) serves to the GitHub worker.
 * Not part of the model's output schema — the service attaches it.
 */
export type StoredDiagnosis = Diagnosis & { logLines: string[] };

export const DIAGNOSIS_ACTIONS: readonly DiagnosisAction[] = ['RUNTIME_REPAIR', 'CODE_FIX', 'OWNER_ACTION', 'NO_ACTION'];

export const OPS_DIAGNOSIS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['cause', 'confidence', 'evidence', 'action'],
  properties: {
    cause: { type: 'string' },
    confidence: { type: 'number' },
    evidence: { type: 'array', items: { type: 'string' } },
    action: { type: 'string', enum: [...DIAGNOSIS_ACTIONS] },
    repairId: { type: 'string' },
    codeFix: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'files'],
      properties: {
        summary: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
      },
    },
    ownerAction: { type: 'string' },
    reason: { type: 'string' },
  },
} as const;

const CAUSE_MAX = 600;
const TEXT_MAX = 600;
const EVIDENCE_MAX_ITEMS = 12;
const EVIDENCE_ITEM_MAX = 400;
const FILES_MAX = 15;
const FILE_MAX = 200;

const clamp = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** True when `id` is on `allowed`, exactly or as a per-target form (`reseed-levels:NIFTY` of `reseed-levels`). */
export function repairAllowed(id: string, allowed: readonly RepairId[]): boolean {
  if (allowed.includes(id)) return true;
  const base = id.split(':')[0];
  return base !== id && allowed.includes(base);
}

/** Extracts the one JSON object of a reply (tolerates a ```json fence). Throws when there is none. */
export function extractJsonObject(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object in the reply');
  return JSON.parse(t.slice(start, end + 1));
}

/**
 * The reply as a `Diagnosis`, trimmed and clamped. Throws (→ `PENDING_AI`) when a required field is missing or the
 * action lacks the field it needs (RUNTIME_REPAIR → repairId, CODE_FIX → codeFix, OWNER_ACTION → ownerAction,
 * NO_ACTION → reason).
 */
export function validateOpsDiagnosis(raw: unknown, allowedRepairIds: readonly RepairId[]): Diagnosis {
  if (!isObj(raw)) throw new Error('reply is not an object');
  const cause = str(raw.cause);
  if (!cause) throw new Error('cause missing');
  const action = raw.action as DiagnosisAction;
  if (!DIAGNOSIS_ACTIONS.includes(action)) throw new Error(`unknown action ${JSON.stringify(raw.action)}`);
  const conf = typeof raw.confidence === 'number' && Number.isFinite(raw.confidence) ? raw.confidence : NaN;
  if (Number.isNaN(conf)) throw new Error('confidence missing');
  const evidence = Array.isArray(raw.evidence)
    ? raw.evidence.map(str).filter(Boolean).slice(0, EVIDENCE_MAX_ITEMS).map((e) => clamp(e, EVIDENCE_ITEM_MAX))
    : [];

  const out: Diagnosis = { cause: clamp(cause, CAUSE_MAX), confidence: Math.min(1, Math.max(0, conf)), evidence, action };
  const reasons: string[] = [];
  const givenReason = str(raw.reason);

  const repairId = str(raw.repairId);
  if (action === 'RUNTIME_REPAIR') {
    if (!repairId) throw new Error('RUNTIME_REPAIR without repairId');
    out.repairId = repairId;
    if (!repairAllowed(repairId, allowedRepairIds)) {
      reasons.push(`repairId "${repairId}" is not on the allowed list (${allowedRepairIds.join(', ') || 'none'}) — the check loop will refuse it`);
    }
  }
  if (action === 'CODE_FIX') {
    const cf = raw.codeFix;
    const summary = isObj(cf) ? str(cf.summary) : '';
    if (!summary) throw new Error('CODE_FIX without codeFix.summary');
    const files = isObj(cf) && Array.isArray(cf.files) ? cf.files.map(str).filter(Boolean).slice(0, FILES_MAX).map((f) => clamp(f, FILE_MAX)) : [];
    out.codeFix = { summary: clamp(summary, TEXT_MAX), files };
  }
  if (action === 'OWNER_ACTION') {
    const ownerAction = str(raw.ownerAction);
    if (!ownerAction) throw new Error('OWNER_ACTION without ownerAction');
    out.ownerAction = clamp(ownerAction, TEXT_MAX);
  }
  if (action === 'NO_ACTION' && !givenReason) throw new Error('NO_ACTION without reason');

  if (givenReason) reasons.push(givenReason);
  if (reasons.length > 0) out.reason = clamp(reasons.join(' | '), TEXT_MAX);
  return out;
}
