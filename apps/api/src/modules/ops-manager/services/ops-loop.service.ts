import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { isAnyVenueOpen, liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import { windowOpen } from '../contracts/window';
import {
  OPS_CONTRACTS,
  OPS_DIAGNOSER,
  OPS_REPAIRS,
  type CheckStatus,
  type Diagnosis,
  type HealthContract,
  type OpsDiagnoser,
  type OpsIncident,
  type OpsMode,
  type ProbeResult,
  type Repair,
  type RepairOutcome,
} from '../domain/ops.types';
import { OPS_MODE } from '../ops-manager.tokens';
import { OpsRepository } from '../repositories/ops.repository';
import { OpsNotifyService } from './ops-notify.service';

/** Loop tick; a pass runs only when due. */
export const OPS_TICK_MS = 30_000;
/** Pass cadence while any venue is open / otherwise. */
export const OPS_PASS_OPEN_MS = 5 * 60_000;
export const OPS_PASS_CLOSED_MS = 30 * 60_000;
/** Per-probe budget; a slower probe is PROBE_ERROR (red) and never holds up the others. */
export const PROBE_TIMEOUT_MS = 5_000;
/** A hung repair must not wedge the loop (the `running` flag would stop every later pass). */
export const REPAIR_TIMEOUT_MS = 5 * 60_000;
/** Consecutive green passes that close an incident. */
export const GREEN_PASSES_TO_CLOSE = 2;

export interface ContractPassResult {
  contractId: string;
  status: CheckStatus;
  incidentId?: string;
  incidentStatus?: OpsIncident['status'];
  paged?: boolean;
  error?: string;
}

export interface PassSummary {
  ran: boolean;
  at: Date;
  mode: OpsMode;
  passCount: number;
  counts: Record<CheckStatus, number>;
  results: ContractPassResult[];
  errors: string[];
  digestSent: boolean;
}

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 200);
const isRed = (s: CheckStatus) => s === 'RED' || s === 'PROBE_ERROR';

class TimeoutError extends Error {}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(`${label} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface Checked {
  status: CheckStatus;
  numbers: ProbeResult['numbers'];
  note: string;
}

/**
 * The ops manager's deterministic check loop (no AI in the pass itself; the diagnoser is a separate provider).
 *
 * Every 30 s tick asks whether a pass is due (5 min while any venue is open, else 30 min). A pass probes every
 * contract in parallel (5 s each), records ops_checks, and drives the incident lifecycle:
 *   red, no open incident → open; mode `on`: listed repairs in order, re-probe after each, GREEN → REPAIRED;
 *   still red → DIAGNOSING → diagnoser: RUNTIME_REPAIR (allowlisted, mode on) once / CODE_FIX / OWNER_ACTION /
 *   PENDING_AI (stays DIAGNOSING, retried next pass);
 *   green twice → RESOLVED. TRADING red pages at once unless last paged within realertMin.
 * Mode `off` does nothing at all (no heartbeat). Never touches trades, positions, limits, env or config.
 */
@Injectable()
export class OpsLoopService {
  private readonly logger = new Logger(OpsLoopService.name);
  private running = false;
  private lastPassAt = 0;
  private passCount = 0;
  /** Overridable in specs. */
  probeTimeoutMs = PROBE_TIMEOUT_MS;
  repairTimeoutMs = REPAIR_TIMEOUT_MS;

  constructor(
    private readonly repo: OpsRepository,
    private readonly notify: OpsNotifyService,
    private readonly prisma: PrismaService,
    @Inject(OPS_MODE) private readonly mode: OpsMode,
    @Inject(OPS_CONTRACTS) private readonly contracts: HealthContract[],
    @Inject(OPS_REPAIRS) private readonly repairs: Repair[],
    @Optional() @Inject(OPS_DIAGNOSER) private readonly diagnoser?: OpsDiagnoser,
  ) {}

  @Interval(OPS_TICK_MS)
  async tick(): Promise<void> {
    if (this.mode === 'off' || this.running) return;
    const now = new Date();
    if (!this.isDue(now)) return;
    try {
      await this.pass(now);
    } catch (err) {
      this.logger.warn(`ops pass failed: ${describe(err)}`);
    }
  }

  /** Whether a pass is due at `now` (first tick always is). */
  isDue(now: Date): boolean {
    if (this.lastPassAt === 0) return true;
    let open = true;
    try {
      open = isAnyVenueOpen(liveSessionClock(), now);
    } catch {
      open = true; // unknown → the tighter cadence
    }
    return now.getTime() - this.lastPassAt >= (open ? OPS_PASS_OPEN_MS : OPS_PASS_CLOSED_MS);
  }

  /** One check pass. Public for tests and the e2e wire-up. */
  async pass(now: Date): Promise<PassSummary> {
    const counts: Record<CheckStatus, number> = { GREEN: 0, RED: 0, SKIPPED: 0, PROBE_ERROR: 0 };
    const summary: PassSummary = { ran: false, at: now, mode: this.mode, passCount: this.passCount, counts, results: [], errors: [], digestSent: false };
    if (this.mode === 'off' || this.running) return summary;
    this.running = true;
    this.lastPassAt = now.getTime();
    summary.ran = true;
    summary.passCount = ++this.passCount;
    try {
      const checked = await Promise.all(this.contracts.map((c) => this.check(c, now)));
      for (let i = 0; i < this.contracts.length; i++) {
        const c = this.contracts[i];
        const chk = checked[i];
        counts[chk.status]++;
        await this.repo.recordCheck({ contractId: c.id, at: now, status: chk.status, numbers: chk.numbers, note: chk.note });
        const result: ContractPassResult = { contractId: c.id, status: chk.status };
        try {
          await this.handle(c, chk, now, result);
        } catch (err) {
          result.error = describe(err);
          summary.errors.push(`${c.id}: ${result.error}`);
        }
        summary.results.push(result);
      }
      try {
        summary.digestSent = await this.notify.digest(now);
      } catch (err) {
        summary.errors.push(`digest: ${describe(err)}`);
      }
      await this.repo.pruneChecks(now);
    } catch (err) {
      summary.errors.push(describe(err));
    } finally {
      this.running = false;
      await this.repo.beat(this.passCount, summary.errors.length ? summary.errors.join(' | ').slice(0, 500) : undefined);
    }
    return summary;
  }

  /** Window gate + probe with timeout. Never throws. */
  private async check(c: HealthContract, now: Date): Promise<Checked> {
    let open: boolean;
    try {
      open = windowOpen(c.when, now);
    } catch (err) {
      return { status: 'PROBE_ERROR', numbers: { error: describe(err) }, note: `window check failed: ${describe(err)}` };
    }
    if (!open) return { status: 'SKIPPED', numbers: {}, note: `outside window ${c.when}` };
    return this.probe(c, now);
  }

  private async probe(c: HealthContract, now: Date): Promise<Checked> {
    try {
      const r = await withTimeout(Promise.resolve().then(() => c.probe({ prisma: this.prisma, now })), this.probeTimeoutMs, `probe ${c.id}`);
      if (r?.status !== 'GREEN' && r?.status !== 'RED') {
        return { status: 'PROBE_ERROR', numbers: r?.numbers ?? {}, note: `probe returned status ${String(r?.status)}` };
      }
      return { status: r.status, numbers: r.numbers ?? {}, note: r.note ?? '' };
    } catch (err) {
      return { status: 'PROBE_ERROR', numbers: { error: describe(err) }, note: describe(err) };
    }
  }

  private async handle(c: HealthContract, chk: Checked, now: Date, result: ContractPassResult): Promise<void> {
    if (chk.status === 'SKIPPED') return; // outside its window: no incident change at all
    const open = await this.repo.findOpenIncident(c.id);

    if (!isRed(chk.status)) {
      if (!open) return;
      const streak = open.greenStreak + 1;
      const inc =
        streak >= GREEN_PASSES_TO_CLOSE
          ? await this.repo.updateIncident(open.id, { greenStreak: streak, status: 'RESOLVED', closedAt: now })
          : await this.repo.updateIncident(open.id, { greenStreak: streak });
      result.incidentId = inc.id;
      result.incidentStatus = inc.status;
      return;
    }

    let inc: OpsIncident;
    if (open) {
      inc = await this.repo.updateIncident(open.id, { lastRedAt: now, greenStreak: 0, numbers: chk.numbers });
    } else {
      inc = await this.repo.openIncident({ contractId: c.id, severity: c.severity, numbers: chk.numbers, now });
      // Lost a race to another writer: openIncident hands back the existing row unchanged — stamp this red on it.
      if (inc.openedAt.getTime() !== now.getTime()) {
        inc = await this.repo.updateIncident(inc.id, { lastRedAt: now, greenStreak: 0, numbers: chk.numbers });
      }
    }
    result.incidentId = inc.id;

    if (c.severity === 'TRADING' && (await this.pageDue(c, inc, now))) {
      await this.notify.pageNow(inc, { purpose: c.purpose, note: chk.note });
      inc = await this.repo.updateIncident(inc.id, { lastPagedAt: now });
      result.paged = true;
    }

    if (inc.status === 'OPEN') {
      if (this.mode === 'on') {
        for (const id of c.repairs) {
          const repaired = await this.attemptRepair(c, inc, id, now);
          if (repaired) {
            inc = await this.repo.updateIncident(inc.id, { status: 'REPAIRED', closedAt: now, numbers: repaired.numbers });
            result.incidentStatus = inc.status;
            return;
          }
        }
      }
      inc = await this.repo.updateIncident(inc.id, { status: 'DIAGNOSING' });
    }

    if (inc.status === 'DIAGNOSING' && inc.diagnosisStatus !== 'DONE') {
      inc = await this.diagnose(c, inc, now);
    }
    result.incidentStatus = inc.status;
  }

  /**
   * Page due when last_paged_at is outside realertMin. Covers flapping across incidents too: a fresh incident
   * inherits the newest last_paged_at of the contract's earlier incidents.
   */
  private async pageDue(c: HealthContract, inc: OpsIncident, now: Date): Promise<boolean> {
    let last = inc.lastPagedAt?.getTime() ?? 0;
    if (!inc.lastPagedAt) {
      const prior = await this.repo.listIncidents({ contractId: c.id, limit: 5 });
      for (const p of prior) if (p.lastPagedAt) last = Math.max(last, p.lastPagedAt.getTime());
    }
    return now.getTime() - last >= c.realertMin * 60_000;
  }

  /** Runs one repair (its own guard decides SKIPPED), records ops_actions, re-probes. Returns the GREEN probe or null. */
  private async attemptRepair(c: HealthContract, inc: OpsIncident, id: string, now: Date): Promise<Checked | null> {
    const repair = this.repairs.find((r) => r.id === id);
    if (!repair) {
      await this.recordAction(inc, id, now, { outcome: 'SKIPPED', detail: { reason: 'repair not registered' } });
      return null;
    }
    let out: RepairOutcome;
    try {
      out = await withTimeout(
        Promise.resolve().then(() => repair.run({ incidentId: inc.id, contractId: c.id, numbers: inc.numbers, now })),
        this.repairTimeoutMs,
        `repair ${id}`,
      );
    } catch (err) {
      out = { outcome: 'FAILED', detail: { error: describe(err) } };
    }
    await this.recordAction(inc, id, now, out);
    if (out.outcome === 'SKIPPED') return null;
    const re = await this.probe(c, now);
    await this.repo.recordCheck({ contractId: c.id, at: now, status: re.status, numbers: re.numbers, note: `after repair ${id}: ${re.note}` });
    return re.status === 'GREEN' ? re : null;
  }

  /**
   * ops_actions row. A repair may key its row per target (e.g. `reseed-levels:NIFTY`, so per-underlying limits
   * count right) by returning `detail.actionKey`; otherwise the repair id is the key.
   */
  private async recordAction(inc: OpsIncident, id: string, now: Date, out: RepairOutcome): Promise<void> {
    const key = typeof out.detail?.actionKey === 'string' && out.detail.actionKey ? (out.detail.actionKey as string) : id;
    await this.repo.recordAction({ incidentId: inc.id, repairId: key, at: now, outcome: out.outcome, detail: out.detail ?? {} });
  }

  private async diagnose(c: HealthContract, inc: OpsIncident, now: Date): Promise<OpsIncident> {
    let d: Diagnosis | 'PENDING_AI' = 'PENDING_AI';
    if (this.diagnoser) {
      try {
        d = await this.diagnoser.diagnose(inc);
      } catch (err) {
        this.logger.warn(`diagnosis for ${c.id} failed: ${describe(err)}`);
        d = 'PENDING_AI';
      }
    }
    if (d === 'PENDING_AI' || !d || typeof d !== 'object') {
      return this.repo.updateIncident(inc.id, { diagnosisStatus: 'PENDING_AI' });
    }
    const base = { diagnosis: d, diagnosisStatus: 'DONE' };
    switch (d.action) {
      case 'CODE_FIX':
        return this.repo.updateIncident(inc.id, { ...base, status: 'CODE_FIX', codeFix: d.codeFix ?? { summary: d.cause, files: [] } });
      case 'OWNER_ACTION':
        return this.repo.updateIncident(inc.id, { ...base, status: 'OWNER_ACTION', ownerNote: d.ownerAction ?? d.reason ?? d.cause });
      case 'RUNTIME_REPAIR':
        return this.aiRepair(c, inc, d, now);
      default:
        // NO_ACTION (or unknown): keep watching; closes on two green passes, shown in the digest.
        return this.repo.updateIncident(inc.id, base);
    }
  }

  /** RUNTIME_REPAIR from the AI: only an allowlisted (registered) repair, only in mode `on`, run once. */
  private async aiRepair(c: HealthContract, inc: OpsIncident, d: Diagnosis, now: Date): Promise<OpsIncident> {
    const base = { diagnosis: d, diagnosisStatus: 'DONE' };
    const id = d.repairId ?? '';
    if (!this.repairs.some((r) => r.id === id)) {
      await this.recordAction(inc, id || '(none)', now, { outcome: 'SKIPPED', detail: { reason: 'AI repair not on the allowlist', proposed: id } });
      return this.repo.updateIncident(inc.id, {
        ...base,
        status: 'OWNER_ACTION',
        ownerNote: `AI proposed repair "${id}", which is not on the allowlist (refused). Cause: ${d.cause}`.slice(0, 500),
      });
    }
    if (this.mode !== 'on') {
      return this.repo.updateIncident(inc.id, {
        ...base,
        status: 'OWNER_ACTION',
        ownerNote: `AI proposes repair "${id}"; not run (OPS_MANAGER=${this.mode}). Cause: ${d.cause}`.slice(0, 500),
      });
    }
    const green = await this.attemptRepair(c, inc, id, now);
    if (green) return this.repo.updateIncident(inc.id, { ...base, status: 'REPAIRED', closedAt: now, numbers: green.numbers });
    return this.repo.updateIncident(inc.id, {
      ...base,
      status: 'OWNER_ACTION',
      ownerNote: `AI repair "${id}" ran and the contract is still red. Cause: ${d.cause}`.slice(0, 500),
    });
  }
}
