import { paperProfit, STOP } from '../domain/exits';
import type { EveningReport, SwingTrade } from '../domain/plan.types';
import { MIN_STRENGTH } from '../domain/strength';

/** One stock in the morning check. `open` is null when the price could not be read. */
export interface MorningCheck { symbol: string; close: number; open: number | null; verdict: 'BUY' | 'SKIP' | 'UNKNOWN' }

export const TITLE = 'SWING PLAN (PAPER)';
const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** "20261217" -> "17 Dec 2026". */
export const dayText = (d: string) => `${+d.slice(6)} ${MONTHS[+d.slice(4, 6) - 1]} ${d.slice(0, 4)}`;
export const price = (x: number) => `Rs ${x.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (x: number) => `${x < 0 ? '-' : '+'}Rs ${Math.abs(Math.round(x)).toLocaleString('en-IN')}`;
const REASONS = { STOP: 'stop', DAY_120: 'day 120', KILL_SWITCH: 'kill switch' } as const;

/** A whole percentage, or one decimal when rounding would show the limit itself. */
function percent(ratio: number): string {
  const p = ratio * 100;
  return Math.round(p) === MIN_STRENGTH * 100 && p !== MIN_STRENGTH * 100 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`;
}

/** True once the market has opened on a weekday after `day`: the plan's buying moment has passed. */
function isLate(day: string, now: Date): boolean {
  const open = new Date(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}T09:15:00+05:30`);
  do open.setUTCDate(open.getUTCDate() + 1);
  while (open.getUTCDay() % 6 === 0);
  return now >= open;
}

/** `buying` is false while the kill switch is on. */
export function eveningText(r: EveningReport, now: Date, buying = true): string {
  const { above, total, day } = r.day;
  const ratio = total ? above / total : 0;
  const strong = ratio > MIN_STRENGTH;
  const names = (result: string) => r.signals.filter((s) => s.result === result).map((s) => s.symbol);
  const lines = [
    `${TITLE} - ${dayText(day)}`,
    `Market strength ${percent(ratio)} (${above.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')}) - ${strong && buying ? 'BUY allowed' : "DON'T BUY"}`,
  ];
  const buys = r.signals.filter((s) => s.result === 'BUY');
  if (!buying) {
    lines.push('The kill switch is on. Do not buy.');
    if (buys.length) lines.push(`${buys.length} ${buys.length === 1 ? 'stock' : 'stocks'} passed the rules: ${names('BUY').join(', ')}`);
  } else if (strong) {
    lines.push(buys.length ? 'Buy at the next open:' : 'No new stocks to buy.');
    if (buys.length && isLate(day, now)) lines.push('LATE - too late to buy at the open');
    for (const s of buys) lines.push(`  ${s.symbol.padEnd(6)} close ${price(s.close)}`);
  } else {
    const n = names('WEAK_MARKET').length;
    lines.push(n === 0 ? 'No stocks passed the rules.' : `${n} ${n === 1 ? 'stock' : 'stocks'} passed the rules and ${n === 1 ? 'was' : 'were'} skipped.`);
  }
  if (names('ALREADY_HOLDING').length) lines.push(`Already holding: ${names('ALREADY_HOLDING').join(', ')}`);
  if (names('PROFIT_UNKNOWN').length) lines.push(`Profit not known, not bought: ${names('PROFIT_UNKNOWN').join(', ')}`);
  for (const t of r.sold) lines.push(`Sold today: ${t.symbol}, ${t.reason ? REASONS[t.reason] : ''}, ${signed(paperProfit(t))}`);
  lines.push(`Open: ${r.open.length} ${r.open.length === 1 ? 'trade' : 'trades'}, ${signed(r.open.reduce((sum: number, t: SwingTrade) => sum + paperProfit(t), 0))}`);
  return lines.join('\n');
}

export function morningText(day: string, checks: MorningCheck[]): string {
  const line = (c: MorningCheck) => {
    if (c.open === null || c.verdict === 'UNKNOWN') return `${c.symbol}  Could not check - look at the price yourself`;
    const move = (c.open / c.close - 1) * 100;
    const opened = `${c.symbol}  opened ${price(c.open)} (${move < 0 ? '' : '+'}${move.toFixed(1)}%)`;
    return c.verdict === 'BUY' ? `BUY   ${opened}   stop ${price(c.open * (1 - STOP))}` : `SKIP  ${opened}   opened too low`;
  };
  return [`${TITLE} - morning check, ${dayText(day)}`, ...checks.map(line)].join('\n');
}
