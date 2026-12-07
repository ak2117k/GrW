import { Logger } from '@nestjs/common';

/**
 * Two guards on every Angel SmartAPI client (2026-12-07), applied by the call counter's wrapper.
 *
 * 1. EXPIRED LOGIN, outside market hours only. Angel's session ends at midnight; nothing renewed it over the
 *    weekend, so background jobs kept calling with the dead login from Fri 00:00 to Mon 08:40 (4,460 history
 *    + 1,357 quote calls, every one "Invalid Token" AG8001). Now, once a client gets AG8001 on a weekend or
 *    before 08:30 IST, its calls are answered locally with that same AG8001 answer (no broker call) until a
 *    new login on it, with one real probe every 30 min. During market hours it never blocks anything.
 *
 * 2. UNPRICEABLE CASH SYMBOLS. Two old swing entries (BODALCHEM 25017, BLISSGVS 19265) stay open, so their
 *    price is asked every 5 s all day, and Angel answers AB4030 "Unable to fetch market data" every time.
 *    Now an NSE/BSE cash token Angel has refused with AB4030 twice is left out of marketData requests for
 *    30 min (then one probe); the caller still sees it in `data.unfetched` with the same AB4030 reason, exactly
 *    as Angel reports it. F&O, MCX and every other exchange are never touched.
 */
export interface GuardDeps {
  now?: () => number;
  log?: (m: string) => void;
}

const PROBE_MS = 30 * 60_000;
const UNPRICEABLE_AFTER = 2;
const CASH_EXCHANGES = new Set(['NSE', 'BSE']);
/** Calls that set up or renew a login: never blocked, and they clear the expired state. */
export const LOGIN_METHODS = new Set(['generateSession', 'generateToken', 'setAccessToken', 'setPublicToken', 'setClientCode', 'logout']);

export const EXPIRED_LOGIN_RESPONSE = Object.freeze({ success: false, message: 'Invalid Token', errorCode: 'AG8001', data: null });

/** Weekend (Sat/Sun IST) or before 08:30 IST: no exchange is trading, no live position can need the broker. */
export function isOffHours(ms: number): boolean {
  const ist = new Date(ms + 330 * 60_000);
  const day = ist.getUTCDay();
  if (day === 0 || day === 6) return true;
  return ist.getUTCHours() * 60 + ist.getUTCMinutes() < 8 * 60 + 30;
}

function isInvalidToken(r: unknown): boolean {
  if (!r || typeof r !== 'object') return false;
  const o = r as Record<string, unknown>;
  return o.errorCode === 'AG8001' || o.errorcode === 'AG8001';
}

interface Unpriceable {
  refusals: number;
  until: number;
  exchange: string;
  token: string;
}

export class AngelCallGuards {
  private readonly expired = new WeakMap<object, { lastProbe: number }>();
  private readonly unpriceable = new Map<string, Unpriceable>();
  private readonly now: () => number;
  private readonly log: (m: string) => void;

  constructor(deps: GuardDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
    const logger = new Logger('AngelGuards');
    this.log = deps.log ?? ((m) => logger.warn(m));
  }

  /** A login call on `client`: its expired state ends. */
  loggedIn(client: object): void {
    this.expired.delete(client);
  }

  /**
   * Before a call. Returns a local answer to give INSTEAD of calling Angel, or null to call. May return
   * replacement args (unpriceable tokens left out) via `args`.
   */
  before(client: object, method: string, args: unknown[]): { answer: unknown } | { args: unknown[]; stripped: Unpriceable[] } | null {
    const now = this.now();
    const dead = this.expired.get(client);
    if (dead) {
      if (!isOffHours(now)) {
        this.expired.delete(client); // market hours: never block
      } else if (now - dead.lastProbe < PROBE_MS) {
        return { answer: EXPIRED_LOGIN_RESPONSE };
      } else {
        dead.lastProbe = now; // one real probe
      }
    }
    if (method !== 'marketData') return null;
    const p = args[0] as { exchangeTokens?: Record<string, unknown> } | undefined;
    if (!p || typeof p !== 'object' || !p.exchangeTokens || typeof p.exchangeTokens !== 'object') return null;
    const stripped: Unpriceable[] = [];
    const kept: Record<string, string[]> = {};
    let any = false;
    for (const [exchange, list] of Object.entries(p.exchangeTokens)) {
      const tokens = Array.isArray(list) ? list.map(String) : [];
      const keep: string[] = [];
      for (const token of tokens) {
        const u = CASH_EXCHANGES.has(exchange) ? this.unpriceable.get(`${exchange}:${token}`) : undefined;
        if (u && u.refusals >= UNPRICEABLE_AFTER && now < u.until) stripped.push(u);
        else keep.push(token);
      }
      if (keep.length) {
        kept[exchange] = keep;
        any = true;
      }
    }
    if (stripped.length === 0) return null;
    if (!any) {
      return {
        answer: { status: true, message: 'SUCCESS', errorcode: '', data: { fetched: [], unfetched: stripped.map(unfetchedRow) } },
      };
    }
    return { args: [{ ...p, exchangeTokens: kept }, ...args.slice(1)], stripped };
  }

  /** After a real answer. `stripped` = tokens left out of this call: they are added back as unfetched. */
  after(client: object, method: string, r: unknown, stripped: Unpriceable[] = []): unknown {
    const now = this.now();
    if (isInvalidToken(r) && isOffHours(now) && !this.expired.has(client)) {
      this.expired.set(client, { lastProbe: now });
      this.log(`[angel-guards] login expired (Invalid Token) outside market hours — this client's calls answered locally until a new login (one probe per 30 min)`);
    }
    if (method !== 'marketData' || !r || typeof r !== 'object') return r;
    const data = (r as { data?: unknown }).data as { fetched?: unknown[]; unfetched?: unknown[] } | null | undefined;
    if (!data || typeof data !== 'object') return r;
    for (const row of Array.isArray(data.fetched) ? data.fetched : []) {
      const o = row as Record<string, unknown>;
      const key = `${String(o.exchange ?? '')}:${String(o.symbolToken ?? o.symboltoken ?? '')}`;
      this.unpriceable.delete(key);
    }
    for (const row of Array.isArray(data.unfetched) ? data.unfetched : []) {
      const o = row as Record<string, unknown>;
      const exchange = String(o.exchange ?? '');
      const token = String(o.symbolToken ?? o.symboltoken ?? '');
      if (!CASH_EXCHANGES.has(exchange) || !token || (o.errorCode ?? o.errorcode) !== 'AB4030') continue;
      const key = `${exchange}:${token}`;
      const u = this.unpriceable.get(key) ?? { refusals: 0, until: 0, exchange, token };
      u.refusals += 1;
      if (u.refusals >= UNPRICEABLE_AFTER) {
        u.until = now + PROBE_MS;
        this.log(`[angel-guards] ${key} cannot be priced by Angel (AB4030 x${u.refusals}) — left out of price requests for 30 min`);
      }
      this.unpriceable.set(key, u);
    }
    if (stripped.length) data.unfetched = [...(Array.isArray(data.unfetched) ? data.unfetched : []), ...stripped.map(unfetchedRow)];
    return r;
  }
}

function unfetchedRow(u: Unpriceable): Record<string, string> {
  return { exchange: u.exchange, symbolToken: u.token, message: 'Unable to fetch market data', errorCode: 'AB4030' };
}

export const angelCallGuards = new AngelCallGuards();
