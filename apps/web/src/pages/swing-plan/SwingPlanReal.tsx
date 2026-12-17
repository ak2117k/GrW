import { useEffect, useState } from 'react';
import { getSwingPlanRealTrades, type SwingPlanRealTrade } from '../../services/swingPlan';
import { colour, day, name, rupees, signed, Table } from './swingPlanParts';

const REASONS = { STOP: 'Stop (20%)', DAY_120: 'Day 120', KILL_SWITCH: 'Kill switch', OWNER: 'Sold by you' };
const percent = (x: number | null) => (x === null ? '—' : <span className={colour(x)}>{`${x < 0 ? '−' : '+'}${Math.abs(x).toFixed(1)}%`}</span>);

function status(t: SwingPlanRealTrade) {
  if (t.exitDay) return `${t.reason ? REASONS[t.reason] : 'Sold'}, ${day(t.exitDay)}`;
  return t.stopSet ? `Stop ${rupees(t.stop, 2)}` : <span className="font-semibold text-red-400">NO STOP</span>;
}

/** Real trades next to their paper twins, in percent because the amounts differ. */
export function RealTradesTable({ trades }: { trades: SwingPlanRealTrade[] }) {
  return (
    <Table
      heads={['Stock', 'Bought on', 'Shares', 'Real buy', 'Paper buy', 'Difference', 'Last / sold at', 'Real result', 'Paper result', 'Real profit', 'Status']}
      empty="No real trades yet."
      rows={trades.map((t) => ({
        key: t.id,
        cells: [
          name(t.symbol), day(t.buyDay), t.sold && !t.exitDay ? `${t.qty - t.sold} of ${t.qty} left` : t.qty, rupees(t.buy, 2), t.paperBuy === null ? '—' : rupees(t.paperBuy, 2),
          t.paperBuy === null ? '—' : `${t.buy < t.paperBuy ? '−' : '+'}${Math.abs((t.buy / t.paperBuy - 1) * 100).toFixed(1)}%`,
          rupees(t.price, 2), percent(t.percent), percent(t.paperPercent), <span className={colour(t.profit)}>{signed(t.profit)}</span>, status(t),
        ],
      }))}
    />
  );
}

export function SwingPlanReal() {
  const [trades, setTrades] = useState<SwingPlanRealTrade[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    getSwingPlanRealTrades().then(setTrades, () => setFailed(true));
  }, []);
  if (trades) return <RealTradesTable trades={trades} />;
  return <p className="text-sm text-[var(--color-text-muted)]">{failed ? 'Could not load the real trades.' : 'Loading…'}</p>;
}
