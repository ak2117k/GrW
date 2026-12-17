import type { SwingPlanOrder, SwingPlanRealTrade } from '@prisma/client';
import { DEFAULT_SETTINGS, type LiveSettings } from '../live-limits';
import type { NewOrder, OrderPatch, TradePatch } from '../swing-live.repository';

/** The real-money tables in memory, for tests. */
export class FakeLiveRepo {
  saved: LiveSettings | null | Error = { ...DEFAULT_SETTINGS, mode: 'BUTTON' };
  signals = [{ id: 'sig1', day: '20261217', symbol: 'ABC', close: 412.5, result: 'BUY', settled: false, choice: null as string | null }];
  orders: SwingPlanOrder[] = [];
  trades: SwingPlanRealTrade[] = [];
  values = new Map<string, number>();
  now = () => new Date();

  async settings() {
    if (this.saved instanceof Error) throw this.saved;
    return this.saved;
  }
  async signal(id: string) { return this.signals.find((s) => s.id === id) ?? null; }
  async setChoice(id: string, choice: string) { this.signals.find((s) => s.id === id)!.choice = choice; }
  async claim(o: NewOrder) {
    if (this.orders.some((x) => x.key === o.key)) return null;
    const row = { brokerOrderId: null, note: null, fillQty: 0, fillPrice: null, version: 'v', status: 'CLAIMED', createdAt: this.now(), updatedAt: this.now(), id: `o${this.orders.length + 1}`, ...o } as unknown as SwingPlanOrder;
    this.orders.push(row);
    return { ...row };
  }
  async hasOrder(signalId: string) { return this.orders.some((o) => o.signalId === signalId); }
  async unsettled() { return this.orders.filter((o) => ['CLAIMED', 'PLACED', 'UNCERTAIN'].includes(o.status)).map((o) => ({ ...o })); }
  async updateOrder(id: string, patch: OrderPatch) {
    const row = (this.orders.find((o) => o.id === id)!);
    if (!['CLAIMED', 'PLACED', 'UNCERTAIN'].includes(row.status)) return false;
    Object.assign(row, patch);
    return true;
  }
  async fillBuy(o: SwingPlanOrder, qty: number, price: number, stop: number) {
    if (!(await this.updateOrder(o.id, { status: qty < o.qty ? 'PARTIAL' : 'FILLED', fillQty: qty, fillPrice: price }))) return null;
    const trade = { id: o.signalId, version: 'v', symbol: o.symbol, tradingsymbol: o.tradingsymbol, token: o.token, tick: o.tick, buyDay: o.day, qty, buy: price, sold: 0, soldValue: 0, stopId: null, stopPrice: stop, stopOk: false, killSale: false, fallFactor: 1, exitDay: null, reason: null, createdAt: this.now(), updatedAt: this.now() };
    this.trades.push(trade);
    return trade;
  }
  async trade(id: string) { const t = this.trades.find((x) => x.id === id); return t ? { ...t } : null; }
  async updateTrade(id: string, patch: TradePatch) {
    const t = this.trades.find((x) => x.id === id && !x.exitDay);
    if (t) Object.assign(t, patch);
    return !!t;
  }
  async ordersOf(id: string) { return this.orders.filter((o) => o.signalId === id); }
  async fillSell(o: SwingPlanOrder, qty: number, price: number) {
    if (!(await this.updateOrder(o.id, { status: qty < o.qty ? 'PARTIAL' : 'FILLED', fillQty: qty, fillPrice: price }))) return null;
    return this.recordSale(o.signalId, qty, price, o.via, o.day);
  }
  async recordSale(id: string, qty: number, price: number, reason: string, day: string) {
    const t = this.trades.find((x) => x.id === id && !x.exitDay);
    if (!t) return null;
    t.sold += qty;
    t.soldValue += qty * price;
    if (t.sold >= t.qty) Object.assign(t, { exitDay: day, reason });
    return { ...t };
  }
  /** Set by a test: 0.5 after a 1:2 split. */
  factor = 1;
  async splitFacts(t: SwingPlanRealTrade) {
    const o = this.orders.find((x) => x.signalId === t.id && x.side === 'BUY');
    return o && { factor: this.factor, fillPrice: o.fillPrice!, fillQty: o.fillQty, symbol: this.signals.find((s) => s.id === t.id)!.symbol };
  }
  processedAfter = 0;
  async daysAfter() { return this.processedAfter; }
  async openTrades() { return this.trades.filter((t) => !t.exitDay); }
  async closedOn(day: string) { return this.trades.filter((t) => t.exitDay === day); }
  async buysOn(day: string) { return this.orders.filter((o) => o.side === 'BUY' && o.day === day && !['REJECTED', 'CANCELLED', 'FAILED'].includes(o.status)).length; }
  async lastChange() { return null; }
  async provenBuys() { return { buttonBuys: 0, sales: 0 }; }
  async tradedValues() { return this.values; }
}
