import { describe, expect, it } from 'vitest';
import { canSellStock, sellResultText } from './stockSell';

const T = { status: 'OPEN' as const, kind: 'HOLDING' as const, exchange: 'NSE', qty: 5 };

describe('stock sell', () => {
  it('shows the button on the owner\'s open NSE holdings only', () => {
    expect(canSellStock(T, 'ADMIN')).toBe(true);
    expect(canSellStock(T, 'USER')).toBe(false);
    expect(canSellStock({ ...T, kind: 'POSITION' }, 'ADMIN')).toBe(false);
    expect(canSellStock({ ...T, exchange: 'NFO' }, 'ADMIN')).toBe(false);
    expect(canSellStock({ ...T, status: 'CLOSED' }, 'ADMIN')).toBe(false);
  });

  it('shows why Angel One refused', () => {
    expect(sellResultText({ status: 'REJECTED', qty: 1, limitPrice: 10, message: 'TPIN needed' })).toBe('Refused: TPIN needed');
  });
});
