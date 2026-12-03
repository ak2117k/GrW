// apps/api/src/modules/sentinel-executor/services/trigger-watch.service.ts
import { Inject, Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { BOOT_JOBS_DISABLED, bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { lookupHubPrices, type HubPrices } from '../../market-hub/hub-prices';
import { isHubExchange, refKey, type HubExchange, type InstrumentRef, type Price } from '../../market-hub/hub.types';
import type { SessionClock } from '../../market-hub/session-clock';
import { parseAutoExitConfig } from '../domain/auto-exit.config';
import { AUTO_EXIT_EXCHANGES, type AutoExitConfig } from '../domain/auto-exit.types';
import { triggerVerdictId } from '../domain/manual-exit';
import { parseStoredTrigger } from '../domain/stored-trigger';
import { TriggerBook, type ArmedTrigger, type Fire } from '../domain/trigger-book';
import { parseTriggerConfig, type TriggerConfig } from '../domain/trigger-config';
import { contractKindOf, validateTrigger } from '../domain/trigger-rules';
import { TRIGGER_TIMING, TRIGGER_WATCH_OWNER } from '../domain/trigger.types';
import { EMPTY_CONFIRM } from '../domain/confirmation';
import { AiExitExecutionRepository, type PendingVerdict } from '../repositories/ai-exit-execution.repository';
import {
  SentinelExitTriggerRepository,
  type ProposalRow,
  type TriggerFields,
} from '../repositories/sentinel-exit-trigger.repository';
import { AI_EXIT_SESSION_CLOCK, SentinelExitExecutor } from './sentinel-exit-executor.service';
import { NOISE_READ_STATUSES, exitPriceOf } from './sentinel-exit-poller.service';
import { ExitNoiseReadService } from '../../exit-noise/exit-noise.service';
import { triggerCheckFromPacket } from '../../exit-discipline/trigger-check';
import { cutLossFromPacket, cutLossK15, cutLossRealActs, type CutLossRecord } from '../../exit-discipline/cut-loss-yardstick';
import { TRIGGER_N15_READER, type N15Reader } from '../repositories/n15.reader';
import {
  AUTHORITY_STATE,
  OWNER_ESCALATION,
  TRADE_ALARMS,
  type AuthorityStatePort,
  type OwnerEscalationPort,
  type TradeAlarmsPort,
} from '../../exit-authority/exit-authority.tokens';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { isPaperTrackerId } from '../domain/exit-authority';
import { isHeld } from '../domain/guards';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const IST_HM = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const sign = (op: 'BELOW' | 'ABOVE') => (op === 'BELOW' ? '<' : '>');

/** The executor row's verdictReason for a fire (ruling R13). */
export function firedReason(t: ArmedTrigger, tick: Fire['tick'], armedAtIst: string): string {
  return `PRICE_TRIGGER: ${t.watch.symbol} ${sign(t.op)} ${t.price} — fired at ${tick.price} ` +
    `(${tick.count} ticks over ${tick.heldMs} ms); armed ${armedAtIst} IST by verdict ${t.verdictId}`;
}

/**
 * Sentinel price triggers (docs/superpowers/specs/2026-10-13-sentinel-price-triggers-design.md §3).
 *
 * OFF unless SENTINEL_TRIGGERS_ENABLED=true AND the AI auto-exit is enabled with
 * an allow-list AND boot jobs run (ruling R11): then nothing — no timer, no hub
 * listener, no watch, no query. On: every 5 s one arming query (+ maintenance
 * every 30 s); the hub's onPrice stream feeds `TriggerBook.onTick`, the only tick
 * path, which does no I/O. A confirmed cross claims ARMED → FIRED and hands a
 * synthetic `trg_` verdict to the SAME guarded executor as an AI verdict.
 */
@Injectable()
export class TriggerWatchService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TriggerWatchService.name);
  private tcfg: TriggerConfig | null = null;
  private acfg: AutoExitConfig | null = null;
  private book: TriggerBook | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private booted = false;
  private lastMaintenance = 0;
  private readonly hubs = new Map<string, HubPrices>();
  private readonly subscribed = new Set<HubPrices>();
  private readonly unsubs: Array<() => void> = [];
  /** UNDERLYING refs this service registered on a hub, by key. */
  private readonly held = new Map<string, { ref: InstrumentRef; hub: HubPrices }>();
  /** Proposals waiting for their instrument to price (R9): verdictId → first seen + key. */
  private readonly deferred = new Map<string, { firstSeen: number; key: string | null }>();
  private readonly warned = new Set<string>();

  constructor(
    private readonly repo: SentinelExitTriggerRepository,
    private readonly execRepo: AiExitExecutionRepository,
    private readonly executor: SentinelExitExecutor,
    private readonly moduleRef: ModuleRef,
    @Inject(AI_EXIT_SESSION_CLOCK) private readonly clock: Pick<SessionClock, 'isOpen'>,
    @Optional() private readonly noise?: ExitNoiseReadService,
    // CUT_LOSS yardstick (record only on real): the watched underlying's 15-minute N, DB only.
    @Optional() @Inject(TRIGGER_N15_READER) private readonly n15Reader?: Pick<N15Reader, 'n15'>,
    // Trade agent exit authority: live ⇒ a confirmed cross raises an alarm instead of selling. Absent / off ⇒ today.
    @Optional() @Inject(TRADE_ALARMS) private readonly alarms?: TradeAlarmsPort,
    @Optional() @Inject(AUTHORITY_STATE) private readonly authority?: AuthorityStatePort,
    @Optional() @Inject(OWNER_ESCALATION) private readonly escalation?: OwnerEscalationPort,
  ) {}

  /**
   * A fire on this tracker never sells (live authority, a live tracker not on the hold list): it raises an alarm,
   * or — with no alarm store bound — alerts the owner. Fail closed: live never falls back to a code sell.
   */
  private alarmsFire(t: ArmedTrigger, acfg: AutoExitConfig): boolean {
    try {
      if (this.authority?.isLive() !== true) return false;
    } catch {
      return false;
    }
    return !isPaperTrackerId(t.trackerId) && !isHeld(acfg.hold, { id: t.trackerId, symbol: t.symbol });
  }

  /** Live, a fired trigger that could not alarm: ops alert + the owner's blocked-exit escalation (if bound). Never throws. */
  private tellOwner(t: ArmedTrigger, f: Fire, reason: string, why: string): void {
    const text = `PRICE_TRIGGER fired on ${t.symbol} (${t.watch.symbol} ${t.op} ${t.price}, at ${f.tick.price}, trigger ${t.id}) ` +
      `but ${why} — NOTHING SOLD and the trade agent was NOT alarmed. Check the position.`;
    void sendOpsAlert(`authority-trigger:${t.id}`, `GrW ALERT: ${text}`).catch(() => undefined);
    const esc = this.escalation;
    if (!esc) return;
    void Promise.resolve()
      .then(() => esc.blockedExit({ userId: t.userId, trackerId: t.trackerId, symbol: t.symbol, reason: reason.slice(0, 500), detail: text.slice(0, 500) }))
      .catch((err) => this.logger.warn(`[ai-trigger] owner escalation for trigger ${t.id} failed: ${errText(err)}`));
  }

  onModuleInit(): void {
    this.start(process.env);
  }

  /** The switch logic, env-injected for tests. true = started. */
  start(env: Record<string, string | undefined>): boolean {
    const tcfg = parseTriggerConfig(env);
    const acfg = parseAutoExitConfig(env);
    for (const p of tcfg.problems) this.logger.warn(`[ai-trigger] ${p}`);
    if (!bootJobsEnabled()) {
      this.logger.log(BOOT_JOBS_DISABLED);
      return false;
    }
    if (!tcfg.enabled) {
      this.logger.log('[ai-trigger] disabled (SENTINEL_TRIGGERS_ENABLED is not true)');
      return false;
    }
    if (!acfg.enabled || acfg.userIds.length === 0) {
      this.logger.error('[ai-trigger] SENTINEL_TRIGGERS_ENABLED=true but the AI auto-exit is off or has no allow-listed user — not starting');
      return false;
    }
    this.tcfg = tcfg;
    this.acfg = acfg;
    this.book = new TriggerBook({ ticks: tcfg.confirmTicks, ms: tcfg.confirmMs }, (ex, at) => this.clock.isOpen(ex, at));
    this.logger.warn(
      `[ai-trigger] ENABLED mode=${acfg.mode} confirm=${tcfg.confirmTicks} ticks/${tcfg.confirmMs} ms ` +
        `maxAge=${tcfg.maxAgeMin} min distance=U${tcfg.maxDistancePct.UNDERLYING}%/P${tcfg.maxDistancePct.PREMIUM}% ` +
        `tightenOnly=${tcfg.tightenOnly}`,
    );
    this.timer = setInterval(() => void this.pass(), TRIGGER_TIMING.passMs);
    this.timer.unref?.();
    return true;
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const off of this.unsubs.splice(0)) off();
    this.subscribed.clear();
    this.book = null;
  }

  /** THE tick path (hub listener). Synchronous; no I/O; never throws. */
  onPrice(p: Price): void {
    const book = this.book;
    if (!book) return;
    const fires = book.onTick({ key: refKey(p.ref), exchange: p.ref.exchange, ltp: p.ltp, at: p.at, source: p.source }, Date.now());
    for (const f of fires) void this.fire(f);
  }

  /** One background pass. Single-flight; a no-op unless started. */
  async pass(now: Date = new Date()): Promise<void> {
    if (!this.book || this.running) return;
    this.running = true;
    try {
      this.attachHubs();
      if (!this.booted) {
        await this.boot(now);
        this.booted = true;
      }
      await this.armPass(now);
      if (now.getTime() - this.lastMaintenance >= TRIGGER_TIMING.maintenanceMs) {
        this.lastMaintenance = now.getTime();
        await this.maintain(now);
      }
    } catch (err) {
      this.logger.warn(`[ai-trigger] pass failed: ${errText(err)}`);
    } finally {
      this.running = false;
    }
  }

  private attachHubs(): void {
    for (const userId of this.acfg?.userIds ?? []) {
      if (this.hubs.has(userId)) continue;
      const hub = lookupHubPrices(this.moduleRef)?.hubFor(userId, 'positions') ?? null;
      if (!hub) {
        this.warnOnce(`nohub:${userId}`, `[ai-trigger] no market hub serves ${userId} (MARKET_HUB_ENABLED / HUB_OWNER_USER_ID / HUB_PRICES_POSITIONS) — its triggers cannot arm`);
        continue;
      }
      this.hubs.set(userId, hub);
      // Triggers rebuilt at boot before this user's hub existed: watch their underlyings now.
      for (const t of this.book?.all() ?? []) {
        if (t.userId === userId && t.instrument === 'UNDERLYING') {
          this.hold({ exchange: t.watch.exchange as HubExchange, token: t.watch.token, symbol: t.watch.symbol }, hub);
        }
      }
      if (!this.subscribed.has(hub)) {
        this.subscribed.add(hub);
        this.unsubs.push(hub.onPrice((p) => this.onPrice(p)));
      }
    }
  }

  private async boot(now: Date): Promise<void> {
    const rows = await this.repo.loadArmed(this.acfg!.userIds);
    // The POSITION's exchange (NFO for a NIFTY option whose watch is NSE) — one PK query.
    const exchanges = await this.repo.trackerExchanges([...new Set(rows.map((r) => r.trackerId))]);
    for (const r of rows) {
      if (!r.instrument || !r.op || !r.price || !r.watchExchange || !r.watchToken || !r.armedAt) continue;
      const ref: InstrumentRef = { exchange: r.watchExchange as HubExchange, token: r.watchToken, symbol: r.watchSymbol ?? r.watchToken };
      this.book!.add({
        id: r.id, userId: r.userId, trackerId: r.trackerId, symbol: r.symbol, verdictId: r.verdictId,
        instrument: r.instrument as ArmedTrigger['instrument'], op: r.op as ArmedTrigger['op'], price: r.price,
        watch: { key: refKey(ref), exchange: ref.exchange, token: ref.token, symbol: ref.symbol },
        // A tracker that no longer exists keeps the watch exchange here; maintenance expires it as TRACKER_CLOSED.
        trackerExchange: exchanges.get(r.trackerId) ?? r.watchExchange,
        armedAt: r.armedAt.getTime(), confirm: EMPTY_CONFIRM,
      });
      const hub = this.hubs.get(r.userId);
      if (r.instrument === 'UNDERLYING' && hub) this.hold(ref, hub);
    }
    if (rows.length > 0) this.logger.warn(`[ai-trigger] rebuilt ${rows.length} armed trigger(s) from the table`);
    this.lastMaintenance = now.getTime();
    await this.maintain(now);
  }

  private async armPass(now: Date): Promise<void> {
    const since = new Date(now.getTime() - TRIGGER_TIMING.armLookbackMs);
    const rows = await this.repo.pendingProposals(this.acfg!.userIds, since, TRIGGER_TIMING.perPass);
    for (const row of rows) {
      try {
        await this.armOne(row, now);
      } catch (err) {
        this.logger.warn(`[ai-trigger] arming verdict ${row.id} failed: ${errText(err)} — retried next pass`);
      }
    }
  }

  private async armOne(row: ProposalRow, now: Date): Promise<void> {
    const stored = parseStoredTrigger(row.exitTrigger);
    if (stored.kind === 'problem') return this.reject(row, {}, `MALFORMED: ${stored.problem}`);
    const p = stored.trigger;
    const fields: TriggerFields = { instrument: p.instrument, op: p.op, price: p.price };

    const tracker = await this.repo.trackerFor(row.trackerId);
    if (!tracker || tracker.userId !== row.userId || tracker.status !== 'OPEN' || tracker.kind !== 'POSITION') {
      return this.reject(row, fields, 'TRACKER_NOT_OPEN');
    }
    const trackerExchange = String(tracker.exchange ?? '').toUpperCase();
    if (!AUTO_EXIT_EXCHANGES.includes(trackerExchange)) return this.reject(row, fields, 'EXCHANGE_NOT_FNO');

    const w = p.instrument === 'PREMIUM'
      ? { exchange: trackerExchange, token: String(tracker.token), symbol: tracker.symbol }
      : p.watch;
    const wex = String(w?.exchange ?? '').toUpperCase();
    if (!w || !w.token || !isHubExchange(wex)) return this.reject(row, fields, 'NO_WATCH_TARGET');
    const ref: InstrumentRef = { exchange: wex, token: String(w.token), symbol: w.symbol };
    const key = refKey(ref);
    const wfields: TriggerFields = { ...fields, watchExchange: ref.exchange, watchToken: ref.token, watchSymbol: ref.symbol };

    const hub = this.hubs.get(row.userId);
    if (!hub) return this.reject(row, wfields, 'NO_HUB');
    if (p.instrument === 'UNDERLYING') this.hold(ref, hub);

    const r = hub.price(ref, { maxAgeMs: TRIGGER_TIMING.armPriceMaxAgeMs });
    if (r.kind === 'market-closed') {
      this.deferred.delete(row.id);
      await this.reject(row, wfields, 'EXCHANGE_CLOSED');
      return this.releaseIfUnused(key);
    }
    if (r.kind !== 'fresh') {
      const first = this.deferred.get(row.id)?.firstSeen ?? now.getTime();
      if (now.getTime() - first < TRIGGER_TIMING.armDeferMs) {
        this.deferred.set(row.id, { firstSeen: first, key: p.instrument === 'UNDERLYING' ? key : null });
        return;
      }
      this.deferred.delete(row.id);
      const why = r.kind === 'stale' ? `stale ${Math.round(r.ageMs / 1000)} s` : r.reason;
      await this.reject(row, wfields, `NO_FRESH_PRICE (${why})`);
      return this.releaseIfUnused(key);
    }
    this.deferred.delete(row.id);

    const current = { price: r.price.ltp, ageMs: Math.max(0, now.getTime() - r.price.at) };
    // Tighten-only is judged against the armed stop on the SAME instrument: an option price and an underlying level
    // cannot be compared. The other instrument's stop stays armed beside it (2026-12-03 SENSEX: four tighter
    // underlying stops were refused INSTRUMENT_SWITCH because the entry's premium SL was armed).
    const armed = this.book!.byTracker(row.trackerId, p.instrument);
    const prevRef = armed ? { id: armed.id, instrument: armed.instrument, op: armed.op, price: armed.price } : null;

    // CUT_LOSS yardstick ACTS on real triggers when TRIGGER_CUT_LOSS_REAL=act (2026-11-19). Prod 2026-11-18
    // GOLDM 131500 PE: the AI armed its stop at VWAP 131066.57 (0.5 N15 away) though its own invalidation was
    // 131300; the yardstick (min 131345) only recorded, its later widen to 131300 was refused LOOSENS, the
    // stop fired and gold then ran 476 pts the put's way. Same rule the paper path has acted on since 11-11.
    const act = cutLossRealActs(process.env);
    const cut = act ? await this.actingCut(row, p, current.price, ref, prevRef) : null;
    const level = cut ? { ...p, price: cut.wouldArmAt } : p;
    const validate = (a: typeof prevRef) => validateTrigger({
      proposal: level, qty: Number(tracker.qty), kind: contractKindOf(tracker.symbol), current,
      armed: a ? { instrument: a.instrument as 'UNDERLYING' | 'PREMIUM', op: a.op as 'ABOVE' | 'BELOW', price: a.price } : null,
      cfg: this.tcfg!,
    });
    let v = validate(prevRef);
    // The ratchet exception: a tight armed CUT_LOSS level may be loosened by an INTACT-thesis verdict, up to the
    // invalidation (cutLossLoosen). LOOSENS is the last arming rule, so every other rule has already passed.
    const loosened = !v.ok && v.reason === 'LOOSENS' && cut?.wouldAllowLoosen === true;
    if (loosened) v = validate(null);
    if (!v.ok) {
      await this.reject(row, { ...wfields, price: level.price, refPrice: current.price }, v.reason);
      // Would the CUT_LOSS ratchet exception have let this loosen? Recorded (acted when the yardstick acts).
      if (v.reason === 'LOOSENS') {
        await this.recordCheck({ verdictId: row.id }, row, p, current.price, ref, prevRef, act);
      }
      return this.releaseIfUnused(key);
    }
    if (cut && (level.price !== p.price || loosened)) {
      this.logger.warn(
        `[ai-trigger] CUT_LOSS yardstick ACTED ${row.symbol}: AI ${p.op} ${p.price} → armed ${level.price}` +
          ` (N15 ${cut.n15 ?? '?'}, min ${cut.cutLoss.minDistance ?? '?'} pts from ${cut.cutLoss.ref ?? '?'})` +
          (loosened ? `; loosened from ${prevRef?.price} (${cut.loosenWhy})` : ''),
      );
    }

    const res = await this.repo.arm(row, { ...wfields, price: level.price, refPrice: current.price } as Required<TriggerFields>, now);
    if (!res) {
      this.logger.warn(`[ai-trigger] arming verdict ${row.id} lost a race — retried next pass if still pending`);
      return this.releaseIfUnused(key);
    }
    const replaced = this.book!.add({
      id: res.id, userId: row.userId, trackerId: row.trackerId, symbol: row.symbol, verdictId: row.id,
      instrument: p.instrument, op: p.op, price: level.price,
      watch: { key, exchange: ref.exchange, token: ref.token, symbol: ref.symbol },
      trackerExchange, armedAt: now.getTime(), confirm: EMPTY_CONFIRM,
    });
    if (replaced && replaced.watch.key !== key) this.releaseIfUnused(replaced.watch.key);
    this.logger.warn(
      `[ai-trigger] ARMED auto-exit if ${ref.symbol} ${sign(p.op)} ${level.price} (now ${current.price}) — ` +
        `${row.symbol} verdict ${row.id}${res.superseded.length ? `; supersedes ${res.superseded.join(',')}` : ''}`,
    );
    // After the trigger is armed in the table and the book: the check describes the AI's OWN level, with the
    // yardstick's reading beside it (acted: whether that reading set the armed level).
    await this.recordCheck(
      { triggerId: res.id }, row, { instrument: p.instrument, op: p.op, price: p.price }, current.price, ref, prevRef, act,
    );
  }

  /** The yardstick reading that SETS the real level (act mode). Null when off / unreadable: the AI's level stands. */
  private async actingCut(
    row: ProposalRow,
    p: { instrument: 'UNDERLYING' | 'PREMIUM'; op: 'ABOVE' | 'BELOW'; price: number },
    refPrice: number,
    watch: InstrumentRef,
    prev: { id: string; instrument: string; op: string; price: number } | null,
  ): Promise<CutLossRecord | null> {
    try {
      const v = await this.repo.verdictForCheck(row.id);
      return v ? await this.cutLossRecord(v, p, refPrice, watch, prev, true) : null;
    } catch (err) {
      this.logger.warn(`[ai-trigger] CUT_LOSS yardstick unreadable for ${row.symbol} — AI level kept: ${errText(err)}`);
      return null;
    }
  }

  /**
   * The trigger check (exit-discipline/trigger-check.ts) onto the armed row — or, for a LOOSENS rejection, onto
   * the REJECTED row (by verdict) — with the CUT_LOSS yardstick's reading (cut-loss-yardstick.ts):
   * wouldArmAt / n15 / wouldAllowLoosen and `acted` (true when TRIGGER_CUT_LOSS_REAL=act set the armed level).
   * Nothing here changes what is armed or fired. Never throws.
   */
  private async recordCheck(
    target: { triggerId: string } | { verdictId: string },
    row: ProposalRow,
    p: { instrument: 'UNDERLYING' | 'PREMIUM'; op: 'ABOVE' | 'BELOW'; price: number },
    refPrice: number,
    watch: InstrumentRef,
    prev: { id: string; instrument: string; op: string; price: number } | null,
    acted = false,
  ): Promise<void> {
    const label = 'triggerId' in target ? target.triggerId : `rejected verdict ${target.verdictId}`;
    try {
      const v = await this.repo.verdictForCheck(row.id);
      const check = v
        ? triggerCheckFromPacket({ op: p.op, instrument: p.instrument, triggerPrice: p.price, refPrice, packet: v.packet, invalidationPoint: v.invalidationPoint, netPnl: v.netPnl })
        : null;
      if (!v || !check) return;
      const cut = await this.cutLossRecord(v, p, refPrice, watch, prev, acted);
      const full = cut ? { ...check, ...cut } : check;
      if ('triggerId' in target) await this.repo.recordCheck(target.triggerId, full);
      else await this.repo.recordCheckByVerdict(target.verdictId, full);
      if (!acted && cut && (cut.wouldArmAt !== p.price || cut.wouldAllowLoosen !== null)) {
        this.logger.log(
          `[ai-trigger] CUT_LOSS yardstick (record only) ${row.symbol}: AI ${p.op} ${p.price} → would arm ${cut.wouldArmAt}` +
            ` (N15 ${cut.n15 ?? '?'}, min ${cut.cutLoss.minDistance ?? '?'} pts from ${cut.cutLoss.ref ?? '?'})` +
            (cut.wouldAllowLoosen !== null ? `; loosen ${prev?.price} → ${cut.wouldAllowLoosen ? 'WOULD ALLOW' : 'refused'} (${cut.loosenWhy})` : ''),
        );
      }
    } catch (err) {
      this.logger.warn(`[ai-trigger] trigger check for ${label} not recorded: ${errText(err)}`);
    }
  }

  /** The CUT_LOSS yardstick for a real proposal. Null when off, unreadable or anything fails. */
  private async cutLossRecord(
    v: { packet: unknown; invalidationPoint: string | null; netPnl: number; thesisStatus?: string | null; reason?: string | null },
    p: { instrument: 'UNDERLYING' | 'PREMIUM'; op: 'ABOVE' | 'BELOW'; price: number },
    refPrice: number,
    watch: InstrumentRef,
    prev: { id: string; instrument: string; op: string; price: number } | null,
    acted = false,
  ): Promise<CutLossRecord | null> {
    try {
      const k15 = cutLossK15(process.env);
      const n15 = k15 !== null && p.instrument === 'UNDERLYING' && this.n15Reader ? await this.n15Reader.n15(watch, new Date()) : null;
      const prevCheck = prev ? await Promise.resolve().then(() => this.repo.checkOf(prev.id)).catch(() => null) : null;
      // The stored `tight` describes the AI's level; once the yardstick ACTED (widened it), the armed level is
      // judged by the minimum distance alone (cutLossLoosen's inside-the-minimum test), as on paper.
      const prevActed = prevCheck && typeof prevCheck === 'object' && (prevCheck as { acted?: unknown }).acted === true;
      const tight = !prevActed && prevCheck && typeof prevCheck === 'object' && typeof (prevCheck as { tight?: unknown }).tight === 'boolean'
        ? (prevCheck as { tight: boolean }).tight : null;
      return cutLossFromPacket({
        instrument: p.instrument, op: p.op, price: p.price, packet: v.packet, invalidationPoint: v.invalidationPoint, netPnl: v.netPnl,
        underlyingNow: p.instrument === 'UNDERLYING' ? refPrice : null, n15, k15,
        thesisStatus: v.thesisStatus ?? null, reasonText: v.reason ?? null,
        armed: prev ? { instrument: prev.instrument, op: prev.op, price: prev.price, tight } : null,
        acted,
      });
    } catch {
      return null;
    }
  }

  private async reject(row: ProposalRow, f: TriggerFields, reason: string): Promise<void> {
    const recorded = await this.repo.reject(row, f, reason);
    if (recorded) this.logger.log(`[ai-trigger] REJECTED ${reason} — ${row.symbol} verdict ${row.id}`);
  }

  private async fire(f: Fire): Promise<void> {
    const t = f.trigger;
    const acfg = this.acfg;
    if (!acfg) return;
    const now = new Date();
    let won: boolean;
    try {
      won = await this.repo.claimFire(t.id, { price: f.tick.price, at: new Date(f.tick.at) }, now);
    } catch (err) {
      // R8: never execute without a won claim. Re-arm in memory; a later cross retries.
      // Never over a newer trigger armed for the tracker while the claim was in flight.
      const newer = this.book?.byTracker(t.trackerId, t.instrument);
      this.logger.error(
        `[ai-trigger] fire claim failed for ${t.symbol} trigger ${t.id}: ${errText(err)} — ` +
          `${newer ? `superseded by ${newer.id} meanwhile, not re-armed` : 're-armed'}, nothing sent`,
      );
      if (!newer) this.book?.add({ ...t, confirm: EMPTY_CONFIRM });
      else this.releaseIfUnused(t.watch.key);
      return;
    }
    if (!won) {
      this.logger.warn(`[ai-trigger] trigger ${t.id} was no longer ARMED — nothing sent`);
      this.releaseIfUnused(t.watch.key);
      return;
    }
    const reason = firedReason(t, f.tick, IST_HM.format(t.armedAt));
    this.logger.warn(`[ai-trigger] FIRED ${reason}`);
    this.releaseIfUnused(t.watch.key);
    if (this.alarmsFire(t, acfg)) {
      // TRADE_AGENT_AUTHORITY=live: the trigger is FIRED (claimed above, as today) but nothing is sold — the trade
      // agent is alarmed and decides. No store, or a raise that throws: still nothing sold (no code sell under live);
      // the trigger stays FIRED and the owner gets a loud alert instead.
      if (!this.alarms) {
        this.logger.error(`[ai-trigger] live but no alarm store bound — trigger ${t.id} on ${t.symbol} NOT sold`);
        this.tellOwner(t, f, reason, 'no alarm store is bound');
        return;
      }
      try {
        const row = await this.alarms.raise({
          userId: t.userId, trackerId: t.trackerId, symbol: t.symbol, rule: 'PRICE_TRIGGER', urgency: 'normal', reason,
          wouldHave: `EXIT_NOW PRICE_TRIGGER ${t.op} ${t.price} (${t.watch.symbol}) — fired at ${f.tick.price}`,
          sourceRef: t.id,
          payload: { triggerId: t.id, armedBy: t.verdictId, instrument: t.instrument, op: t.op, level: t.price, watch: t.watch.symbol, firedAt: f.tick.price },
        }, now);
        this.logger.warn(`[ai-trigger] ALARM PRICE_TRIGGER instead of an exit — ${t.symbol} trigger ${t.id}${row ? ` alarm ${row.id}` : ' (an open alarm covers it)'}`);
        return;
      } catch (err) {
        this.logger.error(`[ai-trigger] alarm for trigger ${t.id} could not be raised: ${errText(err)} — NOT sold, owner alerted`);
        this.tellOwner(t, f, reason, `the alarm could not be stored (${errText(err).slice(0, 200)})`);
        return;
      }
    }
    const v: PendingVerdict = {
      id: triggerVerdictId(t.id), userId: t.userId, trackerId: t.trackerId, symbol: t.symbol, reason, createdAt: now,
    };
    try {
      const id = await this.execRepo.claim(v, acfg.mode);
      if (!id) {
        this.logger.warn(`[ai-trigger] execution for trigger ${t.id} already claimed — nothing more sent`);
        return;
      }
      const out = await this.executor.execute(id, v, acfg, now, 'PRICE_TRIGGER');
      // "Noise or real?" (record only) for a trigger exit that was sent / filled / rehearsed: fired after
      // the attempt ended, never awaited — it cannot block, delay or change it.
      if (this.noise && out && NOISE_READ_STATUSES.has(out.status)) {
        const context = { execution: out.status, trigger: { instrument: t.instrument, op: t.op, price: t.price, watch: t.watch.symbol, firedAt: f.tick.price, armedBy: t.verdictId } };
        void Promise.resolve()
          .then(async () => {
            const exitPrice = exitPriceOf(await Promise.resolve().then(() => this.execRepo.findByVerdictId(v.id)).catch(() => null));
            const triggerCheck = await Promise.resolve().then(() => this.repo.checkOf(t.id)).catch(() => null);
            return this.noise?.record({
              source: 'real', refId: v.id, exitRule: 'AI_TRIGGER', at: now, trackerId: t.trackerId, userId: t.userId, exitPrice,
              context: triggerCheck ? { ...context, triggerCheck } : context,
            });
          })
          .catch((e) => this.logger.warn(`[ai-trigger] noise read for trigger ${t.id} failed: ${errText(e)}`));
      }
    } catch (err) {
      this.logger.error(`[ai-trigger] executor errored for trigger ${t.id}: ${errText(err)}`);
    }
  }

  private async maintain(now: Date): Promise<void> {
    const book = this.book!;
    const tcfg = this.tcfg!;
    const due = new Map<string, string[]>();
    const add = (reason: string, id: string) => due.set(reason, [...(due.get(reason) ?? []), id]);
    const rest: ArmedTrigger[] = [];
    for (const t of book.all()) {
      if (now.getTime() - t.armedAt > tcfg.maxAgeMin * 60_000) add('MAX_AGE', t.id);
      else if (!this.clock.isOpen(t.trackerExchange, now)) add('EXCHANGE_CLOSED', t.id);
      else rest.push(t);
    }
    const closed = new Set(await this.repo.closedTrackerIds([...new Set(rest.map((t) => t.trackerId))]));
    for (const t of rest) if (closed.has(t.trackerId)) add('TRACKER_CLOSED', t.id);
    for (const [reason, ids] of due) await this.expire(ids, reason, now);

    for (const t of book.all()) {
      const seen = book.lastSeen(t.watch.key) ?? t.armedAt;
      if (this.clock.isOpen(t.watch.exchange, now) && now.getTime() - seen > TRIGGER_TIMING.starvedMs) {
        this.warnOnce(`starved:${t.id}`, `[ai-trigger] STARVED: no price for ${t.watch.symbol} in ${Math.round((now.getTime() - seen) / 1000)} s — trigger ${t.id} cannot fire until prices return`);
      }
    }
  }

  /** Memory first (the safe direction), then the table. */
  private async expire(ids: string[], reason: string, now: Date): Promise<void> {
    const keys = new Set<string>();
    for (const id of ids) {
      const t = this.book?.remove(id);
      if (t) keys.add(t.watch.key);
    }
    for (const k of keys) this.releaseIfUnused(k);
    try {
      const n = await this.repo.expire(ids, reason, now);
      if (n > 0) this.logger.log(`[ai-trigger] EXPIRED ${n} trigger(s): ${reason}`);
    } catch (err) {
      this.logger.warn(`[ai-trigger] expiring ${ids.join(',')} failed: ${errText(err)} — already disarmed in memory`);
    }
  }

  private hold(ref: InstrumentRef, hub: HubPrices): void {
    const key = refKey(ref);
    if (this.held.has(key)) return;
    this.held.set(key, { ref, hub });
    void hub.watch([ref], 1, TRIGGER_WATCH_OWNER);
  }

  private releaseIfUnused(key: string): void {
    const h = this.held.get(key);
    if (!h) return;
    if (this.book?.hasKey(key)) return;
    for (const d of this.deferred.values()) if (d.key === key) return;
    this.held.delete(key);
    void h.hub.unwatch([h.ref], TRIGGER_WATCH_OWNER);
  }

  private warnOnce(key: string, line: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.logger.warn(line);
  }
}
