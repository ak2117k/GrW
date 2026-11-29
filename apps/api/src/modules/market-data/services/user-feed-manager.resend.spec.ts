import { UserFeedManager } from './user-feed-manager.service';

function fakeSession() {
  const calls: string[] = [];
  return {
    calls,
    ensureConnected: jest.fn().mockResolvedValue(undefined),
    subscribe: jest.fn(async (t: Array<{ exchange: string; token: string }>) => void calls.push(`sub ${t.map((x) => `${x.exchange}:${x.token}`).join(',')}`)),
    unsubscribe: jest.fn(async (t: Array<{ exchange: string; token: string }>) => void calls.push(`unsub ${t.map((x) => `${x.exchange}:${x.token}`).join(',')}`)),
    activeTokenCount: () => 0,
    onTick: () => undefined,
    onState: () => undefined,
    dispose: jest.fn().mockResolvedValue(undefined),
  };
}

const MCX = { exchange: 'MCX', token: '495213' };

describe('UserFeedManager.resendToken (ops-manager resubscribe repair)', () => {
  it('a token only the hub pins: the session unsubscribes and re-subscribes just that token', async () => {
    const s = fakeSession();
    const mgr = new UserFeedManager((() => s) as any, { idleMs: 120000, maxSessions: 40 });
    await mgr.pin('owner', [MCX, { exchange: 'NSE', token: '99926000' }]);
    s.calls.length = 0;
    expect(await mgr.resendToken('owner', MCX)).toBe('RESENT');
    expect(s.calls).toEqual(['unsub MCX:495213', 'sub MCX:495213']);
  });

  it('a token ALSO ref-counted by a browser viewer (refs > 0): still re-sent at the session, ref counts untouched', async () => {
    const s = fakeSession();
    const mgr = new UserFeedManager((() => s) as any, { idleMs: 120000, maxSessions: 40 });
    await mgr.pin('owner', [MCX]);
    await mgr.subscribe('owner', [MCX]); // the browser views the same token
    s.calls.length = 0;
    expect(await mgr.resendToken('owner', MCX)).toBe('RESENT');
    expect(s.calls).toEqual(['unsub MCX:495213', 'sub MCX:495213']);
    // the viewer's ref and the pin are intact: unpin alone does not unsubscribe (the viewer still holds it)
    s.calls.length = 0;
    await mgr.unpin('owner', [MCX]);
    expect(s.calls).toEqual([]);
    await mgr.unsubscribe('owner', [MCX]);
    expect(s.calls).toEqual(['unsub MCX:495213']);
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
