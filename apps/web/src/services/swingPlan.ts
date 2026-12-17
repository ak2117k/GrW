import api from './api';

export interface SwingPlanSignal {
  id: string;
  /** Days are YYYYMMDD. */
  day: string;
  symbol: string;
  close: number;
  result: 'BUY' | 'WEAK_MARKET' | 'ALREADY_HOLDING' | 'PROFIT_UNKNOWN' | 'WEAK_OPEN' | 'NOT_TRADED';
}

export interface SwingPlanTrade {
  id: string;
  symbol: string;
  buyDay: string;
  buy: number;
  stop: number;
  /** The selling price, or the latest close while open. */
  price: number;
  /** Trading days held, out of 120. */
  held: number;
  /** Rupees after charges, at ₹1,00,000 a trade. */
  profit: number;
  exitDay: string | null;
  reason: 'STOP' | 'DAY_120' | 'KILL_SWITCH' | null;
  split: boolean;
}

export interface SwingPlanOverview {
  on: boolean;
  last: { day: string; above: number; total: number; processedAt: string } | null;
  killSwitch: boolean;
  strong: boolean;
  stale: boolean;
  today: SwingPlanSignal[];
  skipped: SwingPlanSignal[];
  trades: SwingPlanTrade[];
}

export async function getSwingPlan(): Promise<SwingPlanOverview> {
  return (await api.get<SwingPlanOverview>('/swing-plan')).data;
}
