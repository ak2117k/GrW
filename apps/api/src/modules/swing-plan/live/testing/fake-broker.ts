import type { GttStop } from '../../../auto-execution/services/per-user-broker-session.factory';
import { type BrokerOrder, type Placement, type StopState, SwingBroker } from '../swing-broker';

interface Rule extends GttStop { id: string; state: StopState }

/** An Angel One account in memory. Set a field to make it refuse, stay silent, or be unclear. */
export class FakeBroker {
  rules: Rule[] = [];
  book: Record<string, unknown>[] = [];
  held: Map<string, number> | null = new Map();
  cash: number | null = 5_00_000;
  /** How it answers a new stop, a new order, and whether it cancels. */
  stops: 'OK' | 'REFUSE' | 'UNCLEAR' | 'UNCLEAR_LOST' = 'OK';
  orderAnswer: 'OK' | 'REFUSE' | 'UNCLEAR' = 'OK';
  cancels = true;
  silent = false;
  sent: (BrokerOrder & { tag: string })[] = [];
  private n = 0;

  async createStop(stop: GttStop): Promise<Placement> {
    if (this.stops === 'REFUSE') return { status: 'REJECTED', message: 'not allowed today' };
    const id = `G${++this.n}`;
    if (this.stops !== 'UNCLEAR_LOST') this.rules.push({ ...stop, id, state: 'ACTIVE' });
    return this.stops === 'OK' ? { status: 'PLACED', orderId: id } : { status: 'UNCERTAIN', message: '{}' };
  }
  async cancelStop(id: string) {
    const rule = this.rules.find((r) => r.id === id);
    if (rule?.state === 'ACTIVE' && this.cancels) rule.state = 'GONE';
  }
  async stopState(id: string) {
    const rule = this.rules.find((r) => r.id === id);
    return this.silent || !rule ? { state: 'UNKNOWN' as StopState, qty: null } : { state: rule.state, qty: rule.qty };
  }
  async findStop(token: string, qty: number, trigger: number) {
    if (this.silent) return undefined;
    return this.active().find((r) => r.token === token && r.qty === qty && r.trigger === trigger)?.id ?? null;
  }
  /** The price fell past the stop: Angel One has sent its sale to the exchange, where it waits unfilled. */
  fire(over: Record<string, unknown> = {}) {
    const rule = this.active()[0];
    rule.state = 'FIRED';
    this.book.push({ orderid: `X${this.book.length + 1}`, ordertag: '', status: 'open', symboltoken: rule.token, transactiontype: 'SELL', quantity: rule.qty, filledshares: 0, price: rule.limit, ...over });
  }
  active() { return this.rules.filter((r) => r.state === 'ACTIVE'); }

  async place(o: BrokerOrder, tag: string, lastCheck: () => Promise<string | null>): Promise<Placement> {
    const no = await lastCheck();
    if (no) return { status: 'NOT_SENT', message: no };
    this.sent.push({ ...o, tag });
    if (this.orderAnswer === 'REFUSE') return { status: 'REJECTED', message: 'RMS: blocked' };
    if (this.orderAnswer === 'UNCLEAR') return { status: 'UNCERTAIN', message: '{}' };
    const orderid = `A${++this.n}`;
    this.book.push({ orderid, ordertag: tag, status: 'open', symboltoken: o.token, transactiontype: o.side, quantity: o.qty, filledshares: 0 });
    return { status: 'PLACED', orderId: orderid };
  }
  placeAndFind = SwingBroker.prototype.placeAndFind;
  /** Changes the latest order with this side. */
  fill(side: 'BUY' | 'SELL', over: Record<string, unknown>) {
    Object.assign([...this.book].reverse().find((r) => r.transactiontype === side)!, over);
  }
  async orders() { return this.silent ? null : this.book; }
  async cancel(id: string) {
    const row = this.book.find((r) => r.orderid === id);
    if (row?.status === 'open' && this.cancels) row.status = 'cancelled';
  }
  async shares() { return this.held; }
  async freeCash() { return this.cash; }
  series = 'EQ';
  async instrument(symbol: string) { return { token: this.series === 'EQ' ? '11' : '12', tradingsymbol: `${symbol}-${this.series}`, tick: 0.05 }; }
}
