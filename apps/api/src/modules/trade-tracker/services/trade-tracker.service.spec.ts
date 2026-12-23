import { Logger } from '@nestjs/common';
import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { TradeTracker } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { CREDENTIAL_DECRYPTOR } from '../../credential-vault/execution/credential-decryptor';
import { PerUserBrokerSessionFactory } from '../../auto-execution/services/per-user-broker-session.factory';
import { AngelOneAuthService } from '../../market-data/services/angel-one-auth.service';
import { AngelOneAdapterService } from '../../market-data/services/angel-one-adapter.service';
import {
  TradeTrackerService,
  computeOhlcWindow,
  computePnl,
  computeTickPatch,
  istDateString,
  normalizeHoldings,
  normalizePositions,
} from './trade-tracker.service';
// These suites pin reconcile's close semantics; the book-blink grace (blinkCloseDue) has its own spec.
process.env.TRACKER_BLINK_GRACE = 'off';

/** Build a persisted-tracker fixture with sensible defaults. */
function tracker(overrides: Partial<TradeTracker> = {}): TradeTracker {
  const now = new Date('2026-07-11T04:00:00.000Z');
  return {
    id: 'trk_1',
    userId: 'user_1',
    symbol: 'INFY',
    exchange: 'NSE',
    token: '1594',
    kind: 'HOLDING',
    entryPrice: 100,
    qty: 10,
    entryTime: now,
    exitPrice: null,
    exitTime: null,
    status: 'OPEN',
    holdingHigh: 100,
    holdingLow: 100,
    dayHigh: 100,
    dayLow: 100,
    dayDate: istDateString(now),
    lastLtp: 100,
    pnl: 0,
    pnlPercent: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as TradeTracker;
}

describe('trade-tracker pure helpers', () => {
  describe('computePnl', () => {
    it('computes rupee + percent P&L off entry', () => {
      expect(computePnl(100, 110, 10)).toEqual({ pnl: 100, pnlPercent: 10 });
    });

    it('is negative below entry', () => {
      expect(computePnl(200, 180, 5)).toEqual({ pnl: -100, pnlPercent: -10 });
    });

    it('guards divide-by-zero entry', () => {
      expect(computePnl(0, 50, 1)).toEqual({ pnl: 50, pnlPercent: 0 });
    });
  });

  describe('computeTickPatch', () => {
    const now = new Date('2026-07-11T05:30:00.000Z');
    const today = istDateString(now);

    it('raises the holding + day high on a new peak', () => {
      const patch = computeTickPatch(
        tracker({ holdingHigh: 100, holdingLow: 90, dayHigh: 100, dayLow: 90, dayDate: today }),
        110,
        now,
      );
      expect(patch.holdingHigh).toBe(110);
      expect(patch.dayHigh).toBe(110);
      expect(patch.holdingLow).toBe(90); // unchanged
      expect(patch.dayLow).toBe(90);
      expect(patch.lastLtp).toBe(110);
    });

    it('lowers the holding + day low on a new trough', () => {
      const patch = computeTickPatch(
        tracker({ holdingHigh: 100, holdingLow: 90, dayHigh: 100, dayLow: 90, dayDate: today }),
        80,
        now,
      );
      expect(patch.holdingLow).toBe(80);
      expect(patch.dayLow).toBe(80);
      expect(patch.holdingHigh).toBe(100); // unchanged
    });

    it('resets ONLY the day extremes (not holding) when the IST date rolls', () => {
      const patch = computeTickPatch(
        tracker({
          holdingHigh: 150,
          holdingLow: 50,
          dayHigh: 140,
          dayLow: 120,
          dayDate: '2000-01-01', // stale day marker
        }),
        130,
        now,
      );
      // Day extremes reset to the fresh ltp and stamp today's date...
      expect(patch.dayHigh).toBe(130);
      expect(patch.dayLow).toBe(130);
      expect(patch.dayDate).toBe(today);
      // ...but the holding-period extreme keeps accumulating across days.
      expect(patch.holdingHigh).toBe(150);
      expect(patch.holdingLow).toBe(50);
    });

    it('recomputes P&L from the tick', () => {
      const patch = computeTickPatch(
        tracker({ entryPrice: 100, qty: 10, dayDate: today }),
        120,
        now,
      );
      expect(patch.pnl).toBe(200);
      expect(patch.pnlPercent).toBe(20);
    });
  });

  describe('normalizePositions', () => {
    it('maps open positions and drops squared-off (netqty 0) legs', () => {
      const items = normalizePositions([
        { symboltoken: '111', tradingsymbol: 'NIFTY', exchange: 'NFO', netqty: '50', avgnetprice: '100.5', ltp: '105' },
        { symboltoken: '222', tradingsymbol: 'BANKNIFTY', exchange: 'NFO', netqty: '0', avgnetprice: '200', ltp: '210' },
      ]);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        kind: 'POSITION',
        token: '111',
        symbol: 'NIFTY',
        exchange: 'NFO',
        entryPrice: 100.5,
        qty: 50,
        ltp: 105,
      });
    });

    it('returns [] for a non-array', () => {
      expect(normalizePositions(null)).toEqual([]);
    });

    // Field names below are exactly the SmartAPI getPosition payload keys (see
    // smartapi-javascript/test/api_config.js getPosition fixture). Every value
    // is a numeric STRING, and "0" is how Angel reports an absent figure.
    const blank = {
      buyqty: '0', sellqty: '0', buyavgprice: '0', sellavgprice: '0',
      cfbuyqty: '0', cfsellqty: '0', cfbuyavgprice: '0', cfsellavgprice: '0',
      totalbuyavgprice: '0', totalsellavgprice: '0', avgnetprice: '0', netprice: '0',
    };
    const entryOf = (row: Record<string, string>) =>
      normalizePositions([{ symboltoken: '1', tradingsymbol: 'X', exchange: 'NFO', ltp: '2.5', ...blank, ...row }])[0]
        .entryPrice;

    it('intraday long: the net average', () => {
      expect(entryOf({ netqty: '400', buyqty: '400', buyavgprice: '1.4', totalbuyavgprice: '1.4', avgnetprice: '1.4', netprice: '1.4' })).toBe(1.4);
    });

    it('carry-forward-only long (the COCHINSHIP case): avgnetprice/netprice "0" fall through to the overnight cost', () => {
      // Prod 2026-10-13: entryPrice 0 on an overnight 400-qty option because
      // `"0" ?? …` never falls through — "0" is not nullish.
      expect(entryOf({ netqty: '400', cfbuyqty: '400', cfbuyavgprice: '1.4' })).toBe(1.4);
    });

    it('carry-forward long prefers the combined total average when the broker gives one', () => {
      expect(entryOf({ netqty: '400', cfbuyqty: '400', cfbuyavgprice: '1.4', totalbuyavgprice: '1.4' })).toBe(1.4);
    });

    it('mixed long (cf + today) with no net/total average: quantity-weighted blend of both legs', () => {
      // 400 overnight @ 1.4 + 200 today @ 2.0 → (560 + 400) / 600 = 1.6
      expect(
        entryOf({ netqty: '600', cfbuyqty: '400', cfbuyavgprice: '1.4', buyqty: '200', buyavgprice: '2.0' }),
      ).toBeCloseTo(1.6, 10);
    });

    it('carry-forward-only short: the overnight SELL cost, never a buy-side figure', () => {
      expect(
        entryOf({ netqty: '-50', cfsellqty: '50', cfsellavgprice: '210', buyqty: '0', buyavgprice: '0', cfbuyavgprice: '0' }),
      ).toBe(210);
    });

    it('intraday short: the net average', () => {
      expect(entryOf({ netqty: '-50', sellqty: '50', sellavgprice: '200', totalsellavgprice: '200', avgnetprice: '200' })).toBe(200);
    });

    it('short partly covered today ignores the cover (buy) leg', () => {
      // 100 sold overnight @ 210, 50 covered today @ 190 → 50 short, cost 210.
      expect(
        entryOf({ netqty: '-50', cfsellqty: '100', cfsellavgprice: '210', buyqty: '50', buyavgprice: '190' }),
      ).toBe(210);
    });

    it('a negative net average (profitable partial exit) is skipped for a positive cost', () => {
      expect(entryOf({ netqty: '10', avgnetprice: '-80', netprice: '-80', buyqty: '100', buyavgprice: '10', totalbuyavgprice: '10' })).toBe(10);
    });

    it('numeric zeros and missing keys behave like string zeros', () => {
      const [item] = normalizePositions([
        { symboltoken: '1', tradingsymbol: 'X', exchange: 'NFO', netqty: 400, avgnetprice: 0, netprice: 0, cfbuyavgprice: 1.4 },
      ]);
      expect(item.entryPrice).toBe(1.4);
    });

    it('stays 0 only when the broker reports no positive cost anywhere', () => {
      expect(entryOf({ netqty: '400' })).toBe(0);
    });
  });

  describe('computeOhlcWindow', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const now = new Date('2026-07-13T00:00:00.000Z');

    it('spans (entry − 3d) → (exit + 10d) when the tail stays before now', () => {
      const entry = new Date('2026-06-01T00:00:00.000Z');
      const exit = new Date('2026-06-20T00:00:00.000Z');
      const { from, to } = computeOhlcWindow(entry, exit, now);
      expect(from.getTime()).toBe(entry.getTime() - 3 * DAY);
      expect(to.getTime()).toBe(exit.getTime() + 10 * DAY);
    });

    it('falls back to a 30-day pre-exit lookback when entryTime is null', () => {
      const exit = new Date('2026-06-20T00:00:00.000Z');
      const { from, to } = computeOhlcWindow(null, exit, now);
      // base = exit − 30d, then − 3d pad
      expect(from.getTime()).toBe(exit.getTime() - 30 * DAY - 3 * DAY);
      expect(to.getTime()).toBe(exit.getTime() + 10 * DAY);
    });

    it('clamps the post-exit tail to now', () => {
      const entry = new Date('2026-07-05T00:00:00.000Z');
      const exit = new Date('2026-07-12T00:00:00.000Z'); // exit + 10d is well past now
      const { from, to } = computeOhlcWindow(entry, exit, now);
      expect(from.getTime()).toBe(entry.getTime() - 3 * DAY);
      expect(to.getTime()).toBe(now.getTime()); // clamped
    });

    it('uses now as the exit anchor when exitTime is null', () => {
      const entry = new Date('2026-07-01T00:00:00.000Z');
      const { from, to } = computeOhlcWindow(entry, null, now);
      expect(from.getTime()).toBe(entry.getTime() - 3 * DAY);
      // exit anchor = now → tail would be now + 10d, clamped back to now
      expect(to.getTime()).toBe(now.getTime());
    });
  });

  describe('normalizeHoldings', () => {
    it('maps holdings and drops zero-quantity rows', () => {
      const items = normalizeHoldings([
        { symboltoken: '1594', tradingsymbol: 'INFY', exchange: 'NSE', quantity: '10', averageprice: '1400', ltp: '1500' },
        { symboltoken: '99', tradingsymbol: 'ZERO', exchange: 'NSE', quantity: '0', averageprice: '10', ltp: '11' },
      ]);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        kind: 'HOLDING',
        token: '1594',
        entryPrice: 1400,
        qty: 10,
        ltp: 1500,
      });
    });
  });
});

describe('TradeTrackerService', () => {
  let service: TradeTrackerService;
  let prisma: {
    tradeTracker: {
      findMany: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      updateMany: jest.Mock;
    };
    brokerCredential: { findMany: jest.Mock };
    user: { findUnique: jest.Mock };
  };
  let decryptor: { withDecryptedCredentials: jest.Mock };
  let brokerFactory: { withSession: jest.Mock; borrow: jest.Mock };
  let adapter: { getHistoricalData: jest.Mock };

  beforeEach(async () => {
    prisma = {
      tradeTracker: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(undefined),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      brokerCredential: { findMany: jest.fn().mockResolvedValue([]) },
      // Default: not the feed account → snapshotBook takes the ephemeral path.
      user: { findUnique: jest.fn().mockResolvedValue({ isFeedAccount: false }) },
    };
    decryptor = { withDecryptedCredentials: jest.fn() };
    brokerFactory = { withSession: jest.fn(), borrow: jest.fn() };
    adapter = { getHistoricalData: jest.fn().mockResolvedValue([]) };
    // The shared feed is logged in as NO account by default, so snapshotBook
    // takes the ephemeral path (the user's own vault creds).
    const authService = { isAuthenticated: () => false, getSmartApi: () => null, getClientId: () => '' };

    const mod = await Test.createTestingModule({
      providers: [
        TradeTrackerService,
        { provide: PrismaService, useValue: prisma },
        { provide: CREDENTIAL_DECRYPTOR, useValue: decryptor },
        { provide: PerUserBrokerSessionFactory, useValue: brokerFactory },
        { provide: AngelOneAuthService, useValue: authService },
        { provide: AngelOneAdapterService, useValue: adapter },
      ],
    }).compile();

    service = mod.get(TradeTrackerService);
  });

  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
  });

  describe('reconcile', () => {
    const positions = [
      { symboltoken: '111', tradingsymbol: 'NIFTY', exchange: 'NFO', netqty: '50', avgnetprice: '100', ltp: '120' },
    ];
    const holdings = [
      { symboltoken: '1594', tradingsymbol: 'INFY', exchange: 'NSE', quantity: '10', averageprice: '1000', ltp: '1100' },
    ];

    it('opens a tracker for each first-seen instrument, seeding extremes from ltp', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue([]); // nothing tracked yet

      await service.reconcile('user_1', positions, holdings);

      expect(prisma.tradeTracker.create).toHaveBeenCalledTimes(2);
      const posData = prisma.tradeTracker.create.mock.calls[0][0].data;
      expect(posData).toMatchObject({
        userId: 'user_1',
        kind: 'POSITION',
        token: '111',
        entryPrice: 100,
        qty: 50,
        status: 'OPEN',
        // extremes + lastLtp all seeded from the current ltp (120)
        holdingHigh: 120,
        holdingLow: 120,
        dayHigh: 120,
        dayLow: 120,
        lastLtp: 120,
      });
      expect(posData.dayDate).toBe(istDateString(new Date()));
      // pnl seeded off entry→ltp: (120-100)*50 = 1000
      expect(posData.pnl).toBe(1000);
      expect(prisma.tradeTracker.updateMany).not.toHaveBeenCalled();
    });

    describe('sales of owned shares (owner 9 Dec: TALBROAUTO sold by Angel for a cash shortage)', () => {
      const sale = { symboltoken: '13648', tradingsymbol: 'TALBROAUTO-EQ', exchange: 'NSE', netqty: '-15', sellavgprice: '413.21', ltp: '422.45' };
      const holding = { symboltoken: '13648', tradingsymbol: 'TALBROAUTO', exchange: 'NSE', quantity: '61', averageprice: '407.77', ltp: '422.45' };

      it('a cash sell of a held stock is never tracked as a trade (holding in this read)', async () => {
        prisma.tradeTracker.findMany.mockResolvedValue([]);
        await service.reconcile('user_1', [sale], [holding]);
        expect(prisma.tradeTracker.create).toHaveBeenCalledTimes(1);
        expect(prisma.tradeTracker.create.mock.calls[0][0].data).toMatchObject({ kind: 'HOLDING', token: '13648' });
      });

      it('positions-only pass: an OPEN HOLDING tracker is enough; one already tracked as a short is closed at once with P&L 0', async () => {
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'hold', token: '13648', symbol: 'TALBROAUTO', kind: 'HOLDING', entryPrice: 407.77, qty: 61 }),
          tracker({ id: 'short', token: '13648', symbol: 'TALBROAUTO-EQ', exchange: 'NSE', kind: 'POSITION', entryPrice: 413.21, qty: -15, lastLtp: 422.45 }),
        ]);
        const r = await service.reconcile('user_1', [sale], null, { notRead: ['HOLDING'] });
        expect(prisma.tradeTracker.create).not.toHaveBeenCalled();
        expect(prisma.tradeTracker.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.tradeTracker.updateMany.mock.calls[0][0]).toMatchObject({
          where: { id: 'short', status: 'OPEN' },
          data: { status: 'CLOSED', exitPrice: 413.21, pnl: 0, pnlPercent: 0 },
        });
        expect(r.closed).toBe(1);
      });

      it('the WHOLE holding sold (VENUSPIPES 23 Dec: 13 of 13): the holding left the book first, the sale is still not a short', async () => {
        const short = tracker({ id: 'short', token: '13648', symbol: 'TALBROAUTO-EQ', exchange: 'NSE', kind: 'POSITION', entryPrice: 413.21, qty: -15, lastLtp: 422.45 });
        const soldToday = tracker({ id: 'hold', token: '13648', symbol: 'TALBROAUTO-EQ', kind: 'HOLDING', status: 'CLOSED', qty: 15 });
        const db = (open: unknown[]) => prisma.tradeTracker.findMany.mockImplementation(async (q: any) => (q.where.status === 'OPEN' ? open : [soldToday]));

        db([]);
        await service.reconcile('user_1', [sale], []);
        expect(prisma.tradeTracker.create).not.toHaveBeenCalled();
        // Only a holding that closed since midnight IST counts: a short of a stock sold on an earlier day is a real one.
        const q = prisma.tradeTracker.findMany.mock.calls.map((c: any) => c[0].where).find((w: any) => w.status === 'CLOSED');
        expect(q).toMatchObject({ userId: 'user_1', kind: 'HOLDING' });
        const since = q.exitTime.gte as Date;
        expect((since.getTime() + 19_800_000) % 86_400_000).toBe(0);
        expect(Date.now() - since.getTime()).toBeLessThan(86_400_000);

        db([short]);
        expect((await service.reconcile('user_1', [sale], [])).closed).toBe(1);
        expect(prisma.tradeTracker.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'short' }, data: { status: 'CLOSED', pnl: 0 } });
      });

      it('a cash short of a stock NOT held, an F&O short, and a cash BUY are still tracked as before', async () => {
        prisma.tradeTracker.findMany.mockResolvedValue([]);
        await service.reconcile('user_1', [
          { ...sale, symboltoken: '999', tradingsymbol: 'OTHER-EQ' },
          { symboltoken: '55', tradingsymbol: 'TALBROAUTO26DECFUT', exchange: 'NFO', netqty: '-1', sellavgprice: '420', ltp: '422' },
          { ...sale, netqty: '15', buyavgprice: '420' },
        ], [holding]);
        const made = prisma.tradeTracker.create.mock.calls.map((c) => `${c[0].data.kind}:${c[0].data.token}:${c[0].data.qty}`);
        expect(made).toEqual(expect.arrayContaining(['POSITION:999:-15', 'POSITION:55:-1', 'POSITION:13648:15', 'HOLDING:13648:61']));
      });
    });

    it('closes an OPEN tracker whose instrument left the book', async () => {
      // A holding tracked last cycle that is no longer in the (empty) book.
      prisma.tradeTracker.findMany.mockResolvedValue([
        tracker({ id: 'gone_1', token: '1594', kind: 'HOLDING', entryPrice: 1000, qty: 10, lastLtp: 1200 }),
      ]);

      await service.reconcile('user_1', [], []);

      expect(prisma.tradeTracker.create).not.toHaveBeenCalled();
      expect(prisma.tradeTracker.updateMany).toHaveBeenCalledTimes(1);
      const call = prisma.tradeTracker.updateMany.mock.calls[0][0];
      expect(call.where).toEqual({ id: 'gone_1', userId: 'user_1' });
      expect(call.data).toMatchObject({
        status: 'CLOSED',
        exitPrice: 1200, // last known ltp
        pnl: 2000, // (1200-1000)*10
      });
      expect(call.data.exitTime).toBeInstanceOf(Date);
    });

    describe('an UNANSWERED broker read must never close a position', () => {
      // THE BUG THIS EXISTS FOR, and it destroyed real data.
      //
      // `UserBrokerSession.read` returns `response?.data ?? null`, so a failed or
      // unauthenticated broker call yields NULL — it does not throw. By the time
      // it reaches the close loop, `normalizePositions(null)` has turned it into
      // `[]`, which is byte-identical to "the broker says you hold nothing".
      //
      // The tracker then closed every open row and the next good fetch recreated
      // them with NEW IDS — orphaning the sentinel's verdicts and theses, and
      // resetting holdingHigh/holdingLow and entryTime. The broker positions
      // were never touched, which is exactly why nobody noticed.

      it('leaves POSITION trackers OPEN when the positions read returned null', async () => {
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'live_pos', token: '111', kind: 'POSITION' }),
        ]);

        await service.reconcile('user_1', null as never, []);

        expect(prisma.tradeTracker.updateMany).not.toHaveBeenCalled();
      });

      it('leaves HOLDING trackers OPEN when the holdings read returned null', async () => {
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'live_hold', token: '1594', kind: 'HOLDING' }),
        ]);

        await service.reconcile('user_1', [], null as never);

        expect(prisma.tradeTracker.updateMany).not.toHaveBeenCalled();
      });

      it('still closes the kind that WAS answered — one broken read does not freeze the other', async () => {
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'pos_unanswered', token: '111', kind: 'POSITION' }),
          tracker({ id: 'hold_answered', token: '1594', kind: 'HOLDING', lastLtp: 1200, entryPrice: 1000, qty: 10 }),
        ]);

        // Positions unanswered, holdings genuinely empty.
        await service.reconcile('user_1', null as never, []);

        expect(prisma.tradeTracker.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.tradeTracker.updateMany.mock.calls[0][0].where).toEqual({
          id: 'hold_answered',
          userId: 'user_1',
        });
      });

      it('DOES close on a genuinely empty answer — [] is an answer, null is not', async () => {
        // The other half of the distinction: without this, "never close" would
        // be a safe-looking fix that silently stops tracking exits entirely.
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'really_gone', token: '111', kind: 'POSITION' }),
        ]);

        await service.reconcile('user_1', [], []);

        expect(prisma.tradeTracker.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.tradeTracker.updateMany.mock.calls[0][0].data).toMatchObject({
          status: 'CLOSED',
        });
      });

      it('says so at WARN, so a session broken all day cannot look like a calm one', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        prisma.tradeTracker.findMany.mockResolvedValue([]);

        await service.reconcile('user_1', null as never, []);

        const logged = warn.mock.calls.map((c) => String(c[0])).join('');
        expect(logged).toMatch(/POSITION/);
        expect(logged).toMatch(/no answer/i);
        warn.mockRestore();
      });
    });

    it('is idempotent — a re-run with the same book neither opens nor closes', async () => {
      // Book already fully tracked as OPEN.
      prisma.tradeTracker.findMany.mockResolvedValue([
        tracker({ id: 'p', token: '111', kind: 'POSITION' }),
        tracker({ id: 'h', token: '1594', kind: 'HOLDING' }),
      ]);

      await service.reconcile('user_1', positions, holdings);

      expect(prisma.tradeTracker.create).not.toHaveBeenCalled();
      expect(prisma.tradeTracker.updateMany).not.toHaveBeenCalled();
    });

    describe('repairs an OPEN tracker opened with a zero entry price', () => {
      // The COCHINSHIP tracker: opened 2026-10-12 with entryPrice 0, then left
      // alone forever because reconcile only ever wrote entryPrice on create.
      const cfBook = [
        {
          symboltoken: '777', tradingsymbol: 'COCHINSHIP27OCT261400CE', exchange: 'NFO', netqty: '400',
          avgnetprice: '0', netprice: '0', cfbuyqty: '400', cfbuyavgprice: '1.4', ltp: '2.5',
        },
      ];

      it('writes the broker cost and recomputes pnl/pnlPercent off the last LTP', async () => {
        const log = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'cochin', token: '777', kind: 'POSITION', exchange: 'NFO', entryPrice: 0, qty: 400, lastLtp: 2.5, pnl: 1000, pnlPercent: 0 }),
        ]);

        await service.reconcile('user_1', cfBook, []);

        expect(prisma.tradeTracker.create).not.toHaveBeenCalled();
        expect(prisma.tradeTracker.updateMany).toHaveBeenCalledTimes(1);
        const call = prisma.tradeTracker.updateMany.mock.calls[0][0];
        expect(call.where).toEqual({ id: 'cochin', userId: 'user_1', status: 'OPEN' });
        expect(call.data.entryPrice).toBe(1.4);
        expect(call.data.pnl).toBeCloseTo(440, 6); // (2.5 - 1.4) * 400
        expect(call.data.pnlPercent).toBeCloseTo((1.1 / 1.4) * 100, 6);
        expect(call.data).not.toHaveProperty('status');
        expect(log.mock.calls.map((c) => String(c[0])).join('')).toMatch(/cochin.*entryPrice 0 -> 1\.4/);
        log.mockRestore();
      });

      it('falls back to the broker ltp when the tracker has no last LTP', async () => {
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'cochin', token: '777', kind: 'POSITION', entryPrice: 0, qty: 400, lastLtp: null }),
        ]);

        await service.reconcile('user_1', cfBook, []);

        expect(prisma.tradeTracker.updateMany.mock.calls[0][0].data.pnl).toBeCloseTo(440, 6);
      });

      it('leaves it alone when the broker still reports no positive cost', async () => {
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'cochin', token: '777', kind: 'POSITION', entryPrice: 0, qty: 400 }),
        ]);

        await service.reconcile('user_1', [{ ...cfBook[0], cfbuyavgprice: '0' }], []);

        expect(prisma.tradeTracker.updateMany).not.toHaveBeenCalled();
      });

      it('never overwrites a positive entry price', async () => {
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'cochin', token: '777', kind: 'POSITION', entryPrice: 1.2, qty: 400 }),
        ]);

        await service.reconcile('user_1', cfBook, []);

        expect(prisma.tradeTracker.updateMany).not.toHaveBeenCalled();
      });
    });

    it('scopes the OPEN lookup by userId', async () => {
      await service.reconcile('user_9', [], []);
      expect(prisma.tradeTracker.findMany).toHaveBeenCalledWith({
        where: { userId: 'user_9', status: 'OPEN' },
      });
    });
  });

  describe('backfill', () => {
    it('snapshots the caller book via the ephemeral session and reconciles it', async () => {
      // Wire the isolated decrypt lease → disposable broker session, returning
      // one open position + one holding.
      const session = {
        getPositionsEnvelope: jest.fn().mockResolvedValue({
          status: true,
          data: [
            { symboltoken: '111', tradingsymbol: 'NIFTY', exchange: 'NFO', netqty: '25', avgnetprice: '100', ltp: '130' },
          ],
        }),
        getHoldingsEnvelope: jest.fn().mockResolvedValue({
          status: true,
          data: {
            holdings: [
              { symboltoken: '1594', tradingsymbol: 'INFY', exchange: 'NSE', quantity: '10', averageprice: '1000', ltp: '1050' },
            ],
          },
        }),
      };
      brokerFactory.withSession.mockImplementation((_creds: unknown, fn: any) => fn(session));
      decryptor.withDecryptedCredentials.mockImplementation(
        (_userId: string, _ctx: unknown, use: any) => use({ apiKey: 'k' }),
      );
      prisma.tradeTracker.findMany.mockResolvedValue([]);

      await service.backfill('user_1');

      expect(decryptor.withDecryptedCredentials).toHaveBeenCalledWith(
        'user_1',
        { reason: 'REVALIDATE' },
        expect.any(Function),
      );
      expect(prisma.tradeTracker.create).toHaveBeenCalledTimes(2);
    });

    describe('an unanswered read reaches reconcile as UNANSWERED, end to end', () => {
      // snapshotBook used to collapse a failed read into `[]` before reconcile
      // ever saw it — defeating reconcile's fetchedKinds guard, so one failed
      // broker read still closed every OPEN tracker and orphaned the sentinel's
      // verdicts. The SmartAPI client also never rejects: a failure comes back
      // as `{ status: false, data: null }` (or `{ status: 500 }` on HTTP error),
      // while Angel answers an EMPTY book as `{ status: true, data: null }` — so
      // `data` alone cannot tell the two apart; the envelope's status can.
      const AG8001 = { status: false, message: 'Invalid Token', errorcode: 'AG8001', data: null };
      const EMPTY_HOLDINGS = { status: true, data: { holdings: [] } };

      function ephemeralBook(positionsEnvelope: unknown, holdingsEnvelope: unknown = EMPTY_HOLDINGS) {
        const session = {
          getPositionsEnvelope: jest.fn().mockResolvedValue(positionsEnvelope),
          getHoldingsEnvelope: jest.fn().mockResolvedValue(holdingsEnvelope),
        };
        brokerFactory.withSession.mockImplementation((_creds: unknown, fn: any) => fn(session));
        decryptor.withDecryptedCredentials.mockImplementation(
          (_userId: string, _ctx: unknown, use: any) => use({ apiKey: 'k' }),
        );
      }

      beforeEach(() => {
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'live_pos', token: '111', kind: 'POSITION', exchange: 'MCX' }),
        ]);
      });

      it.each([
        ['a failed read (status false, data null)', AG8001],
        ['an HTTP-error object from the client ({ status: 500 })', { status: 500, message: 'Error' }],
        ['a null response', null],
        ['the client catch-block fallback ([])', []],
      ])('leaves OPEN POSITION trackers open on %s', async (_label, envelope) => {
        ephemeralBook(envelope);

        await service.backfill('user_1');

        expect(prisma.tradeTracker.updateMany).not.toHaveBeenCalled();
      });

      it.each([
        ['an empty array ({ status: true, data: [] })', { status: true, data: [] }],
        ["Angel's empty-book answer ({ status: true, data: null })", { status: true, data: null }],
      ])('closes OPEN POSITION trackers on %s', async (_label, envelope) => {
        ephemeralBook(envelope);

        await service.backfill('user_1');

        expect(prisma.tradeTracker.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.tradeTracker.updateMany.mock.calls[0][0]).toMatchObject({
          where: { id: 'live_pos', userId: 'user_1' },
          data: { status: 'CLOSED' },
        });
      });

      it('leaves OPEN HOLDING trackers open on a failed holdings read', async () => {
        prisma.tradeTracker.findMany.mockResolvedValue([
          tracker({ id: 'live_hold', token: '1594', kind: 'HOLDING' }),
        ]);
        ephemeralBook({ status: true, data: [] }, AG8001);

        await service.backfill('user_1');

        expect(prisma.tradeTracker.updateMany).not.toHaveBeenCalled();
      });

      it('applies the same rule on the shared feed session path (same client code as the user)', async () => {
        const api = {
          getPosition: jest.fn().mockResolvedValue(AG8001),
          getAllHolding: jest.fn().mockResolvedValue(EMPTY_HOLDINGS),
        };
        const auth = (service as unknown as {
          authService: { isAuthenticated: () => boolean; getSmartApi: () => unknown; getClientId: () => string };
        }).authService;
        auth.isAuthenticated = () => true;
        auth.getSmartApi = () => api;
        auth.getClientId = () => 'C1';
        decryptor.withDecryptedCredentials.mockImplementation(
          (_userId: string, _ctx: unknown, use: any) => use({ apiKey: 'k', clientId: 'C1' }),
        );
        brokerFactory.borrow.mockImplementation((client: any, _id: string, fn: any) =>
          fn({ getPositionsEnvelope: () => client.getPosition(), getHoldingsEnvelope: () => client.getAllHolding() }));

        await service.backfill('user_1');

        expect(api.getPosition).toHaveBeenCalled();
        expect(brokerFactory.withSession).not.toHaveBeenCalled();
        expect(prisma.tradeTracker.updateMany).not.toHaveBeenCalled();
      });
    });
  });

  describe('applyTick / flushTicks', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const NSE_111 = { exchange: 'NSE', token: '111' };

    it('debounces: many calls within the window schedule ONE flush', async () => {
      const flushSpy = jest.spyOn(service, 'flushTicks').mockResolvedValue(undefined);

      service.applyTick(NSE_111, 100);
      service.applyTick(NSE_111, 101);
      service.applyTick({ exchange: 'NSE', token: '222' }, 200);
      expect(flushSpy).not.toHaveBeenCalled(); // still debouncing

      jest.advanceTimersByTime(3_000);
      expect(flushSpy).toHaveBeenCalledTimes(1);
    });

    it('ignores empty tokens, a missing exchange and non-positive ltp', async () => {
      const flushSpy = jest.spyOn(service, 'flushTicks').mockResolvedValue(undefined);
      service.applyTick({ exchange: 'NSE', token: '' }, 100);
      service.applyTick({ exchange: '', token: '111' }, 100);
      service.applyTick(NSE_111, 0);
      service.applyTick(NSE_111, -5);
      jest.advanceTimersByTime(3_000);
      expect(flushSpy).not.toHaveBeenCalled();
    });

    it('flushTicks writes the computed patch for every OPEN tracker on the exchange + token', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue([
        tracker({ id: 'a', token: '111', exchange: 'NSE', entryPrice: 100, qty: 10, holdingHigh: 100, holdingLow: 100 }),
      ]);
      service.applyTick(NSE_111, 130);

      await service.flushTicks();

      expect(prisma.tradeTracker.findMany).toHaveBeenCalledWith({
        where: { status: 'OPEN', token: { in: ['111'] } },
      });
      const call = prisma.tradeTracker.updateMany.mock.calls[0][0];
      expect(call.where).toEqual({ id: 'a', userId: 'user_1' });
      expect(call.data).toMatchObject({
        holdingHigh: 130,
        lastLtp: 130,
        pnl: 300, // (130-100)*10
        pnlPercent: 30,
      });
    });

    it('keeps the same token on two exchanges apart', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue([
        tracker({ id: 'cash', token: '500', exchange: 'NSE', entryPrice: 100, qty: 1 }),
        tracker({ id: 'commodity', token: '500', exchange: 'MCX', entryPrice: 7000, qty: 1 }),
      ]);
      service.applyTick({ exchange: 'NSE', token: '500' }, 130);
      await service.flushTicks();
      expect(prisma.tradeTracker.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.tradeTracker.updateMany.mock.calls[0][0].where).toEqual({ id: 'cash', userId: 'user_1' });
      expect(prisma.tradeTracker.updateMany.mock.calls[0][0].data).toMatchObject({ lastLtp: 130 });

      prisma.tradeTracker.updateMany.mockClear();
      service.applyTick({ exchange: 'MCX', token: '500' }, 7010);
      await service.flushTicks();
      expect(prisma.tradeTracker.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.tradeTracker.updateMany.mock.calls[0][0].where).toEqual({ id: 'commodity', userId: 'user_1' });
    });

    it('matches a lower-case exchange on the row', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue([tracker({ id: 'opt', token: '35001', exchange: 'nfo' })]);
      service.applyTick({ exchange: 'NFO', token: '35001' }, 120);
      await service.flushTicks();
      expect(prisma.tradeTracker.updateMany.mock.calls[0][0].where).toEqual({ id: 'opt', userId: 'user_1' });
    });

    it('a user-scoped (hub) tick prices only that user; a market-wide (legacy) tick prices every holder; the scoped one wins for its user', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue([
        tracker({ id: 'mine', userId: 'owner', token: '35001', exchange: 'NFO', entryPrice: 100, qty: 1 }),
        tracker({ id: 'theirs', userId: 'u2', token: '35001', exchange: 'NFO', entryPrice: 100, qty: 1 }),
      ]);
      service.applyTick({ exchange: 'NFO', token: '35001' }, 120, { userId: 'owner' });
      await service.flushTicks();
      expect(prisma.tradeTracker.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.tradeTracker.updateMany.mock.calls[0][0].where).toEqual({ id: 'mine', userId: 'owner' });

      prisma.tradeTracker.updateMany.mockClear();
      service.applyTick({ exchange: 'NFO', token: '35001' }, 118);
      service.applyTick({ exchange: 'NFO', token: '35001' }, 121, { userId: 'owner' });
      await service.flushTicks();
      const byId = new Map(
        prisma.tradeTracker.updateMany.mock.calls.map((c) => [c[0].where.id, c[0].data.lastLtp] as const),
      );
      expect(byId).toEqual(new Map([['mine', 121], ['theirs', 118]]));
    });

    it('flushTicks is a no-op when nothing is pending', async () => {
      await service.flushTicks();
      expect(prisma.tradeTracker.findMany).not.toHaveBeenCalled();
    });
  });

  describe('distinctOpenTokens caching', () => {
    // The poller sweeps every 4s — ~900 queries an hour to a remote serverless
    // Postgres for a set that changes every 10 minutes at most. The cache exists
    // to delete that load; these tests exist because the failure mode of getting
    // it wrong is a live position that silently stops being priced.
    const rows = [
      { token: '1594', symbol: 'INFY', exchange: 'NSE', kind: 'HOLDING' },
      { token: '111', symbol: 'NIFTY24AUG24000CE', exchange: 'NFO', kind: 'POSITION' },
      // NOT 'RELIANCE': byFeedPriority's derivative test is a /(CE|PE|FUT)$/
      // suffix match, which RELIANCE trips on its trailing "CE".
      { token: '2885', symbol: 'TCS', exchange: 'NSE', kind: 'POSITION' },
      { token: '222', symbol: 'BANKNIFTYFUT', exchange: 'NFO', kind: 'HOLDING' },
    ];

    it('serves a second call inside the TTL WITHOUT touching the database', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue(rows);

      const first = await service.distinctOpenTokens();
      const second = await service.distinctOpenTokens();

      expect(prisma.tradeTracker.findMany).toHaveBeenCalledTimes(1);
      expect(second).toEqual(first);
    });

    it('keeps the byFeedPriority order — F&O before cash, positions before holdings', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue(rows);

      // Derivative position, derivative holding, cash position, cash holding.
      expect(await service.distinctOpenTokens()).toEqual(['111', '222', '2885', '1594']);
      // ...and the cached read must return the SAME queue, not the store order.
      expect(await service.distinctOpenTokens()).toEqual(['111', '222', '2885', '1594']);
    });

    it('hands out a copy, so a caller sorting the result cannot reorder the feed queue', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue(rows);

      const first = await service.distinctOpenTokens();
      first.sort(); // a caller doing something reasonable to its own array
      expect(await service.distinctOpenTokens()).toEqual(['111', '222', '2885', '1594']);
    });

    it('refetches after a reconcile OPENS a tracker — a new position must reach the feed', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue(rows);
      await service.distinctOpenTokens();
      expect(prisma.tradeTracker.findMany).toHaveBeenCalledTimes(1);

      // Nothing tracked yet → the position below is first-seen and gets created.
      prisma.tradeTracker.findMany.mockResolvedValue([]);
      await service.reconcile(
        'user_1',
        [{ symboltoken: '999', tradingsymbol: 'NIFTY', exchange: 'NFO', netqty: '50', avgnetprice: '100', ltp: '120' }],
        [],
      );
      expect(prisma.tradeTracker.create).toHaveBeenCalledTimes(1);

      const findManyCalls = prisma.tradeTracker.findMany.mock.calls.length;
      await service.distinctOpenTokens();
      expect(prisma.tradeTracker.findMany.mock.calls.length).toBe(findManyCalls + 1);
    });

    it('refetches after a reconcile CLOSES a tracker — an exited leg must free its slot', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue(rows);
      await service.distinctOpenTokens();

      prisma.tradeTracker.findMany.mockResolvedValue([
        tracker({ id: 'gone_1', token: '1594', kind: 'HOLDING' }),
      ]);
      await service.reconcile('user_1', [], []); // empty answer → closes it
      expect(prisma.tradeTracker.updateMany).toHaveBeenCalledTimes(1);

      const findManyCalls = prisma.tradeTracker.findMany.mock.calls.length;
      await service.distinctOpenTokens();
      expect(prisma.tradeTracker.findMany.mock.calls.length).toBe(findManyCalls + 1);
    });

    it('does NOT refetch after a reconcile that changed nothing', async () => {
      // The whole point of the cache: the common case is a no-op reconcile.
      prisma.tradeTracker.findMany.mockResolvedValue(rows);
      await service.distinctOpenTokens();

      prisma.tradeTracker.findMany.mockResolvedValue([]);
      await service.reconcile('user_1', [], []); // nothing to open, nothing to close

      const findManyCalls = prisma.tradeTracker.findMany.mock.calls.length;
      await service.distinctOpenTokens();
      expect(prisma.tradeTracker.findMany.mock.calls.length).toBe(findManyCalls);
    });

    it('self-heals past the TTL, so a MISSED invalidation cannot freeze the queue forever', async () => {
      jest.useFakeTimers();
      prisma.tradeTracker.findMany.mockResolvedValue(rows);

      await service.distinctOpenTokens();
      jest.advanceTimersByTime(59_000);
      await service.distinctOpenTokens();
      expect(prisma.tradeTracker.findMany).toHaveBeenCalledTimes(1); // still fresh

      jest.advanceTimersByTime(2_000); // past the 60s backstop
      await service.distinctOpenTokens();
      expect(prisma.tradeTracker.findMany).toHaveBeenCalledTimes(2);
    });
  });

  describe('openTrackerRefsByUser', () => {
    // The batched-quote sweep needs the owner and the exchange, neither of which
    // distinctOpenTokens carries — there is no shared feed account, so a token
    // without its user is unquotable.
    const rows = [
      { userId: 'u1', token: '1594', symbol: 'INFY', exchange: 'NSE', kind: 'HOLDING' },
      { userId: 'u1', token: '111', symbol: 'NIFTY24AUG24000CE', exchange: 'NFO', kind: 'POSITION' },
      { userId: 'u2', token: '2885', symbol: 'TCS', exchange: 'NSE', kind: 'POSITION' },
    ];

    it('groups every OPEN tracker under its owning user, with the exchange', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue(rows);

      const byUser = await service.openTrackerRefsByUser();

      expect([...byUser.keys()].sort()).toEqual(['u1', 'u2']);
      expect(byUser.get('u1')).toEqual([
        { token: '111', exchange: 'NFO' }, // derivative first
        { token: '1594', exchange: 'NSE' },
      ]);
      expect(byUser.get('u2')).toEqual([{ token: '2885', exchange: 'NSE' }]);
    });

    it('does not ask the broker twice for one token the user holds two ways', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue([
        { userId: 'u1', token: '111', symbol: 'TCS', exchange: 'NSE', kind: 'POSITION' },
        { userId: 'u1', token: '111', symbol: 'TCS', exchange: 'NSE', kind: 'HOLDING' },
      ]);

      expect((await service.openTrackerRefsByUser()).get('u1')).toEqual([
        { token: '111', exchange: 'NSE' },
      ]);
    });

    it('serves a second call inside the TTL WITHOUT touching the database', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue(rows);

      await service.openTrackerRefsByUser();
      await service.openTrackerRefsByUser();

      expect(prisma.tradeTracker.findMany).toHaveBeenCalledTimes(1);
    });

    it('hands out copies, so a caller filtering its group cannot shrink the next sweep', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue(rows);

      const first = await service.openTrackerRefsByUser();
      first.get('u1')!.length = 0;
      first.delete('u2');

      const second = await service.openTrackerRefsByUser();
      expect(second.get('u1')).toHaveLength(2);
      expect(second.has('u2')).toBe(true);
    });

    it('is invalidated with the token queue when a reconcile opens a tracker', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue(rows);
      await service.openTrackerRefsByUser();

      prisma.tradeTracker.findMany.mockResolvedValue([]);
      await service.reconcile(
        'user_1',
        [{ symboltoken: '999', tradingsymbol: 'NIFTY', exchange: 'NFO', netqty: '50', avgnetprice: '100', ltp: '120' }],
        [],
      );

      const calls = prisma.tradeTracker.findMany.mock.calls.length;
      await service.openTrackerRefsByUser();
      expect(prisma.tradeTracker.findMany.mock.calls.length).toBe(calls + 1);
    });
  });

  describe('openPositionRefsByUser', () => {
    it('carries each instrument’s symbol, keeps one token on two exchanges as two instruments, and shares the cache', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue([
        { userId: 'owner', token: '35001', symbol: 'NIFTY26OCT25000CE', exchange: 'NFO', kind: 'POSITION' },
        { userId: 'owner', token: '35001', symbol: 'CRUDEOIL26OCTFUT', exchange: 'MCX', kind: 'POSITION' },
        { userId: 'owner', token: '2885', symbol: 'RELIANCE-EQ', exchange: 'NSE', kind: 'HOLDING' },
      ]);

      expect((await service.openPositionRefsByUser()).get('owner')).toEqual([
        { exchange: 'NFO', token: '35001', symbol: 'NIFTY26OCT25000CE' },
        { exchange: 'MCX', token: '35001', symbol: 'CRUDEOIL26OCTFUT' },
        { exchange: 'NSE', token: '2885', symbol: 'RELIANCE-EQ' },
      ]);
      expect((await service.openTrackerRefsByUser()).get('owner')).toEqual([
        { token: '35001', exchange: 'NFO' },
        { token: '35001', exchange: 'MCX' },
        { token: '2885', exchange: 'NSE' },
      ]);
      // One database read serves both views.
      expect(prisma.tradeTracker.findMany).toHaveBeenCalledTimes(1);
    });

    it('falls back to the token when the broker gave no tradingsymbol', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue([
        { userId: 'owner', token: '35001', symbol: '', exchange: 'NFO', kind: 'POSITION' },
      ]);
      expect((await service.openPositionRefsByUser()).get('owner')).toEqual([{ exchange: 'NFO', token: '35001', symbol: '35001' }]);
    });
  });

  describe('recentExitRefsByUser (M0 F1)', () => {
    const at = (iso: string) => new Date(iso);
    const closed = (token: string, exchange: string, exitTime: string, userId = 'owner') => ({
      userId,
      token,
      symbol: `SYM${token}`,
      exchange,
      kind: 'POSITION',
      exitTime: at(exitTime),
    });
    /** Route the OPEN-set read and the CLOSED read apart (both use tradeTracker.findMany). */
    function rows(open: unknown[], closedRows: unknown[]) {
      prisma.tradeTracker.findMany.mockImplementation(async (args: { where?: { status?: string } }) =>
        args?.where?.status === 'OPEN' ? open : closedRows,
      );
    }
    const closedCall = () => {
      const calls = prisma.tradeTracker.findMany.mock.calls.filter((c) => c[0]?.where?.status === 'CLOSED');
      return calls[calls.length - 1][0];
    };

    it('a tracker CLOSED today is included as recent-exit; one closed yesterday is not; after venue close none are', async () => {
      // 2026-11-30 13:30 IST.
      const now = at('2026-11-30T08:00:00Z');
      rows([], [
        closed('110600', 'NFO', '2026-11-30T07:30:00Z'), // 13:00 IST today
        closed('136296', 'NFO', '2026-11-29T09:00:00Z'), // yesterday
      ]);
      const out = await service.recentExitRefsByUser(now, 6);
      expect(out.get('owner')).toEqual([{ exchange: 'NFO', token: '110600', symbol: 'SYM110600' }]);
      const where = closedCall().where;
      // From today's IST midnight (2026-11-29T18:30Z) up to now.
      expect(where.exitTime.gte).toEqual(at('2026-11-29T18:30:00Z'));
      expect(where.exitTime.lte).toEqual(now);

      // 16:00 IST: NFO is shut, the MCX evening session is open.
      rows([], [closed('110600', 'NFO', '2026-11-30T07:30:00Z'), closed('578779', 'MCX', '2026-11-30T09:00:00Z')]);
      const evening = await service.recentExitRefsByUser(at('2026-11-30T10:30:00Z'), 6);
      expect(evening.get('owner')).toEqual([{ exchange: 'MCX', token: '578779', symbol: 'SYM578779' }]);

      // 23:58 IST: every venue is shut.
      const late = await service.recentExitRefsByUser(at('2026-11-30T18:28:00Z'), 6);
      expect(late.get('owner') ?? []).toEqual([]);
    });

    it('newest first, one ref per instrument, capped at the limit, and never a contract that is OPEN again', async () => {
      const now = at('2026-11-30T08:00:00Z');
      const exits = Array.from({ length: 10 }, (_, i) =>
        closed(`9${i}`, 'NFO', new Date(Date.parse('2026-11-30T04:00:00Z') + i * 60_000).toISOString()),
      );
      // The DB orders newest first; an instrument exited twice keeps only its newest exit; 98 is OPEN again.
      const ordered = [closed('99', 'NFO', '2026-11-30T07:59:00Z'), ...exits.reverse()];
      rows([{ userId: 'owner', token: '98', symbol: 'SYM98', exchange: 'NFO', kind: 'POSITION' }], ordered);
      const out = await service.recentExitRefsByUser(now, 6);
      expect(out.get('owner')!.map((r) => r.token)).toEqual(['99', '97', '96', '95', '94', '93']);
      expect(closedCall().orderBy).toEqual({ exitTime: 'desc' });
    });

    it('a non-hub exit never crowds out a hub one: 6 hub exits are returned when the newest is CDS', async () => {
      const now = at('2026-11-30T08:00:00Z');
      const hub = Array.from({ length: 6 }, (_, i) =>
        closed(`8${i}`, 'NFO', new Date(Date.parse('2026-11-30T05:00:00Z') - i * 60_000).toISOString()),
      );
      rows([], [closed('1', 'CDS', '2026-11-30T07:59:00Z'), ...hub]);
      const out = await service.recentExitRefsByUser(now, 6, () => true);
      expect(out.get('owner')!.map((r) => r.token)).toEqual(['80', '81', '82', '83', '84', '85']);
    });
  });

  describe('list → DTO mapping', () => {
    it('maps rows to the §5 DTO with ISO dates and explicit nulls', async () => {
      const entryTime = new Date('2026-07-11T04:00:00.000Z');
      const updatedAt = new Date('2026-07-11T06:00:00.000Z');
      prisma.tradeTracker.findMany.mockResolvedValue([
        tracker({
          id: 'open_1',
          status: 'OPEN',
          entryTime,
          updatedAt,
          exitPrice: null,
          exitTime: null,
          holdingHigh: 120,
          holdingLow: 95,
          dayHigh: 118,
          dayLow: 110,
          lastLtp: 115,
          pnl: 150,
          pnlPercent: 15,
        }),
      ]);

      const dtos = await service.list('user_1');

      expect(prisma.tradeTracker.findMany).toHaveBeenCalledWith({
        where: { userId: 'user_1' },
        orderBy: { entryTime: 'desc' },
      });
      expect(dtos[0]).toEqual({
        id: 'open_1',
        symbol: 'INFY',
        exchange: 'NSE',
        token: '1594',
        kind: 'HOLDING',
        entryPrice: 100,
        qty: 10,
        entryTime: '2026-07-11T04:00:00.000Z',
        exitPrice: null,
        exitTime: null,
        status: 'OPEN',
        holdingHigh: 120,
        holdingLow: 95,
        dayHigh: 118,
        dayLow: 110,
        lastLtp: 115,
        pnl: 150,
        pnlPercent: 15,
        updatedAt: '2026-07-11T06:00:00.000Z',
      });
    });

    it('emits ISO exit fields for a CLOSED tracker', async () => {
      const exitTime = new Date('2026-07-11T09:00:00.000Z');
      prisma.tradeTracker.findMany.mockResolvedValue([
        tracker({ status: 'CLOSED', exitPrice: 130, exitTime }),
      ]);
      const [dto] = await service.list('user_1');
      expect(dto.status).toBe('CLOSED');
      expect(dto.exitPrice).toBe(130);
      expect(dto.exitTime).toBe('2026-07-11T09:00:00.000Z');
    });
  });

  describe('listSold', () => {
    it('queries CLOSED only, newest exit first, scoped to the caller', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue([]);
      await service.listSold('user_7');
      expect(prisma.tradeTracker.findMany).toHaveBeenCalledWith({
        where: { userId: 'user_7', status: 'CLOSED' },
        orderBy: { exitTime: 'desc' },
      });
    });

    it('maps a CLOSED row to the sold DTO with ISO dates and explicit nulls', async () => {
      const exitTime = new Date('2026-07-11T09:00:00.000Z');
      prisma.tradeTracker.findMany.mockResolvedValue([
        tracker({
          id: 'sold_1',
          status: 'CLOSED',
          kind: 'HOLDING',
          entryPrice: 100,
          qty: 10,
          exitPrice: 130,
          exitTime,
          pnl: 300,
          pnlPercent: 30,
          holdingHigh: 140,
          holdingLow: 95,
        }),
      ]);

      const [dto] = await service.listSold('user_1');

      expect(dto).toEqual({
        id: 'sold_1',
        symbol: 'INFY',
        exchange: 'NSE',
        token: '1594',
        kind: 'HOLDING',
        entryPrice: 100,
        qty: 10,
        exitPrice: 130,
        exitTime: '2026-07-11T09:00:00.000Z',
        pnl: 300,
        pnlPercent: 30,
        holdingHigh: 140,
        holdingLow: 95,
      });
      // No open-book fields leak into the sold contract.
      expect(dto).not.toHaveProperty('dayHigh');
      expect(dto).not.toHaveProperty('lastLtp');
      expect(dto).not.toHaveProperty('status');
    });

    it('maps null exit/pnl/extremes to null (never undefined)', async () => {
      prisma.tradeTracker.findMany.mockResolvedValue([
        tracker({
          status: 'CLOSED',
          exitPrice: null,
          exitTime: null,
          pnl: null,
          pnlPercent: null,
          holdingHigh: null,
          holdingLow: null,
        }),
      ]);
      const [dto] = await service.listSold('user_1');
      expect(dto.exitPrice).toBeNull();
      expect(dto.exitTime).toBeNull();
      expect(dto.pnl).toBeNull();
      expect(dto.pnlPercent).toBeNull();
      expect(dto.holdingHigh).toBeNull();
      expect(dto.holdingLow).toBeNull();
    });
  });

  describe('listSoldOhlc', () => {
    it('404s when the tracker is not the caller’s', async () => {
      prisma.tradeTracker.findFirst.mockResolvedValue(null);
      await expect(service.listSoldOhlc('user_1', 'nope')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prisma.tradeTracker.findFirst).toHaveBeenCalledWith({
        where: { id: 'nope', userId: 'user_1' },
      });
      expect(adapter.getHistoricalData).not.toHaveBeenCalled();
    });

    it('fetches DAILY candles over the window and maps them to the OHLC DTO', async () => {
      const entryTime = new Date('2026-06-01T04:00:00.000Z');
      const exitTime = new Date('2026-06-20T09:00:00.000Z');
      prisma.tradeTracker.findFirst.mockResolvedValue(
        tracker({
          id: 'sold_1',
          symbol: 'INFY',
          exchange: 'NSE',
          token: '1594',
          status: 'CLOSED',
          entryTime,
          exitTime,
        }),
      );
      adapter.getHistoricalData.mockResolvedValue([
        { timestamp: '2026-06-02T00:00:00.000Z', open: '100', high: '110', low: '95', close: '105' },
        { timestamp: '2026-06-03T00:00:00.000Z', open: 105, high: 112, low: 104, close: 109 },
      ]);

      const res = await service.listSoldOhlc('user_1', 'sold_1');

      // token + exchange + DAILY interval, in that arg order.
      expect(adapter.getHistoricalData).toHaveBeenCalledTimes(1);
      const [token, exchange, interval, from, to] =
        adapter.getHistoricalData.mock.calls[0];
      expect(token).toBe('1594');
      expect(exchange).toBe('NSE');
      expect(interval).toBe('ONE_DAY');
      const DAY = 24 * 60 * 60 * 1000;
      expect((from as Date).getTime()).toBe(entryTime.getTime() - 3 * DAY);
      expect((to as Date).getTime()).toBe(exitTime.getTime() + 10 * DAY);

      expect(res.symbol).toBe('INFY');
      expect(res.ohlc).toEqual([
        { date: '2026-06-02T00:00:00.000Z', open: 100, high: 110, low: 95, close: 105 },
        { date: '2026-06-03T00:00:00.000Z', open: 105, high: 112, low: 104, close: 109 },
      ]);
    });

    it('degrades to an empty series when the adapter throws (never 500s)', async () => {
      prisma.tradeTracker.findFirst.mockResolvedValue(
        tracker({ id: 'sold_1', symbol: 'INFY', status: 'CLOSED', exitTime: new Date() }),
      );
      adapter.getHistoricalData.mockRejectedValue(new Error('angel down'));

      const res = await service.listSoldOhlc('user_1', 'sold_1');

      expect(res).toEqual({ symbol: 'INFY', ohlc: [] });
    });

    it('degrades to an empty series when the adapter returns a non-array', async () => {
      prisma.tradeTracker.findFirst.mockResolvedValue(
        tracker({ id: 'sold_1', symbol: 'INFY', status: 'CLOSED', exitTime: new Date() }),
      );
      adapter.getHistoricalData.mockResolvedValue(null);

      const res = await service.listSoldOhlc('user_1', 'sold_1');

      expect(res).toEqual({ symbol: 'INFY', ohlc: [] });
    });
  });
});

/**
 * Safety batch 2, item 3: the shared AngelOneAuthService session resolves its
 * credentials ENV-FIRST, so it can be another Angel account than this user's
 * vault one even when the user isFeedAccount. snapshotBook must read the user's
 * book only through a session on THAT user's own account.
 */
describe('TradeTrackerService.snapshotBook — whose account is read', () => {
  const USER_CREDS = { apiKey: 'UK', apiSecret: 'US', clientId: 'U123', password: 'PW', totpSecret: 'JBSWY3DPEHPK3PXP' };
  const book = (owner: string) => ({ status: true, data: [{ symboltoken: owner, tradingsymbol: owner, exchange: 'NSE', netqty: '1' }] });
  const holdings = { status: true, data: { holdings: [] } };

  function client(owner: string) {
    return {
      generateSession: jest.fn(async () => ({ data: { jwtToken: 'jwt' } })),
      logout: jest.fn(async () => ({})),
      placeOrder: jest.fn(), getRMS: jest.fn(), getProfile: jest.fn(), getTradeBook: jest.fn(), getOrderBook: jest.fn(),
      getPosition: jest.fn(async () => book(owner)),
      getAllHolding: jest.fn(async () => holdings),
    };
  }

  function build(opts: { sharedClientId: string; warm?: boolean }) {
    const ephemeral = client('EPHEMERAL');
    const shared = client('SHARED');
    const warm = client('WARM');
    const factory = new PerUserBrokerSessionFactory(() => ephemeral);
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue({ isFeedAccount: true }) } };
    const decryptor = { withDecryptedCredentials: jest.fn(async (_u: string, _c: unknown, use: any) => use({ ...USER_CREDS })) };
    const authService = { isAuthenticated: () => true, getSmartApi: jest.fn(() => shared), getClientId: () => opts.sharedClientId };
    const release = jest.fn();
    const userFeeds = {
      leaseRestClient: jest.fn(() => (opts.warm ? { client: warm, clientId: 'U123', release } : null)),
      hasSession: jest.fn(() => !!opts.warm),
    };
    const service = new TradeTrackerService(
      prisma as never, decryptor as never, factory, authService as never, {} as never, userFeeds as never,
    );
    return { service, ephemeral, shared, warm, decryptor, release };
  }

  it('isFeedAccount user whose vault client code differs from the env-first feed account: the shared session is NOT used', async () => {
    const h = build({ sharedClientId: 'ENV999' });
    const r = await h.service.snapshotBook('user_1');
    expect(h.shared.getPosition).not.toHaveBeenCalled();
    expect(h.ephemeral.generateSession).toHaveBeenCalledWith('U123', 'PW', expect.any(String));
    expect(r.positions).toEqual(book('EPHEMERAL').data);
  });

  it('warm per-user feed session is used without any login', async () => {
    const h = build({ sharedClientId: 'ENV999', warm: true });
    const r = await h.service.snapshotBook('user_1');
    expect(r.positions).toEqual(book('WARM').data);
    expect(h.warm.generateSession).not.toHaveBeenCalled();
    expect(h.ephemeral.generateSession).not.toHaveBeenCalled();
    expect(h.shared.getPosition).not.toHaveBeenCalled();
    expect(h.decryptor.withDecryptedCredentials).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalled();
  });

  it('the shared feed session is used (no second login) only when its client code equals the user\'s', async () => {
    const h = build({ sharedClientId: 'U123' });
    const r = await h.service.snapshotBook('user_1');
    expect(r.positions).toEqual(book('SHARED').data);
    expect(h.ephemeral.generateSession).not.toHaveBeenCalled();
  });
});
