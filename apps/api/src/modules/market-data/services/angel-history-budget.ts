import { Logger } from '@nestjs/common';

/**
 * One budget for every broker HISTORY call on an Angel account (2026-12-07).
 *
 * Angel limits getCandleData per account at 3/s, 180/min and 5,000/hour. Two queues used the owner's one
 * account (the shared adapter and the owner's UserFeedSession), each pacing itself to ~2.85/s and neither
 * counting the hour, so after a restart the hour was spent in minutes and ~9 in 10 calls came back
 * "throttled" (DR REDDY's zones never loaded, 7 Dec). Both queues now ask this budget before every call:
 * one gap, one minute window and one hour window per account, with margin. Background work may use only
 * `backgroundShare` of the minute and the hour, so calls for a live trade always find room.
 * It also counts calls by caller and logs one summary every 5 minutes: who spends the allowance.
 */
export interface HistoryLimits {
  gapMs: number;
  perMinute: number;
  perHour: number;
  /** Share of the minute and hour that background (non-live) calls may use. */
  backgroundShare: number;
  summaryEveryMs: number;
}

export const HISTORY_LIMITS: HistoryLimits = {
  gapMs: 400, // 2.5/s against Angel's 3/s
  perMinute: 150, // against 180
  perHour: 4500, // against 5,000
  backgroundShare: 0.8,
  summaryEveryMs: 5 * 60_000,
};

interface CallerCount {
  calls: number;
  live: number;
  throttled: number;
}

interface Account {
  /** Send times in the last hour, oldest first. */
  sent: number[];
  last: number;
}

export interface HistoryBudgetDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  limits?: HistoryLimits;
  /** Off = never waits (still counts). The shared instance is off under jest, so existing suites keep their timing. */
  enforce?: boolean;
}

const HOUR = 3_600_000;
const MINUTE = 60_000;

export class HistoryBudget {
  private readonly accounts = new Map<string, Account>();
  private counts = new Map<string, CallerCount>();
  private windowStart: number;
  private waitedMs = 0;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  private readonly limits: HistoryLimits;
  private readonly enforce: boolean;

  constructor(deps: HistoryBudgetDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const logger = new Logger('HistoryBudget');
    this.log = deps.log ?? ((m) => logger.log(m));
    this.limits = deps.limits ?? HISTORY_LIMITS;
    this.enforce = deps.enforce ?? true;
    this.windowStart = this.now();
  }

  /**
   * Resolves when one more call on `account` keeps it inside every limit, and books that call.
   * The check and the booking happen in one synchronous step, so concurrent waiters can never overshoot.
   */
  async acquire(account: string, opts: { live: boolean; caller: string }): Promise<void> {
    const key = account || 'unknown';
    const a = this.accounts.get(key) ?? { sent: [], last: 0 };
    this.accounts.set(key, a);
    const share = opts.live ? 1 : this.limits.backgroundShare;
    const capMinute = Math.max(1, Math.floor(this.limits.perMinute * share));
    const capHour = Math.max(1, Math.floor(this.limits.perHour * share));
    const started = this.now();
    for (;;) {
      const now = this.now();
      while (a.sent.length && a.sent[0] <= now - HOUR) a.sent.shift();
      let wait = a.last ? a.last + this.limits.gapMs - now : 0;
      if (a.sent.length >= capHour) wait = Math.max(wait, a.sent[a.sent.length - capHour] + HOUR - now);
      const inMinute = a.sent.length - firstAfter(a.sent, now - MINUTE);
      if (inMinute >= capMinute) wait = Math.max(wait, a.sent[a.sent.length - capMinute] + MINUTE - now);
      if (wait <= 0 || !this.enforce) {
        a.sent.push(now);
        a.last = now;
        break;
      }
      await this.sleep(wait);
    }
    this.maybeSummarise(key); // closes the window before this call, which belongs to the next one
    this.waitedMs += this.now() - started;
    const c = this.count(opts.caller);
    c.calls += 1;
    if (opts.live) c.live += 1;
  }

  /** After the call: `throttled` when Angel refused it (data:null / 403). */
  outcome(_account: string, caller: string, throttled: boolean): void {
    if (throttled) this.count(caller).throttled += 1;
  }

  private count(caller: string): CallerCount {
    const k = caller || 'unknown';
    let c = this.counts.get(k);
    if (!c) this.counts.set(k, (c = { calls: 0, live: 0, throttled: 0 }));
    return c;
  }

  private maybeSummarise(key: string): void {
    const now = this.now();
    if (now - this.windowStart < this.limits.summaryEveryMs) return;
    const rows = [...this.counts.entries()];
    const total = rows.reduce((s, [, c]) => s + c.calls, 0);
    const throttled = rows.reduce((s, [, c]) => s + c.throttled, 0);
    const hour = Math.max(0, (this.accounts.get(key)?.sent.length ?? 1) - 1);
    const minutes = Math.round((now - this.windowStart) / MINUTE);
    const parts = rows
      .sort((x, y) => y[1].calls - x[1].calls)
      .slice(0, 15)
      .map(([name, c]) => {
        const extra = [c.live ? `${c.live} live` : '', c.throttled ? `${c.throttled} throttled` : ''].filter(Boolean).join(', ');
        return `${name} ${c.calls}${extra ? ` (${extra})` : ''}`;
      });
    this.log(
      `[history-budget] last ${minutes} min: ${total} calls, ${throttled} throttled, waited ${Math.round(this.waitedMs / 1000)}s ` +
        `(hour ${hour}/${this.limits.perHour}) — ${parts.join('; ')}`,
    );
    this.counts = new Map();
    this.waitedMs = 0;
    this.windowStart = now;
  }
}

/** Index of the first time > t (times sorted ascending). */
function firstAfter(times: number[], t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] > t) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** The process-wide budget both history queues share. */
export const historyBudget = new HistoryBudget({ enforce: process.env.JEST_WORKER_ID === undefined });

const PLUMBING = /angel-history-budget|angel-one-adapter|user-feed-session|user-feed-manager|angel-throttle|user-historical|historical-priority|node_modules|node:|internal\//;

/** The file (no extension) of the first stack frame outside the broker plumbing: who asked for the history. */
export function historyCaller(stack: string | undefined = new Error().stack): string {
  for (const line of (stack ?? '').split('\n').slice(1)) {
    const m = /\(?([^()\s]+?):\d+:\d+\)?\s*$/.exec(line.trim());
    if (!m || PLUMBING.test(m[1])) continue;
    const file = m[1].split(/[\\/]/).pop() ?? '';
    return file.replace(/\.(js|ts|mjs|cjs)$/, '') || 'unknown';
  }
  return 'unknown';
}

/** Angel's SDK never rejects: a refusal resolves to {} / {status:false,data:null}. An empty array is a real answer. */
export function isThrottledHistoryResponse(r: unknown): boolean {
  if (r == null || typeof r !== 'object') return true;
  return (r as { data?: unknown }).data == null;
}
