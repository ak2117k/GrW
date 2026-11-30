import { Prisma } from '@prisma/client';
import { analysisMinuteFilter, sessionMinuteFilter } from './session-sql';

/** The SQL filters mirror exit-discipline/session-bars venueSession (default) and the dated 'analysis' regime. */
describe('sessionMinuteFilter / analysisMinuteFilter', () => {
  it('the default filter (storage, coverage, charts) keeps the full NSE session [09:15, 15:30)', () => {
    const f = sessionMinuteFilter('NSE');
    expect(f.values).toEqual(['09:15', '15:30']);
    expect(f.sql).toContain("(ts AT TIME ZONE 'Asia/Kolkata')::time >= ?::time");
    expect(f.sql).toContain("(ts AT TIME ZONE 'Asia/Kolkata')::time < ?::time");
  });

  it("analysisMinuteFilter('NSE') excludes 15:15–15:29 only on IST days 2026-08-03..2026-12-06 (per-row date)", () => {
    const f = analysisMinuteFilter('NSE');
    // open; before 2026-08-03 → 15:30; [2026-08-03, 2026-12-07) → 15:15; from 2026-12-07 → 15:30
    expect(f.values).toEqual(['09:15', '2026-08-03', '15:30', '2026-08-03', '2026-12-07', '15:15', '2026-12-07', '15:30']);
    expect(f.sql).toContain("(ts AT TIME ZONE 'Asia/Kolkata')::date < ?::date");
    expect(f.sql).toContain("(ts AT TIME ZONE 'Asia/Kolkata')::date >= ?::date");
    expect(analysisMinuteFilter('NSE', 'c.ts').sql).toContain("(c.ts AT TIME ZONE 'Asia/Kolkata')::date");
  });

  it('NFO, BSE and BFO use the same dated analysis window', () => {
    for (const ex of ['NFO', 'bse', 'BFO']) expect(analysisMinuteFilter(ex).values).toEqual(analysisMinuteFilter('NSE').values);
  });

  it('MCX keeps 15:15–15:29 (09:00–23:55), same as its session filter', () => {
    expect(analysisMinuteFilter('MCX').values).toEqual(['09:00', '23:55']);
  });

  it('an unknown venue gets no filter; a bad column throws', () => {
    expect(sessionMinuteFilter('CDS')).toBe(Prisma.empty);
    expect(analysisMinuteFilter('CDS')).toBe(Prisma.empty);
    expect(() => analysisMinuteFilter('NSE', 'ts; drop')).toThrow();
  });
});
