import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { contractByToken } from '../../../common/instruments/contract-by-token';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { exposureOf } from '../../exit-discipline/exposure';
import { sessionMinuteFilter } from '../../market-hub/candles/session-sql';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import { isPaperTracker, tradeIdOf } from '../paper/paper-tracker';
import { isCashSegment } from '../services/equity-blocks';
import { MTF_BAR_HISTORY, MultiTimeframeReaderService, type BarHistory } from '../services/multi-timeframe-reader.service';
import type { ChainStrike } from '../services/oi-read';
import type { RosterEntry } from '../services/roster.service';
import type { TickSnapshot } from '../services/context-packet.service';
import type { TripwireFire } from '../tripwires/types';
import { BAR_MS, defendingOiChange, markZones, volumeVsUsual, zoneAhead, zoneBehind, zonesAgree, zoneState, type StrikeOi, type Zone, type ZoneBar, type ZoneState } from './zones';

export const ZONE_FIRE = 'zone';
/** paper_exit_shadows.rule of the zone record (live trades: tradeId = the tracker id). */
export const ZONE_RULE = 'ZONE';
const REFRESH_MS = 60_000;
/** Fewer closed 15m bars than this (about 4 sessions) and the stored candles fill in the history. */
const MIN_CHART_BARS = 100;
const STORED_DAYS = 30;
/** Broker backfill for a symbol without enough bars: this many weekdays (one paced call each), newest first, then a pause. */
const BACKFILL_DAYS = 8;
const BACKFILL_LOOKBACK_DAYS = 25;
const BACKFILL_COOLDOWN_MS = 15 * 60_000;
/** After a run that saved nothing because every call was throttled. */
const BACKFILL_RETRY_MS = 2 * 60_000;
/** A closed bar older than this after its end cannot turn a zone (feed gap, the first 15 min of the day). */
const BAR_FRESH_MS = 20 * 60_000;
const OI_STALE_MS = 45 * 60_000;
/** The re-entry watch's OI freshness (design 2026-12-07): older OI is unknown, not a block. */
const STOCK_OI_FRESH_MS = 30 * 60_000;
/** Live volume counts correctly from this day (tick-volume fix 3 Dec 2026); earlier rows are too low. */
const VOLUME_FROM = new Date('2026-12-04T00:00:00+05:30');
/** Weekly index OI is saved here about every 5 min; the app's own chain table holds only their monthly expiry. */
const MBM_OI = new Set(['NIFTY', 'BANKNIFTY']);

/** A stock's zones as the re-entry watch reads them (closed 15m bars only). */
export interface StockMarket {
  bars: ZoneBar[];
  zones: Zone[];
  oiAt: Date | null;
  oiChange(z: Zone, defenderBull: boolean): number | null;
  volumeX(ts: number): number | null;
}

interface Market { at: number; bars: ZoneBar[]; zones: Zone[]; oiNow: StrikeOi[]; oiBefore: StrikeOi[]; oiAt: Date | null; volume: Array<{ ts: number; v: number }> }
interface Memory {
  behind: Zone | null; barTs: number; state: ZoneState | null; testedAt: number; turned: boolean; pending: TripwireFire | null; seenAt: number; record: 'none' | 'open' | 'done'; target: Zone | null;
  /** LIVE wakes (owner 8 Dec): the 15m bar of the last zone-state wake, the zone ahead seen last pass, the last zone-ahead wake, the bar of the last in-profit look. */
  wakeBar: number; lastAhead: Zone | null; aheadWoke: string | null; profitBar: number;
}

/** The tick fields the zone watch reads. */
export type ZoneTick = Pick<TickSnapshot, 'structureSymbol' | 'underlyingLtp' | 'side' | 'segment' | 'ltp' | 'entryPrice'>;

export interface ZoneView {
  state: ZoneState | 'NO_ZONE';
  behind: Zone | null;
  ahead: Zone | null;
  lastClose15m: number;
  oiChange: number | null;
  volumeX: number | null;
  oiAt: string | null;
  howToUse: string;
}

const HOW =
  'HOLDS or TESTED: a dip towards the zone behind is noise, not a reason to exit. BROKEN_UNCONFIRMED: closed beyond it without both OI and volume agreeing; be alert. ' +
  'TURNED: exit, or set exitTrigger closer and treat the zone ahead as the target. Never move a stop further away, and never use a zone to hold past a loss limit.';

const HOW_LIVE =
  'The zone protecting this trade has turned against it. Exit, or set exitTrigger closer. Never move a stop further away. The zone ahead is a target, not a reason to hold.';

/** LIVE trades, owner 7 Dec: decide the stop and the target from the zones (his method), with the same rails. */
const HOW_LIVE_PLAN =
  'Use these zones for the stop and the target. Stop: a 15m close beyond the zone behind (set exitTrigger at its far edge); a dip into it ' +
  '(HOLDS or TESTED) is not a reason to exit. Target: the zone ahead. When price reaches the zone ahead with the trade in profit, tighten ' +
  'exitTrigger to the nearest zone behind price so the profit is kept, then watch for a break. BROKEN_UNCONFIRMED: closed beyond it without ' +
  'OI and volume agreeing; tighten. TURNED: exit. Never move a stop further away than it is now, and the hard loss limit always applies.';

/**
 * Live zone watch for every open trade (design 2026-12-04-zone-agent-design.md). `check` is synchronous and runs on the
 * sentinel's 30 s pass, which also carries the live exits: it only reads memory, and data is refreshed in the background.
 * PAPER trades: the view goes into the agent's packet and a change wakes the agent.
 * LIVE trades: since 7 Dec (owner) the agent sees its zones as the stop and the target on every look. Since 8 Dec (owner) it is
 * woken on TURNED, TESTED and BROKEN_UNCONFIRMED (one wake per 15m bar), when price reaches the zone ahead in profit, and at each
 * closed 15m bar while in profit; the instruction never lets a zone widen a stop or hold past the loss limit.
 */
@Injectable()
export class ZoneWatchService {
  private readonly logger = new Logger(ZoneWatchService.name);
  private readonly markets = new Map<string, Market>();
  /** Running background loads per market, so a look can wait for one (ready). */
  private readonly loading = new Map<string, Promise<void>>();
  private readonly memory = new Map<string, Memory>();
  private alert: typeof sendOpsAlert = sendOpsAlert;
  /** Symbol -> IST day it was last reported as having no zones. */
  private readonly blindWarned = new Map<string, string>();
  /** Running broker backfill per symbol, and when the last one started. */
  private readonly backfills = new Map<string, Promise<void>>();
  private readonly backfilledAt = new Map<string, number>();
  /** Each trade's last zone view, for the desk manager (owner 8 Dec): it sees the same zones the trade's agent sees. */
  private readonly lastViews = new Map<string, { at: number; view: ZoneView; bar: { low: number; high: number } | null }>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly charts?: MultiTimeframeReaderService,
    @Optional() @Inject(MTF_BAR_HISTORY) private readonly feeds?: BarHistory,
  ) {}

  /** Never throws, never waits. Null = no zones known yet for this trade. */
  check(entry: RosterEntry, tick: ZoneTick, now: Date): ZoneView | null {
    try {
      if ((process.env.ZONE_WATCH ?? 'on').trim().toLowerCase() === 'off' || entry.kind !== 'POSITION') return null;
      const paper = isPaperTracker(entry.trackerId);
      // A live cash "short" is usually the sale of owned shares: there is no trade to protect.
      if (!paper && isCashSegment(tick.segment) && tick.side === 'SHORT') return null;
      const u = tick.structureSymbol?.trim().toUpperCase();
      const price = tick.underlyingLtp;
      if (!u || price === null || !Number.isFinite(price) || price <= 0) return null;
      const ex = entry.exchange === 'MCX' ? 'MCX' : 'NSE';
      const key = `${ex}:${u}`;
      const m = this.markets.get(key);
      if ((!m || now.getTime() - m.at >= REFRESH_MS) && !this.loading.has(key)) {
        const p = this.load(u, ex, entry.userId, price, now)
          .then((x) => {
            if (x) this.markets.set(key, x);
          })
          .catch((e) => this.logger.warn(`[zones] ${key}: ${e instanceof Error ? e.message : String(e)}`))
          .finally(() => this.loading.delete(key));
        this.loading.set(key, p);
      }
      const inProfit = Number.isFinite(tick.entryPrice) && tick.entryPrice > 0 && (tick.side === 'SHORT' ? tick.ltp < tick.entryPrice : tick.ltp > tick.entryPrice);
      const v = m ? this.evaluate(entry, m, price, exposureOf(entry.symbol, tick.side) === 'BULLISH', paper, now, tick.ltp, inProfit) : null;
      if (v && m) this.remember(entry.trackerId, v, now, m.bars[m.bars.length - 1] ?? null);
      return v;
    } catch (e) {
      this.logger.warn(`[zones] ${entry.symbol}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /**
   * Zones for a look that is about to be sent (owner 8 Dec): when none are known yet (a new trade, a restart), waits up to
   * `waitMs` for the market's load, so the agent never decides without them. Never throws.
   */
  async ready(entry: RosterEntry, tick: ZoneTick, now: Date, waitMs = 5_000): Promise<ZoneView | null> {
    const v = this.check(entry, tick, now);
    if (v) return v;
    const u = tick.structureSymbol?.trim().toUpperCase();
    const p = u ? this.loading.get(`${entry.exchange === 'MCX' ? 'MCX' : 'NSE'}:${u}`) : undefined;
    if (!p) return null;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]).catch(() => undefined);
    if (timer) clearTimeout(timer);
    return this.check(entry, tick, now);
  }

  /**
   * A stock's zones for the re-entry watch (2026-12-07, stock re-entry by zones): the same market `check` builds and
   * caches (bars, zones, OI, volume), loaded now when absent or older than REFRESH_MS. OI older than 30 min is unknown.
   */
  /** `price` 0 = unknown: the last closed 15m close is used. */
  async marketFor(u: string, ex: 'NSE' | 'MCX', userId: string, price: number, now: Date): Promise<StockMarket | null> {
    const key = `${ex}:${u.toUpperCase()}`;
    let m = this.markets.get(key);
    if (!m || now.getTime() - m.at >= REFRESH_MS) {
      const loaded = await this.load(u.toUpperCase(), ex, userId, price, now);
      if (loaded) this.markets.set(key, (m = loaded));
    }
    if (!m) return null;
    const mk = m;
    const oiFresh = mk.oiAt !== null && now.getTime() - mk.oiAt.getTime() <= STOCK_OI_FRESH_MS && mk.oiBefore.length > 0;
    return {
      bars: mk.bars.filter((b) => b.ts + BAR_MS <= now.getTime()),
      zones: mk.zones,
      oiAt: mk.oiAt,
      oiChange: (z, defenderBull) => (oiFresh ? defendingOiChange(z, defenderBull, mk.oiNow, mk.oiBefore) : null),
      volumeX: (ts) => volumeVsUsual(mk.volume, ts),
    };
  }

  /**
   * What the trade's agent sees: all of it on paper; on a live trade the zones as its stop and target (owner, 7 Dec), and the
   * exit instruction once one has TURNED. Only a turn wakes a live agent (fireFor); a test only tells the owner.
   */
  forAgent(trackerId: string, v: ZoneView | null): ZoneView | null {
    if (!v || isPaperTracker(trackerId)) return v;
    return { ...v, howToUse: v.state === 'TURNED' ? HOW_LIVE : HOW_LIVE_PLAN };
  }

  /** The wake owed to the trade's agent; stays owed until `delivered`. */
  fireFor(trackerId: string): TripwireFire | null {
    return this.memory.get(trackerId)?.pending ?? null;
  }

  /** The trade's last zone view if it is at most `maxAgeMs` old (the sentinel checks every 30 s). Never throws, never loads. */
  latest(trackerId: string, now: Date, maxAgeMs = 3 * 60_000): ZoneView | null {
    const r = this.lastViews.get(trackerId);
    return r && now.getTime() - r.at <= maxAgeMs ? r.view : null;
  }

  /** The underlying's last closed 15m bar the trade's last view used (same freshness as `latest`): the 15m-low trail. */
  lastBar(trackerId: string, now: Date, maxAgeMs = 3 * 60_000): { low: number; high: number } | null {
    const r = this.lastViews.get(trackerId);
    return r && now.getTime() - r.at <= maxAgeMs ? r.bar : null;
  }

  private remember(trackerId: string, view: ZoneView, now: Date, bar: { low: number; high: number } | null): void {
    this.lastViews.set(trackerId, { at: now.getTime(), view, bar: bar ? { low: bar.low, high: bar.high } : null });
    if (this.lastViews.size <= 300) return;
    for (const [k, r] of this.lastViews) if (now.getTime() - r.at > 60 * 60_000) this.lastViews.delete(k);
  }

  delivered(trackerId: string): void {
    const s = this.memory.get(trackerId);
    if (s) s.pending = null;
  }

  private evaluate(entry: RosterEntry, m: Market, price: number, bull: boolean, paper: boolean, now: Date, ltp: number, inProfit = false): ZoneView | null {
    const bar = m.bars[m.bars.length - 1];
    if (!bar) return null;
    for (const [id, s] of this.memory) if (now.getTime() - s.seenAt > 86_400_000) this.memory.delete(id);
    const first = !this.memory.has(entry.trackerId);
    const s: Memory = this.memory.get(entry.trackerId) ?? {
      behind: null, barTs: 0, state: null, testedAt: 0, turned: false, pending: null, seenAt: 0, record: 'none', target: null,
      wakeBar: 0, lastAhead: null, aheadWoke: null, profitBar: 0,
    };
    this.memory.set(entry.trackerId, s);
    s.seenAt = now.getTime();
    // The remembered zone is replaced only while the last close is still on the trade's side of it: a broken one must be seen to break.
    const clear = !s.behind || (bull ? bar.close > s.behind.hi : bar.close < s.behind.lo);
    if (clear && (first || bar.ts !== s.barTs)) {
      s.behind = zoneBehind(m.zones, first ? price : bar.close, bull, first);
      s.turned = false;
    }
    s.barTs = bar.ts;
    // Price that slipped through the protecting zone has that same zone in front of it; it is not a target.
    const own = s.behind;
    const ahead = zoneAhead(own ? m.zones.filter((z) => z.hi < own.lo || z.lo > own.hi) : m.zones, price, bull);
    const oiFresh = m.oiAt !== null && now.getTime() - m.oiAt.getTime() <= OI_STALE_MS;
    const oiChange = s.behind && oiFresh ? defendingOiChange(s.behind, bull, m.oiNow, m.oiBefore) : null;
    const volumeX = volumeVsUsual(m.volume, bar.ts);
    let state: ZoneState | null = null;
    if (s.behind) {
      const barFresh = now.getTime() - (bar.ts + BAR_MS) <= BAR_FRESH_MS;
      state = zoneState(s.behind, bull, { close: bar.close, price, oiChange, volumeX: barFresh ? volumeX : null });
      if (s.turned && state === 'BROKEN_UNCONFIRMED') state = 'TURNED';
      if (state !== s.state) this.changed(entry, s, state, s.behind, ahead, price, paper, now, { oiChange, volumeX });
      s.state = state;
    }
    if (!paper) this.profitWakes(s, { first, bar, price, bull, ahead, inProfit });
    if (first) void this.openRecord(entry, s, { agree: zonesAgree(s.behind, ahead, price, bull, m.bars), behind: s.behind, ahead, price }, now).catch((e) => this.logger.warn(`[zones] record ${entry.symbol}: ${e}`));
    else if (s.record === 'open') {
      const reached = s.target !== null && (bull ? price >= s.target.lo : price <= s.target.hi);
      if (state === 'TURNED' || reached) this.exitRecord(entry, s, ltp, state === 'TURNED' ? 'zone turned against the trade' : 'reached the next zone', now);
    }
    return { state: state ?? 'NO_ZONE', behind: s.behind, ahead, lastClose15m: bar.close, oiChange, volumeX, oiAt: m.oiAt?.toISOString() ?? null, howToUse: HOW };
  }

  private changed(entry: RosterEntry, s: Memory, state: ZoneState, z: Zone, ahead: Zone | null, price: number, paper: boolean, now: Date, f: { oiChange: number | null; volumeX: number | null }): void {
    // LIVE: a close beyond the zone without OI and volume agreeing wakes the agent (owner 8 Dec), once per 15m bar.
    if (!paper && state === 'BROKEN_UNCONFIRMED') {
      this.wakeLive(s, `a 15m close went beyond the zone protecting the trade (${z.lo.toFixed(1)}-${z.hi.toFixed(1)}) without OI and volume both agreeing; tighten exitTrigger, exit if it turns`);
    }
    const turned = state === 'TURNED' && !s.turned;
    // Entering inside a zone is not a test of it. One "price is in the zone" warning an hour, so hovering at the edge is not a stream of them.
    const tested = state === 'TESTED' && s.state !== null && now.getTime() - s.testedAt >= 3_600_000;
    if (!turned && !tested) return;
    if (turned) s.turned = true;
    if (tested) s.testedAt = now.getTime();
    const band = `${z.lo.toFixed(1)}-${z.hi.toFixed(1)}`;
    const detail = turned
      ? `zone ${band} turned against the trade: 15m close beyond it, its OI ${Math.round((f.oiChange ?? 0) * 100)}%, volume ${(f.volumeX ?? 0).toFixed(1)}x usual`
      : `price ${price} reached the zone protecting the trade (${band}); no 15m close beyond it`;
    this.logger.log(`[zones] ${paper ? 'paper' : 'LIVE'} ${entry.symbol} (${entry.trackerId}): ${detail}`);
    if (paper || turned) s.pending = { name: ZONE_FIRE, detail };
    else if (tested) this.wakeLive(s, `${detail}. Check the trade: a dip into the zone behind is not a reason to exit; tighten only if the structure has weakened.`);
    if (paper) return;
    const next = ahead ? ` Next zone ahead: ${ahead.lo.toFixed(1)}-${ahead.hi.toFixed(1)}.` : '';
    void this.alert(`zone:${entry.trackerId}:${state}`, `${turned ? 'ZONE TURNED' : 'ZONE BEING TESTED'}: ${entry.symbol}\n${detail}.${next}\n${turned ? "The trade's agent is looking now and can exit or tighten the stop." : 'Warning only: nothing has been changed.'}`);
  }

  /** A LIVE wake for a zone event, at most one per 15m bar; never replaces a TURNED wake still owed. */
  private wakeLive(s: Memory, detail: string): void {
    if (s.wakeBar === s.barTs || s.pending) return;
    s.wakeBar = s.barTs;
    s.pending = { name: ZONE_FIRE, detail };
  }

  /**
   * LIVE trades in profit (owner 8 Dec, "secure the profit"): the agent is woken when price reaches the zone ahead (once per
   * zone), and otherwise at each new closed 15m bar for a regular look with the zones. Nothing on the first pass (a restart
   * must not wake every trade at once).
   */
  private profitWakes(s: Memory, c: { first: boolean; bar: ZoneBar; price: number; bull: boolean; ahead: Zone | null; inProfit: boolean }): void {
    const prev = s.lastAhead;
    s.lastAhead = c.ahead;
    if (c.first) {
      s.profitBar = c.bar.ts;
      return;
    }
    if (!c.inProfit) return;
    const band = (z: Zone) => `${z.lo.toFixed(1)}-${z.hi.toFixed(1)}`;
    const behind = s.behind ? `zone behind ${band(s.behind)}` : 'no zone behind';
    const reached = prev !== null && (c.bull ? c.price >= prev.lo : c.price <= prev.hi);
    if (reached && s.aheadWoke !== band(prev) && !(s.pending && s.turned)) {
      s.aheadWoke = band(prev);
      s.profitBar = c.bar.ts;
      s.pending = {
        name: ZONE_FIRE,
        detail: `price ${c.price} reached the zone ahead (${band(prev)}) with the trade in profit: book it, or tighten exitTrigger to the nearest zone behind price (${behind}) so the profit is kept`,
      };
      return;
    }
    if (s.profitBar !== c.bar.ts && !s.pending) {
      s.profitBar = c.bar.ts;
      const ahead = c.ahead ? `zone ahead ${band(c.ahead)}` : 'no zone ahead';
      s.pending = {
        name: ZONE_FIRE,
        detail: `regular 15m zone check while in profit: last 15m close ${c.bar.close}, ${behind}, ${ahead}. Keep the stop at the zone behind or tighten it; never widen`,
      };
    }
  }

  // ---- Journal → Zones: what the zone rule would have made, at the contract's real price (paper_exit_shadows, rule ZONE) ----

  private async openRecord(entry: RosterEntry, s: Memory, d: { agree: boolean; behind: Zone | null; ahead: Zone | null; price: number }, now: Date): Promise<void> {
    const paper = isPaperTracker(entry.trackerId);
    const id = paper ? tradeIdOf(entry.trackerId) : entry.trackerId;
    const row = await this.prisma.paperExitShadow.findUnique({ where: { tradeId_rule: { tradeId: id, rule: ZONE_RULE } } });
    if (row) {
      s.target = (row.detail as { ahead?: Zone } | null)?.ahead ?? null;
      s.record = row.wouldExitAt ? 'done' : 'open';
      return;
    }
    const t = paper
      ? await this.prisma.trade.findUnique({ where: { id }, select: { entryTime: true } })
      : await this.prisma.tradeTracker.findUnique({ where: { id }, select: { entryTime: true } });
    // Already running when first seen (a restart): its zones at entry are unknown, so it is not scored.
    if (!t?.entryTime || now.getTime() - t.entryTime.getTime() > 10 * 60_000) return;
    await this.prisma.paperExitShadow.create({ data: { tradeId: id, rule: ZONE_RULE, detail: d as unknown as Prisma.InputJsonValue } });
    s.target = d.ahead;
    s.record = 'open';
  }

  private exitRecord(entry: RosterEntry, s: Memory, ltp: number, reason: string, now: Date): void {
    const id = isPaperTracker(entry.trackerId) ? tradeIdOf(entry.trackerId) : entry.trackerId;
    s.record = 'done';
    this.prisma.paperExitShadow
      .updateMany({ where: { tradeId: id, rule: ZONE_RULE, wouldExitAt: null }, data: { wouldExitAt: now, price: ltp, reason } })
      .catch((e) => {
        s.record = 'open';
        this.logger.warn(`[zones] record ${entry.symbol}: ${e}`);
      });
  }

  private async load(u: string, ex: string, userId: string, price: number, now: Date): Promise<Market | null> {
    const chart = await this.charts?.fifteen(u, ex, userId);
    const key = `${ex}:${u}`;
    if (!chart || chart.bars.length === 0) {
      this.noZones(key, 0, now);
      return { at: now.getTime(), bars: [], zones: [], oiNow: [], oiBefore: [], oiAt: null, volume: [] };
    }
    let bars = chart.bars.filter((b) => b.ts + BAR_MS <= now.getTime());
    // A throttled broker leaves only the hub's own minutes: a stock streamed only while it is traded has a handful of
    // bars (SYRMA 7 Dec: 11 in 30 days), too few to mark any zone. Fill the history from the stored 15m candles.
    if (bars.length < MIN_CHART_BARS) bars = await this.withStored(bars, chart.exchange, chart.token, now);
    // Still thin (the stored candles hold nothing for a stock the app does not stream: DR REDDY 7 Dec had 2 bars): fetch the
    // missing days from the broker and SAVE them, so the next load (60 s) has zones and a throttled day is not asked again.
    if (bars.length < MIN_CHART_BARS) this.startBackfill(key, chart.exchange, chart.token, userId, now);
    const [oi, volume] = await Promise.all([this.oi(u, now), this.volume(u, chart.exchange, chart.token)]);
    // No live price (the re-entry watch asks with 0): the last closed 15m bar's close places the OI strikes.
    const zones = markZones(bars, oi.now, price > 0 ? price : bars[bars.length - 1]?.close ?? 0);
    if (!zones.length) this.noZones(key, bars.length, now);
    return { at: now.getTime(), bars, zones, oiNow: oi.now, oiBefore: oi.before, oiAt: oi.at, volume };
  }

  /** Stored 15m candles (session bars only: the store also holds pre-open and after-hours stamps) under the chart's newest bars. */
  private async withStored(bars: ZoneBar[], exchange: string, token: string, now: Date): Promise<ZoneBar[]> {
    try {
      const rows = await this.prisma.candle.findMany({
        where: { instrument: { token, exchange }, timeframe: '15m', timestamp: { gte: new Date(now.getTime() - STORED_DAYS * 86_400_000), lt: now } },
        orderBy: { timestamp: 'asc' },
        select: { timestamp: true, open: true, high: true, low: true, close: true },
      });
      const [open, close] = exchange === 'MCX' ? [9 * 60, 23 * 60 + 30] : [9 * 60 + 15, 15 * 60 + 30];
      const stored = rows
        .map((r) => ({ ts: r.timestamp.getTime(), open: r.open, high: r.high, low: r.low, close: r.close }))
        .filter((b) => {
          const m = Math.floor(((b.ts + 19_800_000) % 86_400_000) / 60_000);
          return m >= open && m < close && b.ts + BAR_MS <= now.getTime();
        });
      if (stored.length <= bars.length) return bars;
      const first = bars.length ? bars[0].ts : Infinity;
      return [...stored.filter((b) => b.ts < first), ...bars];
    } catch (e) {
      this.logger.warn(`[zones] ${exchange}:${token} stored 15m read failed: ${e instanceof Error ? e.message : String(e)}`);
      return bars;
    }
  }

  private startBackfill(key: string, exchange: string, token: string, userId: string, now: Date): void {
    if (!this.feeds || !userId || this.backfills.has(key)) return;
    if (now.getTime() - (this.backfilledAt.get(key) ?? 0) < BACKFILL_COOLDOWN_MS) return;
    this.backfilledAt.set(key, now.getTime());
    const job = this.backfill(key, exchange, token, userId, now)
      .catch((e) => this.logger.warn(`[zones] ${key} backfill failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => this.backfills.delete(key));
    this.backfills.set(key, job);
  }

  /** The newest BACKFILL_DAYS weekdays not already stored, one broker call each (stocks only answer sub-hour bars per session). */
  private async backfill(key: string, exchange: string, token: string, userId: string, now: Date): Promise<void> {
    const inst = await contractByToken(this.prisma, exchange, token, { at: now });
    if (!inst) return;
    const ist = (ms: number) => new Date(ms + 19_800_000).toISOString().slice(0, 10);
    const rows = await this.prisma.candle.findMany({
      where: { instrumentId: inst.id, timeframe: '15m', timestamp: { gte: new Date(now.getTime() - BACKFILL_LOOKBACK_DAYS * 86_400_000) } },
      select: { timestamp: true },
    });
    const per = new Map<string, number>();
    for (const r of rows) per.set(ist(r.timestamp.getTime()), (per.get(ist(r.timestamp.getTime())) ?? 0) + 1);
    const [openHm, closeHm] = exchange === 'MCX' ? ['09:00', '23:30'] : ['09:15', '15:30'];
    const today = ist(now.getTime());
    let asked = 0, saved = 0, failed = 0;
    let lastError = '';
    for (let k = 1; k <= BACKFILL_LOOKBACK_DAYS && asked < BACKFILL_DAYS; k++) {
      const day = ist(Date.parse(`${today}T12:00:00+05:30`) - k * 86_400_000);
      const dow = new Date(`${day}T12:00:00+05:30`).getUTCDay();
      if (dow === 0 || dow === 6 || (per.get(day) ?? 0) >= 20) continue;
      asked++;
      type Row = { timestamp: Date | string; open: number; high: number; low: number; close: number; volume?: number };
      let got: Row[] = [];
      try {
        got = ((await this.feeds!.fetchCandleWindow(userId, { token, exchange }, 'FIFTEEN_MINUTE', new Date(`${day}T${openHm}:00+05:30`), new Date(`${day}T${closeHm}:00+05:30`))) ?? []) as Row[];
      } catch (e) {
        // A throttled day is skipped, not the whole backfill; it is asked again on the next run (nothing was saved for it).
        failed++;
        lastError = e instanceof Error ? e.message : String(e);
        continue;
      }
      const data = got
        .map((c) => ({ ts: new Date(c.timestamp), c }))
        .filter(({ ts }) => Number.isFinite(ts.getTime()) && ist(ts.getTime()) === day)
        .map(({ ts, c }) => ({ instrumentId: inst.id, timeframe: '15m', timestamp: ts, open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close), volume: BigInt(Math.round(Number(c.volume ?? 0))) }));
      if (data.length) saved += (await this.prisma.candle.createMany({ data, skipDuplicates: true })).count;
    }
    this.logger.log(`[zones] ${key}: backfilled ${saved} 15m bars from the broker (${asked} days asked, ${failed} throttled${lastError ? `: ${lastError}` : ''})`);
    // Nothing saved because the broker throttled: try again soon rather than after the full pause.
    if (saved === 0 && failed > 0) this.backfilledAt.set(key, now.getTime() - BACKFILL_COOLDOWN_MS + BACKFILL_RETRY_MS);
  }

  /** Once per symbol per IST day: a trade on this symbol is not zone-watched (it used to be silent). */
  private noZones(key: string, bars: number, now: Date): void {
    const day = new Date(now.getTime() + 19_800_000).toISOString().slice(0, 10);
    if (this.blindWarned.get(key) === day) return;
    this.blindWarned.set(key, day);
    this.logger.warn(`[zones] ${key}: no zones (${bars} closed 15m bars) — trades on it are not zone-watched until candles arrive`);
  }

  /** Latest OI per strike and the OI up to an hour before it (25+ min apart), the same expiries in both. */
  private async oi(u: string, now: Date): Promise<{ now: StrikeOi[]; before: StrikeOi[]; at: Date | null }> {
    const since = new Date(now.getTime() - 3_600_000);
    const today = new Date(`${new Date(now.getTime() + 19_800_000).toISOString().slice(0, 10)}T00:00:00.000Z`);
    type Snap = { exp: string; at: Date; strikes: StrikeOi[] };
    const snaps: Snap[] = [];
    if (MBM_OI.has(u)) {
      const rows = await this.prisma.$queryRaw<Array<{ exp: string; at: Date; strikes: Array<{ strike: number; ce?: { oi?: number }; pe?: { oi?: number } }> }>>`
        SELECT expiry::text AS exp, captured_at AS at, strikes FROM mbm_chain_snapshots
        WHERE instrument = ${u} AND captured_at >= ${since} ORDER BY captured_at`;
      for (const r of rows) snaps.push({ exp: r.exp, at: r.at, strikes: r.strikes.map((s) => ({ strike: s.strike, ce: Number(s.ce?.oi ?? 0), pe: Number(s.pe?.oi ?? 0) })) });
    } else if (INDEX_UNDERLYINGS[u]?.exchange === 'BSE') {
      // SENSEX and BANKEX: the hub saves their OI per contract every 3 min (oi_snapshots, UTC without a zone).
      const rows = await this.prisma.$queryRaw<Array<{ exp: string; at: Date; strike: number; side: string; oi: number }>>`
        SELECT exp, at, strike, side, oi FROM (
          SELECT i.expiry::date::text AS exp, o."timestamp" AS at, i.strike::float8 AS strike, i."optionType"::text AS side, o.oi::float8 AS oi,
                 min(o."timestamp") OVER w AS first, max(o."timestamp") OVER w AS last
          FROM oi_snapshots o JOIN instruments i ON i.id = o."instrumentId"
          WHERE i.name = ${u} AND i.exchange = 'BFO' AND i."optionType" IN ('CE', 'PE') AND o."timestamp" >= (${since}::timestamptz AT TIME ZONE 'UTC')
          WINDOW w AS (PARTITION BY i.expiry)) x
        WHERE at IN (first, last) ORDER BY at`;
      const by = new Map<string, Snap>();
      for (const r of rows) {
        const key = `${r.exp}|${r.at.getTime()}`;
        const snap = by.get(key) ?? { exp: r.exp, at: r.at, strikes: [] };
        by.set(key, snap);
        let k = snap.strikes.find((x) => x.strike === r.strike);
        if (!k) snap.strikes.push((k = { strike: r.strike, ce: 0, pe: 0 }));
        k[r.side === 'CE' ? 'ce' : 'pe'] = r.oi;
      }
      snaps.push(...by.values());
    } else {
      const rows = await this.prisma.optionChainSnapshot.findMany({
        where: { underlying: u, expiryDate: { gte: today }, capturedAt: { gte: since } },
        orderBy: { capturedAt: 'asc' },
        select: { id: true, capturedAt: true, expiryDate: true, source: true },
      });
      // Sources count OI in different units, so only the newest row's source and expiry are compared.
      const last = rows[rows.length - 1];
      const same = rows.filter((r) => r.source === last.source && r.expiryDate.getTime() === last.expiryDate.getTime());
      for (const r of same.length > 1 ? [same[0], last] : same) {
        const row = await this.prisma.optionChainSnapshot.findUnique({ where: { id: r.id }, select: { chainJson: true } });
        const chain = (Array.isArray(row?.chainJson) ? row!.chainJson : []) as unknown as ChainStrike[];
        snaps.push({ exp: r.expiryDate.toISOString().slice(0, 10), at: r.capturedAt, strikes: chain.map((s) => ({ strike: s.strikePrice, ce: Number(s.ceData?.oi ?? 0), pe: Number(s.peData?.oi ?? 0) })) });
      }
    }
    // Contracts expiring today close out anyway; their falling OI says nothing about the zone.
    const day = today.toISOString().slice(0, 10);
    const later = snaps.filter((s) => s.exp > day);
    const use = later.length ? later : snaps;
    const pairs = [...new Set(use.map((s) => s.exp))].map((exp) => {
      const xs = use.filter((s) => s.exp === exp);
      const [first, last] = [xs[0], xs[xs.length - 1]];
      // The saved strikes move with price: one that left the list is not OI leaving, so only strikes in both count.
      const both = (a: Snap, b: Snap): Snap => ({ ...a, strikes: a.strikes.filter((s) => b.strikes.some((o) => o.strike === s.strike)) });
      return { first: both(first, last), last: both(last, first) };
    });
    const sum = (xs: Snap[]): StrikeOi[] => {
      const by = new Map<number, StrikeOi>();
      for (const s of xs.flatMap((x) => x.strikes)) {
        const o = by.get(s.strike) ?? { strike: s.strike, ce: 0, pe: 0 };
        by.set(s.strike, { strike: s.strike, ce: o.ce + s.ce, pe: o.pe + s.pe });
      }
      return [...by.values()];
    };
    const apart = pairs.length > 0 && pairs.every((p) => p.last.at.getTime() - p.first.at.getTime() >= 25 * 60_000);
    return {
      now: sum(pairs.map((p) => p.last)),
      before: apart ? sum(pairs.map((p) => p.first)) : [],
      at: pairs.length ? new Date(Math.min(...pairs.map((p) => p.last.at.getTime()))) : null,
    };
  }

  /** 15m volume of the traded line: an index has none of its own, so its nearest future. */
  private async volume(u: string, exchange: string, token: string): Promise<Array<{ ts: number; v: number }>> {
    const ref = !INDEX_UNDERLYINGS[u]
      ? { exchange, token }
      : await this.prisma.instrument.findFirst({
          where: { name: u, exchange: INDEX_UNDERLYINGS[u].exchange === 'BSE' ? 'BFO' : 'NFO', symbol: { endsWith: 'FUT' }, expiry: { gte: new Date(Date.now() - 86_400_000) } },
          orderBy: { expiry: 'asc' },
          select: { exchange: true, token: true },
        });
    if (!ref) return [];
    const rows = await this.prisma.$queryRaw<Array<{ ts: bigint | number; v: bigint | number }>>`
      SELECT (floor(extract(epoch FROM ts) / 900) * 900)::bigint AS ts, sum(volume)::bigint AS v FROM "candles_1m"
      WHERE exchange = ${ref.exchange} AND token = ${ref.token} AND ts >= ${new Date(Math.max(VOLUME_FROM.getTime(), Date.now() - 30 * 86_400_000))}${sessionMinuteFilter(ref.exchange)}
      GROUP BY 1 ORDER BY 1`;
    return rows.map((r) => ({ ts: Number(r.ts) * 1000, v: Number(r.v) }));
  }
}
