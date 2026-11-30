import type { Bar1m, Direction } from '../../entry-engine/domain/entry-decision';
import { rollToAnalysisBuckets } from '../../exit-discipline/session-bars';
import { moveInN, noise15, noiseSessionOf } from '../../reentry-watch/domain/reentry-rules';

/**
 * GATE BLOCK GRADES (M0 F7, 2026-11-30). Pure, no I/O. A gate block (a judge / agent refusal) is graded by what
 * the underlying did next, in N15 units, signed in the BLOCKED direction's favour: positive = the refused trade
 * would have gained (the block cost money), negative = the block saved money.
 *
 * - N15: the re-entry watch's own noise unit (reentry-rules noise15 on the analysis session window, as of the block).
 * - Moves read 15-minute analysis buckets (exit-discipline rollToAnalysisBuckets) of the block's IST day, analysis
 *   window only (noiseSessionOf: NSE family ends 15:15, MCX 23:55), and only buckets ENDING after the block:
 *     move_60m_n15   — the close of the last such bucket ending at or before block + 60 min (session end caps it);
 *     move_close_n15 — the close of the day's last such bucket (the analysis-session close).
 * - Graded only once the venue's analysis session of that day is over (moves are then final).
 */
export type GateDirection = 'LONG' | 'SHORT';

export const GATE_GRADE = Object.freeze({ horizonMin: 60, bucketMin: 15 });

const MIN = 60_000;
const DAY = 86_400_000;
const IST = 330 * MIN;
const istDayOf = (ms: number) => Math.floor((ms + IST) / DAY);
const istMinuteOf = (ms: number) => Math.floor((((ms + IST) % DAY) + DAY) % DAY / MIN);

export const gateDirectionOf = (d: Direction): GateDirection => (d === 'BULLISH' ? 'LONG' : 'SHORT');
const entryDirectionOf = (d: GateDirection): Direction => (d === 'LONG' ? 'BULLISH' : 'BEARISH');

export interface GateBlockFacts {
  at: Date;
  refPrice: number;
  direction: GateDirection;
}

export type GateGradeResult =
  | { status: 'graded'; n15: number; move60mN15: number | null; moveCloseN15: number | null }
  | { status: 'pending'; reason: string }
  | { status: 'no-data'; reason: string };

/**
 * Grade one block from the underlying's 1-minute bars (history before the block for N15, the rest of the block's day
 * for the moves). `exchange` = the underlying line's or the option venue's exchange (NSE / BSE / NFO / BFO / MCX).
 */
export function gradeBlock(row: GateBlockFacts, bars: readonly Bar1m[], exchange: string, now: Date): GateGradeResult {
  const t = row.at.getTime();
  const session = noiseSessionOf(exchange);
  const day = istDayOf(t);
  const sessionEnd = day * DAY - IST + session.toMin * MIN;
  if (now.getTime() < sessionEnd) return { status: 'pending', reason: 'the analysis session of the block day is not over' };
  if (!(row.refPrice > 0)) return { status: 'no-data', reason: 'no reference price' };
  const noise = noise15(bars, row.at, session);
  if (!noise) return { status: 'no-data', reason: 'N15 unreadable at the block' };
  const inWindow = bars.filter((b) => {
    const m = istMinuteOf(b.ts);
    return m >= session.fromMin && m < session.toMin;
  });
  const w = GATE_GRADE.bucketMin * MIN;
  const after = rollToAnalysisBuckets(inWindow, exchange, GATE_GRADE.bucketMin).filter((b) => istDayOf(b.ts) === day && b.ts + w > t);
  const dir = entryDirectionOf(row.direction);
  const horizon = t + GATE_GRADE.horizonMin * MIN;
  const within = after.filter((b) => b.ts + w <= horizon);
  const at60 = within.length ? within[within.length - 1] : null;
  const last = after.length ? after[after.length - 1] : null;
  // Nothing in the analysis window after the block (e.g. NSE 15:15–15:30): not gradeable — stays ungraded and visible.
  if (!last) return { status: 'no-data', reason: 'no 15m analysis bar after the block' };
  return {
    status: 'graded',
    n15: noise.n,
    move60mN15: at60 ? moveInN(dir, row.refPrice, at60.close, noise.n) : null,
    moveCloseN15: last ? moveInN(dir, row.refPrice, last.close, noise.n) : null,
  };
}
