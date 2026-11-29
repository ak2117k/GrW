import {
  BASELINE_PARAMS,
  baselineEntries,
  buildExportSql,
  coverageStartFor,
  meanCi,
  median,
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

const opt = (entryPrice: number, exitPrice: number) => ({ symbol: 'NIFTY17NOV2624000CE', exchange: 'NFO', entryPrice, exitPrice, qty: 75, side: 'LONG' as const });

const fixture = (): BacktestData => ({
  generatedAt: ist('2026-11-29T20:00'),
  since: '2026-11-01',
  events: [
    // First macro row: Fri 6 Nov 16:00 → macro coverage starts Thu 5 Nov 00:00 IST.
    { id: 'cpi0', kind: 'india_cpi', scope: 'market', key: 'IN', title: 'India CPI (Oct)', startsAt: ist('2026-11-06T16:00'), allDay: false, impact: 'high' },
    // Fri 13 Nov 16:00 IST → window Thu 12 Nov 00:00 → Fri 13 Nov 16:00 (NSE). Evening event (after 15:30).
    { id: 'cpi', kind: 'india_cpi', scope: 'market', key: 'IN', title: 'India CPI', startsAt: ist('2026-11-13T16:00'), allDay: false, impact: 'high' },
  ],
  signals: [
    { id: 's1', decision: 'PAPER', mode: 'live', underlying: 'NIFTY', at: ist('2026-11-12T10:00'), exitAt: ist('2026-11-12T12:00'), pnl: -500, closed: true, cost: opt(100, 90) },
    { id: 's2', decision: 'PAPER', mode: 'live', underlying: 'NIFTY', at: ist('2026-11-11T10:00'), exitAt: ist('2026-11-11T13:00'), pnl: 300, closed: true, cost: opt(100, 104) },
    { id: 's3', decision: 'PAPER', mode: 'live', underlying: 'COPPER', at: ist('2026-11-12T10:00'), exitAt: null, pnl: 100, closed: true, cost: null },
    { id: 's4', decision: 'TAKE', mode: 'live', underlying: 'BANKNIFTY', at: ist('2026-11-13T11:00'), exitAt: null, pnl: null, closed: false, cost: null },
    { id: 's5', decision: 'PAPER', mode: 'live', underlying: 'NIFTY', at: ist('2026-11-03T10:00'), exitAt: ist('2026-11-03T11:00'), pnl: 900, closed: true, cost: null },
  ],
  desk: [{ id: 'd1', underlying: 'SENSEX', at: ist('2026-11-12T12:00'), exitAt: null, status: 'REFUSED', pnl: null, closed: false, cost: null }],
  paper: [{ id: 't1', strategy: 'ENGINE_ENTRY', underlying: 'NIFTY', at: ist('2026-11-10T10:00'), exitAt: ist('2026-11-10T11:00'), pnl: 50, closed: true, cost: null }],
  bars: [
    // 9–10 Nov warm-up (flat), 11 Nov breakout up at bar 6 then rally, 12 Nov breakout up then collapse (stop).
    ...session('NIFTY', '2026-11-09', [100]),
    ...session('NIFTY', '2026-11-10', [100]),
    ...session('NIFTY', '2026-11-11', [100, 100, 100, 100, 100, 100, 120, 125, 130]),
    ...session('NIFTY', '2026-11-12', [130, 130, 130, 130, 130, 130, 150, 100]),
  ],
});

describe('news-event backtest', () => {
  it('wilson, mean CI and a proper median', () => {
    const w = wilson(5, 10);
    expect(w.lo).toBeCloseTo(0.237, 2);
    expect(w.hi).toBeCloseTo(0.763, 2);
    expect(wilson(0, 0)).toEqual({ lo: null, hi: null });
    const m = meanCi([1, 2, 3, 4, 5]);
    expect(m.mean).toBe(3);
    expect(m.lo!).toBeLessThan(3);
    expect(meanCi([7]).lo).toBeNull();
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([])).toBeNull();
  });

  it('baseline parameters are frozen and the mechanical entries follow them (first breakout, 1 ATR stop, session end)', () => {
    expect(BASELINE_PARAMS).toEqual({ lookbackBars: 4, atrBars: 56, minSessionBars: 20, skipLastBars: 2, stopAtr: 1 });
    expect(Object.isFrozen(BASELINE_PARAMS)).toBe(true);
    const d = fixture();
    const es = baselineEntries(d.bars, d.events);
    expect(es.map((e) => [new Date(e.at + 330 * 60_000).toISOString().slice(0, 10), e.dir, e.inside, e.ex])).toEqual([
      ['2026-11-11', 1, false, 'NSE'],
      ['2026-11-12', 1, true, 'NSE'],
    ]);
    expect(es[0].r).toBeGreaterThan(0);
    expect(es[1].r).toBe(-1);
    expect(es[1].exitAt).toBe(ist('2026-11-12T11:00').getTime() + MIN15); // stopped on the bar after the breakout
  });

  it('coverage starts at the first stored row of each relevant event family (window start)', () => {
    const d = fixture();
    expect(coverageStartFor('NIFTY', d.events)).toBe(ist('2026-11-05T00:00').getTime());
    expect(coverageStartFor('COPPER', d.events)).toBeNull();
  });

  it('classifies app entries, drops unaffected underlyings and entries before calendar coverage', () => {
    const res = runBacktest(fixture());
    const paper = res.groups.find((g) => g.name.startsWith('Signal PAPER'))!;
    expect(paper.main.inside.n).toBe(1);
    expect(paper.main.inside.mean).toBe(-500);
    expect(paper.main.outside.n).toBe(1);
    expect(paper.main.outside.mean).toBe(300);
    expect(paper.excludedUnaffected).toBe(1);
    expect(paper.excludedBeforeCoverage).toBe(1);
    const take = res.groups.find((g) => g.name.startsWith('Signal TAKE'))!;
    expect(take.main.inside.n).toBe(0);
    expect(take.noOutcome).toBe(1);
    expect(res.events.find((e) => e.id === 'cpi')).toMatchObject({ appInside: 3, baselineInside: 1 });
  });

  it('net of costs uses the app fee model (options round trip), stratifies by underlying, splits exposure and timing', () => {
    const paper = runBacktest(fixture()).groups.find((g) => g.name.startsWith('Signal PAPER'))!;
    expect(paper.net!.inside.n).toBe(1);
    expect(paper.net!.inside.mean!).toBeCloseTo(-560.08, 1);
    expect(paper.netInsideBelowZero).toBe(false); // n = 1: no CI
    expect(paper.strata).toEqual([expect.objectContaining({ u: 'NIFTY', nIn: 1, nOut: 1, diff: -800 })]);
    expect(paper.stratified.diff).toBe(-800);
    expect(paper.exposure.notHeld.inside.n).toBe(1);
    expect(paper.exposure.held.inside.n).toBe(0);
    expect(paper.timing.evening.inside.n).toBe(1);
    expect(paper.timing.nseHours.inside.n).toBe(0);
  });

  it('baseline is reported per exchange, with the original (pre-tuning) parameters as a sensitivity row', () => {
    const names = runBacktest(fixture()).groups.map((g) => g.name);
    expect(names.filter((n) => n.startsWith('Baseline'))).toEqual([
      'Baseline NSE (frozen params)',
      'Baseline MCX (frozen params)',
      'Baseline NSE (original params: ATR14, no session minimum)',
      'Baseline MCX (original params: ATR14, no session minimum)',
    ]);
  });

  it('report: headline, n/mean/CI/win rate, net, strata, timing, frozen-parameter note, holiday gaps', () => {
    const md = renderReport(runBacktest(fixture()), 'no evidence either way (n small)');
    expect(md).toMatch(/^# News event-risk backtest/);
    expect(md).toMatch(/\*\*Headline:\*\* no evidence either way \(n small\)/);
    expect(md).toMatch(/\| Group \| Window \| n \| Mean \| 95% CI \| Win rate \(95% CI\) \|/);
    expect(md).toMatch(/Net of costs/);
    expect(md).toMatch(/By underlying/);
    expect(md).toMatch(/held through the event/i);
    expect(md).toMatch(/evening \/ overnight/);
    expect(md).toMatch(/changed after seeing this data/);
    expect(md).toMatch(/Holiday calendar gaps/);
    expect(md).toMatch(/too few/i);
    expect(md).toMatch(/1 trading day before/);
  });

  it('export SQL only reads, keeps MCX to 23:55 in the US-winter late close, and refuses a bad --since', () => {
    const sql = buildExportSql('2026-09-01');
    expect(sql).toMatch(/^\s*(--[^\n]*\n\s*)*(WITH|SELECT)/i);
    expect(sql).not.toMatch(/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE|DROP\s|ALTER\s|CREATE\s)/i);
    expect(sql).toMatch(/23:55/);
    expect(sql).toMatch(/'2026-11-02' AND '2027-03-12'/);
    expect(() => buildExportSql("2026-09-01'; drop table x; --")).toThrow();
  });

  it('parseExport turns the psql JSON into dates, numbers and cost inputs', () => {
    const d = parseExport(
      JSON.stringify({
        generatedAt: '2026-11-29T14:00:00Z',
        since: '2026-09-01',
        events: [{ id: 'e', kind: 'fomc', scope: 'market', key: 'US', title: 'FOMC', startsAt: '2026-10-28T18:00:00+00:00', allDay: false, impact: 'high' }],
        signals: [{ id: 's', decision: 'TAKE', mode: 'live', underlying: 'GOLD', at: '2026-10-28T08:00:00Z', exitAt: '2026-10-28T09:00:00Z', pnl: '12.5', closed: true, symbol: 'GOLD04DEC26FUT', exchange: 'MCX', entryPrice: 1, exitPrice: 2, qty: -1 }],
        desk: null,
        paper: [],
        bars: [['NIFTY', 1793000000000, 1, 2, 0.5, 1.5]],
      }),
    );
    expect(d.events[0].startsAt).toEqual(new Date('2026-10-28T18:00:00Z'));
    expect(d.signals[0]).toMatchObject({ pnl: 12.5, at: new Date('2026-10-28T08:00:00Z'), exitAt: new Date('2026-10-28T09:00:00Z') });
    expect(d.signals[0].cost).toEqual({ symbol: 'GOLD04DEC26FUT', exchange: 'MCX', entryPrice: 1, exitPrice: 2, qty: 1, side: 'SHORT' });
    expect(d.desk).toEqual([]);
    expect(d.bars[0]).toEqual({ u: 'NIFTY', t: 1793000000000, o: 1, h: 2, l: 0.5, c: 1.5 });
  });
});

describe('news-event backtest review round 2', () => {
  const eiaData = (): BacktestData => ({
    generatedAt: ist('2026-11-29T20:00'),
    since: '2026-11-01',
    // Wed 11 Nov 21:00 IST → MCX window Tue 10 Nov 00:00 (MCX trades on the NSE holiday) → Wed 11 Nov 21:00.
    events: [{ id: 'eia', kind: 'eia_petroleum', scope: 'commodity', key: 'CRUDEOIL', title: 'EIA', startsAt: ist('2026-11-11T21:00'), allDay: false, impact: 'high' }],
    signals: [],
    desk: [],
    paper: [],
    bars: [
      ...session('CRUDEOIL', '2026-11-09', [100]),
      ...session('CRUDEOIL', '2026-11-10', [100]),
      ...session('CRUDEOIL', '2026-11-11', [100, 100, 100, 100, 100, 100, 120, 125, 130]),
      ...session('CRUDEOIL', '2026-11-12', [130, 130, 130, 130, 130, 130, 150, 100]),
    ],
  });

  it('has an EIA-only cut (inside EIA windows vs energy outside) and counts full-stop losses', () => {
    const g = runBacktest(eiaData()).groups.find((x) => x.name === 'Baseline MCX (frozen params)')!;
    expect(g.eia.inside.n).toBe(1);
    expect(g.eia.inside.mean!).toBeGreaterThan(0);
    expect(g.eia.outside.n).toBe(1);
    expect(g.eia.outside.minusOne).toBe(1);
    expect(g.main.inside.minusOne).toBe(0);
  });

  it('reports the share of each underlying’s sessions that touch an event window', () => {
    const cov = runBacktest(eiaData()).barsUnderlyings.find((b) => b.u === 'CRUDEOIL')!;
    expect(cov).toMatchObject({ sessions: 3, sessionsInside: 2 }); // 9 Nov is before EIA coverage (10 Nov 00:00)
    const md = renderReport(runBacktest(eiaData()));
    expect(md).toMatch(/EIA-only/);
    expect(md).toMatch(/Sessions touching a window/);
  });
});
