import { type ReactNode, useState } from 'react';
import clsx from 'clsx';
import { useSwingPlan } from '../../hooks/useSwingPlan';
import type { SwingPlanOverview, SwingPlanSignal, SwingPlanTrade } from '../../services/swingPlan';
import { Screeners } from './Screeners';
import { SwingPlanReal } from './SwingPlanReal';
import { SwingPlanSettings } from './SwingPlanSettings';
import { colour, day, name, rupees, signed, Table } from './swingPlanParts';

const PER_TRADE = 1_00_000;
/** Below this many closed trades the win rate says little. */
const ENOUGH_TRADES = 30;

const RESULTS: Record<SwingPlanSignal['result'], string> = {
  BUY: 'Buy at the next open',
  WEAK_MARKET: 'Skipped: weak market',
  ALREADY_HOLDING: 'Already holding',
  PROFIT_UNKNOWN: 'Profit not known',
  WEAK_OPEN: 'Skipped: opened more than 2% down',
  NOT_TRADED: 'Cancelled: not bought within 5 days',
};
const REASONS = { STOP: 'Stop (20%)', DAY_120: 'Day 120', KILL_SWITCH: 'Kill switch' };

function Tile({ label, note, children }: { label: string; note?: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] px-4 py-3">
      <div className="text-xs text-[var(--color-text-muted)]">{label}</div>
      <div className="text-xl font-semibold tabular-nums">{children}</div>
      {note && <div className="text-xs text-[var(--color-text-muted)]">{note}</div>}
    </div>
  );
}

const profit = (t: SwingPlanTrade) => <span className={clsx('font-semibold', colour(t.profit))}>{signed(t.profit)}</span>;

type Tab = 'today' | 'open' | 'closed' | 'skipped' | 'real' | 'screeners' | 'settings';

export function SwingPlanView({ data, initialTab = 'today' }: { data: SwingPlanOverview; initialTab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const { last } = data;
  const buying = data.strong && !data.killSwitch;
  const open = data.trades.filter((t) => !t.exitDay);
  const closed = data.trades.filter((t) => t.exitDay);
  const total = data.trades.reduce((sum, t) => sum + t.profit, 0);
  const wins = closed.filter((t) => t.profit > 0).length;
  const tabs: [Tab, string][] = [
    ['today', `Latest signals (${data.today.length})`],
    ['open', `Open trades (${open.length})`],
    ['closed', `Closed trades (${closed.length})`],
    ['skipped', 'Skipped'],
    ['real', 'Real trades'],
    ['screeners', 'Screeners'],
    ['settings', 'Settings'],
  ];

  return (
    <div className="flex flex-col gap-4 p-6 text-[var(--color-text-primary)]">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold">Swing Plan</h1>
          <p className="text-sm text-[var(--color-text-muted)]">Paper trades, {rupees(PER_TRADE)} each. Sells at 20% down or on day 120.</p>
        </div>
        {last && <span className="text-sm text-[var(--color-text-muted)]">Prices up to {day(last.day)}</span>}
      </div>

      {!data.on && <div className="rounded-lg bg-[var(--color-bg-tertiary)] px-4 py-2 text-sm">The swing plan is switched off.</div>}
      {data.on && data.stale && (
        <div role="alert" className="rounded-lg bg-red-600/20 px-4 py-2 text-sm text-red-300">
          The data is old: {last ? `the last day read is ${day(last.day)}` : 'no prices are loaded yet'}. Don&apos;t buy from this page until it updates.
        </div>
      )}

      {data.killSwitch && (
        <div role="alert" className="rounded-lg bg-red-600/20 px-4 py-2 text-sm text-red-300">The kill switch is on. Don&apos;t buy.</div>
      )}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Tile label="Market strength" note={last ? `${last.above.toLocaleString('en-IN')} of ${last.total.toLocaleString('en-IN')} stocks` : undefined}>
          {last && last.total ? `${Math.round((last.above / last.total) * 100)}%` : '—'}{' '}
          {last && <span className={clsx('text-sm', buying ? 'text-emerald-400' : 'text-red-400')}>{buying ? 'BUY allowed' : "DON'T BUY"}</span>}
        </Tile>
        <Tile label="Open" note={`${rupees(open.length * PER_TRADE)} in use`}>{open.length}</Tile>
        <Tile label="Closed">{closed.length}</Tile>
        <Tile label="Win rate" note={closed.length < ENOUGH_TRADES ? 'Too early to judge' : undefined}>{closed.length ? `${Math.round((100 * wins) / closed.length)}%` : '—'}</Tile>
        <Tile label="Profit, after charges" note="Open and closed trades"><span className={colour(total)}>{signed(total)}</span></Tile>
      </div>

      <div role="tablist" className="flex flex-wrap gap-2">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={clsx('rounded px-3 py-1.5 text-sm', tab === id ? 'bg-[var(--color-accent-blue)] text-white' : 'bg-[var(--color-bg-tertiary)] text-[var(--color-text-secondary)]')}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'today' && (
        <Table heads={['Stock', 'Close', 'What to do']} empty="No stocks passed the rules." rows={data.today.map((s) => ({ key: s.id, cells: [name(s.symbol), rupees(s.close, 2), s.result === 'BUY' && data.killSwitch ? 'Kill switch is on' : RESULTS[s.result]] }))} />
      )}
      {tab === 'open' && (
        <Table
          heads={['Stock', 'Bought on', 'Buy price', 'Stop', 'Last close', 'Day', 'Profit']}
          empty="No open trades."
          rows={open.map((t) => ({
            key: t.id,
            cells: [<>{name(t.symbol)}{t.split && <span className="ml-2 text-xs text-[var(--color-text-muted)]">price adjusted for a split</span>}</>, day(t.buyDay), rupees(t.buy, 2), rupees(t.stop, 2), rupees(t.price, 2), `${t.held}/120`, profit(t)],
          }))}
        />
      )}
      {tab === 'closed' && (
        <Table
          heads={['Stock', 'Bought on', 'Buy price', 'Sold on', 'Sell price', 'Why', 'Profit']}
          empty="No closed trades yet."
          rows={closed.map((t) => ({ key: t.id, cells: [name(t.symbol), day(t.buyDay), rupees(t.buy, 2), t.exitDay ? day(t.exitDay) : '', rupees(t.price, 2), t.reason ? REASONS[t.reason] : '', profit(t)] }))}
        />
      )}
      {tab === 'skipped' && (
        <Table heads={['Date', 'Stock', 'Close', 'Why']} empty="Nothing skipped yet." rows={data.skipped.map((s) => ({ key: s.id, cells: [day(s.day), name(s.symbol), rupees(s.close, 2), RESULTS[s.result]] }))} />
      )}
      {tab === 'real' && <SwingPlanReal />}
      {tab === 'screeners' && <Screeners />}
      {tab === 'settings' && <SwingPlanSettings />}
    </div>
  );
}

export default function SwingPlanPage() {
  const { data, error } = useSwingPlan();
  if (data) return <SwingPlanView data={data} />;
  return <div className="p-6 text-[var(--color-text-muted)]">{error ? `Could not load the swing plan: ${error}` : 'Loading…'}</div>;
}
