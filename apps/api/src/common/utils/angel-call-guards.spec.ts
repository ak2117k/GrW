import { AngelCallCounter, countInstance } from './angel-call-counter';
import { AngelCallGuards, isOffHours } from './angel-call-guards';

const ist = (s: string) => Date.parse(`${s}+05:30`);

function client(handlers: Record<string, (...a: any[]) => Promise<unknown>>) {
  const calls: Array<{ m: string; args: unknown[] }> = [];
  const inst: Record<string, unknown> = {};
  for (const [m, f] of Object.entries(handlers)) {
    inst[m] = async (...args: unknown[]) => {
      calls.push({ m, args });
      return f(...args);
    };
  }
  inst.setAccessToken = () => undefined;
  return { inst: inst as any, calls };
}

function setup(at: string) {
  let t = ist(at);
  const logs: string[] = [];
  const guards = new AngelCallGuards({ now: () => t, log: (m) => logs.push(m) });
  const counter = new AngelCallCounter({ now: () => t, log: () => undefined });
  return { guards, counter, logs, set: (s: string) => (t = ist(s)), advance: (ms: number) => (t += ms) };
}

const AG8001 = { success: false, message: 'Invalid Token', errorCode: 'AG8001', data: null };

describe('off-hours', () => {
  it('weekends and before 08:30 IST only', () => {
    expect(isOffHours(ist('2026-12-05T13:00:00'))).toBe(true); // Saturday
    expect(isOffHours(ist('2026-12-07T08:29:00'))).toBe(true); // Monday early
    expect(isOffHours(ist('2026-12-07T08:30:00'))).toBe(false);
    expect(isOffHours(ist('2026-12-07T22:00:00'))).toBe(false); // MCX evening
  });
});

describe('expired login guard', () => {
  it('off-hours: after AG8001 the client is answered locally, one probe per 30 min, a login ends it', async () => {
    const s = setup('2026-12-05T01:00:00');
    const { inst, calls } = client({ getCandleData: async () => AG8001, marketData: async () => AG8001 });
    countInstance(inst, s.counter, s.guards);
    expect(await inst.getCandleData({})).toEqual(AG8001);
    expect(await inst.marketData({})).toEqual(AG8001);
    expect(await inst.getCandleData({})).toEqual(AG8001);
    expect(calls).toHaveLength(1);
    expect(s.logs[0]).toMatch(/login expired/);
    s.advance(30 * 60_000);
    await inst.getCandleData({});
    expect(calls).toHaveLength(2); // the probe
    await inst.getCandleData({});
    expect(calls).toHaveLength(2);
    inst.setAccessToken('new');
    await inst.getCandleData({});
    expect(calls).toHaveLength(3);
  });

  it('market hours: AG8001 never blocks a call', async () => {
    const s = setup('2026-12-07T10:00:00');
    const { inst, calls } = client({ getPosition: async () => AG8001 });
    countInstance(inst, s.counter, s.guards);
    for (let i = 0; i < 4; i++) await inst.getPosition();
    expect(calls).toHaveLength(4);
  });

  it('a client blocked overnight calls again once the market opens', async () => {
    const s = setup('2026-12-07T08:00:00');
    const { inst, calls } = client({ getPosition: async () => AG8001 });
    countInstance(inst, s.counter, s.guards);
    await inst.getPosition();
    await inst.getPosition();
    expect(calls).toHaveLength(1);
    s.set('2026-12-07T09:00:00');
    await inst.getPosition();
    expect(calls).toHaveLength(2);
  });
});

describe('unpriceable cash symbol guard', () => {
  const refuse = (exchange: string, token: string) => ({ exchange, symbolToken: token, message: 'Unable to fetch market data', errorCode: 'AB4030' });

  it('after two AB4030 an NSE token is left out for 30 min; the caller still sees it as unfetched', async () => {
    const s = setup('2026-12-07T10:00:00');
    const { inst, calls } = client({
      marketData: async (p: any) => {
        const toks: string[] = p.exchangeTokens.NSE ?? [];
        return {
          status: true,
          data: {
            fetched: toks.filter((x) => x === '2885').map((x) => ({ exchange: 'NSE', symbolToken: x, ltp: 1500 })),
            unfetched: toks.filter((x) => x !== '2885').map((x) => refuse('NSE', x)),
          },
        };
      },
    });
    countInstance(inst, s.counter, s.guards);
    const ask = () => inst.marketData({ mode: 'FULL', exchangeTokens: { NSE: ['25017', '2885'] } });
    await ask();
    await ask();
    const r: any = await ask();
    expect((calls[2].args[0] as any).exchangeTokens.NSE).toEqual(['2885']);
    expect(r.data.fetched).toHaveLength(1);
    expect(r.data.unfetched).toEqual([refuse('NSE', '25017')]);
    // only the unpriceable token asked → no broker call at all
    const only: any = await inst.marketData({ mode: 'LTP', exchangeTokens: { NSE: ['25017'] } });
    expect(calls).toHaveLength(3);
    expect(only.data.unfetched).toEqual([refuse('NSE', '25017')]);
    s.advance(30 * 60_000);
    await ask();
    expect((calls[3].args[0] as any).exchangeTokens.NSE).toEqual(['25017', '2885']); // probe
  });

  it('never touches F&O or MCX tokens', async () => {
    const s = setup('2026-12-07T10:00:00');
    const { inst, calls } = client({
      marketData: async (p: any) => ({
        status: true,
        data: { fetched: [], unfetched: Object.entries(p.exchangeTokens).flatMap(([ex, t]: any) => t.map((x: string) => refuse(ex, x))) },
      }),
    });
    countInstance(inst, s.counter, s.guards);
    for (let i = 0; i < 4; i++) await inst.marketData({ mode: 'FULL', exchangeTokens: { NFO: ['137822'], MCX: ['559933'] } });
    expect(calls).toHaveLength(4);
    for (const c of calls) expect((c.args[0] as any).exchangeTokens).toEqual({ NFO: ['137822'], MCX: ['559933'] });
  });

  it('a token that prices again is forgotten', async () => {
    const s = setup('2026-12-07T10:00:00');
    let ok = false;
    const { inst, calls } = client({
      marketData: async () =>
        ok
          ? { status: true, data: { fetched: [{ exchange: 'NSE', symbolToken: '25017', ltp: 10 }], unfetched: [] } }
          : { status: true, data: { fetched: [], unfetched: [refuse('NSE', '25017')] } },
    });
    countInstance(inst, s.counter, s.guards);
    const ask = () => inst.marketData({ mode: 'LTP', exchangeTokens: { NSE: ['25017'] } });
    await ask();
    await ask();
    s.advance(30 * 60_000);
    ok = true;
    await ask(); // probe succeeds
    await ask();
    expect(calls).toHaveLength(4);
  });
});
