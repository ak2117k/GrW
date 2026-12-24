import api from './api';

/** Shares are fractions of the buy price: 0.2 is 20%. */
export interface ExitRule {
  stop: number;
  target: number | null;
  maxDays: number;
  lock: { at: number; to: number } | null;
  trail: { from: number; by: number } | null;
  buyBack: { at: number; stop: number } | null;
}
/** Rupees after charges, at ₹1,00,000 a trade. */
export interface ScreenerResult { trades: number; won: number; open: number; total: number; average: number; worst: number; withoutBest2: number; older: number; newer: number; mostOpen: number; noPrice: number }
export interface TestedExit { id: number; rule: ExitRule; result: ScreenerResult }
export interface SignalDifference { day: string; symbol: string; why: string }
export interface ScreenerAdvice { ruleId: number; rule: ExitRule; confidence: number; why: string; verdict: string; differences: string; risks: string; suggestions: { change: string; why: string }[]; at: string }

export interface ScreenerReport {
  at: string;
  /** The rules on Chartink changed after it was made. */
  outdated: boolean;
  from: string;
  to: string;
  rule: ExitRule;
  chartink: ScreenerResult;
  app: ScreenerResult | null;
  options: TestedExit[];
  typical: number;
  tried: number;
  others: { average: number; trades: number } | null;
  onlyChartink: SignalDifference[];
  onlyApp: SignalDifference[];
  /** Company figures differ today; Chartink's answer was used. */
  disagree: SignalDifference[];
  unchecked: string[];
  unknown: number;
  leftOut: number;
  signals: { chartink: number; app: number | null };
  advice: ScreenerAdvice | null;
}

export interface ScreenerTrade {
  id: string;
  symbol: string;
  buyDay: string;
  buy: number;
  price: number;
  days: number;
  maxDays: number;
  state: 'HOLDING' | 'WAITING' | 'PROFIT_LEFT_IN' | 'CLOSED';
  stop: number | null;
  target: number | null;
  buyBackAt: number | null;
  why: 'STOP' | 'TARGET' | 'TIME' | 'KILL_SWITCH' | null;
  keptIn: number;
  closedDay: string | null;
  profit: number;
}
export interface ScreenerPick { symbol: string; price: number; result: 'BUY' | 'ALREADY_HOLDING' | 'SOLD_TODAY' | 'FULL' | 'KILL_SWITCH' | 'NO_SELLERS' | 'NO_PRICE' }
export type ScreenerStatus = 'OFF' | 'RUNNING' | 'RULES_CHANGED';

export interface ScreenerDetail {
  id: string;
  slug: string;
  name: string;
  status: ScreenerStatus;
  rule: ExitRule | null;
  rules: string[];
  report: ScreenerReport | null;
  scans: { day: string; picks: ScreenerPick[] }[];
  trades: ScreenerTrade[];
}
export interface ScreenerOverview {
  link: { connected: boolean; email: string | null; lastError: string | null };
  screeners: { id: string; slug: string; name: string; source: string; status: ScreenerStatus }[];
}

const BASE = '/swing-plan/screeners';
/** Chartink is asked slowly, and the AI thinks for minutes. */
const SLOW = { timeout: 180_000 };
const AI = { timeout: 300_000 };

export const getScreeners = async () => (await api.get<ScreenerOverview>(BASE)).data;
export const linkChartink = async (email: string, password: string) => (await api.post<ScreenerOverview>(`${BASE}/link`, { email, password }, SLOW)).data;
export const unlinkChartink = async () => (await api.delete<ScreenerOverview>(`${BASE}/link`)).data;
export const refreshScreeners = async () => (await api.post<ScreenerOverview>(`${BASE}/refresh`, {}, SLOW)).data;
export const addScreener = async (link: string) => (await api.post<ScreenerOverview & { id: string }>(`${BASE}/add`, { link }, SLOW)).data;
export const getScreener = async (id: string) => (await api.get<ScreenerDetail>(`${BASE}/${id}`)).data;
export const getMatches = async (id: string) => (await api.get<{ at: string; symbols: string[] }>(`${BASE}/${id}/matches`, SLOW)).data;
export const makeReport = async (id: string, rule?: ExitRule) => (await api.post<ScreenerDetail>(`${BASE}/${id}/report`, { rule }, SLOW)).data;
export const askAi = async (id: string) => (await api.post<ScreenerDetail>(`${BASE}/${id}/advice`, {}, AI)).data;
export const startScreener = async (id: string, rule: ExitRule) => (await api.post<ScreenerDetail>(`${BASE}/${id}/start`, { rule }, SLOW)).data;
export const stopScreener = async (id: string) => (await api.post<ScreenerDetail>(`${BASE}/${id}/stop`)).data;
