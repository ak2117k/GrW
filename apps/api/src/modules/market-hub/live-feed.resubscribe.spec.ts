import { LiveFeed } from './live-feed';
import { WatchRegistry } from './watch-registry';
import { PriceBook } from './price-book';
import { FakeBroker } from './testing/fake-broker';
import { refKey, type InstrumentRef } from './hub.types';

const ref = (token: string, exchange: InstrumentRef['exchange'] = 'NSE'): InstrumentRef => ({ exchange, token, symbol: token });

/** Records every broker call in order. */
class LoggingBroker extends FakeBroker {
  readonly log: string[] = [];
  failNextSubscribe: Error | null = null;
  override async subscribe(refs: InstrumentRef[]): Promise<void> {
    this.log.push(`sub ${refs.map(refKey).sort().join(',')}`);
    if (this.failNextSubscribe) {
      const e = this.failNextSubscribe;
      this.failNextSubscribe = null;
      throw e;
    }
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

describe('LiveFeed.resubscribe (ops-manager repair: re-add a token Angel stopped streaming)', () => {
  it('drops and re-adds ONE live subscription; the other live tokens are not touched', async () => {
    const { broker, registry, feed } = setup();
    registry.watch(ref('a'), 1, 'lines', 0);
    registry.watch(ref('b'), 1, 'lines', 0);
    await feed.reconcile();
    broker.log.length = 0;
    expect(await feed.resubscribe(ref('a'))).toBe('RESUBSCRIBED');
    expect(broker.log).toEqual(['unsub NSE:a', 'sub NSE:a']);
    expect([...broker.subscribed].sort()).toEqual(['NSE:a', 'NSE:b']);
    expect(feed.metrics().live).toBe(2);
  });

  it('a token the allocation gives no live slot is NOT_LIVE and nothing is sent to the broker', async () => {
    const { broker, registry, feed } = setup(1);
    registry.watch(ref('a'), 1, 'lines', 0);
    registry.watch(ref('b'), 4, 'ui', 0);
    await feed.reconcile();
    broker.log.length = 0;
    expect(await feed.resubscribe(ref('b'))).toBe('NOT_LIVE');
    expect(await feed.resubscribe(ref('zzz', 'MCX'))).toBe('NOT_LIVE');
    expect(broker.log).toEqual([]);
  });

  it('a failed re-subscribe leaves the token out of `live`, so the next reconcile adds it again', async () => {
    const { broker, registry, feed } = setup();
    registry.watch(ref('a'), 1, 'lines', 0);
    await feed.reconcile();
    broker.failNextSubscribe = new Error('subscribe refused');
    await expect(feed.resubscribe(ref('a'))).rejects.toThrow('subscribe refused');
    expect(feed.metrics().live).toBe(0);
    broker.log.length = 0;
    await feed.reconcile();
    expect(broker.log).toEqual(['sub NSE:a']);
    expect(broker.subscribed.has('NSE:a')).toBe(true);
  });

  it('without a resubscribe request a reconcile behaves exactly as before (no extra broker calls)', async () => {
    const { broker, registry, feed } = setup();
    registry.watch(ref('a'), 1, 'lines', 0);
    await feed.reconcile();
    broker.log.length = 0;
    await feed.reconcile();
    expect(broker.log).toEqual([]);
  });
});
