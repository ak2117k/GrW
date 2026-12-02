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

  it('null original SL and no real first-lot risk → the cap is UNKNOWN (NaN), never the new lot’s own risk', () => {
    const r = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25860, originalSl: null, newLot: newLot(25900), valueFactor: 1 });
    expect(Number.isFinite(r.firstLotRiskRupees)).toBe(false);
    expect(Number.isFinite(r.worstCaseRupeesAfter)).toBe(true);
  });

  it('an original SL not on the risk side of the first entry → cap unknown (NaN)', () => {
    const r = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25860, originalSl: 25860, newLot: newLot(25900), valueFactor: 1 });
    expect(Number.isFinite(r.firstLotRiskRupees)).toBe(false);
  });

  it('the first lot’s REAL ₹ risk (its order) wins over the original-SL estimate', () => {
    const r = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25860, originalSl: 25800, firstLotRiskRupees: 1200, newLot: newLot(25900), valueFactor: 1 });
    expect(r.firstLotRiskRupees).toBe(1200);
    // new lot 40 × 0.5 × 75 = 1,500 > 1,200
    expect(r.worstCaseRupeesAfter).toBeGreaterThan(r.firstLotRiskRupees);
  });

  it('delta null → 1 (the largest linear per-point loss); the MCX value factor multiplies every ₹ figure', () => {
    const r = addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25850, originalSl: 25800, newLot: newLot(25880, null), valueFactor: 2 });
    expect(r.worstCaseRupeesAfter).toBe(30 * 75 * 2);
    expect(r.firstLotRiskRupees).toBe(50 * 75 * 2);
    // GOLDM-style: 1 lot = 1 unit, factor 10 (₹ per point per unit) — 300 pts × delta 0.5 × 10
    const mcx = addRisk({ direction: 'LONG', legs: [{ lots: 1, qty: 1, underlyingEntry: 120000, premiumEntry: 900 }], currentSl: 120000, originalSl: 119600, newLot: { qty: 1, underlyingEntry: 120300, premiumEntry: 1050, delta: 0.5 }, valueFactor: 10 });
    expect(mcx.worstCaseRupeesAfter).toBe(1500);
    expect(mcx.firstLotRiskRupees).toBe(2000);
  });

  it('premium terms: risk-free only when the price at the SL is at/above the open lots’ premium entry (long premium)', () => {
    // LTP 140 now at 25,900; at SL 25,860 → 140 − 0.5 × 40 = 120 ≥ entry 110 → risk-free in premium too.
    const ok = addRisk({ direction: 'LONG', premiumSide: 1, legs: [leg(25850)], currentSl: 25860, originalSl: 25800, newLot: newLot(25900), valueFactor: 1 });
    expect(ok.premiumAtSl).toBe(120);
    expect(ok.avgEntryPremium).toBe(110);
    expect(ok.premiumSlAtOrBeyondEntry).toBe(true);
    // Premium decayed: LTP 125 → at SL 105 < 110 — the underlying rule holds but the premium one does not.
    const decayed = addRisk({ direction: 'LONG', premiumSide: 1, legs: [leg(25850)], currentSl: 25860, originalSl: 25800, newLot: { ...newLot(25900), premiumEntry: 125 }, valueFactor: 1 });
    expect(decayed.slAtOrBeyondEntry).toBe(true);
    expect(decayed.premiumSlAtOrBeyondEntry).toBe(false);
    // No premium side given → unknown → false.
    expect(addRisk({ direction: 'LONG', legs: [leg(25850)], currentSl: 25860, newLot: newLot(25900), valueFactor: 1 }).premiumSlAtOrBeyondEntry).toBe(false);
  });

  it('SHORT future (short premium): the price at the SL must be at/below the entry', () => {
    const fut = (u: number) => ({ lots: 1, qty: 75, underlyingEntry: u, premiumEntry: u + 50 });
    // Sold at 25,900 (underlying 25,850); now 25,770 / fut 25,820; SL 25,840 → fut at SL 25,820 + 70 = 25,890 ≤ 25,900.
    const r = addRisk({ direction: 'SHORT', premiumSide: -1, legs: [fut(25850)], currentSl: 25840, originalSl: 25880, newLot: { qty: 75, underlyingEntry: 25770, premiumEntry: 25820, delta: 1 }, valueFactor: 1 });
    expect(r.slAtOrBeyondEntry).toBe(true);
    expect(r.premiumAtSl).toBe(25890);
    expect(r.premiumSlAtOrBeyondEntry).toBe(true);
    expect(r.openLotsLossRupees).toBe(-10 * 75);
    expect(r.worstCaseRupeesAfter).toBe(70 * 75);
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
