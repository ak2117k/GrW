import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { istDayStart } from '../../signal-trader/domain/execution';
import {
  OPEN_INCIDENT_STATUSES,
  type Diagnosis,
  type IncidentStatus,
  type OpsAction,
  type OpsActionInput,
  type OpsCheckInput,
  type OpsIncident,
  type OpsIncidentFilter,
  type OpsIncidentPatch,
  type PrState,
  type ProbeResult,
  type RepairId,
  type Severity,
} from '../domain/ops.types';

/** The single heartbeat row the host watchdog reads (Task 9). */
export const OPS_HEARTBEAT_ID = 'ops-manager';
/** ops_checks retention. */
export const OPS_CHECKS_RETENTION_MS = 14 * 86_400_000;
/** Lazy prune: at most one sweep per 24 h per instance, piggy-backed on the loop (same rule as job_runs). */
const PRUNE_INTERVAL_MS = 24 * 3_600_000;

const isUnique = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const json = (v: unknown) => (v === undefined || v === null ? Prisma.JsonNull : (v as Prisma.InputJsonValue));
const describe = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 200);

function toIncident(r: any): OpsIncident {
  return {
    id: r.id,
    contractId: r.contractId,
    severity: r.severity,
    status: r.status,
    openedAt: r.openedAt,
    closedAt: r.closedAt ?? null,
    lastRedAt: r.lastRedAt,
    lastPagedAt: r.lastPagedAt ?? null,
    greenStreak: r.greenStreak ?? 0,
    numbers: (r.numbers ?? {}) as ProbeResult['numbers'],
    diagnosis: (r.diagnosis ?? null) as Diagnosis | null,
    diagnosisStatus: r.diagnosisStatus ?? null,
    codeFix: r.codeFix ?? null,
    prUrl: r.prUrl ?? null,
    prState: (r.prState ?? null) as PrState | null,
    ownerNote: r.ownerNote ?? null,
  };
}

/** An OpsIncidentPatch as Prisma data (undefined dropped, JSON columns wrapped). */
function incidentData(patch: OpsIncidentPatch): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    data[k] = k === 'numbers' || k === 'diagnosis' || k === 'codeFix' ? json(v) : v;
  }
  return data;
}

function toAction(r: any): OpsAction {
  return {
    id: r.id,
    incidentId: r.incidentId ?? null,
    repairId: r.repairId,
    at: r.at,
    outcome: r.outcome,
    detail: (r.detail ?? {}) as Record<string, unknown>,
  };
}

/**
 * Ops manager data access: ops_checks, ops_incidents, ops_actions, ops_heartbeat. Writes only these four tables.
 *
 * Observation writes (`recordCheck`, `beat`) swallow their own failure — a check row lost to a DB blip must not
 * stop the pass; a missed heartbeat is exactly what the host watchdog pages on. Incident and action writes throw:
 * they are state the loop decides on.
 */
@Injectable()
export class OpsRepository {
  private readonly logger = new Logger(OpsRepository.name);
  private lastPruneAt = 0;

  constructor(private readonly prisma: PrismaService) {}

  /** Generated-client delegates, untyped so this compiles before `prisma generate` picks up the new models. */
  private get db(): any {
    return this.prisma as any;
  }

  async recordCheck(input: OpsCheckInput): Promise<void> {
    try {
      await this.db.opsCheck.create({
        data: { contractId: input.contractId, at: input.at, status: input.status, numbers: json(input.numbers ?? {}), note: input.note ?? '' },
      });
    } catch (err) {
      this.logger.warn(`ops_checks row not recorded for "${input.contractId}": ${describe(err)}`);
    }
  }

  /** The contract's open incident (status in OPEN_INCIDENT_STATUSES), or null. */
  async findOpenIncident(contractId: string): Promise<OpsIncident | null> {
    const r = await this.db.opsIncident.findFirst({
      where: { contractId, status: { in: [...OPEN_INCIDENT_STATUSES] } },
      orderBy: { openedAt: 'desc' },
    });
    return r ? toIncident(r) : null;
  }

  /**
   * Opens an incident for a red contract — or returns the one already open (one open incident per contract,
   * enforced by the partial unique index; a racing insert that loses returns the winner).
   */
  async openIncident(input: { contractId: string; severity: Severity; numbers: ProbeResult['numbers']; now: Date }): Promise<OpsIncident> {
    const existing = await this.findOpenIncident(input.contractId);
    if (existing) return existing;
    try {
      const r = await this.db.opsIncident.create({
        data: {
          contractId: input.contractId,
          severity: input.severity,
          status: 'OPEN',
          openedAt: input.now,
          lastRedAt: input.now,
          greenStreak: 0,
          numbers: json(input.numbers ?? {}),
        },
      });
      return toIncident(r);
    } catch (err) {
      if (!isUnique(err)) throw err;
      const winner = await this.findOpenIncident(input.contractId);
      if (winner) return winner;
      throw err;
    }
  }

  async updateIncident(id: string, patch: OpsIncidentPatch): Promise<OpsIncident> {
    const r = await this.db.opsIncident.update({ where: { id }, data: incidentData(patch) });
    return toIncident(r);
  }

  /**
   * Compare-and-set: applies `patch` only while the row's status is `status` (one of, for an array). Returns
   * whether it wrote — false means another writer moved the incident first (or it is gone).
   */
  async updateIncidentIfStatus(id: string, status: IncidentStatus | IncidentStatus[], patch: OpsIncidentPatch): Promise<boolean> {
    const statuses = Array.isArray(status) ? status : [status];
    const r = await this.db.opsIncident.updateMany({ where: { id, status: { in: statuses } }, data: incidentData(patch) });
    return (r?.count ?? 0) > 0;
  }

  /** Newest opened first. */
  async listIncidents(filter: OpsIncidentFilter = {}): Promise<OpsIncident[]> {
    const where: Record<string, unknown> = {};
    if (filter.status?.length) where.status = { in: filter.status };
    if (filter.contractId) where.contractId = filter.contractId;
    if (filter.since) where.openedAt = { gte: filter.since };
    const rows = await this.db.opsIncident.findMany({ where, orderBy: { openedAt: 'desc' }, take: filter.limit ?? 100 });
    return rows.map(toIncident);
  }

  /** REPAIRED / RESOLVED incidents closed at or after `since` (by closed_at), newest opened first. For the digest. */
  async listClosedSince(since: Date, limit = 50): Promise<OpsIncident[]> {
    const rows = await this.db.opsIncident.findMany({
      where: { status: { in: ['REPAIRED', 'RESOLVED'] }, closedAt: { gte: since } },
      orderBy: { openedAt: 'desc' },
      take: limit,
    });
    return rows.map(toIncident);
  }

  async recordAction(input: OpsActionInput): Promise<OpsAction> {
    const r = await this.db.opsAction.create({
      data: { incidentId: input.incidentId ?? null, repairId: input.repairId, at: input.at, outcome: input.outcome, detail: json(input.detail ?? {}) },
    });
    return toAction(r);
  }

  /** Attempts (DONE / FAILED — a SKIPPED row did not run the repair) of `repairId` since the IST day start of `now`. */
  async actionsToday(repairId: RepairId, now: Date): Promise<number> {
    return this.db.opsAction.count({ where: { repairId, outcome: { not: 'SKIPPED' }, at: { gte: istDayStart(now) } } });
  }

  /** The newest attempt of `repairId` (SKIPPED excluded), for cooldowns; null when never attempted. */
  async lastAction(repairId: RepairId): Promise<OpsAction | null> {
    const r = await this.db.opsAction.findFirst({ where: { repairId, outcome: { not: 'SKIPPED' } }, orderBy: { at: 'desc' } });
    return r ? toAction(r) : null;
  }

  /** Writes the heartbeat row (process clock). Never throws. */
  async beat(passCount: number, lastError?: string): Promise<void> {
    const at = new Date();
    const row = { at, passCount, lastError: lastError ?? null };
    try {
      await this.db.opsHeartbeat.upsert({ where: { id: OPS_HEARTBEAT_ID }, create: { id: OPS_HEARTBEAT_ID, ...row }, update: row });
    } catch (err) {
      this.logger.warn(`ops_heartbeat not written: ${describe(err)}`);
    }
  }

  /** Deletes ops_checks older than 14 days; lazy (≤ once per 24 h per instance). Returns rows deleted (0 when not due). */
  async pruneChecks(now: Date): Promise<number> {
    if (now.getTime() - this.lastPruneAt < PRUNE_INTERVAL_MS) return 0;
    this.lastPruneAt = now.getTime();
    try {
      const r = await this.db.opsCheck.deleteMany({ where: { at: { lt: new Date(now.getTime() - OPS_CHECKS_RETENTION_MS) } } });
      return r?.count ?? 0;
    } catch (err) {
      this.logger.warn(`ops_checks prune failed: ${describe(err)}`);
      return 0;
    }
  }

  /** Incidents waiting on a code fix (status CODE_FIX), oldest first. Never RESOLVED / closed rows. */
  async codeFixQueue(): Promise<OpsIncident[]> {
    const rows = await this.db.opsIncident.findMany({ where: { status: 'CODE_FIX' }, orderBy: { openedAt: 'asc' } });
    return rows.map(toIncident);
  }

  /** Sets only pr_state and pr_url (status transitions are the caller's). */
  async setPrState(id: string, state: PrState, url: string | null): Promise<OpsIncident> {
    const r = await this.db.opsIncident.update({ where: { id }, data: { prState: state, prUrl: url } });
    return toIncident(r);
  }
}
