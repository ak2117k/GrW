import { Logger } from '@nestjs/common';

/**
 * One budget for every broker HISTORY call on an Angel account (2026-12-07).
 *
 * Two queues use the owner's one account (the shared adapter and the owner's UserFeedSession); both ask this
 * budget before every call: one gap, one minute window and one hour window per account. Background work may
 * use only `backgroundShare` of the minute and the hour, so calls for a live trade always find room.
 * It also counts calls by caller and logs one summary every 5 minutes: who spends the allowance.
 *
 * 7 Dec, every Angel call counted ([angel-calls]): quotes were never refused, history was — Angel ACCEPTS
 * only ~12-14 history calls a minute on this account (not its published 180), we sent ~40 and 2 in 3 were
 * refused, live trades' calls among them. So now:
 * - 15 a minute in all; background at most 60% of it, so a live trade always has >= 6 a minute of its own;
 * - after a refusal, BACKGROUND calls pause for a minute (live calls never pause);
 * - a background call that would have to wait more than a few seconds is SHED: not sent, the caller gets
 *   the same "throttled" answer Angel's refusal gives (SHED_HISTORY_RESPONSE), which every caller already
 *   handles. A live call is never shed.
 */
export interface HistoryLimits {
  gapMs: number;
  perMinute: number;
  perHour: number;
  /** Share of the minute and hour that background (non-live) calls may use. */
  backgroundShare: number;
  summaryEveryMs: number;
  /** A background call that would wait longer than this is shed. Unset = never shed. */
  maxBackgroundWaitMs?: number;
  /** After a refusal, background calls on that account pause this long. Unset = no pause. */
  refusalPauseMs?: number;
}

export const HISTORY_LIMITS: HistoryLimits = {
  gapMs: 400,
  perMinute: 15,
  perHour: 900,
  backgroundShare: 0.6,
  summaryEveryMs: 5 * 60_000,
  maxBackgroundWaitMs: 3_000,
  refusalPauseMs: 60_000,
};

interface CallerCount {
  calls: number;
  live: number;
  throttled: number;
  shed: number;
}

interface Account {
  /** Send times in the last hour, oldest first. */
  sent: number[];
  last: number;
  /** Background calls wait (or are shed) until this time; set by a refusal. */
  pausedUntil: number;
}

export interface HistoryBudgetDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  limits?: HistoryLimits;
  /** Off = never waits and never sheds (still counts). The shared instance is off under jest. */
  enforce?: boolean;
}

const HOUR = 3_600_000;
const MINUTE = 60_000;

export class HistoryBudget {
  private readonly accounts = new Map<string, Account>();
  private counts = new Map<string, CallerCount>();
  private windowStart: number;
  private waitedMs = 0;
  private shed = 0;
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
   * Resolves true when one more call on `account` keeps it inside every limit, and books that call.
   * The check and the booking happen in one synchronous step, so concurrent waiters can never overshoot.
   * Resolves false (nothing booked: do NOT send) when a BACKGROUND call would wait past maxBackgroundWaitMs.
   * A live call always resolves true.
   */
  async acquire(account: string, opts: { live: boolean; caller: string }): Promise<boolean> {
    const key = account || 'unknown';
    const a = this.account(key);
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
      if (!opts.live && a.pausedUntil > now) wait = Math.max(wait, a.pausedUntil - now);
      if (!opts.live && this.enforce && wait > (this.limits.maxBackgroundWaitMs ?? Infinity)) {
        this.maybeSummarise(key);
        this.shed += 1;
        this.count(opts.caller).shed += 1;
        return false;
      }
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
    return true;
  }

  /** After the call: `throttled` when Angel refused it (data:null / 403). A refusal pauses background calls. */
  outcome(account: string, caller: string, throttled: boolean): void {
    if (!throttled) return;
    this.count(caller).throttled += 1;
    const pause = this.limits.refusalPauseMs ?? 0;
    if (pause > 0) {
      const a = this.account(account || 'unknown');
      a.pausedUntil = Math.max(a.pausedUntil, this.now() + pause);
    }
  }

  private account(key: string): Account {
    let a = this.accounts.get(key);
    if (!a) this.accounts.set(key, (a = { sent: [], last: 0, pausedUntil: 0 }));
    return a;
  }

  private count(caller: string): CallerCount {
    const k = caller || 'unknown';
    let c = this.counts.get(k);
    if (!c) this.counts.set(k, (c = { calls: 0, live: 0, throttled: 0, shed: 0 }));
    return c;
  }

  private maybeSummarise(key: string): void {
    const now = this.now();
    if (now - this.windowStart < this.limits.summaryEveryMs) return;
    const rows = [...this.counts.entries()];
    const total = rows.reduce((s, [, c]) => s + c.calls, 0);
    const throttled = rows.reduce((s, [, c]) => s + c.throttled, 0);
    const hour = this.accounts.get(key)?.sent.length ?? 0;
    const minutes = Math.round((now - this.windowStart) / MINUTE);
    const parts = rows
      .sort((x, y) => y[1].calls + y[1].shed - (x[1].calls + x[1].shed))
      .slice(0, 15)
      .map(([name, c]) => {
        const extra = [c.live ? `${c.live} live` : '', c.throttled ? `${c.throttled} throttled` : '', c.shed ? `${c.shed} shed` : '']
          .filter(Boolean)
          .join(', ');
        return `${name} ${c.calls}${extra ? ` (${extra})` : ''}`;
      });
    this.log(
      `[history-budget] last ${minutes} min: ${total} calls, ${throttled} throttled, ${this.shed} shed (not sent), ` +
        `waited ${Math.round(this.waitedMs / 1000)}s (hour ${hour}/${this.limits.perHour}) — ${parts.join('; ')}`,
    );
    this.counts = new Map();
    this.waitedMs = 0;
    this.shed = 0;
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

/** What a shed (not sent) background call resolves to: the same shape as Angel's own refusal. */
export const SHED_HISTORY_RESPONSE = Object.freeze({
  status: false,
  // "exceed" makes throwForMissingData classify it as a throttle, exactly like Angel's refusal.
  message: 'access rate exceeded (local history budget): background call not sent',
  errorcode: 'LOCAL_BUDGET',
  data: null,
});

const PLUMBING = /angel-history-budget|angel-history-cache|angel-one-adapter|user-feed-session|user-feed-manager|angel-throttle|user-historical|historical-priority|node_modules|node:|internal\//;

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
