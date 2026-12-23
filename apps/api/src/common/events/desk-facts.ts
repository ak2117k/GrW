/**
 * Facts other modules announce on the in-process event bus (EventEmitter2). A source states only WHAT happened;
 * who reacts, and how often, is the listener's business (desk-manager's DeskWakeListener). Kept here so the trade
 * sentinel, the signal trader and the order guard never import the desk manager.
 */

/** A live sentinel verdict row was written (never a paper look). */
export const SENTINEL_VERDICT_STORED_EVENT = 'sentinel.verdict.stored';
export interface SentinelVerdictStoredEvent {
  userId: string;
  trackerId: string;
  symbol: string;
  verdict: string;
  netPnl: number;
}

/** Live mode: the signal judge approved a call and it was not sent to the broker. */
export const SIGNAL_TAKE_SKIPPED_EVENT = 'signal.take.skipped';
export interface SignalTakeSkippedEvent {
  userId: string;
  decisionId: string;
  reason: string;
}

/** The desk guard refused an automatic live entry. */
export const DESK_GUARD_BLOCKED_EVENT = 'desk.guard.blocked';
export interface DeskGuardBlockedEvent {
  userId: string;
  source: string;
  reasons: string[];
}
