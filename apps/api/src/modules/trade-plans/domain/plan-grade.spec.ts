import { estimateCharges } from '../../trade-sentinel/charges';
import {
  FILL_CONVENTION,
  GRADE_BASIS,
  PlanGradeError,
  WAIT_FLAT_N15,
  gradeInTrade,
  gradeWait,
  positionOutcomes,
  promotionStatus,
  type ChargeFn,
  type GradeDecision,
  type PositionGradeRow,
  type PromotionInput,
} from './plan-grade';
import { BAR_MS, type Bar15 } from './plan.types';

// 2026-12-01 09:15 IST = 03:45 UTC (an epoch 15m boundary).
const T0 = Date.UTC(2026, 11, 1, 3, 45);
const bar = (i: number, close: number, o: Partial<Bar15> = {}): Bar15 => ({ ts: T0 + i * BAR_MS, open: close, high: close, low: close, close, ...o });
const cfg = { promoteSessions: 5, promoteDecisions: 20 };

const optCharges: ChargeFn = ({ entryPrice, exitPrice, qty }) =>
  estimateCharges({ segment: 'OPT', entryPrice, exitPrice, qty, side: 'LONG' });

const dec = (action: GradeDecision['action'], decision: Record<string, unknown> = {}, i = 0): GradeDecision => ({
  action,
  barTs: T0 + i * BAR_MS,
  at: new Date(T0 + (i + 1) * BAR_MS + 20_000),
  direction: 'LONG',
  payload: { decision: { action, ...decision } },
});

describe('plan-grade (Task 25): every plan decision graded on 15m bars, net of charges, vs the legacy path', () => {
  it('the grade basis every stored grade carries', () => {
    expect(GRADE_BASIS).toEqual({ basis: '15m', netOfCharges: true });
  });

  describe('gradeInTrade', () => {
    // Contract (option premium) and underlying 15m bars of the day; decision read bar 0.
    const contract = [bar(0, 120), bar(1, 130), bar(2, 145), bar(3, 160), bar(4, 150)];
    const under = [bar(0, 24000), bar(1, 24040), bar(2, 24080), bar(3, 24120), bar(4, 24100)];
    /** The analysis session closes at the end of bar 4. */
    const close5 = T0 + 5 * BAR_MS;
    const sessionClose = { contract: close5, underlying: close5 };

    it('plan EXIT (decided 09:30:20) fills at the 09:45 bar open 145 while legacy held to 160 (qty 75) → deltaVsLegacy ≈ −1,125 net of charges', () => {
      const g = gradeInTrade(dec('EXIT'), {
        contractBars: contract,
        underlyingBars: under,
        legacy: { exitAt: new Date(T0 + 4 * BAR_MS), exitPrice: 160, pnl: 3100 },
        qty: 75,
        charges: optCharges,
        sessionClose,
      });
      expect(g.planExit).toEqual({ price: 145, ts: T0 + 2 * BAR_MS, why: 'DECISION', fill: 'NEXT_OPEN' });
      expect(g.planPnl).toBeLessThan(25 * 75);
      expect(g.planPnl).toBeGreaterThan(25 * 75 - 200);
      expect(g.legacyPnl).toBeGreaterThan(2_800);
      expect(Math.abs((g.deltaVsLegacy as number) + 1_125)).toBeLessThan(60);
      expect(g.staleRef).toBe(false);
    });

    it('B8: an EXIT / BOOK fills at the OPEN of the first contract 15m bar opening at or after the decision time (tagged NEXT_OPEN)', () => {
      const c = [bar(0, 120), bar(1, 130), bar(2, 145, { open: 138 }), bar(3, 160)];
      const g = gradeInTrade(dec('EXIT'), { contractBars: c, underlyingBars: under, legacy: null, qty: 10, charges: () => 0 });
      expect(g.planExit).toMatchObject({ price: 138, ts: T0 + 2 * BAR_MS, fill: 'NEXT_OPEN' });
      expect(g.planPnl).toBe((138 - 120) * 10);
      // no bar opens after the decision → the last close (fill CLOSE), never the read bar's close
      const late = gradeInTrade(dec('EXIT', {}, 3), { contractBars: c, underlyingBars: under, legacy: null, qty: 10, charges: () => 0 });
      expect(late.planExit).toMatchObject({ price: 160, fill: 'CLOSE' });
      expect(FILL_CONVENTION).toMatch(/NEXT_OPEN/);
    });

    it('plan MOVE_SL that stopped at 140 vs legacy giving back to 110 → positive delta (stop = the bar worst, replay convention)', () => {
      const c = [bar(0, 150), bar(1, 155), bar(2, 146, { low: 140, high: 150 }), bar(3, 120), bar(4, 110)];
      const u = [bar(0, 24100), bar(1, 24120), bar(2, 24060, { open: 24070, low: 24040 }), bar(3, 24000), bar(4, 23960)];
      const g = gradeInTrade(dec('MOVE_SL', { underlyingSl: 24050 }), {
        contractBars: c,
        underlyingBars: u,
        legacy: { exitAt: new Date(T0 + 5 * BAR_MS - 60_000), exitPrice: 110, pnl: -1000 },
        qty: 75,
        charges: optCharges,
        sessionClose,
      });
      expect(g.planExit).toMatchObject({ price: 140, why: 'STOP', fill: 'BAR_WORST' });
      expect(g.deltaVsLegacy as number).toBeGreaterThan(2_000);
      expect(g.deltaVsLegacy as number).toBeCloseTo((140 - 110) * 75, -2);
      expect(FILL_CONVENTION).toMatch(/gap/i);
    });

    it('the underlying OPENS beyond the stop → the contract open (gap fill)', () => {
      const c = [bar(0, 150), bar(1, 138, { open: 141, low: 130, high: 142 })];
      const u = [bar(0, 24100), bar(1, 24030, { open: 24045, low: 24020, high: 24050 })];
      const g = gradeInTrade(dec('MOVE_SL', { underlyingSl: 24050 }), { contractBars: c, underlyingBars: u, legacy: null, qty: 10, charges: () => 0 });
      expect(g.planExit).toMatchObject({ price: 141, why: 'STOP', fill: 'GAP_OPEN' });
    });

    it('a SHORT premium side takes the bar HIGH on a stop', () => {
      const c = [bar(0, 100), bar(1, 104, { high: 109, low: 99 })];
      const u = [bar(0, 24100), bar(1, 24060, { open: 24080, low: 24040 })];
      const g = gradeInTrade(dec('HOLD'), { contractBars: c, underlyingBars: u, legacy: null, qty: 1, side: 'SHORT', charges: () => 0, levels: { sl: 24050, targets: [] } });
      expect(g.planExit).toMatchObject({ price: 109, fill: 'BAR_WORST' });
    });

    it('HOLD rides the SL in force; no stop / target / plan exit → venue close (last bar)', () => {
      const g = gradeInTrade(dec('HOLD'), {
        contractBars: contract,
        underlyingBars: under,
        legacy: { exitAt: null, exitPrice: null, pnl: null },
        qty: 75,
        charges: () => 0,
        levels: { sl: 23900, targets: [] },
        sessionClose,
      });
      expect(g.planExit).toMatchObject({ price: 150, why: 'CLOSE', fill: 'CLOSE' });
      expect(g.planPnl).toBe((150 - 120) * 75);
      expect(g.legacyPnl).toBe((150 - 120) * 75); // legacy open through the close → marked at the last bar
      expect(g.deltaVsLegacy).toBe(0);
    });

    it('MOVE_TARGET exits at the close of the first bar that touches the nearest target', () => {
      const g = gradeInTrade(dec('MOVE_TARGET', { underlyingTargets: [24075, 24200] }), { contractBars: contract, underlyingBars: under, legacy: null, qty: 75, charges: () => 0 });
      expect(g.planExit).toMatchObject({ price: 145, why: 'TARGET', fill: 'CLOSE' });
      expect(g.legacyPnl).toBeNull();
      expect(g.deltaVsLegacy).toBeNull();
    });

    it("the plan's own later exit ends the simulation", () => {
      const g = gradeInTrade(dec('HOLD'), { contractBars: contract, underlyingBars: under, legacy: null, qty: 10, charges: () => 0, planExitBarTs: T0 + 2 * BAR_MS });
      expect(g.planExit).toMatchObject({ price: 145, why: 'PLAN_EXIT' });
    });

    it('BOOK n books n lots at the next bar open, the rest rides to the close; BOOK ALL = EXIT', () => {
      const part = gradeInTrade(dec('BOOK', { lots: 1 }), { contractBars: contract, underlyingBars: under, legacy: null, qty: 150, lotSize: 75, charges: () => 0 });
      expect(part.planPnl).toBe((145 - 120) * 75 + (150 - 120) * 75);
      const all = gradeInTrade(dec('BOOK', { lots: 'ALL' }), { contractBars: contract, underlyingBars: under, legacy: null, qty: 150, charges: () => 0 });
      expect(all.planPnl).toBe((145 - 120) * 150);
      expect(() => gradeInTrade(dec('BOOK', { lots: 1 }), { contractBars: contract, underlyingBars: under, legacy: null, qty: 150, charges: () => 0 })).toThrow(
        expect.objectContaining({ code: 'NO_LOT_SIZE' }),
      );
    });

    it('legacy already out before the decision → legacyPnl / delta null (never 0)', () => {
      const g = gradeInTrade(dec('HOLD', {}, 2), {
        contractBars: contract,
        underlyingBars: under,
        legacy: { exitAt: new Date(T0 + BAR_MS), exitPrice: 128, pnl: 600 },
        qty: 75,
        charges: () => 0,
      });
      expect(g.legacyPnl).toBeNull();
      expect(g.deltaVsLegacy).toBeNull();
    });

    it('a SHORT future scores falling prices as profit; valueFactor scales rupees', () => {
      const c = [bar(0, 100), bar(1, 90)];
      const g = gradeInTrade(dec('HOLD'), { contractBars: c, underlyingBars: c, legacy: null, qty: 2, side: 'SHORT', valueFactor: 100, charges: () => 5 });
      expect(g.planPnl).toBe(10 * 2 * 100 - 5);
    });

    it('1-minute bars passed → throws NOT_15M', () => {
      const oneMin = [bar(0, 120), { ...bar(0, 121), ts: T0 + 60_000 }];
      expect(() => gradeInTrade(dec('HOLD'), { contractBars: oneMin, underlyingBars: under, legacy: null, qty: 75, charges: () => 0 })).toThrow('NOT_15M');
      expect(() => gradeInTrade(dec('HOLD'), { contractBars: contract, underlyingBars: oneMin, legacy: null, qty: 75, charges: () => 0 })).toThrow(PlanGradeError);
    });

    it('no contract bar at/before the decision → NO_REF_BAR (ungradeable, never 0)', () => {
      expect(() => gradeInTrade(dec('HOLD'), { contractBars: [bar(1, 130)], underlyingBars: under, legacy: null, qty: 75, charges: () => 0 })).toThrow(
        expect.objectContaining({ code: 'NO_REF_BAR' }),
      );
    });

    it('the ref bar is not the bar the decider read → graded but tagged staleRef', () => {
      const c = [bar(0, 120), bar(2, 145), bar(3, 160), bar(4, 150)];
      const g = gradeInTrade(dec('HOLD', {}, 1), { contractBars: c, underlyingBars: under, legacy: null, qty: 1, charges: () => 0 });
      expect(g.staleRef).toBe(true);
      expect(g.refBarTs).toBe(T0);
    });

    describe('BARS_INCOMPLETE: a truncated / gappy feed is pending, never a CLOSE grade', () => {
      const incomplete = (c: Bar15[], u: Bar15[]) => () =>
        gradeInTrade(dec('HOLD'), { contractBars: c, underlyingBars: u, legacy: null, qty: 1, charges: () => 0, sessionClose });
      it('the last contract bar ends before the analysis close', () => {
        expect(incomplete(contract.slice(0, 4), under)).toThrow(expect.objectContaining({ code: 'BARS_INCOMPLETE' }));
      });
      it('the last underlying bar ends before the analysis close', () => {
        expect(incomplete(contract, under.slice(0, 3))).toThrow(expect.objectContaining({ code: 'BARS_INCOMPLETE' }));
      });
      it('gaps in the ride window beyond tolerance (underlying: none allowed in 4 buckets; contract: 25%)', () => {
        expect(incomplete(contract, [under[0], under[1], under[3], under[4]])).toThrow(expect.objectContaining({ code: 'BARS_INCOMPLETE' }));
        expect(incomplete([contract[0], contract[1], contract[4]], under)).toThrow(expect.objectContaining({ code: 'BARS_INCOMPLETE' }));
      });
      it('an illiquid option missing one bucket in four is still graded', () => {
        expect(incomplete([contract[0], contract[1], contract[3], contract[4]], under)()).toMatchObject({ planExit: { why: 'CLOSE' } });
      });
    });
  });

  describe('gradeWait (WAIT_FOR / STAND_ASIDE / RE_ENTER from the M0 gate_block_grades row)', () => {
    it('WAIT_FOR graded from the M0 row move_60m_n15 1.4 → COST', () => {
      expect(gradeWait({ move60mN15: 1.4, moveCloseN15: 0.2 })).toEqual({ move60mN15: 1.4, moveCloseN15: 0.2, verdict: 'COST' });
    });
    it('FLAT band is 1.0 N15; a move against the refused side → SAVED; 60m missing → the close move decides', () => {
      expect(WAIT_FLAT_N15).toBe(1);
      expect(gradeWait({ move60mN15: 0.9, moveCloseN15: 3 }).verdict).toBe('FLAT');
      expect(gradeWait({ move60mN15: -1, moveCloseN15: -2 }).verdict).toBe('SAVED');
      expect(gradeWait({ move60mN15: null, moveCloseN15: 1.2 }).verdict).toBe('COST');
    });
    it('no move at all → NO_MOVE error (never FLAT by default)', () => {
      expect(() => gradeWait({ move60mN15: null, moveCloseN15: null })).toThrow(expect.objectContaining({ code: 'NO_MOVE' }));
    });
  });

  describe('positionOutcomes: one position counted once (charges once), not Σ overlapping rides', () => {
    const row = (o: Partial<PositionGradeRow>): PositionGradeRow => ({
      setup: 'RANGE',
      positionKey: 'p1:C1:1',
      action: 'HOLD',
      refBarTs: T0,
      refPrice: 100,
      planExitTs: T0 + 4 * BAR_MS,
      planPnl: 0,
      qty: 10,
      side: 'LONG',
      valueFactor: 1,
      legacyPnl: null,
      applied: true,
      ...o,
    });
    it('HOLD → HOLD → EXIT: the plan outcome is the EXIT, measured from the first ref; legacy from the first ref', () => {
      const out = positionOutcomes([
        row({ refBarTs: T0, refPrice: 100, planExitTs: T0 + 4 * BAR_MS, planPnl: 380, legacyPnl: 150 }),
        row({ refBarTs: T0 + BAR_MS, refPrice: 110, planExitTs: T0 + 4 * BAR_MS, planPnl: 280, legacyPnl: 50 }),
        row({ action: 'EXIT', refBarTs: T0 + 2 * BAR_MS, refPrice: 130, planExitTs: T0 + 2 * BAR_MS, planPnl: -20, legacyPnl: -150 }),
      ]);
      expect(out).toEqual([{ setup: 'RANGE', positionKey: 'p1:C1:1', netPnl: -20 + (130 - 100) * 10, deltaVsLegacy: 280 - 150, decisions: 3 }]);
    });
    it('a ride that exits before the next look ends the position there; NO_LOOK rows are ignored', () => {
      const out = positionOutcomes([
        row({ action: 'NO_LOOK', refBarTs: T0 - BAR_MS, refPrice: 90, planPnl: 999 }),
        row({ refBarTs: T0, refPrice: 100, planExitTs: T0 + BAR_MS, planPnl: -60 }),
        row({ refBarTs: T0 + 3 * BAR_MS, refPrice: 80, planPnl: 500 }),
      ]);
      expect(out[0]).toMatchObject({ netPnl: -60, deltaVsLegacy: null, decisions: 2 });
    });
    it('B8: a refused (not applied) decision never moves the position P&L', () => {
      const out = positionOutcomes([
        row({ refBarTs: T0, refPrice: 100, planExitTs: T0 + 4 * BAR_MS, planPnl: 380 }),
        row({ action: 'EXIT', applied: false, refBarTs: T0 + BAR_MS, refPrice: 90, planExitTs: T0 + BAR_MS, planPnl: -100 }),
      ]);
      expect(out[0]).toMatchObject({ netPnl: 380, decisions: 1 });
    });
  });

  describe('promotionStatus: ready iff ≥5 sessions AND ≥20 position-managing graded decisions AND net > 0 AND beats legacy', () => {
    const input = (sessions: number, graded: number, net: number, delta: number | null, waits = 0): PromotionInput => ({
      decisions: [
        ...Array.from({ length: graded }, (_, i) => ({ setup: 'RANGE' as const, ymd: `2026-12-0${1 + (i % sessions)}`, counts: true, applied: true })),
        ...Array.from({ length: waits }, () => ({ setup: 'RANGE' as const, ymd: '2026-12-09', counts: false, applied: true })),
      ],
      positions: [{ setup: 'RANGE', netPnl: net, deltaVsLegacy: delta }],
    });
    it('4 sessions / 30 graded → not ready', () => {
      expect(promotionStatus(input(4, 30, 4200, 500), cfg)[0]).toMatchObject({ setup: 'RANGE', sessions: 4, graded: 30, ready: false });
    });
    it('5 sessions / 19 graded → not ready, and waits never make up the 20', () => {
      expect(promotionStatus(input(5, 19, 4200, 500, 10), cfg)[0]).toMatchObject({ sessions: 5, graded: 19, waits: 10, ready: false });
    });
    it('B8: refused decisions are reported separately and never count toward the 20 (nor the sessions)', () => {
      const i = input(5, 19, 4200, 500);
      i.decisions.push(...Array.from({ length: 5 }, () => ({ setup: 'RANGE' as const, ymd: '2026-12-08', counts: true, applied: false })));
      expect(promotionStatus(i, cfg)[0]).toMatchObject({ sessions: 5, graded: 19, refused: 5, ready: false });
    });
    it('5 / 20, net 4,200, beats legacy → ready', () => {
      expect(promotionStatus(input(5, 20, 4200, 500), cfg)[0]).toMatchObject({ setup: 'RANGE', sessions: 5, graded: 20, netPnl: 4200, beatsLegacy: true, ready: true });
    });
    it('net ≤ 0, legacy not beaten, or no legacy comparison at all → not ready', () => {
      expect(promotionStatus(input(5, 20, -10, 500), cfg)[0].ready).toBe(false);
      expect(promotionStatus(input(5, 20, 4200, -1), cfg)[0]).toMatchObject({ beatsLegacy: false, ready: false });
      expect(promotionStatus(input(5, 20, 4200, null), cfg)[0]).toMatchObject({ beatsLegacy: false, ready: false });
    });
    it('setups are reported separately', () => {
      const i = input(5, 20, 4200, 500);
      i.decisions.push({ setup: 'TREND_PULLBACK', ymd: '2026-12-01', counts: false, applied: true });
      const out = promotionStatus(i, cfg);
      expect(out.map((s) => s.setup)).toEqual(['RANGE', 'TREND_PULLBACK']);
      expect(out[1]).toMatchObject({ sessions: 0, graded: 0, waits: 1, netPnl: 0, ready: false });
    });
  });
});
