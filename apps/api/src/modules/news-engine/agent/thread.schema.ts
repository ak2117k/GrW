import type { ThreadView } from '../domain/news-engine.types';

/**
 * Output schema + validator of the thread agent (news engine Task 5, spec §4).
 *
 * The reply is strict about shape (an unusable reply throws, so no view is written — never a fake one) and per-item
 * lenient: an item that breaks a rule is dropped with a reason (kept in the view's `raw`) and the rest stay.
 * Rules (plan Global Constraints): underlyings must be tradeable F&O/MCX names (sectors map BANKS → BANKNIFTY,
 * FINANCIALS → FINNIFTY, else dropped); probability clamped to 0.5–0.95; horizonEnd never past the thread window,
 * and an event-linked thread's views hold until event + settle.
 *
 * Vertex rejects `type: [..]` combined with `enum`, so every enum here is on a single-type node.
 */

export const PROBABILITY_MIN = 0.5;
export const PROBABILITY_MAX = 0.95;
export const THREAD_VIEWS_MAX = 6;
const REASONS_MAX = 5;
/** Free text the model writes (reasons, summary) is clipped and stored as data only. */
export const REASON_MAX = 200;
export const SUMMARY_MAX = 200;

export const DIRECTIONS = ['UP', 'DOWN'] as const;
export const MOVE_BANDS = ['SMALL', 'MEDIUM', 'LARGE'] as const;

export const THREAD_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['importance', 'summary', 'views'],
  properties: {
    importance: { type: 'integer' },
    summary: { type: 'string' },
    views: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['underlying', 'direction', 'probability', 'moveBand', 'horizonEnd', 'pricedIn', 'reasons'],
        properties: {
          underlying: { type: 'string' },
          direction: { type: 'string', enum: [...DIRECTIONS] },
          probability: { type: 'number' },
          moveBand: { type: 'string', enum: [...MOVE_BANDS] },
          horizonEnd: { type: 'string' },
          pricedIn: { type: 'number' },
          reasons: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
} as const;

/** Sector / index aliases → the tradeable index (plan: BANKS → BANKNIFTY, FINANCIALS → FINNIFTY). */
const ALIASES: Readonly<Record<string, string>> = Object.freeze({
  BANKS: 'BANKNIFTY',
  BANK: 'BANKNIFTY',
  BANKING: 'BANKNIFTY',
  'NIFTY BANK': 'BANKNIFTY',
  'BANK NIFTY': 'BANKNIFTY',
  FINANCIALS: 'FINNIFTY',
  'FINANCIAL SERVICES': 'FINNIFTY',
  'NIFTY FIN SERVICE': 'FINNIFTY',
  'NIFTY FINANCIAL SERVICES': 'FINNIFTY',
  'NIFTY 50': 'NIFTY',
  NIFTY50: 'NIFTY',
});

/** Upper-cased, trimmed, single-spaced; sector aliases mapped to their index. */
export function normaliseUnderlying(raw: string): string {
  const u = String(raw ?? '').trim().toUpperCase().replace(/\s+/g, ' ');
  return ALIASES[u] ?? u;
}

/** Drop reason of a view on an underlying grading cannot price (final fix I4). */
export const UNPRICED_REASON = 'no stored price line in the last 2 sessions: context only, not graded';

export interface ThreadReplyContext {
  /** Tradeable F&O / MCX underlying names (upper case). */
  tradeable: ReadonlySet<string>;
  /** The thread's allowedUnderlyings (what the prompt offered); an underlying must be in both sets. */
  allowed: ReadonlySet<string>;
  /**
   * Underlyings with a stored price line in the last 2 sessions (CandleGradeMarket.recentlyPriced). When given, any
   * other underlying is context only: dropped with UNPRICED_REASON, so no view is stored that could only close
   * 'no-data'. Absent = not read (no such drop).
   */
  priced?: ReadonlySet<string> | null;
  madeAt: Date;
  /** Thread window end: every horizonEnd is capped here. */
  windowEnd: Date;
  /** Event + settle of the linked event: when set, every view holds until exactly here. */
  eventHorizon: Date | null;
}

export interface ThreadReply {
  /** Thread-level importance 0–100; null when the reply gave none. */
  importance: number | null;
  summary: string;
  views: ThreadView[];
  dropped: Array<{ underlying: string; reason: string }>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Extracts the one JSON object of a reply (tolerates a ```json fence). Throws when there is none. */
export function extractJsonObject(text: string): unknown {
  const t = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object in the reply');
  return JSON.parse(t.slice(start, end + 1));
}

/** The reply as validated ThreadViews. Throws when the reply is not an object with a `views` array. */
export function validateThreadReply(raw: unknown, ctx: ThreadReplyContext): ThreadReply {
  if (!isObj(raw)) throw new Error('reply is not an object');
  if (!Array.isArray(raw.views)) throw new Error('views missing');
  const imp = num(raw.importance);
  const importance = Number.isFinite(imp) ? Math.round(clamp(imp, 0, 100)) : null;
  const summary = typeof raw.summary === 'string' ? cut(raw.summary.trim(), SUMMARY_MAX) : '';

  const views: ThreadView[] = [];
  const dropped: ThreadReply['dropped'] = [];
  const seen = new Set<string>();
  for (const it of raw.views) {
    const rawName = isObj(it) && typeof it.underlying === 'string' ? it.underlying : '';
    const underlying = normaliseUnderlying(rawName);
    const drop = (reason: string) => dropped.push({ underlying: underlying || '(none)', reason });
    if (!isObj(it) || !underlying) {
      drop('underlying missing');
      continue;
    }
    if (!ctx.tradeable.has(underlying)) {
      drop('not a tradeable F&O/MCX underlying');
      continue;
    }
    if (ctx.priced && !ctx.priced.has(underlying)) {
      drop(UNPRICED_REASON);
      continue;
    }
    if (!ctx.allowed.has(underlying)) {
      drop("not in this thread's allowed underlyings");
      continue;
    }
    if (seen.has(underlying)) {
      drop('duplicate underlying');
      continue;
    }
    let direction = String(it.direction ?? '').toUpperCase();
    if (!(DIRECTIONS as readonly string[]).includes(direction)) {
      drop('direction must be UP or DOWN');
      continue;
    }
    const moveBand = String(it.moveBand ?? '').toUpperCase();
    if (!(MOVE_BANDS as readonly string[]).includes(moveBand)) {
      drop('moveBand must be SMALL, MEDIUM or LARGE');
      continue;
    }
    let p = num(it.probability);
    if (!Number.isFinite(p)) {
      drop('probability not a number');
      continue;
    }
    if (p > 1 && p <= 100) p = p / 100; // a percentage
    if (p < 0.5) {
      // "UP at 0.3" is "DOWN at 0.7": state the likelier direction.
      direction = direction === 'UP' ? 'DOWN' : 'UP';
      p = 1 - p;
    }
    const probability = Math.round(clamp(p, PROBABILITY_MIN, PROBABILITY_MAX) * 1000) / 1000;
    let pi = num(it.pricedIn);
    if (!Number.isFinite(pi)) {
      drop('pricedIn not a number');
      continue;
    }
    if (pi > 1 && pi <= 100) pi = pi / 100; // a percentage
    let horizon: number;
    if (ctx.eventHorizon) {
      horizon = ctx.eventHorizon.getTime();
    } else {
      const t = typeof it.horizonEnd === 'string' ? Date.parse(it.horizonEnd) : NaN;
      if (!Number.isFinite(t)) {
        drop('horizonEnd is not a time');
        continue;
      }
      horizon = Math.min(t, ctx.windowEnd.getTime());
    }
    if (horizon <= ctx.madeAt.getTime()) {
      drop('horizonEnd is not after the view time');
      continue;
    }
    if (views.length >= THREAD_VIEWS_MAX) {
      drop(`more than ${THREAD_VIEWS_MAX} views`);
      continue;
    }
    const reasons = (Array.isArray(it.reasons) ? it.reasons : [])
      .filter((r): r is string => typeof r === 'string')
      .map((r) => r.trim())
      .filter(Boolean)
      .slice(0, REASONS_MAX)
      .map((r) => cut(r, REASON_MAX));
    seen.add(underlying);
    views.push({
      underlying,
      direction: direction as ThreadView['direction'],
      probability,
      moveBand: moveBand as ThreadView['moveBand'],
      horizonEnd: new Date(horizon).toISOString(),
      pricedIn: Math.round(clamp(pi, 0, 1) * 1000) / 1000,
      reasons,
    });
  }
  return { importance, summary, views, dropped };
}
