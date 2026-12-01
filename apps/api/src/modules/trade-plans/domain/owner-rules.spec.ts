import { ownerBlocks, ownerChange } from './owner-rules';
import type { PlanAction } from './plan.types';

const base = { ledgerQty: 75, brokerQty: 75, trackerStatus: 'OPEN' as const, appOrderInFlight: false, appExitInFlight: false };

describe('ownerChange (owner always wins: quantity follows the broker)', () => {
  it('broker 150 vs ledger 75, no app order in flight -> OWNER_ADD 75 (owner adds)', () => {
    expect(ownerChange({ ...base, brokerQty: 150 })).toEqual({ kind: 'OWNER_ADD', qtyDelta: 75, brokerQty: 150 });
  });

  it('same with app ADD in flight -> NONE (the hand-off books the app leg)', () => {
    expect(ownerChange({ ...base, brokerQty: 150, appOrderInFlight: true })).toEqual({ kind: 'NONE' });
  });

  it('owner partial exit: broker 75 vs ledger 150, no app exit in flight -> OWNER_REDUCE -75', () => {
    expect(ownerChange({ ...base, ledgerQty: 150, brokerQty: 75 })).toEqual({ kind: 'OWNER_REDUCE', qtyDelta: -75, brokerQty: 75 });
  });

  it('partial reduce with an app BOOK in flight -> NONE', () => {
    expect(ownerChange({ ...base, ledgerQty: 150, brokerQty: 75, appExitInFlight: true })).toEqual({ kind: 'NONE' });
  });

  it('short add: ledger -75, broker -150 -> OWNER_ADD, signed qtyDelta -75, brokerQty -150 (caller sets ledger = brokerQty)', () => {
    expect(ownerChange({ ...base, ledgerQty: -75, brokerQty: -150 })).toEqual({
      kind: 'OWNER_ADD',
      qtyDelta: -75,
      brokerQty: -150,
    });
  });

  it('short reduce: ledger -150, broker -75 -> OWNER_REDUCE, qtyDelta +75, brokerQty -75', () => {
    expect(ownerChange({ ...base, ledgerQty: -150, brokerQty: -75 })).toEqual({
      kind: 'OWNER_REDUCE',
      qtyDelta: 75,
      brokerQty: -75,
    });
  });

  it('ledger 0 vs broker -75 -> OWNER_ADD, qtyDelta -75, brokerQty -75', () => {
    expect(ownerChange({ ...base, ledgerQty: 0, brokerQty: -75 })).toEqual({
      kind: 'OWNER_ADD',
      qtyDelta: -75,
      brokerQty: -75,
    });
  });

  it('broker quantity unknown (null: positions read failed) -> NONE', () => {
    expect(ownerChange({ ...base, brokerQty: null })).toEqual({ kind: 'NONE' });
  });

  it('broker flat while an app order is in flight -> NONE (fill lag, not an exit)', () => {
    expect(ownerChange({ ...base, brokerQty: 0, appOrderInFlight: true })).toEqual({ kind: 'NONE' });
  });

  it('equal quantities -> NONE', () => {
    expect(ownerChange(base)).toEqual({ kind: 'NONE' });
  });

  it('tracker CLOSED, no app exit in flight -> OWNER_EXIT (owner full exit)', () => {
    expect(ownerChange({ ...base, brokerQty: 0, trackerStatus: 'CLOSED' })).toEqual({ kind: 'OWNER_EXIT' });
  });

  it('tracker CLOSED with app exit in flight -> APP_EXIT', () => {
    expect(ownerChange({ ...base, brokerQty: 0, trackerStatus: 'CLOSED', appExitInFlight: true })).toEqual({
      kind: 'APP_EXIT',
    });
  });

  it('tracker still OPEN but broker flat -> OWNER_EXIT (or APP_EXIT when the app exit is in flight)', () => {
    expect(ownerChange({ ...base, brokerQty: 0 })).toEqual({ kind: 'OWNER_EXIT' });
    expect(ownerChange({ ...base, brokerQty: 0, appExitInFlight: true })).toEqual({ kind: 'APP_EXIT' });
  });

  it('owner flips the side (ledger +75, broker -75) -> OWNER_EXIT: the planned position is gone', () => {
    expect(ownerChange({ ...base, brokerQty: -75 })).toEqual({ kind: 'OWNER_EXIT' });
  });

  it('unreadable quantity (NaN) on an OPEN tracker -> NONE (never act on unknown data)', () => {
    expect(ownerChange({ ...base, brokerQty: Number.NaN })).toEqual({ kind: 'NONE' });
    expect(ownerChange({ ...base, ledgerQty: Number.NaN })).toEqual({ kind: 'NONE' });
  });
});

describe('ownerBlocks (owner resting order on the contract)', () => {
  it("('MOVE_SL', true) -> true; ('MOVE_SL', null) -> true; ('EXIT', true) -> false; ('ADD', false) -> false", () => {
    expect(ownerBlocks('MOVE_SL', true)).toBe(true);
    expect(ownerBlocks('MOVE_SL', null)).toBe(true);
    expect(ownerBlocks('EXIT', true)).toBe(false);
    expect(ownerBlocks('ADD', false)).toBe(false);
  });

  it('owner resting SL order: ADD blocked when resting or unknown', () => {
    expect(ownerBlocks('ADD', true)).toBe(true);
    expect(ownerBlocks('ADD', null)).toBe(true);
    expect(ownerBlocks('MOVE_SL', false)).toBe(false);
  });

  it('RE_ENTER blocked while the owner has (or may have) a resting order: no doubled exposure', () => {
    expect(ownerBlocks('RE_ENTER', true)).toBe(true);
    expect(ownerBlocks('RE_ENTER', null)).toBe(true);
    expect(ownerBlocks('RE_ENTER', false)).toBe(false);
  });

  it('never blocks exits or anything but MOVE_SL/ADD/RE_ENTER', () => {
    const others: PlanAction[] = ['HOLD', 'MOVE_TARGET', 'BOOK', 'EXIT', 'WAIT_FOR', 'STAND_ASIDE'];
    for (const a of others) {
      expect(ownerBlocks(a, true)).toBe(false);
      expect(ownerBlocks(a, null)).toBe(false);
    }
  });
});
