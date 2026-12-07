import { Logger } from '@nestjs/common';

/**
 * One memory of Angel getCandleData answers, shared by every history caller on an account (2026-12-07).
 *
 * The call counter showed ~40 history calls a minute, many the same symbol and chart again within minutes
 * (desk manager, AI setups, message reader, news engine and S/R evidence each asking for themselves), while
 * Angel accepts ~12-14 a minute. Here:
 * - a BACKGROUND request is answered from an earlier answer when that answer covers the window: today's
 *   bars at most FRESH_MS old, a window wholly in the past for PAST_MS;
 * - identical requests in flight at the same time share one broker call;
 * - a LIVE request (a real open position / an interactive chart) is NEVER answered from memory: it always
 *   goes to Angel, and its answer is stored for the background callers.
 * Only real answers (data is an array, empty included) are stored; a refusal never is.
 */
export interface CandleParams {
  exchange: string;
  symboltoken: string;
  interval: string;
  /** Angel's "YYYY-MM-DD HH:mm", IST. */
  fromdate: string;
  todate: string;
}

interface Entry {
  fromMs: number;
  toMs: number;
  fetchedAt: number;
  rows: unknown[];
  response: Record<string, unknown>;
}

export interface HistoryCacheDeps {
  now?: () => number;
  log?: (m: string) => void;
  /** Off = every request goes to `send` (no memory, no sharing). The shared instance is off under jest. */
  enabled?: boolean;
}

const FRESH_MS = 2 * 60_000;
const PAST_MS = 30 * 60_000;
/** A window ending this long before it was fetched is complete: no bar in it can still change. */
const SETTLED_MS = 20 * 60_000;
const MAX_ENTRIES = 3000;
const SUMMARY_MS = 5 * 60_000;

/** "YYYY-MM-DD HH:mm" (IST) → epoch ms; NaN when it does not parse. */
export function angelIstMs(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s ?? '').trim());
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - 330 * 60_000;
}

function rowMs(row: unknown): number {
  const ts = Array.isArray(row) ? row[0] : (row as { timestamp?: unknown } | null)?.timestamp;
  return typeof ts === 'number' ? ts : Date.parse(String(ts));
}

export class HistoryCache {
  private readonly entries = new Map<string, Entry[]>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private size = 0;
  private hits = 0;
  private shared = 0;
  private misses = 0;
  private windowStart: number;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private readonly enabled: boolean;

  constructor(deps: HistoryCacheDeps = {}) {
    this.enabled = deps.enabled ?? true;
    this.now = deps.now ?? (() => Date.now());
    const logger = new Logger('HistoryCache');
    this.log = deps.log ?? ((m) => logger.log(m));
    this.windowStart = this.now();
  }

  /**
   * Answers `p` from memory when allowed, else runs `send` (the queued broker call) once for all identical
   * concurrent requests and stores a real answer. Never throws on its own; `send`'s errors pass through.
   */
  async fetch(account: string, p: CandleParams, live: boolean, send: () => Promise<unknown>): Promise<unknown> {
    if (!this.enabled) return send();
    this.maybeSummarise();
    const fromMs = angelIstMs(p.fromdate);
    const toMs = angelIstMs(p.todate);
    const series = `${account || 'unknown'}|${p.exchange}|${p.symboltoken}|${p.interval}`;
    const exact = `${series}|${p.fromdate}|${p.todate}`;
    const usable = Number.isFinite(fromMs) && Number.isFinite(toMs) && fromMs <= toMs;

    if (!live && usable) {
      const hit = this.lookup(series, fromMs, toMs);
      if (hit) {
        this.hits += 1;
        return hit;
      }
    }
    const pending = this.inflight.get(exact);
    if (pending && !live) {
      this.shared += 1;
      return pending;
    }
    this.misses += 1;
    const run = send().then((r) => {
      if (usable) this.store(series, fromMs, toMs, r);
      return r;
    });
    this.inflight.set(exact, run);
    const clear = () => {
      if (this.inflight.get(exact) === run) this.inflight.delete(exact);
    };
    run.then(clear, clear);
    return run;
  }

  private lookup(series: string, fromMs: number, toMs: number): Record<string, unknown> | null {
    const list = this.entries.get(series);
    if (!list) return null;
    const now = this.now();
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      const age = now - e.fetchedAt;
      const settled = e.toMs <= e.fetchedAt - SETTLED_MS;
      if (age > (settled ? PAST_MS : FRESH_MS)) continue;
      if (e.fromMs > fromMs) continue;
      // The request may reach past the stored end only when the stored answer itself reached "now" and is fresh.
      if (toMs > e.toMs && !(e.toMs >= e.fetchedAt - 60_000 && age <= FRESH_MS && toMs <= now)) continue;
      const rows = e.rows.filter((r) => {
        const t = rowMs(r);
        return Number.isFinite(t) && t >= fromMs && t <= toMs;
      });
      return { ...e.response, data: rows };
    }
    return null;
  }

  private store(series: string, fromMs: number, toMs: number, r: unknown): void {
    if (!r || typeof r !== 'object' || !Array.isArray((r as { data?: unknown }).data)) return;
    const now = this.now();
    const list = (this.entries.get(series) ?? []).filter((e) => now - e.fetchedAt <= PAST_MS);
    this.size -= this.entries.get(series)?.length ?? 0;
    const rows = (r as { data: unknown[] }).data;
    list.push({ fromMs, toMs, fetchedAt: now, rows, response: r as Record<string, unknown> });
    while (list.length > 6) list.shift();
    this.entries.delete(series); // re-insert: Map order = least recently stored first
    this.entries.set(series, list);
    this.size += list.length;
    while (this.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.size -= this.entries.get(oldest.value)?.length ?? 0;
      this.entries.delete(oldest.value);
    }
  }

  private maybeSummarise(): void {
    const now = this.now();
    if (now - this.windowStart < SUMMARY_MS) return;
    const total = this.hits + this.shared + this.misses;
    if (total > 0) {
      this.log(
        `[history-cache] last ${Math.round((now - this.windowStart) / 60_000)} min: ${total} requests, ` +
          `${this.hits} from memory, ${this.shared} shared an in-flight call, ${this.misses} went to the broker queue`,
      );
    }
    this.hits = 0;
    this.shared = 0;
    this.misses = 0;
    this.windowStart = now;
  }
}

/** The process-wide cache both history queues share. */
export const historyCache = new HistoryCache({ enabled: process.env.JEST_WORKER_ID === undefined });
