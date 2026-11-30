// apps/api/src/modules/sentinel-executor/domain/hard-risk-exit.ts
import type { AlarmRule } from '../../exit-authority/exit-authority.tokens';
import { isRuleStamp, ruleAlarmFor } from './exit-authority';
import type { ExitTrigger } from './manual-exit';

/**
 * F3 (owner OK 2026-11-30; reverses the 2026-11-27 "never cancel under authority live" rule for these exits only):
 * the alarm rules that mean a hard money limit is already breached. Same set as exit-authority/domain/alarm.ts and
 * the escalation runner's backstop.
 */
export const HARD_RISK_ALARM_RULES: readonly AlarmRule[] = ['HARD_LOSS', 'HARD_LOSS_FAST'];

/**
 * A hard-risk exit: under TRADE_AGENT_AUTHORITY=live it may still cancel the owner's exit-side resting order on the
 * same contract (EXIT_CANCEL_OWNER_ORDERS / AI_AUTO_EXIT_CANCEL_PROTECTIVE stay on for it).
 *
 * True when the exit's alarm rule is HARD_LOSS / HARD_LOSS_FAST:
 * - `alarmRule`: the trade_alarms row the exit acts on (the executor reads it), when known;
 * - otherwise a code-rule verdict's own stamp, read with ruleAlarmFor (the floor stamp + MAX_LOSS = HARD_LOSS).
 * Free prose is never parsed beyond ruleAlarmFor. A money-based SUPREME_EXIT carries no machine-readable money-limit
 * marker today, so it is NOT hard risk. A price-trigger exit never is (it is the agent's own trigger).
 */
export function isHardRiskExit(v: {
  promptVersion?: string | null;
  reason?: string | null;
  trigger: ExitTrigger;
  alarmRule?: string | null;
}): boolean {
  if (v.trigger === 'PRICE_TRIGGER') return false;
  const hard = (rule: string | null | undefined) => (HARD_RISK_ALARM_RULES as readonly string[]).includes(String(rule ?? ''));
  if (hard(v.alarmRule)) return true;
  // The carry stamp only maps to CARRY, never to a hard-loss rule, so it is not needed here.
  if (isRuleStamp(v.promptVersion)) return hard(ruleAlarmFor(String(v.promptVersion), String(v.reason ?? ''), '').rule);
  return false;
}
