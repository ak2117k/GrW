import { AngelCallCounter, angelCaller, installAngelCallCounter, isRefused } from './angel-call-counter';

function FakeSdk(this: Record<string, unknown>) {
  this.marketData = async () => ({ status: 403, message: '' });
  this.getPosition = async () => ({ status: true, data: [] });
  this.getOrderBook = async () => ({ success: false, errorCode: 'AG8001' });
  this.setAccessToken = () => undefined;
}

describe('angel call counter (logging only)', () => {
  it('counts every SDK call by method, refusals and bad tokens, and returns the original answer', async () => {
    let t = 1_000_000;
    const logs: string[] = [];
    const counter = new AngelCallCounter({ now: () => t, log: (m) => logs.push(m), summaryEveryMs: 300_000 });
    const mod: { SmartAPI?: unknown } = { SmartAPI: FakeSdk };
    expect(installAngelCallCounter(mod, counter)).toBe(true);
    expect(installAngelCallCounter(mod, counter)).toBe(false); // once only
    const api = new (mod.SmartAPI as any)();
    expect(await api.marketData({})).toEqual({ status: 403, message: '' });
    await api.marketData({});
    expect(await api.getPosition()).toEqual({ status: true, data: [] });
    await api.getOrderBook();
    api.setAccessToken('x');
    await new Promise((r) => setImmediate(r));
    t += 300_000;
    await api.getPosition();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('4 calls');
    expect(logs[0]).toContain('2 refused');
    expect(logs[0]).toContain('1 bad-token');
    expect(logs[0]).toContain('busiest second 4');
    expect(logs[0]).toMatch(/marketData \S+ 2 \(2 refused\)/);
    expect(logs[0]).not.toContain('setAccessToken');
  });

  it('names the first app file outside the broker plumbing', () => {
    const stack = [
      'Error',
      '    at angelCaller (/app/dist/common/utils/angel-call-counter.js:1:1)',
      '    at Object.counted (/app/dist/common/utils/angel-call-counter.js:2:2)',
      '    at UserFeedSession.getQuote (/app/dist/modules/market-data/services/user-feed-session.js:5:5)',
      '    at async TickFirstQuotes.ltp (/app/dist/modules/signal-trader/adapters/tick-first-quotes.js:9:9)',
    ].join('\n');
    expect(angelCaller(stack)).toBe('tick-first-quotes');
  });

  it('recognises the gateway refusal shapes', () => {
    expect(isRefused('Access denied because of exceeding access rate')).toBe(true);
    expect(isRefused({ status: 403, message: '' })).toBe(true);
    expect(isRefused({ errorcode: 'AB1021' })).toBe(true);
    expect(isRefused({ status: true, data: [] })).toBe(false);
  });
});
