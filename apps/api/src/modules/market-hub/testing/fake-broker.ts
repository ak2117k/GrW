import type { TickData } from '../../../common/interfaces/broker-adapter.interface';
import type { FeedState } from '../../market-data/services/user-feed.types';
import type { HubBroker } from '../hub-broker';
import { refKey, type InstrumentRef } from '../hub.types';
import type { BrokerInterval, HubCandle } from '../candles/candle.types';
import type { OptionGreekRow } from '../chain/chain.types';

/** In-memory broker for hub tests: records calls, emits ticks/states on demand. */
export class FakeBroker implements HubBroker {
  readonly subscribed = new Set<string>();
  readonly quoteCalls: InstrumentRef[][] = [];
  readonly candleCalls: Array<{ ref: InstrumentRef; interval: BrokerInterval; from: Date; to: Date }> = [];
  candlesImpl: (ref: InstrumentRef, interval: BrokerInterval, from: Date, to: Date) => Promise<HubCandle[]> = async () => [];
  connected = false;
  quoteImpl: (refs: InstrumentRef[]) => Promise<Map<string, TickData>> = async (refs) =>
    new Map(refs.map((r) => [r.token, FakeBroker.tick(r.token, 100)]));
  private tickFns: Array<(t: TickData) => void> = [];
  private stateFns: Array<(s: FeedState) => void> = [];

  static tick(token: string, ltp: number, exchange?: string): TickData {
    return { token, symbol: token, ltp, open: 0, high: 0, low: 0, close: 0, volume: 0, timestamp: new Date(), exchange };
  }

  async connect(): Promise<void> {
    this.connected = true;
  }
  async subscribe(refs: InstrumentRef[]): Promise<void> {
    for (const r of refs) this.subscribed.add(refKey(r));
  }
  async unsubscribe(refs: InstrumentRef[]): Promise<void> {
    for (const r of refs) this.subscribed.delete(refKey(r));
  }
  readonly resendCalls: string[] = [];
  resendImpl: ((ref: InstrumentRef) => Promise<'RESENT' | 'NOT_HELD' | 'NO_SESSION' | 'NOT_CONNECTED'>) | null = null;
  async resend(ref: InstrumentRef): Promise<'RESENT' | 'NOT_HELD' | 'NO_SESSION' | 'NOT_CONNECTED'> {
    this.resendCalls.push(refKey(ref));
    if (this.resendImpl) return this.resendImpl(ref);
    return this.subscribed.has(refKey(ref)) ? 'RESENT' : 'NOT_HELD';
  }
  quotes(refs: InstrumentRef[]): Promise<Map<string, TickData>> {
    this.quoteCalls.push(refs);
    return this.quoteImpl(refs);
  }
  candles(ref: InstrumentRef, interval: BrokerInterval, from: Date, to: Date): Promise<HubCandle[]> {
    this.candleCalls.push({ ref, interval, from, to });
    return this.candlesImpl(ref, interval, from, to);
  }
  readonly greekCalls: Array<{ name: string; expiry: string }> = [];
  greeksImpl: (name: string, expiry: string) => Promise<OptionGreekRow[]> = async () => [];
  optionGreeks(name: string, expiry: string): Promise<OptionGreekRow[]> {
    this.greekCalls.push({ name, expiry });
    return this.greeksImpl(name, expiry);
  }
  onTick(fn: (t: TickData) => void): void {
    this.tickFns.push(fn);
  }
  onState(fn: (s: FeedState) => void): void {
    this.stateFns.push(fn);
  }
  emitTick(t: TickData): void {
    for (const fn of this.tickFns) fn(t);
  }
  emitState(s: FeedState): void {
    for (const fn of this.stateFns) fn(s);
  }
}
