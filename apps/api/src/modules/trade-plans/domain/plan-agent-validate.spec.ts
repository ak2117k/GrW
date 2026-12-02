import { planDecisionWarnings, validatePlanDecision, type PlanValidateContext } from './plan-agent-validate';
import { BAR_MS, type PlanBody, type PlanDecision, type PlanReply, type TradePlanRow, type WaitFor } from './plan.types';

const BAR = Date.UTC(2026, 11, 1, 7, 15); // 12:45 IST bar open

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'TREND_PULLBACK',
  underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
  contract: null,
  entry: { low: 25880, high: 25900 },
  sl: { underlying: 25850, premium: null, rule: 'under 15m swing low' },
  targets: { underlying: [26050], premium: [], rule: 'range high' },
  trail: { rule: 'SWING_15M' },
  add: { allowed: true, minProfitRisk: 1.5, maxLots: 2 },
  book: { rule: 'at target' },
  reentry: { max: 4 },
  waitFor: null,
  standAside: null,
  range: null,
  expiresAt: '2026-12-01T10:00:00.000Z',
  source: 'DEFAULT_SIGNAL',
  ...over,
});

const plan = (over: Partial<TradePlanRow> = {}, b: Partial<PlanBody> = {}): TradePlanRow => ({
  id: 'p1',
  userId: 'u1',
  underlying: 'NIFTY',
  direction: 'LONG',
  setup: 'TREND_PULLBACK',
  status: 'IN_TRADE',
  ownerAgent: 'trade-agent',
  trackerId: 't1',
  createdBy: 'test',
  mode: 'paper',
  body: body(b),
  currentSl: 25850,
  currentTargets: [26050],
  lotsOpen: 1,
  lotsMax: 2,
  reEntriesUsed: 0,
  version: 1,
  validUntil: new Date('2026-12-01T10:00:00Z'),
  lastLookAt: null,
  nextLookAt: null,
  createdAt: new Date('2026-12-01T04:00:00Z'),
  updatedAt: new Date('2026-12-01T04:00:00Z'),
  ...over,
});

const why = { reason: 'because', evidence: ['12:45 close 25,912'], profitRisk: 2, barTs: BAR };
const r = (d: Record<string, unknown>, cancelWait: string | null = null): PlanReply => ({
  decision: { ...why, ...d } as PlanDecision,
  report: 'r',
  cancelWait,
});
const ctx = (p: TradePlanRow, over: Partial<PlanValidateContext> = {}): PlanValidateContext => ({
  plan: p,
  barTs: BAR,
  lastClose: 25912,
  n15: 40,
  ownerRestingOrder: false,
  avgEntryUnderlying: 25890,
  capDistanceUnderlying: 60,
  ...over,
});

/** An IN_TRADE LONG whose SL (25,905) is already beyond entry (max(fill 25,890, band high 25,900) = 25,900). */
const addable = (over: Partial<TradePlanRow> = {}, b: Partial<PlanBody> = {}) => plan({ currentSl: 25905, ...over }, b);

describe('validatePlanDecision', () => {
  it('a clean MOVE_SL up is valid', () => {
    expect(validatePlanDecision(r({ action: 'MOVE_SL', underlyingSl: 25870 }), ctx(plan()))).toEqual([]);
  });

  it('LONG MOVE_SL 25,850 → 25,800 → NEVER_LOOSEN', () => {
    expect(validatePlanDecision(r({ action: 'MOVE_SL', underlyingSl: 25800 }), ctx(plan()))).toEqual(['NEVER_LOOSEN']);
  });

  it('SHORT MOVE_SL up → NEVER_LOOSEN; SL on the wrong side of price → SL_WRONG_SIDE', () => {
    const s = plan({ direction: 'SHORT', currentSl: 26000 });
    expect(validatePlanDecision(r({ action: 'MOVE_SL', underlyingSl: 26050 }), ctx(s))).toEqual(['NEVER_LOOSEN']);
    expect(validatePlanDecision(r({ action: 'MOVE_SL', underlyingSl: 25900 }), ctx(s))).toEqual(['SL_WRONG_SIDE']);
    expect(validatePlanDecision(r({ action: 'MOVE_SL', underlyingSl: 25920 }), ctx(plan()))).toEqual(['SL_WRONG_SIDE']);
  });

  it('LONG target below the last close → TARGET_WRONG_SIDE', () => {
    expect(validatePlanDecision(r({ action: 'MOVE_TARGET', underlyingTargets: [25900] }), ctx(plan()))).toEqual(['TARGET_WRONG_SIDE']);
  });

  describe('NIFTY goalpost: active WAIT_FOR CLOSE_ABOVE 25,909', () => {
    const wait: WaitFor = {
      id: 'w1',
      condition: { kind: 'CLOSE_ABOVE', level: 25909, closes: 1 },
      then: 'RE_ENTER',
      setAt: '2026-12-01T06:30:00.000Z',
      setBarTs: BAR - 2 * BAR_MS,
      expiresAt: '2026-12-01T09:00:00.000Z',
      reason: 'breakout re-entry',
    };
    const watching = plan({ status: 'WATCHING', lotsOpen: 0, trackerId: null }, { waitFor: wait });
    const moved = { action: 'WAIT_FOR', condition: { kind: 'CLOSE_ABOVE', level: 26000, closes: 1 }, then: 'RE_ENTER', expiresInBars: 8 };

    it('new WAIT_FOR CLOSE_ABOVE 26,000 with cancelWait null → GOALPOST_WITHOUT_REASON', () => {
      expect(validatePlanDecision(r(moved, null), ctx(watching, { lastClose: 25880 }))).toEqual(['GOALPOST_WITHOUT_REASON']);
    });

    it("with cancelWait 'retest failed: 13:00 close 25,880' → []", () => {
      expect(validatePlanDecision(r(moved, 'retest failed: 13:00 close 25,880'), ctx(watching, { lastClose: 25880 }))).toEqual([]);
    });

    it('STAND_ASIDE and RE_ENTER replacing it without a reason are goalposts too; blank reason counts as none', () => {
      const sa = { action: 'STAND_ASIDE', until: null, untilMin: 30 };
      expect(validatePlanDecision(r(sa, '  '), ctx(watching))).toEqual(['GOALPOST_WITHOUT_REASON']);
      expect(validatePlanDecision(r({ action: 'RE_ENTER' }), ctx(watching))).toEqual(['GOALPOST_WITHOUT_REASON']);
    });
  });

  it('ADD with add.allowed false → ADD_NOT_ALLOWED', () => {
    expect(validatePlanDecision(r({ action: 'ADD', lots: 1 }), ctx(addable({}, { add: { allowed: false, minProfitRisk: 1.5, maxLots: 2 } })))).toEqual([
      'ADD_NOT_ALLOWED',
    ]);
  });

  describe('ADD rules (defence in depth: the order gate enforces them too)', () => {
    const add = { action: 'ADD', lots: 1 };

    it('a clean ADD (SL beyond entry, 1 → 2 lots, profit:risk ≥ min) is valid', () => {
      expect(validatePlanDecision(r(add), ctx(addable()))).toEqual([]);
    });

    it('LONG SL below entry → ADD_SL_NOT_AT_ENTRY; entry is the stricter of fill and band edge', () => {
      expect(validatePlanDecision(r(add), ctx(plan()))).toEqual(['ADD_SL_NOT_AT_ENTRY']);
      // SL 25,895 is above the fill (25,890) but below the band high (25,900): still refused.
      expect(validatePlanDecision(r(add), ctx(plan({ currentSl: 25895 })))).toEqual(['ADD_SL_NOT_AT_ENTRY']);
      // Fill 25,904 is stricter than the band high: SL 25,903 refused.
      expect(validatePlanDecision(r(add), ctx(plan({ currentSl: 25903 }), { avgEntryUnderlying: 25904 }))).toEqual(['ADD_SL_NOT_AT_ENTRY']);
    });

    it('SHORT SL above entry → ADD_SL_NOT_AT_ENTRY; at/below the stricter entry is fine', () => {
      const s = (sl: number) => plan({ direction: 'SHORT', currentSl: sl });
      const c = { lastClose: 25860, avgEntryUnderlying: 25890 };
      expect(validatePlanDecision(r(add), ctx(s(25885), c))).toEqual(['ADD_SL_NOT_AT_ENTRY']); // band low 25,880 is stricter
      expect(validatePlanDecision(r(add), ctx(s(25880), c))).toEqual([]);
    });

    it('currentSl null or entry unknown → ADD_SL_NOT_AT_ENTRY', () => {
      expect(validatePlanDecision(r(add), ctx(plan({ currentSl: null })))).toContain('ADD_SL_NOT_AT_ENTRY');
      expect(validatePlanDecision(r(add), ctx(addable({}, { entry: null }), { avgEntryUnderlying: null }))).toEqual(['ADD_SL_NOT_AT_ENTRY']);
    });

    it('lotsOpen + 1 over min(lotsMax, add.maxLots, 2) → ADD_OVER_MAX_LOTS', () => {
      expect(validatePlanDecision(r(add), ctx(addable({ lotsOpen: 2 })))).toEqual(['ADD_OVER_MAX_LOTS']);
      expect(validatePlanDecision(r(add), ctx(addable({ lotsMax: 1 })))).toEqual(['ADD_OVER_MAX_LOTS']);
      expect(validatePlanDecision(r(add), ctx(addable({ lotsMax: 5 }, { add: { allowed: true, minProfitRisk: 1.5, maxLots: 1 } })))).toEqual(['ADD_OVER_MAX_LOTS']);
      expect(validatePlanDecision(r(add), ctx(addable({ lotsOpen: 2, lotsMax: 5 }, { add: { allowed: true, minProfitRisk: 1.5, maxLots: 5 } })))).toEqual([
        'ADD_OVER_MAX_LOTS',
      ]);
    });

    it('profitRisk below add.minProfitRisk → ADD_PROFIT_RISK_LOW', () => {
      expect(validatePlanDecision(r({ ...add, profitRisk: 1.2 }), ctx(addable()))).toEqual(['ADD_PROFIT_RISK_LOW']);
    });
  });

  describe('WAIT_FOR with then ADD / RE_ENTER runs the same checks against `then`', () => {
    const waitThen = (then: string, profitRisk = 2) => ({
      action: 'WAIT_FOR',
      condition: { kind: 'CLOSE_ABOVE', level: 25950, closes: 1 },
      then,
      expiresInBars: 4,
      profitRisk,
    });

    it('then ADD: SL not at entry, over max lots, low profit:risk, not allowed', () => {
      expect(validatePlanDecision(r(waitThen('ADD')), ctx(addable()))).toEqual([]);
      expect(validatePlanDecision(r(waitThen('ADD')), ctx(plan()))).toEqual(['ADD_SL_NOT_AT_ENTRY']);
      expect(validatePlanDecision(r(waitThen('ADD')), ctx(addable({ lotsOpen: 2 })))).toEqual(['ADD_OVER_MAX_LOTS']);
      expect(validatePlanDecision(r(waitThen('ADD', 1)), ctx(addable()))).toEqual(['ADD_PROFIT_RISK_LOW']);
      expect(validatePlanDecision(r(waitThen('ADD')), ctx(addable({}, { add: { allowed: false, minProfitRisk: 1.5, maxLots: 2 } })))).toEqual([
        'ADD_NOT_ALLOWED',
      ]);
    });

    it('then ADD with an owner resting order (or unknown) → OWNER_ORDER', () => {
      expect(validatePlanDecision(r(waitThen('ADD')), ctx(addable(), { ownerRestingOrder: true }))).toEqual(['OWNER_ORDER']);
      expect(validatePlanDecision(r(waitThen('ADD')), ctx(addable(), { ownerRestingOrder: null }))).toEqual(['OWNER_ORDER']);
      expect(validatePlanDecision(r(waitThen('LOOK')), ctx(addable(), { ownerRestingOrder: true }))).toEqual([]);
    });

    it('then RE_ENTER: WATCHING only, and the cap must clear the noise', () => {
      const watching = plan({ status: 'WATCHING', lotsOpen: 0 });
      expect(validatePlanDecision(r(waitThen('RE_ENTER')), ctx(watching))).toEqual([]);
      expect(validatePlanDecision(r(waitThen('RE_ENTER')), ctx(plan()))).toEqual(['WRONG_STATUS']);
      // Ruling 2026-12-01: CAP_INSIDE_NOISE is a recorded warning, never a refusal.
      expect(validatePlanDecision(r(waitThen('RE_ENTER')), ctx(watching, { capDistanceUnderlying: 30 }))).toEqual([]);
      expect(planDecisionWarnings(r(waitThen('RE_ENTER')), ctx(watching, { capDistanceUnderlying: 30 }))).toEqual(['CAP_INSIDE_NOISE']);
    });
  });

  describe('CAP_INSIDE_NOISE (expiry-day finding 2026-12-01; RECORD-ONLY by ruling 2026-12-01): a warning on the decision, never a refusal', () => {
    const watching = plan({ status: 'WATCHING', lotsOpen: 0 });

    it('RE_ENTER with cap distance < N15, null cap, or null N15 → warning CAP_INSIDE_NOISE, no problem', () => {
      for (const over of [{ capDistanceUnderlying: 25 }, { capDistanceUnderlying: null }, { n15: null }]) {
        expect(validatePlanDecision(r({ action: 'RE_ENTER' }), ctx(watching, over))).toEqual([]);
        expect(planDecisionWarnings(r({ action: 'RE_ENTER' }), ctx(watching, over))).toEqual(['CAP_INSIDE_NOISE']);
      }
      expect(planDecisionWarnings(r({ action: 'RE_ENTER' }), ctx(watching))).toEqual([]);
    });

    it('ADD with cap distance < N15 → warning only; exits, stops and stand-asides never get it', () => {
      expect(validatePlanDecision(r({ action: 'ADD', lots: 1 }), ctx(addable(), { capDistanceUnderlying: 30 }))).toEqual([]);
      expect(planDecisionWarnings(r({ action: 'ADD', lots: 1 }), ctx(addable(), { capDistanceUnderlying: 30 }))).toEqual(['CAP_INSIDE_NOISE']);
      expect(planDecisionWarnings(r({ action: 'EXIT' }), ctx(plan(), { capDistanceUnderlying: null }))).toEqual([]);
      expect(planDecisionWarnings(r({ action: 'MOVE_SL', underlyingSl: 25870 }), ctx(plan(), { capDistanceUnderlying: null }))).toEqual([]);
      expect(planDecisionWarnings(r({ action: 'STAND_ASIDE', until: null, untilMin: 30 }), ctx(watching, { capDistanceUnderlying: null }))).toEqual([]);
      expect(planDecisionWarnings(r({ action: 'WAIT_FOR', condition: { kind: 'CLOSE_ABOVE', level: 25950, closes: 1 }, then: 'LOOK', expiresInBars: 4, profitRisk: 2 }), ctx(watching, { capDistanceUnderlying: null }))).toEqual([]);
    });

    it('a warning never hides a real problem', () => {
      expect(validatePlanDecision(r({ action: 'RE_ENTER' }), ctx(plan(), { capDistanceUnderlying: 25 }))).toEqual(['WRONG_STATUS']);
    });
  });

  it('MOVE_SL on IN_TRADE with null currentSl → NO_CURRENT_SL', () => {
    expect(validatePlanDecision(r({ action: 'MOVE_SL', underlyingSl: 25870 }), ctx(plan({ currentSl: null })))).toEqual(['NO_CURRENT_SL']);
  });

  it('non-finite lastClose → NO_PRICE for MOVE_SL / MOVE_TARGET', () => {
    expect(validatePlanDecision(r({ action: 'MOVE_SL', underlyingSl: 25870 }), ctx(plan(), { lastClose: Number.NaN }))).toEqual(['NO_PRICE']);
    expect(validatePlanDecision(r({ action: 'MOVE_TARGET', underlyingTargets: [26100] }), ctx(plan(), { lastClose: Number.NaN }))).toEqual(['NO_PRICE']);
    expect(validatePlanDecision(r({ action: 'EXIT' }), ctx(plan(), { lastClose: Number.NaN }))).toEqual([]);
  });

  it('BOOK lots 1 when lotsOpen 1 → BOOK_PARTIAL_NEEDS_LOTS; ALL is fine; 1 of 2 is fine', () => {
    expect(validatePlanDecision(r({ action: 'BOOK', lots: 1 }), ctx(plan()))).toEqual(['BOOK_PARTIAL_NEEDS_LOTS']);
    expect(validatePlanDecision(r({ action: 'BOOK', lots: 'ALL' }), ctx(plan()))).toEqual([]);
    expect(validatePlanDecision(r({ action: 'BOOK', lots: 1 }), ctx(plan({ lotsOpen: 2 })))).toEqual([]);
    expect(validatePlanDecision(r({ action: 'BOOK', lots: 3 }), ctx(plan({ lotsOpen: 2 })))).toEqual(['BOOK_PARTIAL_NEEDS_LOTS']);
  });

  it('B2: HOLD is legal in WATCHING and STOOD_ASIDE; not in ENTRY_PENDING', () => {
    expect(validatePlanDecision(r({ action: 'HOLD' }), ctx(plan({ status: 'WATCHING' })))).toEqual([]);
    expect(validatePlanDecision(r({ action: 'HOLD' }), ctx(plan({ status: 'STOOD_ASIDE' })))).toEqual([]);
    expect(validatePlanDecision(r({ action: 'HOLD' }), ctx(plan({ status: 'ENTRY_PENDING' })))).toEqual(['WRONG_STATUS']);
  });

  it('RE_ENTER on IN_TRADE → WRONG_STATUS; EXIT on WATCHING → WRONG_STATUS', () => {
    expect(validatePlanDecision(r({ action: 'RE_ENTER' }), ctx(plan()))).toEqual(['WRONG_STATUS']);
    expect(validatePlanDecision(r({ action: 'EXIT' }), ctx(plan({ status: 'WATCHING' })))).toEqual(['WRONG_STATUS']);
  });

  it('barTs of the previous bar → STALE_BAR', () => {
    expect(validatePlanDecision(r({ action: 'EXIT', barTs: BAR - BAR_MS }), ctx(plan()))).toEqual(['STALE_BAR']);
  });

  it('MOVE_SL with ownerRestingOrder true → OWNER_ORDER (unknown too); EXIT is never blocked by the owner rule', () => {
    expect(validatePlanDecision(r({ action: 'MOVE_SL', underlyingSl: 25870 }), ctx(plan(), { ownerRestingOrder: true }))).toEqual(['OWNER_ORDER']);
    expect(validatePlanDecision(r({ action: 'MOVE_SL', underlyingSl: 25870 }), ctx(plan(), { ownerRestingOrder: null }))).toEqual(['OWNER_ORDER']);
    expect(validatePlanDecision(r({ action: 'EXIT' }), ctx(plan(), { ownerRestingOrder: true }))).toEqual([]);
  });

  it('every action but HOLD needs profit:risk; every decision needs evidence', () => {
    expect(validatePlanDecision(r({ action: 'EXIT', profitRisk: null }), ctx(plan()))).toEqual(['NO_PROFIT_RISK']);
    expect(validatePlanDecision(r({ action: 'HOLD', profitRisk: null }), ctx(plan()))).toEqual([]);
    expect(validatePlanDecision(r({ action: 'HOLD', evidence: [' '] }), ctx(plan()))).toEqual(['NO_EVIDENCE']);
  });

  it('a WAIT_FOR built outside parsePlanReply with a bad condition → BAD_WAIT', () => {
    const d = { action: 'WAIT_FOR', condition: { kind: 'CLOSE_ABOVE', level: -1, closes: 1 }, then: 'LOOK', expiresInBars: 4 };
    expect(validatePlanDecision(r(d), ctx(plan()))).toEqual(['BAD_WAIT']);
  });
});
