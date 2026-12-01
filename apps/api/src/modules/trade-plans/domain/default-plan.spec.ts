import { parseTradePlansConfig } from '../trade-plans.config';
import { defaultPlanFromFill, defaultPlanFromTracker, NO_NUMERIC_SL_LOOK_NOW } from './default-plan';
import type { PlanContract } from './plan.types';

const NOW = new Date('2026-12-01T05:00:00.000Z'); // 10:30 IST
const CLOSE = new Date('2026-12-01T10:00:00.000Z'); // 15:30 IST
const REF = { exchange: 'NSE', token: '26000', symbol: 'NIFTY' };
const SHADOW = parseTradePlansConfig({ TRADE_PLANS: 'shadow' });
const ON = parseTradePlansConfig({ TRADE_PLANS: 'on' });

const contract = (kind: PlanContract['kind'], tradingsymbol: string): PlanContract => ({
  exchange: 'NFO',
  token: '43210',
  tradingsymbol,
  lotSize: 75,
  tick: 0.05,
  kind,
  expiry: '2026-12-02',
});
const CE = contract('CE', 'NIFTY02DEC2626000CE');
const PE = contract('PE', 'NIFTY02DEC2626000PE');
const FUT = contract('FUT', 'NIFTY30DEC26FUT');

const fill = (over: Partial<Parameters<typeof defaultPlanFromFill>[0]> = {}) =>
  defaultPlanFromFill({
    userId: 'u1',
    trackerId: 't1',
    underlying: 'NIFTY',
    underlyingRef: REF,
    contract: CE,
    side: 'BUY',
    qty: 75,
    lots: 1,
    sl: 92.5,
    targets: [140, 165],
    now: NOW,
    venueClose: CLOSE,
    cfg: SHADOW,
    ...over,
  });

describe('defaultPlanFromFill', () => {
  it("CE BUY fill -> LONG, IN_TRADE, lotsOpen 1, lotsMax 2, mode 'shadow' under TRADE_PLANS=shadow", () => {
    const p = fill();
    expect(p).toMatchObject({
      userId: 'u1',
      trackerId: 't1',
      underlying: 'NIFTY',
      direction: 'LONG',
      setup: 'DEFAULT',
      status: 'IN_TRADE',
      lotsOpen: 1,
      lotsMax: 2,
      mode: 'shadow',
      reEntriesUsed: 0,
      lastLookAt: null,
    });
    expect(p.body).toMatchObject({
      setup: 'DEFAULT',
      source: 'DEFAULT_SIGNAL',
      underlyingRef: REF,
      contract: CE,
      sl: { underlying: null, premium: 92.5 },
      targets: { underlying: [], premium: [140, 165] },
      add: { allowed: false, maxLots: 2 },
      reentry: { max: 4 },
      waitFor: null,
      standAside: null,
    });
    // currentSl / currentTargets are UNDERLYING levels: none until the first look sets the 15m structure SL.
    expect(p.currentSl).toBeNull();
    expect(p.currentTargets).toEqual([]);
    expect(p.nextLookAt).toEqual(NOW);
  });

  it('PE BUY fill -> SHORT', () => {
    expect(fill({ contract: PE }).direction).toBe('SHORT');
  });

  it('FUT SELL fill -> SHORT', () => {
    expect(fill({ contract: FUT, side: 'SELL' }).direction).toBe('SHORT');
  });

  it('CE SELL -> SHORT, PE SELL -> LONG, FUT BUY -> LONG', () => {
    expect(fill({ side: 'SELL' }).direction).toBe('SHORT');
    expect(fill({ contract: PE, side: 'SELL' }).direction).toBe('LONG');
    expect(fill({ contract: FUT }).direction).toBe('LONG');
  });

  it("mode 'live' only under TRADE_PLANS=on", () => {
    expect(fill({ cfg: ON }).mode).toBe('live');
  });

  it('expiresAt = venue close (body.expiresAt and validUntil)', () => {
    const p = fill();
    expect(p.body.expiresAt).toBe(CLOSE.toISOString());
    expect(p.validUntil).toEqual(CLOSE);
  });

  it('does not alias the caller arrays/objects', () => {
    const targets = [140];
    const p = fill({ targets });
    targets.push(999);
    expect(p.body.targets.premium).toEqual([140]);
    expect(p.body.contract).not.toBe(CE);
  });
});

const tracker = (over: Partial<{ symbol: string; qty: number }> = {}) => ({
  id: 't9',
  userId: 'u1',
  symbol: 'NIFTY02DEC2626000PE',
  exchange: 'NFO',
  token: '43211',
  qty: 150,
  ...over,
});

const fromTrackerOrNull = (over: Partial<Parameters<typeof defaultPlanFromTracker>[0]> = {}) =>
  defaultPlanFromTracker({
    tracker: tracker(),
    underlying: 'NIFTY',
    underlyingRef: REF,
    contract: PE,
    thesis: null,
    brief: null,
    now: NOW,
    venueClose: CLOSE,
    cfg: SHADOW,
    ...over,
  });
const fromTracker = (over: Partial<Parameters<typeof defaultPlanFromTracker>[0]> = {}) => {
  const p = fromTrackerOrNull(over);
  if (!p) throw new Error('expected a plan');
  return p;
};

describe('defaultPlanFromTracker', () => {
  it('tracker qty 0 -> null (no plan for a non-existent position)', () => {
    expect(fromTrackerOrNull({ tracker: tracker({ qty: 0 }) })).toBeNull();
  });

  it('thesis direction words are normalised before the disagreement check (BEARISH = SHORT, BULLISH = LONG)', () => {
    const agree = fromTracker({ thesis: { direction: 'bearish', invalidation: null, targetPrice: null, reason: 'x' } });
    expect(agree.body.sl.rule).not.toMatch(/disagrees/i);
    const clash = fromTracker({ thesis: { direction: 'BULLISH', invalidation: null, targetPrice: null, reason: 'x' } });
    expect(clash.body.sl.rule).toMatch(/LONG disagrees/);
  });

  it('no thesis -> sl.underlying null and nextLookAt = now (explicit "look now", no guessed unit)', () => {
    const p = fromTracker();
    expect(p.body.sl.underlying).toBeNull();
    expect(p.body.sl.premium).toBeNull();
    expect(p.currentSl).toBeNull();
    expect(p.body.sl.rule.startsWith(NO_NUMERIC_SL_LOOK_NOW)).toBe(true);
    expect(p.nextLookAt).toEqual(NOW);
    expect(p.body.source).toBe('DEFAULT_THESIS');
    expect(p).toMatchObject({ setup: 'DEFAULT', status: 'IN_TRADE', trackerId: 't9', userId: 'u1', mode: 'shadow' });
  });

  it('owner PE bought 2 lots -> SHORT, lotsOpen 2 (quantity follows the broker)', () => {
    const p = fromTracker();
    expect(p.direction).toBe('SHORT');
    expect(p.lotsOpen).toBe(2);
    expect(p.lotsMax).toBe(2);
  });

  it('a short CE (negative qty) -> SHORT', () => {
    expect(fromTracker({ tracker: tracker({ symbol: 'NIFTY02DEC2626000CE', qty: -75 }), contract: CE }).direction).toBe(
      'SHORT',
    );
  });

  it('thesis with numbers: SL stays null (unit not machine-known), thesis + brief text copied into sl.rule / book.rule', () => {
    const p = fromTracker({
      thesis: { direction: 'SHORT', invalidation: 26120, targetPrice: 25850, reason: 'rejection at PDH' },
      brief: 'Bearish below 26100, book half at 25900',
    });
    expect(p.body.sl.underlying).toBeNull();
    expect(p.body.sl.premium).toBeNull();
    expect(p.currentSl).toBeNull();
    expect(p.body.targets.underlying).toEqual([]);
    expect(p.body.targets.premium).toEqual([]);
    expect(p.currentTargets).toEqual([]);
    expect(p.body.sl.rule).toContain(NO_NUMERIC_SL_LOOK_NOW);
    expect(p.body.sl.rule).toContain('rejection at PDH');
    expect(p.body.sl.rule).toContain('26120');
    expect(p.body.sl.rule).toMatch(/unit unknown/i);
    expect(p.body.targets.rule).toContain('25850');
    expect(p.body.book.rule).toContain('Bearish below 26100, book half at 25900');
    expect(p.nextLookAt).toEqual(NOW);
  });

  it('thesis direction disagreeing with the position is flagged, the broker position decides direction', () => {
    const p = fromTracker({ thesis: { direction: 'LONG', invalidation: null, targetPrice: null, reason: 'x' } });
    expect(p.direction).toBe('SHORT');
    expect(p.body.sl.rule).toMatch(/disagrees/i);
  });

  it('expiresAt = venue close', () => {
    const p = fromTracker();
    expect(p.body.expiresAt).toBe(CLOSE.toISOString());
    expect(p.validUntil).toEqual(CLOSE);
  });
});
