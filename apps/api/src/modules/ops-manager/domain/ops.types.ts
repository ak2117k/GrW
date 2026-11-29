import type { PrismaService } from '../../../common/prisma/prisma.service';

/**
 * Ops manager shared types (2026-11-29, docs/superpowers/specs/2026-11-29-ops-manager-design.md).
 * Every later ops-manager task codes against these names — they are binding; add, never rename.
 */

/** OPS_MANAGER env flag. `observe` = checks, incidents, diagnosis, digest, queue; `on` = runtime repairs too. */
export type OpsMode = 'off' | 'observe' | 'on';

/** Parses OPS_MANAGER: trimmed, case-insensitive; unset or unknown → `off`. */
export function opsModeFrom(raw: string | undefined): OpsMode {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'observe' || v === 'on' ? v : 'off';
}

export type Severity = 'TRADING' | 'DATA' | 'HYGIENE';
export type ContractWindow = 'always' | 'nse-session' | 'mcx-session' | 'any-venue' | 'nightly' | 'trading-day';
export type CheckStatus = 'GREEN' | 'RED' | 'SKIPPED' | 'PROBE_ERROR';

export interface ProbeResult {
  status: 'GREEN' | 'RED';
  numbers: Record<string, number | string | null>;
  note: string;
}

export interface ProbeDeps {
  prisma: PrismaService;
  now: Date;
}

export interface HealthContract {
  id: string;
  module: string;
  files: string[];
  purpose: string;
  when: ContractWindow;
  severity: Severity;
  realertMin: number;
  repairs: RepairId[];
  probe(deps: ProbeDeps): Promise<ProbeResult>;
}

export type RepairId = string;

export interface RepairContext {
  incidentId: string;
  contractId: string;
  numbers: ProbeResult['numbers'];
  now: Date;
}

export interface RepairOutcome {
  outcome: 'DONE' | 'SKIPPED' | 'FAILED';
  detail: Record<string, unknown>;
}

export interface Repair {
  id: RepairId;
  window: ContractWindow | 'off-session';
  maxPerDay: number;
  cooldownMin: number;
  run(ctx: RepairContext): Promise<RepairOutcome>;
  /** Per-target repairs: the ops_actions repair_id a run for `ctx` acts under (lets the loop record a timeout). */
  keyOf?(ctx: RepairContext): string;
}

export type IncidentStatus = 'OPEN' | 'DIAGNOSING' | 'CODE_FIX' | 'OWNER_ACTION' | 'REPAIRED' | 'RESOLVED' | 'OWNER_REJECTED';

export type DiagnosisAction = 'RUNTIME_REPAIR' | 'CODE_FIX' | 'OWNER_ACTION' | 'NO_ACTION';

export interface Diagnosis {
  cause: string;
  confidence: number;
  evidence: string[];
  action: DiagnosisAction;
  repairId?: RepairId;
  codeFix?: { summary: string; files: string[] };
  ownerAction?: string;
  reason?: string;
}

export interface JobTriggers {
  names(): string[];
  run(jobName: string): Promise<'RAN' | 'UNKNOWN_JOB' | 'FAILED'>;
}

export const OPS_CONTRACTS = 'OPS_CONTRACTS'; // HealthContract[]
export const OPS_REPAIRS = 'OPS_REPAIRS'; // Repair[]
export const JOB_TRIGGERS = 'JOB_TRIGGERS'; // JobTriggers
export const OPS_DIAGNOSER = 'OPS_DIAGNOSER'; // { diagnose(incident): Promise<Diagnosis | 'PENDING_AI'> }

// ---- Additions beyond the brief's list (row shapes the repository returns; nothing above depends on them) ----

/**
 * Incident statuses that count as "open": at most one row per contract in these
 * (partial unique index ops_incidents_contract_id_open_key, migration 202611291800_ops_manager).
 */
export const OPEN_INCIDENT_STATUSES: readonly IncidentStatus[] = ['OPEN', 'DIAGNOSING', 'CODE_FIX', 'OWNER_ACTION'];

/** PR states the GitHub worker reports on the code-fix queue (Task 7). */
export type PrState = 'OPENED' | 'APPROVED' | 'MERGED' | 'CLOSED' | 'DRAFT';

/** One ops_incidents row. */
export interface OpsIncident {
  id: string;
  contractId: string;
  severity: Severity;
  status: IncidentStatus;
  openedAt: Date;
  closedAt: Date | null;
  lastRedAt: Date;
  lastPagedAt: Date | null;
  greenStreak: number;
  numbers: ProbeResult['numbers'];
  diagnosis: Diagnosis | null;
  /** e.g. 'PENDING_AI' | 'DONE' — free text, owned by the loop/diagnoser. */
  diagnosisStatus: string | null;
  codeFix: { summary: string; files: string[] } | null;
  prUrl: string | null;
  prState: PrState | null;
  ownerNote: string | null;
}

/** The fields `updateIncident` may change. */
export type OpsIncidentPatch = Partial<Omit<OpsIncident, 'id' | 'contractId' | 'openedAt'>>;

/** What `OPS_DIAGNOSER` provides. */
export interface OpsDiagnoser {
  diagnose(incident: OpsIncident): Promise<Diagnosis | 'PENDING_AI'>;
}

/** One ops_checks row to write. */
export interface OpsCheckInput {
  contractId: string;
  at: Date;
  status: CheckStatus;
  numbers: ProbeResult['numbers'];
  note: string;
}

/** One ops_actions row (a repair attempt). */
export interface OpsAction {
  id: string;
  incidentId: string | null;
  repairId: RepairId;
  at: Date;
  outcome: RepairOutcome['outcome'];
  detail: Record<string, unknown>;
}

export type OpsActionInput = Omit<OpsAction, 'id'>;

/**
 * ai_calls.errorClass values that are by-design skips, not failures: the call was refused before it was dispatched
 * (agent semaphore / the API's global limiter = `AgentBusyError`, the AI gateway's queue wait = `AiQueueTimeout`).
 * Nothing was spent; failure rates and the diagnosis day cap leave them out.
 */
export const AI_SKIP_ERROR_CLASSES: readonly string[] = ['AgentBusyError', 'AiQueueTimeout'];

/** listIncidents filter; all fields optional, newest opened first. */
export interface OpsIncidentFilter {
  status?: IncidentStatus[];
  contractId?: string;
  /** opened_at >= since */
  since?: Date;
  /** default 100 */
  limit?: number;
}
