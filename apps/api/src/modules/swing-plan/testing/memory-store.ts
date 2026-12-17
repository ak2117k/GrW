import type { EveningReport, SwingDay, SwingSignal, SwingStore, SwingTrade } from '../domain/plan.types';
import type { Series } from '../domain/types';

/** SwingStore in memory, for tests and scripts/swing-plan-replay.ts. */
export class MemoryStore implements SwingStore {
  days: SwingDay[] = [];
  signals: SwingSignal[] = [];
  trades: SwingTrade[] = [];
  series = new Map<string, Series>();
  profit = new Map<string, number>();

  async lastDay() { return this.days.length ? this.days[this.days.length - 1].day : null; }
  async daysAfter(day: string) { return this.days.filter((d) => d.day > day).length; }
  async openTrades() { return this.trades.filter((t) => !t.exitDay).map((t) => ({ ...t })); }
  async waitingSignals() { return this.signals.filter((s) => s.result === 'BUY' && !s.settled).map((s) => ({ ...s })); }
  async profits(_day: string) { return this.profit; }
  async *seriesBatches() { yield [...this.series.values()]; }
  async rename(from: string, to: string) {
    const s = this.series.get(from);
    if (!s || this.series.has(to)) return;
    this.series.delete(from);
    this.series.set(to, Object.assign(s, { symbol: to }));
    for (const x of [...this.signals, ...this.trades]) if (x.symbol === from) x.symbol = to;
    const p = this.profit.get(from);
    if (p !== undefined) this.profit.set(to, p);
  }
  async saveSeries(batch: Series[]) { for (const s of batch) this.series.set(s.symbol, s); }
  async addSignal(s: Omit<SwingSignal, 'id'>) { this.signals.push({ ...s, id: `${s.day} ${s.symbol}` }); }
  async saveSignal(s: SwingSignal) { Object.assign(this.signals.find((x) => x.id === s.id)!, s); }
  async addTrade(t: Omit<SwingTrade, 'id'>) { this.trades.push({ ...t, id: t.signalId }); }
  async saveTrade(t: SwingTrade) {
    const saved = this.trades.find((x) => x.id === t.id)!;
    if (!saved.exitDay) Object.assign(saved, t);
  }
  async addDay(d: SwingDay) { this.days.push(d); }
  async report(day: string): Promise<EveningReport> {
    return {
      day: this.days.find((d) => d.day === day)!,
      signals: this.signals.filter((s) => s.day === day),
      sold: this.trades.filter((t) => t.exitDay === day),
      open: await this.openTrades(),
    };
  }
}
