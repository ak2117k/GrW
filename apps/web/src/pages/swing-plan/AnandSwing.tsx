import { useEffect, useState } from 'react';
import { type AnandSwingOverview, type AnandSwingPick, type AnandSwingTrade, getAnandSwing } from '../../services/swingPlan';
import { colour, day, name, rupees, signed, Table } from './swingPlanParts';

const RESULTS: Record<AnandSwingPick['result'], string> = {
  BUY: 'Bought',
  ALREADY_HOLDING: 'Already holding',
  SOLD_TODAY: 'Sold today, not bought again',
  FULL: 'Skipped: 20 trades are open',
  KILL_SWITCH: 'Skipped: kill switch is on',
  NO_SELLERS: 'Skipped: locked at the upper limit',
  LOW_CAP: 'Skipped: under ₹1,500 crore market cap',
};

function status(t: AnandSwingTrade) {
  if (t.state === 'HOLDING') return `${t.boughtBack ? 'Bought back, stop' : 'Stop'} ${rupees(t.stop ?? 0, 2)}`;
  if (t.state === 'WAITING') return `Booked. Buys back at ${rupees(t.buyBackAt ?? 0, 2)}`;
  if (t.state === 'PROFIT_LEFT_IN') return 'Sold, profit still in';
  return `Closed${t.closedDay ? ` ${day(t.closedDay)}` : ''}`;
}

export function AnandSwingView({ data }: { data: AnandSwingOverview }) {
  const total = data.trades.reduce((sum, t) => sum + t.profit, 0);
  const closed = data.trades.filter((t) => t.state === 'CLOSED');
  const won = closed.filter((t) => t.profit > 0).length;
  const last = data.scans[0];
  const picks = data.scans.flatMap((s) => s.picks.map((p) => ({ ...p, day: s.day })));
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-[var(--color-text-muted)]">
        Paper trades, {rupees(1_00_000)} each, bought about 15:10. Stop 20% down; locks +10%; buys back at +15%; ends at +300% or day 180.
      </p>
      {!data.on && <div className="rounded-lg bg-[var(--color-bg-tertiary)] px-4 py-2 text-sm">ANAND SWING is switched off.</div>}
      <p className="text-sm">
        Profit after charges <span className={colour(total)}>{signed(total)}</span>. Closed trades: {closed.length}, won {won}.
        {last && ` Last scan ${day(last.day)}: ${last.checked} companies${last.unread ? `, ${last.unread} could not be checked` : ''}.`}
      </p>
      <Table
        heads={['Stock', 'Bought on', 'Buy price', 'Last price', 'Day', 'Status', 'Profit left in', 'Profit']}
        empty="No trades yet."
        rows={data.trades.map((t) => ({
          key: t.id,
          cells: [name(t.symbol), day(t.buyDay), rupees(t.buy, 2), rupees(t.price, 2), `${t.days}/180`, status(t), t.keptIn ? rupees(t.keptIn) : '—', <span className={colour(t.profit)}>{signed(t.profit)}</span>],
        }))}
      />
      <Table
        heads={['Date', 'Signal', 'Price', 'What happened', '23 Dec MACD rules']}
        empty="No signals yet."
        rows={picks.map((p) => ({ key: `${p.day}${p.symbol}`, cells: [day(p.day), name(p.symbol), rupees(p.price, 2), RESULTS[p.result], p.macdRules ? 'Pass' : 'Fail'] }))}
      />
    </div>
  );
}

export function AnandSwing() {
  const [data, setData] = useState<AnandSwingOverview | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const load = () => getAnandSwing().then((d) => { setData(d); setFailed(false); }, () => setFailed(true));
    void load();
    const t = window.setInterval(load, 60_000);
    return () => window.clearInterval(t);
  }, []);
  if (data) return <>{failed && <p role="alert" className="text-sm text-red-300">Could not refresh. These figures may be old.</p>}<AnandSwingView data={data} /></>;
  return <p className="text-sm text-[var(--color-text-muted)]">{failed ? 'Could not load ANAND SWING.' : 'Loading…'}</p>;
}
