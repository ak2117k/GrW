import { LiveFeed } from './live-feed';
import { WatchRegistry } from './watch-registry';
import { PriceBook } from './price-book';
import { FakeBroker } from './testing/fake-broker';
import { ManagerHubBroker } from './hub-broker';
import { UserFeedManager } from '../market-data/services/user-feed-manager.service';
import { refKey, type InstrumentRef } from './hub.types';

const ref = (token: string, exchange: InstrumentRef['exchange'] = 'NSE'): InstrumentRef => ({ exchange, token, symbol: token });

/** Records every broker call in order. */
class LoggingBroker extends FakeBroker {
  readonly log: string[] = [];
  override async subscribe(refs: InstrumentRef[]): Promise<void> {
    this.log.push(`sub ${refs.map(refKey).sort().join(',')}`);
    await super.subscribe(refs);
  }
  override async unsubscribe(refs: InstrumentRef[]): Promise<void> {
    this.log.push(`unsub ${refs.map(refKey).sort().join(',')}`);
    await super.unsubscribe(refs);
  }
}

function setup(cap = 3) {
  const broker = new LoggingBroker();
  const registry = new WatchRegistry();
  const feed = new LiveFeed({ broker, registry, book: new PriceBook(), cap });
  return { broker, registry, feed };
}

function fakeSession() {
  const calls: string[] = [];
  return {
    calls,
    ensureConnected: jest.fn().mockResolvedValue(undefined),
    subscribe: jest.fn(async (t: Array<{ exchange: string; token: string }>) => void calls.push(`sub ${t.map((x) => `${x.exchange}:${x.token}`).join(',')}`)),
    unsubscribe: jest.fn(async (t: Array<{ exchange: string; token: string }>) => void calls.push(`unsub ${t.map((x) => `${x.exchange}:${x.token}`).join(',')}`)),
    resend: jest.fn((t: { exchange: string; token: string }) => {
      calls.push(`resend ${t.exchange}:${t.token}`);
      return 'RESENT' as const;
    }),
    activeTokenCount: () => 0,
    onTick: () => undefined,
    onState: () => undefined,
    dispose: jest.fn().mockResolvedValue(undefined),
  };
}

describe('LiveFeed.resubscribe (ops-manager repair: re-send a token Angel stopped streaming)', () => {
  it('sends ONE session-level resend for a live token; pins (subscribe/unsubscribe) are not touched', async () => {
    const { broker, registry, feed } = setup();
    registry.watch(ref('a'), 1, 'lines', 0);
    registry.watch(ref('b'), 1, 'lines', 0);
    await feed.reconcile();
    broker.log.length = 0;
    expect(await feed.resubscribe(ref('a'))).toBe('RESUBSCRIBED');
    expect(broker.resendCalls).toEqual(['NSE:a']);
    expect(broker.log).toEqual([]);
    expect(feed.metrics().live).toBe(2);
  });

  it('a token with no live slot is NOT_LIVE and nothing is sent', async () => {
    const { broker, registry, feed } = setup(1);
    registry.watch(ref('a'), 1, 'lines', 0);
    registry.watch(ref('b'), 4, 'ui', 0);
    await feed.reconcile();
    expect(await feed.resubscribe(ref('b'))).toBe('NOT_LIVE');
    expect(await feed.resubscribe(ref('zzz', 'MCX'))).toBe('NOT_LIVE');
    expect(broker.resendCalls).toEqual([]);
  });

  it('the session did not send (not held / no session) → NOT_SENT, never RESUBSCRIBED', async () => {
    const { broker, registry, feed } = setup();
    registry.watch(ref('a'), 1, 'lines', 0);
    await feed.reconcile();
    broker.resendImpl = async () => 'NO_SESSION';
    expect(await feed.resubscribe(ref('a'))).toBe('NOT_SENT');
  });

  it('a session refusal rejects only the resubscribe caller; the run and `live` are unaffected', async () => {
    const { broker, registry, feed } = setup();
    registry.watch(ref('a'), 1, 'lines', 0);
    await feed.reconcile();
    broker.resendImpl = async () => {
      throw new Error('socket closed');
    };
    await expect(feed.resubscribe(ref('a'))).rejects.toThrow('socket closed');
    expect(feed.metrics().live).toBe(1);
    await expect(feed.reconcile()).resolves.toBeDefined();
  });

  it('without a resubscribe request a reconcile behaves exactly as before (no extra broker calls)', async () => {
    const { broker, registry, feed } = setup();
    registry.watch(ref('a'), 1, 'lines', 0);
    await feed.reconcile();
    broker.log.length = 0;
    await feed.reconcile();
    expect(broker.log).toEqual([]);
    expect(broker.resendCalls).toEqual([]);
  });
});

describe('resubscribe through the real ManagerHubBroker + UserFeedManager', () => {
  async function wired(viewerToo: boolean) {
    const s = fakeSession();
    const mgr = new UserFeedManager((() => s) as any, { idleMs: 120000, maxSessions: 40 });
    const registry = new WatchRegistry();
    const feed = new LiveFeed({ broker: new ManagerHubBroker(mgr, 'owner'), registry, book: new PriceBook(), cap: 3 });
    registry.watch(ref('495213', 'MCX'), 1, 'lines', 0);
    await feed.reconcile();
    if (viewerToo) await mgr.subscribe('owner', [{ exchange: 'MCX', token: '495213' }]);
    s.calls.length = 0;
    return { s, feed };
  }

  it('hub-only token (refs = 0): one session-level resend of just that token (no unsubscribe/subscribe)', async () => {
    const { s, feed } = await wired(false);
    expect(await feed.resubscribe(ref('495213', 'MCX'))).toBe('RESUBSCRIBED');
    expect(s.calls).toEqual(['resend MCX:495213']);
  });

  it('token shared with a browser viewer (refs > 0): still re-sent at the session (an unpin/pin pair would send nothing)', async () => {
    const { s, feed } = await wired(true);
    expect(await feed.resubscribe(ref('495213', 'MCX'))).toBe('RESUBSCRIBED');
    expect(s.calls).toEqual(['resend MCX:495213']);
  });

  it('socket down at the session → NOT_CONNECTED (nothing sent; the reconnect restore re-sends)', async () => {
    const { s, feed } = await wired(false);
    s.resend.mockReturnValueOnce('NOT_CONNECTED' as never);
    expect(await feed.resubscribe(ref('495213', 'MCX'))).toBe('NOT_CONNECTED');
  });
});
