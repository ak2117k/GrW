/**
 * News impact layer 2 (2026-10-24): which clusters go to the cheap model, the batched prompt, the
 * strict reply schema and its validation, impact → article sentiment, ranking, and the high-impact
 * targets. Pure — the service does the I/O.
 */
import type { MaterialType } from './announcement-classifier';
import { NSE_ANNOUNCEMENTS } from './announcement-classifier';
import { RELEVANT_AT } from './relevance';
import { recapKind } from './recap';
import { MCX_BENCHMARKS_V2, MCX_PARENT_V2 } from '../../news-events/keys';

export const DIRECTIONS = ['BULL', 'BEAR', 'NEUTRAL'] as const;
export const MAGNITUDES = ['LOW', 'MED', 'HIGH'] as const;
export const HORIZONS = ['INTRADAY', 'DAYS', 'WEEKS'] as const;
export const IMPACT_INDICES = ['NIFTY', 'BANKNIFTY'] as const;
export type Direction = (typeof DIRECTIONS)[number];
export type Magnitude = (typeof MAGNITUDES)[number];
export type Horizon = (typeof HORIZONS)[number];
export type ImpactIndex = (typeof IMPACT_INDICES)[number];

/** Clusters per model call (one call per run). */
export const BATCH_CAP = 30;
/** A cluster older than this (by lastSeen) is never sent. Two days, so a weekend or an AI outage does not lose it. */
export const ANALYSE_WITHIN_MS = 48 * 3_600_000;
/** A cluster the model skipped / answered invalidly this many times is not sent again. */
export const MAX_ATTEMPTS = 2;
const HEADLINE_MAX = 200;
const SUMMARY_MAX = 280;
const EXTRA_TITLES = 2;

export interface ClusterForImpact {
  id: string;
  headline: string;
  instruments: string[];
  sectors: string[];
  indices: string[];
  sources: string[];
  sourceCount: number;
  firstSeen: Date;
  lastSeen: Date;
  materialType: MaterialType | string;
  material: boolean;
  boilerplate: boolean;
  relevance: number;
  reasons: string[];
  impactAttempts: number;
  /** The source count when last analysed; null = never analysed. */
  analysedSourceCount: number | null;
}

/**
 * Eligible for the model: not boilerplate; relevant; an NSE-filing-only cluster must be a MATERIAL
 * type; fresh (lastSeen within 48 h); never analysed (or its coverage has since doubled); not given up on.
 */
export function eligible(c: ClusterForImpact, now: Date): boolean {
  if (c.boilerplate || c.relevance < RELEVANT_AT) return false;
  const nseOnly = c.sources.length > 0 && c.sources.every((s) => s === NSE_ANNOUNCEMENTS);
  if (nseOnly && !c.material) return false;
  if (now.getTime() - c.lastSeen.getTime() > ANALYSE_WITHIN_MS) return false;
  if (c.analysedSourceCount !== null) return c.sourceCount >= 2 * Math.max(1, c.analysedSourceCount);
  return c.impactAttempts < MAX_ATTEMPTS;
}

const isResults = (c: ClusterForImpact): number => (c.materialType === 'RESULTS' ? 1 : 0);

/** Up to `cap` eligible clusters: results first, then most relevant, then widest coverage, then newest. */
export function pickBatch(clusters: readonly ClusterForImpact[], now: Date, cap = BATCH_CAP): ClusterForImpact[] {
  return clusters
    .filter((c) => eligible(c, now))
    .sort((a, b) => isResults(b) - isResults(a) || b.relevance - a.relevance || b.sourceCount - a.sourceCount || b.lastSeen.getTime() - a.lastSeen.getTime())
    .slice(0, cap);
}

/**
 * Bump when NEWS_IMPACT_SYSTEM changes: stored on every news_impacts row as `<model>#<version>` (the
 * `model` column) so the self-review can split hit rates by prompt. v1 = 2026-10-24 original.
 * v2 (2026-11-02): one direction per target set (crude vs the Indian index), commodity symbols named,
 * oil-direction guidance (diplomacy / ceasefire ⇒ crude BEAR; strikes / Hormuz ⇒ crude BULL), recaps
 * and already-realised moves NEUTRAL (also enforced in code: recap.ts).
 * v3 (2026-11-04): `eventRisk` — "big move expected, direction unknown". On the US midterm results day
 * 19 election and 12 gold stories were read and nearly all came back NEUTRAL LOW "no Indian impact"
 * while GOLD moved ~3.5k points: a per-story direction read has no way to say "event day".
 * v4 (2026-11-29): the `universe` relevance weight sends pure commodity-price stories (natural gas, gold,
 * silver) to the model; each such story carries a `traded underlying:` line and the model must keep that
 * underlying in affected.symbols, or the entry engine (which matches on symbols) still sees NO_DATA.
 */
export const NEWS_IMPACT_PROMPT_VERSION = 'v4';

export const NEWS_IMPACT_SYSTEM = `You are a markets desk analyst for an Indian F&O trader (NIFTY / BANKNIFTY options, F&O stocks, MCX crude oil / natural gas / gold / silver).
For EACH news story you are given, judge its likely price impact FROM NOW ON (not the move that already happened). Most news is NEUTRAL or LOW.
- direction: BULL / BEAR / NEUTRAL. It must be TRUE FOR EVERY TARGET you list (affected.symbols AND affected.index).
  Crude and the Indian index usually move OPPOSITE ways (India imports oil: oil up ⇒ NIFTY / OMCs / paints / airlines down; ONGC / OIL up).
  So for an oil-price story list CRUDEOIL in affected.symbols with crude's direction and set affected.index to null (say the index effect in oneLine);
  only list NIFTY / BANKNIFTY (with the index's own direction) when the story is mainly about Indian equities.
- magnitude: LOW (noise, < 0.5 ATR), MED (a noticeable move), HIGH (a gap / trend-changing move; rare — results surprises, big orders vs market cap, M&A, regulatory bans, RBI / Fed surprises, war start / end, a supply shock).
- horizon: INTRADAY (fades today), DAYS, WEEKS.
- affected.symbols: NSE / MCX symbols directly affected (upper case, ≤ 5). Commodities by MCX name: CRUDEOIL (crude / Brent / WTI / OPEC / oil prices), NATURALGAS, GOLD, SILVER, COPPER. affected.sectors: sector names; affected.index: NIFTY, BANKNIFTY or null.
- A story marked "traded underlying: <U>" (U = CRUDEOIL, NATURALGAS, GOLD or SILVER) that is about U's price, supply or demand MUST list <U> in affected.symbols with U's own direction, even when it has no Indian-equity impact (it is traded on MCX); leave it out only when the story is not about U at all.
- Oil / geopolitics: talks, diplomacy, ceasefire, a peace deal or "war ending" signals, OPEC+ output hikes, SPR releases, inventory builds ⇒ CRUDEOIL BEAR.
  Strikes, escalation, attacks on refineries / tankers, Strait of Hormuz / Red Sea disruption, sanctions on producers, OPEC+ cuts ⇒ CRUDEOIL BULL.
  A war-ending or supply-shock story is MED or HIGH for CRUDEOIL, not LOW, unless it only repeats what an earlier story already said.
- Recaps are NEUTRAL with pricedIn true: market wraps ("Sensex, Nifty fall as ..."), live blogs, index roundups, "top gainers and losers", "stocks to watch / in news" lists,
  previews / outlooks ("things that will decide the market", "GIFT Nifty signals ..."), and headlines that describe an already-realised move ("52-week low", "down 20% in a month", "worst week").
  Do not give a symbol a direction merely because it is named in such a list.
- pricedIn: true when the story is old, widely expected, or a recap of a move that already happened.
- eventRisk: true when the story is about a SCHEDULED, BINARY or POLITICAL-MACRO outcome — an election or its results, a central-bank rate decision (Fed / RBI),
  US CPI / jobs data, a war start / ceasefire / peace-deal decision, a budget, an OPEC+ decision — that can move GOLD, SILVER, CRUDEOIL or the Indian indices
  sharply in EITHER direction. Set it even when the direction is NEUTRAL (a big move is expected, its direction unknown): never call such a story "no Indian impact".
  List the exposed targets (GOLD / SILVER / CRUDEOIL in affected.symbols, NIFTY / BANKNIFTY in affected.index); with a direction, the one-direction rule above still holds. Otherwise false.
- confidence: 0..1. oneLine: ≤ 20 words, what it means for price.
Use only the text given. Answer every clusterId exactly once. Strict JSON only.`;

export const NEWS_IMPACT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['clusterId', 'direction', 'magnitude', 'horizon', 'affected', 'pricedIn', 'eventRisk', 'confidence', 'oneLine'],
        properties: {
          clusterId: { type: 'string' },
          direction: { type: 'string', enum: [...DIRECTIONS] },
          magnitude: { type: 'string', enum: [...MAGNITUDES] },
          horizon: { type: 'string', enum: [...HORIZONS] },
          affected: {
            type: 'object',
            additionalProperties: false,
            required: ['symbols', 'sectors', 'index'],
            properties: {
              symbols: { type: 'array', items: { type: 'string' } },
              sectors: { type: 'array', items: { type: 'string' } },
              index: { anyOf: [{ type: 'string', enum: [...IMPACT_INDICES] }, { type: 'null' }] },
            },
          },
          pricedIn: { type: 'boolean' },
          eventRisk: { type: 'boolean' },
          confidence: { type: 'number' },
          oneLine: { type: 'string' },
        },
      },
    },
  },
} as const;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const istStamp = (d: Date) =>
  d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

/** One line-oriented block per cluster: headline + ≤ 2 other titles + one truncated summary. Never a full article body. */
/** The `universe:<U>[,<U>…]` relevance reason (relevance.ts) as one "U, U" string, or none. */
function tradedUnderlyings(reasons: readonly string[] | undefined): string[] {
  const r = (reasons ?? []).find((x) => x.startsWith('universe:'));
  const us = r ? r.slice('universe:'.length).split(',').map((s) => s.trim()).filter(Boolean) : [];
  return us.length ? [us.join(', ')] : [];
}

export function buildImpactUserMessage(
  batch: ReadonlyArray<ClusterForImpact & { titles?: string[]; summary?: string | null }>,
): string {
  const blocks = batch.map((c) => {
    const recap = recapKind(c.headline);
    const lines = [
      `clusterId: ${c.id}`,
      `headline: ${cut(c.headline.replace(/\s+/g, ' '), HEADLINE_MAX)}`,
      ...(c.titles ?? [])
        .filter((t) => t !== c.headline)
        .slice(0, EXTRA_TITLES)
        .map((t) => `also: ${cut(t.replace(/\s+/g, ' '), HEADLINE_MAX)}`),
      ...(c.summary ? [`summary: ${cut(c.summary.replace(/\s+/g, ' '), SUMMARY_MAX)}`] : []),
      `type: ${c.materialType}; sources: ${c.sourceCount} (${c.sources.slice(0, 4).join(', ')}); first seen ${istStamp(c.firstSeen)} IST`,
      `tags: instruments=[${c.instruments.slice(0, 8).join(', ')}] sectors=[${c.sectors.slice(0, 4).join(', ')}] indices=[${c.indices.join(', ')}]`,
      ...tradedUnderlyings(c.reasons).map((u) => `traded underlying: ${u}`),
      ...(recap ? [`note: ${recap.toLowerCase().replace('_', ' ')} headline (a recap) — answer NEUTRAL, LOW, pricedIn true`] : []),
    ];
    return lines.join('\n');
  });
  return `${batch.length} stories. Return {"items":[…]} with one item per clusterId.\n\n${blocks.join('\n\n')}`;
}

export interface ImpactItem {
  clusterId: string;
  direction: Direction;
  magnitude: Magnitude;
  horizon: Horizon;
  affected: { symbols: string[]; sectors: string[]; index: ImpactIndex | null };
  pricedIn: boolean;
  /** v3: big move expected, direction unknown (news_impacts.event_risk). Unset on items built before v3. */
  eventRisk?: boolean;
  confidence: number;
  oneLine: string;
}

const isIn = <T extends string>(xs: readonly T[], v: unknown): v is T => typeof v === 'string' && (xs as readonly string[]).includes(v);

/**
 * Keep only well-formed items for clusters in this batch, once each. Confidence 0..1 (a 0..100
 * answer is rescaled); symbols upper-cased, ≤ 5; oneLine ≤ 200 chars. Anything else is dropped.
 */
export function validateImpactReply(reply: unknown, batchIds: readonly string[]): ImpactItem[] {
  const items = (reply as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  const want = new Set(batchIds);
  const seen = new Set<string>();
  const out: ImpactItem[] = [];
  for (const raw of items) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const id = typeof r.clusterId === 'string' ? r.clusterId.trim() : '';
    if (!want.has(id) || seen.has(id)) continue;
    if (!isIn(DIRECTIONS, r.direction) || !isIn(MAGNITUDES, r.magnitude) || !isIn(HORIZONS, r.horizon)) continue;
    const aff = (r.affected ?? {}) as Record<string, unknown>;
    const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : []);
    const index = aff.index === null || aff.index === undefined ? null : isIn(IMPACT_INDICES, aff.index) ? aff.index : undefined;
    if (index === undefined) continue;
    let conf = typeof r.confidence === 'number' && Number.isFinite(r.confidence) ? r.confidence : NaN;
    if (conf > 1 && conf <= 100) conf /= 100;
    if (!(conf >= 0 && conf <= 1)) continue;
    if (typeof r.pricedIn !== 'boolean' || typeof r.oneLine !== 'string' || !r.oneLine.trim()) continue;
    seen.add(id);
    out.push({
      clusterId: id,
      direction: r.direction,
      magnitude: r.magnitude,
      horizon: r.horizon,
      affected: {
        symbols: [...new Set(strs(aff.symbols).map((s) => s.toUpperCase()))].slice(0, 5),
        sectors: [...new Set(strs(aff.sectors))].slice(0, 5),
        index,
      },
      pricedIn: r.pricedIn,
      // Lenient on purpose: a reply without it (CLI transport, an older model) keeps the item as not-event-risk.
      eventRisk: r.eventRisk === true,
      confidence: Math.round(conf * 100) / 100,
      oneLine: cut(r.oneLine.trim(), 200),
    });
  }
  return out;
}

const MCX_NAMES: ReadonlySet<string> = new Set([...MCX_BENCHMARKS_V2, ...Object.keys(MCX_PARENT_V2)]);
/** Common spellings the model uses for a commodity → its MCX benchmark. */
const COMMODITY_ALIAS: Readonly<Record<string, string>> = { BRENT: 'CRUDEOIL', WTI: 'CRUDEOIL', CRUDE: 'CRUDEOIL', OIL: 'CRUDEOIL', CRUDE_OIL: 'CRUDEOIL', NATGAS: 'NATURALGAS' };

/**
 * One direction must hold for every target (prompt v2). Prod v1 (26 Oct – 2 Nov) mixed them: "Indian
 * shares set for lower open as oil rise weighs" came back BULL with [CRUDEOIL] + index NIFTY — crude's
 * direction, judged (and used by the entry engine) as a NIFTY BULL call. Crude and the index nearly
 * always move opposite ways and the reply cannot say whose direction it is, so a reply naming BOTH a
 * commodity and an index keeps neither (stocks stay): an ambiguous call is worse than none. Commodity
 * minis / aliases → the MCX benchmark (CRUDEOILM → CRUDEOIL, BRENT → CRUDEOIL) so consumers matching
 * on CRUDEOIL see them.
 */
export function normaliseTargets(item: ImpactItem): ImpactItem {
  let symbols = [...new Set(item.affected.symbols.map((s) => {
    const a = COMMODITY_ALIAS[s] ?? s;
    return MCX_PARENT_V2[a] ?? a;
  }))].slice(0, 5);
  let index = item.affected.index;
  if (index !== null && item.direction !== 'NEUTRAL' && symbols.some((s) => MCX_NAMES.has(s))) {
    symbols = symbols.filter((s) => !MCX_NAMES.has(s));
    index = null;
  }
  if (index === item.affected.index && symbols.length === item.affected.symbols.length && symbols.every((s, i) => s === item.affected.symbols[i])) return item;
  return { ...item, affected: { ...item.affected, symbols, index } };
}

export const MAGNITUDE_WEIGHT: Readonly<Record<Magnitude, number>> = { LOW: 0.3, MED: 0.6, HIGH: 0.9 };

/** The article sentiment an impact implies (replaces the keyword guess once the model has read the story). */
export function impactSentiment(i: Pick<ImpactItem, 'direction' | 'magnitude' | 'confidence' | 'pricedIn'>): {
  sentiment: 'bullish' | 'bearish' | 'neutral';
  score: number;
} {
  if (i.direction === 'NEUTRAL') return { sentiment: 'neutral', score: 0 };
  const sign = i.direction === 'BULL' ? 1 : -1;
  const damp = i.pricedIn ? 0.5 : 1;
  const score = Math.round(sign * MAGNITUDE_WEIGHT[i.magnitude] * Math.max(0.3, i.confidence) * damp * 100) / 100;
  return { sentiment: sign > 0 ? 'bullish' : 'bearish', score };
}

/** Rank for ideas and the digest: magnitude × relevance × coverage (log-ish), NEUTRAL / priced-in discounted. */
export function impactRank(i: { magnitude: string; direction: string; pricedIn: boolean; confidence: number }, relevance: number, sourceCount: number): number {
  const m = MAGNITUDE_WEIGHT[i.magnitude as Magnitude] ?? 0.3;
  const dir = i.direction === 'NEUTRAL' ? 0.3 : 1;
  const priced = i.pricedIn ? 0.5 : 1;
  const coverage = 1 + Math.log2(Math.max(1, sourceCount)) / 2;
  return Math.round(m * Math.max(0.1, relevance) * coverage * dir * priced * Math.max(0.3, i.confidence) * 1000) / 1000;
}

/**
 * Whom a HIGH impact concerns: the affected symbols the owner (or any open position) holds, plus the
 * index when it is NIFTY / BANKNIFTY. Empty ⇒ no wake, no alert. Upper-case names.
 */
export function highImpactTargets(
  i: Pick<ImpactItem, 'magnitude' | 'affected'>,
  held: ReadonlySet<string>,
): string[] {
  if (i.magnitude !== 'HIGH') return [];
  const out = new Set<string>();
  // A held CRUDEOILM / GOLDM position is concerned by a CRUDEOIL / GOLD story.
  const heldNames = new Set([...held].flatMap((h) => [h, MCX_PARENT_V2[h] ?? h]));
  for (const s of i.affected.symbols) if (heldNames.has(s)) out.add(s);
  if (i.affected.index) out.add(i.affected.index);
  return [...out];
}

/**
 * Cadence: every 15 min 09:00–15:45 IST on an NSE trading day; every 2 h otherwise (measured from
 * the last run). `istMin` is minutes after IST midnight.
 */
export function impactRunDue(now: Date, istMin: number, tradingDay: boolean, lastRunAt: Date | null): boolean {
  const inSession = tradingDay && istMin >= 9 * 60 && istMin <= 15 * 60 + 45;
  if (inSession) return true;
  return lastRunAt === null || now.getTime() - lastRunAt.getTime() >= 2 * 3_600_000 - 60_000;
}

/**
 * PRE-OPEN PRIORITY (2026-11-02). Off-session the batch runs every 2 h; prod 2 Nov the weekend US–Iran
 * crude stories were first read at 09:00 Monday. A cluster touching the pre-open universe (MCX crude,
 * NIFTY / BANKNIFTY / SENSEX) may run the batch every 30 min off-session — still ONE call over the
 * whole eligible batch, still under NEWS_IMPACT_DAILY_CALLS, and only while that day's calls leave
 * {@link PRIORITY_RESERVE_CALLS} for the NSE session (15-min cadence 09:00–15:45 ≈ 27 calls).
 */
export const PRIORITY_CADENCE_MS = 30 * 60_000;
export const PRIORITY_RESERVE_CALLS = 30;
const PRIORITY_TAGS: ReadonlySet<string> = new Set(['CRUDEOIL', 'CRUDEOILM', 'NIFTY', 'BANKNIFTY', 'SENSEX']);
const PRIORITY_HEADLINE = /\b(crude|brent|wti|opec|oil prices?|nifty|sensex)\b/i;

export function touchesPreOpenUniverse(c: Pick<ClusterForImpact, 'instruments' | 'indices' | 'headline'>): boolean {
  const up = (xs: readonly string[]) => (xs ?? []).map((x) => String(x).toUpperCase());
  return up(c.instruments).some((s) => PRIORITY_TAGS.has(s)) || up(c.indices).some((s) => PRIORITY_TAGS.has(s)) || PRIORITY_HEADLINE.test(c.headline ?? '');
}

/** May an off-cadence (30-min) priority run happen? The batch must also touch the universe (caller). */
export function priorityRunDue(now: Date, lastRunAt: Date | null, usedToday: number, dailyCalls: number): boolean {
  if (usedToday >= dailyCalls - PRIORITY_RESERVE_CALLS) return false;
  return lastRunAt === null || now.getTime() - lastRunAt.getTime() >= PRIORITY_CADENCE_MS - 60_000;
}
