import type { TickData } from '../../common/interfaces/broker-adapter.interface';
import type { HubBroker } from './hub-broker';
import { refKey, type InstrumentRef, type Price } from './hub.types';
import type { PriceBook } from './price-book';
import { allocateSlots, type Allocation } from './slot-allocator';
import type { WatchRegistry } from './watch-registry';
import { tickExtras } from './tick-extras';

export interface LiveFeedDeps {
  broker: HubBroker;
  registry: WatchRegistry;
  book: PriceBook;
  cap: number;
}

const EMPTY: Allocation = { live: [], nearLive: [], criticalOverflow: [], demoted: 0 };

/** Turns the priority allocation into WebSocket subscriptions and ticks into prices. */
export class LiveFeed {
  private live = new Map<string, InstrumentRef>();
  private current: Allocation = EMPTY;
  private socketUp = false;
  private demotionsTotal = 0;
  private readonly priceListeners = new Set<(p: Price) => void>();
  /** The run in flight, as a promise that never rejects; null when idle. */
  private inFlight: Promise<void> | null = null;
  /** The one run queued behind `inFlight`, shared by every caller that arrived during it. */
  private trailing: Promise<Allocation> | null = null;

  constructor(private readonly d: LiveFeedDeps) {
    d.broker.onTick((t) => this.onTick(t));
    d.broker.onState((s) => {
      this.socketUp = s === 'live';
    });
  }

  get wsHealthy(): boolean {
    return this.socketUp;
  }

  allocation(): Allocation {
    return this.current;
  }

  onPrice(fn: (p: Price) => void): () => void {
    this.priceListeners.add(fn);
    return () => this.priceListeners.delete(fn);
  }

  /**
   * Single-flight and coalescing. Two overlapping runs would plan their add and
   * remove sets from the same `live` map, and whichever settled last would
   * overwrite `live` (and `current`) with its own plan: a run that started
   * before a registry change could land after a newer run and leave `live`
   * stale, and onTick drops ticks for any subscribed instrument `live` does
   * not list. (Pin/unpin ref counts are not the risk: pins are idempotent per
   * key.) So a call made while a run is in flight waits for a
   * trailing run, which starts after the current run settles and so sees every
   * registry change made meanwhile. All callers waiting together share that one
   * trailing run. A failed run rejects only its own callers; the next run still
   * happens.
   */
  reconcile(): Promise<Allocation> {
    if (!this.inFlight) return this.launch();
    if (!this.trailing) {
      this.trailing = this.inFlight.then(() => {
        this.trailing = null;
        return this.launch();
      });
    }
    return this.trailing;
  }

  /**
   * Ops-manager repair (2026-11-29): re-send ONE live token to Angel — a token Angel stopped streaming while `live`
   * still lists it, which reconcile alone never re-sends. Runs inside the single-flight reconcile (the next run),
   * so it never races a plan, and goes through the broker's session-level resend (pins / ref counts untouched).
   * 'RESUBSCRIBED' only when the resend reached the session; 'NOT_LIVE' (no live slot) and 'NOT_SENT' (no
   * session / token not held / no resend) send nothing. Rejects when the session refuses.
   */
  async resubscribe(ref: Pick<InstrumentRef, 'exchange' | 'token'>): Promise<'RESUBSCRIBED' | 'NOT_LIVE' | 'NOT_SENT' | 'NOT_CONNECTED'> {
    const key = refKey(ref);
    this.resubAsked.add(key);
    this.resubResult.delete(key);
    try {
      await this.reconcile();
    } finally {
      this.resubAsked.delete(key);
    }
    const out = this.resubResult.get(key) ?? { result: 'NOT_LIVE' as const };
    this.resubResult.delete(key);
    if (out.error) throw out.error;
    return out.result;
  }

  private readonly resubAsked = new Set<string>();
  private readonly resubResult = new Map<string, { result: 'RESUBSCRIBED' | 'NOT_LIVE' | 'NOT_SENT' | 'NOT_CONNECTED'; reason?: string; error?: Error }>();

  /** Start one run now and mark it in flight until it settles (resolved or rejected). */
  private launch(): Promise<Allocation> {
    const run = this.reconcileOnce();
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.inFlight = settled;
    void settled.then(() => {
      if (this.inFlight === settled) this.inFlight = null;
    });
    return run;
  }

  /**
   * One plan-and-apply pass. If subscribe throws, `live` is unchanged, so the
   * next run retries the same subscriptions.
   */
  private async reconcileOnce(): Promise<Allocation> {
    const alloc = allocateSlots(this.d.registry.entries(), this.d.cap);
    const want = new Map(alloc.live.map((e) => [refKey(e.ref), e.ref] as const));
    const add = [...want].filter(([k]) => !this.live.has(k)).map(([, r]) => r);
    const remove = [...this.live].filter(([k]) => !want.has(k)).map(([k, r]) => [k, r] as const);
    const stillWatched = new Set(alloc.nearLive.map((e) => refKey(e.ref)));
    this.demotionsTotal += remove.filter(([k]) => stillWatched.has(k)).length;
    // Ops-manager resubscribe requests (resubscribe()), taken at plan time; sent after this run's plan is applied.
    const asked = [...this.resubAsked];
    for (const k of asked) this.resubAsked.delete(k);
    const wasLive = new Set(asked.filter((k) => this.live.has(k) && want.has(k)));
    if (remove.length > 0) await this.d.broker.unsubscribe(remove.map(([, r]) => r));
    if (add.length > 0) await this.d.broker.subscribe(add);
    this.live = want;
    this.current = alloc;
    for (const k of asked) {
      if (!wasLive.has(k)) {
        this.resubResult.set(k, { result: 'NOT_LIVE' });
        continue;
      }
      // The session-level resend (UserFeedManager.resendToken): an unpin/pin pair would send NOTHING to Angel
      // while a browser viewer still ref-counts the token. One failure is that caller's, not the run's.
      if (!this.d.broker.resend) {
        this.resubResult.set(k, { result: 'NOT_SENT', reason: 'broker has no session resend' });
        continue;
      }
      try {
        const r = await this.d.broker.resend(want.get(k)!);
        this.resubResult.set(k, r === 'RESENT' ? { result: 'RESUBSCRIBED' } : r === 'NOT_CONNECTED' ? { result: 'NOT_CONNECTED' } : { result: 'NOT_SENT', reason: r });
      } catch (err) {
        this.resubResult.set(k, { result: 'NOT_SENT', error: err instanceof Error ? err : new Error(String(err)) });
      }
    }
    return alloc;
  }

  metrics() {
    return {
      live: this.live.size,
      cap: this.d.cap,
      demotionsTotal: this.demotionsTotal,
      criticalOverflow: this.current.criticalOverflow.length,
      socketUp: this.socketUp,
    };
  }

  private onTick(t: TickData): void {
    const ref = t.exchange ? this.live.get(`${t.exchange}:${t.token}`) : this.byToken(t.token);
    if (!ref) return;
    const price: Price = {
      ref,
      ltp: t.ltp,
      at: Date.now(), // receipt time: the price is confirmed current NOW
      source: 'ws',
      volume: t.volume,
      oi: t.oi,
      ...tickExtras(t),
    };
    this.d.book.set(price);
    for (const fn of this.priceListeners) fn(price);
  }

  /** Fallback when a tick lacks its exchange: accept only an unambiguous token. */
  private byToken(token: string): InstrumentRef | undefined {
    const matches = [...this.live.values()].filter((r) => r.token === token);
    return matches.length === 1 ? matches[0] : undefined;
  }
}
