import type { CalibrationBucket, NewsViewGradeRow } from '../domain/news-engine.types';

/**
 * Calibration of graded news views (Task 6): Brier score and 10-point probability buckets.
 *
 * Outcome rule: a grade counts as right (1) only when the move left the ±0.3 ATR band in the called direction
 * (`directionHit === true`). A move that stayed inside the band (`directionHit === null`) counts as WRONG (0):
 * the view said "this direction, with probability p" and nothing tradeable happened, which a trade on it pays for.
 * This is the conservative choice for a record that decides when money follows a kind of news.
 *
 * Callers count one outcome per VIEW (primaryPerView) so a view calling three underlyings is not three forecasts.
 */

export type CalibrationInput = Pick<NewsViewGradeRow, 'probability' | 'directionHit'>;

export interface Calibration {
  /** Mean (p − outcome)²; null when nothing was graded. 0.25 = a coin flip stated as 50 %. */
  brier: number | null;
  /** Grades counted (a non-numeric probability is skipped). */
  n: number;
  /** Non-empty buckets only, low to high, each with its mean stated probability (meanP). */
  buckets: CalibrationBucket[];
}

/** The ten fixed buckets [0,0.1) … [0.9,1.0]; lo inclusive, the top one includes 1.0. */
export const CALIBRATION_BUCKETS: ReadonlyArray<{ lo: number; hi: number }> = Array.from({ length: 10 }, (_, i) => ({
  lo: i / 10,
  hi: (i + 1) / 10,
}));

export function outcomeOf(g: CalibrationInput): 0 | 1 {
  return g.directionHit === true ? 1 : 0;
}

const bucketIndex = (p: number) => Math.min(9, Math.floor(p * 10 + 1e-9));

/**
 * One outcome per VIEW (Task 6 I6): a view calling several underlyings is one forecast, so its grades are not
 * counted as independent. The primary underlying is the one stated with the largest |p − 0.5| (first on a tie).
 * Order of first appearance is kept (callers pass newest first).
 */
export function primaryPerView<T extends Pick<NewsViewGradeRow, 'viewId' | 'probability'>>(grades: readonly T[]): T[] {
  const best = new Map<string, T>();
  const order: string[] = [];
  for (const g of grades) {
    const cur = best.get(g.viewId);
    if (!cur) {
      best.set(g.viewId, g);
      order.push(g.viewId);
    } else if (Math.abs(Number(g.probability) - 0.5) > Math.abs(Number(cur.probability) - 0.5)) {
      best.set(g.viewId, g);
    }
  }
  return order.map((id) => best.get(id) as T);
}

export function calibration(grades: readonly CalibrationInput[]): Calibration {
  const counts = CALIBRATION_BUCKETS.map(() => ({ n: 0, hits: 0, sumP: 0 }));
  let sq = 0;
  let n = 0;
  for (const g of grades) {
    const raw = Number(g.probability);
    if (!Number.isFinite(raw)) continue;
    const p = Math.max(0, Math.min(1, raw));
    const o = outcomeOf(g);
    sq += (p - o) ** 2;
    n++;
    const b = counts[bucketIndex(p)];
    b.n++;
    b.hits += o;
    b.sumP += p;
  }
  const buckets: CalibrationBucket[] = [];
  counts.forEach((c, i) => {
    if (c.n > 0) buckets.push({ lo: CALIBRATION_BUCKETS[i].lo, hi: CALIBRATION_BUCKETS[i].hi, n: c.n, hitRate: c.hits / c.n, meanP: c.sumP / c.n });
  });
  return { brier: n ? sq / n : null, n, buckets };
}
