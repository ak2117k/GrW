import { MemoryStore } from '../testing/memory-store';
import { SwingPlanKillService } from './swing-plan-kill.service';

describe('SwingPlanKillService', () => {
  it('closes open paper trades at the live price and leaves those without one', async () => {
    const store = new MemoryStore();
    for (const symbol of ['ABC', 'XYZ']) {
      await store.addTrade({ signalId: symbol, symbol, buyDay: '20261201', buy: 100, held: 3, lastClose: 100, exitDay: null, exitPrice: null, reason: null, split: false });
    }
    let inTransaction = false;
    const repo = {
      openTrades: () => store.openTrades(),
      inTransaction: async (fn: (s: MemoryStore) => Promise<unknown>) => {
        inTransaction = true;
        return fn(store);
      },
    };
    const prices = {
      quotes: async () => {
        expect(inTransaction).toBe(false); // a slow broker must not hold the database
        return new Map([['ABC', { open: 100, ltp: 105, prevClose: 100, volume: 1 }]]);
      },
    };
    const svc = new SwingPlanKillService(repo as never, prices as never);
    const withReal = new SwingPlanKillService({ ...repo, openTrades: async () => [], inTransaction: async (fn: (s: MemoryStore) => Promise<unknown>) => fn(new MemoryStore()) } as never, { quotes: async () => new Map() } as never, { killSwitch: async () => ({ attempted: 3, sent: 2 }) } as never);
    expect(await withReal.squareOffAll()).toEqual({ attempted: 0, closed: 0, skipped: 0, real: { attempted: 3, sent: 2 } });
    expect(await svc.squareOffAll(new Date('2026-12-17T11:00:00+05:30'))).toEqual({ attempted: 2, closed: 1, skipped: 1 });
    expect(store.trades[0]).toMatchObject({ exitDay: '20261217', exitPrice: 105, reason: 'KILL_SWITCH' });
    expect(store.trades[1].exitDay).toBeNull();
  });
  it('a closed trade stays closed when the evening job saves its older copy', async () => {
    const store = new MemoryStore();
    await store.addTrade({ signalId: 'A', symbol: 'A', buyDay: '20261201', buy: 100, held: 3, lastClose: 100, exitDay: null, exitPrice: null, reason: null, split: false });
    const older = { ...(await store.openTrades())[0] };
    await store.saveTrade({ ...older, exitDay: '20261217', exitPrice: 105, reason: 'KILL_SWITCH' });
    await store.saveTrade({ ...older, held: 4 });
    expect(store.trades[0]).toMatchObject({ exitDay: '20261217', held: 3 });
  });
});
