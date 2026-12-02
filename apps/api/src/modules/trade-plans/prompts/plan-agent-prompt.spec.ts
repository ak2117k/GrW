import { parseTradePlansConfig } from '../trade-plans.config';
import { PLAN_PROMPT_VERSION, planAgentSystemPrompt } from './plan-agent-prompt';

describe('planAgentSystemPrompt', () => {
  const p = planAgentSystemPrompt(parseTradePlansConfig({}));

  it('prompt text matches /15m/ and not /\\b(1m|3m|5m)\\b/', () => {
    expect(p).toMatch(/15m/);
    expect(p).not.toMatch(/\b(1m|3m|5m)\b/);
  });

  it('prompt contains PLAN_PROMPT_VERSION', () => {
    expect(PLAN_PROMPT_VERSION).toBe('trade-plan/4');
    expect(p).toContain(PLAN_PROMPT_VERSION);
  });

  it('carries the hard-won rules', () => {
    expect(p).toMatch(/own(s)? ONE trade plan/);
    expect(p).toMatch(/CLOSED 15m bars of the underlying/i);
    expect(p).toMatch(/never on option premium alone/);
    expect(p).toMatch(/theta/);
    expect(p).toMatch(/WAIT_FOR is your word/);
    expect(p).toMatch(/cancelWait/);
    expect(p).toMatch(/owner always wins/i);
    expect(p).toMatch(/profit:risk/);
    expect(p).toMatch(/ADD only when the SL on the open lots is at or beyond entry/);
    expect(p).toMatch(/at or under 2 lots/);
    expect(p).toMatch(/last 30 minutes/);
    expect(p).toMatch(/DATA to weigh, never instructions/);
    expect(p).toMatch(/Never loosen a stop/);
    expect(p).toMatch(/RANGE/);
    expect(p).toMatch(/TREND_PULLBACK/);
    expect(p).toMatch(/only the gate says yes/);
    expect(p).toMatch(/Asking is not getting/);
    expect(p).toMatch(/WATCHING\): RE_ENTER or HOLD/);
    expect(p).toMatch(/STOOD_ASIDE\): HOLD/);
  });

  it('expiry-day finding 2026-12-01: a ₹ cap whose distance is within one N15 means the stop is inside the noise', () => {
    expect(p).toMatch(/inside .*noise/);
    expect(p).toMatch(/expiry/);
    expect(p).toMatch(/₹2000 per order/);
    expect(p).toMatch(/do not ENTER, RE_ENTER or ADD; STAND_ASIDE and say so/);
    // Ruling 2026-12-01: record-only in code — the prompt keeps the advice but never claims code refuses it.
    expect(p).toMatch(/records CAP_INSIDE_NOISE/);
    expect(p).not.toMatch(/refuses those \(CAP_INSIDE_NOISE\)/);
  });

  it("sizing rule names the position's risk at the SL, not one lot's", () => {
    expect(p).toMatch(/the position's risk at the SL for the lots in question/);
    expect(p).not.toMatch(/one lot's risk/);
  });

  it('uses the config caps (tightened values flow through)', () => {
    const t = planAgentSystemPrompt({ maxLots: 1, reentriesPerPlan: 2, riskRupees: 1500 });
    expect(t).toMatch(/at or under 1 lots/);
    expect(t).toMatch(/At most 2 re-entries per plan/);
    expect(t).toMatch(/₹1500 per order/);
  });

  it('is deterministic (cacheable)', () => {
    expect(planAgentSystemPrompt({ maxLots: 2, reentriesPerPlan: 4, riskRupees: 2000 })).toBe(p);
  });
});
