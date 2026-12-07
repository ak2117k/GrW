import { Logger } from '@nestjs/common';
import { AngelCallGuards, angelCallGuards, LOGIN_METHODS } from './angel-call-guards';

/**
 * Counts EVERY Angel SmartAPI REST call (2026-12-07), by method and by the app file that asked for it.
 *
 * Angel refused ~60-75% of history calls while the app sent only ~15 history calls a minute; a packet count
 * showed ~100 Angel calls a minute in all, bunched on the :00/:30 seconds, with no log naming who makes them.
 * This logs one summary every 5 minutes: total, refused (403 "exceeding access rate"), Invalid Token, the
 * busiest second, and the top method+caller pairs. Logging only: it never changes, delays or drops a call.
 */
export interface AngelCallCounterDeps {
  now?: () => number;
  log?: (message: string) => void;
  summaryEveryMs?: number;
}

interface Row {
  calls: number;
  refused: number;
  invalidToken: number;
}

/** Methods that are local setters, not REST calls. */
const NOT_CALLS = new Set(['setAccessToken', 'setPublicToken', 'setClientCode', 'setSessionExpiryHook', 'getLoginURL']);

const PLUMBING =
  /angel-call-counter|angel-history-budget|angel-one-adapter|angel-one-auth|user-feed-session|user-feed-manager|per-user-broker-session|angel-throttle|user-historical|historical-priority|smartapi-javascript|node_modules|node:|internal\//;

/** The file (no extension) of the first stack frame outside the broker plumbing. */
export function angelCaller(stack: string | undefined = new Error().stack): string {
  for (const line of (stack ?? '').split('\n').slice(1)) {
    const m = /\(?([^()\s]+?):\d+:\d+\)?\s*$/.exec(line.trim());
    if (!m || PLUMBING.test(m[1])) continue;
    const file = m[1].split(/[\\/]/).pop() ?? '';
    return file.replace(/\.(js|ts|mjs|cjs)$/, '') || 'unknown';
  }
  return 'unknown';
}

/** The SDK never rejects: a 403 resolves to {status:403}, the gateway text, or an AB1021 envelope. */
export function isRefused(r: unknown): boolean {
  if (typeof r === 'string') return /exceeding access rate|too many requests/i.test(r);
  if (!r || typeof r !== 'object') return false;
  const o = r as Record<string, unknown>;
  return o.status === 403 || o.status === 429 || o.errorcode === 'AB1021' || o.errorCode === 'AB1021' ||
    /exceeding access rate|too many requests/i.test(String(o.message ?? ''));
}

export function isInvalidToken(r: unknown): boolean {
  if (!r || typeof r !== 'object') return false;
  const o = r as Record<string, unknown>;
  return o.errorCode === 'AG8001' || o.errorcode === 'AG8001';
}

export class AngelCallCounter {
  private rows = new Map<string, Row>();
  private perSecond = new Map<number, number>();
  private local = new Map<string, number>();
  private windowStart: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly every: number;

  constructor(deps: AngelCallCounterDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
    const logger = new Logger('AngelCalls');
    this.log = deps.log ?? ((m) => logger.log(m));
    this.every = deps.summaryEveryMs ?? 5 * 60_000;
    this.windowStart = this.now();
  }

  /** Books one call; returns the row key for {@link outcome}. */
  call(method: string, caller: string): string {
    this.maybeSummarise();
    const key = `${method} ${caller}`;
    this.row(key).calls += 1;
    const sec = Math.floor(this.now() / 1000);
    this.perSecond.set(sec, (this.perSecond.get(sec) ?? 0) + 1);
    return key;
  }

  /** A call answered locally by a guard (no broker call). */
  blocked(method: string): void {
    this.maybeSummarise();
    this.local.set(method, (this.local.get(method) ?? 0) + 1);
  }

  outcome(key: string, response: unknown): void {
    if (isRefused(response)) this.row(key).refused += 1;
    else if (isInvalidToken(response)) this.row(key).invalidToken += 1;
  }

  private row(key: string): Row {
    let r = this.rows.get(key);
    if (!r) this.rows.set(key, (r = { calls: 0, refused: 0, invalidToken: 0 }));
    return r;
  }

  private maybeSummarise(): void {
    const now = this.now();
    if (now - this.windowStart < this.every) return;
    const rows = [...this.rows.entries()].sort((a, b) => b[1].calls - a[1].calls);
    const total = rows.reduce((s, [, r]) => s + r.calls, 0);
    const refused = rows.reduce((s, [, r]) => s + r.refused, 0);
    const bad = rows.reduce((s, [, r]) => s + r.invalidToken, 0);
    const seconds = [...this.perSecond.values()];
    const peak = seconds.length ? Math.max(...seconds) : 0;
    const over3 = seconds.filter((n) => n > 3).length;
    const minutes = Math.max(1, Math.round((now - this.windowStart) / 60_000));
    const parts = rows.slice(0, 25).map(([k, r]) => {
      const extra = [r.refused ? `${r.refused} refused` : '', r.invalidToken ? `${r.invalidToken} bad-token` : ''].filter(Boolean).join(', ');
      return `${k} ${r.calls}${extra ? ` (${extra})` : ''}`;
    });
    const localTotal = [...this.local.values()].reduce((a, b) => a + b, 0);
    const localText = localTotal
      ? `, ${localTotal} answered locally (${[...this.local.entries()].map(([m, n]) => `${m} ${n}`).join(', ')})`
      : '';
    if (total > 0 || localTotal > 0) {
      this.log(
        `[angel-calls] last ${minutes} min: ${total} calls (${Math.round(total / minutes)}/min), ${refused} refused, ${bad} bad-token, ` +
          `busiest second ${peak}, seconds over 3: ${over3}${localText} — ${parts.join('; ')}`,
      );
    }
    this.rows = new Map();
    this.perSecond = new Map();
    this.local = new Map();
    this.windowStart = now;
  }
}

export const angelCallCounter = new AngelCallCounter();

/** Wraps every REST method of one SmartAPI client so each call is counted. */
export function countInstance(
  inst: Record<string, unknown>,
  counter: AngelCallCounter = angelCallCounter,
  guards: AngelCallGuards = angelCallGuards,
): void {
  for (const name of Object.keys(inst)) {
    const fn = inst[name];
    if (typeof fn !== 'function') continue;
    if (NOT_CALLS.has(name) || LOGIN_METHODS.has(name)) {
      // Local setters and logins: not counted, never guarded; a login ends the client's expired state.
      if (!LOGIN_METHODS.has(name)) continue;
      inst[name] = function login(this: unknown, ...args: unknown[]) {
        try {
          guards.loggedIn(inst);
        } catch {
          /* ignore */
        }
        if (!NOT_CALLS.has(name)) {
          try {
            counter.call(name, angelCaller());
          } catch {
            /* ignore */
          }
        }
        return (fn as (...a: unknown[]) => unknown).apply(this, args);
      };
      continue;
    }
    inst[name] = function counted(this: unknown, ...args: unknown[]) {
      // Guards (angel-call-guards): an expired login off-hours, unpriceable cash symbols. A guard failure
      // must never stop the real call.
      let stripped: Parameters<AngelCallGuards['after']>[3] = [];
      try {
        const g = guards.before(inst, name, args);
        if (g && 'answer' in g) {
          try {
            counter.blocked(name);
          } catch {
            /* ignore */
          }
          return Promise.resolve(g.answer);
        }
        if (g) {
          args = g.args;
          stripped = g.stripped;
        }
      } catch {
        stripped = [];
      }
      let key: string | null = null;
      try {
        key = counter.call(name, angelCaller());
      } catch {
        /* counting must never break a call */
      }
      const out = (fn as (...a: unknown[]) => unknown).apply(this, args);
      if (!out || typeof (out as Promise<unknown>).then !== 'function') return out;
      return (out as Promise<unknown>).then((r) => {
        try {
          if (key) counter.outcome(key, r);
        } catch {
          /* ignore */
        }
        try {
          return guards.after(inst, name, r, stripped);
        } catch {
          return r;
        }
      });
    };
  }
}

/**
 * Replaces the module's SmartAPI constructor with one that counts every client it builds. Compiled code reads
 * `smartapi_javascript_1.SmartAPI` at `new` time, so installing this before the first client is enough.
 */
export function installAngelCallCounter(
  mod: { SmartAPI?: unknown } = require('smartapi-javascript'),
  counter: AngelCallCounter = angelCallCounter,
): boolean {
  const Orig = mod?.SmartAPI as (new (...a: unknown[]) => Record<string, unknown>) & { __counted?: boolean };
  if (typeof Orig !== 'function' || Orig.__counted) return false;
  const Counted = function (this: unknown, ...args: unknown[]) {
    const inst = new Orig(...args);
    countInstance(inst, counter);
    return inst;
  } as unknown as (new (...a: unknown[]) => Record<string, unknown>) & { __counted?: boolean };
  Counted.prototype = Orig.prototype;
  Counted.__counted = true;
  mod.SmartAPI = Counted;
  return true;
}
