/**
 * `news.claim` structured output and its validator. Vertex rule (news-ai.schemas.ts): no type-array + enum; a
 * nullable enum is anyOf [enum, null]. No numeric/length constraints in the schema: lengths are enforced here.
 */
import { isNewsKind, NEWS_KINDS } from '../domain/news-engine.types';
import { CLAIM_EVENT_KINDS, isPolicyRateTopic, normalizeClaimKey, segment, type ClaimKey } from './threader.domain';

const str = { type: 'string' } as const;

export const NEWS_CLAIM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['existingKey', 'subject', 'event', 'topic', 'stance', 'kind', 'eventKind'],
  properties: {
    existingKey: { anyOf: [str, { type: 'null' }] },
    subject: str,
    event: str,
    topic: str,
    stance: str,
    kind: { type: 'string', enum: [...NEWS_KINDS] },
    eventKind: { anyOf: [{ type: 'string', enum: [...CLAIM_EVENT_KINDS] }, { type: 'null' }] },
  },
} as const;

export type ClaimValidation = { ok: true; value: ClaimKey; reused: boolean } | { ok: false; error: string };

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const SEG_MAX = 40;

/**
 * Checks a model reply. `existingKey` is honoured only when it is one of the keys the prompt offered (a key the model
 * made up is ignored and the parts are used); a reused key keeps its own structure (topic null). Otherwise
 * SUBJECT|EVENT|STANCE is built from the parts and `topic` is carried for canonicalisation (threader.domain).
 */
export function validateClaimReply(reply: unknown, offeredKeys: readonly string[]): ClaimValidation {
  if (!isObj(reply)) return { ok: false, error: 'reply is not an object' };
  const { existingKey, subject, event, topic, stance, kind, eventKind } = reply;
  if (!isNewsKind(kind)) return { ok: false, error: `kind ${JSON.stringify(kind)} is not a news kind` };
  if (eventKind !== null && !(typeof eventKind === 'string' && (CLAIM_EVENT_KINDS as readonly string[]).includes(eventKind))) {
    return { ok: false, error: `eventKind ${JSON.stringify(eventKind)} is not allowed` };
  }
  if (typeof existingKey === 'string') {
    const k = normalizeClaimKey(existingKey);
    if (k && offeredKeys.includes(k)) return { ok: true, value: { key: k, kind, eventKind: eventKind ?? null, topic: null }, reused: true };
  } else if (existingKey !== null && existingKey !== undefined) {
    return { ok: false, error: 'existingKey must be a string or null' };
  }
  for (const [name, v] of [['subject', subject], ['event', event], ['stance', stance]] as const) {
    if (typeof v !== 'string' || !v.trim()) return { ok: false, error: `${name} missing` };
    if (v.length > SEG_MAX * 2) return { ok: false, error: `${name} too long` };
    if (v.includes('|')) return { ok: false, error: `${name} contains '|'` };
  }
  if (topic !== undefined && topic !== null && (typeof topic !== 'string' || topic.length > SEG_MAX * 2 || topic.includes('|'))) {
    return { ok: false, error: 'topic must be a short string without "|"' };
  }
  const t = typeof topic === 'string' && segment(topic) ? segment(topic) : null;
  // A stated non-policy-rate topic is part of the key (SUBJECT|EVENT|TOPIC|STANCE): an inflation-forecast raise is
  // not the repo-rate raise, with or without a linked event.
  const key = normalizeClaimKey(t && !isPolicyRateTopic(t) ? `${subject}|${event}|${t}|${stance}` : `${subject}|${event}|${stance}`);
  if (!key) return { ok: false, error: 'claim key has an empty part' };
  if (key.startsWith('FALLBACK|')) return { ok: false, error: 'reserved subject' };
  return { ok: true, value: { key, kind, eventKind: eventKind ?? null, topic: t }, reused: false };
}
