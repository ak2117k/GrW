import { MARKET_HOLIDAYS } from '../../market-data/services/market-holidays.service';
import { SessionClock } from '../../market-hub/session-clock';
import { settleEndOf } from './settle';

const clock = new SessionClock({ holidays: MARKET_HOLIDAYS });
const iso = (d: Date) => d.toISOString();

describe('settleEndOf (trading calendar)', () => {
  it('SBI/RBI case: MPC Fri 4 Dec 10:00 IST → close of the next session, Mon 7 Dec 15:30 IST', () => {
    expect(iso(settleEndOf('rbi_mpc', new Date('2026-12-04T04:30:00Z'), clock))).toBe('2026-12-07T10:00:00.000Z');
    // default clock (shipped holidays) gives the same
    expect(iso(settleEndOf('rbi_mpc', new Date('2026-12-04T04:30:00Z')))).toBe('2026-12-07T10:00:00.000Z');
  });

  it('FOMC released 00:30 IST Thu → that Thursday session close', () => {
    expect(iso(settleEndOf('fomc', new Date('2026-12-09T19:00:00Z'), clock))).toBe('2026-12-10T10:00:00.000Z');
  });

  it('a day event before a holiday skips it: results Thu 24 Dec 14:00 IST → Mon 28 Dec close (25 Dec Christmas)', () => {
    expect(iso(settleEndOf('results', new Date('2026-12-24T08:30:00Z'), clock))).toBe('2026-12-28T10:00:00.000Z');
  });

  it('CPI inside the session: +2 h', () => {
    // 11:00 IST → 13:00 IST
    expect(iso(settleEndOf('india_cpi', new Date('2026-12-14T05:30:00Z'), clock))).toBe('2026-12-14T07:30:00.000Z');
  });

  it('india_cpi released 16:00 IST (after the close) → close of the next session', () => {
    expect(iso(settleEndOf('india_cpi', new Date('2026-12-14T10:30:00Z'), clock))).toBe('2026-12-15T10:00:00.000Z');
  });

  it('+2 h landing after the close → next session close; before a holiday the holiday is skipped', () => {
    // us_cpi 14:30 IST Thu 24 Dec → 16:30 is after the close → Mon 28 Dec 15:30 IST
    expect(iso(settleEndOf('us_cpi', new Date('2026-12-24T09:00:00Z'), clock))).toBe('2026-12-28T10:00:00.000Z');
    // us_nfp 19:00 IST Fri → Mon close
    expect(iso(settleEndOf('us_nfp', new Date('2026-12-04T13:30:00Z'), clock))).toBe('2026-12-07T10:00:00.000Z');
  });

  it('MCX names settle at the MCX close (23:30 IST)', () => {
    expect(iso(settleEndOf('opec', new Date('2026-12-04T10:30:00Z'), clock, 'MCX'))).toBe('2026-12-07T18:00:00.000Z');
    // eia 20:00 IST Wed, MCX still open at 22:00 → +2 h
    expect(iso(settleEndOf('eia_petroleum', new Date('2026-12-09T14:30:00Z'), clock, 'MCX'))).toBe('2026-12-09T16:30:00.000Z');
  });

  it('all-day rows (results dated by day, stamped IST midnight) settle at the close of the session AFTER the event day', () => {
    // results dated Thu 24 Dec (00:00 IST) → not Thu's own close → Mon 28 Dec close (Christmas Friday skipped)
    expect(iso(settleEndOf('results', new Date('2026-12-23T18:30:00Z'), clock, 'NSE', true))).toBe('2026-12-28T10:00:00.000Z');
    // dated Tue 1 Dec → Wed 2 Dec close
    expect(iso(settleEndOf('results', new Date('2026-11-30T18:30:00Z'), clock, 'NSE', true))).toBe('2026-12-02T10:00:00.000Z');
    // without the flag the same midnight stamp settles at that day's own close (callers without allDay keep today's behaviour)
    expect(iso(settleEndOf('results', new Date('2026-11-30T18:30:00Z'), clock))).toBe('2026-12-01T10:00:00.000Z');
  });
});
