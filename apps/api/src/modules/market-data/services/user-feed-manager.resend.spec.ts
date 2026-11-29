import { UserFeedManager } from './user-feed-manager.service';

function fakeSession(resendResult: 'RESENT' | 'NOT_CONNECTED' | 'NOT_ACTIVE' = 'RESENT') {
  const calls: string[] = [];
  return {
    calls,
    ensureConnected: jest.fn().mockResolvedValue(undefined),
    subscribe: jest.fn(async (t: Array<{ exchange: string; token: string }>) => void calls.push(`sub ${t.map((x) => `${x.exchange}:${x.token}`).join(',')}`)),
    unsubscribe: jest.fn(async (t: Array<{ exchange: string; token: string }>) => void calls.push(`unsub ${t.map((x) => `${x.exchange}:${x.token}`).join(',')}`)),
    resend: jest.fn((t: { exchange: string; token: string }) => {
      calls.push(`resend ${t.exchange}:${t.token}`);
      return resendResult;
    }),
    activeTokenCount: () => 0,
    onTick: () => undefined,
    onState: () => undefined,
    dispose: jest.fn().mockResolvedValue(undefined),
  };
}

const MCX = { exchange: 'MCX', token: '495213' };

describe('UserFeedManager.resendToken (ops-manager resubscribe repair)', () => {
  it('a token only the hub pins: one session-level resend; no subscribe / unsubscribe (activeTokens never touched)', async () => {
    const s = fakeSession();
    const mgr = new UserFeedManager((() => s) as any, { idleMs: 120000, maxSessions: 40 });
    await mgr.pin('owner', [MCX, { exchange: 'NSE', token: '99926000' }]);
    s.calls.length = 0;
    expect(await mgr.resendToken('owner', MCX)).toBe('RESENT');
    expect(s.calls).toEqual(['resend MCX:495213']);
  });

  it('a token ALSO ref-counted by a browser viewer (refs > 0): still re-sent, pins / ref counts untouched', async () => {
    const s = fakeSession();
    const mgr = new UserFeedManager((() => s) as any, { idleMs: 120000, maxSessions: 40 });
    await mgr.pin('owner', [MCX]);
    await mgr.subscribe('owner', [MCX]);
    s.calls.length = 0;
    expect(await mgr.resendToken('owner', MCX)).toBe('RESENT');
    expect(s.calls).toEqual(['resend MCX:495213']);
    s.calls.length = 0;
    await mgr.unpin('owner', [MCX]);
    expect(s.calls).toEqual([]); // the viewer still holds it
    await mgr.unsubscribe('owner', [MCX]);
    expect(s.calls).toEqual(['unsub MCX:495213']);
  });

  it('socket down → NOT_CONNECTED (the reconnect restore re-sends); not active at the session → NOT_HELD', async () => {
    const down = fakeSession('NOT_CONNECTED');
    const m1 = new UserFeedManager((() => down) as any, { idleMs: 120000, maxSessions: 40 });
    await m1.pin('owner', [MCX]);
    expect(await m1.resendToken('owner', MCX)).toBe('NOT_CONNECTED');
    const gone = fakeSession('NOT_ACTIVE');
    const m2 = new UserFeedManager((() => gone) as any, { idleMs: 120000, maxSessions: 40 });
    await m2.pin('owner', [MCX]);
    expect(await m2.resendToken('owner', MCX)).toBe('NOT_HELD');
  });

  it('a token nobody holds, or a user with no session, sends nothing', async () => {
    const s = fakeSession();
    const mgr = new UserFeedManager((() => s) as any, { idleMs: 120000, maxSessions: 40 });
    expect(await mgr.resendToken('owner', MCX)).toBe('NO_SESSION');
    await mgr.pin('owner', [{ exchange: 'NSE', token: '1' }]);
    s.calls.length = 0;
    expect(await mgr.resendToken('owner', MCX)).toBe('NOT_HELD');
    expect(s.calls).toEqual([]);
  });
});
