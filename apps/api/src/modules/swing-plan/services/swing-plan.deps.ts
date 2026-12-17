import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { coreEntryAllowed } from '../../trade-core/risk-wall/kill-gate';
import type { SwingSignal } from '../domain/plan.types';
import type { OpenCheck } from './swing-open-check.service';

export type Env = Record<string, string | undefined>;

/** SWING_PLAN: `paper` turns the plan on; unset or anything else is off. */
export const swingPlanOn = (env: Env = process.env) => (env.SWING_PLAN ?? '').trim().toLowerCase() === 'paper';

/** The outside world, replaced in tests. */
export interface SwingDeps {
  send(key: string, text: string): Promise<boolean>;
  /** False while the kill switch is on or cannot be read. */
  entryAllowed(): Promise<boolean>;
}
/** Real buying (live/), bound to the token SWING_LIVE. The evening and morning calls never throw. */
export interface SwingLivePort {
  evening(signals: SwingSignal[], now: Date): Promise<void>;
  morning(checks: OpenCheck[]): Promise<void>;
  /** Cancels unfilled real buys and sells every real trade. `sent`: how many sell orders were sent. */
  killSwitch(): Promise<{ attempted: number; sent: number }>;
}
export const LIVE_DEPS: SwingDeps = {
  send: (key, text) => sendOpsAlert(key, text),
  entryAllowed: () => coreEntryAllowed('swing-plan'),
};
