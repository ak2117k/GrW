import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { Public } from '../../../common/decorators';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { redactBrokerLogLine } from '../../../common/utils/broker-error-log';
import { redactSecretsInText } from '../../../common/utils/redact-secret-path';
import type { SessionClock } from '../../market-hub/session-clock';
import { sortQueue, type FixTicketRecord } from '../../self-review/tickets/fix-queue';
import { isAnyVenueOpen, liveSessionClock } from '../../trade-sentinel/overnight/overnight-calendar';
import { istMinutes } from '../contracts/window';
import type { HealthContract, IncidentStatus, OpsIncident, PrState, ProbeResult, Severity } from '../domain/ops.types';
import { OpsFixTokenGuard } from '../guards/ops-fix-token.guard';
import { OPS_CONTRACTS } from '../ops-manager.tokens';
import { OpsRepository } from '../repositories/ops.repository';

export const PR_STATES: readonly PrState[] = ['OPENED', 'APPROVED', 'MERGED', 'CLOSED', 'DRAFT'];
/** Fix-review verdicts the worker reports on the same route (no PR, or the PR is not for the owner). */
export const REVIEW_VERDICTS = ['REVIEW_REJECTED', 'CAUSE_UNPROVEN'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
export type ReportedState = PrState | ReviewVerdict;
export const REPORTED_STATES: readonly ReportedState[] = [...PR_STATES, ...REVIEW_VERDICTS];
const isVerdict = (s: unknown): s is ReviewVerdict => (REVIEW_VERDICTS as readonly unknown[]).includes(s);

/** Queue-item id prefix for a self-review fix ticket: `ticket:<fix_tickets.key>`. */
export const TICKET_ITEM_PREFIX = 'ticket:';
/** Severity a self-review ticket is served at (the worker orders TRADING > DATA > HYGIENE). */
export const TICKET_SEVERITY: Severity = 'DATA';
/** The only repository whose PR links are accepted. */
export const OPS_FIX_REPO_ENV = 'OPS_FIX_REPO';
export const DEFAULT_OPS_FIX_REPO = 'ak2117k/GrW';
/** Merge window opens 15 min after IST midnight on a trading day (past MCX's latest 23:55 close). */
export const MERGE_WINDOW_START_MIN = 15;
/**
 * …and closes at 08:00 IST: a merge is a deploy (~4 min build + restart), which must be over with margin before MCX
 * opens at 09:00 and before the 08:15 digest / pre-open jobs.
 */
export const MERGE_WINDOW_END_MIN = 8 * 60;
const MERGE_VENUES = ['NSE', 'BSE', 'MCX'] as const;
const REASON_MAX = 500;
const TICKETS_MAX = 200;
const EVIDENCE_MAX = 50;
const LOG_LINES_MAX = 80;
const LINE_MAX = 400;
const TEXT_MAX = 2000;

/**
 * fix_tickets has no PR columns, and this task may not change the schema or write self-review's table, so a ticket's
 * PR state / review verdict is an ops_actions row under this id (newest row wins; `lastAction` reads it back).
 */
export const ticketPrRepairId = (key: string) => `pr-status:${TICKET_ITEM_PREFIX}${key}`;

/** `owner/repo` from OPS_FIX_REPO (default ak2117k/GrW); a malformed value falls back to the default. */
export function opsFixRepo(raw: string | undefined = process.env[OPS_FIX_REPO_ENV]): string {
  const v = String(raw ?? '').trim();
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v) ? v : DEFAULT_OPS_FIX_REPO;
}

/** `^https://github.com/<owner>/<repo>/pull/<n>$` for the configured repo. */
export function prUrlPattern(repo: string = opsFixRepo()): RegExp {
  const esc = repo.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  return new RegExp(`^https://github\\.com/${esc}/pull/\\d+$`);
}

/**
 * Body of POST …/:id/status. The global ValidationPipe (`whitelist: true`) strips any other field, so the worker can
 * only ever set these. `prUrl` is checked against OPS_FIX_REPO in the handler (env, not a decorator constant).
 */
export class CodeFixStatusDto {
  @IsIn(REPORTED_STATES as ReportedState[])
  prState!: ReportedState;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  prUrl?: string;

  /** The reviewer's reason, for REVIEW_REJECTED / CAUSE_UNPROVEN. Redacted before it is stored. */
  @IsOptional()
  @IsString()
  @MaxLength(REASON_MAX)
  reason?: string;
}

export interface CodeFixQueueItem {
  id: string;
  contractId: string;
  severity: Severity;
  purpose: string;
  files: string[];
  numbers: ProbeResult['numbers'];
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

export interface CodeFixStatusResponse {
  id: string;
  prState: ReportedState;
  prUrl: string | null;
  status?: IncidentStatus;
  /** true when the report changed nothing (the PR was already merged). */
  ignored?: boolean;
}

// ---- redaction ---------------------------------------------------------------------------------------------------

/*
 * Every pattern below is linear in the input: each may START only where its run starts (a negative lookbehind on its
 * own character class), so a long `aaaa…` / `a-a-a…` run is scanned once, not once per position; no quantified group
 * overlaps the next token. Input is also cut to 4×max before any regex runs.
 */
/**
 * One lazy prefix from the start of a `[\w-]` run, ending in a secret word: `--password`, `DB-PASSWORD`,
 * `client_secret`, `userpin`, `x-api-key`, `clientCode`… The prefix is anchored on the run start by the lookbehind,
 * so a run is walked once (each lazy step tries a fixed set of words), not once per position.
 */
const SECRET_NAMES = String.raw`[\w-]*?(?:token|key|secret|password|passwd|pwd|totp|pin|client_?code|authorization)`;
/**
 * name, an optional (escaped) closing quote, `=`/`:`, an optional auth scheme, then the WHOLE value: an escaped
 * `\"…\"`, a `"…"` or `'…'` with spaces — an unterminated quote runs to the end — or a bare run.
 */
const KEY_VALUE = new RegExp(
  String.raw`(?<![\w-])(${SECRET_NAMES})((?:\\?["'])?\s*[=:]\s*)(?:(?:Basic|Bearer|Token)\s+)?(\\"[^"\\]*\\"|"[^"]*"?|'[^']*'?|[^\s&"',;}]+)`,
  'gi',
);
/** Telegram bot token, e.g. in an api.telegram.org URL: `bot<id>:<secret>`. */
const BOT_TOKEN = /(?<![A-Za-z0-9])bot\d{6,}:[A-Za-z0-9_-]{30,}/g;
const BASIC_AUTH = /\bBasic\s+[A-Za-z0-9+/]{8,}={0,2}/g;
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
/** 10+ digits in a row (phones, account numbers, order ids). */
const LONG_NUMBER = /(?<![\d+])\+?\d{10,}/g;
/**
 * A phone written with separators: `98765 43210`, `98765-43210`, `+91 98765 43210`, `+91-98765-43210`. Only the
 * Indian 5+5 grouping (and an optional +country code) is covered; other groupings (3-3-4, dots, brackets) are not.
 */
const SPACED_PHONE = /(?<![\d+])(?:\+\d{1,3}[ -]?)?\d{5}[ -]\d{5}(?!\d)/g;
/**
 * A 13-digit epoch-ms value directly after a time-ish key (`ts=`, `"at":`, `time: `, `epoch=`, and any key ending in
 * those, e.g. `openedAt=`) is a timestamp, not a phone: kept. Checked on a 16-char look-back only.
 */
const EPOCH_KEY = /(?:ts|at|time|epoch)["']?\s*[=:]\s*["']?$/i;
const keepEpoch = (m: string, off: number, str: string) => /^\d{13}$/.test(m) && EPOCH_KEY.test(str.slice(Math.max(0, off - 16), off));

function maskValue(v: string): string {
  if (v.startsWith('\\"')) return '\\"<redacted>\\"';
  if (v.startsWith('"')) return '"<redacted>"';
  if (v.startsWith("'")) return "'<redacted>'";
  return '<redacted>';
}

/**
 * The log redactor again, on everything that leaves the box: credential keys in JSON (`redactBrokerLogLine`),
 * `Bearer …`, JWTs, webhook path secrets, then key=value / JSON forms of token/key/secret/password/pin/totp/client
 * code/Authorization (whole quoted values, spaces included), `Basic …`, emails, 10+ digit numbers and 5+5 phones
 * (phones, account numbers; a 13-digit epoch-ms after a time-ish key is kept). The input is cut to 4×max first.
 * Total, never throws.
 */
export function redactForWorker(text: unknown, max = TEXT_MAX): string {
  try {
    const s = redactSecretsInText(redactBrokerLogLine(String(text ?? '').slice(0, 4 * max)))
      .replace(BOT_TOKEN, 'bot<redacted>')
      .replace(KEY_VALUE, (_m, k: string, sep: string, v: string) => `${k}${sep}${maskValue(v)}`)
      .replace(BASIC_AUTH, 'Basic <redacted>')
      .replace(EMAIL, '<email>')
      .replace(SPACED_PHONE, '<number>')
      .replace(LONG_NUMBER, (m: string, off: number, str: string) => (keepEpoch(m, off, str) ? m : '<number>'));
    return s.length > max ? `${s.slice(0, max)}…` : s;
  } catch {
    return '<unredactable>';
  }
}

function redactNumbers(n: ProbeResult['numbers'] | null | undefined): ProbeResult['numbers'] {
  const out: ProbeResult['numbers'] = {};
  for (const [k, v] of Object.entries(n ?? {})) out[k] = typeof v === 'string' ? redactForWorker(v, LINE_MAX) : v;
  return out;
}

// ---- merge window ------------------------------------------------------------------------------------------------

/**
 * Merge window for ops-fix/* PRs: open only when NO venue (NSE/BSE/MCX, holiday- and late-close-aware) is open now,
 * AND either it is 00:15–08:00 IST on a day some venue trades, or no venue trades today at all (weekend, common
 * holiday). An NSE holiday with an MCX evening session is a trading day for MCX, so 18:00 is shut.
 */
export function mergeWindowOpenAt(now: Date, clock: SessionClock = liveSessionClock()): boolean {
  if (isAnyVenueOpen(clock, now)) return false;
  if (!MERGE_VENUES.some((v) => clock.isTradingDay(v, now))) return true;
  const m = istMinutes(now);
  return m >= MERGE_WINDOW_START_MIN && m < MERGE_WINDOW_END_MIN;
}

const uniq = (xs: unknown[]) => [...new Set(xs.filter((x): x is string => typeof x === 'string' && x.length > 0))];
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

interface TicketPr {
  prState?: ReportedState;
  prUrl?: string;
  at?: Date;
}

/**
 * The code-fix queue the GitHub worker (ops-fix.yml) reads, and the one write it may make: a PR's state or the
 * fix-review verdict (ops manager Task 7, spec §6). Machine-to-machine: `@Public()` takes it out of the owner
 * JWT/role guards; `OpsFixTokenGuard` is the only gate (Nest-shaped 404 while OPS_FIX_TOKEN_SHA256 is unset). Without
 * req.user the tenant interceptor leaves CLS unset, so reads run unscoped — these tables are not tenant-scoped.
 * Hidden from Swagger.
 */
@ApiExcludeController()
@Public()
@UseGuards(OpsFixTokenGuard)
@Controller('api/ops-manager/code-fix-queue')
export class CodeFixQueueController {
  /** Overridable clock + session clock (specs). */
  private now = () => new Date();
  private clock = (): SessionClock => liveSessionClock();

  constructor(
    private readonly repo: OpsRepository,
    private readonly prisma: PrismaService,
    @Inject(OPS_CONTRACTS) private readonly contracts: HealthContract[],
  ) {}

  @Get()
  async queue(): Promise<CodeFixQueueResponse> {
    const now = this.now();
    const incidents = (await this.repo.codeFixQueue()).filter((i) => i.status === 'CODE_FIX' && !i.closedAt);
    const ticketItems: CodeFixQueueItem[] = [];
    for (const t of await this.openTickets()) {
      const pr = await this.ticketPr(t.key);
      // A review verdict parks the ticket until self-review sees it again (new evidence after the verdict).
      if (isVerdict(pr.prState) && !(pr.at && new Date(t.lastSeen).getTime() > new Date(pr.at).getTime())) continue;
      ticketItems.push(this.ticketItem(t, pr));
    }
    return { mergeWindowOpen: mergeWindowOpenAt(now, this.clock()), items: [...incidents.map((i) => this.incidentItem(i)), ...ticketItems] };
  }

  @Post(':id/status')
  @HttpCode(HttpStatus.OK)
  async status(@Param('id') id: string, @Body() body: CodeFixStatusDto): Promise<CodeFixStatusResponse> {
    const state = body.prState;
    const prUrl = typeof body.prUrl === 'string' && body.prUrl ? body.prUrl : null;
    if (prUrl !== null && !prUrlPattern().test(prUrl)) throw new BadRequestException(`prUrl must be a pull request of ${opsFixRepo()}`);
    // Whitespace collapsed, then redacted; a verdict must say why.
    const collapsed = String(body.reason ?? '').replace(/\s+/g, ' ').trim();
    if (isVerdict(state) && !collapsed) throw new BadRequestException(`${state} needs a non-empty reason`);
    const reason = redactForWorker(collapsed, REASON_MAX);

    if (id.startsWith(TICKET_ITEM_PREFIX)) {
      const key = id.slice(TICKET_ITEM_PREFIX.length);
      const t = key ? await this.fixTickets.findUnique({ where: { key } }) : null;
      if (!t || t.status !== 'OPEN') throw new NotFoundException();
      const prev = await this.ticketPr(key);
      if (prev.prState === 'MERGED') return { id, prState: 'MERGED', prUrl: prev.prUrl ?? null, ignored: true };
      // A verdict resets the stored PR, so the next attempt's new PR is accepted.
      const prevUrl = isVerdict(prev.prState) ? null : (prev.prUrl ?? null);
      if (!isVerdict(state) && prUrl && prevUrl && prUrl !== prevUrl) throw new ConflictException('a different prUrl is already recorded');
      const url = isVerdict(state) ? null : (prUrl ?? prevUrl);
      await this.repo.recordAction({
        incidentId: null,
        repairId: ticketPrRepairId(key),
        at: this.now(),
        outcome: 'DONE',
        detail: { prState: state, prUrl: url, ...(isVerdict(state) ? { reason } : {}) },
      });
      return { id, prState: state, prUrl: url };
    }

    // Only a live CODE_FIX incident is a queue item: a terminal one (RESOLVED / REPAIRED / OWNER_REJECTED) is never
    // touched, so a late report cannot move it back.
    const inc = (await this.repo.codeFixQueue()).find((i) => i.id === id && i.status === 'CODE_FIX' && !i.closedAt);
    if (!inc) throw new NotFoundException();
    // A merge is final: GitHub may later report the PR as closed, and no verdict undoes a merge.
    if (inc.prState === 'MERGED') return { id, prState: 'MERGED', prUrl: inc.prUrl, status: inc.status, ignored: true };
    if (!isVerdict(state) && prUrl && inc.prUrl && prUrl !== inc.prUrl) throw new ConflictException('a different prUrl is already recorded');

    if (isVerdict(state)) {
      // REVIEW_REJECTED → the owner decides; CAUSE_UNPROVEN → the loop re-diagnoses (diagnosis_status reset). Either
      // way the PR is cleared, so a fix attempt after re-diagnosis may open a new PR.
      const data =
        state === 'REVIEW_REJECTED'
          ? { status: 'OWNER_ACTION' as const, prUrl: null, prState: null, ownerNote: reason }
          : { status: 'DIAGNOSING' as const, diagnosisStatus: null, prUrl: null, prState: null, ownerNote: reason };
      if ((await this.updateIfCodeFix(id, data)) === 0) throw new ConflictException('incident is no longer CODE_FIX');
      return { id, prState: state, prUrl: null, status: data.status };
    }

    const url = prUrl ?? inc.prUrl ?? null;
    const out = await this.repo.setPrState(id, state, url);
    // CLOSED unmerged → the owner rejected the fix. MERGED → stays CODE_FIX; the loop resolves it after green probes.
    if (state === 'CLOSED') {
      const n = await this.updateIfCodeFix(id, { status: 'OWNER_REJECTED', closedAt: this.now() });
      return { id, prState: state, prUrl: url, status: n > 0 ? 'OWNER_REJECTED' : out.status };
    }
    return { id, prState: state, prUrl: url, status: out.status };
  }

  /**
   * Conditional status move: applies only while the incident is still CODE_FIX, so a pass that resolved it in
   * between is never overwritten. Returns rows changed. (Untyped delegate, like OpsRepository: the client may predate
   * the ops models.)
   */
  private async updateIfCodeFix(id: string, data: Record<string, unknown>): Promise<number> {
    const r = await (this.prisma as unknown as { opsIncident: any }).opsIncident.updateMany({ where: { id, status: 'CODE_FIX' }, data });
    return Number(r?.count ?? 0);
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

  private async ticketPr(key: string): Promise<TicketPr> {
    const a = await this.repo.lastAction(ticketPrRepairId(key));
    const d = (a?.detail ?? {}) as { prState?: unknown; prUrl?: unknown };
    return {
      ...(REPORTED_STATES.includes(d.prState as ReportedState) ? { prState: d.prState as ReportedState } : {}),
      ...(typeof d.prUrl === 'string' && d.prUrl ? { prUrl: d.prUrl } : {}),
      ...(a?.at ? { at: a.at } : {}),
    };
  }

  private incidentItem(i: OpsIncident): CodeFixQueueItem {
    const c = this.contracts?.find((x) => x.id === i.contractId);
    const d = i.diagnosis as (OpsIncident['diagnosis'] & { logLines?: unknown }) | null;
    return {
      id: i.id,
      contractId: i.contractId,
      severity: i.severity,
      purpose: redactForWorker(c?.purpose ?? ''),
      files: uniq([...(i.codeFix?.files ?? []), ...(d?.codeFix?.files ?? []), ...(c?.files ?? [])]).map((f) => redactForWorker(f, LINE_MAX)),
      numbers: redactNumbers(i.numbers),
      diagnosis: d
        ? {
            cause: redactForWorker(d.cause),
            confidence: d.confidence,
            action: d.action,
            ...(d.codeFix ? { codeFix: { summary: redactForWorker(d.codeFix.summary), files: strings(d.codeFix.files).map((f) => redactForWorker(f, LINE_MAX)) } } : {}),
            ...(d.reason ? { reason: redactForWorker(d.reason) } : {}),
          }
        : null,
      evidence: strings(d?.evidence).slice(0, EVIDENCE_MAX).map((e) => redactForWorker(e)),
      logLines: strings(d?.logLines).slice(-LOG_LINES_MAX).map((l) => redactForWorker(l, LINE_MAX)),
      ...(i.prUrl ? { prUrl: i.prUrl } : {}),
      ...(i.prState ? { prState: i.prState } : {}),
    };
  }

  private ticketItem(t: FixTicketRecord, pr: TicketPr): CodeFixQueueItem {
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
      purpose: redactForWorker(t.title),
      files: uniq(t.files ?? []).map((f) => redactForWorker(f, LINE_MAX)),
      numbers: redactNumbers({
        occurrences: t.occurrences,
        costRupees: t.costRupees,
        firstSeen: new Date(t.firstSeen).toISOString(),
        lastSeen: new Date(t.lastSeen).toISOString(),
      }),
      diagnosis: {
        cause: redactForWorker(typeof ev.cause === 'string' ? ev.cause : t.title),
        ticketCause: redactForWorker(t.cause),
        proposedChange: redactForWorker(t.proposedChange),
        testDescription: redactForWorker(t.testDescription),
      },
      evidence,
      logLines: [],
      ticketKey: t.key,
      ...(pr.prUrl ? { prUrl: pr.prUrl } : {}),
      ...(pr.prState && !isVerdict(pr.prState) ? { prState: pr.prState } : {}),
    };
  }
}
