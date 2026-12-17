/**
 * Ported from research/anand-swing/settings-search-2026-12-16/eng.js, which matched Chartink. Do not swap these for the
 * app's other indicator helpers: the seeds differ, and scripts/swing-plan-replay.ts checks these exact numbers.
 */
export interface Hlc { h: number; l: number; c: number }

/** Last value of an EMA seeded with the first value. */
export function ema(a: number[], n: number): number {
  let e = a[0];
  for (let i = 1; i < a.length; i++) e += (2 / (n + 1)) * (a[i] - e);
  return e;
}

/** Wilder's average, seeded with the simple average of the first n values. */
function rma(a: number[], n: number): number[] {
  const out = new Array<number>(a.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    if (i < n) {
      sum += a[i];
      if (i === n - 1) out[i] = sum / n;
    } else out[i] = (out[i - 1] * (n - 1) + a[i]) / n;
  }
  return out;
}

const last = (a: number[]) => a[a.length - 1];

export function rsi(c: number[], n: number): number {
  const gain = last(rma(c.map((x, i) => (i ? Math.max(x - c[i - 1], 0) : 0)), n));
  const loss = last(rma(c.map((x, i) => (i ? Math.max(c[i - 1] - x, 0) : 0)), n));
  return loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
}

const trueRange = (b: Hlc, prevC: number) => Math.max(b.h - b.l, Math.abs(b.h - prevC), Math.abs(b.l - prevC));

export function adx(bars: Hlc[], n: number): number {
  const up = bars.map((b, i) => (i ? b.h - bars[i - 1].h : 0));
  const dn = bars.map((b, i) => (i ? bars[i - 1].l - b.l : 0));
  const atr = rma(bars.map((b, i) => (i ? trueRange(b, bars[i - 1].c) : b.h - b.l)), n);
  const plus = rma(up.map((u, i) => (u > dn[i] && u > 0 ? u : 0)), n);
  const minus = rma(dn.map((x, i) => (x > up[i] && x > 0 ? x : 0)), n);
  const dx = atr.map((a, i) => {
    const p = (100 * plus[i]) / a;
    const m = (100 * minus[i]) / a;
    return p + m === 0 ? 0 : (100 * Math.abs(p - m)) / (p + m);
  });
  return last(rma(dx.slice(n - 1), n));
}

/** The Supertrend line (TradingView's method) on the last bar; NaN until n bars exist. */
export function supertrend(bars: Hlc[], n: number, mult: number): number {
  let ub = NaN;
  let lb = NaN;
  let up = true;
  let atr = NaN;
  let sum = 0;
  bars.forEach((b, i) => {
    const prevC = i ? bars[i - 1].c : b.c;
    const tr = i ? trueRange(b, prevC) : b.h - b.l;
    if (i < n) sum += tr;
    if (i === n - 1) atr = sum / n;
    else if (i >= n) atr = (atr * (n - 1) + tr) / n;
    const mid = (b.h + b.l) / 2;
    let nextUb = mid + mult * atr;
    let nextLb = mid - mult * atr;
    if (!Number.isNaN(ub)) {
      nextUb = nextUb < ub || prevC > ub ? nextUb : ub;
      nextLb = nextLb > lb || prevC < lb ? nextLb : lb;
      if (!up && b.c > ub) up = true;
      else if (up && b.c < lb) up = false;
    }
    ub = nextUb;
    lb = nextLb;
  });
  return up ? lb : ub;
}

/** Hull moving average on the last value; NaN when the history is too short. */
export function hull(a: number[], n: number): number {
  const half = Math.floor(n / 2);
  const root = Math.floor(Math.sqrt(n));
  if (a.length < n + root) return NaN;
  const wma = (v: number[], end: number, len: number) => {
    let s = 0;
    for (let k = 0; k < len; k++) s += v[end - len + 1 + k] * (k + 1);
    return s / ((len * (len + 1)) / 2);
  };
  const diff = Array.from({ length: root }, (_, i) => {
    const end = a.length - root + i;
    return 2 * wma(a, end, half) - wma(a, end, n);
  });
  return wma(diff, root - 1, root);
}
