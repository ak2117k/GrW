import { parseTradePlansConfig } from '../trade-plans.config';
import { applyDecision, applyOwnerEvent, planExpiryMs, resolvePendingAdd, transitionProblems } from './plan-transitions';
import { BAR_MS, type PlanBody, type PlanDecision, type TradePlanRow, type WaitFor } from './plan.types';

const BAR = Date.UTC(2026, 11, 1, 7, 15); // 12:45 IST bar open
const NOW = new Date(BAR + BAR_MS + 20_000);
const cfg = parseTradePlansConfig({ TRADE_PLANS: 'shadow' });

const body = (over: Partial<PlanBody> = {}): PlanBody => ({
  setup: 'TREND_PULLBACK',
  underlyingRef: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' },
  contract: { exchange: 'NFO', token: '43210', tradingsymbol: 'NIFTY02DEC2625900CE', lotSize: 75, tick: 0.05, kind: 'CE', expiry: '2026-12-02' },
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
  version: 3,
  validUntil: new Date('2026-12-01T10:00:00.000Z'),
  lastLookAt: null,
  nextLookAt: new Date(BAR + 2 * BAR_MS),
  createdAt: new Date(BAR - 10 * BAR_MS),
  updatedAt: new Date(BAR - BAR_MS),
  ...over,
});

const base = { reason: 'r', evidence: ['e'], profitRisk: 1.5, barTs: BAR };
const dec = (d: Record<string, unknown>): PlanDecision => ({ ...base, ...d }) as PlanDecision;
const ctx = (over: Partial<{ actor: TradePlanRow['ownerAgent']; cancelWait: string | null; now: Date }> = {}) => ({
  actor: 'trade-agent' as const,
  now: NOW,
  cfg,
  cancelWait: null,
  ...over,
}) as Parameters<typeof applyDecision>[2];

const wait = (over: Partial<WaitFor> = {}): WaitFor => ({
  id: 'w-old',
  condition: { kind: 'CLOSE_ABOVE', level: 25950, closes: 1 },
  then: 'RE_ENTER',
  setAt: new Date(BAR - BAR_MS).toISOString(),
  setBarTs: BAR - 2 * BAR_MS,
  expiresAt: '2026-12-01T09:00:00.000Z',
  reason: 'old',
  ...over,
});

const kinds = (r: { events: Array<{ kind: string }> }) => r.events.map((e) => e.kind);

describe('applyDecision — transitions table', () => {
  it('WATCHING + RE_ENTER → ENTRY_PENDING (+REENTER)', () => {
    const r = applyDecision(plan({ status: 'WATCHING', lotsOpen: 0 }), dec({ action: 'RE_ENTER' }), ctx());
    expect(r.patch.status).toBe('ENTRY_PENDING');
    expect(r.effects).toEqual([{ kind: 'REENTER' }]);
    expect(kinds(r)).toEqual(['STATUS']);
    expect(r.events[0].payload).toMatchObject({ from: 'WATCHING', to: 'ENTRY_PENDING', action: 'RE_ENTER' });
    expect(r.patch.reEntriesUsed).toBeUndefined(); // counted on the fill (Task 19 / 22), never on the ask
  });

  it('WATCHING + RE_ENTER with an active WAIT_FOR → the wait is cancelled with the reason', () => {
    const r = applyDecision(plan({ status: 'WATCHING', lotsOpen: 0 }, { waitFor: wait() }), dec({ action: 'RE_ENTER' }), ctx({ cancelWait: 'retest held early' }));
    expect(r.patch.body?.waitFor).toBeNull();
    expect(kinds(r)).toEqual(['WAIT_CANCELLED', 'STATUS']);
    expect(r.events[0].payload).toMatchObject({ waitId: 'w-old', reason: 'retest held early' });
  });

  it('IN_TRADE + EXIT with re-entries left and before expiry → WATCHING (+EXIT)', () => {
    const r = applyDecision(plan({ reEntriesUsed: 1 }), dec({ action: 'EXIT' }), ctx());
    expect(r.patch.status).toBe('WATCHING');
    expect(r.patch.lotsOpen).toBe(0);
    expect(r.effects).toEqual([{ kind: 'EXIT' }]);
    expect(kinds(r)).toEqual(['STATUS']);
  });

  it('EXIT with reEntriesUsed 4 → DONE', () => {
    const r = applyDecision(plan({ reEntriesUsed: 4 }), dec({ action: 'EXIT' }), ctx());
    expect(r.patch.status).toBe('DONE');
    expect(r.patch.nextLookAt).toBeNull();
    expect(r.effects).toEqual([{ kind: 'EXIT' }]);
  });

  it('EXIT with body.reentry.max 9 is still capped by the config (4 per plan)', () => {
    const r = applyDecision(plan({ reEntriesUsed: 4 }, { reentry: { max: 9 } }), dec({ action: 'EXIT' }), ctx());
    expect(r.patch.status).toBe('DONE');
  });

  it('EXIT after expiresAt → DONE', () => {
    const r = applyDecision(plan(), dec({ action: 'EXIT' }), ctx({ now: new Date('2026-12-01T10:00:00.000Z') }));
    expect(r.patch.status).toBe('DONE');
  });

  it('EXIT after validUntil (earlier than body.expiresAt) → DONE', () => {
    const r = applyDecision(plan({ validUntil: new Date(NOW.getTime() - 1) }), dec({ action: 'EXIT' }), ctx());
    expect(r.patch.status).toBe('DONE');
  });

  it('EXIT to WATCHING drops a WAIT_FOR whose `then` needs a position (ADD / EXIT)', () => {
    const r = applyDecision(plan({}, { waitFor: wait({ then: 'ADD' }) }), dec({ action: 'EXIT' }), ctx());
    expect(r.patch.body?.waitFor).toBeNull();
    expect(kinds(r)).toEqual(['WAIT_CANCELLED', 'STATUS']);
  });

  it('IN_TRADE + BOOK ALL → same as EXIT', () => {
    const r = applyDecision(plan({ lotsOpen: 2 }), dec({ action: 'BOOK', lots: 'ALL' }), ctx());
    expect(r.patch.status).toBe('WATCHING');
    expect(r.patch.lotsOpen).toBe(0);
    expect(r.effects).toEqual([{ kind: 'EXIT' }]);
  });

  it('IN_TRADE + BOOK 1 of 2 → stays IN_TRADE, lotsOpen 1 (+BOOK 1)', () => {
    const r = applyDecision(plan({ lotsOpen: 2 }), dec({ action: 'BOOK', lots: 1 }), ctx());
    expect(r.patch.status).toBeUndefined();
    expect(r.patch.lotsOpen).toBe(1);
    expect(r.effects).toEqual([{ kind: 'BOOK', lots: 1 }]);
  });

  it('MOVE_SL → currentSl + SL_MOVED (+ARM_SL)', () => {
    const r = applyDecision(plan(), dec({ action: 'MOVE_SL', underlyingSl: 25870 }), ctx());
    expect(r.patch.currentSl).toBe(25870);
    expect(kinds(r)).toEqual(['SL_MOVED']);
    expect(r.events[0].payload).toMatchObject({ from: 25850, to: 25870 });
    expect(r.effects).toEqual([{ kind: 'ARM_SL', underlying: 25870 }]);
  });

  it('MOVE_TARGET → currentTargets + TARGET_MOVED', () => {
    const r = applyDecision(plan(), dec({ action: 'MOVE_TARGET', underlyingTargets: [26020, 26100] }), ctx());
    expect(r.patch.currentTargets).toEqual([26020, 26100]);
    expect(kinds(r)).toEqual(['TARGET_MOVED']);
    expect(r.effects).toEqual([{ kind: 'NONE' }]);
  });

  it('ADD → (+ADD), body.pendingAdd set, lots counted on the fill', () => {
    const r = applyDecision(plan(), dec({ action: 'ADD', lots: 1 }), ctx());
    expect(r.effects).toEqual([{ kind: 'ADD' }]);
    expect(r.patch.lotsOpen).toBeUndefined();
    expect((r.patch.body as unknown as { pendingAdd: unknown }).pendingAdd).toEqual({ barTs: BAR, version: 3 });
  });

  it('a second ADD while one is pending → ADD_PENDING', () => {
    const p = plan({}, { pendingAdd: { barTs: BAR, version: 3 } } as Partial<PlanBody>);
    expect(transitionProblems(p, dec({ action: 'ADD', lots: 1 }))).toContain('ADD_PENDING');
    expect(transitionProblems(p, dec({ action: 'WAIT_FOR', condition: { kind: 'CLOSE_ABOVE', level: 1, closes: 1 }, then: 'ADD', expiresInBars: 2 }))).toContain('ADD_PENDING');
  });

  it('resolvePendingAdd clears the pending ADD on its fill or reject (STATUS event), no-op when none pending', () => {
    const p = plan({}, { pendingAdd: { barTs: BAR, version: 3 } } as Partial<PlanBody>);
    for (const outcome of ['FILLED', 'REJECTED'] as const) {
      const r = resolvePendingAdd(p, outcome, NOW, 'code', 'ADD_OFF');
      expect((r.patch.body as unknown as { pendingAdd: unknown }).pendingAdd).toBeNull();
      expect(r.events[0]).toMatchObject({ kind: 'STATUS', actor: 'code', payload: { cause: 'ADD_' + outcome, detail: 'ADD_OFF' } });
    }
    expect(resolvePendingAdd(plan(), 'FILLED', NOW, 'code')).toEqual({ patch: {}, events: [], effects: [{ kind: 'NONE' }] });
  });

  it('EXIT clears a pending ADD (the position is gone)', () => {
    const r = applyDecision(plan({}, { pendingAdd: { barTs: BAR, version: 3 } } as Partial<PlanBody>), dec({ action: 'EXIT' }), ctx());
    expect((r.patch.body as unknown as { pendingAdd: unknown }).pendingAdd).toBeNull();
  });

  it('WAIT_FOR → body.waitFor (+WAIT_FOR)', () => {
    const cond = { kind: 'RETEST_HOLD', side: 'ABOVE', level: 25900, withinBars: 4 };
    const r = applyDecision(plan({ status: 'WATCHING', lotsOpen: 0 }), dec({ action: 'WAIT_FOR', condition: cond, then: 'RE_ENTER', expiresInBars: 4 }), ctx());
    const w = r.patch.body?.waitFor as WaitFor;
    expect(w).toMatchObject({ condition: cond, then: 'RE_ENTER', setBarTs: BAR, setAt: NOW.toISOString(), reason: 'r' });
    expect(w.expiresAt).toBe(new Date(BAR + 5 * BAR_MS).toISOString());
    expect(typeof w.id).toBe('string');
    expect(kinds(r)).toEqual(['WAIT_FOR']);
    expect(r.effects).toEqual([{ kind: 'NONE' }]);
  });

  it('WAIT_FOR replacing an active one → WAIT_CANCELLED with the reason, then WAIT_FOR', () => {
    const cond = { kind: 'CLOSE_ABOVE', level: 25960, closes: 2 };
    const r = applyDecision(
      plan({ status: 'WATCHING', lotsOpen: 0 }, { waitFor: wait() }),
      dec({ action: 'WAIT_FOR', condition: cond, then: 'RE_ENTER', expiresInBars: 2 }),
      ctx({ cancelWait: 'level moved up after the new swing high' }),
    );
    expect(kinds(r)).toEqual(['WAIT_CANCELLED', 'WAIT_FOR']);
    expect(r.events[0].payload).toMatchObject({ waitId: 'w-old', reason: 'level moved up after the new swing high' });
    expect((r.patch.body?.waitFor as WaitFor).id).not.toBe('w-old');
  });

  it('WAIT_FOR expiry never outlives the plan', () => {
    const r = applyDecision(
      plan({ status: 'WATCHING', lotsOpen: 0 }, { expiresAt: new Date(BAR + 2 * BAR_MS).toISOString() }),
      dec({ action: 'WAIT_FOR', condition: { kind: 'CLOSE_ABOVE', level: 25960, closes: 1 }, then: 'LOOK', expiresInBars: 20 }),
      ctx(),
    );
    expect((r.patch.body?.waitFor as WaitFor).expiresAt).toBe(new Date(BAR + 2 * BAR_MS).toISOString());
  });

  it('STAND_ASIDE → STOOD_ASIDE (+STAND_ASIDE)', () => {
    const until = { kind: 'CLOSE_BELOW', level: 25800, closes: 1 };
    const r = applyDecision(plan({ status: 'WATCHING', lotsOpen: 0 }), dec({ action: 'STAND_ASIDE', until, untilMin: 45 }), ctx());
    expect(r.patch.status).toBe('STOOD_ASIDE');
    expect(r.patch.body?.standAside).toEqual({ until, untilAt: new Date(NOW.getTime() + 45 * 60_000).toISOString(), reason: 'r' });
    expect(kinds(r)).toEqual(['STAND_ASIDE', 'STATUS']);
    expect(r.effects).toEqual([{ kind: 'NONE' }]);
  });

  it('HOLD → no patch but lastLookAt', () => {
    const r = applyDecision(plan(), dec({ action: 'HOLD' }), ctx());
    expect(r.patch).toEqual({ lastLookAt: NOW });
    expect(r.events).toEqual([]);
    expect(r.effects).toEqual([{ kind: 'NONE' }]);
  });

  it('every decision stamps lastLookAt, actor, barTs and the version it was written against', () => {
    const r = applyDecision(plan(), dec({ action: 'MOVE_SL', underlyingSl: 25870 }), ctx({ actor: 'supreme' }));
    expect(r.patch.lastLookAt).toEqual(NOW);
    expect(r.events[0]).toMatchObject({ planId: 'p1', actor: 'supreme', barTs: BAR, version: 3, at: NOW });
  });

  it('a terminal plan is never changed', () => {
    for (const status of ['DONE', 'CANCELLED'] as const) {
      const r = applyDecision(plan({ status }), dec({ action: 'MOVE_SL', underlyingSl: 25870 }), ctx());
      expect(r).toEqual({ patch: {}, events: [], effects: [{ kind: 'NONE' }] });
    }
  });
});

describe('transitionProblems — checks the store re-runs on every version', () => {
  it('MOVE_SL may never loosen (LONG lower, SHORT higher)', () => {
    expect(transitionProblems(plan(), dec({ action: 'MOVE_SL', underlyingSl: 25840 }))).toContain('NEVER_LOOSEN');
    expect(transitionProblems(plan({ direction: 'SHORT', currentSl: 25950 }), dec({ action: 'MOVE_SL', underlyingSl: 25960 }))).toContain('NEVER_LOOSEN');
    expect(transitionProblems(plan(), dec({ action: 'MOVE_SL', underlyingSl: 25850 }))).toEqual([]);
  });

  it('MOVE_SL on an IN_TRADE plan with no known SL → NO_CURRENT_SL (cannot prove it is not a loosen)', () => {
    expect(transitionProblems(plan({ currentSl: null }), dec({ action: 'MOVE_SL', underlyingSl: 25870 }))).toContain('NO_CURRENT_SL');
  });

  it('status rules: position actions need IN_TRADE, RE_ENTER needs WATCHING, STAND_ASIDE never with a position or an order in flight', () => {
    expect(transitionProblems(plan({ status: 'WATCHING' }), dec({ action: 'EXIT' }))).toContain('WRONG_STATUS');
    expect(transitionProblems(plan({ status: 'IN_TRADE' }), dec({ action: 'RE_ENTER' }))).toContain('WRONG_STATUS');
    expect(transitionProblems(plan({ status: 'IN_TRADE' }), dec({ action: 'STAND_ASIDE', until: null, untilMin: 30 }))).toContain('WRONG_STATUS');
    expect(transitionProblems(plan({ status: 'ENTRY_PENDING' }), dec({ action: 'STAND_ASIDE', until: null, untilMin: 30 }))).toContain('WRONG_STATUS');
    expect(
      transitionProblems(plan({ status: 'WATCHING' }), dec({ action: 'WAIT_FOR', condition: { kind: 'CLOSE_ABOVE', level: 1, closes: 1 }, then: 'ADD', expiresInBars: 2 })),
    ).toContain('WRONG_STATUS');
  });

  it('B2: HOLD is legal in WATCHING and STOOD_ASIDE (no patch beyond lastLookAt), still WRONG_STATUS in ENTRY_PENDING', () => {
    for (const status of ['WATCHING', 'STOOD_ASIDE'] as const) {
      expect(transitionProblems(plan({ status }), dec({ action: 'HOLD' }))).toEqual([]);
      const r = applyDecision(plan({ status }), dec({ action: 'HOLD' }), ctx());
      expect(r.patch).toEqual({ lastLookAt: NOW });
      expect(r.events).toEqual([]);
    }
    expect(transitionProblems(plan({ status: 'ENTRY_PENDING' }), dec({ action: 'HOLD' }))).toContain('WRONG_STATUS');
  });

  it('a numeric BOOK needs > 1 open lot and no more than are open', () => {
    expect(transitionProblems(plan({ lotsOpen: 1 }), dec({ action: 'BOOK', lots: 1 }))).toContain('BOOK_PARTIAL_NEEDS_LOTS');
    expect(transitionProblems(plan({ lotsOpen: 2 }), dec({ action: 'BOOK', lots: 3 }))).toContain('BOOK_PARTIAL_NEEDS_LOTS');
    expect(transitionProblems(plan({ lotsOpen: 2 }), dec({ action: 'BOOK', lots: 1 }))).toEqual([]);
  });

  it('terminal → TERMINAL', () => {
    expect(transitionProblems(plan({ status: 'DONE' }), dec({ action: 'HOLD' }))).toEqual(['TERMINAL']);
  });
});

describe('applyOwnerEvent — the owner always wins', () => {
  it('OWNER_EXIT → WATCHING with re-entry, lotsOpen 0, event actor owner', () => {
    const r = applyOwnerEvent(plan({ reEntriesUsed: 1 }), { kind: 'OWNER_EXIT', price: 120.5 }, NOW);
    expect(r.patch.status).toBe('WATCHING');
    expect(r.patch.lotsOpen).toBe(0);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ kind: 'STATUS', actor: 'owner', payload: { from: 'IN_TRADE', to: 'WATCHING', cause: 'OWNER_EXIT', price: 120.5 } });
    expect(r.effects).toEqual([{ kind: 'NONE' }]);
  });

  it('OWNER_EXIT with no re-entries left → DONE', () => {
    expect(applyOwnerEvent(plan({ reEntriesUsed: 4 }), { kind: 'OWNER_EXIT', price: 120 }, NOW).patch.status).toBe('DONE');
  });

  it('APP_EXIT → WATCHING, actor code', () => {
    const r = applyOwnerEvent(plan(), { kind: 'APP_EXIT', price: 99 }, NOW);
    expect(r.patch.status).toBe('WATCHING');
    expect(r.events[0].actor).toBe('code');
  });

  it('OWNER_ADD sets lotsOpen from the broker quantity (ledger = brokerQty), never ledger += delta', () => {
    // ledger said 1 lot; a stale delta of +75 would give 2, but the broker holds 225 = 3 lots.
    const r = applyOwnerEvent(plan({ lotsOpen: 1 }), { kind: 'OWNER_ADD', qtyDelta: 75, brokerQty: 225 }, NOW);
    expect(r.patch.lotsOpen).toBe(3);
    expect(r.patch.status).toBeUndefined();
    expect(r.events[0]).toMatchObject({ kind: 'STATUS', actor: 'owner', payload: { cause: 'OWNER_ADD', qtyDelta: 75, brokerQty: 225, lotsOpen: 3 } });
  });

  it('OWNER_REDUCE on a SHORT future (signed broker qty) → lots from |brokerQty|', () => {
    const fut = { exchange: 'NFO', token: '1', tradingsymbol: 'NIFTYFUT', lotSize: 75, tick: 0.1, kind: 'FUT' as const, expiry: null };
    const r = applyOwnerEvent(plan({ lotsOpen: 2, direction: 'SHORT' }, { contract: fut }), { kind: 'OWNER_REDUCE', qtyDelta: 75, brokerQty: -75 }, NOW);
    expect(r.patch.lotsOpen).toBe(1);
    expect(r.patch.status).toBeUndefined();
  });

  it('OWNER_ADD with an unknown lot size keeps lotsOpen and says so', () => {
    const r = applyOwnerEvent(plan({ lotsOpen: 1 }, { contract: null }), { kind: 'OWNER_ADD', qtyDelta: 75, brokerQty: 150 }, NOW);
    expect(r.patch.lotsOpen).toBeUndefined();
    expect(r.events[0].payload).toMatchObject({ lotsOpen: null, note: 'LOT_SIZE_UNKNOWN' });
  });

  it('OWNER_ADD on a WATCHING plan → IN_TRADE (owner opened by hand)', () => {
    const r = applyOwnerEvent(plan({ status: 'WATCHING', lotsOpen: 0 }), { kind: 'OWNER_ADD', qtyDelta: 75, brokerQty: 75 }, NOW);
    expect(r.patch).toMatchObject({ status: 'IN_TRADE', lotsOpen: 1 });
    expect(r.events[0]).toMatchObject({ kind: 'STATUS', actor: 'owner', payload: { from: 'WATCHING', to: 'IN_TRADE', cause: 'OWNER_ADD' } });
  });

  it('owner flip: broker sign opposite to the plan direction (FUT LONG, broker short) → DONE, DIRECTION_FLIPPED', () => {
    const fut = { exchange: 'NFO', token: '1', tradingsymbol: 'NIFTYFUT', lotSize: 75, tick: 0.1, kind: 'FUT' as const, expiry: null };
    const r = applyOwnerEvent(plan({}, { contract: fut }), { kind: 'OWNER_ADD', qtyDelta: -150, brokerQty: -75 }, NOW);
    expect(r.patch).toMatchObject({ status: 'DONE', lotsOpen: 0 });
    expect(r.events[0].payload).toMatchObject({ to: 'DONE', note: 'DIRECTION_FLIPPED', brokerQty: -75 });
  });

  it('bought options are always + qty: a SHORT (PE) plan with broker +75 is not a flip; −75 is', () => {
    const pe = { exchange: 'NFO', token: '2', tradingsymbol: 'NIFTYPE', lotSize: 75, tick: 0.05, kind: 'PE' as const, expiry: null };
    expect(applyOwnerEvent(plan({ direction: 'SHORT' }, { contract: pe }), { kind: 'OWNER_ADD', qtyDelta: 75, brokerQty: 150 }, NOW).patch.status).toBeUndefined();
    expect(applyOwnerEvent(plan({ direction: 'SHORT' }, { contract: pe }), { kind: 'OWNER_REDUCE', qtyDelta: -150, brokerQty: -75 }, NOW).patch.status).toBe('DONE');
  });

  it('a terminal plan ignores owner events', () => {
    expect(applyOwnerEvent(plan({ status: 'DONE' }), { kind: 'OWNER_EXIT', price: 1 }, NOW)).toEqual({ patch: {}, events: [], effects: [{ kind: 'NONE' }] });
  });
});

describe('applyDecision — consumeWait (scheduler: a met EXIT / ADD wait in the same write)', () => {
  const w = wait({ id: 'w-exit', then: 'EXIT' });
  it('EXIT with consumeWait → WAIT_MET (payload kept) then the exit; waitFor cleared, no WAIT_CANCELLED', () => {
    const r = applyDecision(plan({}, { waitFor: w }), dec({ action: 'EXIT' }), { ...ctx({ actor: 'code' as never }), consumeWait: { waitId: 'w-exit', payload: { waitId: 'w-exit', then: 'EXIT' } } });
    expect(kinds(r)).toEqual(['WAIT_MET', 'STATUS']);
    expect(r.events[0].payload).toEqual({ waitId: 'w-exit', then: 'EXIT' });
    expect(r.patch.body?.waitFor).toBeNull();
    expect(r.effects).toEqual([{ kind: 'EXIT' }]);
  });
  it('ADD with consumeWait → WAIT_MET + pendingAdd in one patch', () => {
    const r = applyDecision(plan({}, { waitFor: { ...w, then: 'ADD' } }), dec({ action: 'ADD', lots: 1 }), { ...ctx(), consumeWait: { waitId: 'w-exit', payload: { then: 'ADD' } } });
    expect(kinds(r)).toEqual(['WAIT_MET']);
    expect(r.patch.body?.waitFor).toBeNull();
    expect((r.patch.body as unknown as { pendingAdd: unknown }).pendingAdd).toBeTruthy();
  });
  it('a different wait id → nothing consumed', () => {
    const r = applyDecision(plan({}, { waitFor: w }), dec({ action: 'ADD', lots: 1 }), { ...ctx(), consumeWait: { waitId: 'other', payload: {} } });
    expect(kinds(r)).toEqual([]);
    expect(r.patch.body?.waitFor?.id).toBe('w-exit');
  });
});

describe('planExpiryMs', () => {
  it('earliest of body.expiresAt and validUntil; neither → -Infinity', () => {
    expect(planExpiryMs(plan({ validUntil: new Date('2026-12-01T09:00:00.000Z') }))).toBe(Date.parse('2026-12-01T09:00:00.000Z'));
    expect(planExpiryMs(plan({ validUntil: new Date('2026-12-01T11:00:00.000Z') }))).toBe(Date.parse('2026-12-01T10:00:00.000Z'));
    expect(planExpiryMs(plan({ validUntil: null as unknown as Date }, { expiresAt: 'x' }))).toBe(Number.NEGATIVE_INFINITY);
  });
});
