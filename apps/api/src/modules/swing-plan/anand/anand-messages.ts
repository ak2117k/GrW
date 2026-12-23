import { dayText, price } from '../services/swing-plan-messages';
import { type AnandEvent, type AnandTrade, profit } from './anand-trade';
import type { Pick } from './anand.repository';

export const ANAND_TITLE = 'ANAND SWING (PAPER)';
const signed = (x: number) => `${x < 0 ? '-' : '+'}Rs ${Math.abs(Math.round(x)).toLocaleString('en-IN')}`;
const WHY = { STOP: 'stop', TARGET: '+300% target', DAY_180: 'day 180', KILL_SWITCH: 'kill switch' } as const;
export const RESULT: Record<Pick['result'], string> = {
  BUY: 'bought',
  ALREADY_HOLDING: 'already holding',
  SOLD_TODAY: 'sold today, not bought again',
  FULL: 'not bought: 20 trades are open',
  KILL_SWITCH: 'not bought: the kill switch is on',
  NO_SELLERS: 'not bought: locked at the upper limit',
  LOW_CAP: 'not bought: market cap under 1,500 crore. Passes everything else',
};

export function scanText(day: string, checked: number, unread: number, picks: Pick[], open: number): string {
  const lines = [`${ANAND_TITLE} - ${dayText(day)}`];
  if (!picks.length) lines.push(`No stock passed. ${checked} companies checked.`);
  for (const p of picks) {
    const stop = p.result === 'BUY' ? `, stop ${price(p.price * 0.8)}` : '';
    lines.push(`${p.result === 'BUY' ? 'BUY ' : ''}${p.symbol} ${price(p.price)} - ${RESULT[p.result]}${stop}${p.macdRules ? '' : ' (fails your 23 Dec MACD rules)'}`);
  }
  if (unread) lines.push(`${unread} of ${checked} could not be checked.`);
  lines.push(`Open: ${open}`);
  return lines.join('\n');
}

export function bookedText(t: AnandTrade, e: AnandEvent): string {
  const head = `${ANAND_TITLE} - ${t.symbol}`;
  const total = `This trade so far: ${signed(profit(t))}`;
  switch (e.type) {
    case 'LOCKED':
      return `${head}\nTouched +10%. The stop is now ${price(e.price)}, so this trade is safe unless it opens below that.`;
    case 'BOOKED':
      return `${head}\nStop hit at ${price(e.price)}: Rs 1,00,000 is out, ${signed(e.gain ?? 0)} stays invested. Buys back at ${price(t.first * 1.15)}.\n${total}`;
    case 'BUY_BACK':
      return `${head}\nBought back at ${price(e.price)}, stop ${price(t.stop)}.\n${total}`;
    case 'SOLD':
      return `${head}\nSold at ${price(e.price)} (${e.why ? WHY[e.why] : ''}): ${signed(e.gain ?? 0)}\n${total}`;
    case 'KEPT_SOLD':
      return `${head}\nThe profit left in the stock was sold at ${price(e.price)} (${e.why ? WHY[e.why] : ''}): ${signed(e.gain ?? 0)}\n${total}`;
  }
}
