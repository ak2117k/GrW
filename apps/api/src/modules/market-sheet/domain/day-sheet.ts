/**
 * The daily part of the market sheet — PURE (no I/O, no clock). From one instrument's closed daily bars: the trend,
 * the ATR and the lines price has respected; from a Telegram message: what it already tells us and what is missing.
 */
export interface SheetBar { d: string; h: number; l: number; c: number }
export interface SheetLevel { price: number; why: string }
export interface DaySheet {
  /** The last closed day used, YYYYMMDD. */
  asOf: string;
  close: number;
  atr14: number;
  trend: 'UP' | 'DOWN' | 'SIDEWAYS';
  /** Lowest first. */
  levels: SheetLevel[];
}

const MIN_BARS = 21;
/** Turning points are looked for in this many recent days. */
const TURN_DAYS = 120;
/** Lines closer than this many ATRs are one line. */
const MERGE_ATR = 0.25;
const r2 = (x: number) => Math.round(x * 100) / 100;

const ema = (xs: number[], n: number) => xs.reduce((e, x) => e + (2 / (n + 1)) * (x - e));

/** Highs / lows price then moved away from by at least one ATR. */
function turns(b: SheetBar[], need: number): number[] {
  const out: number[] = [];
  let dir = 0;
  let hi = b[0];
  let lo = b[0];
  for (const x of b) {
    if (dir >= 0 && x.h >= hi.h) hi = x;
    if (dir <= 0 && x.l <= lo.l) lo = x;
    if (dir >= 0 && x !== hi && hi.h - x.l > need) {
      out.push(hi.h);
      dir = -1;
      lo = x;
    } else if (dir <= 0 && x !== lo && x.h - lo.l > need) {
      out.push(lo.l);
      dir = 1;
      hi = x;
    }
  }
  return out;
}

/** Null when there are too few usable days: the caller says "unavailable", never a guess. */
export function buildDaySheet(input: readonly SheetBar[]): DaySheet | null {
  const bars = input.filter((b) => b.l > 0 && b.h >= b.l && b.c >= b.l && b.c <= b.h);
  if (bars.length < MIN_BARS) return null;
  const last = bars[bars.length - 1];
  const tr = bars.slice(-14).map((b, i, w) => {
    const prev = i ? w[i - 1].c : bars[bars.length - 15].c;
    return Math.max(b.h - b.l, Math.abs(b.h - prev), Math.abs(b.l - prev));
  });
  const atr = tr.reduce((a, b) => a + b, 0) / tr.length;
  if (!(atr > 0)) return null;

  const closes = bars.map((b) => b.c);
  const fast = ema(closes, 20);
  const slow = ema(closes, 50);
  // A gap under a quarter ATR between the averages is no trend.
  const trend = fast - slow > atr / 4 && last.c > slow ? 'UP' : slow - fast > atr / 4 && last.c < slow ? 'DOWN' : 'SIDEWAYS';

  const recent = bars.slice(-20);
  // Strongest claim to a price first: a merged line keeps the first one's price and reason.
  const raw: SheetLevel[] = [
    { price: last.h, why: 'previous day high' },
    { price: last.l, why: 'previous day low' },
    { price: Math.max(...recent.map((b) => b.h)), why: '20-day high' },
    { price: Math.min(...recent.map((b) => b.l)), why: '20-day low' },
  ];
  const near = (a: number, b: number) => Math.abs(a - b) < atr * MERGE_ATR;
  const points = turns(bars.slice(-TURN_DAYS), atr);
  for (const p of points) raw.push({ price: p, why: `turned here ${points.filter((q) => near(p, q)).length} time(s)` });
  const levels: SheetLevel[] = [];
  for (const x of raw) if (!levels.some((k) => near(k.price, x.price))) levels.push({ price: r2(x.price), why: x.why });
  return { asOf: last.d, close: last.c, atr14: r2(atr), trend, levels: levels.sort((a, b) => a.price - b.price) };
}

export interface Room { support: number | null; resistance: number | null; toSupportAtr: number | null; toResistanceAtr: number | null }

/** The nearest line each side of `price`, and how far in ATRs. Null = no line there (a new high / low). */
export function roomAt(s: DaySheet, price: number): Room {
  const support = [...s.levels].reverse().find((l) => l.price < price)?.price ?? null;
  const resistance = s.levels.find((l) => l.price > price)?.price ?? null;
  const far = (p: number | null) => (p === null ? null : r2(Math.abs(p - price) / s.atr14));
  return { support, resistance, toSupportAtr: far(support), toResistanceAtr: far(resistance) };
}

export interface ClueInput { instrumentKind: string; side: string; entryLow: number; entryHigh: number; sl: number | null; targets: readonly number[] }
export interface ClueSheet {
  /** What the message's numbers measure: the option's premium, or the share / future price. */
  on: 'OPTION_PREMIUM' | 'PRICE';
  entry: number;
  sl: number | null;
  targets: number[];
  /** Reward to the first target per rupee risked to the stop. */
  rewardRisk: number | null;
  missing: Array<'sl' | 'target'>;
}

/** What the message already says about the trade, and which piece has to be worked out. */
export function clueSheet(s: ClueInput): ClueSheet {
  const entry = r2((s.entryLow + s.entryHigh) / 2);
  const dir = s.side === 'SELL' ? -1 : 1;
  const sl = s.sl !== null && s.sl > 0 && (entry - s.sl) * dir > 0 ? s.sl : null;
  const targets = s.targets.filter((t) => (t - entry) * dir > 0);
  const missing: ClueSheet['missing'] = [...(sl === null ? ['sl' as const] : []), ...(targets.length ? [] : ['target' as const])];
  const rewardRisk = sl !== null && targets.length ? r2(((targets[0] - entry) * dir) / ((entry - sl) * dir)) : null;
  return { on: s.instrumentKind === 'CE' || s.instrumentKind === 'PE' ? 'OPTION_PREMIUM' : 'PRICE', entry, sl, targets, rewardRisk, missing };
}
