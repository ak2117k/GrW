import { Logger } from '@nestjs/common';
import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';
import { MCX_HOLIDAYS } from '../../market-data/services/mcx-holidays';

/**
 * Event-risk window (news engine Task 8, plan Global Constraints): "1 trading day before a high-impact event for
 * affected underlyings". In this plan the rule is SHADOW ONLY — nothing here may block or delay an order; callers
 * only record what the rule would have done. Pure: no I/O, no clock.
 *
 * Window for one event dated D (its IST calendar date):
 *   from IST 00:00 of the last trading day before D (weekends and exchange holidays skipped)
 *   to   the event's `startsAt` (exclusive) — or, for an all-day event (results "estimate" dates, board meetings),
 *        to the end of D (IST midnight after D), because the hour is unknown.
 * So an RBI MPC on Fri 4 Dec 10:00 IST covers Thu 3 Dec 00:00 → Fri 4 Dec 09:59:59 IST; a Wednesday event after an
 * NSE holiday on Tuesday reaches back to Monday for NSE underlyings (MCX keeps its own calendar).
 *
 * Trading calendar: NSE = weekday and not in MARKET_HOLIDAYS for NSE/NFO; MCX = weekday and not a full MCX close
 * (MCX_HOLIDAYS 'CLOSED', or a MARKET_HOLIDAYS row naming MCX). Years with no holiday list fall back to weekends only.
 *
 * Affected underlyings (only `impact === 'high'` rows count):
 *   - market scope: US macro kinds (fomc, us_*) → every Indian index + MCX bullion/energy; India macro (rbi_mpc,
 *     india_cpi, budget, anything else market-wide) → Indian indices;
 *   - commodity scope: the event's key family (eia_petroleum CRUDEOIL, eia_natgas NATURALGAS, opec CRUDEOIL);
 *   - company scope (results, board_meeting, …): the company symbol (its key) only;
 *   - expiry scope: never (an expiry is not news risk).
 */

/** The subset of a `market_events` row the window needs. */
export interface RiskEvent {
  id: string;
  kind: string;
  scope: string;
  key: string;
  title: string;
  startsAt: Date;
  allDay: boolean;
  impact: string;
}

export interface EventRiskHit {
  event: RiskEvent;
  startsAt: Date;
}

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

export const INDIA_INDICES: readonly string[] = Object.freeze(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'BANKEX', 'SENSEX50']);
const MCX_MACRO: readonly string[] = Object.freeze(['GOLD', 'SILVER', 'CRUDEOIL', 'NATURALGAS']);
export const US_WIDE: readonly string[] = Object.freeze([...MCX_MACRO, ...INDIA_INDICES]);
/** MCX roots (an underlying in this set uses the MCX calendar). */
const MCX_ROOTS: readonly string[] = Object.freeze(['GOLD', 'SILVER', 'CRUDEOIL', 'NATURALGAS', 'COPPER', 'ZINC', 'ALUMINIUM', 'LEAD', 'NICKEL']);

/** Exact MCX underlying names → their family. Anything else (e.g. the stock GOLDIAM) is its own family. */
const MCX_FAMILY: Readonly<Record<string, string>> = Object.freeze({
  GOLD: 'GOLD', GOLDM: 'GOLD', GOLDPETAL: 'GOLD', GOLDGUINEA: 'GOLD', GOLDTEN: 'GOLD',
  SILVER: 'SILVER', SILVERM: 'SILVER', SILVERMIC: 'SILVER', SILVER100: 'SILVER',
  CRUDEOIL: 'CRUDEOIL', CRUDEOILM: 'CRUDEOIL',
  NATURALGAS: 'NATURALGAS', NATGASMINI: 'NATURALGAS', NATURALGASM: 'NATURALGAS',
  COPPER: 'COPPER', ZINC: 'ZINC', ZINCMINI: 'ZINC', ALUMINIUM: 'ALUMINIUM', ALUMINI: 'ALUMINIUM',
  LEAD: 'LEAD', LEADMINI: 'LEAD', NICKEL: 'NICKEL',
});

/** GOLDM / GOLDPETAL → GOLD, SILVERM / SILVERMIC → SILVER, CRUDEOILM → CRUDEOIL, NATGASMINI → NATURALGAS (exact names only); else upper-cased. */
export function familyOf(underlying: string): string {
  const u = String(underlying ?? '').trim().toUpperCase();
  return MCX_FAMILY[u] ?? u;
}

/** Which holiday lists exist for a year (a missing NSE list or an empty MCX list → weekends-only fallback). */
export function holidayCoverage(year: number): { nse: boolean; mcx: boolean } {
  return { nse: (MARKET_HOLIDAYS[year] ?? []).length > 0, mcx: (MCX_HOLIDAYS[year] ?? []).length > 0 };
}

const calendarLogger = new Logger('EventRiskCalendar');
const warnedYears = new Set<string>();
function warnGapOnce(year: number, exchange: 'MCX' | 'NSE'): void {
  const cov = holidayCoverage(year);
  if (exchange === 'NSE' ? cov.nse : cov.mcx) return;
  const key = `${exchange}:${year}`;
  if (warnedYears.has(key)) return;
  warnedYears.add(key);
  calendarLogger.warn(`[event-risk] no ${exchange} holiday list for ${year} — treating every weekday as a trading day`);
}

export function exchangeOf(underlying: string): 'MCX' | 'NSE' {
  return MCX_ROOTS.includes(familyOf(underlying)) ? 'MCX' : 'NSE';
}

/** Underlying families a high-impact event can move; [] for anything not high or out of scope. */
export function eventAffects(e: Pick<RiskEvent, 'kind' | 'scope' | 'key' | 'impact'>): string[] {
  if (String(e.impact).toLowerCase() !== 'high') return [];
  const kind = String(e.kind).toLowerCase();
  const scope = String(e.scope).toLowerCase();
  if (scope === 'expiry') return [];
  if (scope === 'company') return [familyOf(e.key)];
  if (scope === 'commodity') return kind === 'opec' ? ['CRUDEOIL'] : [familyOf(e.key)];
  if (kind === 'fomc' || kind.startsWith('us_')) return [...US_WIDE];
  return [...INDIA_INDICES];
}

const istYmd = (ms: number): string => new Date(ms + IST_MS).toISOString().slice(0, 10);
/** UTC ms of IST midnight on `ymd`. */
const istMidnight = (ymd: string): number => Date.parse(`${ymd}T00:00:00Z`) - IST_MS;

/** True when `ymd` (IST date) is a trading day on `exchange`. */
export function isTradingDay(ymd: string, exchange: 'MCX' | 'NSE'): boolean {
  const dow = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const year = Number(ymd.slice(0, 4));
  warnGapOnce(year, exchange);
  const listed = (MARKET_HOLIDAYS[year] ?? []).find((h) => h.date === ymd);
  if (exchange === 'MCX') {
    if (listed && (listed.exchanges as readonly string[]).includes('MCX')) return false;
    return !(MCX_HOLIDAYS[year] ?? []).some((h) => h.date === ymd && h.session === 'CLOSED');
  }
  return !(listed && ((listed.exchanges as readonly string[]).includes('NSE') || (listed.exchanges as readonly string[]).includes('NFO')));
}

/** The last trading day strictly before `ymd` (gives up after 15 calendar days and returns the 15th). */
export function previousTradingDay(ymd: string, exchange: 'MCX' | 'NSE'): string {
  let t = istMidnight(ymd);
  for (let i = 0; i < 15; i++) {
    t -= DAY_MS;
    const d = istYmd(t);
    if (isTradingDay(d, exchange)) return d;
  }
  return istYmd(t);
}

/** [from, to) of one event's window for an underlying on `exchange` (UTC ms). */
export function eventRiskWindow(event: Pick<RiskEvent, 'startsAt' | 'allDay'>, exchange: 'MCX' | 'NSE'): { from: number; to: number } {
  const startMs = event.startsAt.getTime();
  const day = istYmd(startMs);
  const from = istMidnight(previousTradingDay(day, exchange));
  const to = event.allDay ? istMidnight(day) + DAY_MS : startMs;
  return { from, to };
}

/**
 * The high-impact event whose window covers `at` for `underlying` (nearest start first), or null.
 * Shadow only: the answer is recorded, never enforced.
 */
export function inEventRiskWindow(underlying: string, at: Date, events: readonly RiskEvent[]): EventRiskHit | null {
  const fam = familyOf(underlying);
  if (!fam) return null;
  const ex = exchangeOf(fam);
  const t = at.getTime();
  if (!Number.isFinite(t)) return null;
  let best: RiskEvent | null = null;
  for (const e of events) {
    if (!(e.startsAt instanceof Date) || !Number.isFinite(e.startsAt.getTime())) continue;
    if (!eventAffects(e).includes(fam)) continue;
    const w = eventRiskWindow(e, ex);
    if (t < w.from || t >= w.to) continue;
    if (!best || e.startsAt.getTime() < best.startsAt.getTime()) best = e;
  }
  return best ? { event: best, startsAt: best.startsAt } : null;
}
