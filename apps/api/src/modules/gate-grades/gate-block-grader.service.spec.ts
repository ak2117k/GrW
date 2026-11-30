import type { Bar1m } from '../entry-engine/domain/entry-decision';
import { istTs, pathBars } from '../reentry-watch/domain/reentry-fixtures';
import { noise15, noiseSessionOf } from '../reentry-watch/domain/reentry-rules';
import { GATE_BLOCK_GRADE_CRON, GateBlockGraderService } from './gate-block-grader.service';
import type { GateBlockRow } from './gate-block.repository';

const DAY = '2026-11-05';
const bars = (): Bar1m[] => [
  ...pathBars('2026-11-04', [['09:15', 24000], ['15:30', 24000]], 20),
  ...pathBars(DAY, [['09:15', 24000], ['11:00', 24000], ['15:30', 24400]], 20),
];
const closeAt = (hhmm: string) => bars().find((b) => b.ts === istTs(DAY, hhmm))!.close;
const r2 = (n: number) => Math.round(n * 100) / 100;

type Stored = GateBlockRow & { move60mN15: number | null; moveCloseN15: number | null; gradedAt: Date | null };

function make(now = new Date(istTs(DAY, '23:58'))) {
  const rows: Stored[] = [
    { id: 'g1', source: 'reentry-judge', refId: 'd1', underlying: 'NIFTY', direction: 'LONG', at: new Date(istTs(DAY, '11:00')), refPrice: 24000, move60mN15: null, moveCloseN15: null, gradedAt: null },
    { id: 'g2', source: 'reentry-judge', refId: 'd2', underlying: 'NIFTY', direction: 'SHORT', at: new Date(istTs(DAY, '11:00')), refPrice: 24000, move60mN15: null, moveCloseN15: null, gradedAt: null },
    // Another day: never read by gradeDay(DAY).
    { id: 'g3', source: 'reentry-judge', refId: 'd3', underlying: 'NIFTY', direction: 'LONG', at: new Date(istTs('2026-11-04', '11:00')), refPrice: 24000, move60mN15: null, moveCloseN15: null, gradedAt: null },
  ];
  const store = {
    ungradedBetween: jest.fn(async (from: Date, to: Date) => rows.filter((r) => r.gradedAt === null && r.at >= from && r.at < to).map((r) => ({ ...r }))),
    writeGrade: jest.fn(async (id: string, g: { move60mN15: number | null; moveCloseN15: number | null }, at: Date) => {
      const r = rows.find((x) => x.id === id && x.gradedAt === null);
      if (!r) return false;
      Object.assign(r, g, { gradedAt: at });
      return true;
    }),
  };
  const barsRepo = {
    hubBars: jest.fn(async () => [] as Bar1m[]),
    tableBars: jest.fn(async (_e: string, _t: string, from: Date, to: Date) => bars().filter((b) => b.ts >= from.getTime() && b.ts <= to.getTime())),
  };
  const lines = { nearestFuture: jest.fn(async () => null) };
  const svc = new GateBlockGraderService(store as never, barsRepo as never, lines as never, undefined, () => now);
  return { svc, rows, store, barsRepo };
}

describe('GateBlockGraderService (M0 F7)', () => {
  it('runs as the named cron gate-block-grade at 23:58 IST (after the MCX close)', () => {
    expect(GATE_BLOCK_GRADE_CRON).toBe('0 58 23 * * *');
  });

  it('gradeDay computes move_60m_n15 and move_close_n15 from 15m bars, sign positive when the blocked direction would have gained', async () => {
    const { svc, rows, barsRepo } = make();
    expect(await svc.gradeDay(DAY)).toEqual({ graded: 2 });
    expect(barsRepo.tableBars).toHaveBeenCalledWith('NSE', expect.any(String), expect.any(Date), expect.any(Date));
    const n = noise15(bars(), new Date(istTs(DAY, '11:00')), noiseSessionOf('NSE'))!.n;
    const [long, short, other] = rows;
    expect(long.move60mN15).toBe(r2((closeAt('11:59') - 24000) / n));
    expect(long.moveCloseN15).toBe(r2((closeAt('15:14') - 24000) / n));
    expect(long.move60mN15!).toBeGreaterThan(0);
    expect(short.move60mN15!).toBeLessThan(0);
    expect(short.moveCloseN15!).toBeCloseTo(-long.moveCloseN15!, 1);
    expect(long.gradedAt).toEqual(new Date(istTs(DAY, '23:58')));
    expect(other.gradedAt).toBeNull();
  });

  it('gradeDay is idempotent', async () => {
    const { svc, rows, store } = make();
    await svc.gradeDay(DAY);
    const first = rows.map((r) => ({ ...r }));
    expect(await svc.gradeDay(DAY)).toEqual({ graded: 0 });
    expect(rows).toEqual(first);
    expect(store.writeGrade).toHaveBeenCalledTimes(2);
  });

  it('before the session is over nothing is graded (rows stay for the night run)', async () => {
    const { svc, rows } = make(new Date(istTs(DAY, '14:00')));
    expect(await svc.gradeDay(DAY)).toEqual({ graded: 0 });
    expect(rows.every((r) => r.gradedAt === null)).toBe(true);
  });

  it('no price line ⇒ left ungraded, never throws', async () => {
    const { svc, rows } = make();
    rows.forEach((r) => (r.underlying = 'NOSUCH'));
    expect(await svc.gradeDay(DAY)).toEqual({ graded: 0 });
  });
});
