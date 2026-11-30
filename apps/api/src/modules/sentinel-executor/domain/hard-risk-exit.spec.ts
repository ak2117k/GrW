// apps/api/src/modules/sentinel-executor/domain/hard-risk-exit.spec.ts
import { FLOOR_HARD_EXIT_STAMP, TARGET_LADDER_STAMP } from './exit-authority';
import { HARD_RISK_ALARM_RULES, isHardRiskExit } from './hard-risk-exit';

describe('isHardRiskExit (F3, owner OK 2026-11-30)', () => {
  const base = { promptVersion: 'sentinel-v9', reason: 'thesis broken', trigger: 'AI' as const };

  it('the hard-loss alarm rules are exactly HARD_LOSS and HARD_LOSS_FAST', () => {
    expect([...HARD_RISK_ALARM_RULES].sort()).toEqual(['HARD_LOSS', 'HARD_LOSS_FAST']);
  });

  it.each(['HARD_LOSS', 'HARD_LOSS_FAST'])('alarm rule %s → hard risk (AI and MANUAL)', (rule) => {
    expect(isHardRiskExit({ ...base, alarmRule: rule })).toBe(true);
    expect(isHardRiskExit({ ...base, trigger: 'MANUAL', promptVersion: '', reason: 'MANUAL: BACKSTOP', alarmRule: rule })).toBe(true);
  });

  it.each(['FLOOR', 'LADDER', 'PRICE_TRIGGER', 'CARRY', 'TARGET_LOCK', 'SUPREME_EXIT', null, undefined, ''])('alarm rule %s → not hard risk', (rule) => {
    expect(isHardRiskExit({ ...base, alarmRule: rule as string | null | undefined })).toBe(false);
  });

  it('no alarm row: a rule-stamped verdict is read with ruleAlarmFor (floor stamp + MAX_LOSS = HARD_LOSS)', () => {
    expect(isHardRiskExit({ ...base, promptVersion: FLOOR_HARD_EXIT_STAMP, reason: 'FLOOR_HARD_EXIT MAX_LOSS: -2400' })).toBe(true);
    expect(isHardRiskExit({ ...base, promptVersion: FLOOR_HARD_EXIT_STAMP, reason: 'FLOOR_HARD_EXIT GREEN_TO_RED' })).toBe(false);
    expect(isHardRiskExit({ ...base, promptVersion: TARGET_LADDER_STAMP, reason: 'MAX_LOSS' })).toBe(false);
  });

  it('free prose is never parsed: an agent verdict that SAYS hard loss / MAX_LOSS is not hard risk without the alarm rule', () => {
    expect(isHardRiskExit({ ...base, reason: 'HARD_LOSS (per-trade max loss) MAX_LOSS breached' })).toBe(false);
    expect(isHardRiskExit({ ...base, trigger: 'MANUAL', promptVersion: null, reason: 'MANUAL: BACKSTOP HARD_LOSS: X HARD_LOSS: MAX_LOSS' })).toBe(false);
  });

  it('a price-trigger exit is never hard risk (brief: leave it off for price-trigger exits)', () => {
    expect(isHardRiskExit({ ...base, trigger: 'PRICE_TRIGGER', alarmRule: 'HARD_LOSS' })).toBe(false);
  });
});
