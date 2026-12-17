import { OpenPositionsRepository } from '../../trade-sentinel/repositories/open-positions.repository';
import { RosterService } from '../../trade-sentinel/services/roster.service';
import { DeskStateRepository } from '../../desk-manager/repositories/desk-state.repository';
import { TradeTrackerService } from '../../trade-tracker/services/trade-tracker.service';
import { SwingHeldShares, withoutPlanShares } from './swing-held.port';

const NOW = new Date('2026-12-21T11:00:00+05:30');
const item = (kind: 'POSITION' | 'HOLDING', symbol: string, qty: number, exchange = 'NSE') => ({ kind, symbol, exchange, token: '11', qty, entryPrice: 415, ltp: 410 });

describe('withoutPlanShares', () => {
  const plan = { bought: new Map([['ABC', 48]]), sellable: new Map([['ABC', 48], ['OLD', 20]]), holdings: new Map([['XYZ', 10]]) };
  it.each<[string, ReturnType<typeof item>, number | null]>([
    ['the plan’s own buy', item('POSITION', 'ABC-EQ', 48), null],
    ['the plan’s own sale', item('POSITION', 'ABC-EQ', -48), null],
    ['the owner’s extra shares', item('POSITION', 'ABC-EQ', 60), 12],
    ['the owner’s extra sale', item('POSITION', 'ABC-EQ', -60), -12],
    ['the owner’s new buy of a stock the plan bought weeks ago', item('POSITION', 'OLD-EQ', 20), 20],
    ['the plan’s holding', item('HOLDING', 'XYZ', 10, 'BSE'), null],
    ['the owner’s own holding of a stock bought today', item('HOLDING', 'ABC-EQ', 5), 5],
    ['another stock', item('POSITION', 'OTHER-EQ', 48), 48],
    ['an option', item('POSITION', 'ABC', 48, 'NFO'), 48],
  ])('%s', (_n, i, left) => expect(withoutPlanShares([i], plan)).toEqual(left === null ? [] : [{ ...i, qty: left }]));
  it('takes the plan’s shares off once, from its own row', () => {
    const own = item('POSITION', 'ABC-EQ', 100);
    expect(withoutPlanShares([own, item('POSITION', 'ABC-EQ', 48)], plan)).toEqual([own]);
    expect(withoutPlanShares([item('HOLDING', 'XYZ', 6), item('HOLDING', 'XYZ', 9, 'BSE')], plan)).toEqual([item('HOLDING', 'XYZ', 5, 'BSE')]);
  });
});

describe('SwingHeldShares', () => {
  const rows = {
    trades: [
      { id: 'abc', tradingsymbol: 'ABC-EQ', buyDay: '20261221', qty: 48, sold: 0, exitDay: null },
      { id: 'old', tradingsymbol: 'OLD-EQ', buyDay: '20261201', qty: 20, sold: 5, exitDay: null },
      { id: 'sold', tradingsymbol: 'SOLD-EQ', buyDay: '20261201', qty: 7, sold: 7, exitDay: '20261221' },
    ],
    buys: [{ tradingsymbol: 'WAIT-EQ', qty: 9 }],
    // 5 of OLD were sold on an earlier day, 3 of SOLD today.
    sells: [{ signalId: 'old', day: '20261210', fillQty: 5 }, { signalId: 'sold', day: '20261221', fillQty: 3 }],
  };
  const prisma = { swingPlanRealTrade: { findMany: async () => rows.trades }, swingPlanOrder: { findMany: async ({ where }: { where: { side: string } }) => (where.side === 'BUY' ? rows.buys : rows.sells) } };
  const make = (p: object = prisma) => new SwingHeldShares(p as never, { HUB_OWNER_USER_ID: 'owner' });
  it('knows today’s buys, sales and orders, and the delivered shares', async () => {
    const s = await make().of('owner', NOW);
    expect(s.bought).toEqual(new Map([['ABC', 48], ['WAIT', 9]]));
    expect(s.holdings).toEqual(new Map([['OLD', 15], ['SOLD', 7]]));
    expect(s.sellable).toEqual(new Map([['ABC', 48], ['OLD', 15], ['SOLD', 7]]));
  });
  it('is empty for anyone but the owner, and when the tables cannot be read', async () => {
    expect((await make().of('other', NOW)).bought.size).toBe(0);
    expect((await make({ swingPlanRealTrade: { findMany: async () => { throw new Error('db'); } }, swingPlanOrder: { findMany: async () => [] } }).of('owner', NOW)).bought.size).toBe(0);
  });
});

/** The tracked-trades table is what the sentinel, its loss alarms, the desk manager, portfolio review and re-entry watch read. */
describe('a swing share never becomes a tracked trade', () => {
  type Tracker = Record<string, unknown> & { status: string; kind: string };
  async function afterReconcile(held: object | undefined, qty = '48', open: Tracker[] = []) {
    const rows = [...open];
    const prisma = {
      tradeTracker: {
        findMany: async ({ where }: { where: { status?: string; kind?: string } }) => rows.filter((r) => (!where.status || r.status === where.status) && (!where.kind || r.kind === where.kind)),
        create: async ({ data }: { data: Tracker }) => { rows.push({ id: `t${rows.length}`, ...data }); },
        updateMany: async () => ({ count: 1 }),
      },
      trade: { findMany: async () => [] },
      deskManagerDecision: { findMany: async () => [] },
    };
    const tracker = new TradeTrackerService(prisma as never, {} as never, {} as never, {} as never, {} as never, undefined, held as never);
    await tracker.reconcile('owner', [{ symboltoken: '11', tradingsymbol: 'ABC-EQ', exchange: 'NSE', netqty: qty, avgnetprice: '415', ltp: '410' }], []);
    const roster = new RosterService(new OpenPositionsRepository(prisma as never), { symbolsOwnedByOtherEngines: async () => new Set<string>() }, {});
    return { rows, watched: await roster.build('owner'), desk: await new DeskStateRepository(prisma as never).openPositions('owner', NOW).catch(() => 'n/a') };
  }
  const held = { of: async () => ({ bought: new Map([['ABC', 48]]), sellable: new Map([['ABC', 48]]), holdings: new Map() }) };

  it('without the filter the sentinel and the desk manager would see it', async () => {
    const t = await afterReconcile(undefined);
    expect(t.watched).toHaveLength(1);
    expect(t.desk).not.toEqual([]);
  });
  it.each(['48', '-48'])('with it, they see nothing (%s shares)', async (qty) => {
    const t = await afterReconcile(held, qty);
    expect([t.rows, t.watched, t.desk]).toEqual([[], [], []]);
  });
});
