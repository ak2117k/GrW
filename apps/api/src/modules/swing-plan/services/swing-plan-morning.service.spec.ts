import { SwingOpenCheckService } from './swing-open-check.service';
import { SwingPlanMorningService } from './swing-plan-morning.service';
import type { SwingQuote } from './swing-prices.service';

const MORNING = new Date('2026-12-18T09:16:00+05:30'); // Friday
const signal = (symbol: string, close: number) => ({ id: symbol, day: '20261217', symbol, close, result: 'BUY' as const, settled: false });

const quote = (open: number, over: Partial<SwingQuote> = {}): SwingQuote => ({ open, ltp: 99, prevClose: 100, volume: 500, ...over });

function setup(opts: { quotes?: [string, SwingQuote][]; last?: string; mode?: string; allowed?: boolean; signals?: ReturnType<typeof signal>[] } = {}) {
  const sent: string[] = [];
  const repo = { lastDay: async () => opts.last ?? '20261217', waitingSignals: async () => opts.signals ?? [signal('ABC', 100), signal('XYZ', 100)] };
  const prices = { quotes: jest.fn(async () => new Map(opts.quotes ?? [['ABC', quote(98)], ['XYZ', quote(97.9)]])) };
  const live = { evening: jest.fn(async () => undefined), morning: jest.fn(async () => undefined), killSwitch: async () => ({ attempted: 0, sent: 0 }) };
  const job = new SwingPlanMorningService(repo as never, new SwingOpenCheckService(repo as never, prices as never), { SWING_PLAN: opts.mode ?? 'paper' }, {
    send: async (_key, text) => { sent.push(text); return true; },
    entryAllowed: async () => opts.allowed ?? true,
  }, live);
  return { job, sent, prices, live };
}

describe('SwingPlanMorningService', () => {
  it('buys at 2% down and skips below that', async () => {
    const { job, sent } = setup();
    expect((await job.check(MORNING)).map((c) => [c.symbol, c.open, c.verdict])).toEqual([['ABC', 98, 'BUY'], ['XYZ', 97.9, 'SKIP']]);
    expect(sent).toHaveLength(1);
  });
  it('hands the checked stocks to real buying after the message', async () => {
    const { job, sent, live } = setup();
    live.morning.mockImplementation(async () => { expect(sent).toHaveLength(1); });
    const checks = await job.check(MORNING);
    expect(live.morning.mock.calls).toEqual([[checks]]);
  });
  it('offers no real buying while the kill switch is on', async () => {
    const { job, live } = setup({ allowed: false });
    await job.check(MORNING);
    expect(live.morning).not.toHaveBeenCalled();
  });
  it('gives UNKNOWN for a price it could not read', async () => {
    const { job } = setup({ quotes: [['ABC', quote(0)]] });
    expect((await job.check(MORNING)).map((c) => c.verdict)).toEqual(['UNKNOWN', 'UNKNOWN']);
  });
  it.each([
    ['has not traded yet today', quote(101, { volume: 0 })],
    ['shows a different previous close, so it is from another day', quote(101, { prevClose: 97 })],
  ])('gives UNKNOWN when the quote %s', async (_n, q) => {
    const { job, sent } = setup({ quotes: [['ABC', q]], signals: [signal('ABC', 100)] });
    expect((await job.check(MORNING)).map((c) => c.verdict)).toEqual(['UNKNOWN']);
    expect(sent[0]).not.toContain('BUY');
  });
  it('gives UNKNOWN when last evening was not processed', async () => {
    const { job, sent } = setup({ last: '20261216' });
    expect((await job.check(MORNING)).map((c) => c.verdict)).toEqual(['UNKNOWN', 'UNKNOWN']);
    expect(sent[0]).not.toContain('BUY');
  });
  it('tells the owner not to buy while the kill switch is on', async () => {
    const { job, sent } = setup({ allowed: false });
    expect(await job.check(MORNING)).toEqual([]);
    expect(sent).toEqual(['SWING PLAN (PAPER) - the kill switch is on. Do not buy today.']);
  });
  it.each([
    ['there is nothing to buy', { signals: [] }, MORNING],
    ['the plan is off', { mode: 'off' }, MORNING],
    ['it is a holiday', {}, new Date('2026-12-25T09:16:00+05:30')],
  ])('stays quiet when %s', async (_n, opts, at) => {
    const { job, sent, prices } = setup(opts);
    expect(await job.check(at)).toEqual([]);
    expect(sent).toEqual([]);
    expect(prices.quotes).not.toHaveBeenCalled();
  });
});
