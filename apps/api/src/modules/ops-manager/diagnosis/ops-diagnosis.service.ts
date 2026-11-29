import { Inject, Injectable, Logger, Optional, type FactoryProvider, type Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { recentLogBuffer, redactLogLine, type RecentLogBuffer } from '../../../common/logging/recent-log-buffer';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { AI_GATEWAY, type AiGateway } from '../../ai-gateway/ai-gateway.service';
import { AiCallRepository } from '../../ai-gateway/audit/ai-call.repository';
import { aiCallsRecordingOn, directRecordedTransport } from '../../ai-gateway/audit/recorded-transport';
import { ClaudeCliTransport } from '../../ai-gateway/providers/claude-cli.provider';
import { SentinelGatewayTransport } from '../../ai-gateway/sentinel/sentinel-gateway.transport';
import type { MessagesTransport, TransportMessage } from '../../ai-gateway/transport.types';
import { istDayStart } from '../../signal-trader/domain/execution';
import { judgeTransportFrom } from '../../trade-sentinel/services/llm-transport';
import { AI_SKIP_ERROR_CLASSES, OPS_CONTRACTS, OPS_DIAGNOSER, type HealthContract, type OpsDiagnoser, type OpsIncident, type RepairId } from '../domain/ops.types';
import {
  buildOpsDiagnosisUserMessage,
  type OpsDiagnosisPrior,
  OPS_DIAGNOSIS_JOB_RUNS,
  OPS_DIAGNOSIS_LOG_LINES,
  OPS_DIAGNOSIS_MAX_TOKENS,
  OPS_DIAGNOSIS_SYSTEM_PROMPT,
  type OpsDiagnosisInput,
  type OpsDiagnosisJobRun,
} from './ops-diagnosis.prompt';
import { extractJsonObject, OPS_DIAGNOSIS_SCHEMA, validateOpsDiagnosis, type StoredDiagnosis } from './ops-diagnosis.schema';

/** DI token: the transport the ops diagnosis is served by (see {@link opsDiagnosisLlmProvider}). */
export const OPS_DIAGNOSIS_LLM = 'OPS_DIAGNOSIS_LLM';
/** DI token (optional): the recent-log source; defaults to the process-wide buffer main.ts feeds. */
export const OPS_RECENT_LOGS = 'OPS_RECENT_LOGS';
/** The `ai_calls.job` label and `config/ai-agents.json` key of the diagnosis call. */
export const OPS_DIAGNOSE_JOB = 'ops.diagnose';
/** At most this many diagnosis calls per IST day (plan Global Constraints). */
export const OPS_DIAGNOSIS_DAILY_CAP = 40;

/** The stop reasons of a reply that finished; anything else is never parsed. */
const COMPLETE_STOPS: ReadonlySet<string> = new Set(['end_turn', 'stop_sequence']);
const JOB_NAME_LOOKBACK_MS = 7 * 24 * 3600_000;

type Effort = 'low' | 'medium' | 'high';
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high'];

/** Default model of the diagnosis (OPS_DIAGNOSE_MODEL overrides; ai-agents.json `model` can override per agent). */
export const OPS_DIAGNOSE_DEFAULT_MODEL = 'claude-opus-5-5';
const PRIOR_NOTE_MAX = 1000;

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** An error that means the call was refused before dispatch (AgentBusyError / AiQueueTimeout, by class name). */
const isPreDispatchSkip = (e: unknown): boolean =>
  !!e && typeof e === 'object' && [(e as Error).name, (e as object).constructor?.name].some((n) => !!n && AI_SKIP_ERROR_CLASSES.includes(n));
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * A re-diagnosis' prior context: the incident's owner note (e.g. the GitHub reviewer's CAUSE_UNPROVEN question) and
 * the previous diagnosis' cause + action. null on a first diagnosis.
 */
export function priorOf(incident: Pick<OpsIncident, 'ownerNote' | 'diagnosis'>): OpsDiagnosisPrior | null {
  const note = typeof incident.ownerNote === 'string' && incident.ownerNote.trim() ? redactLogLine(incident.ownerNote.trim()).slice(0, PRIOR_NOTE_MAX) : null;
  const d = incident.diagnosis;
  const previous = d && typeof d.cause === 'string' ? { cause: d.cause.slice(0, PRIOR_NOTE_MAX), action: String(d.action) } : null;
  return note || previous ? { ownerNote: note, previousDiagnosis: previous } : null;
}

/**
 * The `OPS_DIAGNOSER` (ops manager Task 6, spec §5): one AI call per still-red incident that names the cause and one
 * action. FAIL-SOFT and never throws: AI down, budget spent, a cut-off / refused / non-JSON / schema-invalid reply
 * all return `'PENDING_AI'`, so the check loop keeps checking, repairing and paging and retries next pass (Review
 * Focus 5). Evidence lookups that fail are sent empty rather than blocking the call.
 */
@Injectable()
export class OpsDiagnosisService implements OpsDiagnoser {
  private readonly logger = new Logger(OpsDiagnosisService.name);
  /** In-process count of today's calls — caps even when `ai_calls` is not recorded (AI_CALLS_RECORD=off, gateway label). */
  private callsDay = '';
  private callsToday = 0;

  constructor(
    @Inject(OPS_DIAGNOSIS_LLM) private readonly llm: MessagesTransport,
    private readonly prisma: PrismaService,
    @Inject(OPS_CONTRACTS) private readonly contracts: HealthContract[],
    @Optional() @Inject(OPS_RECENT_LOGS) private readonly logs: Pick<RecentLogBuffer, 'matching'> = recentLogBuffer,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async diagnose(incident: OpsIncident): Promise<StoredDiagnosis | 'PENDING_AI'> {
    try {
      return await this.run(incident);
    } catch (e) {
      this.logger.warn(`[ops] diagnosis of ${incident.contractId} failed unexpectedly: ${msg(e)}`);
      return 'PENDING_AI';
    }
  }

  private async run(incident: OpsIncident): Promise<StoredDiagnosis | 'PENDING_AI'> {
    const now = new Date();
    const dayStart = istDayStart(now);
    const recorded = await this.recordedToday(dayStart);
    // Check + reserve in ONE synchronous step (no await between them), so concurrent diagnoses cannot all pass the
    // cap on the same count. The ledger count only ever raises the in-process count (it already includes our own
    // finished calls, so max — never sum).
    const reservation = this.reserve(dayStart, recorded);
    if (!reservation) {
      this.logger.warn(`[ops] diagnosis budget spent (${OPS_DIAGNOSIS_DAILY_CAP} today) — ${incident.contractId} stays PENDING_AI`);
      return 'PENDING_AI';
    }

    let called = false;
    let reply: TransportMessage;
    let input: OpsDiagnosisInput;
    let allowed: RepairId[];
    try {
      const contract = this.contracts.find((c) => c.id === incident.contractId);
      allowed = [...(contract?.repairs ?? [])];
      const keys = contract ? this.relatedKeys(contract) : [incident.contractId];
      input = {
        contract: contract
          ? { id: contract.id, module: contract.module, purpose: contract.purpose, files: contract.files, severity: contract.severity, when: contract.when }
          : { id: incident.contractId, module: '', purpose: '(contract not registered)', files: [], severity: incident.severity, when: null },
        incident: { id: incident.id, status: incident.status, openedAt: incident.openedAt.toISOString(), lastRedAt: incident.lastRedAt.toISOString() },
        numbers: incident.numbers ?? {},
        jobRuns: await this.jobRuns(keys, now),
        logLines: this.logLines(keys),
        allowedRepairIds: allowed,
        contractRepairs: contract?.repairs ?? [],
        now: now.toISOString(),
      };
      const tier = this.tier();
      const request = {
        model: tier.model,
        max_tokens: OPS_DIAGNOSIS_MAX_TOKENS,
        output_config: { effort: tier.effort, format: { type: 'json_schema' as const, schema: OPS_DIAGNOSIS_SCHEMA as unknown as Record<string, unknown> } },
        system: [{ type: 'text' as const, text: OPS_DIAGNOSIS_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' as const } }],
        messages: [{ role: 'user' as const, content: buildOpsDiagnosisUserMessage(input, priorOf(incident)) }],
        cli: { effort: tier.effort },
      };
      called = true;
      reply = await this.llm.messages.create(request);
    } catch (e) {
      // Never sent, or refused before dispatch (agent busy / gateway queue wait): nothing was spent — give the slot back.
      const skipped = called && isPreDispatchSkip(e);
      if (!called || skipped) this.release(reservation);
      this.logger.warn(`[ops] diagnosis of ${incident.contractId}: ${!called ? 'not sent' : skipped ? 'not dispatched (busy)' : 'AI call failed'} — ${msg(e)}`);
      return 'PENDING_AI';
    }
    // Only a reply that ENDED its turn is read (same rule as the self-review diagnosis): max_tokens, a refusal, a
    // context-window stop or a pause is never parsed. null = a transport that reports none (older CLI envelope).
    if (reply.stop_reason != null && !COMPLETE_STOPS.has(reply.stop_reason)) {
      this.logger.warn(`[ops] diagnosis of ${incident.contractId}: reply stopped (${reply.stop_reason}) — PENDING_AI`);
      return 'PENDING_AI';
    }
    try {
      const text = (reply.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
      const d = validateOpsDiagnosis(extractJsonObject(text), allowed);
      this.logger.log(`[ops] diagnosis of ${incident.contractId}: ${d.action}${d.repairId ? ` ${d.repairId}` : ''} (confidence ${d.confidence})`);
      return { ...d, logLines: input.logLines.slice(0, OPS_DIAGNOSIS_LOG_LINES) };
    } catch (e) {
      this.logger.warn(`[ops] diagnosis of ${incident.contractId}: reply rejected — ${msg(e)}`);
      return 'PENDING_AI';
    }
  }

  /** OPS_DIAGNOSE_MODEL / OPS_DIAGNOSE_EFFORT; defaults claude-opus-5-5 / high. An unknown effort → high. */
  private tier(): { model: string; effort: Effort } {
    const raw = (k: string) => this.config?.get<string>(k)?.trim();
    const effort = raw('OPS_DIAGNOSE_EFFORT')?.toLowerCase() as Effort | undefined;
    return { model: raw('OPS_DIAGNOSE_MODEL') || OPS_DIAGNOSE_DEFAULT_MODEL, effort: effort && EFFORTS.includes(effort) ? effort : 'high' };
  }

  /** ai_calls rows of `ops.diagnose` since IST midnight; 0 when unreadable (the in-process count still caps). */
  private async recordedToday(dayStart: Date): Promise<number> {
    try {
      // A by-design skip row (busy / queue wait: never dispatched) is not a spent call.
      return await this.prisma.aiCall.count({
        where: { job: OPS_DIAGNOSE_JOB, createdAt: { gte: dayStart }, OR: [{ errorClass: null }, { errorClass: { notIn: [...AI_SKIP_ERROR_CLASSES] } }] },
      });
    } catch (e) {
      this.logger.warn(`[ops] ai_calls count unavailable, capping on the in-process count: ${msg(e)}`);
      return 0;
    }
  }

  /** Synchronous: roll the IST day, raise to the ledger count, then take one slot or refuse. */
  private reserve(dayStart: Date, recorded: number): { day: string } | null {
    const day = dayStart.toISOString();
    if (day !== this.callsDay) {
      this.callsDay = day;
      this.callsToday = 0;
    }
    this.callsToday = Math.max(this.callsToday, recorded);
    if (this.callsToday >= OPS_DIAGNOSIS_DAILY_CAP) return null;
    this.callsToday++;
    return { day };
  }

  /** Gives back a slot whose call was never sent (same IST day only). */
  private release(reservation: { day: string }): void {
    if (reservation.day === this.callsDay && this.callsToday > 0) this.callsToday--;
  }

  /** Names that identify the contract's jobs and log lines: module, file stems, `rerun-job:<name>` targets. */
  private relatedKeys(contract: HealthContract): string[] {
    const stems = contract.files.map((f) => (f.split('/').pop() ?? f).replace(/\.(service|cron|job|worker|processor|repository|controller)?\.?ts$/, ''));
    const jobs = contract.repairs.filter((r) => r.startsWith('rerun-job:')).map((r) => r.slice('rerun-job:'.length));
    return [...new Set([contract.module, ...stems, ...jobs].filter((k) => norm(k).length >= 3))];
  }

  private async jobRuns(keys: string[], now: Date): Promise<OpsDiagnosisJobRun[]> {
    try {
      const ks = keys.map(norm).filter((k) => k.length >= 3);
      if (ks.length === 0) return [];
      const names = (await this.prisma.jobRun.findMany({
        where: { startedAt: { gte: new Date(now.getTime() - JOB_NAME_LOOKBACK_MS) } },
        distinct: ['jobName'],
        select: { jobName: true },
      })) as Array<{ jobName: string }>;
      const related = names.map((n) => n.jobName).filter((n) => ks.some((k) => norm(n).includes(k)));
      if (related.length === 0) return [];
      const rows = (await this.prisma.jobRun.findMany({
        where: { jobName: { in: related } },
        orderBy: { startedAt: 'desc' },
        take: OPS_DIAGNOSIS_JOB_RUNS,
      })) as unknown as Array<Record<string, unknown>>;
      const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
      return rows.map((r) => ({
        jobName: String(r.jobName),
        startedAt: iso(r.startedAt) ?? '',
        finishedAt: iso(r.finishedAt),
        outcome: String(r.outcome),
        error: r.error == null ? null : String(r.error).slice(0, 400),
        durationMs: typeof r.durationMs === 'number' ? r.durationMs : null,
        outputCount: typeof r.outputCount === 'number' ? r.outputCount : null,
      }));
    } catch (e) {
      this.logger.warn(`[ops] job_runs unavailable for diagnosis: ${msg(e)}`);
      return [];
    }
  }

  private logLines(keys: string[]): string[] {
    try {
      return this.logs.matching(keys, OPS_DIAGNOSIS_LOG_LINES).map((l) => `${l.at} ${l.level.toUpperCase()} [${l.context ?? '-'}] ${l.message}`);
    } catch {
      return [];
    }
  }
}

/**
 * The diagnosis transport — the same choice as the self-review diagnosis (self-review-learning.module.ts):
 * AI_GATEWAY_SENTINEL=true → the gateway; else the direct recorded transport (SENTINEL_JUDGE picks cli / api /
 * vertex, agents when AI_AGENTS=on) writing one `ai_calls` row per call with job `ops.diagnose` unless
 * AI_CALLS_RECORD=off. Needs ConfigService, AiGatewayModule (ClaudeCliTransport, AI_GATEWAY, AiCallRepository).
 */
export const opsDiagnosisLlmProvider: FactoryProvider<MessagesTransport> = {
  provide: OPS_DIAGNOSIS_LLM,
  useFactory: (config: ConfigService, cli: ClaudeCliTransport, gateway: AiGateway, calls: AiCallRepository): MessagesTransport =>
    config.get<string>('AI_GATEWAY_SENTINEL')?.trim().toLowerCase() === 'true'
      ? new SentinelGatewayTransport(gateway)
      : directRecordedTransport({
          judge: judgeTransportFrom(config.get<string>('SENTINEL_JUDGE')),
          cli,
          apiKey: config.get<string>('ANTHROPIC_API_KEY'),
          record: aiCallsRecordingOn(config.get<string>('AI_CALLS_RECORD')),
          audit: calls,
          jobOf: () => OPS_DIAGNOSE_JOB,
        }),
  inject: [ConfigService, ClaudeCliTransport, AI_GATEWAY, AiCallRepository],
};

/**
 * Everything Task 10 adds to OpsManagerModule's providers for `OPS_DIAGNOSER` (the module must import PrismaModule and
 * AiGatewayModule, and provide OPS_CONTRACTS; allowed repair ids = the contract's own `repairs`).
 */
export const opsDiagnoserProviders: Provider[] = [
  opsDiagnosisLlmProvider,
  OpsDiagnosisService,
  { provide: OPS_DIAGNOSER, useExisting: OpsDiagnosisService },
];
