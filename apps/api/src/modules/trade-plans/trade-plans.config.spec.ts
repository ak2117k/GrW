import { parseTradePlansConfig } from './trade-plans.config';

describe('parseTradePlansConfig', () => {
  it('unset env -> everything off, owner-decided limits, no problems', () => {
    const c = parseTradePlansConfig({});
    expect(c).toMatchObject({
      mode: 'off',
      add: 'off',
      reentry: 'off',
      maxLivePlans: 8,
      maxLots: 2,
      reentriesPerPlan: 4,
      reentriesPerDay: 6,
      reentryLossStop: 3,
      riskRupees: 2000,
      noEntryLastMin: 30,
      fnoStockCutoffIst: '15:10',
      promoteSessions: 5,
      promoteDecisions: 20,
      model: null,
      ownerUserId: null,
    });
    expect(c.problems).toEqual([]);
  });

  it("TRADE_PLANS=' Shadow ' -> shadow", () => {
    expect(parseTradePlansConfig({ TRADE_PLANS: ' Shadow ' }).mode).toBe('shadow');
  });

  it('unknown TRADE_PLANS value -> off + problem', () => {
    const c = parseTradePlansConfig({ TRADE_PLANS: 'live' });
    expect(c.mode).toBe('off');
    expect(c.problems.length).toBeGreaterThan(0);
  });

  it('TRADE_PLAN_ADD=on with TRADE_PLANS=shadow -> add paper + problem', () => {
    const c = parseTradePlansConfig({ TRADE_PLANS: 'shadow', TRADE_PLAN_ADD: 'on' });
    expect(c.add).toBe('paper');
    expect(c.problems.some((p) => p.includes('TRADE_PLAN_ADD'))).toBe(true);
  });

  it('TRADE_PLAN_ADD=on with TRADE_PLANS=on -> on', () => {
    const c = parseTradePlansConfig({ TRADE_PLANS: 'on', TRADE_PLAN_ADD: 'on', TRADE_PLAN_REENTRY: 'paper' });
    expect(c.add).toBe('on');
    expect(c.reentry).toBe('paper');
    expect(c.problems).toEqual([]);
  });

  it('TRADE_PLAN_REENTRY=paper with TRADE_PLANS=off -> reentry off', () => {
    expect(parseTradePlansConfig({ TRADE_PLANS: 'off', TRADE_PLAN_REENTRY: 'paper' }).reentry).toBe('off');
    expect(parseTradePlansConfig({ TRADE_PLAN_REENTRY: 'on' }).reentry).toBe('off');
  });

  it('TRADE_PLAN_MAX_LOTS=3 -> 2 + problem (owner cap)', () => {
    const c = parseTradePlansConfig({ TRADE_PLAN_MAX_LOTS: '3' });
    expect(c.maxLots).toBe(2);
    expect(c.problems.some((p) => p.includes('TRADE_PLAN_MAX_LOTS'))).toBe(true);
  });

  it('TRADE_PLAN_MAX_LOTS=1 tightens', () => {
    expect(parseTradePlansConfig({ TRADE_PLAN_MAX_LOTS: '1' }).maxLots).toBe(1);
  });

  it('TRADE_PLAN_RISK_RUPEES=20000 -> 2000 + problem', () => {
    const c = parseTradePlansConfig({ TRADE_PLAN_RISK_RUPEES: '20000' });
    expect(c.riskRupees).toBe(2000);
    expect(c.problems.some((p) => p.includes('TRADE_PLAN_RISK_RUPEES'))).toBe(true);
  });

  it('TRADE_PLAN_RISK_RUPEES=1500 -> 1500', () => {
    const c = parseTradePlansConfig({ TRADE_PLAN_RISK_RUPEES: '1500' });
    expect(c.riskRupees).toBe(1500);
    expect(c.problems).toEqual([]);
  });

  it('TRADE_PLAN_REENTRIES_PER_DAY=60 -> 6', () => {
    const c = parseTradePlansConfig({ TRADE_PLAN_REENTRIES_PER_DAY: '60' });
    expect(c.reentriesPerDay).toBe(6);
    expect(c.problems.length).toBeGreaterThan(0);
  });

  it('limits can only tighten: per plan 5 -> 4, max live 20 -> 8, loss stop 9 -> 3', () => {
    const c = parseTradePlansConfig({
      TRADE_PLAN_REENTRIES_PER_PLAN: '5',
      TRADE_PLAN_MAX_LIVE: '20',
      TRADE_PLAN_REENTRY_LOSS_STOP: '9',
    });
    expect(c.reentriesPerPlan).toBe(4);
    expect(c.maxLivePlans).toBe(8);
    expect(c.reentryLossStop).toBe(3);
    expect(c.problems).toHaveLength(3);
  });

  it('garbage numbers fall back to the default with a problem', () => {
    const c = parseTradePlansConfig({ TRADE_PLAN_RISK_RUPEES: 'abc', TRADE_PLAN_MAX_LOTS: '0' });
    expect(c.riskRupees).toBe(2000);
    expect(c.maxLots).toBe(2);
    expect(c.problems).toHaveLength(2);
  });

  it('F&O stock cutoff: earlier tightens, later or malformed -> 15:10 + problem', () => {
    expect(parseTradePlansConfig({ TRADE_PLAN_FNO_STOCK_CUTOFF_IST: '15:00' }).fnoStockCutoffIst).toBe('15:00');
    const late = parseTradePlansConfig({ TRADE_PLAN_FNO_STOCK_CUTOFF_IST: '15:20' });
    expect(late.fnoStockCutoffIst).toBe('15:10');
    expect(late.problems).toHaveLength(1);
    const bad = parseTradePlansConfig({ TRADE_PLAN_FNO_STOCK_CUTOFF_IST: '3pm' });
    expect(bad.fnoStockCutoffIst).toBe('15:10');
    expect(bad.problems).toHaveLength(1);
  });

  it('F&O stock cutoff before 09:15 is kept (tighter) but noted as a problem', () => {
    const c = parseTradePlansConfig({ TRADE_PLAN_FNO_STOCK_CUTOFF_IST: '09:00' });
    expect(c.fnoStockCutoffIst).toBe('09:00');
    expect(c.problems).toHaveLength(1);
    expect(parseTradePlansConfig({ TRADE_PLAN_FNO_STOCK_CUTOFF_IST: '09:15' }).problems).toEqual([]);
  });

  it('model and owner are trimmed, blank -> null', () => {
    const c = parseTradePlansConfig({ TRADE_PLAN_MODEL: ' claude-x ', HUB_OWNER_USER_ID: ' u1 ' });
    expect(c.model).toBe('claude-x');
    expect(c.ownerUserId).toBe('u1');
    expect(parseTradePlansConfig({ TRADE_PLAN_MODEL: '  ' }).model).toBeNull();
  });
});
