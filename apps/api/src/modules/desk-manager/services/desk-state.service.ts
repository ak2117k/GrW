import { Inject, Injectable, Optional } from '@nestjs/common';
import { contractValueFactor } from '@td/shared';
import { engineContract } from '../../entry-engine/domain/engine-contract';
import type { ResolvedContract } from '../../signal-trader/domain/contract-resolver';
import { requiredFunds } from '../../signal-trader/domain/funds';
import { parseSignalTraderConfig, type SignalTraderConfig } from '../../signal-trader/domain/signal-trader.config';
import { SIGNAL_FUNDS, SIGNAL_TRADER_CONFIG, type FundsLike } from '../../signal-trader/services/signal-trader.service';
import { isHeld } from '../../sentinel-executor/domain/guards';
import { parseAutoExitConfig } from '../../sentinel-executor/domain/auto-exit.config';
import { AUTHORITY_STATE, TRADE_BRIEFS, type AuthorityStatePort, type TradeBriefsPort } from '../../exit-authority/exit-authority.tokens';
import { minutesToClose } from '../../trade-sentinel/market-sessions';
import { isPaperTracker } from '../../trade-sentinel/paper/paper-tracker';
import type { DeskManagerConfig } from '../desk-manager.config';
import { authorityLive } from '../domain/authority';
import { BRIEF_MAX_CHARS, DESK_NEWS, DESK_OPS, DESK_TRADE_CHART, type DeskNewsBlock, type DeskNewsPort, type DeskOpsPort, type DeskTradeChartPort, type PositionChart } from '../domain/desk.types';
import type { PlanDeskBlock, PlanView } from '../../trade-plans/domain/plan.types';
import { PLAN_DESK, type PlanDeskPort } from '../../trade-plans/trade-plans.tokens';

/** A brief in the packet is cut to this (up to 50 positions must fit PACKET_MAX_CHARS); the agent reads it whole. */
const PACKET_BRIEF_CHARS = Math.min(800, BRIEF_MAX_CHARS);
import type {
  Block,
  ChannelView,
  DayPnlPath,
  DeskPacket,
  FundsView,
  GuardState,
  HealthView,
  InstrumentView,
  LotCost,
  MemoryView,
  PositionView,
  Proposal,
  RecentExit,
  UnderlyingLotCosts,
} from '../domain/desk.types';
import {
  CHANNEL_VIEW_WINDOW_MS,
  countNotCheckable,
  cut,
  DESK_BLOCK_MS,
  DESK_SLOW_BLOCK_MS,
  failedBlocks,
  istClock,
  lotCost,
  managerLevelsFrom,
  miniUnderlyingOf,
  nearestLevels,
  normaliseUnderlyingKey,
  OPS_INCIDENTS_CAP,
  PACKET_MAX_CHARS,
  PLAN_REPORTS_CAP,
  PLAN_VIEWS_CAP,
  pickUnderlyings,
  PROPOSAL_WINDOW_MS,
  quotaProposals,
  RECENT_EXIT_WINDOW_MS,
  resultText,
  timedBlock,
  timedValue,
} from '../domain/packet-blocks';
import { pickContractSpec } from '../domain/premium-risk';
import { DeskStateRepository } from '../repositories/desk-state.repository';
import { DESK_MARKET as DESK_LOT_MARKET, type DeskMarket, type DeskRef } from './desk-actions.ports';

/**
 * The guard read the packet needs (Task 1's DeskGuardService.state). Task 8 binds it with
 * `{ provide: DESK_STATE_GUARD, useExisting: DeskGuardService }`. Absent = the pnl / guard blocks say so.
 */
export interface DeskGuardReader {
  state(userId: string, now: Date, underlying?: string | null): Promise<GuardState>;
}
export const DESK_STATE_GUARD = Symbol('DESK_STATE_GUARD');

/**
 * Market reads per underlying (hub LTP, level book, 15m trend, chain walls). Cached/in-memory sources only —
 * no broker call per run. Task 8 binds the adapter; absent = every instrument lists what is missing.
 */
export interface DeskMarketPort {
  ltp(underlying: string, now: Date): Promise<number | null>;
  day(underlying: string, now: Date): Promise<{ open: number | null; high: number | null; low: number | null; vwap: number | null } | null>;
  trend15m(underlying: string, now: Date): Promise<string | null>;
  levels(underlying: string, now: Date): Promise<number[]>;
  chainWalls(underlying: string, now: Date): Promise<{ call: number | null; put: number | null } | null>;
  /** The underlying's price at a past instant (15m bar close); optional. */
  priceAt?(underlying: string, at: Date): Promise<number | null>;
}
export const DESK_MARKET = Symbol('DESK_MARKET');

/** Feed status and agent heartbeats for the health block. Absent = 'unknown'. */
export interface DeskStatusPort {
  feed(): Promise<string>;
  agents(): Promise<Record<string, string>>;
}
export const DESK_STATUS = Symbol('DESK_STATUS');

const SRC = {
  day: 'clock',
  pnl: 'desk-guard.path',
  guard: 'desk-guard.state',
  positions: 'trade_trackers+trades(desk-manager)+sentinel_verdicts/paper_sentinel_looks+AI_AUTO_EXIT_HOLD',
  recentExits: 'trade_trackers(closed 90m)+sentinel_verdicts',
  proposals: 'message_readings+ai_setups+signal_decisions+entry_engine_decisions (2h)',
  instruments: 'market-hub+level-book+oi_snapshots',
  health: 'message_readings.claims+feed+agents',
  memory: 'desk_manager_decisions+agent_lessons',
  channelViews: 'message_readings(kind INFO, 3h)+telegram_channels; position screenshots: message_readings+signal_message_classes.llm_result.description+telegram_messages (trusted channels)',
  funds: 'broker RMS net (signal-trader funds read)+instrument master+ATM premiums',
  news: 'news_threads+news_thread_views+news_kind_status+market_events (news engine; event-risk = shadow, context only)',
  plans: 'trade_plans+trade_plan_events',
} as const;

/** A port's enabled() read; a throw counts as off (the packet stays as before). */
function portOn(port: { enabled(): boolean } | null | undefined): boolean {
  if (!port) return false;
  try {
    return port.enabled() === true;
  } catch {
    return false;
  }
}

/**
 * The plans block as the packet carries it: plans holding a tracker first (PLAN_OWNS names the plan from here, so an
 * owned tracker's plan is never cut), then the rest, at most PLAN_VIEWS_CAP (owned ones always kept); reports newest
 * first, at most PLAN_REPORTS_CAP. Every free-text field (agent / model text = data, never instructions) cut to TEXT_CAP.
 */
/** Short enum / timestamp strings in the plans and ops blocks. */
const SHORT_CAP = 40;
/** Ids (plan id, tracker id — PLAN_OWNS matches trackerId; 'paper:' + uuid is 42 chars): never cut a real id. */
const ID_CAP = 80;
/** currentTargets per plan view. */
const PLAN_TARGETS_CAP = 5;

export function capPlanBlock(block: PlanDeskBlock | null | undefined): PlanDeskBlock {
  const plans = Array.isArray(block?.plans) ? block.plans : [];
  const reports = Array.isArray(block?.reports) ? block.reports : [];
  const owned = plans.filter((p) => p && p.trackerId);
  const rest = plans.filter((p) => p && !p.trackerId);
  const kept = [...owned, ...rest.slice(0, Math.max(0, PLAN_VIEWS_CAP - owned.length))];
  const cutPlan = (p: PlanView): PlanView => ({
    ...p,
    id: cut(p.id, ID_CAP),
    underlying: cut(p.underlying, SHORT_CAP),
    direction: cut(p.direction, SHORT_CAP) as PlanView['direction'],
    setup: cut(p.setup, SHORT_CAP) as PlanView['setup'],
    status: cut(p.status, SHORT_CAP) as PlanView['status'],
    mode: cut(p.mode, SHORT_CAP) as PlanView['mode'],
    trackerId: p.trackerId == null ? null : cut(p.trackerId, ID_CAP),
    currentTargets: Array.isArray(p.currentTargets) ? p.currentTargets.slice(0, PLAN_TARGETS_CAP) : [],
    waitFor: p.waitFor == null ? null : cut(p.waitFor),
    standAside: p.standAside == null ? null : cut(p.standAside),
    lastDecision: p.lastDecision
      ? { action: cut(p.lastDecision.action, SHORT_CAP) as NonNullable<PlanView['lastDecision']>['action'], reason: cut(p.lastDecision.reason), at: cut(p.lastDecision.at, SHORT_CAP) }
      : null,
  });
  const at = (x: { at: string }) => {
    const v = Date.parse(x.at);
    return Number.isFinite(v) ? v : -Infinity;
  };
  return {
    plans: kept.map(cutPlan),
    reports: [...reports]
      .filter((r) => r && typeof r === 'object')
      .sort((a, b) => at(b) - at(a))
      .slice(0, PLAN_REPORTS_CAP)
      .map((r) => ({ planId: cut(r.planId, ID_CAP), at: cut(r.at, SHORT_CAP), actor: cut(r.actor, SHORT_CAP) as PlanDeskBlock['reports'][number]['actor'], text: cut(r.text) })),
  };
}

/**
 * The instruments and recentExits blocks: their sub-reads get the slow box (6 s; audit 2026-11-27: recentExits
 * timed out at 3 s in 30 runs), the block itself a small margin over it.
 */
const SLOW_BLOCK_MS = DESK_SLOW_BLOCK_MS + 500;
/** A position's chart read (in-memory zones + cached trend): well inside the positions block's own time box. */
const CHART_MS = 1_000;
const INSTRUMENTS_BLOCK_MS = SLOW_BLOCK_MS;
/** Funds: the RMS read gets the 3 s box, the lot pricing its own 4 s, the block both plus a margin. */
const LOT_PRICING_MS = 4_000;
const FUNDS_BLOCK_MS = DESK_BLOCK_MS + LOT_PRICING_MS + 500;
/** Underlyings priced at once (each does 1-3 quote reads): stays well under Angel's 10 req/s. */
const LOT_PRICING_CONCURRENCY = 3;

function minutesSince(from: Date, now: Date): number {
  return Math.max(0, Math.round((now.getTime() - from.getTime()) / 60_000));
}

const refKey = (r: { exchange: string; token: string }) => `${r.exchange.toUpperCase()}:${r.token}`;

/** A cash-equity line (NSE / BSE): a holding or delivery, not an F&O / MCX position. */
function isEquityLine(exchange: string | null | undefined): boolean {
  const e = String(exchange ?? '').trim().toUpperCase();
  return e === 'NSE' || e === 'BSE';
}

/** The instrument master's underlying names (cached per master array: it is the same in-memory list run to run). */
const NAMES_CACHE = new WeakMap<object, ReadonlySet<string>>();
function masterNames(master: readonly unknown[]): ReadonlySet<string> {
  const hit = NAMES_CACHE.get(master);
  if (hit) return hit;
  const out = new Set<string>();
  for (const r of master as Array<{ name?: unknown }>) {
    const n = r && typeof r.name === 'string' ? r.name.trim().toUpperCase() : '';
    if (n) out.add(n);
  }
  NAMES_CACHE.set(master, out);
  return out;
}

/**
 * Builds what the manager sees (plan Task 3). Every block is time-boxed (3 s) and comes back present or
 * unavailable with its reason — one failing source never hides the others, and nothing is silently missing.
 */
@Injectable()
export class DeskStateService {
  constructor(
    private readonly repo: DeskStateRepository,
    @Optional() @Inject(DESK_STATE_GUARD) private readonly guard?: DeskGuardReader,
    @Optional() @Inject(DESK_MARKET) private readonly market?: DeskMarketPort,
    @Optional() @Inject(DESK_STATUS) private readonly status?: DeskStatusPort,
    // Trade agent exit authority: live adds each live position's brief / hasBrief. Absent ⇒ off (packet unchanged).
    @Optional() @Inject(TRADE_BRIEFS) private readonly briefs?: TradeBriefsPort | null,
    @Optional() @Inject(AUTHORITY_STATE) private readonly authority?: AuthorityStatePort | null,
    // The funds block: the order path's own RMS read (signal-trader SIGNAL_FUNDS: usable `net` margin), and the
    // quotes / instrument master the manager's OPEN prices with (desk-actions DESK_MARKET). Absent = said so.
    @Optional() @Inject(SIGNAL_FUNDS) private readonly funds?: Pick<FundsLike, 'available'> | null,
    @Optional() @Inject(DESK_LOT_MARKET) private readonly lotMarket?: DeskMarket | null,
    // The order path's funds buffer (SIGNAL_FUNDS_BUFFER_PCT): `fits` asks what the order path will ask.
    @Optional() @Inject(SIGNAL_TRADER_CONFIG) private traderCfg?: Pick<SignalTraderConfig, 'fundsBufferPct' | 'futMarginPct'> | null,
    // The news engine's block (NEWS_ENGINE shadow / on). Absent or disabled ⇒ no `news` key: the packet is as before.
    @Optional() @Inject(DESK_NEWS) private readonly news?: DeskNewsPort | null,
    // The Supreme's plans port (TRADE_PLANS shadow / on): the plans block + rich WATCH memory. Absent or disabled ⇒
    // no `plans` key, memory exactly as before.
    @Optional() @Inject(PLAN_DESK) private readonly planDesk?: PlanDeskPort | null,
    // The ops manager's open trading incidents. Absent or disabled, or TRADE_PLANS off ⇒ no `health.incidents` key.
    @Optional() @Inject(DESK_OPS) private readonly ops?: DeskOpsPort | null,
    // Each position's chart (owner 8 Dec): the zones + 15m/30m/1h/1d trend its trade agent sees. Absent ⇒ no `chart` key.
    @Optional() @Inject(DESK_TRADE_CHART) private readonly charts?: DeskTradeChartPort | null,
  ) {}

  private fundsCfg(): { fundsBufferPct: number; futMarginPct: number } {
    const c = (this.traderCfg ??= parseSignalTraderConfig(process.env));
    return { fundsBufferPct: c.fundsBufferPct, futMarginPct: c.futMarginPct };
  }

  async build(userId: string, now: Date, cfg: DeskManagerConfig): Promise<DeskPacket> {
    const hold = parseAutoExitConfig(process.env).hold ?? [];
    const liveFromIst = String(process.env.SIGNAL_LIVE_FROM_IST ?? '').trim() || '09:45';

    // One guard read feeds both the pnl and guard blocks.
    const guardRead = this.guard ? this.guard.state(userId, now) : Promise.reject(new Error('desk guard not wired'));
    guardRead.catch(() => undefined);
    // The funds read (the order path's RMS read) starts now; the lot costs need the instruments' prices.
    const fundsRead = this.funds ? this.funds.available(userId).catch(() => null) : Promise.reject(new Error('funds read not wired (SIGNAL_FUNDS)'));
    fundsRead.catch(() => undefined);
    // TRADE_PLANS (shadow / on) read once per build: the plans block and the rich memory follow the same read.
    const plansPort = portOn(this.planDesk) ? (this.planDesk as PlanDeskPort) : null;
    const plansRead = plansPort ? timedBlock<PlanDeskBlock>(SRC.plans, async () => capPlanBlock(await plansPort.block(userId, now))) : null;
    let watchesError: string | null = null;

    const [day, guard, positions, recentExits, proposals, memory, channelViews, master] = await Promise.all([
      timedBlock(SRC.day, async () => ({ ist: istClock(now), nseMinToClose: minutesToClose('NSE', now), mcxMinToClose: minutesToClose('MCX', now), liveFromIst })),
      timedBlock<GuardState>(SRC.guard, () => guardRead),
      timedBlock<PositionView[]>(SRC.positions, () => this.positions(userId, now, hold)),
      timedBlock<RecentExit[]>(SRC.recentExits, () => this.recentExits(userId, now), SLOW_BLOCK_MS),
      timedBlock<Proposal[]>(SRC.proposals, () => this.repo.proposalsSince(userId, new Date(now.getTime() - PROPOSAL_WINDOW_MS), now)),
      timedBlock<MemoryView>(SRC.memory, async () => {
        const m = await this.memoryRead(userId, now, plansPort != null);
        watchesError = m.watchesError;
        return m.view;
      }),
      timedBlock<ChannelView[]>(SRC.channelViews, () => this.repo.channelViewsSince(new Date(now.getTime() - CHANNEL_VIEW_WINDOW_MS), now)),
      this.lotMarket ? timedValue(() => (this.lotMarket as DeskMarket).master()) : Promise.resolve({ ok: false as const, reason: 'lot market not wired' }),
    ]);
    const pnl: Block<DayPnlPath> =
      guard.status === 'present' && guard.value
        ? { status: 'present', value: guard.value.path, source: SRC.pnl }
        : { status: 'unavailable', reason: guard.reason ?? 'guard unavailable', source: SRC.pnl };

    // Slots by what the manager can act on: F&O / MCX positions (exits), proposals and channel views (entries),
    // recent exits, and only then equity / delivery lines (2026-11-27: 8 equity holdings took every slot and NIFTY,
    // with a live proposal, had no data in 79/154 runs). Keys normalised against the instrument master.
    const rows = master.ok && Array.isArray(master.value) ? master.value : null;
    const names = rows ? masterNames(rows) : null;
    // Quotas after the master: a bare UPDATE is kept when its summary names a listed instrument.
    if (proposals.status === 'present') proposals.value = quotaProposals(proposals.value ?? [], undefined, names);
    // A post is never both a proposal and a position-screenshot view; the view's messageId never reaches the packet.
    if (channelViews.value) {
      const refs = new Set((proposals.value ?? []).map((p) => p.ref));
      channelViews.value = channelViews.value
        .filter((v) => !(v.messageId && refs.has(`reading:${v.messageId}`)))
        .map(({ messageId: _id, ...v }) => v);
    }
    const pos = positions.value ?? [];
    // I5: news leads never take an instrument slot or a lot pricing (shadow news must not displace real instruments).
    const leadable = (proposals.value ?? []).filter((p) => p.kind !== 'news');
    const underlyings = pickUnderlyings(
      [
        pos.filter((p) => !isEquityLine(p.exchange)).map((p) => p.underlying),
        [...leadable.map((p) => p.underlying), ...(channelViews.value ?? []).map((v) => v.subject)],
        (recentExits.value ?? []).map((e) => e.underlying),
        pos.filter((p) => isEquityLine(p.exchange)).map((p) => p.underlying),
      ],
      undefined,
      names,
    );
    // The news block runs beside the instruments block (it needs the packet underlyings for its event-risk lines).
    const newsPort = this.news && this.news.enabled() ? this.news : null;
    const [instruments, news] = await Promise.all([
      timedBlock<Record<string, InstrumentView>>(SRC.instruments, () => this.instruments(underlyings, now), INSTRUMENTS_BLOCK_MS),
      newsPort ? timedBlock<DeskNewsBlock>(SRC.news, () => newsPort.block(now, underlyings)) : Promise.resolve(null),
    ]);
    if (recentExits.status === 'present' && instruments.status === 'present') {
      for (const e of recentExits.value ?? []) {
        const k = e.underlying ? normaliseUnderlyingKey(e.underlying, names) : null;
        if (k && e.underlyingNow == null) e.underlyingNow = instruments.value?.[k]?.ltp ?? null;
      }
    }
    // Lots only for what can be OPENed or is held (final review item 8): an underlying with an open position, a
    // proposal or a channel view — not a recent-exit-only slot — so lot pricing never widens the hub's 30-slot watch.
    const actOn = new Set(
      [...pos.map((p) => p.underlying), ...leadable.map((p) => p.underlying), ...(channelViews.value ?? []).map((v) => v.subject)]
        .map((u) => normaliseUnderlyingKey(u, names))
        .filter((k): k is string => !!k),
    );
    const lotUnderlyings = underlyings.filter((u) => actOn.has(u));
    const funds = await timedBlock<FundsView>(SRC.funds, () => this.fundsView(fundsRead, lotUnderlyings, instruments.value ?? {}, rows, now), FUNDS_BLOCK_MS);

    const plans = plansRead ? await plansRead : null;

    const failed = failedBlocks({ day, pnl, guard, positions, recentExits, proposals, instruments, memory, channelViews, funds, ...(news ? { news } : {}), ...(plans ? { plans } : {}) });
    // A failed watches read leaves memory present without `watches`; it is named, never silent.
    if (memory.status === 'present' && watchesError) {
      memory.source = `${memory.source} (watches unavailable: ${watchesError})`;
      failed.push(`memory.watches: ${watchesError}`);
    }
    const health = await timedBlock<HealthView>(SRC.health, () => this.health(now, failed, plansPort != null));

    const packet: DeskPacket = {
      at: now.toISOString(),
      mode: cfg.mode,
      day,
      pnl,
      guard,
      positions,
      recentExits,
      proposals,
      instruments,
      health,
      memory,
      funds,
      channelViews,
      ...(news ? { news } : {}),
      ...(plans ? { plans } : {}),
    };
    return fitPacket(packet);
  }

  /**
   * The funds block: the owner's usable margin (the order path's RMS read — the "funds: INSUFFICIENT" check) and, for
   * each packet underlying, what 1 lot of the ATM CE / PE (nearest expiry) costs, plus the mini's where one exists.
   */
  private async fundsView(fundsRead: Promise<number | null>, underlyings: string[], instruments: Record<string, InstrumentView>, master: readonly unknown[] | null, now: Date): Promise<FundsView> {
    // Two boxes: a slow premium read must never blank `available` (RMS 3 s, lot pricing its own 4 s).
    if (!this.funds) await fundsRead; // throws: "funds read not wired" -> the block is unavailable
    const read = await timedValue(() => fundsRead, DESK_BLOCK_MS);
    const raw = read.ok ? read.value : null;
    const available = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw * 100) / 100 : null;
    const lots: Record<string, UnderlyingLotCosts> = {};
    for (const u of underlyings) lots[u] = { atmCe: null, atmPe: null, missing: [] };
    const m = this.lotMarket;
    if (!m || !master || master.length === 0) {
      for (const u of underlyings) lots[u].missing.push(m ? 'instrument master unavailable' : 'lot market not wired');
      return { available, lots };
    }
    // COPY-ON-RETURN + ABORT (final review item 6): the workers price into their own working copy; the returned
    // `lots` is a deep copy of it taken when the box closes (what was priced by then is kept). On a timeout the abort
    // flag stops every worker before its next Angel read, and a read still in flight lands in the working copy only —
    // nothing writes the packet or calls the broker after the box closes.
    const work: Record<string, UnderlyingLotCosts> = {};
    for (const u of underlyings) work[u] = { atmCe: null, atmPe: null, missing: [] };
    const abort = { aborted: false };
    const priced = await timedValue(() => this.priceLots(work, underlyings, instruments, master, available, now, abort), LOT_PRICING_MS);
    if (!priced.ok) abort.aborted = true;
    for (const u of underlyings) {
      lots[u] = JSON.parse(JSON.stringify(work[u])) as UnderlyingLotCosts;
      if (!priced.ok && !lots[u].atmCe && !lots[u].atmPe) lots[u].missing.push(`lot pricing: ${priced.reason}`);
    }
    return { available, lots };
  }

  /** Fills `lots` in place; at most LOT_PRICING_CONCURRENCY underlyings priced at once (Angel REST 10 req/s). */
  private async priceLots(lots: Record<string, UnderlyingLotCosts>, underlyings: string[], instruments: Record<string, InstrumentView>, master: readonly unknown[], available: number | null, now: Date, abort: { aborted: boolean }): Promise<void> {
    const m = this.lotMarket as DeskMarket;
    // One pass over the master: only the packet's names (and their minis) are searched per contract.
    const wanted = new Set(underlyings.flatMap((u) => [u, miniUnderlyingOf(u)].filter((x): x is string => !!x)));
    const rows = (master as Array<{ name?: unknown }>).filter((r) => r && wanted.has(String(r.name ?? '').trim().toUpperCase()));
    const queue = [...underlyings];
    const worker = async () => {
      for (let u = queue.shift(); u !== undefined && !abort.aborted; u = queue.shift()) await this.priceOne(lots[u], u, rows, instruments, available, now, m, abort);
    };
    await Promise.all(Array.from({ length: Math.min(LOT_PRICING_CONCURRENCY, queue.length) }, worker));
  }

  /** One underlying: the spot (instruments ltp, else its line), the ATM CE / PE and the mini's. Stops on abort. */
  private async priceOne(view: UnderlyingLotCosts, u: string, rows: readonly unknown[], instruments: Record<string, InstrumentView>, available: number | null, now: Date, m: DeskMarket, abort: { aborted: boolean }): Promise<void> {
    let spot = instruments[u]?.ltp ?? null;
    if (spot == null) {
      const ref = await m.underlyingRef(u, now).catch(() => null);
      if (abort.aborted) return;
      spot = ref ? ((await m.ltps([ref], now).catch(() => new Map<string, number>())).get(refKey(ref)) ?? null) : null;
    }
    if (abort.aborted) return;
    if (spot == null || !(spot > 0)) {
      view.missing.push(`no price for ${u}: no ATM strike`);
      return;
    }
    const full = await this.atmCosts(rows, u, spot, available, now, abort);
    if (abort.aborted) return;
    view.atmCe = full.ce;
    view.atmPe = full.pe;
    view.missing.push(...full.missing);
    const mini = miniUnderlyingOf(u);
    if (mini) {
      const mc = await this.atmCosts(rows, mini, spot, available, now, abort);
      if (abort.aborted) return;
      view.mini = { underlying: mini, atmCe: mc.ce, atmPe: mc.pe };
      view.missing.push(...mc.missing);
    }
  }

  /** The ATM CE and PE of `underlying` (nearest expiry) priced at the live premium: 1-lot cost each. */
  private async atmCosts(rows: readonly unknown[], underlying: string, spot: number, available: number | null, now: Date, abort: { aborted: boolean } = { aborted: false }): Promise<{ ce: LotCost | null; pe: LotCost | null; missing: string[] }> {
    const m = this.lotMarket as DeskMarket;
    const missing: string[] = [];
    const contracts: Array<{ kind: 'CE' | 'PE'; c: ResolvedContract }> = [];
    for (const kind of ['CE', 'PE'] as const) {
      const spec = pickContractSpec(rows, { underlying, side: kind === 'CE' ? 'BUY_CE' : 'BUY_PE', strikePolicy: 'ATM', expiryPolicy: 'NEAREST', spot }, now);
      if (!spec.ok) {
        missing.push(`${underlying} ATM ${kind}: ${spec.reason}`);
        continue;
      }
      const r = engineContract(rows, { underlying, instrumentKind: kind, strike: spec.strike, expiry: spec.expiry }, now);
      if (!r.ok) missing.push(`${underlying} ATM ${kind}: ${r.reason}`);
      else if (!(r.contract.lotSize > 0)) missing.push(`${underlying} ATM ${kind}: no lot size in the master`);
      else contracts.push({ kind, c: r.contract });
    }
    const out: { ce: LotCost | null; pe: LotCost | null; missing: string[] } = { ce: null, pe: null, missing };
    if (contracts.length === 0 || abort.aborted) return out;
    const refs: DeskRef[] = contracts.map(({ c }) => ({ exchange: c.exchange, token: c.token, symbol: c.tradingsymbol }));
    const prices = await m.ltps(refs, now).catch(() => new Map<string, number>());
    for (const { kind, c } of contracts) {
      const premium = prices.get(refKey(c)) ?? null;
      if (premium == null || !(premium > 0)) {
        missing.push(`${c.tradingsymbol}: no fresh premium`);
        continue;
      }
      // `required` exactly as the order path's funds check computes it (requiredFunds: premium x qty x factor + buffer).
      const need = requiredFunds({ side: 'BUY', limitPrice: premium, qty: c.lotSize, exchange: c.exchange, tradingsymbol: c.tradingsymbol }, { instrumentKind: kind, strike: null }, this.fundsCfg());
      const cost = lotCost({ contract: c.tradingsymbol, premium, lotSize: c.lotSize, valueFactor: contractValueFactor(c.exchange, c.tradingsymbol) }, available, need.required);
      if (kind === 'CE') out.ce = cost;
      else out.pe = cost;
    }
    return out;
  }

  /** Task 4's cadence: busy while a position is open or a proposal is < 30 min old. */
  busy(userId: string, now: Date): Promise<boolean> {
    return this.repo.busy(userId, now);
  }

  private async positions(userId: string, now: Date, hold: string[]): Promise<PositionView[]> {
    const rows = await this.repo.openPositions(userId, now);
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.trackerId);
    const openIds = rows.map((r) => r.openDecisionId).filter((x): x is string => !!x);
    const [sentinel, levelRows, briefs, charts] = await Promise.all([
      this.repo.latestSentinel(ids),
      this.repo.managerLevelRows(ids, openIds),
      this.briefsOf(ids),
      this.chartsOf(rows, userId, now),
    ]);
    return rows.map((r) => {
      const s = sentinel.get(r.trackerId);
      const mine = levelRows.filter((d) => d.trackerId === r.trackerId || (r.openDecisionId != null && d.id === r.openDecisionId));
      const lv = managerLevelsFrom(mine);
      return {
        trackerId: r.trackerId,
        symbol: r.symbol,
        exchange: r.exchange,
        underlying: r.underlying,
        qty: r.qty,
        entry: r.entry,
        ltp: r.ltp,
        pnl: r.pnl,
        ageMin: minutesSince(r.entryAt, now),
        origin: r.origin,
        held: isHeld(hold, { id: r.trackerId, symbol: r.symbol }),
        sentinel: s ? { verdict: s.verdict, thesisStatus: s.thesisStatus, reason: s.reason, invalidation: s.invalidation, at: s.at.toISOString() } : null,
        managerStop: lv.stop,
        managerTargets: lv.targets,
        ...(briefs?.has(r.trackerId) ? { brief: briefs.get(r.trackerId) ?? null, hasBrief: briefs.get(r.trackerId) != null } : {}),
        ...(charts ? { chart: charts.get(r.trackerId) ?? null } : {}),
      };
    });
  }

  /**
   * One open position's chart, for the supreme confirm call (owner 8 Dec). undefined = the chart port is not wired;
   * null = no such open position or nothing known. At most CHART_MS for the chart itself.
   */
  async chartOf(userId: string, trackerId: string, now: Date): Promise<PositionChart | null | undefined> {
    const port = this.charts;
    if (!port) return undefined;
    const r = (await this.repo.openPositions(userId, now)).find((x) => x.trackerId === trackerId);
    if (!r) return null;
    const c = await timedValue(() => port.chartFor(r, userId, now), CHART_MS);
    return c.ok ? c.value : null;
  }

  /** tracker → its chart; null when the chart port is not wired (the positions carry no `chart` key). 1 s per position. */
  private async chartsOf(
    rows: Array<{ trackerId: string; symbol: string; exchange: string; underlying: string | null; qty: number }>,
    userId: string,
    now: Date,
  ): Promise<Map<string, PositionChart | null> | null> {
    const port = this.charts;
    if (!port) return null;
    const out = new Map<string, PositionChart | null>();
    await Promise.all(
      rows.map(async (r) => {
        const c = await timedValue(() => port.chartFor(r, userId, now), CHART_MS);
        out.set(r.trackerId, c.ok ? c.value : null);
      }),
    );
    return out;
  }

  /**
   * Authority live only: tracker → its brief (null = none) for the LIVE trackers. null when off / not wired, so
   * the positions carry no brief fields. A failed read is "no brief" (the manager is asked for one; harmless).
   */
  private async briefsOf(ids: string[]): Promise<Map<string, string | null> | null> {
    const port = this.briefs;
    if (!port || !authorityLive(this.authority)) return null;
    const live = ids.filter((id) => !isPaperTracker(id));
    const out = new Map<string, string | null>();
    await Promise.all(
      live.map(async (id) => {
        const text = await port.briefFor(id).catch(() => null);
        out.set(id, typeof text === 'string' && text.trim() ? cut(text, PACKET_BRIEF_CHARS) : null);
      }),
    );
    return out;
  }

  private async recentExits(userId: string, now: Date): Promise<RecentExit[]> {
    const since = new Date(now.getTime() - RECENT_EXIT_WINDOW_MS);
    const rows = (await this.repo.closedSince(userId, since)).filter((r) => r.exitAt.getTime() >= since.getTime() && r.exitAt.getTime() <= now.getTime());
    if (rows.length === 0) return [];
    const before = new Map(rows.map((r) => [r.trackerId, r.exitAt] as const));
    const sentinel = await this.repo.latestSentinel(rows.map((r) => r.trackerId), before);
    const priceAt = this.market?.priceAt?.bind(this.market);
    return Promise.all(
      rows
        .sort((a, b) => b.exitAt.getTime() - a.exitAt.getTime())
        .map(async (r) => {
          const s = sentinel.get(r.trackerId);
          let underlyingAtExit: number | null = null;
          if (priceAt && r.underlying) {
            const v = await timedValue(() => priceAt(r.underlying as string, r.exitAt), DESK_SLOW_BLOCK_MS);
            underlyingAtExit = v.ok ? v.value : null;
          }
          return {
            trackerId: r.trackerId,
            symbol: r.symbol,
            underlying: r.underlying,
            exitAt: r.exitAt.toISOString(),
            pnl: r.pnl,
            lastSentinel: s ? { verdict: s.verdict, thesisStatus: s.thesisStatus, reason: s.reason } : null,
            underlyingAtExit,
            underlyingNow: null,
          };
        }),
    );
  }

  private async instruments(underlyings: string[], now: Date): Promise<Record<string, InstrumentView>> {
    const out: Record<string, InstrumentView> = {};
    const m = this.market;
    await Promise.all(
      underlyings.map(async (u) => {
        const view: InstrumentView = { underlying: u, ltp: null, dayOpen: null, dayHigh: null, dayLow: null, vwap: null, trend15m: null, levels: [], chainWalls: null, missing: [] };
        out[u] = view;
        if (!m) {
          view.missing.push('market port not wired: ltp, day, vwap, trend15m, levels, chainWalls');
          return;
        }
        const [ltp, day, trend, levels, walls] = await Promise.all([
          timedValue(() => m.ltp(u, now), DESK_SLOW_BLOCK_MS),
          timedValue(() => m.day(u, now), DESK_SLOW_BLOCK_MS),
          timedValue(() => m.trend15m(u, now), DESK_SLOW_BLOCK_MS),
          timedValue(() => m.levels(u, now), DESK_SLOW_BLOCK_MS),
          timedValue(() => m.chainWalls(u, now), DESK_SLOW_BLOCK_MS),
        ]);
        const miss = (name: string, r: { ok: boolean; reason?: string }) => view.missing.push(r.ok ? `${name}: none` : `${name}: ${r.reason}`);
        if (ltp.ok && ltp.value != null) view.ltp = ltp.value;
        else miss('ltp', ltp);
        if (day.ok && day.value) {
          view.dayOpen = day.value.open;
          view.dayHigh = day.value.high;
          view.dayLow = day.value.low;
          view.vwap = day.value.vwap;
          if (day.value.vwap == null) view.missing.push('vwap: none');
        } else miss('day', day);
        if (trend.ok && trend.value) view.trend15m = trend.value;
        else miss('trend15m', trend);
        if (levels.ok && levels.value.length > 0) view.levels = nearestLevels(levels.value, view.ltp);
        else miss('levels', levels);
        if (walls.ok && walls.value) view.chainWalls = walls.value;
        else miss('chainWalls', walls);
      }),
    );
    return out;
  }

  private async health(now: Date, failed: string[], plansOn: boolean): Promise<HealthView> {
    // C3: incidents only with TRADE_PLANS shadow / on too — OPS_MANAGER alone never changes the live packet.
    const opsPort = plansOn && portOn(this.ops) ? (this.ops as DeskOpsPort) : null;
    const [claims, feed, agents, incidents] = await Promise.all([
      this.repo.claimsOfDay(now).then(
        (c) => ({ ok: true as const, c }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
      this.status ? timedValue(() => (this.status as DeskStatusPort).feed()) : Promise.resolve({ ok: true as const, value: 'unknown (status port not wired)' }),
      this.status ? timedValue(() => (this.status as DeskStatusPort).agents()) : Promise.resolve({ ok: true as const, value: {} as Record<string, string> }),
      opsPort ? timedValue(() => opsPort.openTradingIncidents(now)) : Promise.resolve(null),
    ]);
    const blocks = [...failed];
    let counted = { total: 0, byReason: {} as Record<string, number> };
    if (claims.ok) counted = countNotCheckable(claims.c);
    else blocks.push(`health.notCheckable: ${cut(claims.err instanceof Error ? claims.err.message : String(claims.err), 200)}`);
    // Ops incidents (OPS_MANAGER on): a failed read is named in failedBlocks and leaves no `incidents` key.
    let opsIncidents: NonNullable<HealthView['incidents']> | null = null;
    if (incidents && incidents.ok) {
      const list = (Array.isArray(incidents.value) ? incidents.value : []).filter((i) => i != null && typeof i === 'object');
      opsIncidents = list.slice(0, OPS_INCIDENTS_CAP).map((i) => ({ contractId: cut(i.contractId, ID_CAP), severity: cut(i.severity, SHORT_CAP), openedAt: cut(i.openedAt, SHORT_CAP), note: cut(i.note) }));
    } else if (incidents) blocks.push(`ops: ${incidents.reason}`);
    return {
      notCheckableToday: counted.total,
      notCheckableReasons: counted.byReason,
      feed: feed.ok ? String(feed.value) : `unknown (${feed.reason})`,
      agents: agents.ok ? agents.value : {},
      failedBlocks: blocks,
      ...(opsIncidents ? { incidents: opsIncidents } : {}),
    };
  }

  /**
   * The memory block (also the supreme confirm's: SupremeConfirmService). `rich` (TRADE_PLANS shadow / on; default =
   * the plans port's enabled()): every today row carries `note` and `reason` (never undefined), non-NO_ACTION rows
   * first, plus `watches` (today's WATCHes, newest first). Off: exactly the old block (no new keys).
   */
  async memory(userId: string, now: Date, rich: boolean = portOn(this.planDesk)): Promise<MemoryView> {
    return (await this.memoryRead(userId, now, rich)).view;
  }

  /**
   * The memory read plus the watches failure (rich only). A failed watchesToday never blanks the block: `watches` is
   * omitted (never []) and the reason comes back for the block's source and health.failedBlocks.
   */
  private async memoryRead(userId: string, now: Date, rich: boolean): Promise<{ view: MemoryView; watchesError: string | null }> {
    if (!rich) {
      const [today, scorecard, lessons] = await Promise.all([this.repo.decisionsToday(userId, now), this.repo.scorecard(userId, 5, now), this.repo.deskLessons()]);
      return {
        view: {
          today: today.map((d) => ({ at: d.createdAt.toISOString(), action: d.action, underlying: d.underlying, status: d.status, result: resultText(d.result) })),
          scorecard,
          lessons,
        },
        watchesError: null,
      };
    }
    const [today, watchRead, scorecard, lessons] = await Promise.all([
      this.repo.decisionsToday(userId, now, { rich: true }),
      timedValue(() => this.repo.watchesToday(userId, now)),
      this.repo.scorecard(userId, 5, now),
      this.repo.deskLessons(),
    ]);
    const watches = watchRead.ok && Array.isArray(watchRead.value) ? watchRead.value : null;
    const view: MemoryView = {
      today: today.map((d) => ({
        at: d.createdAt.toISOString(),
        action: d.action,
        underlying: d.underlying,
        status: d.status,
        result: resultText(d.result),
        note: d.note ?? null,
        reason: d.reason ?? null,
      })),
      ...(watches ? { watches: watches.map((w) => ({ at: w.at, underlying: w.underlying, note: w.note, recheckMin: w.recheckMin, reason: w.reason })) } : {}),
      scorecard,
      lessons,
    };
    return { view, watchesError: watches ? null : watchRead.ok ? 'not a list' : watchRead.reason };
  }
}

/**
 * Keeps the packet JSON under PACKET_MAX_CHARS: first proposal `detail`s are dropped from the oldest up, then
 * the oldest proposals themselves. Dropped proposals are stated in the proposals block's `source`.
 */
export function fitPacket(packet: DeskPacket): DeskPacket {
  const size = () => JSON.stringify(packet).length;
  if (size() <= PACKET_MAX_CHARS) return packet;
  const list = packet.proposals.value;
  if (packet.proposals.status === 'present' && list) {
    for (let i = list.length - 1; i >= 0 && size() > PACKET_MAX_CHARS; i--) list[i] = { ...list[i], detail: { trimmed: true } };
    let dropped = 0;
    while (list.length > 0 && size() > PACKET_MAX_CHARS) {
      list.pop();
      dropped += 1;
    }
    if (dropped > 0) packet.proposals.source = `${packet.proposals.source} (oldest ${dropped} dropped to fit the packet)`;
  }
  return packet;
}
