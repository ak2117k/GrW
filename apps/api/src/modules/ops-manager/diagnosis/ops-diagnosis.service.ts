import { Inject, Injectable, Logger, Optional, type FactoryProvider, type Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { recentLogBuffer, type RecentLogBuffer } from '../../../common/logging/recent-log-buffer';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { AI_GATEWAY, type AiGateway } from '../../ai-gateway/ai-gateway.service';
import { AiCallRepository } from '../../ai-gateway/audit/ai-call.repository';
import { aiCallsRecordingOn, directRecordedTransport } from '../../ai-gateway/audit/recorded-transport';
import { ClaudeCliTransport } from '../../ai-gateway/providers/claude-cli.provider';
import { SentinelGatewayTransport } from '../../ai-gateway/sentinel/sentinel-gateway.transport';
import type { MessagesTransport, TransportMessage } from '../../ai-gateway/transport.types';
import { istDayStart } from '../../signal-trader/domain/execution';
import { SENTINEL_MODEL } from '../../trade-sentinel/prompts/sentinel-system-prompt';
import { judgeTransportFrom } from '../../trade-sentinel/services/llm-transport';
import {
  OPS_CONTRACTS,
  OPS_DIAGNOSER,
  OPS_REPAIRS,
  type HealthContract,
  type OpsDiagnoser,
  type OpsIncident,
  type Repair,
  type RepairId,
} from '../domain/ops.types';
import {
  buildOpsDiagnosisUserMessage,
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

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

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
    @Optional() @Inject(OPS_REPAIRS) private readonly repairs?: Repair[],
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
    const used = await this.usedToday(dayStart);
    if (used >= OPS_DIAGNOSIS_DAILY_CAP) {
      this.logger.warn(`[ops] diagnosis budget spent (${used}/${OPS_DIAGNOSIS_DAILY_CAP} today) — ${incident.contractId} stays PENDING_AI`);
      return 'PENDING_AI';
    }

    const contract = this.contracts.find((c) => c.id === incident.contractId);
    const allowed = this.allowedRepairIds(contract);
    const keys = contract ? this.relatedKeys(contract) : [incident.contractId];
    const input: OpsDiagnosisInput = {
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
    this.countCall(dayStart);
    let reply: TransportMessage;
    try {
      reply = await this.llm.messages.create({
        model: tier.model,
        max_tokens: OPS_DIAGNOSIS_MAX_TOKENS,
        output_config: { effort: tier.effort, format: { type: 'json_schema', schema: OPS_DIAGNOSIS_SCHEMA as unknown as Record<string, unknown> } },
        system: [{ type: 'text', text: OPS_DIAGNOSIS_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: buildOpsDiagnosisUserMessage(input) }],
        cli: { effort: tier.effort },
      });
    } catch (e) {
      this.logger.warn(`[ops] diagnosis of ${incident.contractId}: AI call failed — ${msg(e)}`);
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

  private tier(): { model: string; effort: Effort } {
    const raw = (k: string) => this.config?.get<string>(k)?.trim();
    const effort = raw('SENTINEL_EFFORT_TRIGGERED') as Effort | undefined;
    return { model: raw('SENTINEL_MODEL_TRIGGERED') || SENTINEL_MODEL, effort: effort && EFFORTS.includes(effort) ? effort : 'medium' };
  }

  /** max(ai_calls rows today, in-process count); an unreadable ledger falls back to the in-process count. */
  private async usedToday(dayStart: Date): Promise<number> {
    this.rollDay(dayStart);
    let recorded = 0;
    try {
      recorded = await this.prisma.aiCall.count({ where: { job: OPS_DIAGNOSE_JOB, createdAt: { gte: dayStart } } });
    } catch (e) {
      this.logger.warn(`[ops] ai_calls count unavailable, capping on the in-process count: ${msg(e)}`);
    }
    return Math.max(recorded, this.callsToday);
  }

  private rollDay(dayStart: Date): void {
    const key = dayStart.toISOString();
    if (key !== this.callsDay) {
      this.callsDay = key;
      this.callsToday = 0;
    }
  }

  private countCall(dayStart: Date): void {
    this.rollDay(dayStart);
    this.callsToday++;
  }

  /** The contract's own repairs first, then every registered repair; deduped. */
  private allowedRepairIds(contract: HealthContract | undefined): RepairId[] {
    return [...new Set([...(contract?.repairs ?? []), ...(this.repairs ?? []).map((r) => r.id)])];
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
 * AiGatewayModule, and provide OPS_CONTRACTS; OPS_REPAIRS is optional).
 */
export const opsDiagnoserProviders: Provider[] = [
  opsDiagnosisLlmProvider,
  OpsDiagnosisService,
  { provide: OPS_DIAGNOSER, useExisting: OpsDiagnosisService },
];
