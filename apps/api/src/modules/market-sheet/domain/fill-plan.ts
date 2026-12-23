import { deriveEngineSl, longUnderlying } from '../../signal-trader/domain/engine-sl';
import { deriveEngineTargets } from '../../signal-trader/domain/engine-target';
import { deltaReading, type DeltaReading } from '../../signal-trader/domain/option-delta';
import { SIGNAL_DEFAULTS } from '../../signal-trader/domain/signal-trader.config';
import type { InstrumentKind, Side } from '../../signal-trader/domain/signal.types';
import type { SheetLevel } from './day-sheet';

/** A line nearer than this many daily ATRs is ordinary movement, not protection. */
const MIN_STOP_ATR = 0.25;

export interface FillInput {
  signal: { instrumentKind: string; side: string; strike: number | null; sl: number | null; targets: readonly number[] };
  /** The contract's price the entry is planned at. */
  price: number;
  tick: number;
  expiry: string | null;
  index: boolean;
  now: Date;
  /** The underlying's live price, its daily ATR and its lines. */
  spot: number;
  atr: number | null;
  levels: readonly SheetLevel[];
  /** The strikes with the most call / put OI. */
  walls: readonly number[];
}

/** `message` = the channel's own; `level` = worked out from a line on the chart; `guess` = a flat rule, no line used. */
type From = 'message' | 'level' | 'guess';
export interface FilledPlan {
  sl: { value: number; from: From; detail?: string } | null;
  targets: { values: number[]; from: From; detail?: string } | null;
  /** To the first target, per rupee risked to the SL. */
  rewardRisk: number | null;
  delta: DeltaReading | null;
  /** The same stop and first target as prices of the underlying, and the lines standing before the target. */
  onChart: { sl: number | null; target: number | null; inTheWay: number[] };
}

const r2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Works out the piece a Telegram message leaves out (owner, 2026-12-23: every message carries a hint; finding the rest is
 * the AI's job). PURE. The rules are the signal trader's own engine SL / targets; what changes is their input: the sheet
 * always has lines, and an option's delta is estimated when none was read (76 % of missing SLs were a flat 25 % so far).
 */
export function fillPlan(i: FillInput): FilledPlan {
  const kind = i.signal.instrumentKind as InstrumentKind;
  const side = i.signal.side as Side;
  const dir = side === 'SELL' ? -1 : 1;
  const long = longUnderlying(kind, side);
  const delta = deltaReading({ kind, strike: i.signal.strike, spot: i.spot, expiry: i.expiry, now: i.now, index: i.index });
  const lines = [...new Set([...i.levels.map((l) => l.price), ...i.walls])].sort((a, b) => a - b);
  const apart = (i.atr ?? 0) * MIN_STOP_ATR;

  let sl: FilledPlan['sl'] = null;
  if (i.signal.sl !== null && i.signal.sl > 0 && (i.price - i.signal.sl) * dir > 0) sl = { value: i.signal.sl, from: 'message' };
  else {
    const r = deriveEngineSl({
      kind, side, price: i.price, tick: i.tick, spot: i.spot,
      support: lines.filter((p) => p <= i.spot - apart).pop() ?? null,
      resistance: lines.find((p) => p >= i.spot + apart) ?? null,
      delta: delta?.abs ?? null, atr: null,
      optionPct: SIGNAL_DEFAULTS.engineSlOptionPct, bufferPct: SIGNAL_DEFAULTS.engineSlBufferPct,
    });
    if (r.sl !== null) sl = { value: r.sl, from: r.method.startsWith('level') ? 'level' : 'guess', detail: r.detail };
  }

  let targets: FilledPlan['targets'] = null;
  const given = i.signal.targets.filter((t) => (t - i.price) * dir > 0);
  if (given.length) targets = { values: given, from: 'message' };
  else {
    const r = deriveEngineTargets({ kind, side, price: i.price, tick: i.tick, spot: i.spot, levels: lines, delta: delta?.abs ?? null, sl: sl?.value ?? null });
    if (r.targets.length) targets = { values: r.targets, from: r.methods[0].startsWith('level') ? 'level' : 'guess', detail: r.detail };
  }

  // A contract price as a price of the underlying: a put falls when the underlying rises.
  const chart = (p: number | undefined) =>
    p === undefined || !delta || !(delta.abs > 0) ? null : r2(i.spot + ((long ? 1 : -1) * dir * (p - i.price)) / delta.abs);
  const target = chart(targets?.values[0]);
  return {
    sl,
    targets,
    rewardRisk: sl && targets ? r2(Math.abs(targets.values[0] - i.price) / Math.abs(i.price - sl.value)) : null,
    delta,
    onChart: {
      sl: chart(sl?.value),
      target,
      inTheWay: target === null ? [] : lines.filter((p) => (long ? p > i.spot && p < target : p < i.spot && p > target)),
    },
  };
}
