import { OwnerOrdersAdapter } from './owner-orders.adapter';

type Sessions = ConstructorParameters<typeof OwnerOrdersAdapter>[0];

/** A fake OwnerBrokerSessionProvider: hands `book()` to the callback as the session's order book read. */
function sessions(book: () => Promise<unknown>) {
  const calls: Array<{ userId: string; opts: unknown }> = [];
  const s = {
    calls,
    withOwnerSession: jest.fn(async (userId: string, fn: (session: { getOrderBookEnvelope: () => Promise<unknown> }, source: string) => Promise<unknown>, opts?: unknown) => {
      calls.push({ userId, opts });
      return fn({ getOrderBookEnvelope: book }, 'user-feed');
    }),
  };
  return s as unknown as Sessions & { calls: typeof calls; withOwnerSession: jest.Mock };
}

const row = (over: Record<string, unknown> = {}) => ({
  orderid: 'o1',
  exchange: 'NFO',
  symboltoken: '45678',
  tradingsymbol: 'NIFTY02DEC2525900CE',
  ordertype: 'STOPLOSS_LIMIT',
  transactiontype: 'SELL',
  status: 'trigger pending',
  ...over,
});

describe('OwnerOrdersAdapter.restingOn', () => {
  it('order book with an open SL order on the token → true', async () => {
    const s = sessions(async () => ({ status: true, data: [row()] }));
    await expect(new OwnerOrdersAdapter(s).restingOn('u1', 'NFO', '45678')).resolves.toBe(true);
  });

  it('unanswered book (SmartAPI resolves {}) → null', async () => {
    const s = sessions(async () => ({}));
    await expect(new OwnerOrdersAdapter(s).restingOn('u1', 'NFO', '45678')).resolves.toBeNull();
  });

  it('a session error (no feed session / between logins) → null, never throws', async () => {
    const s = sessions(async () => {
      throw new Error('boom');
    });
    await expect(new OwnerOrdersAdapter(s).restingOn('u1', 'NFO', '45678')).resolves.toBeNull();
    const t = { withOwnerSession: jest.fn().mockRejectedValue(new Error('no feed session')) } as unknown as Sessions;
    await expect(new OwnerOrdersAdapter(t).restingOn('u1', 'NFO', '45678')).resolves.toBeNull();
  });

  it('answered empty book (data null) → false', async () => {
    const s = sessions(async () => ({ status: true, data: null }));
    await expect(new OwnerOrdersAdapter(s).restingOn('u1', 'NFO', '45678')).resolves.toBe(false);
  });

  it('only terminal orders on the token, or open orders on another token → false', async () => {
    const s = sessions(async () => ({
      status: true,
      data: [row({ status: 'complete' }), row({ status: 'cancelled', orderid: 'o2' }), row({ symboltoken: '99999', orderid: 'o3' })],
    }));
    await expect(new OwnerOrdersAdapter(s).restingOn('u1', 'NFO', '45678')).resolves.toBe(false);
  });

  it('a row with an unknown status counts as resting (unknown = open)', async () => {
    const s = sessions(async () => ({ status: true, data: [row({ status: '' })] }));
    await expect(new OwnerOrdersAdapter(s).restingOn('u1', 'NFO', '45678')).resolves.toBe(true);
  });

  it('never asks for an ephemeral login (a second Angel login kills the feed)', async () => {
    const s = sessions(async () => ({ status: true, data: [] }));
    await new OwnerOrdersAdapter(s).restingOn('u1', 'NFO', '45678');
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].userId).toBe('u1');
    expect((s.calls[0].opts as { allowEphemeralLogin?: boolean } | undefined)?.allowEphemeralLogin ?? false).toBe(false);
  });

  it('blank exchange / token → null without a broker read', async () => {
    const s = sessions(async () => ({ status: true, data: [] }));
    await expect(new OwnerOrdersAdapter(s).restingOn('u1', '', '45678')).resolves.toBeNull();
    await expect(new OwnerOrdersAdapter(s).restingOn('u1', 'NFO', ' ')).resolves.toBeNull();
    expect(s.withOwnerSession).not.toHaveBeenCalled();
  });
});
