import { makeSentinelClock } from '../../trade-sentinel/overnight/overnight-calendar';
import type { NewsKindStatusRow, NewsViewGradeRow } from '../domain/news-engine.types';
import {
  awaitingSince,
  bucketsCalibrated,
  decidePromotion,
  kindRecord,
  meetsLiveBar,
  meetsPaperBar,
  PromotionService,
  tradingDaysBetween,
} from './promotion';

const NOW = new Date('2026-12-08T10:00:00Z');
let seq = 0;
const grade = (p: number, hit: boolean | null, o: Partial<NewsViewGradeRow> = {}): NewsViewGradeRow => ({
  id: `g${++seq}`,
  viewId: `v${seq}`,
  underlying: 'BANKNIFTY',
  kind: 'rates',
  direction: 'UP',
  probability: p,
  gradedAt: new Date(NOW.getTime() - seq * 1000),
  horizonEnd: new Date(NOW.getTime() - 86_400_000),
  directionHit: hit,
  moveAtr: hit ? 0.8 : -0.8,
  inBand: hit === null,
  tradePnl: null,
  paperTradeId: null,
  backfilled: false,
  ...o,
});
/** n views at probability p, `hits` of them right. */
const batch = (n: number, p: number, hits: number, o: Partial<NewsViewGradeRow> = {}) => Array.from({ length: n }, (_, i) => grade(p, i < hits, o));
/** Every grade carries one closed trade with this P&L. */
const withTrades = (gs: NewsViewGradeRow[], pnl: number | null, open = false): NewsViewGradeRow[] =>
  gs.map((g, i) => ({ ...g, paperTradeId: `tr${g.id}-${i}`, tradePnl: open ? null : pnl }));

const status = (o: Partial<NewsKindStatusRow> = {}): NewsKindStatusRow => ({
  kind: 'rates',
  state: 'context',
  since: new Date('2026-11-01T00:00:00Z'),
  graded: 0,
  brier: null,
  buckets: [],
  paperPnl: 0,
  ownerOkAt: null,
  note: null,
  stored: false,
  ...o,
});

// 0.65 calls right 13/20 and 0.75 calls right 8/10 (calibrated): Brier ≈ 0.21.
const calibrated30 = () => [...batch(20, 0.65, 13), ...batch(10, 0.75, 8)];

describe('promotion bars', () => {
  it('context → paper needs ≥ 10 live-made views with Brier < 0.25', () => {
    expect(meetsPaperBar(kindRecord(batch(9, 0.7, 9)))).toBe(false);
    expect(meetsPaperBar(kindRecord(batch(10, 0.7, 8)))).toBe(true);
    expect(meetsPaperBar(kindRecord(batch(10, 0.6, 5)))).toBe(false);
  });

  it('backfilled grades never count', () => {
    const r = kindRecord([...batch(5, 0.7, 5), ...batch(20, 0.7, 20, { backfilled: true })]);
    expect(r.n).toBe(5);
    expect(meetsPaperBar(r)).toBe(false);
  });

  it('I6: one outcome per view — three underlyings of one view count once (primary = largest |p − 0.5|)', () => {
    const multi = Array.from({ length: 10 }, (_, v) => [
      grade(0.6, false, { viewId: `m${v}`, underlying: 'NIFTY' }),
      grade(0.9, true, { viewId: `m${v}`, underlying: 'BANKNIFTY' }),
      grade(0.55, false, { viewId: `m${v}`, underlying: 'FINNIFTY' }),
    ]).flat();
    const r = kindRecord(multi);
    expect(r.n).toBe(10);
    expect(r.brier).toBeCloseTo(0.01, 10);
  });

  it('rolling window is the newest 30 views', () => {
    const r = kindRecord([...batch(30, 0.7, 30), ...batch(30, 0.7, 0)]);
    expect(r.n).toBe(30);
    expect(r.brier).toBeCloseTo(0.09, 10);
  });

  it('M4: buckets are judged against their mean stated probability', () => {
    expect(bucketsCalibrated([{ lo: 0.6, hi: 0.7, n: 20, hitRate: 0.6, meanP: 0.61 }])).toBe(true);
    expect(bucketsCalibrated([{ lo: 0.6, hi: 0.7, n: 20, hitRate: 0.75, meanP: 0.61 }])).toBe(false); // 14 pts off
    expect(bucketsCalibrated([{ lo: 0.6, hi: 0.7, n: 20, hitRate: 0.5 }])).toBe(false); // midpoint fallback
    expect(bucketsCalibrated([{ lo: 0.6, hi: 0.7, n: 20, hitRate: 0.65, meanP: 0.65 }, { lo: 0.9, hi: 1, n: 4, hitRate: 0, meanP: 0.92 }])).toBe(true);
    expect(bucketsCalibrated([{ lo: 0.6, hi: 0.7, n: 4, hitRate: 0.65, meanP: 0.65 }])).toBe(false);
  });

  it('I3: live bar needs ≥ 5 closed trades, none open, positive P&L after costs', () => {
    const base = calibrated30();
    expect(meetsLiveBar(kindRecord(withTrades(base.slice(0, 5), 100).concat(base.slice(5))))).toBe(true);
    expect(meetsLiveBar(kindRecord(withTrades(base.slice(0, 4), 100).concat(base.slice(4))))).toBe(false); // 4 trades
    expect(meetsLiveBar(kindRecord([...withTrades(base.slice(0, 5), 100), ...withTrades(base.slice(5, 6), null, true), ...base.slice(6)]))).toBe(false); // one open
    expect(meetsLiveBar(kindRecord(withTrades(base.slice(0, 5), -1).concat(base.slice(5))))).toBe(false);
    expect(meetsLiveBar(kindRecord(withTrades(base.slice(0, 29), 100)))).toBe(false); // 29 views
    // a grade carrying three comma-joined trade ids counts three trades
    const three = kindRecord([{ ...base[0], paperTradeId: 'a,b,c', tradePnl: 300 }, { ...base[1], paperTradeId: 'd,e', tradePnl: 200 }, ...base.slice(2)]);
    expect(three.closedTrades).toBe(5);
    expect(meetsLiveBar(three)).toBe(true);
  });
});

describe('decidePromotion', () => {
  const ready = () => kindRecord(withTrades(calibrated30(), 100));

  it('context → paper with a Telegram line whose key names the transition', () => {
    const d = decidePromotion(status(), kindRecord(batch(10, 0.7, 8)), NOW);
    expect(d).toMatchObject({ state: 'paper', changed: true, clearOwnerOk: false });
    expect(d.alert?.key).toBe(`news-engine:kind:rates:context->paper:${NOW.getTime()}`);
  });

  it('paper meeting the live bar asks the owner; the awaiting note is only written if Telegram accepted (ask.noteIfSent)', () => {
    const d = decidePromotion(status({ state: 'paper', stored: true }), ready(), NOW);
    expect(d.state).toBe('paper');
    expect(d.note).toBeNull();
    expect(d.ask?.text).toContain('approve-live');
    expect(awaitingSince(d.ask?.noteIfSent ?? null)).toEqual(NOW);
    const again = decidePromotion(status({ state: 'paper', stored: true, note: d.ask!.noteIfSent }), ready(), NOW);
    expect(again.ask).toBeNull();
  });

  it('M2: an owner OK counts only if given after the awaiting note', () => {
    const asked = new Date('2026-12-05T00:00:00Z');
    const note = `awaiting owner OK since ${asked.toISOString()}`;
    const early = decidePromotion(status({ state: 'paper', stored: true, note, ownerOkAt: new Date('2026-12-04T00:00:00Z') }), ready(), NOW);
    expect(early.state).toBe('paper');
    const ok = decidePromotion(
      status({ state: 'paper', stored: true, note: `${note}; OK by u1 at 2026-12-06T00:00:00.000Z`, ownerOkAt: new Date('2026-12-06T00:00:00Z') }),
      ready(),
      NOW,
    );
    expect(ok).toMatchObject({ state: 'live', changed: true, clearOwnerOk: false });
    expect(ok.note).toContain('by u1');
  });

  it('demotion: live → paper clears the OK; paper → context', () => {
    const live = decidePromotion(status({ state: 'live', ownerOkAt: NOW, stored: true }), kindRecord(withTrades(calibrated30(), -10)), NOW);
    expect(live).toMatchObject({ state: 'paper', changed: true, clearOwnerOk: true });
    expect(live.alert?.text).toContain('DEMOTED');
    const paper = decidePromotion(status({ state: 'paper', stored: true }), kindRecord(batch(30, 0.8, 12)), NOW);
    expect(paper).toMatchObject({ state: 'context', changed: true, clearOwnerOk: true });
  });

  it('M6: stale (no grade for 15 trading days) demotes one step', () => {
    expect(decidePromotion(status({ state: 'live', stored: true }), ready(), NOW, true)).toMatchObject({ state: 'paper', changed: true });
    expect(decidePromotion(status({ state: 'paper', stored: true }), ready(), NOW, true)).toMatchObject({ state: 'context', changed: true });
  });

  it('live keeps live while the bar holds', () => {
    expect(decidePromotion(status({ state: 'live', stored: true }), ready(), NOW)).toMatchObject({ state: 'live', changed: false, alert: null });
  });
});

describe('tradingDaysBetween', () => {
  it('counts NSE trading days after from, through to', () => {
    const clock = makeSentinelClock('');
    // Fri 4 Dec → Tue 8 Dec: Mon, Tue
    expect(tradingDaysBetween(clock, new Date('2026-12-04T06:00:00Z'), new Date('2026-12-08T06:00:00Z'))).toBe(2);
    // Thu 24 Dec → Mon 28 Dec: Christmas Friday skipped → Mon only
    expect(tradingDaysBetween(clock, new Date('2026-12-24T06:00:00Z'), new Date('2026-12-28T06:00:00Z'))).toBe(1);
  });
});

describe('PromotionService', () => {
  /** In-memory news_kind_status with the repository's compare-and-set semantics. */
  const make = (st: NewsKindStatusRow, grades: NewsViewGradeRow[], alertOk = true) => {
    let current = st;
    const same = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);
    const hooks: { beforeCas?: () => void } = {};
    const repo = {
      kindStatus: jest.fn(async () => ({ ...current })),
      listGrades: jest.fn(async () => grades),
      upsertKindStatus: jest.fn(async (_k: string, patch: Partial<NewsKindStatusRow>) => {
        current = { ...current, ...patch, stored: true };
        return current;
      }),
      casKindStatus: jest.fn(async (_k: string, exp: NewsKindStatusRow, patch: Partial<NewsKindStatusRow>) => {
        const h = hooks.beforeCas;
        hooks.beforeCas = undefined;
        h?.();
        const match = exp.stored ? current.stored && current.state === exp.state && same(current.ownerOkAt, exp.ownerOkAt) && current.note === exp.note : !current.stored;
        if (!match) return null;
        current = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), stored: true };
        return { ...current };
      }),
    };
    const alert = jest.fn(async () => alertOk);
    return { svc: new PromotionService(repo as never, alert, makeSentinelClock('')), repo, alert, get: () => current, hooks };
  };

  it('evaluate reads live-made grades only and stores the record', async () => {
    const { svc, repo, alert } = make(status(), batch(10, 0.7, 8, { gradedAt: NOW }));
    const r = await svc.evaluate('rates', NOW);
    expect(repo.listGrades).toHaveBeenCalledWith({ kind: 'rates', backfilled: false, limit: 300 });
    expect(r).toMatchObject({ state: 'paper', changed: true });
    expect(repo.casKindStatus).toHaveBeenCalledWith('rates', expect.anything(), expect.objectContaining({ state: 'paper', since: NOW, graded: 10 }), NOW);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('a kind with nothing graded and no row is left alone', async () => {
    const { svc, repo } = make(status(), []);
    await svc.evaluate('flows', NOW);
    expect(repo.casKindStatus).not.toHaveBeenCalled();
  });

  it('I7: the awaiting note is written only when Telegram accepted the question', async () => {
    const g = withTrades(calibrated30(), 100).map((x) => ({ ...x, gradedAt: NOW }));
    const failed = make(status({ state: 'paper', stored: true, since: new Date('2026-12-01T00:00:00Z') }), g, false);
    await failed.svc.evaluate('rates', NOW);
    expect(failed.alert).toHaveBeenCalledTimes(1);
    expect(failed.get().note).toBeNull();

    const sent = make(status({ state: 'paper', stored: true, since: new Date('2026-12-01T00:00:00Z') }), g, true);
    await sent.svc.evaluate('rates', NOW);
    expect(awaitingSince(sent.get().note)).toEqual(NOW);
  });

  it('I1: approveLive landing between evaluate’s read and write is not overwritten (CAS retry keeps the OK)', async () => {
    const asked = new Date('2026-12-05T00:00:00Z');
    const g = withTrades(calibrated30(), 100).map((x) => ({ ...x, gradedAt: NOW }));
    const h = make(status({ state: 'paper', stored: true, since: new Date('2026-12-01T00:00:00Z'), note: `awaiting owner OK since ${asked.toISOString()}` }), g);
    // the owner's approval commits right before evaluate's first write
    h.hooks.beforeCas = () => {
      const c = h.get();
      Object.assign(c, { ownerOkAt: new Date('2026-12-06T00:00:00Z'), note: `${c.note}; OK by u1 at 2026-12-06T00:00:00.000Z` });
    };
    const r = await h.svc.evaluate('rates', NOW);
    expect(h.repo.casKindStatus).toHaveBeenCalledTimes(2); // lost once, re-read, re-decided
    expect(r.state).toBe('live');
    expect(h.get().ownerOkAt).toEqual(new Date('2026-12-06T00:00:00Z'));
  });

  it('evaluate never writes ownerOkAt unless clearing it on demotion', async () => {
    const h = make(status({ state: 'paper', stored: true, ownerOkAt: new Date('2026-12-06T00:00:00Z') }), batch(12, 0.7, 9, { gradedAt: NOW }));
    await h.svc.evaluate('rates', NOW);
    const patch = h.repo.casKindStatus.mock.calls[0][2] as Partial<NewsKindStatusRow>;
    expect('ownerOkAt' in patch && patch.ownerOkAt !== undefined).toBe(false);
  });

  it('M6: a paper kind with no grade for 15 trading days is demoted', async () => {
    const old = batch(12, 0.7, 9, { gradedAt: new Date('2026-11-02T10:00:00Z') });
    const h = make(status({ state: 'paper', stored: true, since: new Date('2026-11-01T00:00:00Z') }), old);
    expect((await h.svc.evaluate('rates', NOW)).state).toBe('context');
  });

  it('approveLive: only a paper kind awaiting an OK; stores who approved and promotes when the bar holds', async () => {
    expect(await make(status({ state: 'context', stored: true }), []).svc.approveLive('rates', NOW)).toBeNull();
    expect(await make(status({ state: 'paper', stored: true }), []).svc.approveLive('rates', NOW)).toBeNull(); // not asked yet

    const g = withTrades(calibrated30(), 100).map((x) => ({ ...x, gradedAt: NOW }));
    const p = make(status({ state: 'paper', since: new Date('2026-12-01T00:00:00Z'), stored: true, note: 'awaiting owner OK since 2026-12-05T00:00:00.000Z' }), g);
    const out = await p.svc.approveLive('rates', NOW, 'u1');
    expect(out?.result.state).toBe('live');
    expect(p.get().note).toContain('by u1');
    expect(p.get().ownerOkAt).toEqual(NOW);
  });
});
