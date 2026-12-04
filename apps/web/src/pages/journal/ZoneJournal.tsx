import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Badge, EmptyState, LoadingSkeleton, PnLDisplay } from '@/components/common';
import { getZoneCheck, zoneTotals } from '@/services/zoneCheck';
import { cn } from '@/utils/cn';

const BOOKS = [
  { key: 'all', label: 'All' },
  { key: 'live', label: 'Live' },
  { key: 'paper', label: 'Paper' },
] as const;

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '--';

/** Journal → Zones: is the zone method working? Did the zones back each trade, and would the zone exit have done better. */
export default function ZoneJournal() {
  const q = useQuery({ queryKey: ['portfolio', 'zone-check'], queryFn: getZoneCheck, refetchInterval: 60_000 });
  const [book, setBook] = useState<(typeof BOOKS)[number]['key']>('all');
  const rows = useMemo(() => (q.data ?? []).filter((r) => book === 'all' || r.book === book), [q.data, book]);
  const t = useMemo(() => zoneTotals(rows), [rows]);

  if (q.isLoading) return <LoadingSkeleton />;
  if (q.isError) return <EmptyState title="Could not load the zone results" description="It will retry automatically." />;
  if (!q.data?.length) return <EmptyState title="No trades checked yet" description="Each new trade appears here with its zones, and its result once it closes." />;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label={`Actual result (${t.count} closed)`} value={t.actual} />
        <Stat label="With zone exits" value={t.zone} />
        <Stat label={`Zones agreed (${t.agreed.n})`} value={t.agreed.pnl} />
        <Stat label={`Zones did not agree (${t.against.n})`} value={t.against.pnl} />
      </div>
      <div className="flex gap-2">
        {BOOKS.map((b) => (
          <button
            key={b.key}
            onClick={() => setBook(b.key)}
            className={cn('rounded-full border px-3 py-1 text-xs', book === b.key ? 'border-blue-400 bg-blue-500/10 text-blue-300' : 'border-gray-700 text-gray-400 hover:text-gray-200')}
          >
            {b.label}
          </button>
        ))}
      </div>
      <div className="overflow-x-auto rounded-lg border border-gray-800">
        <table className="w-full min-w-[720px] text-left text-xs">
          <thead className="bg-gray-900/60 text-[10px] uppercase tracking-wider text-gray-500">
            <tr>
              <th className="px-3 py-2">Entry</th>
              <th className="px-3 py-2">Symbol</th>
              <th className="px-3 py-2">Zones at entry</th>
              <th className="px-3 py-2 text-right">Actual</th>
              <th className="px-3 py-2 text-right">With zone exit</th>
              <th className="px-3 py-2">Zone exit</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-gray-800 text-gray-200">
                <td className="px-3 py-2">{when(r.entryTime)}</td>
                <td className="px-3 py-2">
                  <div className="font-medium">{r.symbol}</div>
                  <div className="text-[10px] text-gray-500">{r.book === 'live' ? 'Live' : 'Paper'}</div>
                </td>
                <td className="px-3 py-2"><Badge size="sm" variant={r.agreed ? 'success' : 'neutral'} label={r.agreed ? 'Agreed' : 'Did not agree'} /></td>
                <td className="px-3 py-2 text-right">{r.actualPnl === null ? 'Open' : <PnLDisplay value={r.actualPnl} size="sm" />}</td>
                <td className="px-3 py-2 text-right">{r.zonePnl === null ? '--' : <PnLDisplay value={r.zonePnl} size="sm" />}</td>
                <td className="px-3 py-2 text-gray-400">{r.zoneExit ?? (r.status === 'OPEN' ? 'Not yet' : 'Never: same as actual')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-gray-800 bg-gray-900/40 px-3 py-2">
      <div className="text-[10px] uppercase tracking-wider text-gray-500">{label}</div>
      <PnLDisplay value={value} />
    </div>
  );
}
