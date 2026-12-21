import type { TradeTracker } from '@/hooks/useTradeTrackers';

export interface StockSellResult {
  status: 'SOLD' | 'WAITING' | 'REJECTED' | 'UNCERTAIN';
  qty: number;
  limitPrice: number;
  message: string;
}

/** The Sell button: the owner's NSE shares only. F&O positions have their own Exit button. */
export function canSellStock(t: Pick<TradeTracker, 'status' | 'kind' | 'exchange' | 'qty'>, role: string | null | undefined): boolean {
  return role === 'ADMIN' && t.status === 'OPEN' && t.kind === 'HOLDING' && t.qty > 0 && String(t.exchange ?? '').toUpperCase() === 'NSE';
}

export function sellResultText(r: StockSellResult): string {
  if (r.status === 'SOLD') return `Sold ${r.qty}`;
  if (r.status === 'WAITING') return `Order for ${r.qty} waiting at ₹${r.limitPrice} (${r.message})`;
  return r.status === 'REJECTED' ? `Refused: ${r.message}` : r.message;
}
