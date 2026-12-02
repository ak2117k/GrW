import { NSE_SESSION, istMinuteOf, nseAnalysisToMin } from '../../exit-discipline/session-bars';
import { INDEX_UNDERLYINGS } from '../../market-hub/underlying';
import { decideReentry, noise15, noiseSessionOf, underlyingAt, type ReentryVerdict } from '../../reentry-watch/domain/reentry-rules';
import { sessionStartOf } from '../../entry-engine/domain/engine-inputs';
import { trendReading, type Bar1m, type ComponentLean, type Direction } from '../../entry-engine/domain/entry-decision';
import { type Bar15, type PlanBody, type PlanDirection, type TradePlanRow, type WaitCondition } from './plan.types';
import { describeWait } from './wait-for';

/**
 * THE PLAN AGENT'S PACKET (spec 2026-11-30 §6.3, M1 Task 21). Pure: no DB, no Nest, no clock (callers pass `now`).
 * 15m is the smallest unit: every timeframe under 15m is dropped from the market read whatever the reader returned,
 * and bars are the underlying's CLOSED 15m bars only. Untrusted text (news, events, reports) is passed as data.
 */

/** Closed 15m bars shown to the model. */
export const PACKET_BARS = 40;
/** Newest plan events shown to the model. */
export const PACKET_EVENTS = 12;

const IST_MS = 330 * 60_000;
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const istText = (ms: number) => new Date(ms + IST_MS).toISOString().slice(0, 16).replace('T', ' ');
const istHm = (ms: number) => new Date(ms + IST_MS).toISOString().slice(11, 16);

/** Minutes of a timeframe key ('15m', '1h', '1d', '1w', '1mo'); null = not a timeframe key we can read. */
export function timeframeMinutes(key: string): number | null {
  const m = /^(\d+)\s*(m|min|h|d|w|mo)$/i.exec(String(key).trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const per = unit === 'm' || unit === 'min' ? 1 : unit === 'h' ? 60 : unit === 'd' ? 1440 : unit === 'w' ? 10_080 : 43_200;
  return n > 0 ? n * per : null;
}

/**
 * The market read's indicators with only timeframes ≥ 15m (drops 1m / 3m / 5m keys and anything unreadable, whatever
 * the reader left). Non-object input passes through unchanged (null / a reason string).
 */
export function keepTimeframesAtLeast15m(indicators: unknown): unknown {
  if (!isRec(indicators) || !isRec(indicators.timeframes)) return indicators;
  const timeframes: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(indicators.timeframes)) {
    const min = timeframeMinutes(k);
    if (min !== null && min >= 15) timeframes[k] = v;
  }
  return { ...indicators, timeframes };
}

/** Is `underlying` an index whose index line is frozen right now (NSE closing auction, dated regime)? */
export function indexReadsFuture(underlying: string, now: Date): boolean {
  if (!Object.prototype.hasOwnProperty.call(INDEX_UNDERLYINGS, String(underlying ?? '').trim().toUpperCase())) return false;
  const t = now.getTime();
  const m = istMinuteOf(t);
  // nseAnalysisToMin carries NSE_AUCTION_REGIME: 15:15 until 2026-12-06, 15:30 from 2026-12-07 (window empty then).
  return m >= nseAnalysisToMin(t) && m < NSE_SESSION.toMin;
}

/**
 * The underlying's price now. Index underlyings inside the frozen auction window read the near-month future (M0
 * ruling); a missing future price falls back to the last closed 15m bar's close (the frozen index print is never
 * used). Elsewhere: the line's LTP, else the last close.
 */
export function chooseUnderlyingNow(i: {
  underlying: string;
  now: Date;
  lineLtp: number | null;
  futureLtp: number | null;
  lastClose: number;
}): { price: number; source: 'INDEX_FUTURE' | 'LINE_LTP' | 'LAST_CLOSE' } {
  const ok = (v: number | null): v is number => fin(v) && v > 0;
  if (indexReadsFuture(i.underlying, i.now)) {
    return ok(i.futureLtp) ? { price: i.futureLtp, source: 'INDEX_FUTURE' } : { price: i.lastClose, source: 'LAST_CLOSE' };
  }
  return ok(i.lineLtp) ? { price: i.lineLtp, source: 'LINE_LTP' } : { price: i.lastClose, source: 'LAST_CLOSE' };
}

/**
 * The hard ₹ cap as an underlying distance: capRupees ÷ (qty × |delta| × value factor). null when any input is
 * unknown (delta from the chain / greeks; a future's delta is 1).
 */
export function capDistanceUnderlying(capRupees: number, qty: number | null, delta: number | null, valueFactor = 1): number | null {
  if (!fin(capRupees) || capRupees <= 0 || !fin(qty) || qty <= 0 || !fin(delta) || delta === 0 || !fin(valueFactor) || valueFactor <= 0) return null;
  return Math.round((capRupees / (qty * Math.abs(delta) * valueFactor)) * 100) / 100;
}

const condText = (c: WaitCondition | null | undefined) => (c ? describeWait(c) : null);

/** The plan body for the model, with its WAIT_FOR / STAND_ASIDE described in words. */
export function describePlanBody(body: PlanBody): Record<string, unknown> {
  const b = { ...(body as unknown as Record<string, unknown>) };
  if (body?.waitFor) b.waitFor = { ...body.waitFor, text: `${condText(body.waitFor.condition)}, then ${body.waitFor.then} (until ${body.waitFor.expiresAt})` };
  if (body?.standAside) {
    const s = body.standAside;
    b.standAside = { ...s, text: [s.until ? `until ${condText(s.until)}` : null, s.untilAt ? `until ${s.untilAt}` : null].filter(Boolean).join(' or ') || 'open' };
  }
  return b;
}

/** The ≥15m multi-timeframe lean (15m confirmed, 1h not against). RECORDED on the decision for grading only — never gates. */
export function trendLeanFrom(indicators: unknown): { lean: ComponentLean; summary: string } {
  const tfs = isRec(indicators) && isRec(indicators.timeframes) ? indicators.timeframes : null;
  const m15 = tfs && isRec(tfs['15m']) ? tfs['15m'] : null;
  if (!m15 || m15.available !== true) return { lean: 'NO_DATA', summary: 'NO_DATA: no 15m read' };
  const h1 = tfs && isRec(tfs['1h']) && tfs['1h'].available === true ? String(tfs['1h'].verdict ?? '') : '';
  const v15 = String(m15.verdict ?? '');
  const lean: ComponentLean =
    v15 === 'BULLISH_CONFIRMED' && !h1.startsWith('BEARISH') ? 'BULLISH' : v15 === 'BEARISH_CONFIRMED' && !h1.startsWith('BULLISH') ? 'BEARISH' : 'NEUTRAL';
  return { lean, summary: `${lean.toLowerCase()}: 15m ${v15 || '?'}, 1h ${h1 || 'unavailable'}` };
}

export const dirOf = (d: PlanDirection): Direction => (d === 'LONG' ? 'BULLISH' : 'BEARISH');

/** The plan's last exit: the newest STATUS event that moved it to WATCHING. null = it never had a position closed. */
export function lastExitAt(events: ReadonlyArray<{ kind: string; at: Date; payload: Record<string, unknown> }>): Date | null {
  let best: Date | null = null;
  for (const e of events) {
    if (e.kind === 'STATUS' && isRec(e.payload) && e.payload.to === 'WATCHING' && (!best || e.at.getTime() > best.getTime())) best = e.at;
  }
  return best;
}

export interface ContinuationRead {
  verdict: ReentryVerdict;
  /** True only for a SAME-direction SIGNAL: the plan re-enters its own direction (OPPOSITE is context only). */
  trigger: boolean;
  exitAt: string | null;
  ref: number | null;
  price: number | null;
  /** The legacy trend reading the rule used (lean + summary). */
  trend: { lean: ComponentLean; summary: string };
  noise: { n: number; method: string } | null;
  /** Set by the look: the code already fired a continuation re-entry for this exit (one fire per exit). */
  fired?: boolean;
}

/**
 * The LEGACY continuation rule, read exactly as the re-entry watch reads it (ReentryWatchService.contextOf / watch;
 * owner re-scope 2026-12-01 option a, controller ruling 2026-12-02): the underlying line's 1-minute raw store bars
 * (already chosen by chooseBars) → trend = trendReading(bars, at, sessionStartOf(optionExchange)), noise =
 * noise15(bars, at, noiseSessionOf(optionExchange)), ref = underlyingAt(bars, exitAt), price = trend.price →
 * decideReentry. So the November paper evidence applies to the same rule. The bars are the raw store the legacy rule
 * builds its 15m / 1h reads from; nothing here decides on a 1m bar by itself.
 * Plan-specific inputs: exit = the newest STATUS→WATCHING event; re-entries of this "original" = plan.reEntriesUsed,
 * capped at min(body.reentry.max, reentriesPerPlan); no universe (any underlying with a line); the day cap and
 * open / in-flight lots are the order gate's (maxPerDay null, openOnUnderlying 0).
 */
export function legacyContinuation(i: {
  plan: TradePlanRow;
  bars1m: readonly Bar1m[];
  optionExchange: string;
  exitAt: Date | null;
  sessionOpen: boolean;
  minutesToClose: number | null;
  reentriesPerPlan: number;
  now: Date;
}): ContinuationRead {
  const original = dirOf(i.plan.direction);
  const trend = trendReading(i.bars1m, i.now, sessionStartOf(i.optionExchange, i.now));
  const noise = noise15(i.bars1m, i.now, noiseSessionOf(i.optionExchange));
  const price = trend.price ?? null;
  const t = { lean: trend.lean, summary: trend.summary };
  const nz = noise ? { n: noise.n, method: noise.method } : null;
  if (!i.exitAt) {
    const verdict: ReentryVerdict = { action: 'WAIT', direction: null, enter: null, category: 'no-exit', move: null, reasons: ['wait: the plan has no exit yet to continue from'] };
    return { verdict, trigger: false, exitAt: null, ref: null, price, trend: t, noise: nz };
  }
  const ref = underlyingAt(i.bars1m, i.exitAt);
  const max = Math.min(fin(i.plan.body?.reentry?.max) ? i.plan.body.reentry.max : 0, i.reentriesPerPlan);
  const verdict = decideReentry(original, {
    at: i.now,
    exitAt: i.exitAt,
    lastReentryExitAt: null,
    inUniverse: true,
    sessionOpen: i.sessionOpen,
    minutesToClose: i.minutesToClose,
    ref,
    price,
    noise,
    trend: t,
    oi: null,
    reentriesForOriginal: i.plan.reEntriesUsed,
    reentriesToday: 0,
    openOnUnderlying: 0,
    caps: { maxPerOriginal: max, maxPerDay: null },
  });
  return { verdict, trigger: verdict.action === 'SIGNAL' && verdict.direction === 'SAME', exitAt: i.exitAt.toISOString(), ref, price, trend: t, noise: nz };
}

export interface PlanPacketInput {
  plan: TradePlanRow;
  events: unknown[];
  legs: unknown[];
  bars: Bar15[];
  n15: number | null;
  underlyingNow: number;
  read: { indicators: unknown; oiRead: unknown; news: unknown; events: unknown };
  legacy: unknown;
  ownerRestingOrder: boolean | null;
  minutesToClose: number | null;
  nowIst: string;
  /** The continuation rule's read (WATCHING plans), shown as the only re-entry trigger. */
  continuation?: unknown;
  /** Where underlyingNow came from (INDEX_FUTURE in the closing-auction window). */
  underlyingNowSource?: string;
}

/**
 * One look's packet: the plan (waits in words), its newest 12 events, open legs, the last 40 CLOSED 15m bars of the
 * underlying (oldest first), N15, the ≥15m market read, the legacy snapshot and barTs = the last closed bar's open.
 */
export function buildPlanPacket(i: PlanPacketInput): Record<string, unknown> {
  const bars = [...i.bars].sort((a, b) => a.ts - b.ts).slice(-PACKET_BARS);
  const last = bars.length ? bars[bars.length - 1] : null;
  const p = i.plan;
  return {
    nowIst: i.nowIst,
    barTs: last ? last.ts : null,
    barIst: last ? istText(last.ts) : null,
    plan: {
      id: p.id,
      underlying: p.underlying,
      direction: p.direction,
      setup: p.setup,
      status: p.status,
      mode: p.mode,
      trackerId: p.trackerId,
      currentSl: p.currentSl,
      currentTargets: p.currentTargets,
      lotsOpen: p.lotsOpen,
      lotsMax: p.lotsMax,
      reEntriesUsed: p.reEntriesUsed,
      validUntil: p.validUntil instanceof Date ? p.validUntil.toISOString() : p.validUntil,
      body: describePlanBody(p.body),
    },
    entryTrigger: {
      rule: 'LEGACY_CONTINUATION',
      note: 'Re-entries are triggered only by the continuation rule (back >= 1 N15 beyond the exit point with the 15m trend). RANGE / TREND_PULLBACK are context only: a RE_ENTER (or WAIT_FOR then RE_ENTER) without a continuation SIGNAL is refused.',
      read: i.continuation ?? null,
    },
    underlyingNow: i.underlyingNow,
    underlyingNowSource: i.underlyingNowSource ?? null,
    n15: i.n15,
    bars15m: bars.map((b) => ({ ts: b.ts, ist: istHm(b.ts), o: b.open, h: b.high, l: b.low, c: b.close })),
    legs: i.legs,
    events: [...i.events].slice(0, PACKET_EVENTS).reverse(),
    market: {
      indicators: keepTimeframesAtLeast15m(i.read?.indicators ?? null),
      oiRead: i.read?.oiRead ?? null,
      news: i.read?.news ?? null,
      events: i.read?.events ?? null,
    },
    legacy: i.legacy ?? null,
    ownerRestingOrder: i.ownerRestingOrder,
    minutesToClose: i.minutesToClose,
  };
}
