import type { DayBar } from '../domain/types';
import { ChartinkError } from './chartink.client';
import type { Screener } from './screener.repository';
import { type Report, ScreenerService } from './screener.service';
import { OWNER_RULE } from './trade';

const D = Array.from({ length: 28 }, (_, i) => `202606${String(i + 1).padStart(2, '0')}`);
const CLAUSE = '( {cash} ( daily close > 5 and market cap > 1000 and yearly net profit/reported profit after tax > 30 ) )';
/** 1 crore shares: the price is the market cap in crore. */
const stock = (price: number) => ({ shares: 1e7, days: D.map((d, i): DayBar => ({ d, o: price + i, h: price + i + 1, l: price + i - 1, c: price + i, avg: price + i, v: 1e6, rawV: 1e6 })) });

function setup(o: { clause?: string; now?: string; answer?: unknown } = {}) {
  const row: Screener = { id: 's', slug: 'mine', name: 'MINE', clause: o.clause ?? CLAUSE, source: 'LINK', report: null, status: 'OFF', rule: null, planClause: null, startedAt: null };
  const stocks: Record<string, ReturnType<typeof stock>> = { BOTH: stock(2000), SMALL: stock(980), OTHER: stock(1700), EXTRA: stock(1700), LATE: stock(3000), FRESH: stock(1500), NOFIG: stock(1800), UNSEEN: stock(1800) };
  const asked: string[] = [];
  const repo = {
    screener: async (id: string) => (id === 's' ? structuredClone(row) : null), screeners: async () => [row],
    upsert: async (s: { name: string; clause: string }) => { Object.assign(row, { name: s.name, clause: s.clause }); return 's'; },
    saveReport: async (_: string, report: Report) => { row.report = structuredClone(report); },
    start: async (_: string, rule: never, planClause: string) => { Object.assign(row, { status: 'RUNNING', rule, planClause }); },
    setStatus: async (_: string, status: never) => { row.status = status; },
    trades: async () => [], scans: async () => [], sample: async () => ['O1', 'O2'], market: async () => [{ day: D[0], above: 1, total: 2 }],
    series: async (names: string[]) => new Map(names.map((n) => [n, { symbol: n, ...(stocks[n] ?? stock(500)) }])),
    profits: async () => new Map(Object.entries({ BOTH: 50, SMALL: 50, FRESH: 50, LATE: 10, OTHER: 10, EXTRA: 50 }).map(([k, crore]) => [k, [{ usableFrom: '20260531', crore }, ...(k === 'LATE' ? [{ usableFrom: '20260620', crore: 60 }] : k === 'FRESH' ? [{ usableFrom: '20260620', crore: 5 }] : [])]])),
  };
  const client = {
    screener: async () => ({ slug: 'mine', name: 'MINE', clause: o.now ?? row.clause }),
    live: async () => ['ABC'],
    history: async (_: string, clause: string) => {
      asked.push(clause);
      const names = clause.includes('market cap') || clause.includes(' or ') ? ['BOTH', 'SMALL', 'LATE', 'NOFIG', 'OTHER'] : ['BOTH', 'SMALL', 'LATE', 'NOFIG', 'OTHER', 'FRESH', 'UNSEEN', 'EXTRA'];
      return { from: D[0], to: D[27], signals: names.map((symbol) => ({ day: D[1], symbol })) };
    },
  };
  const turns: string[] = [];
  const llm = { completeJson: async (_j: string, _s: string, turn: string) => { turns.push(turn); return o.answer ?? { ruleId: (row.report as Report).options[0].id, confidence: 40, why: 'w', verdict: 'v', differences: 'd', risks: 'r', suggestions: [] }; } };
  const svc = new ScreenerService(repo as never, client as never, { status: async () => ({}), noteError: async () => undefined } as never, { get: () => llm } as never);
  return { svc, row, asked, client, turns };
}

describe('the report', () => {
  it('rebuilds the list with what was known that day, and says why the two differ', async () => {
    const { svc, row } = setup();
    const d = await svc.makeReport('s');
    const r = row.report as Report;
    expect(r.signals.app!.map((x) => x.symbol).sort()).toEqual(['BOTH', 'FRESH', 'NOFIG', 'OTHER']);
    expect(r.disagree.map((x) => x.symbol)).toEqual(['OTHER', 'EXTRA']);
    expect(r.onlyChartink.map((x) => [x.symbol, x.why])).toEqual([['SMALL', expect.stringContaining('on that day the market cap is about')], ['LATE', expect.stringContaining('not out yet')]]);
    expect(r.onlyApp.map((x) => x.symbol)).toEqual(['FRESH']);
    expect(r).toMatchObject({ unknown: 1, leftOut: 1 });
    expect(d.report).toMatchObject({ outdated: false, signals: { chartink: 5, app: 4 } });
    expect(r.options.some((o) => JSON.stringify(o.rule) === JSON.stringify(OWNER_RULE))).toBe(true);
    expect(new Set(r.options.map((o) => o.id)).size).toBe(r.options.length);
  });
  it('does not pretend to check rules it cannot take apart', async () => {
    const { svc, row, asked } = setup({ clause: '( {cash} ( daily close > 5 or market cap > 1000 ) )' });
    await svc.makeReport('s');
    expect(row.report).toMatchObject({ app: null, unchecked: [expect.stringContaining('market cap')] });
    expect(asked).toHaveLength(1);
  });
  it.each(['[0] 15 minute close > 5', '[-1] 1 hour close > 5'])('refuses intraday rules: %s', async (rule) => {
    const { svc, asked } = setup({ clause: `( {cash} ( ${rule} and daily volume > 1 ) )` });
    await expect(svc.makeReport('s')).rejects.toThrow('minute or hour candles');
    expect(asked).toHaveLength(0);
  });
  it('refuses a screener that lists too much', async () => {
    const { svc, client } = setup();
    client.history = async () => ({ from: D[0], to: D[1], signals: Array.from({ length: 3001 }, () => ({ day: D[0], symbol: 'BOTH' })) });
    await expect(svc.makeReport('s')).rejects.toThrow('too many');
  });
  it('refuses a bad exit, and shows a Chartink problem as a sentence', async () => {
    const { svc, client } = setup();
    await expect(svc.makeReport('s', { stop: 5 })).rejects.toThrow('between 2% and 30%');
    client.screener = async () => { throw new ChartinkError('Chartink is down'); };
    await expect(svc.makeReport('s')).rejects.toMatchObject({ status: 400, message: 'Chartink is down' });
  });
  it('works on one screener once at a time', async () => {
    const { svc } = setup();
    const first = svc.makeReport('s');
    await expect(svc.makeReport('s')).rejects.toThrow('Already working');
    await first;
  });
});

describe('the AI', () => {
  it('needs a report, gets both lists, and its answer is saved', async () => {
    const { svc, turns } = setup();
    await expect(svc.advise('s', 'u')).rejects.toThrow('Make the report first');
    await svc.makeReport('s');
    expect((await svc.advise('s', 'u')).report!.advice).toMatchObject({ why: 'w', confidence: 40 });
    for (const part of ['CHARTINK: 5 trades', 'APP: 4 trades', 'SMALL', 'FRESH']) expect(turns[0]).toContain(part);
    // Kept when only the exit is changed.
    expect((await svc.makeReport('s', OWNER_RULE)).report!.advice).toMatchObject({ why: 'w' });
  });
  it('an invented exit is not shown', async () => {
    const { svc, row } = setup({ answer: { ruleId: 9999 } });
    await svc.makeReport('s');
    await expect(svc.advise('s', 'u')).rejects.toThrow('an exit that was not tested');
    expect((row.report as Report).advice).toBeNull();
  });
});

describe('start and stop', () => {
  it('starts only with a report on the rules Chartink has now', async () => {
    const { svc, row, client } = setup();
    await expect(svc.start('s', OWNER_RULE)).rejects.toThrow('Make a new report');
    await svc.makeReport('s');
    expect((await svc.start('s', OWNER_RULE)).status).toBe('RUNNING');
    expect(row.planClause).toBe(CLAUSE);
    client.screener = async () => ({ slug: 'mine', name: 'MINE', clause: '( {cash} ( daily close > 6 ) )' });
    await expect(svc.start('s', OWNER_RULE)).rejects.toThrow('changed');
    expect((await svc.stop('s')).status).toBe('OFF');
  });
  it('unknown screener, bad link, missing password', async () => {
    const { svc } = setup();
    await expect(svc.detail('x')).rejects.toMatchObject({ status: 404 });
    await expect(svc.addLink('https://evil.com/screener/a')).rejects.toThrow('Paste a link');
    await expect(svc.connect('u', { email: 'a@b.c' })).rejects.toThrow('email and password');
  });
});
