import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import type { SwingTrade } from '../domain/plan.types';
import { SwingPlanController } from './swing-plan.controller';

const trade = (over: Partial<SwingTrade>): SwingTrade => ({
  id: 'a', signalId: 'a', symbol: 'ABC', buyDay: '20261201', buy: 100, held: 5, lastClose: 110, exitDay: null, exitPrice: null, reason: null, split: false, ...over,
});
const make = (last: string | null, allowed = true) =>
  new SwingPlanController({
    overview: async () => ({
      last: last ? { day: last, above: 629, total: 1336, signals: 0, processedAt: new Date('2026-12-16T13:05:00Z') } : null,
      today: [],
      skipped: [],
      trades: [trade({}), trade({ id: 'b', exitDay: '20261215', exitPrice: 80, reason: 'STOP' })],
    }),
  } as never, { send: async () => true, entryAllowed: async () => allowed });

describe('SwingPlanController', () => {
  it('is for admins only', () => expect(Reflect.getMetadata(ROLES_KEY, SwingPlanController)).toEqual(['ADMIN']));
  it('gives each trade its stop, price and profit after charges', async () => {
    const r = await make('20261216').overview(new Date('2026-12-17T12:00:00+05:30'));
    expect(r.trades).toMatchObject([
      { symbol: 'ABC', stop: 80, price: 110, profit: 9700 },
      { exitDay: '20261215', price: 80, profit: -20300 },
    ]);
    expect(r).toMatchObject({ strong: false, stale: false });
  });
  it('marks the data old when a finished trading day is missing', async () =>
    expect((await make('20261215').overview(new Date('2026-12-17T12:00:00+05:30'))).stale).toBe(true));
  it('reports the kill switch', async () => expect((await make('20261216', false).overview(new Date('2026-12-17T12:00:00+05:30'))).killSwitch).toBe(true));
  it('works before any day is loaded', async () => expect(await make(null).overview(new Date('2026-12-17T12:00:00+05:30'))).toMatchObject({ last: null, strong: false, stale: true }));
});
