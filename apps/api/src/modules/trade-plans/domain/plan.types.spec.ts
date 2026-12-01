import { BAR_MS, waitSinceTs } from './plan.types';
import type { NewPlanDecision, PlanDecisionAction, PlanView, TradePlanRow, WaitFor } from './plan.types';

describe('plan.types', () => {
  it('waitSinceTs: only bars after the one the setter read count', () => {
    const w = { setBarTs: 1_700_000_000_000 } as WaitFor;
    expect(waitSinceTs(w)).toBe(1_700_000_000_000 + BAR_MS);
  });

  it('decision rows and desk views accept NO_LOOK; createdBy is a free string', () => {
    const a: PlanDecisionAction = 'NO_LOOK';
    const d: Pick<NewPlanDecision, 'action'> = { action: 'NO_LOOK' };
    const v: Pick<PlanView, 'lastDecision'> = { lastDecision: { action: 'NO_LOOK', reason: 'llm failed', at: 'x' } };
    const c: Pick<TradePlanRow, 'createdBy'> = { createdBy: 'handOff:signal-trader' };
    expect([a, d.action, v.lastDecision?.action, c.createdBy]).toHaveLength(4);
  });
});
