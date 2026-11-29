import type { NewsKindStatusRow, NewsViewGradeRow } from '../domain/news-engine.types';
import {
  AWAITING_OWNER_OK,
  bucketsCalibrated,
  decidePromotion,
  kindRecord,
  meetsLiveBar,
  meetsPaperBar,
  PromotionService,
} from './promotion';

let seq = 0;
const grade = (p: number, hit: boolean | null, o: Partial<NewsViewGradeRow> = {}): NewsViewGradeRow => ({
  id: `g${++seq}`,
  viewId: `v${seq}`,
  underlying: 'BANKNIFTY',
  kind: 'rates',
  direction: 'UP',
  probability: p,
  gradedAt: new Date(Date.UTC(2026, 11, 1) + seq * 60_000),
  horizonEnd: new Date(Date.UTC(2026, 11, 1)),
  directionHit: hit,
  moveAtr: hit ? 0.8 : -0.8,
  inBand: hit === null,
  tradePnl: null,
  paperTradeId: null,
  backfilled: false,
  ...o,
});
/** n grades at probability p, `hits` of them right. */
const batch = (n: number, p: number, hits: number, o: Partial<NewsViewGradeRow> = {}) =>
  Array.from({ length: n }, (_, i) => grade(p, i < hits, o));

const status = (o: Partial<NewsKindStatusRow> = {}): NewsKindStatusRow => ({
  kind: 'rates',
  state: 'context',
  since: new Date(0),
  graded: 0,
  brier: null,
  buckets: [],
  paperPnl: 0,
  ownerOkAt: null,
  note: null,
  stored: false,
  ...o,
});

// 0.65-probability calls right 13/20 and 0.75 calls right 8/10 (≈ calibrated): Brier ≈ 0.21.
const calibrated30 = (pnl: number | null) => [...batch(20, 0.65, 13), ...batch(10, 0.75, 8)].map((g) => ({ ...g, tradePnl: pnl }));

describe('promotion bars', () => {
  it('context → paper needs ≥ 10 live-made grades with Brier < 0.25', () => {
    expect(meetsPaperBar(kindRecord(batch(9, 0.7, 9)))).toBe(false); // 9 graded
    expect(meetsPaperBar(kindRecord(batch(10, 0.7, 8)))).toBe(true); // Brier 0.13
    expect(meetsPaperBar(kindRecord(batch(10, 0.6, 5)))).toBe(false); // Brier 0.26
  });

  it('backfilled grades never count', () => {
    const r = kindRecord([...batch(5, 0.7, 5), ...batch(20, 0.7, 20, { backfilled: true })]);
    expect(r.n).toBe(5);
    expect(meetsPaperBar(r)).toBe(false);
  });

  it('rolling window is the newest 30', () => {
    const r = kindRecord([...batch(30, 0.7, 30), ...batch(30, 0.7, 0)]);
    expect(r.n).toBe(30);
    expect(r.brier).toBeCloseTo(0.09, 10);
  });

  it('buckets: every bucket with ≥ 5 views within ±10 pts of its midpoint, and at least one such bucket', () => {
    expect(bucketsCalibrated([{ lo: 0.6, hi: 0.7, n: 20, hitRate: 0.65 }])).toBe(true);
    expect(bucketsCalibrated([{ lo: 0.6, hi: 0.7, n: 20, hitRate: 0.75 }])).toBe(true); // exactly 10 pts
    expect(bucketsCalibrated([{ lo: 0.6, hi: 0.7, n: 20, hitRate: 0.5 }])).toBe(false);
    expect(bucketsCalibrated([{ lo: 0.6, hi: 0.7, n: 20, hitRate: 0.65 }, { lo: 0.9, hi: 1, n: 4, hitRate: 0 }])).toBe(true); // n<5 ignored
    expect(bucketsCalibrated([{ lo: 0.6, hi: 0.7, n: 4, hitRate: 0.65 }])).toBe(false);
  });

  it('live bar: ≥ 30, calibrated, positive paper P&L after costs', () => {
    expect(meetsLiveBar(kindRecord(calibrated30(100)))).toBe(true);
    expect(meetsLiveBar(kindRecord(calibrated30(-1)))).toBe(false);
    expect(meetsLiveBar(kindRecord(calibrated30(null)))).toBe(false); // no paper trade graded
    expect(meetsLiveBar(kindRecord(calibrated30(100).slice(0, 29)))).toBe(false);
    // over-confident: 0.85 calls right 60 %
    expect(meetsLiveBar(kindRecord(batch(30, 0.85, 18, { tradePnl: 50 })))).toBe(false);
  });
});

describe('decidePromotion', () => {
  it('context → paper with a Telegram line', () => {
    const d = decidePromotion(status(), kindRecord(batch(10, 0.7, 8)));
    expect(d).toMatchObject({ state: 'paper', changed: true, ownerOkAt: null });
    expect(d.alert?.text).toContain('PAPER');
  });

  it('paper meeting the live bar without owner OK asks once, then stays quiet', () => {
    const since = new Date('2026-12-01T00:00:00Z');
    const r = kindRecord(calibrated30(100));
    const first = decidePromotion(status({ state: 'paper', since, stored: true }), r);
    expect(first).toMatchObject({ state: 'paper', changed: false, note: AWAITING_OWNER_OK });
    expect(first.alert?.text).toContain('approve-live');
    const again = decidePromotion(status({ state: 'paper', since, stored: true, note: AWAITING_OWNER_OK }), r);
    expect(again.alert).toBeNull();
    expect(again.state).toBe('paper');
  });

  it('paper → live only with an owner OK given after it entered paper', () => {
    const since = new Date('2026-12-01T00:00:00Z');
    const r = kindRecord(calibrated30(100));
    const stale = decidePromotion(status({ state: 'paper', since, ownerOkAt: new Date('2026-11-30T00:00:00Z'), stored: true }), r);
    expect(stale.state).toBe('paper');
    const ok = decidePromotion(status({ state: 'paper', since, ownerOkAt: new Date('2026-12-02T00:00:00Z'), stored: true }), r);
    expect(ok).toMatchObject({ state: 'live', changed: true });
  });

  it('demotion: live → paper when the rolling 30 breaks the bar (owner OK cleared); paper → context', () => {
    const live = decidePromotion(status({ state: 'live', ownerOkAt: new Date(), stored: true }), kindRecord(calibrated30(-10)));
    expect(live).toMatchObject({ state: 'paper', changed: true, ownerOkAt: null });
    expect(live.alert?.text).toContain('DEMOTED');
    const paper = decidePromotion(status({ state: 'paper', stored: true }), kindRecord(batch(30, 0.8, 12)));
    expect(paper).toMatchObject({ state: 'context', changed: true });
  });

  it('live keeps live while the bar holds', () => {
    expect(decidePromotion(status({ state: 'live', stored: true }), kindRecord(calibrated30(100)))).toMatchObject({ state: 'live', changed: false, alert: null });
  });
});

describe('PromotionService', () => {
  const now = new Date('2026-12-08T10:00:00Z');
  const make = (st: NewsKindStatusRow, grades: NewsViewGradeRow[]) => {
    let current = st;
    const repo = {
      kindStatus: jest.fn(async () => current),
      listGrades: jest.fn(async () => grades),
      upsertKindStatus: jest.fn(async (_k: string, patch: Partial<NewsKindStatusRow>) => {
        current = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), stored: true };
        return current;
      }),
    };
    const alert = jest.fn(async () => true);
    return { svc: new PromotionService(repo as never, alert), repo, alert };
  };

  it('evaluate reads live-made grades only and stores the record', async () => {
    const { svc, repo, alert } = make(status(), batch(10, 0.7, 8));
    const r = await svc.evaluate('rates', now);
    expect(repo.listGrades).toHaveBeenCalledWith({ kind: 'rates', backfilled: false, limit: 30 });
    expect(r).toMatchObject({ state: 'paper', changed: true });
    expect(repo.upsertKindStatus).toHaveBeenCalledWith('rates', expect.objectContaining({ state: 'paper', since: now, graded: 10 }), now);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('a kind with nothing graded and no row is left alone', async () => {
    const { svc, repo } = make(status(), []);
    await svc.evaluate('flows', now);
    expect(repo.upsertKindStatus).not.toHaveBeenCalled();
  });

  it('an alert failure never throws', async () => {
    const { svc, alert } = make(status(), batch(10, 0.7, 8));
    alert.mockRejectedValueOnce(new Error('telegram down'));
    await expect(svc.evaluate('rates', now)).resolves.toMatchObject({ state: 'paper' });
  });

  it('approveLive: only a paper kind; stamps owner_ok_at and promotes when the bar is met', async () => {
    const ctx = make(status({ state: 'context', stored: true }), []);
    expect(await ctx.svc.approveLive('rates', now)).toBeNull();

    const p = make(status({ state: 'paper', since: new Date('2026-12-01T00:00:00Z'), stored: true }), calibrated30(100));
    const out = await p.svc.approveLive('rates', now);
    expect(p.repo.upsertKindStatus).toHaveBeenCalledWith('rates', { ownerOkAt: now }, now);
    expect(out?.result.state).toBe('live');
    expect(out?.status.state).toBe('live');
  });
});
