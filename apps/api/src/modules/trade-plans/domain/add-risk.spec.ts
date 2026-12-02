import { addRisk } from './add-risk';

// NIFTY 25900 CE, lot 75, value factor 1, delta 0.5.
const leg = (underlyingEntry: number, lots = 1) => ({ lots, qty: 75 * lots, underlyingEntry, premiumEntry: 110 });
const newLot = (underlyingEntry: number, delta: number | null = 0.5) => ({ qty: 75, underlyingEntry, premiumEntry: 140, delta });

describe('addRisk', () => {
  it('two lots, SL at entry → worstCaseRupeesAfter = new lot risk only, ≤ firstLotRisk', () => {
    // First lot bought at 25,850 with an original SL 25,800 (50 pts); SL now trailed to 25,850 (= entry).
    // New lot at 25,880: 30 pts to the SL → 30 × 0.5 × 75 = ₹1,125. First lot's original risk 50 × 0.5 × 75 = ₹1,875.
    const r = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25850, originalSl: 25800, newLot: newLot(25880), valueFactor: 1 });
    expect(r.avgEntryUnderlying).toBe(25850);
    expect(r.slAtOrBeyondEntry).toBe(true);
    expect(r.worstCaseRupeesAfter).toBe(1125);
    expect(r.firstLotRiskRupees).toBe(1875);
    expect(r.worstCaseRupeesAfter).toBeLessThanOrEqual(r.firstLotRiskRupees);
  });

  it('open lots with the SL beyond entry contribute ≤ 0 (locked profit is never credited against the new lot)', () => {
    const r = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25870, originalSl: 25800, newLot: newLot(25900), valueFactor: 1 });
    expect(r.slAtOrBeyondEntry).toBe(true);
    // new lot only: 30 × 0.5 × 75
    expect(r.worstCaseRupeesAfter).toBe(1125);
  });

  it('SL below the LONG average entry → not at/beyond entry; the open lots loss is counted', () => {
    const r = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25840, originalSl: 25800, newLot: newLot(25900), valueFactor: 1 });
    expect(r.slAtOrBeyondEntry).toBe(false);
    // open 10 × 0.5 × 75 = 375 + new 60 × 0.5 × 75 = 2,250
    expect(r.worstCaseRupeesAfter).toBe(2625);
  });

  it('SHORT: SL at/below the average entry is at/beyond entry', () => {
    const r = addRisk({ direction: 'SHORT', legs: [leg(25850)], currentSl: 25850, originalSl: 25900, newLot: newLot(25820, 1), valueFactor: 1 });
    expect(r.slAtOrBeyondEntry).toBe(true);
    expect(r.worstCaseRupeesAfter).toBe(30 * 75);
    expect(r.firstLotRiskRupees).toBe(50 * 75);
    expect(addRisk({ direction: 'SHORT', legs: [leg(25850)], currentSl: 25851, originalSl: 25900, newLot: newLot(25820), valueFactor: 1 }).slAtOrBeyondEntry).toBe(false);
  });

  it('average entry is lots-weighted over the open legs', () => {
    const r = addRisk({ direction: 'LONG', legs: [leg(25800), leg(25900)], currentSl: 25850, originalSl: 25750, newLot: newLot(25950), valueFactor: 1 });
    expect(r.avgEntryUnderlying).toBe(25850);
    expect(r.slAtOrBeyondEntry).toBe(true);
  });

  it('a new lot farther from the SL than the first lot was from its original SL → worst case above the first-lot cap', () => {
    // First lot risk 50 pts; new lot 25,950 → SL 25,860 = 90 pts.
    const r = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25860, originalSl: 25800, newLot: newLot(25950), valueFactor: 1 });
    expect(r.slAtOrBeyondEntry).toBe(true);
    expect(r.worstCaseRupeesAfter).toBeGreaterThan(r.firstLotRiskRupees);
  });

  it('no original SL → the first-lot risk is one lot at the current SL distance (the order gate rule)', () => {
    const r = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25860, originalSl: null, newLot: newLot(25900), valueFactor: 1 });
    expect(r.firstLotRiskRupees).toBe(r.worstCaseRupeesAfter);
  });

  it('unknown delta → 1 (conservative: the premium moves at most as much as the underlying); value factor applies', () => {
    const r = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25850, originalSl: 25800, newLot: newLot(25880, null), valueFactor: 2 });
    expect(r.worstCaseRupeesAfter).toBe(30 * 75 * 2);
  });

  it('unknown inputs fail closed: no legs / a leg without an underlying entry / no SL → not at entry, NaN ₹', () => {
    const none = addRisk({ direction: 'LONG', legs: [], currentSl: 25850, newLot: newLot(25880), valueFactor: 1 });
    expect(none.slAtOrBeyondEntry).toBe(false);
    expect(Number.isFinite(none.worstCaseRupeesAfter)).toBe(false);
    const noEntry = addRisk({ direction: 'LONG', legs: [{ lots: 1, qty: 75, underlyingEntry: Number.NaN, premiumEntry: 110 }], currentSl: 25850, newLot: newLot(25880), valueFactor: 1 });
    expect(noEntry.slAtOrBeyondEntry).toBe(false);
    expect(Number.isFinite(noEntry.avgEntryUnderlying)).toBe(false);
    const noSl = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: Number.NaN, newLot: newLot(25880), valueFactor: 1 });
    expect(noSl.slAtOrBeyondEntry).toBe(false);
    expect(Number.isFinite(noSl.worstCaseRupeesAfter)).toBe(false);
  });
});
