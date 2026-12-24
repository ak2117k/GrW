import { dayText, price } from '../services/swing-plan-messages';
import { ruleText } from './backtest';
import type { Pick } from './screener.repository';
import { type ExitRule, profit, type SwingTrade, type TradeEvent } from './trade';

const signed = (x: number) => `${x < 0 ? '-' : '+'}Rs ${Math.abs(Math.round(x)).toLocaleString('en-IN')}`;
const WHY = { STOP: 'stop', TARGET: 'target', TIME: 'time is up', KILL_SWITCH: 'kill switch' } as const;
const RESULT: Record<Pick['result'], string> = {
  BUY: 'bought',
  ALREADY_HOLDING: 'already holding',
  SOLD_TODAY: 'sold today, not bought again',
  FULL: 'not bought: 20 trades are open',
  KILL_SWITCH: 'not bought: the kill switch is on',
  NO_SELLERS: 'not bought: locked at the upper limit',
  NO_PRICE: 'not bought: no usable price',
};

export function scanText(name: string, day: string, picks: Pick[], rule: ExitRule, open: number): string {
  const lines = [`${name} (PAPER) - ${dayText(day)}`];
  if (!picks.length) lines.push('No stock matched today.');
  for (const p of picks) {
    const levels = p.result === 'BUY' ? `, stop ${price(p.price * (1 - rule.stop))}${rule.target === null ? '' : `, target ${price(p.price * (1 + rule.target))}`}` : '';
    lines.push(`${p.result === 'BUY' ? 'BUY ' : ''}${p.symbol}${p.price ? ` ${price(p.price)}` : ''} - ${RESULT[p.result]}${levels}`);
  }
  lines.push(`Exit: ${ruleText(rule)}`, `Open: ${open}`);
  return lines.join('\n');
}

export function eventText(t: SwingTrade, e: TradeEvent): string {
  const head = `SCREENERS (PAPER) - ${t.symbol}`;
  const total = `This trade so far: ${signed(profit(t))}`;
  switch (e.type) {
    case 'LOCKED':
      return `${head}\nTouched +${+((t.rule.lock?.at ?? 0) * 100).toFixed(1)}%. The stop is now ${price(e.price)}. It can still sell lower if it opens below that.`;
    case 'BOOKED':
      return `${head}\nStop hit at ${price(e.price)}: Rs 1,00,000 is out, ${signed(e.gain ?? 0)} stays invested. Buys back at ${price(t.first * (1 + (t.rule.buyBack?.at ?? 0)))}.\n${total}`;
    case 'BUY_BACK':
      return `${head}\nBought back at ${price(e.price)}, stop ${price(t.stop)}.\n${total}`;
    case 'SOLD':
      return `${head}\nSold at ${price(e.price)} (${e.why ? WHY[e.why] : ''}): ${signed(e.gain ?? 0)}\n${total}`;
    case 'KEPT_SOLD':
      return `${head}\nThe profit left in the stock was sold at ${price(e.price)} (${e.why ? WHY[e.why] : ''}): ${signed(e.gain ?? 0)}\n${total}`;
  }
}
