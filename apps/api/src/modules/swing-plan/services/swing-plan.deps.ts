import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { coreEntryAllowed } from '../../trade-core/risk-wall/kill-gate';

export type Env = Record<string, string | undefined>;

/** SWING_PLAN: `paper` turns the plan on; unset or anything else is off. */
export const swingPlanOn = (env: Env = process.env) => (env.SWING_PLAN ?? '').trim().toLowerCase() === 'paper';

/** The outside world, replaced in tests. */
export interface SwingDeps {
  send(key: string, text: string): Promise<boolean>;
  /** False while the kill switch is on or cannot be read. */
  entryAllowed(): Promise<boolean>;
}
export const LIVE_DEPS: SwingDeps = {
  send: (key, text) => sendOpsAlert(key, text),
  entryAllowed: () => coreEntryAllowed('swing-plan'),
};
