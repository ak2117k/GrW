import type { ReactNode } from 'react';
import { SymbolChartLink } from '../../components/common';

export const day = (d: string) =>
  new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
export const rupees = (x: number, decimals = 0) => `₹${Math.abs(x).toLocaleString('en-IN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
export const signed = (x: number) => `${x < 0 ? '−' : '+'}${rupees(x)}`;
export const colour = (x: number) => (x >= 0 ? 'text-emerald-400' : 'text-red-400');

export function Table({ heads, rows, empty }: { heads: string[]; rows: { key: string; cells: ReactNode[] }[]; empty: string }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-[var(--color-border-subtle)]">
      <table className="w-full text-sm">
        <thead className="bg-[var(--color-bg-secondary)] text-left text-xs text-[var(--color-text-muted)]">
          <tr>{heads.map((h) => <th key={h} className="whitespace-nowrap px-3 py-2">{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr><td colSpan={heads.length} className="px-3 py-8 text-center text-[var(--color-text-muted)]">{empty}</td></tr>
          )}
          {rows.map((r) => (
            <tr key={r.key} className="border-t border-[var(--color-border-subtle)]">
              {r.cells.map((c, i) => <td key={heads[i]} className="whitespace-nowrap px-3 py-2 tabular-nums">{c}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const name = (symbol: string) => <SymbolChartLink symbol={symbol} className="font-mono font-medium" />;

/** The server's own sentence about what went wrong. */
export const reason = (err: unknown) => {
  const told = (err as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
  return typeof told === 'string' ? told : err instanceof Error ? err.message : 'unknown error';
};
