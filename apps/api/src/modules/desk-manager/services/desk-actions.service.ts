import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { contractValueFactor } from '@td/shared';
import { engineContract } from '../../entry-engine/domain/engine-contract';
import { EntryEnginePaperService } from '../../entry-engine/entry-engine-paper.service';
import { AUTHORITY_STATE, TRADE_BRIEFS, type AuthorityStatePort, type TradeBriefsPort } from '../../exit-authority/exit-authority.tokens';
import { segmentFor } from '../../signal-trader/domain/contract-resolver';
import { slEnforceability } from '../../signal-trader/domain/execution';
import { marginPosition, parseMarginResponse, type BrokerMargin } from '../../signal-trader/domain/funds';
import { planEntry } from '../../signal-trader/domain/gate';
import type { SignalTraderConfig } from '../../signal-trader/domain/signal-trader.config';
import type { SignalView } from '../../signal-trader/domain/signal.types';
import { preSendChecks } from '../../signal-trader/services/pre-send-checks';
import { SignalExecutorService } from '../../signal-trader/services/signal-executor.service';
import { SIGNAL_FUNDS, SIGNAL_QUOTES, SIGNAL_TRADER_CONFIG, type FundsLike, type QuotesLike } from '../../signal-trader/services/signal-trader.service';
import { PLAN_DESK, type PlanDeskPort } from '../../trade-plans/trade-plans.tokens';
import { DESK_MANAGER_CONFIG, type DeskManagerConfig } from '../desk-manager.config';
import { authorityLive } from '../domain/authority';
import {
  DESK_NEWS,
  DESK_PAPER_MODE,
  DESK_PAPER_TAG,
  NEWS_LEAD_MAX_ENTRIES_DEFAULT,
  NEWS_LEAD_SOURCE,
  NEWS_LEAD_STRATEGY,
  NEWS_LEAD_TAG,
  NEWS_PAPER_MODE,
  newsThreadTag,
  type ActionContext,
  type ActionResult,
  type DeskActionsPort,
  type DeskMode,
  type DeskNewsPort,
  type DeskPacket,
  type ManagerDecision,
} from '../domain/desk.types';
import { flowVerdict } from '../domain/entry-flow';
import { normaliseUnderlyingKey } from '../domain/packet-blocks';
import { ceilingFor, estimatePremiumLoss, estimateSpread, pickContractSpec, premiumStop } from '../domain/premium-risk';
import { signalRefusal, signalsOnlyOn } from '../domain/signal-basis';
import { DeskActionsRepository, type PendingEntryRow } from '../repositories/desk-actions.repository';
import {
  DESK_ACTIONS_ENV,
  DESK_ENTRY_FLOW,
  DESK_EXIT_ACTIONS,
  DESK_MARKET,
  DESK_OPEN_GUARD,
  DESK_OPTION_DELTA,
  DESK_RUNNER_HEALTH,
  type DeskEntryFlow,
  type DeskExitActionsPort,
  type DeskGuardPort,
  type DeskMarket,
  type DeskOptionDelta,
  type DeskRef,
  type DeskRunnerHealth,
} from './desk-actions.ports';

export type OpenDecision = Extract<ManagerDecision, { action: 'OPEN' }>;

/** The paper brand of a manager OPEN in shadow mode. */
export const DESK_MANAGER_STRATEGY = 'DESK_MANAGER';
export const DESK_MANAGER_SOURCE = 'desk-manager';
export const DESK_MANAGER_TAG = 'desk-manager';
export const deskDecisionTag = (decisionId: string) => `desk-decision:${decisionId}`;

export { NEWS_LEAD_SOURCE, NEWS_LEAD_STRATEGY, NEWS_LEAD_TAG, NEWS_PAPER_MODE, newsThreadTag } from '../domain/desk.types';

/** A news lead an OPEN acts on (read from the run's packet; carried on a pending entry's decision). */
export interface NewsLeadRef {
  ref: string;
  threadId: string;
  viewId: string;
  kind: string;
  acts: 'paper' | 'live';
}

export type NewsLeadRead = { lead: NewsLeadRef } | { refusal: string } | { ignored: string } | null;

/** The side a news direction trades: UP → BUY_CE / BUY_FUT, DOWN → BUY_PE. */
function sideMatches(side: OpenDecision['side'], direction: unknown): boolean {
  if (direction === 'UP') return side === 'BUY_CE' || side === 'BUY_FUT';
  if (direction === 'DOWN') return side === 'BUY_PE';
  return false;
}

/**
 * The news lead an OPEN names (proposalRef `news:…`), checked against the run's packet. null = not a news lead.
 *  - not in the packet → refusal;
 *  - underlying (normalised, minis as their parent) or side not the lead's underlying / direction → ignored: the OPEN
 *    is not a news-lead OPEN and routes on the desk mode (the caller logs it);
 *  - kind context (acts `context`) → refusal: never OPEN on news alone unless the kind is live;
 *  - paper → the NEWS_LEAD paper ledger; live → the normal path.
 */
export function newsLeadOf(d: Pick<OpenDecision, 'proposalRef' | 'underlying' | 'side'>, packet: DeskPacket): NewsLeadRead {
  const ref = typeof d.proposalRef === 'string' ? d.proposalRef.trim() : '';
  if (!ref.startsWith('news:')) return null;
  const p = packet.proposals.status === 'present' ? (packet.proposals.value ?? []).find((x) => x.ref === ref && x.kind === 'news') : undefined;
  if (!p) return { refusal: `news lead ${ref} is not in this packet` };
  const leadU = normaliseUnderlyingKey(p.underlying) ?? up(p.underlying);
  const openU = normaliseUnderlyingKey(d.underlying) ?? up(d.underlying);
  if (leadU !== openU || !sideMatches(d.side, p.detail?.direction)) {
    return { ignored: `news lead ${ref} is ${String(p.detail?.direction ?? '?')} ${leadU}; the OPEN is ${d.side} ${openU} — not a news-lead OPEN, routed on the desk mode` };
  }
  const acts = p.detail?.acts;
  const kind = String(p.detail?.kind ?? 'unknown');
  if (acts !== 'paper' && acts !== 'live') return { refusal: `news lead ${ref}: kind ${kind} is ${String(acts ?? 'context')} — never OPEN on news alone unless the kind is live` };
  return { lead: { ref, threadId: String(p.detail?.threadId ?? ''), viewId: String(p.detail?.viewId ?? ''), kind, acts } };
}

/** The mode an OPEN on this lead runs in: a paper kind always takes the paper path (never live money). */
function leadMode(mode: DeskMode, lead: NewsLeadRef | null | undefined): DeskMode {
  if (!lead || mode === 'off') return mode;
  return lead.acts === 'paper' ? 'shadow' : mode;
}

function isNewsLead(x: unknown): x is NewsLeadRef {
  const l = x as NewsLeadRef | null;
  return !!l && typeof l === 'object' && typeof l.threadId === 'string' && typeof l.viewId === 'string' && (l.acts === 'paper' || l.acts === 'live');
}

/**
 * Threads a live OPEN cites (reason / evidence names a thread id, view id or news ref from the packet) whose kind may
 * not trade live now. Flag only: logged and stored on the decision (newsCitedNotLive); it never blocks.
 */
export function newsCitedNotLive(d: Pick<OpenDecision, 'reason' | 'evidence' | 'proposalRef'>, packet: DeskPacket): string[] {
  const text = [d.reason, d.proposalRef ?? '', ...(Array.isArray(d.evidence) ? d.evidence : [])].join(' ');
  const out = new Set<string>();
  const check = (ids: unknown[], threadId: unknown, acts: unknown) => {
    if (acts === 'live') return;
    if (ids.some((id) => typeof id === 'string' && id.length >= 4 && text.includes(id))) out.add(String(threadId));
  };
  for (const p of packet.proposals.status === 'present' ? (packet.proposals.value ?? []) : []) {
    if (p.kind === 'news') check([p.ref, p.detail?.threadId, p.detail?.viewId], p.detail?.threadId, p.detail?.acts);
  }
  for (const v of packet.news?.status === 'present' ? (packet.news.value?.views ?? []) : []) check([v.threadId], v.threadId, v.acts ?? 'context');
  return [...out];
}

/** What a FILLED pending-entry row carries until its stop is armed (the pending-entry pass arms it). */
export interface EntryStopState {
  underlying: number;
  state: 'WAITING' | 'ARMED' | 'NO_FILL' | 'FAILED';
  detail?: string;
  ref?: string;
}

type Store = Pick<DeskActionsRepository, 'entriesToday' | 'busyUnderlyings' | 'insertPending' | 'move'>;
type Placer = Pick<SignalExecutorService, 'place'>;
type PaperOpener = Pick<EntryEnginePaperService, 'open'>;
type Env = Record<string, string | undefined>;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const up = (v: unknown) => String(v ?? '').trim().toUpperCase();
const keyOf = (r: Pick<DeskRef, 'exchange' | 'token'>) => `${r.exchange.toUpperCase()}:${r.token}`;
const istMinutes = (at: Date) => Math.floor((at.getTime() / 60_000 + 330) % 1440);
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const kindOf = (side: OpenDecision['side']): 'CE' | 'PE' | 'FUT' => (side === 'BUY_CE' ? 'CE' : side === 'BUY_PE' ? 'PE' : 'FUT');

/** The packet a pending-entry pass acts with (no manager run is in progress): every block unavailable. */
export function watchPacket(now: Date, mode: DeskMode): DeskPacket {
  const none = { status: 'unavailable' as const, reason: 'pending-entry watch: no manager packet', source: 'pending-entry-watch' };
  return { at: now.toISOString(), mode, day: none, pnl: none, guard: none, positions: none, recentExits: none, proposals: none, instruments: none, health: none, memory: none };
}

/** AI_AUTO_EXIT_HOLD as the sentinel-executor parses it (symbols / tracker ids, upper-case). */
function holdList(env: Env): string[] {
  return String(env.AI_AUTO_EXIT_HOLD ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

/**
 * The hold-list entry that bars NEW entries on this underlying: only the bare underlying name ("NIFTY"), the
 * owner's explicit "do not trade it". A held CONTRACT protects that one position; while it is open the
 * one-position-per-underlying rule (busyUnderlyings) already refuses the OPEN, and once it is closed or expired it
 * must not bar the underlying forever (2026-11-27: NIFTY09NOV2624300CE, expired 18 days earlier, refused every
 * manager NIFTY open).
 */
function holdNames(hold: readonly string[], underlying: string): string | null {
  const u = up(underlying);
  for (const h of hold) if (h === u) return h;
  return null;
}

/**
 * THE MANAGER'S ACTIONS (desk spec §5.4; plan Task 5). OPEN is decided here end to end; EXIT / BOOK / TIGHTEN go
 * to the exit actions (Task 7); PAUSE / RESUME to the desk guard (live) or are only recorded (shadow).
 *
 * OPEN, in order: refusal checks (mode, health, owner, guard, HOLD list, venue window, day cap, one position per
 * underlying from ANY source) → the contract from the strike / expiry policy → the 1-lot premium loss at the
 * underlying stop against the class ceiling (above it = refused, never shrunk) → the premium stop → planEntry.
 * NOW acts at once; ZONE / BREAKOUT become a PENDING row the pending-entry watch fires (re-running every check).
 * live: SL enforceability + the shared pre-send checks (no mini swap) → SignalExecutorService.place with source
 * 'manager'; any refusal is recorded, never paper-traded. shadow: the entry engine's paper path, brand DESK_MANAGER.
 * The stop on the underlying is armed after the fill by the pending-entry pass (DeskExitActions.tighten).
 */
@Injectable()
export class DeskActionsService implements DeskActionsPort {
  private readonly logger = new Logger(DeskActionsService.name);
  private readonly env: Env;

  constructor(
    @Inject(DESK_MANAGER_CONFIG) private readonly cfg: DeskManagerConfig,
    @Inject(SIGNAL_TRADER_CONFIG) private readonly traderCfg: SignalTraderConfig,
    @Inject(DeskActionsRepository) private readonly store: Store,
    @Inject(DESK_MARKET) private readonly market: DeskMarket,
    @Inject(SignalExecutorService) private readonly executor: Placer,
    @Inject(EntryEnginePaperService) private readonly paper: PaperOpener,
    @Inject(SIGNAL_QUOTES) private readonly quotes: QuotesLike,
    @Optional() @Inject(SIGNAL_FUNDS) private readonly funds?: FundsLike,
    @Optional() @Inject(DESK_OPEN_GUARD) private readonly guard?: DeskGuardPort,
    @Optional() @Inject(DESK_EXIT_ACTIONS) private readonly exits?: DeskExitActionsPort,
    @Optional() @Inject(DESK_OPTION_DELTA) private readonly deltas?: DeskOptionDelta,
    // Typed as the class (not a Pick) so Nest's emitted metadata resolves it.
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() @Inject(DESK_ACTIONS_ENV) env?: Env,
    // Trade agent exit authority (Task 7 wires): the BRIEF action writes through TRADE_BRIEFS when live.
    @Optional() @Inject(TRADE_BRIEFS) private readonly briefs?: Pick<TradeBriefsPort, 'write'> | null,
    @Optional() @Inject(AUTHORITY_STATE) private readonly authority?: AuthorityStatePort | null,
    // News engine: re-reads a news lead's kind state at act / fire time (I3). Absent ⇒ a news-lead OPEN is refused.
    @Optional() @Inject(DESK_NEWS) private readonly news?: Pick<DeskNewsPort, 'actsNow'> | null,
    // M1 Task 15 (Task 27 wires): DISPATCH_PLAN goes through it; plan-owned trackers are read-only to EXIT/BOOK/TIGHTEN.
    // Absent or disabled ⇒ DISPATCH_PLAN refused and every other action exactly as before.
    @Optional() @Inject(PLAN_DESK) private readonly planDesk?: Pick<PlanDeskPort, 'enabled' | 'dispatch' | 'ownsTracker'> | null,
    // 12-10 replay (domain/entry-flow): volume + option-OI flow, read before a live OPEN is sent. Absent ⇒ no flow gate.
    @Optional() @Inject(DESK_ENTRY_FLOW) private readonly flow?: DeskEntryFlow | null,
  ) {
    this.env = env ?? process.env;
  }

  async execute(d: ManagerDecision, ctx: ActionContext): Promise<ActionResult> {
    const mode = ctx.cfg.mode;
    try {
      switch (d.action) {
        case 'OPEN':
          return await this.open(d, ctx);
        case 'EXIT':
        case 'BOOK': {
          if (mode === 'off') return refused('mode off');
          if (!this.exits) return failed('exit actions not wired');
          const owned = await this.planOwns(d.trackerId, ctx);
          if (owned) return owned;
          return await this.exits.exit(d.trackerId, d.action, d.reason, ctx);
        }
        case 'TIGHTEN': {
          if (mode === 'off') return refused('mode off');
          if (!this.exits) return failed('exit actions not wired');
          const owned = await this.planOwns(d.trackerId, ctx);
          if (owned) return owned;
          return await this.exits.tighten(d.trackerId, d.underlyingStop, d.reason, ctx);
        }
        case 'DISPATCH_PLAN':
          return await this.dispatchPlan(d, ctx);
        case 'PAUSE_ENTRIES':
        case 'RESUME':
          return await this.pauseOrResume(d, ctx);
        case 'BRIEF':
          return await this.brief(d, ctx);
        default:
          return { status: 'RECORDED', detail: `${d.action} recorded` };
      }
    } catch (err) {
      this.logger.warn(`[desk-manager] ${d.action} (decision ${ctx.decisionId}) failed: ${errText(err)}`);
      return failed(errText(err).slice(0, 300));
    }
  }

  /**
   * M1 Task 15: the Supreme sets up (or re-sets) a trade plan. Desk mode off → refused; no PLAN_DESK or plans
   * disabled (TRADE_PLANS off) → refused; else the plan desk dispatches it for the owner. `ref` = the plan id.
   */
  private async dispatchPlan(d: Extract<ManagerDecision, { action: 'DISPATCH_PLAN' }>, ctx: ActionContext): Promise<ActionResult> {
    if (ctx.cfg.mode === 'off') return refused('mode off');
    if (!this.planDesk || !this.planDesk.enabled()) return refused('plans not wired');
    const owner = ctx.cfg.ownerUserId;
    if (!owner) return refused('no owner (HUB_OWNER_USER_ID)');
    // The plan's input is the decision minus the desk's own fields (action, evidence); reason stays.
    const { action, evidence, ...input } = d;
    void action;
    void evidence;
    const r = await this.planDesk.dispatch(input, { userId: owner, runId: ctx.runId, decisionId: ctx.decisionId, now: ctx.now });
    return { status: r.status, detail: r.detail, ...(r.planId ? { ref: r.planId } : {}) };
  }

  /**
   * M1 Task 15, one decider per trade: a tracker a plan owns (TRADE_PLANS=on, live plan) is read-only to the desk's
   * EXIT / BOOK / TIGHTEN / BRIEF — the plan decides its exits. The hard-loss backstop and the kill switch are not desk actions
   * and stay above everyone. Plans disabled → no ownership read at all (no I/O). A failed ownership read keeps the
   * legacy protective path (fail open on exits, as target-watch does).
   */
  private async planOwns(trackerId: string, ctx: ActionContext): Promise<ActionResult | null> {
    if (!this.planDesk) return null;
    let owned: boolean;
    try {
      // enabled() inside the try too: a throwing flag read is "not owned" — the protective exit goes ahead.
      if (!this.planDesk.enabled()) return null;
      owned = (await this.planDesk.ownsTracker(trackerId)) === true;
    } catch (err) {
      this.logger.warn(`[desk-manager] plan ownership read for ${trackerId} failed (${errText(err)}): desk action goes ahead`);
      return null;
    }
    if (!owned) return null;
    const plans = ctx.packet?.plans?.status === 'present' && Array.isArray(ctx.packet.plans.value?.plans) ? ctx.packet.plans.value.plans : [];
    const planId = plans.find((p) => p.trackerId === trackerId)?.id ?? '?';
    return refused(`PLAN_OWNS: plan ${planId} owns this trade`);
  }

  private async pauseOrResume(d: Extract<ManagerDecision, { action: 'PAUSE_ENTRIES' | 'RESUME' }>, ctx: ActionContext): Promise<ActionResult> {
    const mode = ctx.cfg.mode;
    if (mode === 'off') return refused('mode off');
    const what = d.action === 'PAUSE_ENTRIES' ? `pause ${d.scope} for ${d.minutes} min` : 'resume entries';
    if (mode !== 'live') return { status: 'RECORDED', detail: `shadow: ${what} recorded only` };
    const owner = ctx.cfg.ownerUserId;
    if (!owner) return refused('no owner (HUB_OWNER_USER_ID)');
    if (!this.guard) return failed('desk guard not wired');
    if (d.action === 'PAUSE_ENTRIES') await this.guard.pause(owner, d.scope, d.minutes, ctx.now);
    else await this.guard.resume(owner, ctx.now);
    return { status: 'DONE', detail: what };
  }

  /** Trade agent exit authority: the supreme's trade brief for one position (validated against the packet). */
  private async brief(d: Extract<ManagerDecision, { action: 'BRIEF' }>, ctx: ActionContext): Promise<ActionResult> {
    if (ctx.cfg.mode === 'off') return refused('mode off');
    if (!authorityLive(this.authority)) return refused('trade agent authority is off: briefs are not used');
    // One decider per trade: a plan-owned tracker's brief is the plan's, refused like TIGHTEN (no I/O with plans off).
    const owned = await this.planOwns(d.trackerId, ctx);
    if (owned) return owned;
    if (ctx.cfg.mode !== 'live') return { status: 'RECORDED', detail: `shadow: brief for ${d.trackerId} recorded only` };
    if (!this.briefs) return failed('trade briefs not wired');
    const owner = ctx.cfg.ownerUserId;
    if (!owner) return refused('no owner (HUB_OWNER_USER_ID)');
    await this.briefs.write(d.trackerId, owner, d.text.trim(), 'MANAGER');
    return { status: 'DONE', detail: `brief written for ${d.trackerId} (${d.text.trim().length} chars)` };
  }

  // ---- OPEN ----------------------------------------------------------------------------------------------------

  private async open(d: OpenDecision, ctx: ActionContext): Promise<ActionResult> {
    // A news lead (news engine): context kinds are refused, paper kinds take the paper path (NEWS_LEAD brand).
    const leadRead = newsLeadOf(d, ctx.packet);
    if (leadRead && 'refusal' in leadRead) return refused(leadRead.refusal);
    if (leadRead && 'ignored' in leadRead) this.logger.warn(`[desk-manager] OPEN (decision ${ctx.decisionId}): ${leadRead.ignored}`);
    const lead = leadRead && 'lead' in leadRead ? leadRead.lead : null;
    if (lead) {
      const stale = await this.leadNow(lead, ctx.decisionId);
      if (stale) return refused(stale);
    }
    // Owner 2026-12-24: no entry without a real signal. A news lead has its own rule above (graded kinds only).
    const noSignal = !lead && signalsOnlyOn(this.env) ? signalRefusal(d, ctx.packet) : null;
    if (noSignal) return refused(noSignal);
    const deskPaper = !lead && this.breakoutToPaper(d, leadMode(ctx.cfg.mode, lead));
    const mode: DeskMode = deskPaper ? 'shadow' : leadMode(ctx.cfg.mode, lead);
    const refusal = await this.openRefusal(d, mode, ctx.cfg, ctx.now, undefined, lead, deskPaper);
    if (refusal) return refused(refusal);
    const shape = entryShapeProblem(d);
    if (shape) return refused(shape);
    const owner = ctx.cfg.ownerUserId as string;
    // I4: a live OPEN that cites a news thread whose kind is not live is flagged (logged + on the decision), never blocked.
    const cited = mode === 'live' ? newsCitedNotLive(d, ctx.packet) : [];
    if (cited.length > 0) this.logger.warn(`[desk-manager] live OPEN (decision ${ctx.decisionId}) cites news thread(s) ${cited.join(', ')} whose kind is not live`);
    // News engine Task 6: a live news-lead OPEN is tagged on the persisted decision so the grader can find its
    // real-money P&L (desk_manager_pending_entries.decision → order_row_id → signal_orders.tracker_id → trade_trackers).
    const liveTags = lead && lead.acts === 'live' && mode === 'live' ? { tags: ['news-lead-live', newsThreadTag(lead.threadId)] } : {};
    const decision = { ...d, runId: ctx.runId, ...(lead ? { newsLead: lead } : {}), ...(cited.length > 0 ? { newsCitedNotLive: cited } : {}), ...liveTags };
    const rowMode = deskPaper ? DESK_PAPER_MODE : lead?.acts === 'paper' && mode !== 'off' ? NEWS_PAPER_MODE : mode;

    if (d.entry.type !== 'NOW') {
      const validUntil = new Date(ctx.now.getTime() + d.entry.validMin * 60_000);
      const id = await this.store.insertPending({ decisionId: ctx.decisionId, userId: owner, underlying: d.underlying, mode: rowMode, decision, validUntil, status: 'PENDING' });
      if (!id) return refused('this decision already has an entry');
      return { status: 'PENDING', detail: `${describeEntry(d)} — watched until ${validUntil.toISOString()}${deskPaper ? ` — ${paperWhy(d)}` : ''}`, ref: id };
    }

    const id = await this.store.insertPending({ decisionId: ctx.decisionId, userId: owner, underlying: d.underlying, mode: rowMode, decision, validUntil: ctx.now, status: 'FILLED', result: { stage: 'acting' } });
    if (!id) return refused('this decision already has an entry');
    return this.actAndSettle(id, d, ctx.decisionId, mode, ctx.cfg, ctx.now, lead, deskPaper);
  }

  /**
   * DESK_ENTRIES_PAPER=on sends every live-desk OPEN to paper (2026-12-24: 99 replayed ideas made about 0 R before costs);
   * DESK_BREAKOUT_PAPER=on sends a live-desk BREAKOUT to paper (12-10 replay: breakouts −9.1R, zone pullbacks +3.5R).
   * Default OFF: the owner kept breakouts live (12-10); the flow gate below still checks every live entry.
   */
  private breakoutToPaper(d: OpenDecision, mode: DeskMode): boolean {
    const on = (k: string) => String(this.env[k] ?? '').trim().toLowerCase() === 'on';
    return mode === 'live' && (on('DESK_ENTRIES_PAPER') || (d.entry?.type === 'BREAKOUT' && on('DESK_BREAKOUT_PAPER')));
  }

  /** The flow gate's refusal for a live OPEN (null = sent). Off / not wired / no answer in 4 s ⇒ null (never blocks on missing data). */
  private async flowRefusal(d: OpenDecision, now: Date): Promise<string | null> {
    if (!this.flow || String(this.env.DESK_FLOW_GATE ?? '').trim().toLowerCase() === 'off') return null;
    let timer: NodeJS.Timeout | undefined;
    const read = await Promise.race([
      this.flow.flowRead(up(d.underlying), now).catch(() => null),
      new Promise<null>((r) => (timer = setTimeout(() => r(null), FLOW_READ_MS))),
    ]).finally(() => clearTimeout(timer));
    if (!read) {
      this.logger.warn(`[desk-manager] flow read for ${d.underlying} unavailable — live OPEN not gated`);
      return null;
    }
    const v = flowVerdict(d.side, read);
    this.logger.log(`[desk-manager] ${d.underlying} ${d.side}: ${v.detail}`);
    return v.block ? v.detail : null;
  }

  /**
   * A PENDING row whose condition was met and that the caller has CLAIMED (PENDING → FILLED): re-run every OPEN
   * refusal check (this row excluded), then act. The row ends FILLED (acted), REFUSED or FAILED.
   */
  async fire(row: PendingEntryRow, now: Date): Promise<ActionResult> {
    const d = row.decision as OpenDecision & { newsLead?: unknown };
    const lead = isNewsLead(d.newsLead) ? d.newsLead : null;
    const deskPaper = row.mode === DESK_PAPER_MODE;
    const mode: DeskMode = deskPaper ? (this.cfg.mode === 'off' ? 'off' : 'shadow') : leadMode(this.cfg.mode, lead);
    // Fail closed: a paper-news row whose lead does not resolve, or a malformed lead, is never fired on the desk mode.
    const broken =
      (d.newsLead !== undefined && d.newsLead !== null && !lead) || (row.mode === NEWS_PAPER_MODE && lead?.acts !== 'paper')
        ? `news lead on entry ${row.id} is missing or malformed — refused, never fired on the desk mode`
        : null;
    if (broken) this.logger.warn(`[desk-manager] pending entry ${row.id} (decision ${row.decisionId}): ${broken}`);
    // I3: the kind's state and NEWS_ENGINE mode are re-read at fire time; a lead no longer allowed is refused.
    const refusal = broken ?? (lead ? await this.leadNow(lead, row.decisionId) : null) ?? (await this.openRefusal(d, mode, this.cfg, now, row.decisionId, lead, deskPaper));
    if (refusal) {
      const r = refused(`at fire time: ${refusal}`);
      await this.store.move(row.id, 'FILLED', 'REFUSED', { result: r });
      return r;
    }
    return this.actAndSettle(row.id, d, row.decisionId, mode, this.cfg, now, lead, deskPaper);
  }

  /**
   * Every OPEN refusal check (the plan's list), null = none applies. `excludeDecisionId`: a pending entry being
   * fired does not count against itself (day cap, one per underlying).
   */
  async openRefusal(d: OpenDecision, mode: DeskMode, cfg: DeskManagerConfig, now: Date, excludeDecisionId?: string, lead: NewsLeadRef | null = null, deskPaper = false): Promise<string | null> {
    // A paper news lead: its own day cap and one-per-underlying (never the live caps), and the desk kill / daily-loss stop.
    const newsPaper = lead?.acts === 'paper';
    if (mode === 'off') return 'mode off';
    if (this.opensBlocked()) return 'manager health: opens blocked (no completed run recently)';
    const owner = cfg.ownerUserId;
    if (!owner) return 'no owner (HUB_OWNER_USER_ID)';
    const u = up(d.underlying);
    if (!u) return 'no underlying';
    if (mode === 'shadow' && d.side === 'BUY_FUT') return 'shadow: the paper path trades options only (BUY_FUT refused)';
    const held = holdNames(holdList(this.env), u);
    if (held) return `${u} is on the owner's hold list (AI_AUTO_EXIT_HOLD ${held})`;

    const exchange = segmentFor({ underlying: u, instrumentKind: kindOf(d.side) });
    if (!this.market.isOpen(exchange, now)) return `${exchange} is closed`;
    const toClose = this.market.minutesToClose(exchange, now);
    if (toClose === null) return `${exchange} close time unknown`;
    if (toClose <= cfg.noEntryLastMin) return `${toClose} min to the ${exchange} close — no entries in the last ${cfg.noEntryLastMin} min`;
    if (exchange === 'NFO' || exchange === 'BFO') {
      const at = istMinutes(now);
      if (at < this.traderCfg.liveFromIstMin) return `${hhmm(at)} IST is before SIGNAL_LIVE_FROM_IST ${hhmm(this.traderCfg.liveFromIstMin)}`;
    }

    if (mode === 'live' || newsPaper || deskPaper) {
      if (!this.guard) return newsPaper ? 'desk guard not wired (paper news leads respect the kill / daily-loss stop)' : 'desk guard not wired';
      const g = await this.guard.check(owner, 'manager', u, now);
      if (g.blocked) return `desk guard: ${g.reasons.join('; ') || 'blocked'}`;
    }
    const scope = newsPaper ? 'news-paper' : deskPaper ? 'desk-paper' : 'desk';
    const n = await this.store.entriesToday(owner, now, excludeDecisionId, scope);
    if (newsPaper) {
      const cap = this.newsLeadCap();
      if (n >= cap) return `${n} paper news-lead entries today ≥ NEWS_LEAD_MAX_ENTRIES ${cap}`;
    } else if (n >= cfg.maxEntries) return `${n} ${deskPaper ? 'paper breakout' : 'manager'} entries today ≥ DESK_MANAGER_MAX_ENTRIES ${cfg.maxEntries}`;
    const busy = await this.store.busyUnderlyings(owner, now, excludeDecisionId, scope);
    // A mini and its parent are one underlying (CRUDEOILM / CRUDEOIL): either side's open position counts.
    const family = normaliseUnderlyingKey(u) ?? u;
    for (const [k, what] of busy) if (k === u || normaliseUnderlyingKey(k) === family) return `${u} already has ${what}`;
    return null;
  }

  /** NEWS_LEAD_MAX_ENTRIES (paper news-lead entries per IST day); default 3, a bad value = the default. */
  private newsLeadCap(): number {
    const raw = String(this.env.NEWS_LEAD_MAX_ENTRIES ?? '').trim();
    const v = Number(raw);
    return raw !== '' && Number.isInteger(v) && v >= 0 ? v : NEWS_LEAD_MAX_ENTRIES_DEFAULT;
  }

  /**
   * I3: what the lead's kind may do NOW (NEWS_ENGINE mode × the current kind state), re-read through the news port.
   * null = still allowed. A live lead that is no longer live, or a paper lead now context, is refused (and logged).
   */
  private async leadNow(lead: NewsLeadRef, decisionId: string): Promise<string | null> {
    let why: string | null = null;
    if (!this.news) why = `news lead ${lead.ref}: the news engine is not wired — its kind state cannot be re-read`;
    else {
      try {
        const now = await this.news.actsNow(lead.viewId);
        if (lead.acts === 'live' && now !== 'live') why = `news lead ${lead.ref}: kind ${lead.kind} is no longer live (now ${now})`;
        else if (lead.acts === 'paper' && now === 'context') why = `news lead ${lead.ref}: kind ${lead.kind} is no longer paper (now context)`;
      } catch (err) {
        why = `news lead ${lead.ref}: kind state re-read failed (${errText(err).slice(0, 160)})`;
      }
    }
    if (why) this.logger.warn(`[desk-manager] OPEN (decision ${decisionId}) refused: ${why}`);
    return why;
  }

  private opensBlocked(): boolean {
    let h: DeskRunnerHealth | null = null;
    try {
      h = (this.moduleRef?.get(DESK_RUNNER_HEALTH, { strict: false }) as DeskRunnerHealth | undefined) ?? null;
    } catch {
      h = null;
    }
    try {
      return h?.opensBlocked() === true;
    } catch {
      return true;
    }
  }

  /** Act on an OPEN whose row is FILLED (claimed); settle the row from the outcome. Never throws. */
  private async actAndSettle(rowId: string, d: OpenDecision, decisionId: string, mode: DeskMode, cfg: DeskManagerConfig, now: Date, lead: NewsLeadRef | null = null, deskPaper = false): Promise<ActionResult> {
    let out: Acted;
    try {
      out = await this.act(d, decisionId, mode, cfg, now, lead, deskPaper);
    } catch (err) {
      out = { result: failed(`OPEN failed: ${errText(err).slice(0, 300)}`), keepFilled: false };
    }
    try {
      if (out.keepFilled) {
        await this.store.move(rowId, 'FILLED', 'FILLED', { result: { ...out.result, entry: out.entry, stop: out.stop }, orderRowId: out.orderRowId ?? null, tradeId: out.tradeId ?? null });
      } else {
        await this.store.move(rowId, 'FILLED', out.result.status === 'FAILED' ? 'FAILED' : 'REFUSED', { result: { ...out.result, ...(out.entry ? { entry: out.entry } : {}) } });
      }
    } catch (err) {
      this.logger.error(`[desk-manager] entry row ${rowId} not settled (${out.result.status}): ${errText(err)}`);
    }
    return out.result;
  }

  private async act(d: OpenDecision, decisionId: string, mode: DeskMode, cfg: DeskManagerConfig, now: Date, lead: NewsLeadRef | null = null, deskPaper = false): Promise<Acted> {
    const no = (detail: string): Acted => ({ result: refused(detail), keepFilled: false });
    const u = up(d.underlying);
    const kind = kindOf(d.side);
    const owner = cfg.ownerUserId as string;

    const master = await this.market.master().catch(() => null);
    if (!master || master.length === 0) return { result: failed('instrument master unavailable'), keepFilled: false };
    let uref: DeskRef | null;
    try {
      uref = await this.market.underlyingRef(u, now);
    } catch (err) {
      return { result: failed(`underlying line unavailable: ${errText(err)}`), keepFilled: false };
    }
    if (!uref) return no(`no priced line for ${u}`);
    const spot = (await this.market.ltps([uref], now).catch(() => new Map<string, number>())).get(keyOf(uref)) ?? null;
    if (spot === null || !(spot > 0)) return no(`no fresh price for ${u}`);
    const stop = d.stop.underlying;
    const stopOk = d.side === 'BUY_PE' ? stop > spot : stop < spot;
    if (!finite(stop) || !stopOk) return no(`underlying ${spot} already past the stop ${stop}`);

    const spec = pickContractSpec(master, { underlying: u, side: d.side, strikePolicy: d.strikePolicy, expiryPolicy: d.expiryPolicy, spot }, now);
    if (!spec.ok) return no(spec.reason);
    const contract = engineContract(master, { underlying: u, instrumentKind: kind, strike: spec.strike, expiry: spec.expiry }, now);
    if (!contract.ok) return no(contract.reason);
    const c = contract.contract;
    if (holdList(this.env).includes(up(c.tradingsymbol))) return no(`${c.tradingsymbol} is on the owner's hold list`);
    const cref: DeskRef = { exchange: c.exchange, token: c.token, symbol: c.tradingsymbol };
    const premium = (await this.market.ltps([cref], now).catch(() => new Map<string, number>())).get(keyOf(cref)) ?? null;
    if (premium === null || !(premium > 0)) return no(`no fresh price for ${c.tradingsymbol}`);

    const vf = contractValueFactor(c.exchange, c.tradingsymbol);
    const delta = kind === 'FUT' || !this.deltas ? null : await this.deltas.delta({ exchange: c.exchange, token: c.token, tradingsymbol: c.tradingsymbol, underlying: u }, now).catch(() => null);
    const spread = estimateSpread(premium, c.tickSize);
    const loss = estimatePremiumLoss({ side: d.side, strikePolicy: d.strikePolicy, underlyingEntry: spot, underlyingStop: stop, lotQty: c.lotSize, valueFactor: vf, delta, spread });
    const ceiling = ceilingFor(u, c.exchange, c.tradingsymbol, cfg);
    if (!(ceiling > 0)) return no(`${c.tradingsymbol}: no class ceiling — manager OPENs need one`);
    if (loss > ceiling) return no(`estimated 1-lot loss ₹${loss} at the stop ${stop} > the ₹${ceiling} class ceiling (refused, never shrunk)`);
    const sl = premiumStop({ entryPremium: premium, loss, lotQty: c.lotSize, valueFactor: vf, tick: c.tickSize });
    const entry = { contract: c.tradingsymbol, exchange: c.exchange, token: c.token, premium, premiumSl: sl, spot, estLoss: loss, ceiling, delta, spread, valueFactor: vf };

    const expiry = c.expiry ?? spec.expiry;
    const signal: SignalView = {
      id: decisionId,
      channelId: null,
      receivedAt: now,
      underlying: u,
      instrumentKind: kind,
      strike: spec.strike,
      expiry,
      side: 'BUY',
      entryLow: premium,
      entryHigh: premium,
      entryType: 'AT',
      sl,
      targets: [],
      qty: 1,
      confidence: null,
      rawText: `desk-manager ${d.side} ${u} ${spec.strike ?? ''} ${expiry}`.replace(/\s+/g, ' ').trim(),
      horizon: 'INTRADAY',
    };
    const planCfg: SignalTraderConfig = { ...this.traderCfg, mode: mode === 'live' ? 'live' : 'paper', paperLearn: false, maxLots: 1, defaultLots: 1, maxLossPerTrade: ceiling };
    const planned = planEntry({ signal, contract, ltp: premium, engineSl: null, engineSlInfo: null, engineTargets: null }, planCfg, this.env);
    if (!planned.plan) {
      const why = planned.checks.filter((x) => x.required && x.ok !== true).map((x) => `${x.name}: ${x.detail}`);
      return { result: refused(`plan refused (${why.join('; ') || 'no plan'})`), keepFilled: false, entry };
    }
    const plan = planned.plan;
    const stopState: EntryStopState = { underlying: stop, state: 'WAITING' };
    const what = `${d.side} ${c.tradingsymbol} 1 lot @ ${premium} (underlying ${spot}, stop ${stop}, est. loss ₹${loss} ≤ ₹${ceiling}, premium SL ${sl})`;

    if (mode !== 'live') {
      if (kind === 'FUT') return { result: refused('shadow: the paper path trades options only (BUY_FUT refused)'), keepFilled: false, entry };
      const r = await this.paper.open({
        decisionId,
        plan,
        underlying: u,
        kind,
        strike: spec.strike as number,
        expiry,
        why: `${d.reason}. Underlying stop ${stop}, targets ${d.targets.underlying.join(' / ') || '—'}; est. 1-lot loss ₹${loss} (ceiling ₹${ceiling}).`,
        brand:
          lead?.acts === 'paper'
            ? { strategy: NEWS_LEAD_STRATEGY, source: NEWS_LEAD_SOURCE, tags: [NEWS_LEAD_TAG, newsThreadTag(lead.threadId)], label: 'News lead' }
            : { strategy: DESK_MANAGER_STRATEGY, source: DESK_MANAGER_SOURCE, tags: [DESK_MANAGER_TAG, deskDecisionTag(decisionId), ...(deskPaper ? [DESK_PAPER_TAG] : [])], label: deskPaper ? (d.entry?.type === 'BREAKOUT' ? 'Desk manager (breakout, paper)' : 'Desk manager (paper)') : 'Desk manager' },
      });
      if (!r.ok) return { result: failed(`paper open failed: ${r.reason}`), keepFilled: false, entry };
      const label = lead?.acts === 'paper' ? `news-lead paper (${lead.kind}, thread ${lead.threadId})` : deskPaper ? `paper (${paperWhy(d)})` : 'shadow paper';
      return { result: { status: 'DONE', detail: `${label} ${what}`, ref: r.tradeId, ...(lead?.acts === 'paper' || deskPaper ? { refKind: 'trade' as const } : {}) }, keepFilled: true, entry, stop: stopState, tradeId: r.tradeId };
    }

    // ---- live ----
    const flowNo = await this.flowRefusal(d, now);
    if (flowNo) return { result: refused(flowNo), keepFilled: false, entry };
    const enf = slEnforceability(this.env, owner, c.exchange, c.tradingsymbol);
    if (!enf.ok) return { result: refused(`stop not enforceable: ${enf.detail}`), keepFilled: false, entry };
    const pre = await preSendChecks({
      plan,
      signal,
      cfg: this.traderCfg,
      quote: () => this.quotes.ltp(owner, plan.token, plan.exchange),
      margin: (p) => this.brokerMargin(owner, p, enf.qtyUnit),
      available: () => this.readFunds(owner),
      mini: false,
    });
    if (pre.stage === 'price') return { result: refused(`pre_send_price: ${pre.recheck.detail}`), keepFilled: false, entry };
    if (!pre.ok) return { result: refused(`funds: ${pre.funds.detail}`), keepFilled: false, entry };
    const placed = await this.executor.place({
      decisionId,
      ownerUserId: owner,
      plan: pre.plan,
      product: this.traderCfg.product,
      qtyUnit: enf.qtyUnit,
      channel: 'desk-manager',
      signalSummary: `desk manager ${what}`,
      fillWaitSec: this.traderCfg.fillWaitSec,
      source: 'manager',
      underlying: u,
      // No onRejected: a refused live manager OPEN is recorded, never paper-traded.
    });
    switch (placed.kind) {
      case 'PLACED':
        return { result: { status: 'DONE', detail: `live ${what}, order ${placed.brokerOrderId}`, ref: placed.orderRowId }, keepFilled: true, entry, stop: stopState, orderRowId: placed.orderRowId };
      case 'DUPLICATE':
        return { result: refused('this decision already has an order — nothing sent'), keepFilled: false, entry };
      case 'UNCERTAIN':
        // The order MAY exist: keep the row so the stop is armed if a tracker appears.
        return { result: { status: 'FAILED', detail: `UNCERTAIN: ${placed.reason} — the order may exist, check the broker`, ref: placed.orderRowId ?? undefined }, keepFilled: true, entry, stop: stopState, orderRowId: placed.orderRowId };
      case 'FAILED':
        return { result: { status: 'FAILED', detail: `not sent: ${placed.reason}`, ref: placed.orderRowId ?? undefined }, keepFilled: false, entry };
      default:
        return { result: { status: 'REFUSED', detail: `${placed.kind}: ${placed.reason}`, ref: placed.orderRowId ?? undefined }, keepFilled: false, entry };
    }
  }

  private async brokerMargin(owner: string, plan: Parameters<typeof marginPosition>[0], qtyUnit: 'units' | 'lots' | null): Promise<BrokerMargin> {
    if (!this.funds?.margin) return { ok: false, reason: 'margin calculator not wired' };
    try {
      return parseMarginResponse(await this.funds.margin(owner, marginPosition(plan, this.traderCfg.product, qtyUnit)));
    } catch (err) {
      return { ok: false, reason: errText(err).slice(0, 160) };
    }
  }

  private async readFunds(owner: string): Promise<number | null> {
    if (!this.funds) return null;
    try {
      const v = await this.funds.available(owner);
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  }
}

interface Acted {
  result: ActionResult;
  /** true = the row stays FILLED (an order / paper trade exists or may exist) and its stop waits to be armed. */
  keepFilled: boolean;
  entry?: Record<string, unknown>;
  stop?: EntryStopState;
  orderRowId?: string | null;
  tradeId?: string | null;
}

const refused = (detail: string): ActionResult => ({ status: 'REFUSED', detail });
const paperWhy = (d: OpenDecision) =>
  d.entry?.type === 'BREAKOUT'
    ? 'breakout entries run on paper (12-10 replay: breakouts lost, zone pullbacks made money)'
    : 'desk entries run on paper until their record is good (DESK_ENTRIES_PAPER)';
/** The flow read's time box before a live OPEN. */
export const FLOW_READ_MS = 4_000;
const failed = (detail: string): ActionResult => ({ status: 'FAILED', detail });

/** ZONE needs low ≤ high; BREAKOUT a trigger; a waiting entry 1–390 min. null = fine. */
export function entryShapeProblem(d: OpenDecision): string | null {
  const e = d.entry;
  if (e.type === 'ZONE' && !(finite(e.low) && finite(e.high) && e.low <= e.high)) return 'ZONE entry needs low ≤ high';
  if (e.type === 'BREAKOUT' && !(finite(e.triggerAbove) || finite(e.triggerBelow))) return 'BREAKOUT entry needs triggerAbove or triggerBelow';
  if (e.type !== 'NOW' && !(finite(e.validMin) && e.validMin >= 1 && e.validMin <= 390)) return 'a waiting entry needs validMin 1–390';
  return null;
}

/** True when the underlying's price meets a waiting entry. */
export function entryMet(d: OpenDecision, ltp: number): boolean {
  const e = d.entry;
  if (e.type === 'ZONE') return finite(e.low) && finite(e.high) && ltp >= e.low && ltp <= e.high;
  if (e.type === 'BREAKOUT') return (finite(e.triggerAbove) && ltp >= e.triggerAbove) || (finite(e.triggerBelow) && ltp <= e.triggerBelow);
  return true;
}

function describeEntry(d: OpenDecision): string {
  const e = d.entry;
  if (e.type === 'ZONE') return `ZONE ${e.low}–${e.high} on ${d.underlying}`;
  if (e.type === 'BREAKOUT') return `BREAKOUT ${finite(e.triggerAbove) ? `≥ ${e.triggerAbove}` : ''}${finite(e.triggerAbove) && finite(e.triggerBelow) ? ' / ' : ''}${finite(e.triggerBelow) ? `≤ ${e.triggerBelow}` : ''} on ${d.underlying}`;
  return `NOW on ${d.underlying}`;
}
