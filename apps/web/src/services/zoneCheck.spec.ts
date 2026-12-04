import { describe, expect, it, vi } from 'vitest';
vi.mock('./api', () => ({ default: {} }));
import { zoneTotals, type ZoneCheckRow } from './zoneCheck';

const r = (agreed: boolean, actualPnl: number | null, zonePnl: number | null) => ({ agreed, actualPnl, zonePnl }) as ZoneCheckRow;

describe('zoneTotals', () => {
  it('compares the same closed trades and leaves open ones out', () => {
    const t = zoneTotals([r(true, 100, 150), r(false, -200, -50), r(true, null, null), r(true, 0, null)]);
    expect(t).toEqual({ count: 2, actual: -100, zone: 100, agreed: { n: 1, pnl: 100 }, against: { n: 1, pnl: -200 } });
  });
});
