import { Prisma } from '@prisma/client';
import { analysisMinuteFilter, sessionMinuteFilter } from './session-sql';

/** The SQL filters mirror exit-discipline/session-bars venueSession (default) and its 'analysis' purpose. */
describe('sessionMinuteFilter / analysisMinuteFilter', () => {
  it('the default filter (storage, coverage, charts) keeps the full NSE session [09:15, 15:30)', () => {
    const f = sessionMinuteFilter('NSE');
    expect(f.values).toEqual(['09:15', '15:30']);
    expect(f.sql).toContain("(ts AT TIME ZONE 'Asia/Kolkata')::time >= ?::time");
    expect(f.sql).toContain("(ts AT TIME ZONE 'Asia/Kolkata')::time < ?::time");
  });

  it("analysisMinuteFilter('NSE') excludes 15:15–15:29 (IST time < 15:15)", () => {
    expect(analysisMinuteFilter('NSE').values).toEqual(['09:15', '15:15']);
    expect(sessionMinuteFilter('NSE', 'ts', 'analysis').values).toEqual(['09:15', '15:15']);
    expect(analysisMinuteFilter('NSE', 'c.ts').sql).toContain("(c.ts AT TIME ZONE 'Asia/Kolkata')::time < ?::time");
  });

  it('NFO, BSE and BFO use the same analysis window', () => {
    for (const ex of ['NFO', 'bse', 'BFO']) expect(analysisMinuteFilter(ex).values).toEqual(['09:15', '15:15']);
  });

  it('MCX keeps 15:15–15:29 (09:00–23:55) for both purposes', () => {
    expect(sessionMinuteFilter('MCX').values).toEqual(['09:00', '23:55']);
    expect(analysisMinuteFilter('MCX').values).toEqual(['09:00', '23:55']);
  });

  it('an unknown venue gets no filter; a bad column throws', () => {
    expect(sessionMinuteFilter('CDS')).toBe(Prisma.empty);
    expect(analysisMinuteFilter('CDS')).toBe(Prisma.empty);
    expect(() => analysisMinuteFilter('NSE', 'ts; drop')).toThrow();
  });
});
