import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SentinelCycleService, type CycleRoster, type CycleVerdicts, type TickReading, type TickRow, type TickSource } from '../trade-sentinel/services/sentinel-cycle.service';
import { SENTINEL_MAX_WATCHED, type RosterEntry } from '../trade-sentinel/services/roster.service';
import { TripwireService } from '../trade-sentinel/services/tripwire.service';
import { ContextPacketService } from '../trade-sentinel/services/context-packet.service';
import { ZoneWatchService } from '../trade-sentinel/zones/zone-watch.service';
import { ThesisService } from '../trade-sentinel/services/thesis.service';
import { SentinelAgentService } from '../trade-sentinel/services/sentinel-agent.service';
import { OiWallSnapshotService } from '../trade-sentinel/services/oi-wall-snapshot.service';
import { REJUDGE_CONFIG, type RejudgeConfig } from '../trade-sentinel/services/rejudge-suppression';
import { FUTILE_REJUDGE_CONFIG, type FutileRejudgeConfig } from '../trade-sentinel/services/futile-rejudge';
import { JUDGE_GATE_CONFIG, type JudgeGateConfig } from '../trade-sentinel/services/judge-gate';
import { makeSentinelClock } from '../trade-sentinel/overnight/overnight-calendar';
import { MARKET_EVENTS, type EventsReader } from '../trade-sentinel/ports/events.port';
import { NEWS_EVENTS_CONFIG, type NewsEventsConfig } from '../news-events/config';
import { EXIT_DISCIPLINE_CONFIG, STREAK_LOOKBACK_MIN, type ExitDisciplineConfig } from '../exit-discipline/config';
import { gateSummary, istDate } from '../exit-discipline/decision';
import { TUNING_READER, type TuningReader } from '../self-review/tuning/tunables';
import { ExitGateRepository } from '../sentinel-executor/repositories/exit-gate.repository';
import { AUTO_EXIT_EXCHANGES } from '../sentinel-executor/domain/auto-exit.types';
import { parseTriggerConfig } from '../sentinel-executor/domain/trigger-config';
import { parseStoredTrigger } from '../sentinel-executor/domain/stored-trigger';
import type { TriggerInstrument } from '../sentinel-executor/domain/trigger.types';
import { N15Reader } from '../sentinel-executor/repositories/n15.reader';
import { PrismaCandleRepo } from '../market-hub/candles/candle-repository';
import { cutLossK15, type N15Reading } from '../exit-discipline/cut-loss-yardstick';
import type { SessionClock } from '../market-hub/session-clock';
import { PaperLookRepository } from '../trade-sentinel/paper/paper-look.repository';
import { paperTrackerId, tradeIdOf } from '../trade-sentinel/paper/paper-tracker';
import { paperLadderFrom } from './paper-ladder.reader';
import { ExitNoiseReadService } from '../exit-noise/exit-noise.service';
import { carryWindowFor, parseCarryConfig } from '../intraday-carry/domain/carry-config';
import {
  armPaperTrigger,
  CASH_EXCHANGES,
  gateExits,
  isCashExchange,
  paperExitGate,
  stepPaperTrigger,
  type PaperTrigger,
  type PendingTrigger,
  type TriggerPrices,
} from './paper-exit';

/** The tick source's row reader (SentinelTickSource.tickForRow), behind a token so this file never imports the adapter. */
export const PAPER_TICK_ROWS = Symbol('PAPER_TICK_ROWS');
export interface PaperTickRows {
  tickForRow(trackerId: string, row: TickRow, opts?: { uncounted?: boolean }): Promise<TickReading>;
}

/** One open paper trade as the paper watch priced it on this sweep. */
export interface PaperPosition {
  tradeId: string;
  userId: string;
  symbol: string;
  exchange: string;
  token: string;
  side: string;
  quantity: number;
  entryPrice: number;
  entryTime: Date;
  /** The product (INTRADAY / CARRYFORWARD / DELIVERY …), for the gate's square-off clause. */
  product: string | null;
  decisionId: string | null;
  ltp: number;
  ltpAt: Date;
}

interface Held extends PaperPosition {
  holdingHigh: number;
  holdingLow: number;
  /** The tick reading of the last cycle pass (the underlying for UNDERLYING triggers). */
  reading: TickReading | null;
  readingAt: number;
  pending: PendingTrigger | null;
  /** One armed stop per instrument, as live (TriggerBook). */
  armed: Partial<Record<TriggerInstrument, PaperTrigger>>;
  /** The live AI would already have exited: no more looks (the position would be flat). */
  aiExited: string | null;
}

export const AI_RULES = ['AI_EXIT', 'AI_TRIGGER'] as const;

/** An AI exit to act on: the paper watch closes the paper trade at `price` (see `onExit`). */
export interface PaperAiExit {
  tradeId: string;
  rule: (typeof AI_RULES)[number];
  price: number;
  reason: string;
  at: Date;
}
export type PaperExitHandler = (e: PaperAiExit) => Promise<void>;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Paper exit shadow, STAGE 2 — the live AI sentinel on paper trades (spec
 * docs/superpowers/specs/2026-10-28-paper-exit-shadow-design.md).
 *
 * It is the live `SentinelCycleService`, a second instance built from the module's own sensors, packet
 * builder, thesis, judge and every live config — so a paper position is sensed, gated and judged exactly
 * as a live one. Three things differ, and only these:
 *  - the ROSTER is the open paper trades the paper watch hands in each sweep — F&O as the live
 *    auto-exit, plus cash equity (NSE/BSE, PAPER_SENTINEL_EQUITY, default on); at most
 *    PAPER_SENTINEL_MAX, F&O first, oldest first within each;
 *  - the TICK is SentinelTickSource.tickForRow over a row built from the paper trade and the watch's LTP;
 *  - the VERDICT STORE is paper_sentinel_looks, never sentinel_verdicts.
 * No hub tick sensors and no news push-wake (decision 6: no feed slots), and the instance has its own
 * judge slots, so a paper look can never take or delay a live one.
 *
 * Each look is then replayed through the live exit paths (paper-exit.ts) and the first AI exit is
 * written to paper_exit_shadows (AI_EXIT / AI_TRIGGER), then handed to the paper watch's `onExit`
 * handler, which closes the PAPER trade (owner 2026-10-29) and follows what holding would have made
 * (the HELD row, for the night review). NEVER an order: nothing in this module can reach order code.
 */
@Injectable()
export class PaperSentinelService {
  private readonly logger = new Logger(PaperSentinelService.name);
  private readonly book = new Map<string, Held>();
  private readonly cycle: SentinelCycleService;
  private readonly clock: SessionClock;
  private readonly risk: ExitGateRepository;
  private readonly triggerCfg = parseTriggerConfig(process.env);
  private readonly carryCfg = parseCarryConfig(process.env);
  /** The underlying's 15-minute N for the CUT_LOSS yardstick (candles_1m rolled up, DB only). */
  private readonly n15Reader: Pick<N15Reader, 'n15'>;
  private running = false;

  constructor(
    tripwires: TripwireService,
    packets: ContextPacketService,
    thesis: ThesisService,
    agent: SentinelAgentService,
    oiWalls: OiWallSnapshotService,
    private readonly looks: PaperLookRepository,
    private readonly prisma: PrismaService,
    config: ConfigService,
    @Inject(PAPER_TICK_ROWS) private readonly rows: PaperTickRows,
    @Optional() @Inject(EXIT_DISCIPLINE_CONFIG) private readonly discipline?: ExitDisciplineConfig,
    @Optional() @Inject(NEWS_EVENTS_CONFIG) newsCfg?: NewsEventsConfig,
    @Optional() @Inject(MARKET_EVENTS) events?: EventsReader,
    @Optional() @Inject(REJUDGE_CONFIG) rejudgeCfg?: RejudgeConfig,
    @Optional() @Inject(FUTILE_REJUDGE_CONFIG) futileCfg?: FutileRejudgeConfig,
    @Optional() @Inject(JUDGE_GATE_CONFIG) gateCfg?: JudgeGateConfig,
    @Optional() @Inject(TUNING_READER) private readonly tuning?: TuningReader,
    // "Noise or real?" at each AI exit (record only, never awaited by the exit).
    @Optional() private readonly noise?: ExitNoiseReadService,
    // Zone facts for the paper trade's agent, and its wake when a zone changes.
    @Optional() zoneWatch?: ZoneWatchService,
  ) {
    this.clock = makeSentinelClock(config.get<string>('hub.mcxLateClose'));
    this.risk = new ExitGateRepository(prisma);
    this.n15Reader = new N15Reader(new PrismaCandleRepo(prisma as never));
    const roster: CycleRoster = { build: async (userId) => this.roster(userId) };
    const ticks: TickSource = { tickFor: (trackerId) => this.tickFor(trackerId) };
    const verdicts: CycleVerdicts = {
      record: async (input) => {
        const row = await this.looks.record(input);
        await this.afterLook(row);
        return row;
      },
      recentForTracker: (trackerId, limit) => this.looks.recentForTracker(trackerId, limit),
    };
    this.cycle = new SentinelCycleService(
      roster,
      tripwires,
      packets,
      thesis,
      agent,
      verdicts,
      oiWalls,
      ticks,
      undefined, // no hub tick sensors (no feed slots)
      discipline,
      undefined, // no news push-wake
      newsCfg,
      events,
      rejudgeCfg,
      futileCfg,
      undefined, // no exit attempts: nothing is ever executed for a paper trade
      gateCfg,
      undefined, // no owner alerts
      // Target ladder + profit lock on paper too (2026-11-16, F4): the paper trade's own plan. PAPER_LADDER=off disables.
      paperLadderFrom(prisma, process.env.PAPER_LADDER),
      // Intraday carry on paper (2026-11-04, D12): the paper trade's own product, and the CARRY/EXIT
      // window while INTRADAY_CARRY is live — IntradayCarryService simulates the decision.
      {
        closeContextFor: (e) => {
          const product = this.book.get(tradeIdOf(e.trackerId))?.product ?? null;
          return { productType: product, carry: product ? carryWindowFor(this.carryCfg, e.exchange) : null };
        },
      },
      undefined, // no desk-manager positions
      undefined, // no exit authority on paper (alarms, state, briefs, alarm chart)
      undefined,
      undefined,
      undefined,
      zoneWatch,
    );
  }

  enabled(): boolean {
    const on = (k: string) => (process.env[k] ?? 'on').trim().toLowerCase() !== 'off';
    return on('PAPER_EXIT_SHADOW') && on('PAPER_SENTINEL');
  }

  private max(): number {
    const n = Number(process.env.PAPER_SENTINEL_MAX);
    return Number.isInteger(n) && n >= 0 && n <= 20 ? n : SENTINEL_MAX_WATCHED;
  }

  /**
   * The paper watch's sweep: the open, market-open paper trades with their fresh LTP. Starts one cycle
   * pass detached (a pass still running is not doubled — the next sweep catches up). Never throws.
   */
  observe(positions: PaperPosition[], now: Date, open?: ReadonlySet<string>): void {
    if (!this.enabled()) return;
    try {
      // Kept: every trade still open with its market open (`open`), priced this sweep or not. A missed
      // quote must not evict a trade mid-pass (its look fails) or wipe its cycle memory; it keeps its
      // last LTP, and the tick source's own staleness guard refuses it once too old — as for a live tracker.
      const seen = new Set<string>(open ?? []);
      for (const p of positions) {
        if (!(p.ltp > 0) || !(p.entryPrice > 0)) continue;
        seen.add(p.tradeId);
        const prev = this.book.get(p.tradeId);
        this.book.set(p.tradeId, {
          ...p,
          holdingHigh: Math.max(prev?.holdingHigh ?? p.entryPrice, p.ltp),
          holdingLow: Math.min(prev?.holdingLow ?? p.entryPrice, p.ltp),
          reading: prev?.reading ?? null,
          readingAt: prev?.readingAt ?? 0,
          pending: prev?.pending ?? null,
          armed: prev?.armed ?? {},
          aiExited: prev?.aiExited ?? null,
        });
      }
      // Closed, or its market shut: off the roster (the cycle prunes its state), triggers dropped as live does.
      for (const id of [...this.book.keys()]) if (!seen.has(id)) this.book.delete(id);
    } catch (err) {
      this.logger.warn(`[paper-sentinel] observe failed: ${errText(err)}`);
      return;
    }
    if (this.running) return;
    this.running = true;
    this.passing = this.pass(now).finally(() => {
      this.running = false;
    });
  }

  /** Resolves once the current pass and every judgement it started have settled (tests, shutdown). */
  async idle(): Promise<void> {
    await this.passing;
    await Promise.all([...this.settling]);
  }
  private passing: Promise<void> = Promise.resolve();
  private readonly settling = new Set<Promise<unknown>>();

  private async pass(now: Date): Promise<void> {
    try {
      await this.restoreExited();
      for (const userId of new Set([...this.book.values()].map((h) => h.userId))) {
        // Judgements run detached, as live: a slow judge never holds up the next sweep's sensors and triggers.
        const { settled } = await this.cycle.startForUser(userId, now);
        const logged = settled.then((r) => {
          if (r.evaluated + r.failed > 0) this.logger.log(`[paper-sentinel] looks: ${r.evaluated} judged, ${r.failed} failed, ${r.skipped} quiet, ${r.unwatched} unwatched`);
        });
        this.settling.add(logged);
        void logged.finally(() => this.settling.delete(logged));
      }
      await this.stepTriggers(now);
    } catch (err) {
      this.logger.warn(`[paper-sentinel] pass failed: ${errText(err)}`);
    }
  }

  /** First sight after a restart: a trade whose AI exit is already recorded stays exited. */
  private async restoreExited(): Promise<void> {
    const unknown = [...this.book.values()].filter((h) => h.aiExited === null && !this.checked.has(h.tradeId));
    if (unknown.length === 0) return;
    const rows = await this.prisma.paperExitShadow.findMany({
      where: { tradeId: { in: unknown.map((h) => h.tradeId) }, rule: { in: [...AI_RULES] } },
      select: { tradeId: true, rule: true, price: true, reason: true, wouldExitAt: true },
    });
    for (const h of unknown) this.checked.add(h.tradeId);
    for (const r of rows) {
      const h = this.book.get(r.tradeId);
      if (!h || h.aiExited !== null) continue;
      h.aiExited = r.rule;
      // Recorded but the trade is still open (a restart between the record and the close, or recorded
      // before closing existed): close it now at the AI's recorded price, saying so.
      if (this.exitHandler && this.closes() && r.price !== null && r.price > 0 && r.wouldExitAt) {
        const at = r.wouldExitAt;
        const late = `closed late — the AI exit was recorded at ${at.toISOString()}`;
        try {
          await this.exitHandler({ tradeId: h.tradeId, rule: r.rule as (typeof AI_RULES)[number], price: r.price, reason: `${r.reason ?? r.rule} (${late})`, at });
        } catch (err) {
          this.logger.warn(`[paper-sentinel] late close of ${h.symbol} on ${r.rule} failed: ${errText(err)}`);
        }
      }
    }
  }
  private readonly checked = new Set<string>();

  /** Owner 2026-10-29: cash-equity paper trades get the same AI sentinel. PAPER_SENTINEL_EQUITY=off ⇒ F&O only. */
  private equity(): boolean {
    return (process.env.PAPER_SENTINEL_EQUITY ?? 'on').trim().toLowerCase() !== 'off';
  }

  /** The exchanges a paper trade may be watched (and a trigger armed) on. */
  private exchanges(): readonly string[] {
    return this.equity() ? [...AUTO_EXIT_EXCHANGES, ...CASH_EXCHANGES] : AUTO_EXIT_EXCHANGES;
  }

  private roster(userId: string): RosterEntry[] {
    // F&O ranks before equity for the slots (a stock never takes an F&O slot); oldest first within each.
    const rank = (h: Held) => (AUTO_EXIT_EXCHANGES.includes(h.exchange.toUpperCase()) ? 0 : 1);
    const mine = [...this.book.values()]
      .filter((h) => h.userId === userId)
      .sort((a, b) => rank(a) - rank(b) || a.entryTime.getTime() - b.entryTime.getTime());
    const max = this.max();
    const allowed = this.exchanges();
    let slots = 0;
    return mine.map((h) => {
      const exchange = h.exchange.toUpperCase();
      const base = { userId, trackerId: paperTrackerId(h.tradeId), symbol: h.symbol, exchange, kind: 'POSITION' as const, ownership: 'SENTINEL' as const };
      if (!allowed.includes(exchange)) {
        const reason = isCashExchange(exchange) ? 'paper: equity is off (PAPER_SENTINEL_EQUITY=off), F&O only' : `paper: the AI sentinel does not watch ${exchange}`;
        return { ...base, watched: false, reason };
      }
      if (h.aiExited) return { ...base, watched: false, reason: `paper: the AI already exited (${h.aiExited})` };
      if (slots >= max) return { ...base, watched: false, reason: `paper: over PAPER_SENTINEL_MAX (${max})` };
      slots += 1;
      return { ...base, watched: true, reason: 'paper trade' };
    });
  }

  private async tickFor(trackerId: string): Promise<TickReading> {
    const h = this.book.get(tradeIdOf(trackerId));
    if (!h) throw new Error(`paper trade ${tradeIdOf(trackerId)} is no longer open`);
    const buy = String(h.side).toUpperCase() === 'BUY';
    const row: TickRow = {
      userId: h.userId,
      symbol: h.symbol,
      exchange: h.exchange,
      token: h.token,
      kind: 'POSITION',
      entryPrice: h.entryPrice,
      qty: buy ? Math.abs(h.quantity) : -Math.abs(h.quantity),
      entryTime: h.entryTime,
      holdingHigh: h.holdingHigh,
      holdingLow: h.holdingLow,
      lastLtp: h.ltp,
      updatedAt: h.ltpAt,
    };
    const reading = await this.rows.tickForRow(trackerId, row, { uncounted: true });
    h.reading = reading;
    h.readingAt = Date.now();
    return reading;
  }

  /** After every look: replay it through the live exit paths. Never throws (the look is already written). */
  private async afterLook(look: {
    id: string; tradeId: string; trackerId: string; verdict: string; createdAt: Date; packet: unknown; exitTrigger: unknown;
    invalidationPoint?: string | null; netPnl?: number | null; thesisStatus?: string | null; reason?: string | null;
  }): Promise<void> {
    try {
      const h = this.book.get(look.tradeId);
      if (!h || h.aiExited) return;
      if (look.verdict === 'EXIT_NOW') return await this.judgeExit(h, look);
      if ((look.verdict === 'HOLD' || look.verdict === 'EXIT_ARMED') && look.exitTrigger != null) {
        h.pending = {
          lookId: look.id, exitTrigger: look.exitTrigger, seenAt: Date.now(),
          basis: {
            packet: look.packet, invalidationPoint: look.invalidationPoint ?? null, netPnl: look.netPnl ?? null,
            thesisStatus: look.thesisStatus ?? null, reason: look.reason ?? null,
          },
        };
      }
    } catch (err) {
      this.logger.warn(`[paper-sentinel] exit replay for look ${look.id}: ${errText(err)}`);
    }
  }

  /** ExitGateService.load + decide for an EXIT_NOW look. */
  private async judgeExit(h: Held, look: { id: string; trackerId: string; createdAt: Date; packet: unknown }): Promise<void> {
    const now = new Date();
    const since = new Date(look.createdAt.getTime() - STREAK_LOOKBACK_MIN * 60_000);
    const [history, maxLossPerTrade, dailyLossLatched] = await Promise.all([
      this.looks.history(look.trackerId, look.id, look.createdAt, since),
      this.risk.maxRiskPerTrade(h.userId, now),
      this.risk.dailyLossLatched(h.userId, istDate(now)),
    ]);
    const w = this.clock.tradingWindow(h.exchange, now);
    const record = paperExitGate({
      look,
      history,
      ltpNow: h.ltp,
      productType: h.product,
      minutesToClose: this.clock.minutesToClose(h.exchange, now),
      sessionMinutes: w ? w.closeMin - w.openMin : undefined,
      maxLossPerTrade,
      dailyLossLatched,
      cfg: this.discipline ?? { enabled: false } as ExitDisciplineConfig,
      tuning: this.tuning,
      now,
      exchange: h.exchange,
    });
    const summary = gateSummary(record);
    if (!gateExits(record)) {
      this.logger.log(`[paper-sentinel] EXIT_NOW on ${h.symbol} held by the exit gate — ${summary}`);
      return;
    }
    await this.recordExit(h, 'AI_EXIT', h.ltp, `AI EXIT_NOW (${summary})`.slice(0, 500), { lookId: look.id, gate: record as unknown as Prisma.InputJsonValue });
  }

  private async stepTriggers(now: Date): Promise<void> {
    const at = now.getTime();
    for (const h of this.book.values()) {
      if (h.aiExited) continue;
      try {
        const u = h.reading?.underlyingLtp;
        const prices: TriggerPrices = {
          premium: { price: h.ltp, at: h.ltpAt.getTime() },
          underlying: typeof u === 'number' && u > 0 ? { price: u, at: h.readingAt } : null,
        };
        if (h.pending) {
          const buy = String(h.side).toUpperCase() === 'BUY';
          const r = armPaperTrigger({
            pending: h.pending,
            symbol: h.symbol,
            exchange: h.exchange,
            qty: buy ? Math.abs(h.quantity) : -Math.abs(h.quantity),
            prices,
            armed: this.armedFor(h),
            cfg: this.triggerCfg,
            exchanges: this.exchanges(),
            now: at,
            cutLoss: await this.cutLossInputs(h.pending, now),
          });
          if (r.kind === 'armed') {
            h.armed[r.trigger.instrument] = r.trigger;
            h.pending = null;
            const t = r.trigger;
            const how = [
              t.proposedPrice !== undefined ? `CUT_LOSS yardstick widened ${t.proposedPrice} → ${t.price} (N15 ${t.check?.n15 ?? '?'})` : '',
              t.loosenedFrom !== undefined ? `loosened from ${t.loosenedFrom} (thesis INTACT, ${t.check?.loosenWhy})` : '',
            ].filter(Boolean).join('; ');
            this.logger.log(`[paper-sentinel] armed ${h.symbol}: exit if ${t.instrument} ${t.op} ${t.price} (now ${t.refPrice})${how ? ` — ${how}` : ''}`);
            this.storeTriggerCheck(r.trigger);
          } else if (r.kind === 'rejected') {
            this.logger.log(`[paper-sentinel] trigger REJECTED ${r.reason} — ${h.symbol} look ${h.pending.lookId}`);
            h.pending = null;
          }
        }
        for (const t of Object.values(h.armed)) {
          const s = stepPaperTrigger(t, prices, this.triggerCfg, at);
          if (s.kind === 'expired') delete h.armed[t.instrument];
          if (s.kind !== 'fire') continue;
          await this.recordExit(h, 'AI_TRIGGER', h.ltp, `AI trigger ${t.instrument} ${t.op} ${t.price} crossed (${r2(s.watched)})`, {
            lookId: t.lookId,
            trigger: {
              instrument: t.instrument,
              op: t.op,
              price: t.price,
              refPrice: t.refPrice,
              armedAt: new Date(t.armedAt).toISOString(),
              watched: s.watched,
              ...(t.proposedInstrument ? { proposedInstrument: t.proposedInstrument } : {}),
              ...(t.proposedPrice !== undefined ? { proposedPrice: t.proposedPrice } : {}),
              ...(t.loosenedFrom !== undefined ? { loosenedFrom: t.loosenedFrom } : {}),
            },
            ...(t.check ? { triggerCheck: t.check } : {}),
          });
          break; // the trade is closing: the other stop has nothing left to protect
        }
      } catch (err) {
        this.logger.warn(`[paper-sentinel] trigger step ${h.tradeId}: ${errText(err)}`);
      }
    }
  }

  /** The armed stop the pending proposal is judged against: the same instrument's (cash arms everything as PREMIUM). */
  private armedFor(h: Held): PaperTrigger | null {
    const s = h.pending ? parseStoredTrigger(h.pending.exitTrigger) : null;
    if (s?.kind !== 'trigger') return null;
    return h.armed[isCashExchange(h.exchange) ? 'PREMIUM' : s.trigger.instrument] ?? null;
  }

  /**
   * The CUT_LOSS yardstick's inputs for a pending proposal: K15 (TRIGGER_CUT_LOSS_N15) and the watched
   * underlying's N15 (UNDERLYING proposals only; DB read, never throws — null ⇒ K × N1 alone).
   */
  private async cutLossInputs(pending: PendingTrigger, now: Date): Promise<{ n15: N15Reading | null; k15: number | null }> {
    const k15 = cutLossK15(process.env);
    try {
      const s = parseStoredTrigger(pending.exitTrigger);
      if (k15 === null || s.kind !== 'trigger' || s.trigger.instrument !== 'UNDERLYING' || !s.trigger.watch) return { n15: null, k15 };
      return { n15: await this.n15Reader.n15(s.trigger.watch, now), k15 };
    } catch {
      return { n15: null, k15 };
    }
  }

  /**
   * RECORD ONLY: the armed trigger's check onto its look (paper_sentinel_looks.exitTrigger.check). Fired and
   * forgotten after the trigger is armed in memory — it cannot block, delay or change arming or firing.
   */
  private storeTriggerCheck(t: PaperTrigger): void {
    if (!t.check) return;
    const check = t.check;
    void Promise.resolve()
      .then(() => this.looks.recordTriggerCheck(t.lookId, check))
      .catch((e) => this.logger.warn(`[paper-sentinel] trigger check for look ${t.lookId} not stored: ${errText(e)}`));
  }

  /**
   * Owner 2026-10-29: the AI's exit CLOSES the paper trade, as it closes a live position. The close
   * itself is the paper watch's (signal-trader owns the paper close; this module can reach no trade or
   * order code), registered here at boot. Absent, or PAPER_SENTINEL_CLOSES=off ⇒ recorded only.
   */
  onExit(handler: PaperExitHandler): void {
    this.exitHandler = handler;
  }
  private exitHandler: PaperExitHandler | null = null;

  private closes(): boolean {
    return (process.env.PAPER_SENTINEL_CLOSES ?? 'on').trim().toLowerCase() !== 'off';
  }

  /** The first AI exit of a paper trade: a paper_exit_shadows row, then (closes on) the paper close. */
  private async recordExit(h: Held, rule: (typeof AI_RULES)[number], price: number, reason: string, detail: Record<string, Prisma.InputJsonValue>): Promise<void> {
    await this.writeExit(h, rule, price, reason, detail);
    const at = new Date();
    if (this.exitHandler && this.closes()) {
      try {
        await this.exitHandler({ tradeId: h.tradeId, rule, price, reason, at });
      } catch (err) {
        this.logger.warn(`[paper-sentinel] closing paper ${h.symbol} on ${rule} failed: ${errText(err)} — recorded only`);
      }
    }
    // "Noise or real?" (record only): fired after the exit is recorded and closed, never awaited — it
    // cannot block, delay or change the exit. One row per (trade, rule); a repeat is ignored.
    const underlyingNow = h.reading?.underlyingLtp;
    void Promise.resolve()
      .then(() => this.noise?.record({
        source: h.decisionId ? 'signal_paper' : 'paper',
        refId: h.tradeId,
        exitRule: rule,
        at,
        trackerId: paperTrackerId(h.tradeId),
        tradeId: h.tradeId,
        userId: h.userId,
        position: { symbol: h.symbol, exchange: h.exchange, token: h.token, side: String(h.side).toUpperCase() === 'SELL' ? 'SHORT' : 'LONG' },
        exitPrice: price,
        underlyingNow: typeof underlyingNow === 'number' && underlyingNow > 0 ? underlyingNow : null,
        context: {
          reason: reason.slice(0, 300),
          ...(detail.lookId ? { lookId: detail.lookId } : {}),
          ...(detail.trigger ? { trigger: detail.trigger } : {}),
          ...(detail.triggerCheck ? { triggerCheck: detail.triggerCheck } : {}),
        },
      }))
      .catch((e) => this.logger.warn(`[paper-sentinel] noise read for ${h.symbol} failed: ${errText(e)}`));
  }

  private async writeExit(h: Held, rule: (typeof AI_RULES)[number], price: number, reason: string, detail: Record<string, Prisma.InputJsonValue>): Promise<void> {
    if (h.aiExited) return;
    h.aiExited = rule;
    h.armed = {};
    h.pending = null;
    const at = new Date();
    await this.prisma.paperExitShadow.upsert({
      where: { tradeId_rule: { tradeId: h.tradeId, rule } },
      create: {
        tradeId: h.tradeId,
        decisionId: h.decisionId,
        rule,
        wouldExitAt: at,
        price,
        reason,
        detail: { ...detail, baseline: 'held', entry: h.entryPrice, side: h.side, liveTriggersEnabled: this.triggerCfg.enabled } as Prisma.InputJsonValue,
      },
      update: {},
    });
    this.logger.warn(`[paper-sentinel] ${rule} ${h.symbol} @ ${price}: ${reason}`);
  }
}
