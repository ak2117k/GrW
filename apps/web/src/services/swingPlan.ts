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

/** Real-money settings. Amounts in rupees. */
export interface SwingPlanSettings {
  mode: 'OFF' | 'BUTTON' | 'AUTO';
  paused: boolean;
  perTrade: number;
  maxTotal: number;
  maxPerDay: number;
  keepFree: number;
  dailyLoss: number;
}

export interface SwingPlanSettingsInfo {
  settings: SwingPlanSettings;
  /** The server's master lock: real buying can't be turned on. */
  locked: boolean;
  autoAllowed: boolean;
  /** Money in open real trades, and how many there are. */
  used: number;
  trades: number;
  lastChange: { at: string; before: Partial<SwingPlanSettings>; after: Partial<SwingPlanSettings> } | null;
}

export async function getSwingPlanSettings(): Promise<SwingPlanSettingsInfo> {
  return (await api.get<SwingPlanSettingsInfo>('/swing-plan/settings')).data;
}

/** A change that raises the risk is not saved until `confirmed`; the answer lists those changes. */
export async function saveSwingPlanSettings(settings: SwingPlanSettings, confirmed: boolean): Promise<{ saved: boolean; confirm?: string[] }> {
  return (await api.put<{ saved: boolean; confirm?: string[] }>('/swing-plan/settings', { settings, confirmed })).data;
}

export interface SwingPlanRealTrade {
  id: string;
  symbol: string;
  buyDay: string;
  qty: number;
  sold: number;
  buy: number;
  /** The paper trade of the same signal, when there is one. */
  paperBuy: number | null;
  stop: number;
  stopSet: boolean;
  /** The selling price, or the latest close while open. */
  price: number;
  /** Results after charges. */
  percent: number;
  paperPercent: number | null;
  profit: number;
  exitDay: string | null;
  reason: 'STOP' | 'DAY_120' | 'KILL_SWITCH' | 'OWNER' | null;
}

export async function getSwingPlanRealTrades(): Promise<SwingPlanRealTrade[]> {
  return (await api.get<SwingPlanRealTrade[]>('/swing-plan/real')).data;
}

/** ANAND SWING: paper only. */
export interface AnandSwingTrade {
  id: string;
  symbol: string;
  buyDay: string;
  buy: number;
  price: number;
  /** Trading days since the first buy, out of 180. */
  days: number;
  state: 'HOLDING' | 'WAITING' | 'PROFIT_LEFT_IN' | 'CLOSED';
  stop: number | null;
  buyBackAt: number | null;
  boughtBack: boolean;
  /** Booked profit still invested, in rupees. */
  keptIn: number;
  closedDay: string | null;
  /** Rupees after charges. */
  profit: number;
}

export interface AnandSwingPick {
  symbol: string;
  price: number;
  result: 'BUY' | 'ALREADY_HOLDING' | 'SOLD_TODAY' | 'FULL' | 'KILL_SWITCH' | 'NO_SELLERS' | 'LOW_CAP';
  macdRules: boolean;
}

export interface AnandSwingOverview {
  on: boolean;
  scans: { day: string; checked: number; unread: number; picks: AnandSwingPick[] }[];
  trades: AnandSwingTrade[];
}

export async function getAnandSwing(): Promise<AnandSwingOverview> {
  return (await api.get<AnandSwingOverview>('/swing-plan/anand')).data;
}
