import { appendBar, emptySeries } from '../domain/series';
import type { Series } from '../domain/types';
import type { SwingQuote } from '../services/swing-prices.service';
import type { SavedTrade, Scan, Screener } from './screener.repository';
import { MAX_OPEN, ScreenerRunnerService } from './screener-runner.service';
import { type ExitRule, finished, openTrade, OWNER_RULE, type SwingTrade } from './trade';

const TODAY = '20261223'; // a Wednesday; the 22nd is the last stored day
const at = (time: string, day = '2026-12-23') => new Date(`${day}T${time}:00+05:30`);
const CLAUSE = '( {cash} ( daily close > 5 ) )';

/** 900 weekdays to `end`: flat, then a sharp rise to about 132. */
function series(symbol: string, end = '20261222', shares = 5e8): Series {
  const days: string[] = [];
  for (let t = Date.UTC(+end.slice(0, 4), +end.slice(4, 6) - 1, +end.slice(6)); days.length < 900; t -= 864e5) {
    const d = new Date(t);
    if (d.getUTCDay() % 6) days.unshift(d.toISOString().slice(0, 10).replace(/-/g, ''));
  }
  const s = emptySeries(symbol);
  let c = 100;
  days.forEach((d, i) => {
    c *= i > 885 ? 1.02 : 1.00005;
    appendBar(s, { d, o: c, h: c * 1.005, l: c * 0.995, c, avg: c, v: 300000 });
  });
  s.shares = shares;
  return s;
}
const lastClose = series('X').days.at(-1)!.c;
/** Today's quote as multiples of yesterday's close. */
const quote = (ltp: number, more: Partial<Record<'open' | 'high' | 'low' | 'prevClose' | 'volume', number>> = {}, base = lastClose): SwingQuote => ({
  ltp: ltp * base, open: (more.open ?? 1.001) * base, high: (more.high ?? Math.max(ltp, more.open ?? 1.001)) * base, low: (more.low ?? Math.min(ltp, more.open ?? 1.001)) * base,
  prevClose: (more.prevClose ?? 1) * base, volume: more.volume ?? 900000,
});

function setup(o: { quotes?: Record<string, SwingQuote>; trades?: SwingTrade[]; stocks?: Record<string, Series>; matched?: string[]; rule?: ExitRule } = {}) {
  const world = { quotes: o.quotes ?? {}, stocks: o.stocks ?? { ABC: series('ABC') }, allowed: true, sent: [] as string[], scans: [] as Scan[], failSave: false, failLive: false, matched: o.matched ?? ['ABC'], clause: CLAUSE, chartinkDown: false };
  const plan = { id: 'p', slug: 'mine', name: 'MINE', status: 'RUNNING', rule: o.rule ?? OWNER_RULE, planClause: CLAUSE } as Screener;
  const plans = [plan];
  let saved: SavedTrade[] = (o.trades ?? []).map((trade, i) => ({ id: String(i), screenerId: 'p', trade }));
  const repo = {
    live: async () => {
      if (world.failLive) throw new Error('database is down');
      return structuredClone(saved.filter((s) => !finished(s.trade)));
    },
    save: async (s: SavedTrade) => { saved = saved.map((x) => (x.id === s.id ? structuredClone(s) : x)); },
    running: async () => plans.filter((x) => x.status === 'RUNNING'),
    setStatus: async (id: string, status: Screener['status']) => { plans.find((x) => x.id === id)!.status = status; },
    scanned: async (id: string, d: string) => world.scans.some((s) => s.screenerId === id && s.day === d),
    saveScan: async (scan: Scan, opened: SwingTrade[], changed: SavedTrade[]) => {
      if (world.failSave) throw new Error('database is down');
      world.scans.push(scan);
      saved = [...saved.map((x) => changed.find((c) => c.id === x.id) ?? x), ...opened.map((trade, i) => ({ id: `n${i}${scan.day}${scan.screenerId}`, screenerId: scan.screenerId, trade }))];
    },
    series: async (names: string[]) => new Map(names.filter((s) => world.stocks[s]).map((s) => [s, structuredClone(world.stocks[s])])),
  };
  const prices = { quotes: async (names: string[]) => new Map(names.filter((s) => world.quotes[s]).map((s) => [s, world.quotes[s]])) };
  const chartink = {
    screener: async () => {
      if (world.chartinkDown) throw new Error('Chartink is down');
      return { clause: world.clause };
    },
    live: async () => world.matched,
  };
  const make = () => new ScreenerRunnerService(repo as never, prices as never, chartink as never, {
    send: async (_k, text) => { world.sent.push(text); return true; },
    entryAllowed: async () => world.allowed,
  });
  return { world, plan, plans, make, svc: make(), trades: () => saved.map((s) => s.trade) };
}
/** A trade bought at yesterday's close, a day or more ago. */
const held = (more: Partial<SwingTrade> = {}, day = '20261222'): SwingTrade => ({ ...openTrade('ABC', day, lastClose, OWNER_RULE), ...more });

describe('the 15:10 scan', () => {
  const pass = { ABC: quote(1.02) };

  it('buys a passing stock at the live price, once a day', async () => {
    const { svc, trades, world } = setup({ quotes: pass });
    await svc.tick(at('15:05'));
    expect(trades()).toHaveLength(0);
    await svc.tick(at('15:10'));
    await svc.tick(at('15:15'));
    expect(trades()).toHaveLength(1);
    expect(trades()[0].first).toBeCloseTo(lastClose * 1.02);
    expect(world.sent.filter((s) => s.includes('BUY ABC'))).toHaveLength(1);
  });
  it('buys nothing for a screener that was not started', async () => {
    const { svc, plan, world } = setup({ quotes: pass });
    plan.status = 'OFF';
    await svc.tick(at('15:10'));
    expect(world.scans).toHaveLength(0);
  });
  it('each screener has its own trades and its own exit', async () => {
    const { svc, plans, plan, trades } = setup({ quotes: pass });
    plans.push({ ...plan, id: 'q', rule: { ...OWNER_RULE, stop: 0.08 } });
    await svc.tick(at('15:10'));
    expect(trades().map((t) => +(t.stop / t.first).toFixed(2))).toEqual([0.8, 0.92]);
  });
  it('stops buying when the rules on Chartink changed, but still follows the trades', async () => {
    const w = setup({ quotes: pass, trades: [held({ stop: lastClose * 0.95 })] });
    w.world.clause = '( {cash} ( daily close > 6 ) )';
    await w.svc.tick(at('15:10'));
    expect(w.plan.status).toBe('RULES_CHANGED');
    expect(w.trades()).toHaveLength(1);
    expect(w.world.sent.join()).toContain('rules on Chartink changed');
    w.world.quotes = { ABC: quote(0.9) };
    await w.svc.tick(at('15:15'));
    expect(w.trades()[0].legs[0].why).toBe('STOP');
  });
  it('does nothing on a holiday or at the weekend', async () => {
    const { svc, world } = setup({ quotes: pass });
    await svc.tick(at('15:10', '2026-12-25'));
    await svc.tick(at('15:10', '2026-12-26'));
    expect(world.scans).toHaveLength(0);
  });
  it.each([
    ['the kill switch is on', 'KILL_SWITCH', quote(1.02), false],
    ['nobody is selling at the upper limit', 'NO_SELLERS', quote(1.05, { open: 1.05, high: 1.05, low: 1.05 }), true],
    ['the quote makes no sense', 'NO_PRICE', quote(1.02, { open: 0 }), true],
  ])('does not buy when %s, and says so', async (_n, result, q, allowed) => {
    const { svc, trades, world } = setup({ quotes: { ABC: q } });
    world.allowed = allowed;
    await svc.tick(at('15:10'));
    expect(trades()).toHaveLength(0);
    expect(world.scans[0].picks).toMatchObject([{ symbol: 'ABC', result }]);
    expect(world.sent.join()).toContain('ABC');
  });
  it('does not buy a 21st stock', async () => {
    const full = Array.from({ length: MAX_OPEN }, (_, i) => ({ ...held(), symbol: `S${i}` }));
    const { svc, trades, world } = setup({ quotes: pass, trades: full });
    await svc.tick(at('15:10'));
    expect(trades()).toHaveLength(MAX_OPEN);
    expect(world.scans[0].picks[0].result).toBe('FULL');
  });
  it('one stock without a price does not stop the others', async () => {
    const { svc, world } = setup({ quotes: pass, matched: ['XYZ', 'ABC'] });
    await svc.tick(at('15:10'));
    expect(world.scans[0].picks.map((p) => p.result)).toEqual(['BUY', 'NO_PRICE']);
  });
  it('no match is a normal day', async () => {
    const { svc, world } = setup({ matched: [] });
    await svc.tick(at('15:10'));
    expect(world.scans).toHaveLength(1);
    expect(world.sent.join()).toContain('No stock matched');
  });
  it.each([
    ['the broker gives no prices', {}, false],
    ['Chartink is down', pass, true],
  ])('buys nothing and tells the owner once when %s', async (_n, quotes, down) => {
    const { svc, trades, world } = setup({ quotes });
    world.chartinkDown = down;
    for (const t of ['15:10', '15:15', '15:20', '15:25']) await svc.tick(at(t));
    expect(trades()).toHaveLength(0);
    expect(world.sent.filter((s) => s.includes('did NOT run'))).toHaveLength(1);
  });
  it('tries again after a failure, and a late answer still counts', async () => {
    const { svc, trades, world } = setup({ quotes: pass });
    world.failSave = true;
    await svc.tick(at('15:10'));
    expect(trades()).toHaveLength(0);
    world.failSave = false;
    await svc.tick(at('15:15'));
    expect(trades()).toHaveLength(1);
  });
  it('still scans when checking the open trades failed', async () => {
    const { svc, world } = setup({ quotes: pass });
    world.failLive = true;
    await svc.tick(at('15:10'));
    world.failLive = false;
    await svc.tick(at('15:15'));
    expect(world.scans).toHaveLength(1);
  });
  it('two looks at once make one trade', async () => {
    const { svc, trades } = setup({ quotes: pass });
    await Promise.all([svc.tick(at('15:10')), svc.tick(at('15:10'))]);
    expect(trades()).toHaveLength(1);
  });
  it('the price before the buy cannot trigger anything', async () => {
    const { svc, trades } = setup({ quotes: { ABC: quote(1.02, { high: 1.19, low: 0.82 }) } });
    await svc.tick(at('15:10'));
    await svc.tick(at('15:15'));
    expect(trades()[0]).toMatchObject({ phase: 'HOLD', locked: false });
  });
});

describe('following a trade', () => {
  const tick = async (w: ReturnType<typeof setup>, time: string, q?: SwingQuote) => {
    if (q) w.world.quotes = { ABC: q };
    else w.world.quotes = {};
    await w.svc.tick(at(time));
    return w.trades()[0];
  };

  it('locks at +10%, books it and says so', async () => {
    const w = setup({ trades: [held()] });
    expect((await tick(w, '10:00', quote(1.11))).locked).toBe(true);
    expect((await tick(w, '10:05', quote(1.09, { high: 1.11 }))).phase).toBe('WAIT');
    expect(w.world.sent.join()).toContain('Buys back at');
  });
  it('sees a stop that was touched between two looks', async () => {
    const w = setup({ trades: [held()] });
    await tick(w, '10:00', quote(1));
    expect((await tick(w, '10:05', quote(0.9, { low: 0.79 }))).legs[0].why).toBe('STOP');
  });
  it('sees a stop that was touched while the app was restarting', async () => {
    const w = setup({ trades: [held()] });
    await tick(w, '10:00', quote(1));
    w.svc = w.make();
    expect((await tick(w, '10:30', quote(0.9, { low: 0.79 }))).legs[0].why).toBe('STOP');
  });
  it('a restart does not repeat what the day already did', async () => {
    const w = setup({ trades: [held()] });
    await tick(w, '10:00', quote(1.11));
    await tick(w, '10:05', quote(1.09, { high: 1.11 })); // booked
    w.svc = w.make();
    expect((await tick(w, '10:30', quote(1.09, { high: 1.11 }))).legs).toHaveLength(1);
    expect(w.trades()[0].phase).toBe('WAIT');
  });
  it('ignores one mad price and believes two', async () => {
    const w = setup({ trades: [held()] });
    await tick(w, '10:00', quote(1));
    expect((await tick(w, '10:05', quote(0.5))).phase).toBe('HOLD');
    expect((await tick(w, '10:10', quote(1))).phase).toBe('HOLD');
    await tick(w, '10:15', quote(0.5));
    expect((await tick(w, '10:20', quote(0.5))).phase).toBe('DONE');
  });
  it('waits when locked at the lower limit', async () => {
    const w = setup({ trades: [held({ stop: lastClose * 0.95 })] });
    const t = await tick(w, '10:00', quote(0.9, { open: 0.9, high: 0.9, low: 0.9 }));
    expect(t.phase).toBe('HOLD');
    expect(w.world.sent.join()).toContain('lower limit');
  });
  it('a 1:2 split is not a 50% loss', async () => {
    const w = setup({ trades: [held()] });
    const t = await tick(w, '10:00', quote(0.505, { open: 0.5, prevClose: 0.5 }));
    expect(t.phase).toBe('HOLD');
    expect(t.first).toBeCloseTo(lastClose / 2);
  });
  it('a 1:4 bonus, which looks like a normal 20% fall, is not a loss', async () => {
    const w = setup({ trades: [held()] });
    const t = await tick(w, '10:00', quote(0.79, { open: 0.8, prevClose: 0.8 }));
    expect(t.phase).toBe('HOLD');
    expect(t.first).toBeCloseTo(lastClose * 0.8);
  });
  it('a halved price without a restated previous close is not believed, and is reported', async () => {
    const w = setup({ trades: [held()] });
    expect((await tick(w, '15:25', quote(0.5, { open: 0.5 }))).phase).toBe('HOLD');
    expect(w.world.sent.join()).toContain('no usable price');
  });
  it('ignores the old quote of a holiday missing from the calendar', async () => {
    const last = series('ABC').days.at(-1)!;
    const w = setup({ trades: [held()] });
    const t = await tick(w, '10:00', { open: last.o, high: last.h, low: last.l, ltp: last.c, prevClose: last.c / 1.02, volume: 300000 });
    expect(t.days).toBe(0);
  });
  it('catches up on days it missed: sells at the stop, never buys back at an old price', async () => {
    const w = setup({ trades: [held({ stop: lastClose * 0.99 }, '20261218')], quotes: { ABC: quote(1) } });
    await w.svc.tick(at('09:20'));
    expect(w.trades()[0].legs[0]).toMatchObject({ why: 'STOP', sellDay: '20261221' });
    const first = lastClose / 1.17;
    const wait = held({ phase: 'WAIT', first, last: first * 1.12 }, '20261218');
    const w2 = setup({ trades: [wait], quotes: { ABC: quote(1) } });
    await w2.svc.tick(at('09:20'));
    expect(w2.trades()[0].legs).toHaveLength(1);
  });
  it('no price all day: nothing is sold, the owner is told', async () => {
    const w = setup({ trades: [held()] });
    expect((await tick(w, '15:25')).phase).toBe('HOLD');
    expect(w.world.sent.join()).toContain('no usable price today for ABC');
  });
  it('kill switch: sales go on, buy-backs stop; square off closes what has a price', async () => {
    const w = setup({ trades: [held(), { ...held(), symbol: 'XYZ' }] });
    w.world.quotes = { ABC: quote(1.05) };
    expect(await w.svc.squareOffAll(at('11:00'))).toEqual({ attempted: 2, closed: 1, skipped: 1 });
    expect(w.trades()[0].legs[0].why).toBe('KILL_SWITCH');
  });
});
