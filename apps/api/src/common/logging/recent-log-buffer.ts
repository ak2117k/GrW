import { ConsoleLogger } from '@nestjs/common';
import { redactBrokerLogLine } from '../utils/broker-error-log';
import { redactSecretsInText } from '../utils/redact-secret-path';

/**
 * In-process ring buffer of the most recent warn/error log lines (ops manager Task 6, spec §5).
 *
 * WHY: container logs are wiped on each deploy and the VPS has no log store, so the ops diagnosis reads the evidence
 * from here. Lines are redacted on the way in (the app's redactors + `token=` / `key=` / `Bearer ` masks) and capped
 * at {@link RECENT_LOG_LINE_MAX} chars; at most {@link RECENT_LOG_CAPACITY} lines are kept (O(1) per line).
 *
 * TOTAL: recording never throws and never blocks logging — every path is wrapped, a failure drops the line.
 */

export const RECENT_LOG_CAPACITY = 2000;
export const RECENT_LOG_LINE_MAX = 400;
/**
 * Input longer than this is cut before redaction, so the regex work per warn/error line is bounded (every quantifier
 * below is bounded too). The tail is beyond the stored 400-char cap anyway.
 */
const PRE_REDACT_MAX = 1000;
const CONTEXT_MAX = 100;

export type RecentLogLevel = 'warn' | 'error' | 'fatal';

export interface RecentLogLine {
  at: string;
  level: RecentLogLevel;
  context: string | null;
  message: string;
}

/**
 * `name=value`, `name: 'two words'`, `"name":"value"` for secret-ish names, incl. prefixed forms (`--password`,
 * `DB-PASSWORD`, `client_secret`, `userpin`) and Angel client codes. A quoted value is masked whole (spaces too).
 */
const KEY_VALUE =
  /\b([A-Za-z_-]{0,40}(?:token|key|secret|password|pin|totp|client_?code))(['"]?\s{0,5}[=:]\s{0,5})(?:"([^"\n]{0,500})"|'([^'\n]{0,500})'|([^\s&"',;}]{1,500}))/gi;
const BASIC_AUTH = /\bBasic\s{1,5}[A-Za-z0-9+/=._-]{4,500}/g;
const TELEGRAM_BOT_TOKEN = /bot\d{6,12}:[A-Za-z0-9_-]{30,100}/g;
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g;

/**
 * Lines that carry a request URL (`GET /api/...`, Nest's `Cannot POST /...`): the path is caller-controlled text,
 * so such a line is never handed to the model.
 */
const REQUEST_URL_LINE = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/|\bCannot\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/;
/** A Node stack string (`\n    at fn (file:1:1)`), which Nest passes as the param before the context. */
const STACK = /\n\s+at\s/;

/**
 * `token=26000` is an instrument token (diagnosis evidence, not a secret): an all-digit value after a `…token` name
 * is kept. Digits after `pin` / `totp` / `key` are still masked.
 */
function maskKeyValue(match: string, name: string, sep: string, dq?: string, sq?: string, bare?: string): string {
  const value = dq ?? sq ?? bare ?? '';
  if (/token$/i.test(name) && /^\d{1,10}$/.test(value)) return match;
  const masked = dq !== undefined ? '"<redacted>"' : sq !== undefined ? "'<redacted>'" : '<redacted>';
  return `${name}${sep}${masked}`;
}

/** Real HTTP 4xx status codes (RFC 9110 + common registered ones). */
const HTTP_4XX = new Set([400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417, 418, 421, 422, 423, 424, 425, 426, 428, 429, 431, 451]);
/** A status token: `status 404`, `statusCode: 404`, or the code right after `METHOD /path`. */
const STATUS_TOKEN = /\bstatus(?:Code)?\s{0,3}[:=]?\s{0,3}(\d{3})\b|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s{1,3}\S{1,1000}\s{1,3}(\d{3})\b/i;
/** HttpExceptionFilter's line: `${method} ${url} ${status} - ${message}`. */
const FILTER_LINE = /^([A-Z]{3,7}) \S{1,1000} (\d{3})(\b[\s\S]*)$/;

function http4xxStatus(raw: string): boolean {
  const m = STATUS_TOKEN.exec(raw);
  const code = m ? Number(m[1] ?? m[2]) : NaN;
  return HTTP_4XX.has(code);
}

/**
 * HttpExceptionFilter lines: a 4xx is a caller's mistake (and its path is caller-controlled) → dropped. A >= 500 is
 * kept with the URL replaced by `<path>`. An unparseable line is dropped.
 */
function filterLine(raw: string): string | null {
  const m = FILTER_LINE.exec(raw);
  if (!m || Number(m[2]) < 500) return null;
  return `${m[1]} <path> ${m[2]}${m[3]}`;
}

/** One log text with credentials masked. Pure and total. */
export function redactLogLine(text: string): string {
  try {
    return redactSecretsInText(redactBrokerLogLine(String(text)))
      .replace(TELEGRAM_BOT_TOKEN, 'bot<redacted>')
      .replace(BASIC_AUTH, 'Basic <redacted>')
      .replace(EMAIL, '<email>')
      .replace(KEY_VALUE, maskKeyValue);
  } catch {
    return '<unredactable line dropped>';
  }
}

function textOf(message: unknown): string {
  if (typeof message === 'string') return message;
  if (message instanceof Error) return `${message.name}: ${message.message}`;
  if (message === undefined) return 'undefined';
  try {
    return JSON.stringify(message) ?? String(message);
  } catch {
    return String(message);
  }
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export class RecentLogBuffer {
  private readonly ring: (RecentLogLine | undefined)[];
  private next = 0;
  private size = 0;

  constructor(
    private readonly capacity: number = RECENT_LOG_CAPACITY,
    private readonly lineMax: number = RECENT_LOG_LINE_MAX,
  ) {
    this.ring = new Array(Math.max(1, capacity));
  }

  push(level: RecentLogLevel, message: unknown, context?: string | null): void {
    try {
      let raw = textOf(message).slice(0, PRE_REDACT_MAX);
      // Request errors carry caller-controlled text. HttpExceptionFilter: 4xx dropped, >= 500 kept without its URL.
      // ExceptionsHandler: dropped only when its status token is a real HTTP 4xx (not any 4xx-looking number).
      if (context === 'HttpExceptionFilter') {
        const kept = filterLine(raw);
        if (kept === null) return;
        raw = kept;
      } else if (context === 'ExceptionsHandler' && http4xxStatus(raw)) {
        return;
      }
      const msg = redactLogLine(raw).slice(0, this.lineMax);
      const ctx = typeof context === 'string' && context ? redactLogLine(context.slice(0, CONTEXT_MAX)) : null;
      this.ring[this.next] = { at: new Date().toISOString(), level, context: ctx, message: msg };
      this.next = (this.next + 1) % this.ring.length;
      if (this.size < this.ring.length) this.size++;
    } catch {
      /* never break logging */
    }
  }

  /** All kept lines, oldest first. */
  lines(): RecentLogLine[] {
    const out: RecentLogLine[] = [];
    const start = (this.next - this.size + this.ring.length) % this.ring.length;
    for (let i = 0; i < this.size; i++) {
      const l = this.ring[(start + i) % this.ring.length];
      if (l) out.push(l);
    }
    return out;
  }

  /**
   * The newest `limit` lines (oldest first) whose message or context contains any key, compared on lowercase
   * letters/digits only (`market-data` matches `MarketDataGateway`). Keys under 3 such chars are ignored. A line that
   * carries a request URL is never returned (its path is caller-controlled).
   */
  matching(keys: readonly string[], limit: number): RecentLogLine[] {
    const ks = [...new Set(keys.map(norm).filter((k) => k.length >= 3))];
    if (ks.length === 0 || limit <= 0) return [];
    const hits = this.lines().filter((l) => {
      if (REQUEST_URL_LINE.test(l.message)) return false;
      const hay = norm(`${l.context ?? ''} ${l.message}`);
      return ks.some((k) => hay.includes(k));
    });
    return hits.slice(-limit);
  }
}

/** The process-wide buffer: fed by {@link RecordingConsoleLogger} (main.ts), read by the ops diagnosis. */
export const recentLogBuffer = new RecentLogBuffer();

/**
 * The context argument Nest passes last (`warn(msg, ctx)` / `error(msg, stack, ctx)`). A lone stack string
 * (`error(msg, stack)`) is not a context; stacks are never stored.
 */
function contextOf(params: unknown[]): string | null {
  const last = params[params.length - 1];
  return typeof last === 'string' && !STACK.test(last) ? last : null;
}

/**
 * Nest's own ConsoleLogger, plus a copy of every warn/error/fatal line into the buffer. Printing is unchanged; the copy
 * runs after the print and is fully guarded, so a buffer fault can neither throw nor drop a printed line.
 */
export class RecordingConsoleLogger extends ConsoleLogger {
  constructor(private readonly buffer: RecentLogBuffer = recentLogBuffer) {
    super();
  }

  override warn(message: unknown, ...optionalParams: unknown[]): void {
    super.warn(message, ...(optionalParams as [string?]));
    this.record('warn', message, optionalParams);
  }

  override error(message: unknown, ...optionalParams: unknown[]): void {
    super.error(message, ...(optionalParams as [string?]));
    this.record('error', message, optionalParams);
  }

  override fatal(message: unknown, ...optionalParams: unknown[]): void {
    super.fatal(message, ...(optionalParams as [string?]));
    this.record('fatal', message, optionalParams);
  }

  private record(level: RecentLogLevel, message: unknown, params: unknown[]): void {
    try {
      this.buffer.push(level, message, contextOf(params) ?? this.context ?? null);
    } catch {
      /* never break logging */
    }
  }
}
