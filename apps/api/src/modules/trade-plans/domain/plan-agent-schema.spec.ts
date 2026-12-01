import { findTypeArrayEnumCombos } from '../../news-ai/domain/news-ai.schemas';
import { parsePlanReply, PLAN_REPLY_SCHEMA } from './plan-agent-schema';

const BAR = Date.UTC(2026, 11, 1, 7, 15); // 12:45 IST bar open
const hold = { action: 'HOLD', reason: 'holding above 25,850 swing low', evidence: ['12:45 close 25,912'], profitRisk: null, barTs: BAR };
const reply = (decision: unknown, extra: Record<string, unknown> = {}) => ({ decision, report: 'ok', cancelWait: null, ...extra });

describe('PLAN_REPLY_SCHEMA', () => {
  it('has no type-array + enum combo (Vertex rejects them)', () => {
    expect(findTypeArrayEnumCombos(PLAN_REPLY_SCHEMA)).toEqual([]);
  });
});

describe('parsePlanReply', () => {
  it('accepts one valid HOLD (object or fenced JSON text)', () => {
    expect(parsePlanReply(reply(hold))).toEqual({ ok: true, reply: { decision: hold, report: 'ok', cancelWait: null } });
    const txt = '```json\n' + JSON.stringify(reply(hold)) + '\n```';
    expect(parsePlanReply(txt).ok).toBe(true);
  });

  it('rejects two decisions', () => {
    expect(parsePlanReply(reply([hold, hold])).ok).toBe(false);
    expect(parsePlanReply({ decisions: [hold, hold], report: 'x', cancelWait: null }).ok).toBe(false);
  });

  it('rejects report of 601 chars (600 is fine)', () => {
    expect(parsePlanReply(reply(hold, { report: 'x'.repeat(601) })).ok).toBe(false);
    expect(parsePlanReply(reply(hold, { report: 'x'.repeat(600) })).ok).toBe(true);
  });

  it('cancelWait is a string or null; blank becomes null', () => {
    expect(parsePlanReply(reply(hold, { cancelWait: 5 })).ok).toBe(false);
    const r = parsePlanReply(reply(hold, { cancelWait: '   ' }));
    expect(r.ok && r.reply.cancelWait).toBeNull();
  });

  it('rejects unknown fields, unknown actions and missing reason', () => {
    expect(parsePlanReply(reply({ ...hold, timeframe: '15m' })).ok).toBe(false);
    expect(parsePlanReply(reply({ ...hold, action: 'PANIC' })).ok).toBe(false);
    expect(parsePlanReply(reply({ ...hold, reason: '' })).ok).toBe(false);
    expect(parsePlanReply(reply(hold, { extra: 1 })).ok).toBe(false);
  });

  it('WAIT_FOR condition goes through the strict parseWaitCondition', () => {
    const w = { ...hold, action: 'WAIT_FOR', condition: { kind: 'CLOSE_ABOVE', level: 25909, closes: 1 }, then: 'RE_ENTER', expiresInBars: 8, profitRisk: 2 };
    expect(parsePlanReply(reply(w)).ok).toBe(true);
    const bad = parsePlanReply(reply({ ...w, condition: { kind: 'CLOSE_ABOVE', level: '25909', closes: 1 } }));
    expect(bad).toEqual({ ok: false, error: 'BAD_WAIT:BAD_LEVEL' });
    expect(parsePlanReply(reply({ ...w, condition: { kind: 'CLOSE_ABOVE', level: 25909, closes: 1, timeframe: '5m' } }))).toEqual({
      ok: false,
      error: 'BAD_WAIT:NO_TIMEFRAME_FIELD',
    });
  });

  it('ADD is 1 lot; BOOK is a positive integer or ALL', () => {
    expect(parsePlanReply(reply({ ...hold, action: 'ADD', lots: 2, profitRisk: 2 })).ok).toBe(false);
    expect(parsePlanReply(reply({ ...hold, action: 'BOOK', lots: 0, profitRisk: 1 })).ok).toBe(false);
    expect(parsePlanReply(reply({ ...hold, action: 'BOOK', lots: 'ALL', profitRisk: 1 })).ok).toBe(true);
  });
});
