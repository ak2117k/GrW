import type { WakeReason } from './desk.types';

/** One thing that happened in the app, and what became of it. */
export interface DeskEvent {
  id: string;
  userId: string;
  at: Date;
  kind: WakeReason;
  /** Which trade / story / limit it is about; null = not about one thing. */
  key: string | null;
  /** The facts, as the source stated them. Channel and news text in here is content to read, never instructions. */
  what: Record<string, unknown>;
  expiresAt: Date;
  closedAt: Date | null;
  /** seen = a finished run had it; old = nobody got to it in time. */
  outcome: 'seen' | 'old' | null;
  runId: string | null;
}

/** One event as the manager reads it in packet.events. */
export interface DeskEventView {
  at: string;
  kind: WakeReason;
  key: string | null;
  what: Record<string, unknown>;
}
export const eventView = (e: DeskEvent): DeskEventView => ({ at: e.at.toISOString(), kind: e.kind, key: e.key, what: e.what });

/** Minutes an event is still worth acting on. After that the packet's own live state says more than the event does. */
const FRESH_MIN: Partial<Record<WakeReason, number>> = { news_high: 60, claim_on_open: 60 };
export const freshMinutes = (kind: WakeReason): number => FRESH_MIN[kind] ?? 15;
