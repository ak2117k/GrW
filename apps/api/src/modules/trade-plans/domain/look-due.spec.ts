import { lookDue, LEVEL_TOUCH_N15 } from './look-due';
import type { Bar15, PlanBody, TradePlanRow, WaitFor } from './plan.types';
import { BAR_MS } from './plan.types';
import { CRON_OFFSET_MS, nextClose, PLAN_BAR_CRON, PLAN_CRON_OFFSET_MS, WAIT_FIRE_GRACE_MS, waitMetFresh } from './schedule';

const T = Date.parse('2026-12-02T10:45:00+05:30');
const bar = (close: number, ts = T): Bar15 => ({ ts, open: close, high: close + 5, low: close - 5, close });

function body(over: Partial<PlanBody> = {}): PlanBody {
  return {
    setup: 'DEFAULT',
    underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
    contract: null,
    entry: null,
    sl: { underlying: null, premium: null, rule: '' },
    targets: { underlying: [], premium: [], rule: '' },
    trail: { rule: 'NONE' },
    add: { allowed: false, minProfitRisk: 2, maxLots: 2 },
    book: { rule: '' },
    reentry: { max: 2 },
    waitFor: null,
    standAside: null,
    range: null,
    expiresAt: '2026-12-02T10:00:00.000Z',
    source: 'CODE',
    ...over,
  };
}
const plan = (status: TradePlanRow['status'], b: Partial<PlanBody> = {}): TradePlanRow =>
  ({ id: 'p', userId: 'u', underlying: 'NIFTY', direction: 'LONG', setup: 'DEFAULT', status, body: body(b) }) as unknown as TradePlanRow;
const wait = (level: number): WaitFor => ({
  id: 'w1',
  condition: { kind: 'CLOSE_ABOVE', level, closes: 1 },
  then: 'LOOK',
  setAt: '',
  setBarTs: T - BAR_MS,
  expiresAt: '',
  reason: 'r',
});

describe('lookDue', () => {
  it('IN_TRADE → BAR_CLOSE every bar', () => {
    expect(lookDue(plan('IN_TRADE'), bar(26000), 10)).toBe('BAR_CLOSE');
    expect(lookDue(plan('IN_TRADE'), null, null)).toBe('BAR_CLOSE');
  });

  it('STOOD_ASIDE / ENTRY_PENDING / terminal → null', () => {
    for (const s of ['STOOD_ASIDE', 'ENTRY_PENDING', 'DONE', 'CANCELLED'] as const) expect(lookDue(plan(s, { waitFor: wait(26001) }), bar(26000), 10)).toBeNull();
  });

  it('WATCHING with a near wait → WAIT_NEAR', () => {
    expect(lookDue(plan('WATCHING', { waitFor: wait(26004) }), bar(26000), 10)).toBe('WAIT_NEAR');
  });

  it('WATCHING closed within 0.25 N15 of the entry zone → LEVEL_TOUCH; just outside → null', () => {
    expect(lookDue(plan('WATCHING', { entry: { low: 26002, high: 26010 } }), bar(26000), 10)).toBe('LEVEL_TOUCH');
    expect(lookDue(plan('WATCHING', { entry: { low: 25990, high: 25997.5 } }), bar(26000), 10)).toBe('LEVEL_TOUCH');
    expect(lookDue(plan('WATCHING', { entry: { low: 26003, high: 26010 } }), bar(26000), 10)).toBeNull();
    expect(LEVEL_TOUCH_N15).toBe(0.25);
  });

  it('WATCHING closed within 0.25 N15 of a range edge → LEVEL_TOUCH', () => {
    expect(lookDue(plan('WATCHING', { range: { low: 25950, high: 26002, touchesLow: 2, touchesHigh: 2 } }), bar(26000), 10)).toBe('LEVEL_TOUCH');
    expect(lookDue(plan('WATCHING', { range: { low: 25998, high: 26100, touchesLow: 2, touchesHigh: 2 } }), bar(26000), 10)).toBe('LEVEL_TOUCH');
  });

  it('WATCHING 3 N15 from every level → null', () => {
    const p = plan('WATCHING', { waitFor: wait(26030), entry: { low: 26030, high: 26040 }, range: { low: 25970, high: 26030, touchesLow: 2, touchesHigh: 2 } });
    expect(lookDue(p, bar(26000), 10)).toBeNull();
  });

  it('WATCHING without a bar or an N15 → null (never a guess)', () => {
    const p = plan('WATCHING', { waitFor: wait(26001) });
    expect(lookDue(p, null, 10)).toBeNull();
    expect(lookDue(p, bar(26000), null)).toBeNull();
    expect(lookDue(p, bar(26000), 0)).toBeNull();
  });
});

describe('schedule', () => {
  it('cron fires 20 s after each 15m close', () => {
    expect(PLAN_BAR_CRON).toBe('20 0,15,30,45 * * * *');
    expect(CRON_OFFSET_MS).toBe(20_000);
    expect(PLAN_CRON_OFFSET_MS).toBe(20_000);
    expect(WAIT_FIRE_GRACE_MS).toBe(60_000);
  });

  it('nextClose is the next 15m boundary strictly after now', () => {
    expect(nextClose(new Date(T + 20_000)).getTime()).toBe(T + BAR_MS);
    expect(nextClose(new Date(T)).getTime()).toBe(T + BAR_MS);
  });

  it('a wait is fresh only when met on the latest closed bar and the pass is within 60 s of its close', () => {
    const last = T - BAR_MS; // the 10:30 bar, closed at 10:45
    expect(waitMetFresh(last, last, T + CRON_OFFSET_MS)).toBe(true);
    expect(waitMetFresh(last, last, T + 61_000)).toBe(false); // late pass
    expect(waitMetFresh(last - BAR_MS, last, T + CRON_OFFSET_MS)).toBe(false); // older bar = missed pass
    expect(waitMetFresh(null, last, T + CRON_OFFSET_MS)).toBe(false);
  });

  it('a bucket that ends early (MCX 23:45 → 23:55) is judged from its real end', () => {
    const b = Date.parse('2026-12-02T23:45:00+05:30');
    const end = Date.parse('2026-12-02T23:55:00+05:30');
    expect(waitMetFresh(b, b, end + 30_000, end)).toBe(true);
    expect(waitMetFresh(b, b, end + 61_000, end)).toBe(false);
  });
});
