import { estimateCharges } from '../../trade-sentinel/charges';
import {
  GRADE_BASIS,
  PlanGradeError,
  WAIT_FLAT_N15,
  gradeInTrade,
  gradeWait,
  promotionStatus,
  type ChargeFn,
  type GradeDecision,
  type PromotionRow,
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

    it('plan EXIT at 120 while legacy held to 160 (qty 75) → deltaVsLegacy ≈ −3,000 net of charges', () => {
      const g = gradeInTrade(dec('EXIT'), {
        contractBars: contract,
        underlyingBars: under,
        legacy: { exitAt: new Date(T0 + 4 * BAR_MS), exitPrice: 160, pnl: 3100 },
        qty: 75,
        charges: optCharges,
      });
      expect(g.planPnl).toBeLessThan(0); // flat at 120 from 120 → only the charges
      expect(g.planPnl).toBeGreaterThan(-200);
      expect(g.legacyPnl).toBeGreaterThan(2_800);
      expect(g.deltaVsLegacy).not.toBeNull();
      expect(Math.abs((g.deltaVsLegacy as number) + 3_000)).toBeLessThan(60);
    });

    it('plan MOVE_SL that stopped at 140 vs legacy giving back to 110 → positive delta', () => {
      const c = [bar(0, 150), bar(1, 155), bar(2, 140), bar(3, 120), bar(4, 110)];
      const u = [bar(0, 24100), bar(1, 24120), bar(2, 24060, { low: 24040 }), bar(3, 24000), bar(4, 23960)];
      const g = gradeInTrade(dec('MOVE_SL', { underlyingSl: 24050 }), {
        contractBars: c,
        underlyingBars: u,
        legacy: { exitAt: new Date(T0 + 5 * BAR_MS - 60_000), exitPrice: 110, pnl: -1000 },
        qty: 75,
        charges: optCharges,
      });
      expect(g.planExit).toMatchObject({ price: 140, why: 'STOP' });
      expect(g.deltaVsLegacy as number).toBeGreaterThan(2_000);
      expect(g.deltaVsLegacy as number).toBeCloseTo((140 - 110) * 75, -2);
    });

    it('HOLD rides the SL in force; no stop / target / plan exit → venue close (last bar)', () => {
      const g = gradeInTrade(dec('HOLD'), {
        contractBars: contract,
        underlyingBars: under,
        legacy: { exitAt: null, exitPrice: null, pnl: null },
        qty: 75,
        charges: () => 0,
        levels: { sl: 23900, targets: [] },
      });
      expect(g.planExit).toMatchObject({ price: 150, why: 'CLOSE' });
      expect(g.planPnl).toBe((150 - 120) * 75);
      expect(g.legacyPnl).toBe((150 - 120) * 75); // legacy open through the close → marked at the last bar
      expect(g.deltaVsLegacy).toBe(0);
    });

    it('MOVE_TARGET exits at the first bar that touches the nearest target', () => {
      const g = gradeInTrade(dec('MOVE_TARGET', { underlyingTargets: [24075, 24200] }), {
        contractBars: contract,
        underlyingBars: under,
        legacy: null,
        qty: 75,
        charges: () => 0,
      });
      expect(g.planExit).toMatchObject({ price: 145, why: 'TARGET' });
      expect(g.legacyPnl).toBeNull();
      expect(g.deltaVsLegacy).toBeNull();
    });

    it("the plan's own later exit ends the simulation", () => {
      const g = gradeInTrade(dec('HOLD'), {
        contractBars: contract,
        underlyingBars: under,
        legacy: null,
        qty: 10,
        charges: () => 0,
        planExitBarTs: T0 + 2 * BAR_MS,
      });
      expect(g.planExit).toMatchObject({ price: 145, why: 'PLAN_EXIT' });
    });

    it('BOOK n books n lots at the decision, the rest rides to the close; BOOK ALL = EXIT', () => {
      const part = gradeInTrade(dec('BOOK', { lots: 1 }), { contractBars: contract, underlyingBars: under, legacy: null, qty: 150, lotSize: 75, charges: () => 0 });
      expect(part.planPnl).toBe(0 * 75 + (150 - 120) * 75);
      const all = gradeInTrade(dec('BOOK', { lots: 'ALL' }), { contractBars: contract, underlyingBars: under, legacy: null, qty: 150, charges: () => 0 });
      expect(all.planPnl).toBe(0);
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
      expect(() =>
        gradeInTrade(dec('HOLD'), { contractBars: [bar(1, 130)], underlyingBars: under, legacy: null, qty: 75, charges: () => 0 }),
      ).toThrow(expect.objectContaining({ code: 'NO_REF_BAR' }));
    });
  });

  describe('gradeWait (WAIT_FOR / STAND_ASIDE / RE_ENTER from the M0 gate_block_grades row)', () => {
    it('WAIT_FOR graded from the M0 row move_60m_n15 1.4 → COST', () => {
      expect(gradeWait({ move60mN15: 1.4, moveCloseN15: 0.2 })).toEqual({ move60mN15: 1.4, moveCloseN15: 0.2, verdict: 'COST' });
    });
    it('a move against the refused side → SAVED; inside the band → FLAT; 60m missing → the close move decides', () => {
      expect(gradeWait({ move60mN15: -0.9, moveCloseN15: -2 }).verdict).toBe('SAVED');
      expect(gradeWait({ move60mN15: WAIT_FLAT_N15 / 2, moveCloseN15: 3 }).verdict).toBe('FLAT');
      expect(gradeWait({ move60mN15: null, moveCloseN15: 1 }).verdict).toBe('COST');
    });
    it('no move at all → NO_MOVE error (never FLAT by default)', () => {
      expect(() => gradeWait({ move60mN15: null, moveCloseN15: null })).toThrow(expect.objectContaining({ code: 'NO_MOVE' }));
    });
  });

  describe('promotionStatus: ready iff ≥5 sessions AND ≥20 graded AND net > 0 AND beats legacy (report only)', () => {
    const rows = (sessions: number, graded: number, net: number, delta: number | null) => {
      const out: PromotionRow[] = [];
      for (let i = 0; i < graded; i++) {
        out.push({ setup: 'RANGE' as const, ymd: `2026-12-0${1 + (i % sessions)}`, graded: true, netPnl: net / graded, deltaVsLegacy: delta === null ? null : delta / graded });
      }
      return out;
    };
    it('4 sessions / 30 graded → not ready', () => {
      expect(promotionStatus(rows(4, 30, 4200, 500), cfg)[0]).toMatchObject({ setup: 'RANGE', sessions: 4, graded: 30, ready: false });
    });
    it('5 sessions / 19 graded → not ready', () => {
      expect(promotionStatus(rows(5, 19, 4200, 500), cfg)[0]).toMatchObject({ sessions: 5, graded: 19, ready: false });
    });
    it('5 / 20, net 4,200, beats legacy → ready', () => {
      const [s] = promotionStatus(rows(5, 20, 4200, 500), cfg);
      expect(s).toMatchObject({ setup: 'RANGE', sessions: 5, graded: 20, beatsLegacy: true, ready: true });
      expect(s.netPnl).toBeCloseTo(4200, 6);
    });
    it('net ≤ 0, legacy not beaten, or no legacy comparison at all → not ready', () => {
      expect(promotionStatus(rows(5, 20, -10, 500), cfg)[0].ready).toBe(false);
      expect(promotionStatus(rows(5, 20, 4200, -1), cfg)[0]).toMatchObject({ beatsLegacy: false, ready: false });
      expect(promotionStatus(rows(5, 20, 4200, null), cfg)[0]).toMatchObject({ beatsLegacy: false, ready: false });
    });
    it('ungraded rows count for nothing; setups are reported separately', () => {
      const r = [...rows(5, 20, 4200, 500), { setup: 'TREND_PULLBACK' as const, ymd: '2026-12-01', graded: false, netPnl: 999, deltaVsLegacy: 999 }];
      const out = promotionStatus(r, cfg);
      expect(out.map((s) => s.setup)).toEqual(['RANGE', 'TREND_PULLBACK']);
      expect(out[1]).toMatchObject({ sessions: 0, graded: 0, netPnl: 0, ready: false });
    });
  });
});
