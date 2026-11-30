import { istTs, pathBars } from '../../reentry-watch/domain/reentry-fixtures';
import { noise15, noiseSessionOf } from '../../reentry-watch/domain/reentry-rules';
import { gateDirectionOf, gradeBlock } from './grade';

const DAY = '2026-11-05';
/** A flat prior session (N15 history), then the block day: flat to 11:00 at 24,000, then a steady rise to 24,400. */
const bars = () => [
  ...pathBars('2026-11-04', [['09:15', 24000], ['15:30', 24000]], 20),
  ...pathBars(DAY, [['09:15', 24000], ['11:00', 24000], ['15:30', 24400]], 20),
];
const closeAt = (hhmm: string) => bars().find((b) => b.ts === istTs(DAY, hhmm))!.close;
const at = new Date(istTs(DAY, '11:00'));
const night = new Date(istTs(DAY, '23:58'));
const r2 = (n: number) => Math.round(n * 100) / 100;

describe('gradeBlock (gate block grades, M0 F7)', () => {
  it('computes move_60m_n15 and move_close_n15 from 15m bars, sign positive when the blocked direction would have gained', () => {
    const n = noise15(bars(), at, noiseSessionOf('NSE'))!.n;
    expect(n).toBeGreaterThan(0);
    const g = gradeBlock({ at, refPrice: 24000, direction: 'LONG' }, bars(), 'NSE', night);
    expect(g.status).toBe('graded');
    if (g.status !== 'graded') return;
    expect(g.n15).toBe(n);
    // +60 min: the 11:45–12:00 bucket's close (its last minute 11:59); the close: the analysis session's last bucket
    // 15:00–15:15 (NSE analysis window ends 15:15 — the closing-auction bars are not read).
    expect(g.move60mN15).toBe(r2((closeAt('11:59') - 24000) / n));
    expect(g.moveCloseN15).toBe(r2((closeAt('15:14') - 24000) / n));
    expect(g.move60mN15!).toBeGreaterThan(0);
    expect(g.moveCloseN15!).toBeGreaterThan(g.move60mN15!);

    const s = gradeBlock({ at, refPrice: 24000, direction: 'SHORT' }, bars(), 'NSE', night);
    expect(s.status).toBe('graded');
    if (s.status !== 'graded') return;
    expect(s.move60mN15!).toBeCloseTo(-g.move60mN15!, 1);
    expect(s.moveCloseN15!).toBeCloseTo(-g.moveCloseN15!, 1);
  });

  it('a block late in the session: +60 min is capped at the session close', () => {
    const late = new Date(istTs(DAY, '14:50'));
    const g = gradeBlock({ at: late, refPrice: 24300, direction: 'LONG' }, bars(), 'NSE', night);
    expect(g.status).toBe('graded');
    if (g.status !== 'graded') return;
    expect(g.move60mN15).toBe(g.moveCloseN15);
  });

  it('pending until the analysis session of the block day is over; no N15 ⇒ no-data', () => {
    expect(gradeBlock({ at, refPrice: 24000, direction: 'LONG' }, bars(), 'NSE', new Date(istTs(DAY, '15:00'))).status).toBe('pending');
    expect(gradeBlock({ at: new Date(istTs(DAY, '22:00')), refPrice: 24000, direction: 'LONG' }, bars(), 'MCX', new Date(istTs(DAY, '23:50'))).status).toBe('pending');
    expect(gradeBlock({ at, refPrice: 24000, direction: 'LONG' }, [], 'NSE', night).status).toBe('no-data');
    expect(gradeBlock({ at, refPrice: 0, direction: 'LONG' }, bars(), 'NSE', night).status).toBe('no-data');
  });

  it('a block after the analysis window (NSE 15:15–15:30) has no 15m bar after it ⇒ no-data (stays ungraded), not nulls', () => {
    const g = gradeBlock({ at: new Date(istTs(DAY, '15:20')), refPrice: 24380, direction: 'LONG' }, bars(), 'NSE', night);
    expect(g.status).toBe('no-data');
  });

  it('BULLISH blocks are LONG, BEARISH are SHORT', () => {
    expect(gateDirectionOf('BULLISH')).toBe('LONG');
    expect(gateDirectionOf('BEARISH')).toBe('SHORT');
  });
});
