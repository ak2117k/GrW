import api from './api';

/** Mirrors apps/api/src/modules/portfolio/services/zone-check.service.ts. */
export interface ZoneCheckRow {
  id: string;
  book: 'live' | 'paper';
  symbol: string;
  entryTime: string | null;
  status: 'OPEN' | 'CLOSED';
  agreed: boolean;
  actualPnl: number | null;
  zonePnl: number | null;
  zoneExit: string | null;
}

export async function getZoneCheck(): Promise<ZoneCheckRow[]> {
  const { data } = await api.get<{ trades: ZoneCheckRow[] }>('/portfolio/zone-check');
  return data.trades;
}

/** Closed trades with both results known, so every total covers the same trades. */
export function zoneTotals(rows: ZoneCheckRow[]) {
  const done = rows.filter((r) => r.actualPnl !== null && r.zonePnl !== null);
  const sum = (xs: ZoneCheckRow[], k: 'actualPnl' | 'zonePnl') => xs.reduce((t, r) => t + (r[k] ?? 0), 0);
  const yes = done.filter((r) => r.agreed);
  const no = done.filter((r) => !r.agreed);
  return { count: done.length, actual: sum(done, 'actualPnl'), zone: sum(done, 'zonePnl'), agreed: { n: yes.length, pnl: sum(yes, 'actualPnl') }, against: { n: no.length, pnl: sum(no, 'actualPnl') } };
}
