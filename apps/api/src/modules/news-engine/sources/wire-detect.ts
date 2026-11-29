/**
 * Wire detection (news engine Task 3, 2026-11-29; review round 1). Copies of one wire story (IANS / PTI / ANI /
 * Reuters / Bloomberg reprinted by several outlets) must count as ONE source (plan Review Focus 1). Two signals:
 *  1. a wire credit in one of the known credit FORMS (not a bare mention — "Reuters-polled", "according to the
 *     Bloomberg Billionaires Index", "told Reuters", "Thomson Reuters", "ANI Technologies", "Michael Bloomberg" are not
 *     credits; forms checked against prod news_articles 2026-11-29):
 *       - dateline `(IANS)` / `(PTI)` / `(ANI)` / `(Reuters)` within the first 120 chars of the body (any case);
 *       - `(Reuters) -` anywhere; `By Reuters` / `By Bloomberg`;
 *       - a title ending ` - Reuters`, ` - Bloomberg`, ` - Bloomberg.com`, `: Bloomberg News`, `: Reuters`, `: PTI` …;
 *       - `(With inputs from PTI | IANS | ANI | Reuters | agencies)` (any case; "agencies" → the generic `Agencies`);
 *       - `Bloomberg News reports/reported`.
 *  2. body similarity ≥ {@link WIRE_SIMILARITY} (pg_trgm-style trigram similarity) to a peer already in a wire group —
 *     catches uncredited reprints. An article's OWN credit is checked first: a credited article joins only a peer
 *     group of the same agency.
 *
 * Group key = `<AGENCY>:<8-hex fingerprint of the normalised headline>`. Corroboration counts the AGENCY part, so two
 * different stories from the same agency are still one origin; the full key marks which members are copies.
 * Article text is data only — this module never interprets it beyond these pattern matches.
 */

export const WIRE_AGENCIES = ['IANS', 'PTI', 'ANI', 'Reuters', 'Bloomberg'] as const;
export type WireAgency = (typeof WIRE_AGENCIES)[number];
/** A credit origin: a named agency, or `Agencies` for "(with inputs from agencies)". */
export type WireOrigin = WireAgency | 'Agencies';
const ORIGINS: readonly string[] = [...WIRE_AGENCIES, 'Agencies'];

/** Minimum trigram similarity for a body to be treated as a copy of a peer. */
export const WIRE_SIMILARITY = 0.8;
/** Bodies shorter than this compare by headline instead. */
const MIN_BODY_CHARS = 40;
/** A dateline credit must sit this close to the start of the body. */
const DATELINE_CHARS = 120;

export interface WireArticle {
  title: string;
  summary?: string | null;
}

/** An article already placed (e.g. an earlier member of the same thread) with its group. */
export interface WirePeer extends WireArticle {
  wireGroup: string | null;
}

const CANON: Record<string, WireOrigin> = { ians: 'IANS', pti: 'PTI', ani: 'ANI', reuters: 'Reuters', bloomberg: 'Bloomberg', agencies: 'Agencies' };
const canon = (s: string): WireOrigin => CANON[s.toLowerCase()];

const DATELINE_RE = /\((IANS|PTI|ANI|Reuters)\)/i;
const REUTERS_DASH_RE = /\((Reuters)\)\s*[-–—]/i;
const BY_RE = /\bBy (Reuters|Bloomberg)\b(?![’'\-])/;
const TITLE_TAIL_RE = /[-–—:|]\s*(?:(Reuters)(?: UK| India| US| Canada| Africa)?|(Bloomberg)(?:\.com| News)?|(PTI|IANS|ANI))\s*$/;
/** Bounded tail (≤ 100 chars to the closing paren) — no backtracking blow-up on unclosed repeats. */
const INPUTS_RE = /\(\s*with inputs from (PTI|IANS|ANI|Reuters|agencies)\b[^)]{0,100}\)/i;
/** Only the end of a title is checked for a tail credit / outlet. */
const TAIL_CHARS = 80;
const BLOOMBERG_REPORTS_RE = /\bBloomberg News (?:reports|reported)\b/;

/** The wire credited by the title / body, or null. Order: title tail, dateline, `(Reuters) -`, `By …`, inputs-from, Bloomberg News reports. */
export function wireCredit(title: string | null | undefined, summary?: string | null): WireOrigin | null {
  const t = String(title ?? '').trim();
  const b = String(summary ?? '').trim();
  const tail = TITLE_TAIL_RE.exec(t.slice(-TAIL_CHARS));
  if (tail) return canon(tail[1] ?? tail[2] ?? tail[3]);
  for (const text of [b.slice(0, DATELINE_CHARS), t]) {
    const m = DATELINE_RE.exec(text);
    if (m) return canon(m[1]);
  }
  const both = `${t}\n${b}`;
  for (const re of [REUTERS_DASH_RE, BY_RE, INPUTS_RE]) {
    const m = re.exec(both);
    if (m) return canon(m[1]);
  }
  return BLOOMBERG_REPORTS_RE.test(both) ? 'Bloomberg' : null;
}

/**
 * The outlet an aggregator headline names at its end (`… - BNN Bloomberg`), or null. The tail must be a known outlet
 * (`known`, e.g. the registry names) or ≤ 5 words starting with a capital letter — "Oil prices - what to expect next
 * week" has no outlet.
 */
export function trailingOutlet(title: string | null | undefined, known?: ReadonlySet<string>): string | null {
  const m = /\s[-–—]\s+([^-–—]{2,60})$/.exec(String(title ?? '').trim().slice(-TAIL_CHARS));
  if (!m) return null;
  const tail = m[1].trim();
  if (known?.has(tail)) return tail;
  return /^[A-Z]/.test(tail) && tail.split(/\s+/).length <= 5 ? tail : null;
}

/** pg_trgm-style trigram set: lower-case alphanumeric words, each padded with two leading and one trailing space. */
export function trigrams(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of String(text).toLowerCase().split(/[^a-z0-9]+/)) {
    if (!w) continue;
    const p = `  ${w} `;
    for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  }
  return out;
}

/** |A ∩ B| / |A ∪ B| over trigram sets (0 when both are empty). */
export function trigramSimilarity(a: string, b: string): number {
  const A = trigrams(a);
  const B = trigrams(b);
  if (!A.size && !B.size) return 0;
  let both = 0;
  for (const t of A) if (B.has(t)) both++;
  return both / (A.size + B.size - both);
}

function bodyOf(a: WireArticle): string {
  const s = String(a.summary ?? '').trim();
  return s.length >= MIN_BODY_CHARS ? s : String(a.title ?? '');
}

function fingerprint(title: string): string {
  const norm = String(title).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join(' ');
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * The article's wire group, or null when it is not a wire story.
 * - Own credit → the best ≥ WIRE_SIMILARITY peer group of the SAME agency, else a new `<AGENCY>:<fingerprint>` group.
 * - No credit → the best ≥ WIRE_SIMILARITY peer group of any agency, else null (own reporting).
 * Pass the thread's existing members as `peers` so rewritten-headline copies join one group.
 */
export function wireGroup(article: WireArticle, peers: readonly WirePeer[] = []): string | null {
  const credit = wireCredit(article.title, article.summary);
  const body = bodyOf(article);
  let best: { group: string; sim: number } | null = null;
  for (const p of peers) {
    if (!p.wireGroup) continue;
    if (credit && wireAgencyOf(p.wireGroup) !== credit) continue;
    const sim = trigramSimilarity(body, bodyOf(p));
    if (sim >= WIRE_SIMILARITY && (!best || sim > best.sim)) best = { group: p.wireGroup, sim };
  }
  if (best) return best.group;
  return credit ? `${credit}:${fingerprint(article.title)}` : null;
}

/** The origin part of a group key, or null for null / malformed keys. */
export function wireAgencyOf(group: string | null | undefined): WireOrigin | null {
  if (!group) return null;
  const i = group.indexOf(':');
  if (i <= 0) return null;
  const a = group.slice(0, i);
  return ORIGINS.includes(a) ? (a as WireOrigin) : null;
}
