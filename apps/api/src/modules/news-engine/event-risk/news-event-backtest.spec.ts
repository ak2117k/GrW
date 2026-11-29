import {
  baselineEntries,
  buildExportSql,
  meanCi,
  parseExport,
  renderReport,
  runBacktest,
  wilson,
  type BacktestData,
  type Bar,
} from '../../../../scripts/news-event-backtest';

const ist = (s: string) => new Date(`${s}:00+05:30`);
const MIN15 = 15 * 60_000;

/** One NSE session of 25 bars from 09:15 IST, closes from `closes` (padded flat), ±2 pt range. */
function session(u: string, ymd: string, closes: number[]): Bar[] {
  const start = ist(`${ymd}T09:15`).getTime();
  const out: Bar[] = [];
  let prev = closes[0];
  for (let i = 0; i < 25; i++) {
    const c = closes[Math.min(i, closes.length - 1)];
    out.push({ u, t: start + i * MIN15, o: prev, h: Math.max(prev, c) + 2, l: Math.min(prev, c) - 2, c });
    prev = c;
  }
  return out;
}

const fixture = (): BacktestData => ({
  generatedAt: ist('2026-11-29T20:00'),
  since: '2026-11-01',
  events: [
    // Fri 13 Nov 2026 India CPI 16:00 IST → window Thu 12 Nov 00:00 → Fri 13 Nov 16:00 (NSE).
    { id: 'cpi', kind: 'india_cpi', scope: 'market', key: 'IN', title: 'India CPI', startsAt: ist('2026-11-13T16:00'), allDay: false, impact: 'high' },
  ],
  signals: [
    { id: 's1', decision: 'PAPER', mode: 'live', underlying: 'NIFTY', at: ist('2026-11-12T10:00'), pnl: -500, closed: true },
    { id: 's2', decision: 'PAPER', mode: 'live', underlying: 'NIFTY', at: ist('2026-11-11T10:00'), pnl: 300, closed: true },
    { id: 's3', decision: 'PAPER', mode: 'live', underlying: 'COPPER', at: ist('2026-11-12T10:00'), pnl: 100, closed: true },
    { id: 's4', decision: 'TAKE', mode: 'live', underlying: 'BANKNIFTY', at: ist('2026-11-13T11:00'), pnl: null, closed: false },
  ],
  desk: [{ id: 'd1', underlying: 'SENSEX', at: ist('2026-11-12T12:00'), status: 'REFUSED', pnl: null, closed: false }],
  paper: [{ id: 't1', strategy: 'ENGINE_ENTRY', underlying: 'NIFTY', at: ist('2026-11-10T10:00'), pnl: 50, closed: true }],
  bars: [
    // 10 Nov warm-up (flat), 11 Nov breakout up at bar 6 then rally, 12 Nov breakout up then collapse (stop).
    ...session('NIFTY', '2026-11-09', [100]),
    ...session('NIFTY', '2026-11-10', [100]),
    ...session('NIFTY', '2026-11-11', [100, 100, 100, 100, 100, 100, 120, 125, 130]),
    ...session('NIFTY', '2026-11-12', [130, 130, 130, 130, 130, 130, 150, 100]),
  ],
});

describe('news-event backtest', () => {
  it('wilson and mean CI behave on known inputs', () => {
    const w = wilson(5, 10);
    expect(w.lo).toBeCloseTo(0.237, 2);
    expect(w.hi).toBeCloseTo(0.763, 2);
    expect(wilson(0, 0)).toEqual({ lo: null, hi: null });
    const m = meanCi([1, 2, 3, 4, 5]);
    expect(m.mean).toBe(3);
    expect(m.lo!).toBeLessThan(3);
    expect(m.hi!).toBeGreaterThan(3);
    expect(meanCi([7]).lo).toBeNull();
  });

  it('mechanical baseline: first 15m close beyond the prior 4 bars, stop 1 ATR, exit at session end', () => {
    const d = fixture();
    const es = baselineEntries(d.bars, d.events);
    const byDay = es.map((e) => [new Date(e.at + 330 * 60_000).toISOString().slice(0, 10), e.dir, e.inside]);
    expect(byDay).toEqual([
      ['2026-11-11', 1, false],
      ['2026-11-12', 1, true],
    ]);
    expect(es[0].r).toBeGreaterThan(0); // rally held to the close
    expect(es[1].r).toBe(-1); // collapse → stopped
  });

  it('classifies app entries inside / outside, drops unaffected underlyings, keeps open trades out of P&L', () => {
    const res = runBacktest(fixture());
    const paper = res.groups.find((g) => g.name.startsWith('Signal PAPER'))!;
    expect(paper.inside.n).toBe(1);
    expect(paper.inside.mean).toBe(-500);
    expect(paper.outside.n).toBe(1);
    expect(paper.outside.mean).toBe(300);
    expect(paper.excludedUnaffected).toBe(1);
    const take = res.groups.find((g) => g.name.startsWith('Signal TAKE'))!;
    expect(take.inside.n).toBe(0);
    expect(take.noOutcome).toBe(1);
    const desk = res.groups.find((g) => g.name.startsWith('Desk OPEN'))!;
    expect(desk.entriesInside).toBe(1);
    expect(desk.inside.n).toBe(0);
    expect(res.events[0]).toMatchObject({ id: 'cpi', appInside: 3, baselineInside: 1 });
  });

  it('report states n, mean, win rate and CI, and says when the sample is too small', () => {
    const md = renderReport(runBacktest(fixture()));
    expect(md).toMatch(/# News event-risk backtest/);
    expect(md).toMatch(/\| Group \| Window \| n \| Mean \| 95% CI \| Win rate \(95% CI\) \|/);
    expect(md).toMatch(/Mechanical baseline/);
    expect(md).toMatch(/too few/i);
    expect(md).toMatch(/1 trading day before/);
  });

  it('export SQL only reads, and refuses a bad --since', () => {
    const sql = buildExportSql('2026-09-01');
    expect(sql).toMatch(/^\s*(--[^\n]*\n\s*)*(WITH|SELECT)/i);
    expect(sql).not.toMatch(/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE|DROP\s|ALTER\s|CREATE\s)/i);
    expect(() => buildExportSql("2026-09-01'; drop table x; --")).toThrow();
  });

  it('parseExport turns the psql JSON into dates and numbers', () => {
    const d = parseExport(
      JSON.stringify({
        generatedAt: '2026-11-29T14:00:00Z',
        since: '2026-09-01',
        events: [{ id: 'e', kind: 'fomc', scope: 'market', key: 'US', title: 'FOMC', startsAt: '2026-10-28T18:00:00+00:00', allDay: false, impact: 'high' }],
        signals: [{ id: 's', decision: 'TAKE', mode: 'live', underlying: 'GOLD', at: '2026-10-28T08:00:00Z', pnl: '12.5', closed: true }],
        desk: null,
        paper: [],
        bars: [['NIFTY', 1793000000000, 1, 2, 0.5, 1.5]],
      }),
    );
    expect(d.events[0].startsAt).toEqual(new Date('2026-10-28T18:00:00Z'));
    expect(d.signals[0]).toMatchObject({ pnl: 12.5, at: new Date('2026-10-28T08:00:00Z') });
    expect(d.desk).toEqual([]);
    expect(d.bars[0]).toEqual({ u: 'NIFTY', t: 1793000000000, o: 1, h: 2, l: 0.5, c: 1.5 });
  });
});
