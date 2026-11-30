import { findTypeArrayEnumCombos } from '../../news-ai/domain/news-ai.schemas';
import {
  extractJsonObject,
  normaliseUnderlying,
  PROBABILITY_MAX,
  PROBABILITY_MIN,
  REASON_MAX,
  SUMMARY_MAX,
  THREAD_VIEW_SCHEMA,
  THREAD_VIEWS_MAX,
  UNPRICED_REASON,
  validateThreadReply,
} from './thread.schema';

const MADE = new Date('2026-11-29T10:00:00Z');
const WINDOW = new Date('2026-12-20T09:34:00Z');
const TRADEABLE = new Set(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'SBIN', 'GOLD']);
const ctx = (over: Partial<Parameters<typeof validateThreadReply>[1]> = {}) => ({
  tradeable: TRADEABLE,
  allowed: over.allowed ?? over.tradeable ?? TRADEABLE,
  madeAt: MADE,
  windowEnd: WINDOW,
  eventHorizon: null,
  ...over,
});

const item = (over: Record<string, unknown> = {}) => ({
  underlying: 'BANKNIFTY',
  direction: 'DOWN',
  probability: 0.62,
  moveBand: 'MEDIUM',
  horizonEnd: '2026-12-04T10:00:00Z',
  pricedIn: 0.3,
  reasons: ['a hike hurts bank NIMs short term', 'two independent sources'],
  ...over,
});

describe('THREAD_VIEW_SCHEMA', () => {
  it('has no type-array + enum combination (Vertex rejects it)', () => {
    expect(findTypeArrayEnumCombos(THREAD_VIEW_SCHEMA)).toEqual([]);
  });

  it('requires every ThreadView field', () => {
    const v = (THREAD_VIEW_SCHEMA as any).properties.views.items;
    expect(v.required).toEqual(expect.arrayContaining(['underlying', 'direction', 'probability', 'moveBand', 'horizonEnd', 'pricedIn', 'reasons']));
    expect(v.properties.direction.enum).toEqual(['UP', 'DOWN']);
    expect(v.properties.moveBand.enum).toEqual(['SMALL', 'MEDIUM', 'LARGE']);
  });
});

describe('validateThreadReply', () => {
  it('passes a good reply through as ThreadView[]', () => {
    const r = validateThreadReply({ importance: 72, summary: 'hike odds rising', views: [item()] }, ctx());
    expect(r.importance).toBe(72);
    expect(r.views).toEqual([
      {
        underlying: 'BANKNIFTY',
        direction: 'DOWN',
        probability: 0.62,
        moveBand: 'MEDIUM',
        horizonEnd: '2026-12-04T10:00:00.000Z',
        pricedIn: 0.3,
        reasons: ['a hike hurts bank NIMs short term', 'two independent sources'],
      },
    ]);
    expect(r.dropped).toEqual([]);
  });

  it(`clamps probability into [${PROBABILITY_MIN}, ${PROBABILITY_MAX}]; below 0.5 flips the direction with 1 − p`, () => {
    const r = validateThreadReply(
      {
        importance: 50,
        summary: '',
        views: [
          item({ underlying: 'NIFTY', probability: 0.99 }),
          item({ underlying: 'SBIN', direction: 'DOWN', probability: 0.31 }),
          item({ underlying: 'GOLD', probability: 72 }),
          item({ underlying: 'FINNIFTY', direction: 'UP', probability: 0.02 }),
        ],
      },
      ctx(),
    );
    expect(r.views.map((v) => [v.underlying, v.direction, v.probability])).toEqual([
      ['NIFTY', 'DOWN', 0.95],
      ['SBIN', 'UP', 0.69],
      ['GOLD', 'DOWN', 0.72],
      ['FINNIFTY', 'DOWN', 0.95],
    ]);
  });

  it("an underlying not in the thread's allowedUnderlyings is dropped even when tradeable", () => {
    const r = validateThreadReply({ importance: 50, summary: '', views: [item(), item({ underlying: 'GOLD' })] }, ctx({ allowed: new Set(['BANKNIFTY']) }));
    expect(r.views.map((v) => v.underlying)).toEqual(['BANKNIFTY']);
    expect(r.dropped).toEqual([{ underlying: 'GOLD', reason: "not in this thread's allowed underlyings" }]);
  });

  it('final fix I4: a tradeable, allowed underlying with no stored price line in the last 2 sessions is context only (dropped, not graded)', () => {
    const r = validateThreadReply({ importance: 50, summary: '', views: [item(), item({ underlying: 'SBIN' })] }, ctx({ priced: new Set(['BANKNIFTY']) }));
    expect(r.views.map((v) => v.underlying)).toEqual(['BANKNIFTY']);
    expect(r.dropped).toEqual([{ underlying: 'SBIN', reason: UNPRICED_REASON }]);
    expect(UNPRICED_REASON).toBe('no stored price line in the last 2 sessions: context only, not graded');
    // without a priced set (not read), nothing is dropped for it
    expect(validateThreadReply({ importance: 50, summary: '', views: [item({ underlying: 'SBIN' })] }, ctx()).views).toHaveLength(1);
  });

  it('drops a non-finite probability', () => {
    const r = validateThreadReply({ importance: 50, summary: '', views: [item({ probability: 'high' })] }, ctx());
    expect(r.views).toEqual([]);
    expect(r.dropped[0]).toEqual({ underlying: 'BANKNIFTY', reason: 'probability not a number' });
  });

  it('drops a non-tradeable underlying and maps sectors to their index (BANKS → BANKNIFTY, FINANCIALS → FINNIFTY)', () => {
    const r = validateThreadReply(
      {
        importance: 50,
        summary: '',
        views: [item({ underlying: 'banks' }), item({ underlying: 'Financials' }), item({ underlying: 'HDFCLIFE' }), item({ underlying: 'USDINR' }), item({ underlying: 'IT' })],
      },
      ctx(),
    );
    expect(r.views.map((v) => v.underlying)).toEqual(['BANKNIFTY', 'FINNIFTY']);
    expect(r.dropped).toEqual([
      { underlying: 'HDFCLIFE', reason: 'not a tradeable F&O/MCX underlying' },
      { underlying: 'USDINR', reason: 'not a tradeable F&O/MCX underlying' },
      { underlying: 'IT', reason: 'not a tradeable F&O/MCX underlying' },
    ]);
  });

  it('keeps the first of duplicate underlyings', () => {
    const r = validateThreadReply({ importance: 50, summary: '', views: [item(), item({ underlying: 'BANKS', direction: 'UP' })] }, ctx());
    expect(r.views).toHaveLength(1);
    expect(r.views[0].direction).toBe('DOWN');
    expect(r.dropped).toEqual([{ underlying: 'BANKNIFTY', reason: 'duplicate underlying' }]);
  });

  it('caps horizonEnd at the thread window and drops one not after madeAt', () => {
    const r = validateThreadReply(
      { importance: 50, summary: '', views: [item({ horizonEnd: '2027-01-30T10:00:00Z' }), item({ underlying: 'NIFTY', horizonEnd: '2026-11-29T09:00:00Z' }), item({ underlying: 'SBIN', horizonEnd: 'soon' })] },
      ctx(),
    );
    expect(r.views.map((v) => [v.underlying, v.horizonEnd])).toEqual([['BANKNIFTY', WINDOW.toISOString()]]);
    expect(r.dropped.map((d) => d.underlying)).toEqual(['NIFTY', 'SBIN']);
  });

  it('an event-linked thread holds every view until event + settle (never graded before the event)', () => {
    const settle = new Date('2026-12-07T04:30:00Z');
    const r = validateThreadReply({ importance: 50, summary: '', views: [item({ horizonEnd: '2026-11-30T10:00:00Z' })] }, ctx({ eventHorizon: settle, windowEnd: settle }));
    expect(r.views[0].horizonEnd).toBe(settle.toISOString());
  });

  it('drops bad direction / moveBand, clamps pricedIn, trims reasons, caps the view count', () => {
    const names = Array.from({ length: 10 }, (_, i) => `STOCK${i}`);
    const many = names.map((underlying) => item({ underlying }));
    expect(validateThreadReply({ importance: 1, summary: '', views: many }, ctx({ tradeable: new Set(names) })).views).toHaveLength(THREAD_VIEWS_MAX);
    const r = validateThreadReply(
      {
        importance: 140,
        summary: 'z'.repeat(900),
        views: [
          item({ direction: 'SIDEWAYS' }),
          item({ underlying: 'NIFTY', moveBand: 'HUGE' }),
          item({ underlying: 'SBIN', pricedIn: 70, reasons: ['  x  ', '', 'y'.repeat(900), 3] }),
          item({ underlying: 'GOLD', pricedIn: 400 }),
        ],
      },
      ctx(),
    );
    expect(r.importance).toBe(100);
    expect(r.summary.length).toBeLessThanOrEqual(SUMMARY_MAX);
    expect(r.views).toHaveLength(2);
    expect(r.views[0].pricedIn).toBe(0.7); // a percentage → /100
    expect(r.views[1].pricedIn).toBe(1);
    expect(r.views[0].reasons[0]).toBe('x');
    expect(r.views[0].reasons[1].length).toBeLessThanOrEqual(REASON_MAX);
    expect(REASON_MAX).toBe(200);
    expect(SUMMARY_MAX).toBe(200);
    expect(r.views[0].reasons).toHaveLength(2);
    expect(r.dropped.map((d) => d.reason)).toEqual(['direction must be UP or DOWN', 'moveBand must be SMALL, MEDIUM or LARGE']);
  });

  it('throws on an unusable reply shape (no view is written)', () => {
    expect(() => validateThreadReply(null, ctx())).toThrow();
    expect(() => validateThreadReply({ importance: 50 }, ctx())).toThrow(/views/);
    expect(() => validateThreadReply([1, 2], ctx())).toThrow();
  });

  it('a missing / non-numeric importance → null (the thread keeps its importance)', () => {
    expect(validateThreadReply({ summary: '', views: [] }, ctx()).importance).toBeNull();
  });
});

describe('helpers', () => {
  it('normaliseUnderlying', () => {
    expect(normaliseUnderlying(' nifty 50 ')).toBe('NIFTY');
    expect(normaliseUnderlying('NIFTY BANK')).toBe('BANKNIFTY');
    expect(normaliseUnderlying('banks')).toBe('BANKNIFTY');
    expect(normaliseUnderlying('financials')).toBe('FINNIFTY');
    expect(normaliseUnderlying('sbin')).toBe('SBIN');
  });

  it('extractJsonObject tolerates a fence and throws on prose', () => {
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(() => extractJsonObject('no json here')).toThrow();
  });
});
