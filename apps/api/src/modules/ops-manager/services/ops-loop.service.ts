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
  type OpsIncidentPatch,
  type OpsMode,
  type ProbeResult,
  type Repair,
  type RepairContext,
  type RepairOutcome,
} from '../domain/ops.types';
import { OPS_MODE } from '../ops-manager.tokens';
import { OpsRepository } from '../repositories/ops.repository';
import { OpsNotifyService, type PageItem } from './ops-notify.service';

/** Loop tick; a pass runs only when due. */
export const OPS_TICK_MS = 30_000;
/** Pass cadence while any venue is open / otherwise. */
export const OPS_PASS_OPEN_MS = 5 * 60_000;
export const OPS_PASS_CLOSED_MS = 30 * 60_000;
/** Per-probe budget, counted from when the probe STARTS; a slower probe is PROBE_ERROR (red). */
export const PROBE_TIMEOUT_MS = 5_000;
/** Phase-1 probes running at once (each is a DB query: a pass must not take a burst of pool connections). */
export const PROBE_CONCURRENCY = 4;
/** AI diagnoses in flight at once across all incidents; the rest are started by later passes. */
export const MAX_DIAGNOSES_IN_FLIGHT = 2;
/** Heartbeat lastError marker while the alert bot is not configured (pages are stamped but never delivered). */
export const TELEGRAM_UNCONFIGURED = 'telegramConfigured:false';
/** How long a pass waits for one repair; the repair keeps running (in flight) if it overruns. */
export const REPAIR_TIMEOUT_MS = 120_000;
/** Loop-side cap on one diagnoser call (the AI transport's own timeout is 300 s); overrun → PENDING_AI, retried. */
export const DIAGNOSIS_TIMEOUT_MS = 330_000;
/** Per-incident memory (ran repairs, skip dedupe) is dropped once the incident is not seen in phase 1 for this long. */
export const INCIDENT_MEMORY_TTL_MS = 24 * 3_600_000;
/** Consecutive green passes that close an incident. */
export const GREEN_PASSES_TO_CLOSE = 2;
/** Red again within this long after a close → the new incident may reuse the old diagnosis… */
export const QUICK_RECUR_MS = 30 * 60_000;
/** …if that diagnosis is younger than this (approximated by the old incident's opened_at). */
export const DIAGNOSIS_REUSE_MS = 6 * 3_600_000;
/** diagnosisStatus values the loop owns. */
export const DIAG_PENDING_AI = 'PENDING_AI';
export const DIAG_DONE = 'DONE';
/** An allowlisted AI RUNTIME_REPAIR waiting to run (its guard skipped it, or it lands for the next pass). */
export const DIAG_REPAIR_PENDING = 'REPAIR_PENDING';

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
const STILL_RUNNING = 'still running from an earlier pass';

class TimeoutError extends Error {}

/** `fn` over `items`, at most `limit` at a time, results in input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}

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

/** A red incident phase 2 wants diagnosed this pass. */
interface DiagnosisWanted {
  c: HealthContract;
  inc: OpsIncident;
}

/** PENDING = the repair answered `detail.pending: true` (its work is still running): no re-probe this pass. */
type RepairResult = 'GREEN' | 'RAN' | 'SKIPPED' | 'PENDING';

/**
 * The ops manager's deterministic check loop.
 *
 * Every 30 s tick asks whether a pass is due (5 min while any venue is open, else 30 min). A pass has two phases:
 *  1. over ALL contracts: probe (4 at a time, 5 s each from its own start, one in flight per contract), record ops_checks, open/update
 *     incidents, green streaks → RESOLVED, and one batched page for TRADING incidents due (realertMin). Then the
 *     heartbeat — so neither repairs nor AI can make the watchdog think the loop is dead.
 *  2. repairs and diagnosis for the red incidents: mode `on` runs the contract's listed repairs in order (120 s wait
 *     each, one in flight per repair; a guard-SKIPPED repair is retried on later passes, a repair that ran is not),
 *     re-probing after each (GREEN → REPAIRED). Still red → DIAGNOSING, and the diagnoser is started fire-and-forget
 *     (one per incident, at most 2 in flight overall; its result is applied when it lands, after re-reading the
 *     incident). An allowlisted AI RUNTIME_REPAIR runs on a later pass (pending while its guard skips it,
 *     OWNER_ACTION once its day limit is spent).
 * Every tick with no pass due and none running also writes the heartbeat (carrying the last pass's errors), so it is
 * fresh while healthy and off-session; a hung pass (still running) writes none, so the watchdog sees it go stale.
 * Mode `off` does nothing at all (no heartbeat). Never touches trades, positions, limits, env or config.
 */
@Injectable()
export class OpsLoopService {
  private readonly logger = new Logger(OpsLoopService.name);
  private running = false;
  private lastPassAt = 0;
  private passCount = 0;
  private readonly probesInFlight = new Set<string>();
  private readonly repairsInFlight = new Set<string>();
  private readonly diagnosesInFlight = new Map<string, Promise<void>>();
  /** Listed repairs that really ran (DONE/FAILED) per incident — not retried for that incident. In-process only. */
  private readonly ranRepairs = new Map<string, Set<string>>();
  /** Last SKIPPED reason recorded per incident+repair, so a repair skipped every pass writes one row, not hundreds. */
  private readonly lastSkip = new Map<string, string>();
  /** When each incident was last seen red in phase 1 (drives the 24 h memory prune). */
  private readonly lastSeen = new Map<string, number>();
  /** Incidents whose last page attempt failed: the next attempt is the one `:retry` send. */
  private readonly pageRetryDue = new Set<string>();
  /** When each incident's last diagnosis was started (fair order under the in-flight cap). */
  private readonly diagnosisStartedAt = new Map<string, number>();
  /** The last pass's heartbeat error text, repeated by the idle-tick heartbeats. */
  private lastErrorText: string | undefined;
  /** Overridable in specs. */
  probeTimeoutMs = PROBE_TIMEOUT_MS;
  repairTimeoutMs = REPAIR_TIMEOUT_MS;
  diagnosisTimeoutMs = DIAGNOSIS_TIMEOUT_MS;

  constructor(
    private readonly repo: OpsRepository,
    private readonly notify: OpsNotifyService,
    private readonly prisma: PrismaService,
    @Inject(OPS_MODE) private readonly mode: OpsMode,
    @Inject(OPS_CONTRACTS) private readonly contracts: HealthContract[],
    @Inject(OPS_REPAIRS) private readonly repairs: Repair[],
    @Optional() @Inject(OPS_DIAGNOSER) private readonly diagnoser?: OpsDiagnoser,
  ) {}

  /** One boot warning when the alert bot is not configured (names only; values are never read out). */
  onModuleInit(): void {
    if (this.mode === 'off' || this.notify.alertConfigured()) return;
    this.logger.warn(
      `OPS_MANAGER=${this.mode} but TELEGRAM_ALERT_BOT_TOKEN or TELEGRAM_ALERT_CHAT_ID is unset: pages and digests cannot be delivered (heartbeat lastError carries ${TELEGRAM_UNCONFIGURED})`,
    );
  }

  @Interval(OPS_TICK_MS)
  async tick(): Promise<void> {
    if (this.mode === 'off' || this.running) return;
    const now = new Date();
    if (!this.isDue(now)) {
      // Idle heartbeat: fresh while healthy and off-session; a hung pass (running) never reaches here.
      await this.repo.beat(this.passCount, this.beatText(this.lastErrorText));
      return;
    }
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

  /** Resolves once every diagnosis in flight has landed (specs, shutdown). */
  async whenIdle(): Promise<void> {
    while (this.diagnosesInFlight.size) await Promise.allSettled([...this.diagnosesInFlight.values()]);
  }

  /** One check pass. Public for tests and the e2e wire-up. */
  async pass(now: Date): Promise<PassSummary> {
    const counts: Record<CheckStatus, number> = { GREEN: 0, RED: 0, SKIPPED: 0, PROBE_ERROR: 0 };
    const summary: PassSummary = { ran: false, at: now, mode: this.mode, passCount: this.passCount, counts, results: [], errors: [], digestSent: false };
    if (this.mode === 'off' || this.running) return summary;
    this.running = true; // set before the first await: a concurrent pass() returns ran=false
    this.lastPassAt = now.getTime();
    summary.ran = true;
    summary.passCount = ++this.passCount;
    const red: Array<{ c: HealthContract; inc: OpsIncident; result: ContractPassResult }> = [];
    let beaten = false;
    try {
      // ---- phase 1: every contract ----
      // Bounded: each probe's own timeout starts when it starts, so one queued behind slow probes is not cut short.
      const checked = await mapLimit(this.contracts, PROBE_CONCURRENCY, (c) => this.check(c, now));
      const pages: Array<PageItem & { result: ContractPassResult }> = [];
      for (let i = 0; i < this.contracts.length; i++) {
        const c = this.contracts[i];
        const chk = checked[i];
        counts[chk.status]++;
        const result: ContractPassResult = { contractId: c.id, status: chk.status };
        summary.results.push(result);
        try {
          await this.repo.recordCheck({ contractId: c.id, at: now, status: chk.status, numbers: chk.numbers, note: chk.note });
          const inc = await this.phase1(c, chk, now, result);
          if (inc) {
            this.lastSeen.set(inc.id, now.getTime());
            red.push({ c, inc, result });
            if (c.severity === 'TRADING' && (await this.pageDue(c, inc, now))) pages.push({ incident: inc, purpose: c.purpose, note: chk.note, result });
          }
        } catch (err) {
          result.error = describe(err);
          summary.errors.push(`${c.id}: ${result.error}`);
        }
      }
      if (pages.length) await this.sendPages(pages, now, summary);
      this.pruneMemory(now);
      await this.repo.beat(this.passCount, this.errorText(summary));
      beaten = true;

      // ---- phase 2: repairs and diagnosis ----
      const wanting: DiagnosisWanted[] = [];
      for (const r of red) {
        try {
          await this.phase2(r.c, r.inc, r.result, wanting);
        } catch (err) {
          r.result.error = describe(err);
          summary.errors.push(`${r.c.id}: ${r.result.error}`);
        }
      }
      this.startDiagnoses(wanting);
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
      // Phase-2 errors (or a phase-1 crash) still reach the heartbeat.
      if (!beaten || summary.errors.length) await this.repo.beat(this.passCount, this.errorText(summary));
    }
    return summary;
  }

  /** The heartbeat's lastError for a pass (also remembered for the idle-tick heartbeats). */
  private errorText(s: PassSummary): string | undefined {
    this.lastErrorText = s.errors.length ? s.errors.join(' | ').slice(0, 500) : undefined;
    return this.beatText(this.lastErrorText);
  }

  /** `text`, prefixed with the Telegram-unconfigured marker while the alert bot is not set up. */
  private beatText(text: string | undefined): string | undefined {
    if (this.notify.alertConfigured()) return text;
    return text ? `${TELEGRAM_UNCONFIGURED} | ${text}`.slice(0, 500) : TELEGRAM_UNCONFIGURED;
  }

  // ---------------------------------------------------------------- probes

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

  /**
   * One probe with its own timeout. Guarded (the pass's check): at most one in flight per contract, so a hung probe
   * is not stacked up pass after pass. Unguarded (the post-repair re-probe): runs even while an earlier probe hangs.
   */
  private async probe(c: HealthContract, now: Date, guarded = true): Promise<Checked> {
    if (guarded && this.probesInFlight.has(c.id)) return { status: 'PROBE_ERROR', numbers: { error: 'probe still running' }, note: `probe ${STILL_RUNNING}` };
    if (guarded) this.probesInFlight.add(c.id);
    const p = Promise.resolve()
      .then(() => c.probe({ prisma: this.prisma, now }))
      .finally(() => {
        if (guarded) this.probesInFlight.delete(c.id);
      });
    p.catch(() => undefined); // a late rejection after the timeout is not unhandled
    try {
      const r = await withTimeout(p, this.probeTimeoutMs, `probe ${c.id}`);
      if (r?.status !== 'GREEN' && r?.status !== 'RED') {
        return { status: 'PROBE_ERROR', numbers: r?.numbers ?? {}, note: `probe returned status ${String(r?.status)}` };
      }
      return { status: r.status, numbers: r.numbers ?? {}, note: r.note ?? '' };
    } catch (err) {
      return { status: 'PROBE_ERROR', numbers: { error: describe(err) }, note: describe(err) };
    }
  }

  // ---------------------------------------------------------------- phase 1

  /** Incident bookkeeping for one checked contract. Returns the open incident when red (phase 2 works on it). */
  private async phase1(c: HealthContract, chk: Checked, now: Date, result: ContractPassResult): Promise<OpsIncident | null> {
    if (chk.status === 'SKIPPED') return null; // outside its window: no incident change at all
    const open = await this.repo.findOpenIncident(c.id);

    if (!isRed(chk.status)) {
      if (!open) return null;
      const streak = open.greenStreak + 1;
      const inc =
        streak >= GREEN_PASSES_TO_CLOSE
          ? await this.repo.updateIncident(open.id, { greenStreak: streak, status: 'RESOLVED', closedAt: now })
          : await this.repo.updateIncident(open.id, { greenStreak: streak });
      result.incidentId = inc.id;
      result.incidentStatus = inc.status;
      if (inc.status === 'RESOLVED') this.forget(inc.id);
      return null;
    }

    let inc: OpsIncident;
    if (open) {
      inc = await this.repo.updateIncident(open.id, { lastRedAt: now, greenStreak: 0, numbers: chk.numbers });
    } else {
      inc = await this.repo.openIncident({ contractId: c.id, severity: c.severity, numbers: chk.numbers, now });
      if (inc.openedAt.getTime() !== now.getTime()) {
        // Lost a race: openIncident handed back the existing row unchanged — stamp this red on it.
        inc = await this.repo.updateIncident(inc.id, { lastRedAt: now, greenStreak: 0, numbers: chk.numbers });
      } else {
        inc = await this.reuseRecentDiagnosis(c, inc, now);
      }
    }
    result.incidentId = inc.id;
    result.incidentStatus = inc.status;
    return inc;
  }

  /**
   * A contract red again < 30 min after its last incident closed gets a NEW incident (terminal rows are never
   * reopened) that reuses the old diagnosis when it is < 6 h old — no second AI call for the same flap.
   */
  private async reuseRecentDiagnosis(c: HealthContract, inc: OpsIncident, now: Date): Promise<OpsIncident> {
    const prior = (await this.repo.listIncidents({ contractId: c.id, limit: 5 })).find(
      (p) =>
        p.id !== inc.id &&
        (p.status === 'RESOLVED' || p.status === 'REPAIRED') &&
        p.closedAt &&
        now.getTime() - p.closedAt.getTime() < QUICK_RECUR_MS &&
        p.diagnosis &&
        p.diagnosisStatus === DIAG_DONE &&
        now.getTime() - p.openedAt.getTime() < DIAGNOSIS_REUSE_MS,
    );
    if (!prior?.diagnosis) return inc;
    const patch = await this.diagnosisPatch(inc, prior.diagnosis);
    return this.repo.updateIncident(inc.id, { ...patch, ownerNote: patch.ownerNote ?? `diagnosis reused from incident ${prior.id}` });
  }

  /**
   * Page due when last_paged_at is outside realertMin. Covers flapping across incidents: a fresh incident inherits
   * the newest last_paged_at of the contract's earlier incidents.
   */
  private async pageDue(c: HealthContract, inc: OpsIncident, now: Date): Promise<boolean> {
    let last = inc.lastPagedAt?.getTime() ?? 0;
    if (!inc.lastPagedAt) {
      const prior = await this.repo.listIncidents({ contractId: c.id, limit: 5 });
      for (const p of prior) if (p.lastPagedAt) last = Math.max(last, p.lastPagedAt.getTime());
    }
    return now.getTime() - last >= c.realertMin * 60_000;
  }

  /** One message for every page due; last_paged_at stamped only when delivered (or when nothing can be). */
  private async sendPages(pages: Array<PageItem & { result: ContractPassResult }>, now: Date, summary: PassSummary): Promise<void> {
    let ok = false;
    const retry = pages.some((p) => this.pageRetryDue.has(p.incident.id));
    try {
      const items = pages.map(({ incident, purpose, note }) => ({ incident, purpose, note }));
      ok = retry ? await this.notify.pageBatch(items, { retry: true }) : await this.notify.pageBatch(items);
    } catch (err) {
      summary.errors.push(`page: ${describe(err)}`);
    }
    if (!ok && this.notify.alertConfigured()) {
      // Retried by the next pass — once with the `:retry` key (sendOpsAlert's per-key cooldown would swallow a
      // same-key resend for 30 min); if that retry fails too, later attempts fall back to the normal key.
      for (const p of pages) {
        if (retry) this.pageRetryDue.delete(p.incident.id);
        else this.pageRetryDue.add(p.incident.id);
      }
      return;
    }
    for (const p of pages) this.pageRetryDue.delete(p.incident.id);
    for (const p of pages) {
      try {
        await this.repo.updateIncident(p.incident.id, { lastPagedAt: now });
        p.result.paged = true;
      } catch (err) {
        summary.errors.push(`${p.incident.contractId}: ${describe(err)}`);
      }
    }
  }

  // ---------------------------------------------------------------- phase 2

  private async phase2(c: HealthContract, seen: OpsIncident, result: ContractPassResult, wanting: DiagnosisWanted[]): Promise<void> {
    // Re-read: an earlier contract's repair, a landed diagnosis or the code-fix queue may have moved it since phase 1.
    let inc = await this.repo.findOpenIncident(c.id);
    if (!inc || inc.id !== seen.id) return;
    result.incidentStatus = inc.status;
    if (inc.status !== 'OPEN' && inc.status !== 'DIAGNOSING') return;
    if (this.mode === 'on') {
      const ran = this.ranRepairs.get(inc.id) ?? new Set<string>();
      this.ranRepairs.set(inc.id, ran);
      for (const id of c.repairs) {
        if (ran.has(id)) continue;
        const r = await this.attemptRepair(c, inc, id);
        if (r === 'PENDING') {
          result.incidentStatus = inc.status;
          return; // work in progress: no further repairs and no diagnosis this pass
        }
        if (r === 'SKIPPED') continue; // retried next pass while the incident is open
        ran.add(id);
        if (r === 'GREEN') {
          inc = await this.repo.updateIncident(inc.id, { status: 'REPAIRED', closedAt: new Date() });
          result.incidentStatus = inc.status;
          this.forget(inc.id);
          return;
        }
      }
    }
    if (inc.status === 'OPEN') inc = await this.repo.updateIncident(inc.id, { status: 'DIAGNOSING' });
    if (inc.diagnosisStatus === DIAG_REPAIR_PENDING) {
      if (this.mode === 'on') inc = await this.aiRepairStep(c, inc); // observe: leave it alone, never repair.run
    } else if (inc.diagnosisStatus !== DIAG_DONE) {
      if (this.diagnoser) wanting.push({ c, inc }); // started after the loop, fairly, under the in-flight cap
      else inc = await this.repo.updateIncident(inc.id, { diagnosisStatus: DIAG_PENDING_AI });
    }
    result.incidentStatus = inc.status;
  }

  /**
   * Runs one repair (its own guard decides SKIPPED), records ops_actions, re-probes on a fresh clock.
   * At most one run in flight per repair id; a pass waits at most repairTimeoutMs for it.
   */
  private async attemptRepair(c: HealthContract, inc: OpsIncident, id: string): Promise<RepairResult | 'MISSING'> {
    const repair = this.repairs.find((r) => r.id === id);
    if (!repair) {
      await this.recordAction(inc, id, { outcome: 'SKIPPED', detail: { reason: 'repair not registered' } });
      return 'MISSING';
    }
    if (this.repairsInFlight.has(id)) {
      await this.recordAction(inc, id, { outcome: 'SKIPPED', detail: { reason: `repair ${STILL_RUNNING}` } });
      return 'SKIPPED';
    }
    this.repairsInFlight.add(id);
    const ctx: RepairContext = { incidentId: inc.id, contractId: c.id, numbers: inc.numbers, now: new Date() };
    const p = Promise.resolve()
      .then(() => repair.run(ctx))
      .finally(() => this.repairsInFlight.delete(id));
    p.catch(() => undefined);
    let out: RepairOutcome;
    try {
      out = await withTimeout(p, this.repairTimeoutMs, `repair ${id}`);
    } catch (err) {
      out = { outcome: 'FAILED', detail: { error: describe(err), ...(err instanceof TimeoutError ? { stillRunning: true } : {}) } };
      // Key the row the way the repair's own guard counts it (per target), when the repair says how.
      const keyOf = (repair as Repair & { keyOf?: (ctx: RepairContext) => string }).keyOf;
      if (typeof keyOf === 'function') {
        try {
          const key = keyOf.call(repair, ctx);
          if (typeof key === 'string' && key) out.detail.actionKey = key;
        } catch {
          /* fall back to repair.id */
        }
      }
    }
    await this.recordAction(inc, id, out);
    if (out.outcome === 'SKIPPED') return 'SKIPPED';
    // The repair started work that is still running (e.g. a job past 60 s): treated like "still running" — no
    // re-probe now; the next pass's probe sees the result and the repair is offered again (its guard decides).
    if (out.detail?.pending === true) return 'PENDING';
    const at = new Date();
    const re = await this.probe(c, at, false); // not blocked by a phase-1 probe still hanging
    await this.repo.recordCheck({ contractId: c.id, at, status: re.status, numbers: re.numbers, note: `after repair ${id}: ${re.note}` });
    return re.status === 'GREEN' ? 'GREEN' : 'RAN';
  }

  /**
   * ops_actions row, stamped with the clock at the moment of the action. A repair may key its row per target (e.g.
   * `reseed-levels:NIFTY`, so per-underlying limits count right) by returning `detail.actionKey`. A SKIPPED row with
   * the same reason as the last one for this incident+repair is not written again.
   */
  private async recordAction(inc: OpsIncident, id: string, out: RepairOutcome): Promise<void> {
    const key = typeof out.detail?.actionKey === 'string' && out.detail.actionKey ? (out.detail.actionKey as string) : id;
    const skipKey = `${inc.id}|${key}`;
    if (out.outcome === 'SKIPPED') {
      const reason = String(out.detail?.reason ?? '');
      if (this.lastSkip.get(skipKey) === reason) return;
      this.lastSkip.set(skipKey, reason);
    } else {
      this.lastSkip.delete(skipKey);
    }
    await this.repo.recordAction({ incidentId: inc.id, repairId: key, at: new Date(), outcome: out.outcome, detail: out.detail ?? {} });
  }

  // ---------------------------------------------------------------- diagnosis

  /**
   * Starts the wanted diagnoses under the global cap, least recently started first (never-started first), so a
   * contract late in the list is not starved by two earlier ones retrying PENDING_AI every pass.
   */
  private startDiagnoses(wanting: DiagnosisWanted[]): void {
    const order = [...wanting].sort((a, b) => (this.diagnosisStartedAt.get(a.inc.id) ?? 0) - (this.diagnosisStartedAt.get(b.inc.id) ?? 0));
    for (const w of order) {
      if (this.diagnosesInFlight.size >= MAX_DIAGNOSES_IN_FLIGHT) return;
      this.startDiagnosis(w.c, w.inc);
    }
  }

  /**
   * Fire-and-forget: one diagnosis per incident in flight and at most MAX_DIAGNOSES_IN_FLIGHT overall (the rest stay
   * DIAGNOSING, not DONE, so a later pass starts them); the pass never waits for AI.
   */
  private startDiagnosis(c: HealthContract, inc: OpsIncident): void {
    const diagnoser = this.diagnoser;
    if (!diagnoser || this.diagnosesInFlight.has(inc.id) || this.diagnosesInFlight.size >= MAX_DIAGNOSES_IN_FLIGHT) return;
    this.diagnosisStartedAt.set(inc.id, Date.now());
    const p = (async () => {
      let d: Diagnosis | 'PENDING_AI';
      try {
        const call = Promise.resolve().then(() => diagnoser.diagnose(inc));
        call.catch(() => undefined);
        d = await withTimeout(call, this.diagnosisTimeoutMs, `diagnosis ${c.id}`);
      } catch (err) {
        this.logger.warn(`diagnosis for ${c.id} failed: ${describe(err)}`);
        d = 'PENDING_AI';
      }
      await this.applyLanded(c, inc.id, d);
    })()
      .catch((err) => this.logger.warn(`diagnosis result for ${c.id} not applied: ${describe(err)}`))
      .finally(() => this.diagnosesInFlight.delete(inc.id));
    this.diagnosesInFlight.set(inc.id, p);
  }

  /**
   * Applies a landed diagnosis only if the incident is still the contract's open one and still DIAGNOSING — checked
   * on the re-read AND enforced by the write itself (compare-and-set on status), since the queue or a pass may move
   * the row between the two.
   */
  private async applyLanded(c: HealthContract, incidentId: string, d: Diagnosis | 'PENDING_AI'): Promise<void> {
    const cur = await this.repo.findOpenIncident(c.id);
    if (!cur || cur.id !== incidentId || cur.status !== 'DIAGNOSING' || cur.diagnosisStatus === DIAG_DONE) return;
    const patch: OpsIncidentPatch =
      d === 'PENDING_AI' || !d || typeof d !== 'object' ? { diagnosisStatus: DIAG_PENDING_AI } : await this.diagnosisPatch(cur, d);
    const wrote = await this.repo.updateIncidentIfStatus(cur.id, 'DIAGNOSING', patch);
    if (!wrote) this.logger.log(`diagnosis for ${c.id} dropped: incident ${cur.id} left DIAGNOSING before it landed`);
  }

  /** What a diagnosis does to an incident (also used when one is reused). */
  private async diagnosisPatch(inc: OpsIncident, d: Diagnosis): Promise<OpsIncidentPatch> {
    const base: OpsIncidentPatch = { diagnosis: d, diagnosisStatus: DIAG_DONE };
    switch (d.action) {
      case 'CODE_FIX':
        return { ...base, status: 'CODE_FIX', codeFix: d.codeFix ?? { summary: d.cause, files: [] } };
      case 'OWNER_ACTION':
        return { ...base, status: 'OWNER_ACTION', ownerNote: d.ownerAction ?? d.reason ?? d.cause };
      case 'RUNTIME_REPAIR': {
        const id = d.repairId ?? '';
        if (!this.repairs.some((r) => r.id === id)) {
          await this.recordAction(inc, id || '(none)', { outcome: 'SKIPPED', detail: { reason: 'AI repair not on the allowlist', proposed: id } });
          return {
            ...base,
            status: 'OWNER_ACTION',
            ownerNote: `AI proposed repair "${id}", which is not on the allowlist (refused). Cause: ${d.cause}`.slice(0, 500),
          };
        }
        if (this.mode !== 'on') {
          return { ...base, status: 'OWNER_ACTION', ownerNote: `AI proposes repair "${id}"; not run (OPS_MANAGER=${this.mode}). Cause: ${d.cause}`.slice(0, 500) };
        }
        return { diagnosis: d, diagnosisStatus: DIAG_REPAIR_PENDING, status: 'DIAGNOSING' };
      }
      default:
        // NO_ACTION (or unknown): keep watching; closes on two green passes, shown in the digest.
        return { ...base, status: inc.status === 'OPEN' ? 'DIAGNOSING' : inc.status };
    }
  }

  /** The pending AI repair: run once; SKIPPED by its guard → still pending; day limit spent → OWNER_ACTION. */
  private async aiRepairStep(c: HealthContract, inc: OpsIncident): Promise<OpsIncident> {
    const d = inc.diagnosis!;
    const id = d.repairId ?? '';
    const repair = this.repairs.find((r) => r.id === id);
    const done = { diagnosisStatus: DIAG_DONE };
    if (!repair) return this.repo.updateIncident(inc.id, { ...done, status: 'OWNER_ACTION', ownerNote: `AI repair "${id}" is no longer registered. Cause: ${d.cause}`.slice(0, 500) });
    if ((await this.repo.actionsToday(id, new Date())) >= repair.maxPerDay) {
      return this.repo.updateIncident(inc.id, {
        ...done,
        status: 'OWNER_ACTION',
        ownerNote: `AI repair "${id}" not run: its daily limit (${repair.maxPerDay}) is spent. Cause: ${d.cause}`.slice(0, 500),
      });
    }
    const r = await this.attemptRepair(c, inc, id);
    if (r === 'SKIPPED' || r === 'PENDING') return inc;
    if (r === 'GREEN') {
      this.forget(inc.id);
      return this.repo.updateIncident(inc.id, { ...done, status: 'REPAIRED', closedAt: new Date() });
    }
    return this.repo.updateIncident(inc.id, { ...done, status: 'OWNER_ACTION', ownerNote: `AI repair "${id}" ran and the contract is still red. Cause: ${d.cause}`.slice(0, 500) });
  }

  /** Drops per-incident memory for incidents not seen red in phase 1 for 24 h (closed, out of window, gone). */
  private pruneMemory(now: Date): void {
    for (const [id, at] of [...this.lastSeen]) {
      if (now.getTime() - at > INCIDENT_MEMORY_TTL_MS) {
        this.forget(id);
        this.lastSeen.delete(id);
        this.pageRetryDue.delete(id);
      }
    }
  }

  private forget(incidentId: string): void {
    this.ranRepairs.delete(incidentId);
    this.diagnosisStartedAt.delete(incidentId);
    for (const k of [...this.lastSkip.keys()]) if (k.startsWith(`${incidentId}|`)) this.lastSkip.delete(k);
  }
}
