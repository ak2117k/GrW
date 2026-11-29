/**
 * Wire detection (news engine Task 3, 2026-11-29). Copies of one wire story (IANS / PTI / ANI / Reuters / Bloomberg
 * reprinted by several outlets) must count as ONE source (plan Review Focus 1). Two signals:
 *  1. a wire credit in the text ("(IANS)", "PTI reported", "LONDON (Reuters) -", "Bloomberg News");
 *  2. body similarity ≥ {@link WIRE_SIMILARITY} (pg_trgm-style trigram similarity) to a peer already in a wire group —
 *     catches reprints that rewrote the headline or dropped the credit.
 *
 * Group key = `<AGENCY>:<8-hex fingerprint of the normalised headline>`. Corroboration counts the AGENCY part, so two
 * different stories from the same agency are still one origin; the full key marks which members are copies.
 * Article text is data only — this module never interprets it beyond the credit match.
 */

export const WIRE_AGENCIES = ['IANS', 'PTI', 'ANI', 'Reuters', 'Bloomberg'] as const;
export type WireAgency = (typeof WIRE_AGENCIES)[number];

/** Minimum trigram similarity for a body to be treated as a copy of a peer. */
export const WIRE_SIMILARITY = 0.8;
/** Bodies shorter than this compare by headline instead. */
const MIN_BODY_CHARS = 40;

export interface WireArticle {
  title: string;
  summary?: string | null;
}

/** An article already placed (e.g. an earlier member of the same thread) with its group. */
export interface WirePeer extends WireArticle {
  wireGroup: string | null;
}

/** Credit patterns: upper-case acronyms as whole words; Reuters / Bloomberg capitalised whole words. */
const CREDIT_RE = /\b(IANS|PTI|ANI|Reuters|Bloomberg)\b/;

/** The first wire agency credited in the text, or null. */
export function wireCredit(text: string | null | undefined): WireAgency | null {
  const m = CREDIT_RE.exec(String(text ?? ''));
  return m ? (m[1] as WireAgency) : null;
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
 * - A peer with a group whose body is ≥ WIRE_SIMILARITY similar → that peer's group (best match).
 * - Else a wire credit in the title or body → a new `<AGENCY>:<fingerprint>` group.
 * - Else null (own reporting).
 * Pass the thread's existing members as `peers` so rewritten-headline copies join one group.
 */
export function wireGroup(article: WireArticle, peers: readonly WirePeer[] = []): string | null {
  const body = bodyOf(article);
  let best: { group: string; sim: number } | null = null;
  for (const p of peers) {
    if (!p.wireGroup) continue;
    const sim = trigramSimilarity(body, bodyOf(p));
    if (sim >= WIRE_SIMILARITY && (!best || sim > best.sim)) best = { group: p.wireGroup, sim };
  }
  if (best) return best.group;
  const agency = wireCredit(`${article.title ?? ''} ${article.summary ?? ''}`);
  return agency ? `${agency}:${fingerprint(article.title)}` : null;
}

/** The agency part of a group key, or null for null / malformed keys. */
export function wireAgencyOf(group: string | null | undefined): WireAgency | null {
  if (!group) return null;
  const i = group.indexOf(':');
  if (i <= 0) return null;
  const a = group.slice(0, i);
  return (WIRE_AGENCIES as readonly string[]).includes(a) ? (a as WireAgency) : null;
}
