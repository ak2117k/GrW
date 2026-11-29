import { UserFeedSession } from './user-feed-session';

function makeSession() {
  const handlers: Record<string, (...args: any[]) => void> = {};
  const ws = {
    connect: jest.fn().mockResolvedValue(undefined),
    close: jest.fn(),
    fetchData: jest.fn(),
    on: jest.fn((event: string, cb: (...args: any[]) => void) => {
      handlers[event] = cb;
    }),
  };
  const smartApi = {
    generateSession: jest.fn().mockResolvedValue({ data: { jwtToken: 'jwt', feedToken: 'feed' } }),
    logout: jest.fn().mockResolvedValue(undefined),
  };
  const withCreds = jest.fn(async (_u: string, cb: (c: any) => Promise<any>) =>
    cb({ apiKey: 'k', apiSecret: 's', clientId: 'C1', password: 'p', totpSecret: 'AAAA' }),
  );
  const s = new UserFeedSession('u1', { withDecryptedCreds: withCreds, smartApiFactory: () => smartApi as any, wsFactory: jest.fn(() => ws) as any });
  return { s, ws, handlers };
}

const MCX = { exchange: 'MCX', token: '495213' } as any;
const active = (s: UserFeedSession) => (s as any).activeTokens as Map<string, unknown>;
const frames = (ws: { fetchData: jest.Mock }) => ws.fetchData.mock.calls.map((c) => `${c[0].action}:${c[0].exchangeType}:${c[0].tokens.join(',')}:${c[0].mode}`);

describe('UserFeedSession.resend (ops-manager resubscribe repair)', () => {
  afterEach(() => jest.useRealTimers());

  it('connected: sends the unsubscribe frame then the subscribe frame (same mode / exchange); activeTokens unchanged', async () => {
    const { s, ws } = makeSession();
    await s.subscribe([MCX]);
    ws.fetchData.mockClear();
    expect(s.resend(MCX)).toBe('RESENT');
    const f = frames(ws);
    expect(f).toHaveLength(2);
    expect(f[0].startsWith('0:')).toBe(true);
    expect(f[1].startsWith('1:')).toBe(true);
    expect(f[0].slice(2)).toBe(f[1].slice(2)); // same exchangeType, token and mode
    expect(active(s).has('MCX:495213')).toBe(true);
    expect(s.activeTokenCount()).toBe(1);
    await s.dispose();
  });

  it('socket down: nothing sent, activeTokens unchanged, NOT_CONNECTED', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const { s, ws, handlers } = makeSession();
    await s.subscribe([MCX]);
    handlers.close();
    ws.fetchData.mockClear();
    expect(s.resend(MCX)).toBe('NOT_CONNECTED');
    expect(ws.fetchData).not.toHaveBeenCalled();
    expect(active(s).has('MCX:495213')).toBe(true);
    await s.dispose();
  });

  it('socket drops between the two frames: the token stays in activeTokens, so the reconnect restore re-sends it', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const { s, ws, handlers } = makeSession();
    await s.subscribe([MCX]);
    ws.fetchData.mockClear();
    ws.fetchData.mockImplementationOnce(() => handlers.close()); // the unsub frame goes out, then the socket closes
    expect(s.resend(MCX)).toBe('NOT_CONNECTED');
    expect(frames(ws)).toHaveLength(1);
    expect(active(s).has('MCX:495213')).toBe(true);
    await s.dispose();
  });

  it('a token the session does not hold: nothing sent', async () => {
    const { s, ws } = makeSession();
    await s.ensureConnected();
    ws.fetchData.mockClear();
    expect(s.resend(MCX)).toBe('NOT_ACTIVE');
    expect(ws.fetchData).not.toHaveBeenCalled();
    await s.dispose();
  });
});
