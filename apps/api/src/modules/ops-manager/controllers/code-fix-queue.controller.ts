import { Body, Controller, Get, HttpCode, HttpStatus, Inject, NotFoundException, Param, Post, UseGuards } from '@nestjs/common';
import { IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { Public } from '../../../common/decorators';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { redactBrokerLogLine } from '../../../common/utils/broker-error-log';
import { redactSecretsInText } from '../../../common/utils/redact-secret-path';
import { sortQueue, type FixTicketRecord } from '../../self-review/tickets/fix-queue';
import { windowOpen } from '../contracts/window';
import type { HealthContract, OpsIncident, PrState, ProbeResult, Severity } from '../domain/ops.types';
import { OpsFixTokenGuard } from '../guards/ops-fix-token.guard';
import { OPS_CONTRACTS } from '../ops-manager.tokens';
import { OpsRepository } from '../repositories/ops.repository';

export const PR_STATES: readonly PrState[] = ['OPENED', 'APPROVED', 'MERGED', 'CLOSED', 'DRAFT'];
/** Queue-item id prefix for a self-review fix ticket: `ticket:<fix_tickets.key>`. */
export const TICKET_ITEM_PREFIX = 'ticket:';
/** Severity a self-review ticket is served at (the worker orders TRADING > DATA > HYGIENE). */
export const TICKET_SEVERITY: Severity = 'DATA';
const TICKETS_MAX = 200;
const EVIDENCE_MAX = 50;
const LOG_LINES_MAX = 80;
const LINE_MAX = 400;
const TEXT_MAX = 2000;

/**
 * fix_tickets has no PR columns, and this task may not change the schema or write self-review's table, so a ticket's
 * PR state is an ops_actions row under this id (newest row wins; `lastAction` reads it back).
 */
export const ticketPrRepairId = (key: string) => `pr-status:${TICKET_ITEM_PREFIX}${key}`;

/**
 * Body of POST …/:id/status. The global ValidationPipe (`whitelist: true`) strips any other field, so the worker can
 * only ever set these two.
 */
export class CodeFixStatusDto {
  @IsIn(PR_STATES as PrState[])
  prState!: PrState;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  @Matches(/^https:\/\/\S+$/)
  prUrl?: string;
}

export interface CodeFixQueueItem {
  id: string;
  contractId: string;
  severity: Severity;
  purpose: string;
  files: string[];
  numbers: ProbeResult['numbers'] | Record<string, number | string | null>;
  diagnosis: Record<string, unknown> | null;
  evidence: string[];
  logLines: string[];
  ticketKey?: string;
  prUrl?: string;
  prState?: PrState;
}

export interface CodeFixQueueResponse {
  mergeWindowOpen: boolean;
  items: CodeFixQueueItem[];
}

/**
 * The log redactor again, on everything that leaves the box: credential keys in JSON, `Bearer …`, JWTs, webhook
 * path secrets, and `token=` / `key=` / `secret=` / `password=` query-style values. Total, never throws.
 */
export function redactForWorker(text: unknown, max = TEXT_MAX): string {
  try {
    const s = redactSecretsInText(redactBrokerLogLine(String(text ?? '')))
      .replace(/\b((?:[\w-]*token|[\w-]*key|secret|password|pwd|totp|pin)\s*[=:]\s*)("?)[^\s&"',;]+/gi, '$1$2<redacted>');
    return s.length > max ? `${s.slice(0, max)}…` : s;
  } catch {
    return '<unredactable>';
  }
}

/**
 * Merge window for ops-fix/* PRs (Global Constraints): every venue closed — 00:00–08:30 IST on trading days
 * (`nightly`), any time on non-trading days.
 */
export function mergeWindowOpenAt(now: Date): boolean {
  return windowOpen('nightly', now) || !windowOpen('trading-day', now);
}

const uniq = (xs: unknown[]) => [...new Set(xs.filter((x): x is string => typeof x === 'string' && x.length > 0))];
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

/**
 * The code-fix queue the GitHub worker (ops-fix.yml) reads, and the one write it may make: a PR's state (ops manager
 * Task 7, spec §6). Machine-to-machine: `@Public()` takes it out of the owner JWT/role guards; `OpsFixTokenGuard` is
 * the only gate (404 while OPS_FIX_TOKEN_SHA256 is unset). Without req.user the tenant interceptor leaves CLS unset, so
 * reads run unscoped (system scope) — these tables are not tenant-scoped anyway.
 */
@Public()
@UseGuards(OpsFixTokenGuard)
@Controller('api/ops-manager/code-fix-queue')
export class CodeFixQueueController {
  /** Overridable clock (specs). */
  private now = () => new Date();

  constructor(
    private readonly repo: OpsRepository,
    private readonly prisma: PrismaService,
    @Inject(OPS_CONTRACTS) private readonly contracts: HealthContract[],
  ) {}

  @Get()
  async queue(): Promise<CodeFixQueueResponse> {
    const now = this.now();
    const incidents = (await this.repo.codeFixQueue()).filter((i) => i.status === 'CODE_FIX' && !i.closedAt);
    const tickets = await this.openTickets();
    const ticketItems = await Promise.all(tickets.map((t) => this.ticketItem(t)));
    return { mergeWindowOpen: mergeWindowOpenAt(now), items: [...incidents.map((i) => this.incidentItem(i)), ...ticketItems] };
  }

  @Post(':id/status')
  @HttpCode(HttpStatus.OK)
  async status(@Param('id') id: string, @Body() body: CodeFixStatusDto): Promise<{ id: string; prState: PrState; prUrl: string | null; status?: string }> {
    const prState = body.prState;
    const prUrl = typeof body.prUrl === 'string' ? body.prUrl : null;

    if (id.startsWith(TICKET_ITEM_PREFIX)) {
      const key = id.slice(TICKET_ITEM_PREFIX.length);
      const t = key ? await this.fixTickets.findUnique({ where: { key } }) : null;
      if (!t || t.status !== 'OPEN') throw new NotFoundException();
      const prev = await this.ticketPr(key);
      if (prev.prState === 'MERGED' && prState === 'CLOSED') return { id, prState: 'MERGED', prUrl: prev.prUrl ?? null };
      const url = prUrl ?? prev.prUrl ?? null;
      await this.repo.recordAction({ incidentId: null, repairId: ticketPrRepairId(key), at: this.now(), outcome: 'DONE', detail: { prState, prUrl: url } });
      return { id, prState, prUrl: url };
    }

    // Only a live CODE_FIX incident is a queue item: a terminal one (RESOLVED / REPAIRED / OWNER_REJECTED) is never
    // touched, so a late report cannot move it back.
    const inc = (await this.repo.codeFixQueue()).find((i) => i.id === id && i.status === 'CODE_FIX' && !i.closedAt);
    if (!inc) throw new NotFoundException();
    // GitHub can report a merged PR as closed; a merge is final.
    if (inc.prState === 'MERGED' && prState === 'CLOSED') return { id, prState: 'MERGED', prUrl: inc.prUrl, status: inc.status };

    let out = await this.repo.setPrState(id, prState, prUrl ?? inc.prUrl ?? null);
    // CLOSED unmerged → the owner rejected the fix. MERGED → stays CODE_FIX; the loop resolves it after green probes.
    if (prState === 'CLOSED') out = await this.repo.updateIncident(id, { status: 'OWNER_REJECTED', closedAt: this.now() });
    return { id, prState, prUrl: out.prUrl ?? prUrl ?? inc.prUrl ?? null, status: out.status };
  }

  private get fixTickets(): {
    findMany(args: Record<string, unknown>): Promise<FixTicketRecord[]>;
    findUnique(args: { where: { key: string } }): Promise<FixTicketRecord | null>;
  } {
    return (this.prisma as unknown as { fixTicket: any }).fixTicket;
  }

  /** OPEN fix_tickets, costliest first, one per cause key. */
  private async openTickets(): Promise<FixTicketRecord[]> {
    const rows = await this.fixTickets.findMany({ where: { status: 'OPEN' }, take: TICKETS_MAX, orderBy: { lastSeen: 'desc' } });
    const seen = new Set<string>();
    return sortQueue(rows.filter((r) => r.status === 'OPEN')).filter((r) => (seen.has(r.key) ? false : (seen.add(r.key), true)));
  }

  private async ticketPr(key: string): Promise<{ prState?: PrState; prUrl?: string }> {
    const a = await this.repo.lastAction(ticketPrRepairId(key));
    const d = (a?.detail ?? {}) as { prState?: unknown; prUrl?: unknown };
    return {
      ...(PR_STATES.includes(d.prState as PrState) ? { prState: d.prState as PrState } : {}),
      ...(typeof d.prUrl === 'string' && d.prUrl ? { prUrl: d.prUrl } : {}),
    };
  }

  private incidentItem(i: OpsIncident): CodeFixQueueItem {
    const c = this.contracts?.find((x) => x.id === i.contractId);
    const d = i.diagnosis as (OpsIncident['diagnosis'] & { logLines?: unknown }) | null;
    return {
      id: i.id,
      contractId: i.contractId,
      severity: i.severity,
      purpose: c?.purpose ?? '',
      files: uniq([...(i.codeFix?.files ?? []), ...(d?.codeFix?.files ?? []), ...(c?.files ?? [])]),
      numbers: i.numbers ?? {},
      diagnosis: d
        ? {
            cause: redactForWorker(d.cause),
            confidence: d.confidence,
            action: d.action,
            ...(d.codeFix ? { codeFix: { summary: redactForWorker(d.codeFix.summary), files: strings(d.codeFix.files) } } : {}),
            ...(d.reason ? { reason: redactForWorker(d.reason) } : {}),
          }
        : null,
      evidence: strings(d?.evidence).slice(0, EVIDENCE_MAX).map((e) => redactForWorker(e)),
      logLines: strings(d?.logLines).slice(-LOG_LINES_MAX).map((l) => redactForWorker(l, LINE_MAX)),
      ...(i.prUrl ? { prUrl: i.prUrl } : {}),
      ...(i.prState ? { prState: i.prState } : {}),
    };
  }

  private async ticketItem(t: FixTicketRecord): Promise<CodeFixQueueItem> {
    const ev = (t.evidence && typeof t.evidence === 'object' ? t.evidence : {}) as Record<string, unknown>;
    const evidence = [
      ...(typeof ev.cause === 'string' && ev.cause ? [`why: ${ev.cause}`] : []),
      ...(strings(ev.sessions).length ? [`sessions: ${strings(ev.sessions).join(', ')}`] : []),
      ...(strings(ev.kinds).length ? [`kinds: ${strings(ev.kinds).join(', ')}`] : []),
      ...(strings(ev.symbols).length ? [`symbols: ${strings(ev.symbols).join(', ')}`] : []),
      ...(strings(ev.refIds).length ? [`refIds: ${strings(ev.refIds).slice(-EVIDENCE_MAX).join(', ')}`] : []),
    ].map((e) => redactForWorker(e));
    return {
      id: `${TICKET_ITEM_PREFIX}${t.key}`,
      contractId: 'self-review.fix-ticket',
      severity: TICKET_SEVERITY,
      purpose: t.title,
      files: uniq(t.files ?? []),
      numbers: {
        occurrences: t.occurrences,
        costRupees: t.costRupees,
        firstSeen: new Date(t.firstSeen).toISOString(),
        lastSeen: new Date(t.lastSeen).toISOString(),
      },
      diagnosis: {
        cause: redactForWorker(typeof ev.cause === 'string' ? ev.cause : t.title),
        ticketCause: t.cause,
        proposedChange: redactForWorker(t.proposedChange),
        testDescription: redactForWorker(t.testDescription),
      },
      evidence,
      logLines: [],
      ticketKey: t.key,
      ...(await this.ticketPr(t.key)),
    };
  }
}
