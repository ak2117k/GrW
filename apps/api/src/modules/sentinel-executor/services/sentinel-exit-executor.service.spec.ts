// apps/api/src/modules/sentinel-executor/services/sentinel-exit-executor.service.spec.ts
import { SentinelExitExecutor } from './sentinel-exit-executor.service';
import { FeedSessionNotReadyError, NoFeedSessionError } from './owner-broker-session.provider';
import { parseAutoExitConfig } from '../domain/auto-exit.config';
import { aiExitOrderTag } from '../domain/exit-order';
import { UNKNOWN_FATE_REASONS } from '../domain/auto-exit.types';
import { PerUserBrokerSessionFactory } from '../../auto-execution/services/per-user-broker-session.factory';
import type { PendingVerdict } from '../repositories/ai-exit-execution.repository';
import { bypassRecord } from '../../exit-discipline/decision';
import { parseExitDisciplineConfig } from '../../exit-discipline/config';
import type { GateRecordV1 } from '../../exit-discipline/types';
import { ExitGateService } from './exit-gate.service';
import * as opsAlert from '../../../common/utils/ops-alert';
import { ExitAuthorityRouter } from './exit-authority-router.service';
import { TradeAlarmsService } from '../../exit-authority/services/trade-alarms.service';
import { TradeAlarmRepository } from '../../exit-authority/repositories/trade-alarm.repository';

const NOW = new Date('2026-10-12T10:00:00Z');
const V: PendingVerdict = {
  id: 'cm9verdict000000000000001', userId: 'owner', trackerId: 't1',
  symbol: 'CRUDEOIL15OCT268950CE', reason: 'thesis broken', createdAt: new Date(NOW.getTime() - 5_000),
};
// R16: MCX has no default unit, so the live fixtures configure it explicitly.
const LIVE = parseAutoExitConfig({
  AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units',
});
const LIVE_NO_MCX_UNIT = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner' });
const DRY = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_USER_IDS: 'owner' });
const DRY_MCX_UNITS = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units' });

const posRow = (netqty: string, ltp = '50.25', extra: Record<string, unknown> = {}) => ({
  tradingsymbol: 'CRUDEOIL15OCT268950CE', symboltoken: '445566', exchange: 'MCX',
  producttype: 'CARRYFORWARD', netqty, ltp, ...extra,
});
const env = (data: unknown) => ({ status: true, data });

/** A trade_alarms row for the harness (F3). Missing fields: tracker t1, status OPEN, no snooze, unanswered. */
type AlarmFixture = { id?: string; rule: string; trackerId?: string; status?: string; snoozedUntil?: Date | null; answerVerdictId?: string | null };
type Where = Record<string, unknown>;
/** A tiny Prisma where evaluator: equality, { in }, { lte }, null, nested OR — enough for the executor's alarm query. */
function matches(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return (cond as Where[]).some((w) => matches(row, w));
    const val = row[k];
    if (cond === null) return val == null;
    if (cond instanceof Date) return val instanceof Date && val.getTime() === cond.getTime();
    if (typeof cond === 'object') {
      const c = cond as { in?: unknown[]; lte?: Date };
      if (c.in) return c.in.includes(val);
      if (c.lte) return val instanceof Date && val.getTime() <= c.lte.getTime();
      throw new Error(`harness where: unsupported condition on ${k}`);
    }
    return val === cond;
  });
}

function harness(opts: {
  positions?: unknown[];         // successive getPositionsEnvelope answers (an Error is thrown)
  books?: unknown[];             // successive getOrderBookEnvelope answers (an Error is thrown)
  place?: unknown[];             // successive placeOrderClassified results
  cancel?: unknown[];            // successive cancelOrderClassified results
  claim?: string | null;
  tracker?: unknown;
  counted?: number;
  inFlight?: boolean;
  open?: boolean;
  tick?: number | null;
  lotSize?: number | null;
  gate?: { enabled: () => boolean; load: jest.Mock; decide: jest.Mock };
  /** Exit authority ports (absent ⇒ today's 6-arg constructor). */
  authority?: { live: boolean };
  /**
   * trade_alarms rows on the tracker (F3: the exit's hard-loss alarm); default none. prisma.tradeAlarm.findMany
   * applies the query's where clause to them (status OPEN when absent).
   */
  alarms?: AlarmFixture[] | Error;
} = {}) {
  const calls: string[] = [];
  const queue = <T>(xs: T[] | undefined, dflt: T) => {
    const q = [...(xs ?? [])];
    return () => (q.length > 1 ? q.shift()! : q[0] ?? dflt);
  };
  const answer = (x: unknown) => {
    if (x instanceof Error) throw x;
    return x;
  };
  const nextPos = queue(opts.positions, env([posRow('100')]) as unknown);
  const nextBook = queue(opts.books, env([]) as unknown);
  const nextPlace = queue(opts.place, { orderId: 'O1', status: 'PLACED', message: 'SUCCESS' } as unknown);
  const nextCancel = queue(opts.cancel, { status: 'ACCEPTED', message: 'SUCCESS' } as unknown);

  const session = {
    getPositionsEnvelope: jest.fn(async () => { calls.push('positions'); return answer(nextPos()); }),
    getOrderBookEnvelope: jest.fn(async () => { calls.push('book'); return answer(nextBook()); }),
    placeOrderClassified: jest.fn(async (o: any, tag: string) => { calls.push(`place:${o.orderType}:${tag}`); return nextPlace(); }),
    cancelOrderClassified: jest.fn(async (variety: string, orderId: string) => { calls.push(`cancel:${variety}:${orderId}`); return nextCancel(); }),
  };
  const repo = {
    claim: jest.fn(async () => { calls.push('claim'); return opts.claim === undefined ? 'row1' : opts.claim; }),
    update: jest.fn(async (_id: string, patch: any) => { calls.push(`update:${patch.status ?? (patch.quantity != null ? 'plan' : String(patch.reason ?? '-').split(':')[0])}`); }),
    countCountedSince: jest.fn(async () => opts.counted ?? 0),
    hasInFlight: jest.fn(async () => opts.inFlight ?? false),
  };
  const prisma = {
    tradeTracker: {
      findUnique: jest.fn(async () => (opts.tracker === undefined
        ? { id: 't1', userId: 'owner', status: 'OPEN', kind: 'POSITION', exchange: 'MCX', token: '445566', qty: 100 }
        : opts.tracker)),
    },
    instrument: {
      findFirst: jest.fn(async () => (opts.tick === null
        ? null
        : { tickSize: opts.tick === undefined ? 10 : opts.tick, lotSize: opts.lotSize ?? null })),
    },
    tradeAlarm: {
      findMany: jest.fn(async (q: { where: Where }) => {
        const rows = answer(opts.alarms ?? []) as AlarmFixture[];
        return rows.map((r) => ({ trackerId: 't1', status: 'OPEN', snoozedUntil: null, answerVerdictId: null, ...r }))
          .filter((r) => matches(r as unknown as Record<string, unknown>, q.where));
      }),
    },
  };
  const sessions = {
    withOwnerSession: jest.fn(async (_u: string, fn: any) => fn(session, 'user-feed')),
    reloginOwner: jest.fn(async () => { calls.push('relogin'); return true; }),
  };
  const gate = opts.gate ?? { enabled: () => false, load: jest.fn(), decide: jest.fn() };
  const clock = { isOpen: jest.fn(() => opts.open ?? true), minutesToClose: jest.fn(() => 419), tradingWindow: jest.fn(() => null) };
  const sleep = jest.fn(async () => undefined);
  const escalation = { blockedExit: jest.fn(async (..._a: any[]) => undefined) };
  const state = { isLive: jest.fn(() => opts.authority?.live === true) };
  const ex = opts.authority
    ? new SentinelExitExecutor(repo as never, prisma as never, sessions as never, clock as never, sleep, gate as never, state, escalation)
    : new SentinelExitExecutor(repo as never, prisma as never, sessions as never, clock as never, sleep, gate as never);
  const lastPatch = () => repo.update.mock.calls.at(-1)?.[1];
  const patches = () => repo.update.mock.calls.map((c) => c[1]);
  return { ex, session, repo, prisma, sessions, calls, lastPatch, patches, sleep, gate, escalation, state };
}

describe('SentinelExitExecutor', () => {
  it('claims BEFORE any broker call, and a lost claim makes no broker call at all', async () => {
    const h = harness();
    await h.ex.process(V, LIVE, NOW);
    expect(h.calls[0]).toBe('claim');
    expect(h.calls.indexOf('claim')).toBeLessThan(h.calls.findIndex((c) => c.startsWith('place')));
    expect(h.calls.indexOf('claim')).toBeLessThan(h.calls.indexOf('positions'));

    const lost = harness({ claim: null });
    await expect(lost.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'DUPLICATE' });
    expect(lost.sessions.withOwnerSession).not.toHaveBeenCalled();
    expect(lost.repo.update).not.toHaveBeenCalled();
    expect(lost.prisma.tradeTracker.findUnique).not.toHaveBeenCalled();
  });

  it('the planned order is written to the row BEFORE placeOrderClassified', async () => {
    const h = harness({ positions: [env([posRow('100')]), env([posRow('0')])] });
    await h.ex.process(V, LIVE, NOW);
    const planned = h.calls.indexOf('update:plan');
    expect(planned).toBeGreaterThan(h.calls.indexOf('claim'));
    expect(planned).toBeLessThan(h.calls.findIndex((c) => c.startsWith('place')));
  });

  it('dry-run reads the book, records the exact order, sends nothing', async () => {
    const h = harness();
    await expect(h.ex.process(V, DRY_MCX_UNITS, NOW)).resolves.toEqual({
      status: 'DRY_RUN', reason: 'would SELL 100 CRUDEOIL15OCT268950CE (CARRYFORWARD) at MARKET',
    });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.session.getOrderBookEnvelope).toHaveBeenCalled();
    expect(h.patches()).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionSource: 'user-feed' }),
      expect.objectContaining({ side: 'SELL', quantity: 100, productType: 'CARRYFORWARD', orderType: 'MARKET', exchange: 'MCX', token: '445566' }),
      expect.objectContaining({ status: 'DRY_RUN' }),
    ]));
  });

  it('dry-run with no configured unit for the exchange records the row flagged UNIT_UNVERIFIED (R16), sends nothing', async () => {
    const h = harness();
    await expect(h.ex.process(V, DRY, NOW)).resolves.toEqual({
      status: 'DRY_RUN', reason: 'UNIT_UNVERIFIED: would SELL 100 CRUDEOIL15OCT268950CE (CARRYFORWARD) at MARKET',
    });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'DRY_RUN', reason: expect.stringMatching(/^UNIT_UNVERIFIED: /) }));
  });

  it('live with no configured unit for the exchange → SKIPPED: QTY_UNIT_UNCONFIGURED:MCX, no order (R16)', async () => {
    const h = harness();
    await expect(h.ex.process(V, LIVE_NO_MCX_UNIT, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'QTY_UNIT_UNCONFIGURED:MCX' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('lots unit: the instrument lot size converts |netqty| to lots (R16)', async () => {
    const lots = parseAutoExitConfig({
      AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:lots',
    });
    const h = harness({ lotSize: 10, positions: [env([posRow('100', '50.25', { lotsize: '10' })]), env([posRow('0')])] });
    await h.ex.process(V, lots, NOW);
    // 2026-11-06: by the position's own tradingsymbol first (a reused token read BANKINDIA's lot 5200 for BHARTIARTL).
    expect(h.prisma.instrument.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ exchange: 'MCX' }), select: { tickSize: true, lotSize: true },
    }));
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified.mock.calls[0][0]).toEqual(expect.objectContaining({ side: 'SELL', quantity: 10 }));
  });

  it('a contract with no instrument row exits on the broker lot, never on a dead contract sharing its token', async () => {
    // prod 2026-11-09: DIVISLAB23NOV2611500PE had no row, token 103361 still named FORTIS25AUG261050CE (lot 775), and 17 exits were refused.
    const units = parseAutoExitConfig({
      AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units',
    });
    const h = harness({
      tracker: { id: 't1', userId: 'owner', status: 'OPEN', kind: 'POSITION', exchange: 'MCX', symbol: 'DIVISLAB23NOV2611500PE', token: '445566', qty: 100 } as never,
      positions: [env([posRow('100', '50.25', { lotsize: '100' })]), env([posRow('0')])],
    });
    h.prisma.instrument.findFirst.mockImplementation((async (q: { where: { symbol?: string } }) => (q.where.symbol ? null : { tickSize: 5, lotSize: 775 })) as never);
    const out = await h.ex.process(V, units, NOW);
    expect(out).not.toEqual(expect.objectContaining({ reason: 'LOT_SIZE_MISMATCH' }));
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified.mock.calls[0][0]).toEqual(expect.objectContaining({ side: 'SELL', quantity: 100 }));
  });

  it('lots unit with a disagreeing broker lot size → SKIPPED: LOT_SIZE_MISMATCH, no order', async () => {
    const lots = parseAutoExitConfig({
      AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:lots',
    });
    const h = harness({ lotSize: 10, positions: [env([posRow('100', '50.25', { lotsize: '100' })])] });
    await expect(h.ex.process(V, lots, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'LOT_SIZE_MISMATCH' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('live: exactly one MARKET order with the ordertag, then FILLED when the book is flat', async () => {
    const h = harness({
      positions: [env([posRow('100')]), env([posRow('0')])],
      books: [env([]), env([{ orderid: 'O1', status: 'complete', text: '', symboltoken: '445566', exchange: 'MCX' }])],
    });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified.mock.calls[0][1]).toBe(aiExitOrderTag(V.id, 'M'));
    expect(h.patches()).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'PLACED', brokerOrderId: 'O1' }),
      expect.objectContaining({ status: 'FILLED', orderStatus: 'complete' }),
    ]));
  });

  it('a short is closed with a BUY of |netqty|', async () => {
    const h = harness({
      tracker: { id: 't1', userId: 'owner', status: 'OPEN', kind: 'POSITION', exchange: 'MCX', token: '445566', qty: -100 },
      positions: [env([posRow('-100')]), env([posRow('0')])],
    });
    await h.ex.process(V, LIVE, NOW);
    expect(h.session.placeOrderClassified.mock.calls[0][0]).toEqual(expect.objectContaining({ side: 'BUY', quantity: 100 }));
  });

  it('tracker long but broker short → SKIPPED: SIDE_MISMATCH, never reverse', async () => {
    const h = harness({ positions: [env([posRow('-100')])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'SIDE_MISMATCH' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('two non-flat rows for the contract → SKIPPED: AMBIGUOUS_POSITION_ROWS', async () => {
    const h = harness({ positions: [env([posRow('100'), { ...posRow('50'), producttype: 'INTRADAY' }])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'AMBIGUOUS_POSITION_ROWS' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('sync MARKET refusal → exactly one LIMIT at LTP − 2 % on the tick, tag leg L', async () => {
    const h = harness({
      place: [
        { orderId: '', status: 'REJECTED', message: 'Market orders are not allowed for this instrument' },
        { orderId: 'O2', status: 'PLACED', message: 'SUCCESS' },
      ],
      tick: 10, // paise → ₹0.10
    });
    await h.ex.process(V, LIVE, NOW);
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(2);
    const [, [limit, tag]] = h.session.placeOrderClassified.mock.calls;
    expect(limit).toEqual(expect.objectContaining({ orderType: 'LIMIT', price: 49.2, quantity: 100, side: 'SELL' }));
    expect(tag).toBe(aiExitOrderTag(V.id, 'L'));
  });

  it('async MARKET refusal in the order book → one LIMIT; a refusal of the LIMIT never triggers another', async () => {
    const h = harness({
      positions: [env([posRow('100')]), env([posRow('100')]), env([posRow('100')])],
      books: [
        env([]),
        env([{ orderid: 'O1', status: 'rejected', text: 'MARKET orders are blocked, place a LIMIT order', symboltoken: '445566', exchange: 'MCX' }]),
        env([{ orderid: 'O1', status: 'rejected', text: '', symboltoken: '445566', exchange: 'MCX' }]),
        env([{ orderid: 'O2', status: 'rejected', text: 'Market orders are not allowed', symboltoken: '445566', exchange: 'MCX' }]),
      ],
      place: [{ orderId: 'O1', status: 'PLACED', message: 'ok' }, { orderId: 'O2', status: 'PLACED', message: 'ok' }],
    });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual(expect.objectContaining({ status: 'REJECTED' }));
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(2);
    expect(h.patches()).toEqual(expect.arrayContaining([expect.objectContaining({ marketOrderId: 'O1', orderType: 'LIMIT' })]));
  });

  it('fallback aborts when the position changed between the two orders (never exceed)', async () => {
    const h = harness({
      positions: [env([posRow('100')]), env([posRow('50')])],
      place: [{ orderId: '', status: 'REJECTED', message: 'Market orders are not allowed' }],
    });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'FALLBACK_ABORTED:POSITION_CHANGED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('fallback aborts when an order now rests on the contract', async () => {
    const h = harness({
      books: [env([]), env([{ orderid: 'O9', status: 'open', symboltoken: '445566', exchange: 'MCX' }])],
      place: [{ orderId: '', status: 'REJECTED', message: 'Market orders are not allowed' }],
    });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'FALLBACK_ABORTED:OPEN_ORDER_EXISTS' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('any other rejection → REJECTED, no retry', async () => {
    const h = harness({ place: [{ orderId: '', status: 'REJECTED', message: 'Insufficient margin' }] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'REJECTED', reason: 'BROKER_REJECTED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.lastPatch()).toEqual(expect.objectContaining({ brokerMessage: 'Insufficient margin' }));
  });

  it('placeOrderClassified UNCERTAIN (timeout) → ORDER_UNCERTAIN, one call, no fallback', async () => {
    const h = harness({ place: [{ orderId: '', status: 'UNCERTAIN', message: 'Angel One placeOrder timed out after 15000ms' }] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('ORDER_UNCERTAIN alerts at once, keyed by the row (2026-11-10: a lost answer silently blocked a position for 4 h)', async () => {
    const send = jest.spyOn(opsAlert, 'sendOpsAlert').mockResolvedValue(true);
    try {
      const h = harness({ place: [{ orderId: '', status: 'UNCERTAIN', message: 'no definitive broker answer: {}' }] });
      await h.ex.process(V, LIVE, NOW);
      const uncertain = send.mock.calls.filter((c) => String(c[0]).startsWith('ai-exit-uncertain:'));
      expect(uncertain).toHaveLength(1);
      expect(uncertain[0][1]).toContain(V.symbol);
      expect(uncertain[0][1]).toContain('UNKNOWN outcome');
    } finally {
      send.mockRestore();
    }
  });

  it('placeOrderClassified FAILED whose message mentions a MARKET refusal is still ORDER_UNCERTAIN (no fallback)', async () => {
    const h = harness({ place: [{ orderId: '', status: 'FAILED', message: 'market orders not allowed (socket hang up)' }] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('PLACED without an order id is ORDER_UNCERTAIN, never re-sent', async () => {
    const h = harness({ place: [{ orderId: '', status: 'PLACED', message: 'ok' }] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('broker read not answered → FAILED: BROKER_READ, no order', async () => {
    const h = harness({ positions: [{ status: false, data: null }] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_READ' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('broker read that throws (timeout) → FAILED: BROKER_READ, no order', async () => {
    const h = harness({ positions: [new Error('Angel One getPosition timed out after 15000ms')] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_READ' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('order book not answered → FAILED: ORDER_BOOK_READ, no order', async () => {
    const h = harness({ books: [{ status: false, data: null }] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_BOOK_READ' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('a confirm-step read that throws after the order is PLACED leaves the row PLACED (never FAILED, never re-sent)', async () => {
    const h = harness({
      books: [env([]), new Error('Angel One getOrderBook timed out after 15000ms')],
      positions: [env([posRow('100')]), new Error('Angel One getPosition timed out')],
    });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'PLACED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.patches().some((p) => p.status === 'FAILED')).toBe(false);
  });

  it('confirm polls at +2 s, +5 s, +10 s and stops at a terminal status', async () => {
    const h = harness({ books: [env([]), env([]), env([]), env([])], positions: [env([posRow('100')])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'PLACED' });
    expect(h.sleep.mock.calls.map((c) => (c as unknown[])[0])).toEqual([2_000, 3_000, 5_000]);
  });

  it('an open order on the contract → SKIPPED: OPEN_ORDER_EXISTS (a second verdict while the first order rests)', async () => {
    const h = harness({ books: [env([{ orderid: 'O0', status: 'open', symboltoken: '445566', exchange: 'MCX' }])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('already flat → SKIPPED: ALREADY_FLAT', async () => {
    const h = harness({ positions: [env([posRow('0')])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'ALREADY_FLAT' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it.each([
    ['stale verdict', { }, { ...V, createdAt: new Date(NOW.getTime() - 91_000) }, 'STALE_VERDICT'],
    ['closed exchange', { open: false }, V, 'EXCHANGE_CLOSED'],
    ['holding', { tracker: { id: 't1', userId: 'owner', status: 'OPEN', kind: 'HOLDING', exchange: 'NSE', token: '1', qty: 10 } }, V, 'NOT_POSITION'],
    ['cash equity position', { tracker: { id: 't1', userId: 'owner', status: 'OPEN', kind: 'POSITION', exchange: 'NSE', token: '1', qty: 10 } }, V, 'EXCHANGE_NOT_FNO'],
    ['missing tracker', { tracker: null }, V, 'TRACKER_MISSING'],
    ['daily cap', { counted: 5 }, V, 'DAILY_CAP'],
    ['in flight', { inFlight: true }, V, 'EXIT_IN_FLIGHT'],
  ])('%s → SKIPPED with no session at all', async (_n, opts, verdict, reason) => {
    const h = harness(opts as never);
    await expect(h.ex.process(verdict as PendingVerdict, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason });
    expect(h.sessions.withOwnerSession).not.toHaveBeenCalled();
  });

  it('a session error is FAILED with a generic reason (no creds), never thrown', async () => {
    const h = harness();
    h.sessions.withOwnerSession.mockRejectedValueOnce(new Error('Angel One rejected the credentials for order placement'));
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'SESSION' });
    expect(h.lastPatch()).toEqual(expect.objectContaining({ brokerMessage: 'Angel One rejected the credentials for order placement' }));
  });

  it('owner feed mid re-login → SKIPPED: FEED_SESSION_NOT_READY, visible row, no order and no retry', async () => {
    const h = harness();
    h.sessions.withOwnerSession.mockRejectedValueOnce(new FeedSessionNotReadyError());
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'FEED_SESSION_NOT_READY' });
    expect(h.sessions.withOwnerSession).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'SKIPPED', reason: 'FEED_SESSION_NOT_READY' }));
  });

  it('an error after an order was sent is ORDER_UNCERTAIN, not SESSION', async () => {
    const h = harness();
    h.repo.update.mockImplementation(async (_id: string, patch: any) => {
      if (patch.status === 'PLACED') throw new Error('db blip');
    });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });
});

/**
 * Review fix 1. The real AngelOneUserBrokerSession over a fake SDK client that
 * answers exactly like smartapi-javascript@1.0.27's interceptor: it RESOLVES `{}`
 * on a network error / 7 s timeout and `{status:<http>,message}` on an HTTP
 * error. Neither may become REJECTED, a retry, or a LIMIT fallback.
 */
describe('SentinelExitExecutor — placement outcome through the REAL session (SDK interceptor shapes)', () => {
  const TAG_M = aiExitOrderTag(V.id, 'M');
  const bookRow = (o: Record<string, unknown>) => ({ symboltoken: '445566', exchange: 'MCX', ...o });

  function real(place: unknown[], books: unknown[] = [env([])]) {
    const h = harness();
    const q = <T>(xs: T[]) => { const a = [...xs]; return () => (a.length > 1 ? a.shift()! : a[0]); };
    const nextPlace = q(place);
    const nextBook = q(books);
    const client = {
      generateSession: jest.fn(), logout: jest.fn(), getRMS: jest.fn(), getProfile: jest.fn(),
      getAllHolding: jest.fn(), getTradeBook: jest.fn(),
      getPosition: jest.fn(async () => env([posRow('100')])),
      getOrderBook: jest.fn(async () => nextBook()),
      placeOrder: jest.fn(async (_p: Record<string, string>) => nextPlace()),
    };
    const factory = new PerUserBrokerSessionFactory(() => { throw new Error('no login'); });
    h.sessions.withOwnerSession.mockImplementation(async (_u: string, fn: any) =>
      factory.borrow(client as never, 'C1', (s) => fn(s, 'user-feed')));
    return { ...h, client };
  }

  it.each([
    ['network error / SDK 7 s timeout → {}', {}],
    ['HTTP 504 → {status:504,message:"Gateway Time-out"}', { status: 504, message: 'Gateway Time-out' }],
  ])('%s → FAILED: ORDER_UNCERTAIN, one order, no fallback', async (_n, answer) => {
    const r = real([answer]);
    await expect(r.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
    expect(r.client.placeOrder).toHaveBeenCalledTimes(1);
    expect(r.client.placeOrder.mock.calls[0][0]).toEqual(expect.objectContaining({ ordertype: 'MARKET', ordertag: TAG_M }));
    expect(r.patches().some((p) => p.status === 'REJECTED' || p.orderType === 'LIMIT')).toBe(false);
  });

  it('a "market not allowed" text inside an HTTP-error shape never triggers the LIMIT fallback', async () => {
    const r = real([{ status: 502, message: 'Market orders are not allowed' }]);
    await expect(r.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
    expect(r.client.placeOrder).toHaveBeenCalledTimes(1);
  });

  it('uncertain answer but our ordertag is in the book → PLACED with the book order id, never re-sent', async () => {
    const r = real([{}], [
      env([]), // pre-order check
      env([bookRow({ orderid: 'O77', ordertag: TAG_M, status: 'open' })]),
    ]);
    await expect(r.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'PLACED' });
    expect(r.client.placeOrder).toHaveBeenCalledTimes(1);
    expect(r.patches()).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'PLACED', brokerOrderId: 'O77' })]));
  });

  it('uncertain answer and the order book is not answered → FAILED: ORDER_UNCERTAIN', async () => {
    const r = real([{}], [env([]), {}]);
    await expect(r.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
    expect(r.client.placeOrder).toHaveBeenCalledTimes(1);
  });

  it('Angel answered status:false (definitive) and no order of our tag → REJECTED: BROKER_REJECTED', async () => {
    const r = real([{ status: false, message: 'Insufficient margin', errorcode: 'AB4036', data: null }]);
    await expect(r.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'REJECTED', reason: 'BROKER_REJECTED' });
    expect(r.client.placeOrder).toHaveBeenCalledTimes(1);
    expect(r.lastPatch()).toEqual(expect.objectContaining({ brokerMessage: 'Insufficient margin' }));
  });

  it('a definitive rejection whose book read is not answered → FAILED: ORDER_UNCERTAIN (no fallback)', async () => {
    const r = real([{ status: false, message: 'Market orders are not allowed', errorcode: 'AB4000' }], [env([]), {}]);
    await expect(r.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
    expect(r.client.placeOrder).toHaveBeenCalledTimes(1);
  });

  it('a definitive MARKET refusal while our MARKET order is live in the book → no LIMIT fallback', async () => {
    const r = real([{ status: false, message: 'Market orders are not allowed', errorcode: 'AB4000' }], [
      env([]),
      env([bookRow({ orderid: 'O5', ordertag: TAG_M, status: 'open' })]),
    ]);
    await expect(r.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'PLACED' });
    expect(r.client.placeOrder).toHaveBeenCalledTimes(1);
  });

  it('a definitive MARKET refusal with no order in the book → exactly one LIMIT', async () => {
    const r = real([
      { status: false, message: 'Market orders are not allowed', errorcode: 'AB4000' },
      { status: true, message: 'SUCCESS', data: { orderid: 'O2' } },
    ]);
    await r.ex.process(V, LIVE, NOW);
    expect(r.client.placeOrder).toHaveBeenCalledTimes(2);
    expect(r.client.placeOrder.mock.calls[1][0]).toEqual(expect.objectContaining({ ordertype: 'LIMIT', ordertag: aiExitOrderTag(V.id, 'L') }));
  });

  it('an uncertain LIMIT leg → FAILED: ORDER_UNCERTAIN, never a third order', async () => {
    const r = real([{ status: false, message: 'Market orders are not allowed', errorcode: 'AB4000' }, {}]);
    await expect(r.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
    expect(r.client.placeOrder).toHaveBeenCalledTimes(2);
  });
});

describe('SentinelExitExecutor — unknown-fate orders block later verdicts (review fix 2)', () => {
  it('the in-flight guard is scoped to the tracker AND the contract', async () => {
    const h = harness();
    await h.ex.process(V, LIVE, NOW);
    expect(h.repo.hasInFlight).toHaveBeenCalledWith('t1', 'row1', NOW, { userId: 'owner', exchange: 'MCX', token: '445566' });
  });

  it('an ax-tagged order on this contract already in today\'s book → SKIPPED: PRIOR_AI_EXIT_TODAY, no order', async () => {
    const h = harness({
      books: [env([{ orderid: 'O1', ordertag: 'axMsomeoldverdict', status: 'complete', symboltoken: '445566', exchange: 'MCX' }])],
    });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'PRIOR_AI_EXIT_TODAY' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('a rejected ax order earlier today does not block', async () => {
    const h = harness({
      positions: [env([posRow('100')]), env([posRow('0')])],
      books: [env([{ orderid: 'O0', ordertag: 'axMold', status: 'rejected', symboltoken: '445566', exchange: 'MCX' }])],
    });
    await h.ex.process(V, LIVE, NOW);
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('dry-run reports PRIOR_AI_EXIT_TODAY too', async () => {
    const h = harness({
      books: [env([{ orderid: 'O1', ordertag: 'axLx', status: 'open', symboltoken: '445566', exchange: 'MCX' }])],
    });
    await expect(h.ex.process(V, DRY_MCX_UNITS, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'PRIOR_AI_EXIT_TODAY' });
  });
});

describe('SentinelExitExecutor — dry-run never logs in (review fix 3)', () => {
  it('asks the provider for an ephemeral login only in live mode', async () => {
    const dry = harness();
    await dry.ex.process(V, DRY_MCX_UNITS, NOW);
    expect(dry.sessions.withOwnerSession).toHaveBeenCalledWith('owner', expect.any(Function), { allowEphemeralLogin: false });
    const live = harness({ positions: [env([posRow('100')]), env([posRow('0')])] });
    await live.ex.process(V, LIVE, NOW);
    expect(live.sessions.withOwnerSession).toHaveBeenCalledWith('owner', expect.any(Function), { allowEphemeralLogin: true });
  });

  it('no feed session in dry-run → SKIPPED: NO_FEED_SESSION, no broker call', async () => {
    const h = harness();
    h.sessions.withOwnerSession.mockRejectedValueOnce(new NoFeedSessionError());
    await expect(h.ex.process(V, DRY_MCX_UNITS, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'NO_FEED_SESSION' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'SKIPPED', reason: 'NO_FEED_SESSION' }));
  });
});

describe('SentinelExitExecutor — cap per mode (review fix 4)', () => {
  it('counts the cap in the verdict\'s own mode', async () => {
    const live = harness({ positions: [env([posRow('100')]), env([posRow('0')])] });
    await live.ex.process(V, LIVE, NOW);
    expect(live.repo.countCountedSince).toHaveBeenCalledWith('owner', expect.any(Date), 'live');
    const dry = harness();
    await dry.ex.process(V, DRY_MCX_UNITS, NOW);
    expect(dry.repo.countCountedSince).toHaveBeenCalledWith('owner', expect.any(Date), 'dry-run');
  });
});

describe('SentinelExitExecutor — MANUAL trigger (owner Exit button)', () => {
  const MV: PendingVerdict = {
    id: 'man_cmtracker00000000000000001_1', userId: 'owner', trackerId: 't1',
    symbol: 'CRUDEOIL15OCT268950CE', reason: 'MANUAL: owner exit', createdAt: new Date(NOW.getTime() - 3_600_000),
  };
  // AI auto-exit disabled, dry-run, nobody allow-listed, cap 0 — none of it governs the owner's own order.
  const AI_OFF_DRY = parseAutoExitConfig({ AI_AUTO_EXIT_DAILY_CAP: '0', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units' });
  const AI_OFF_NO_MCX = parseAutoExitConfig({ AI_AUTO_EXIT_DAILY_CAP: '0' });

  it('a long is closed with ONE live SELL MARKET of |netqty| tagged am…, even though the AI mode is dry-run', async () => {
    const h = harness({
      positions: [env([posRow('100')]), env([posRow('0')])],
      books: [env([]), env([{ orderid: 'O1', status: 'complete', text: '', symboltoken: '445566', exchange: 'MCX' }])],
      counted: 99,
    });
    await expect(h.ex.execute('row1', MV, AI_OFF_DRY, NOW, 'MANUAL')).resolves.toEqual({ status: 'FILLED' });
    expect(h.repo.claim).not.toHaveBeenCalled(); // the caller already claimed
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    const [order, tag] = h.session.placeOrderClassified.mock.calls[0];
    expect(order).toEqual(expect.objectContaining({ side: 'SELL', quantity: 100, orderType: 'MARKET', exchange: 'MCX', token: '445566' }));
    expect(tag).toBe(aiExitOrderTag(MV.id, 'M', 'MANUAL'));
    expect(tag.startsWith('amM')).toBe(true);
    expect((h.sessions.withOwnerSession.mock.calls[0] as unknown[])[2]).toEqual({ allowEphemeralLogin: true });
  });

  it('an open order on the contract → SKIPPED: OPEN_ORDER_EXISTS, no order', async () => {
    const h = harness({ books: [env([{ orderid: 'X', status: 'open', symboltoken: '445566', exchange: 'MCX', ordertag: '' }])] });
    await expect(h.ex.execute('row1', MV, AI_OFF_DRY, NOW, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('an earlier AI exit (ax tag) today on the contract → SKIPPED: PRIOR_AI_EXIT_TODAY, no order', async () => {
    const h = harness({ books: [env([{ orderid: 'X', status: 'complete', symboltoken: '445566', exchange: 'MCX', ordertag: 'axMabc' }])] });
    await expect(h.ex.execute('row1', MV, AI_OFF_DRY, NOW, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'PRIOR_AI_EXIT_TODAY' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('no configured qty unit for MCX → SKIPPED: QTY_UNIT_UNCONFIGURED:MCX, no order', async () => {
    const h = harness();
    await expect(h.ex.execute('row1', MV, AI_OFF_NO_MCX, NOW, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'QTY_UNIT_UNCONFIGURED:MCX' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('another attempt in flight → SKIPPED: EXIT_IN_FLIGHT, no broker call', async () => {
    const h = harness({ inFlight: true });
    await expect(h.ex.execute('row1', MV, AI_OFF_DRY, NOW, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'EXIT_IN_FLIGHT' });
    expect(h.sessions.withOwnerSession).not.toHaveBeenCalled();
  });

  it('exchange closed → SKIPPED: EXCHANGE_CLOSED, no broker call', async () => {
    const h = harness({ open: false });
    await expect(h.ex.execute('row1', MV, AI_OFF_DRY, NOW, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'EXCHANGE_CLOSED' });
    expect(h.sessions.withOwnerSession).not.toHaveBeenCalled();
  });

  it('a non-definitive placement with no tagged order in the book → FAILED: ORDER_UNCERTAIN, never re-sent', async () => {
    const h = harness({ place: [{ orderId: '', status: 'UNCERTAIN', message: 'timeout' }] });
    await expect(h.ex.execute('row1', MV, AI_OFF_DRY, NOW, 'MANUAL')).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('does not read the AI daily cap', async () => {
    const h = harness({ positions: [env([posRow('100')]), env([posRow('0')])] });
    await h.ex.execute('row1', MV, AI_OFF_DRY, NOW, 'MANUAL');
    expect(h.repo.countCountedSince).not.toHaveBeenCalled();
  });
});

describe('SentinelExitExecutor — cancel the protective stop-loss, then exit (AI_AUTO_EXIT_CANCEL_PROTECTIVE)', () => {
  const CP = { AI_AUTO_EXIT_CANCEL_PROTECTIVE: 'true' };
  const LIVE_CP = parseAutoExitConfig({
    AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', ...CP,
  });
  const DRY_CP = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', ...CP });
  const SHORT = { id: 't1', userId: 'owner', status: 'OPEN', kind: 'POSITION', exchange: 'MCX', token: '445566', qty: -100 };
  const sl = (x: Record<string, unknown> = {}) => ({
    orderid: 'SL1', variety: 'STOPLOSS', ordertype: 'STOPLOSS_MARKET', transactiontype: 'SELL', producttype: 'CARRYFORWARD',
    quantity: '100', status: 'trigger pending', symboltoken: '445566', exchange: 'MCX', ordertag: '', ...x,
  });
  const done = (x: Record<string, unknown> = {}) => env([sl({ status: 'cancelled', ...x })]);
  const filledExit = env([sl({ status: 'cancelled' }), { orderid: 'O1', status: 'complete', symboltoken: '445566', exchange: 'MCX' }]);

  it('flag off: a resting SL-M → SKIPPED: OPEN_ORDER_EXISTS, nothing cancelled (unchanged)', async () => {
    const h = harness({ books: [env([sl()])] });
    const off = parseAutoExitConfig({
      AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', EXIT_CANCEL_OWNER_ORDERS: 'off',
    });
    await expect(h.ex.process(V, off, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('long with an SL-M SELL: intent recorded, SL cancelled, then exactly one SELL MARKET of the fresh |netqty|', async () => {
    const h = harness({
      positions: [env([posRow('100')]), env([posRow('100')]), env([posRow('0')])],
      books: [env([sl()]), done(), done(), filledExit],
    });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('STOPLOSS', 'SL1');
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified.mock.calls[0][0]).toEqual(expect.objectContaining({ side: 'SELL', quantity: 100, orderType: 'MARKET' }));
    // Intent BEFORE the cancel; the cancel BEFORE the order; positions re-read between them.
    const intent = h.calls.indexOf('update:CANCELLING_PROTECTIVE');
    const cancel = h.calls.indexOf('cancel:STOPLOSS:SL1');
    const place = h.calls.findIndex((c) => c.startsWith('place'));
    expect(intent).toBeGreaterThan(-1);
    expect(intent).toBeLessThan(cancel);
    expect(cancel).toBeLessThan(place);
    expect(h.calls.slice(cancel, place)).toContain('positions');
    expect(h.patches()).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: 'CANCELLING_PROTECTIVE:SL1', brokerMessage: expect.stringContaining('SL1') }),
    ]));
  });

  it('cancel answer not definitive and the SL is still open → FAILED: CANCEL_UNCERTAIN, no exit order', async () => {
    const h = harness({ cancel: [{ status: 'UNCERTAIN', message: 'no definitive broker answer: {}' }], books: [env([sl()])] });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'CANCEL_UNCERTAIN' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('cancel answer not definitive but the book shows it cancelled → proceeds to the exit', async () => {
    const h = harness({
      cancel: [{ status: 'UNCERTAIN', message: 'no definitive broker answer: {}' }],
      positions: [env([posRow('100')]), env([posRow('100')]), env([posRow('0')])],
      books: [env([sl()]), done(), done(), filledExit],
    });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('order book unanswered after the cancel → FAILED: CANCEL_UNCERTAIN, no exit order', async () => {
    const h = harness({ books: [env([sl()]), { status: false, data: null }] });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'CANCEL_UNCERTAIN' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('the SL filled during the cancel and the position is flat → SKIPPED: OWNER_ORDER_FILLED, no exit order', async () => {
    const h = harness({
      cancel: [{ status: 'REJECTED', message: 'Order already complete' }],
      positions: [env([posRow('100')]), env([posRow('0')])],
      books: [env([sl()]), done({ status: 'complete' })],
    });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_FILLED' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('final review I-1: the SL partly filled before the cancel took → no exit this pass (even with fresh positions), SKIPPED: OWNER_ORDER_FILLED', async () => {
    const h = harness({
      positions: [env([posRow('100')]), env([posRow('60')]), env([posRow('0')])],
      books: [env([sl()]), done({ filledshares: '40' }), done({ filledshares: '40' }), filledExit],
    });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_FILLED' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'SKIPPED', reason: 'OWNER_ORDER_FILLED', brokerMessage: expect.stringContaining('SL1 filled 40') }));
  });

  it('final review I-1: protective cancel, the SL part-fills, positions LAG (still 100) → no exit, SKIPPED: OWNER_ORDER_FILLED; the next pass exits the remainder once', async () => {
    const partly = done({ filledshares: '40' });
    const h = harness({ positions: [env([posRow('100')])], books: [env([sl()]), partly] });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_FILLED' });
    expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.calls.filter((c) => c === 'positions')).toHaveLength(1); // the lagging positions are never re-read and acted on
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'SKIPPED', reason: 'OWNER_ORDER_FILLED', brokerMessage: expect.stringContaining('SL1 filled 40') }));
    // Next pass: positions now show 60; the SL is terminal, so nothing is in the way — one SELL of 60.
    const next = harness({
      positions: [env([posRow('60')]), env([posRow('0')])],
      books: [partly, env([sl({ status: 'cancelled', filledshares: '40' }), { orderid: 'O1', status: 'complete', symboltoken: '445566', exchange: 'MCX' }])],
    });
    await expect(next.ex.process({ ...V, id: 'cm9verdict000000000000004' }, LIVE_CP, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(next.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(next.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(next.session.placeOrderClassified.mock.calls[0][0]).toEqual(expect.objectContaining({ side: 'SELL', quantity: 60 }));
  });

  it('a non-protective open order (entry side) → SKIPPED: OPEN_ORDER_EXISTS, nothing cancelled', async () => {
    const h = harness({ books: [env([sl({ transactiontype: 'BUY' })])] });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
  });

  it('an SL for MORE than the position is not protective → OPEN_ORDER_EXISTS, nothing cancelled (EXIT_CANCEL_OWNER_ORDERS=off)', async () => {
    const h = harness({ books: [env([sl({ quantity: '150' })])] });
    const off = parseAutoExitConfig({
      AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', ...CP, EXIT_CANCEL_OWNER_ORDERS: 'off',
    });
    await expect(h.ex.process(V, off, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
  });

  it('dry-run records what WOULD be cancelled and sold; cancels and places nothing', async () => {
    const h = harness({ books: [env([sl()])] });
    await expect(h.ex.process(V, DRY_CP, NOW)).resolves.toEqual({
      status: 'DRY_RUN',
      reason: 'would cancel protective SL1 (STOPLOSS_MARKET SELL 100) then SELL 100 CRUDEOIL15OCT268950CE (CARRYFORWARD) at MARKET',
    });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('the exit is definitively REJECTED after the cancel → REJECTED: UNPROTECTED_AFTER_CANCEL (SL not re-placed)', async () => {
    const h = harness({
      place: [{ orderId: '', status: 'REJECTED', message: 'Insufficient margin' }],
      positions: [env([posRow('100')])],
      books: [env([sl()]), done()],
    });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'REJECTED', reason: 'UNPROTECTED_AFTER_CANCEL:BROKER_REJECTED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'REJECTED', reason: 'UNPROTECTED_AFTER_CANCEL:BROKER_REJECTED' }));
  });

  it('an uncertain exit after the cancel keeps the unknown-fate reason ORDER_UNCERTAIN (it must still block later exits)', async () => {
    const h = harness({
      place: [{ orderId: '', status: 'UNCERTAIN', message: 'timeout' }],
      positions: [env([posRow('100')])],
      books: [env([sl()]), done()],
    });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
  });

  it('a new non-protective order appears after the cancel → FAILED: UNPROTECTED_AFTER_CANCEL:OPEN_ORDER_EXISTS, no exit', async () => {
    const other = { orderid: 'E9', status: 'open', transactiontype: 'BUY', symboltoken: '445566', exchange: 'MCX' };
    const h = harness({ books: [env([sl()]), done(), env([sl({ status: 'cancelled' }), other])] });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'UNPROTECTED_AFTER_CANCEL:OPEN_ORDER_EXISTS' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('a short with a BUY stop-loss: cancel it, then one BUY MARKET', async () => {
    const h = harness({
      tracker: SHORT,
      positions: [env([posRow('-100')]), env([posRow('-100')]), env([posRow('0')])],
      books: [env([sl({ transactiontype: 'BUY' })]), done({ transactiontype: 'BUY' }), done({ transactiontype: 'BUY' }), filledExit],
    });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('STOPLOSS', 'SL1');
    expect(h.session.placeOrderClassified.mock.calls[0][0]).toEqual(expect.objectContaining({ side: 'BUY', quantity: 100 }));
  });

  it('the LIMIT fallback never cancels anything (a resting order there still aborts it)', async () => {
    const h = harness({
      place: [{ orderId: '', status: 'REJECTED', message: 'Market orders are not allowed' }],
      books: [env([]), env([sl()])],
    });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'FALLBACK_ABORTED:OPEN_ORDER_EXISTS' });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
  });

  it('applies to the owner MANUAL exit too (flag read from the same config)', async () => {
    const MV: PendingVerdict = { ...V, id: 'man_cmtracker00000000000000001_1', reason: 'MANUAL: owner exit' };
    const h = harness({
      positions: [env([posRow('100')]), env([posRow('100')]), env([posRow('0')])],
      books: [env([sl()]), done(), done(), filledExit],
    });
    const cfg = parseAutoExitConfig({ AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', ...CP });
    await expect(h.ex.execute('row1', MV, cfg, NOW, 'MANUAL')).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified.mock.calls[0][1]).toBe(aiExitOrderTag(MV.id, 'M', 'MANUAL'));
  });
});

describe('SentinelExitExecutor — an owner order resting on the contract must not block a needed exit (EXIT_CANCEL_OWNER_ORDERS)', () => {
  // Prod 2026-11-25: SENSEX26NOV83600PE ×40 long; six AI exits 13:24:59–13:30:07 SKIPPED OPEN_ORDER_EXISTS
  // behind the owner's manual order resting at Angel; closed at 360, −₹3,646.
  const SV: PendingVerdict = { ...V, symbol: 'SENSEX26NOV83600PE', reason: 'thesis broken (EXIT_NOW)' };
  const TRK = { id: 't1', userId: 'owner', status: 'OPEN', kind: 'POSITION', exchange: 'BFO', token: '1171', symbol: 'SENSEX26NOV83600PE', qty: 40 };
  const pos = (netqty: string) => env([{ tradingsymbol: 'SENSEX26NOV83600PE', symboltoken: '1171', exchange: 'BFO', producttype: 'CARRYFORWARD', netqty, ltp: '453.2' }]);
  const own = (x: Record<string, unknown> = {}) => ({
    orderid: 'OWN1', variety: 'NORMAL', ordertype: 'LIMIT', transactiontype: 'SELL', producttype: 'CARRYFORWARD',
    quantity: '80', price: '520', triggerprice: '0', status: 'open', symboltoken: '1171', exchange: 'BFO', ordertag: '', ...x,
  });
  const base = { AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner' };
  // Prod: cancel-protective ON. The owner's order is not "protective" (80 > 40), so today it blocks every exit.
  const PROD = parseAutoExitConfig({ ...base, AI_AUTO_EXIT_CANCEL_PROTECTIVE: 'true' });
  const OFF = parseAutoExitConfig({ ...base, AI_AUTO_EXIT_CANCEL_PROTECTIVE: 'true', EXIT_CANCEL_OWNER_ORDERS: 'off' });
  const cancelled = env([own({ status: 'cancelled' })]);
  const filled = env([own({ status: 'cancelled' }), { orderid: 'O1', status: 'complete', symboltoken: '1171', exchange: 'BFO' }]);
  let alert: jest.SpyInstance;
  beforeEach(() => { alert = jest.spyOn(opsAlert, 'sendOpsAlert').mockResolvedValue(true); });
  afterEach(() => alert.mockRestore());

  it('SENSEX case: the owner SELL LIMIT is cancelled, the cancel CONFIRMED from the book, then one SELL MARKET of 40 — recorded', async () => {
    const h = harness({ tracker: TRK, positions: [pos('40'), pos('40'), pos('0')], books: [env([own()]), cancelled, cancelled, filled] });
    const warn = jest.spyOn((h.ex as any).logger, 'warn');
    await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('NORMAL', 'OWN1');
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified.mock.calls[0][0]).toEqual(expect.objectContaining({ side: 'SELL', quantity: 40, orderType: 'MARKET', exchange: 'BFO', token: '1171' }));
    // intent → cancel → book re-read (confirmation) → positions re-check → the exit.
    const intent = h.calls.indexOf('update:CANCELLING_OWNER_ORDERS');
    const cancel = h.calls.indexOf('cancel:NORMAL:OWN1');
    const place = h.calls.findIndex((c) => c.startsWith('place'));
    expect(intent).toBeGreaterThan(-1);
    expect(intent).toBeLessThan(cancel);
    expect(h.calls.slice(cancel, place)).toEqual(expect.arrayContaining(['book', 'positions']));
    expect(h.calls[cancel + 1]).toBe('book');
    // Recorded: the row (intent + the PLACED row's brokerMessage), the log line, the ops alert.
    expect(h.patches()).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: 'CANCELLING_OWNER_ORDERS:OWN1', brokerMessage: expect.stringContaining('OWN1 (LIMIT SELL 80 @ 520)') }),
      expect.objectContaining({ status: 'PLACED', brokerMessage: expect.stringContaining('cancelled owner order OWN1') }),
    ]));
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith('[exit] cancelled owner order'));
    expect(line).toContain('OWN1 (LIMIT SELL 80 @ 520)');
    expect(line).toContain('SENSEX26NOV83600PE');
    expect(line).toContain('to exit');
    expect(line).toContain('thesis broken');
    expect(alert).toHaveBeenCalledWith('owner-order-cancelled:t1', expect.stringContaining('OWN1'));
    // Final review M-1: the exit is not sent yet when this alert goes — a final position check comes first.
    expect(alert).toHaveBeenCalledWith('owner-order-cancelled:t1', expect.stringContaining('An exit will be sent after a final position check.'));
    expect(alert).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('being sent now'));
  });

  describe('final review I-2: every outcome after a confirmed owner cancel keeps the "cancelled owner order" record', () => {
    const NOTE = 'cancelled owner order OWN1 (LIMIT SELL 80 @ 520) to make room for this exit';
    /** The row's brokerMessage as the database ends up holding it (the last write that set it). */
    const finalMessage = (h: ReturnType<typeof harness>) =>
      h.patches().filter((p) => p.brokerMessage !== undefined).at(-1)?.brokerMessage as string | undefined;

    it('PLACED / FILLED', async () => {
      const h = harness({ tracker: TRK, positions: [pos('40'), pos('40'), pos('0')], books: [env([own()]), cancelled, cancelled, filled] });
      await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'FILLED' });
      expect(finalMessage(h)).toBe(`SUCCESS | ${NOTE}`);
    });

    it('REJECTED (exit refused after the cancel) → UNPROTECTED_AFTER_CANCEL:BROKER_REJECTED, broker text + note', async () => {
      const h = harness({
        tracker: TRK, positions: [pos('40')], books: [env([own()]), cancelled],
        place: [{ orderId: '', status: 'REJECTED', message: 'Insufficient margin' }],
      });
      await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'REJECTED', reason: 'UNPROTECTED_AFTER_CANCEL:BROKER_REJECTED' });
      expect(finalMessage(h)).toBe(`Insufficient margin | ${NOTE}`);
    });

    it('FAILED ORDER_UNCERTAIN (exit fate unknown after the cancel) → broker text + note', async () => {
      const h = harness({
        tracker: TRK, positions: [pos('40')], books: [env([own()]), cancelled],
        place: [{ orderId: '', status: 'UNCERTAIN', message: 'timeout' }],
      });
      await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_UNCERTAIN' });
      expect(finalMessage(h)).toBe(`timeout | ${NOTE}`);
    });

    it('FAILED UNPROTECTED_AFTER_CANCEL:* (the final position check refuses) → the note', async () => {
      const entry = own({ orderid: 'NEW1', transactiontype: 'BUY', quantity: '40' });
      const h = harness({ tracker: TRK, positions: [pos('40')], books: [env([own()]), env([own({ status: 'cancelled' }), entry])] });
      await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'UNPROTECTED_AFTER_CANCEL:OPEN_ORDER_EXISTS' });
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
      expect(finalMessage(h)).toBe(NOTE);
    });

    it('SKIPPED ALREADY_FLAT (flat at the final check, nothing filled) → the note', async () => {
      const h = harness({ tracker: TRK, positions: [pos('40'), pos('0')], books: [env([own()]), cancelled] });
      await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'ALREADY_FLAT' });
      expect(finalMessage(h)).toBe(NOTE);
    });

    it('SKIPPED OWNER_ORDER_FILLED (one owner order cancelled, another part-filled) → fill detail + the cancelled one', async () => {
      const own2 = (x: Record<string, unknown> = {}) => own({ orderid: 'OWN2', price: '540', ...x });
      const h = harness({
        tracker: TRK, positions: [pos('40')],
        books: [env([own(), own2()]), env([own({ status: 'cancelled' }), own2({ status: 'cancelled', filledshares: '20' })])],
      });
      await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_FILLED' });
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
      const msg = finalMessage(h)!;
      expect(msg).toContain('OWN2 filled 20');
      expect(msg.endsWith(` | ${NOTE}`)).toBe(true);
    });
  });

  it('a cancel that is not confirmed within 5 s → SKIPPED: OWNER_ORDER_CANCEL_FAILED with the id and broker message, NO exit sent', async () => {
    const h = harness({
      tracker: TRK, positions: [pos('40')], books: [env([own()])],
      cancel: [{ status: 'REJECTED', message: 'Order cannot be cancelled' }],
    });
    await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_CANCEL_FAILED' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.lastPatch()).toEqual(expect.objectContaining({
      status: 'SKIPPED', reason: 'OWNER_ORDER_CANCEL_FAILED',
      brokerMessage: expect.stringMatching(/OWN1[\s\S]*Order cannot be cancelled/),
    }));
    const waited = h.sleep.mock.calls.reduce((a, c) => a + Number((c as unknown[])[0]), 0);
    expect(waited).toBeLessThanOrEqual(5_000);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining('t1'), expect.stringContaining('OWN1'));
  });

  it('a failed cancel does not block the next pass: it is retried (SKIPPED is not in flight, nothing was sent)', async () => {
    const h = harness({ tracker: TRK, positions: [pos('40')], books: [env([own()])], cancel: [{ status: 'UNCERTAIN', message: '{}' }] });
    await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_CANCEL_FAILED' });
    const again = harness({ tracker: TRK, positions: [pos('40'), pos('40'), pos('0')], books: [env([own()]), cancelled, cancelled, filled] });
    await expect(again.ex.process({ ...SV, id: 'cm9verdict000000000000002' }, PROD, NOW)).resolves.toEqual({ status: 'FILLED' });
  });

  it('an owner exit-side order with no order id → SKIPPED: OWNER_ORDER_CANCEL_FAILED, nothing cancelled, no exit', async () => {
    const h = harness({ tracker: TRK, positions: [pos('40')], books: [env([own({ orderid: '' })])] });
    await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_CANCEL_FAILED' });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.lastPatch()).toEqual(expect.objectContaining({ brokerMessage: expect.stringContaining('no order id') }));
  });

  it('an entry-side owner BUY is never touched → SKIPPED: OPEN_ORDER_EXISTS as today', async () => {
    const h = harness({ tracker: TRK, positions: [pos('40')], books: [env([own({ transactiontype: 'BUY' })])] });
    await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('an owner order on ANOTHER contract is never touched; the exit goes as today', async () => {
    const other = own({ orderid: 'OTH', symboltoken: '9999', tradingsymbol: 'SENSEX26NOV83700PE' });
    const h = harness({ tracker: TRK, positions: [pos('40'), pos('0')], books: [env([other]), env([other, { orderid: 'O1', status: 'complete', symboltoken: '1171', exchange: 'BFO' }])] });
    await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('HOLD-list position: an AI exit is SKIPPED OWNER_HOLD before any broker call; the owner\'s own Exit-now cancels nothing', async () => {
    const held = { ...PROD, hold: ['SENSEX26NOV83600PE'] };
    const h = harness({ tracker: TRK, positions: [pos('40')], books: [env([own()])] });
    await expect(h.ex.process(SV, held, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_HOLD' });
    expect(h.sessions.withOwnerSession).not.toHaveBeenCalled();
    const m = harness({ tracker: TRK, positions: [pos('40')], books: [env([own()])] });
    await expect(m.ex.execute('row1', { ...SV, id: 'man_x_1' }, held, NOW, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    expect(m.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(m.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('EXIT_CANCEL_OWNER_ORDERS=off → SKIPPED: OPEN_ORDER_EXISTS exactly as today, nothing cancelled, no alert', async () => {
    const h = harness({ tracker: TRK, positions: [pos('40')], books: [env([own()])] });
    await expect(h.ex.process(SV, OFF, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  it('works with cancel-protective OFF too (default on): a plain owner SELL LIMIT is cancelled, then the exit', async () => {
    const h = harness({ tracker: TRK, positions: [pos('40'), pos('40'), pos('0')], books: [env([own({ quantity: '40' })]), cancelled, cancelled, filled] });
    await expect(h.ex.process(SV, parseAutoExitConfig(base), NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('NORMAL', 'OWN1');
  });

  it('a price trigger / code-rule exit takes the same path', async () => {
    const h = harness({ tracker: TRK, positions: [pos('40'), pos('40'), pos('0')], books: [env([own()]), cancelled, cancelled, filled] });
    await expect(h.ex.execute('row1', SV, PROD, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('NORMAL', 'OWN1');
  });

  it('the owner order filled while being cancelled and the position is flat → SKIPPED: OWNER_ORDER_FILLED, no exit (no double exit)', async () => {
    const h = harness({
      tracker: TRK, positions: [pos('40'), pos('0')], books: [env([own()]), env([own({ status: 'complete', filledshares: '40' })])],
      cancel: [{ status: 'REJECTED', message: 'Order already complete' }],
    });
    await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_FILLED' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('review fix 1: the owner order part-FILLS during the cancel window and positions still lag (40) → no exit this pass; the next pass exits only the remainder', async () => {
    const partly = env([own({ status: 'cancelled', filledshares: '20' })]);
    const h = harness({ tracker: TRK, positions: [pos('40')], books: [env([own()]), partly] });
    await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_FILLED' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'SKIPPED', reason: 'OWNER_ORDER_FILLED', brokerMessage: expect.stringContaining('OWN1 filled 20') }));
    expect(alert).toHaveBeenCalledWith('owner-order-filled:t1', expect.stringContaining('OWN1 filled 20'));
    // Next pass: positions now show 20; the owner order is terminal, so nothing is in the way.
    const next = harness({ tracker: TRK, positions: [pos('20'), pos('0')], books: [partly, env([own({ status: 'cancelled', filledshares: '20' }), { orderid: 'O1', status: 'complete', symboltoken: '1171', exchange: 'BFO' }])] });
    await expect(next.ex.process({ ...SV, id: 'cm9verdict000000000000003' }, PROD, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(next.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(next.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(next.session.placeOrderClassified.mock.calls[0][0]).toEqual(expect.objectContaining({ side: 'SELL', quantity: 20 }));
  });

  it('review fix 2: a cancel SENT but not confirmed says "your order may be gone"; one never sent says "could not be cancelled"', async () => {
    const h = harness({ tracker: TRK, positions: [pos('40')], books: [env([own()])], cancel: [{ status: 'UNCERTAIN', message: '{}' }] });
    const warn = jest.spyOn((h.ex as any).logger, 'warn');
    await expect(h.ex.process(SV, PROD, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_CANCEL_FAILED' });
    const sent = 'cancel sent, not confirmed — your order may be gone; check Angel';
    const line = warn.mock.calls.map((c) => String(c[0])).find((l) => l.includes('OWNER_ORDER_CANCEL_FAILED'));
    expect(line).toContain(sent);
    expect(line).toContain('OWN1');
    expect(alert).toHaveBeenCalledWith('owner-order-cancel-failed:t1', expect.stringContaining(sent));
    expect(alert).toHaveBeenCalledWith('owner-order-cancel-failed:t1', expect.stringContaining('OWN1'));
    expect(h.lastPatch()).toEqual(expect.objectContaining({ brokerMessage: expect.stringContaining('order may be gone') }));

    alert.mockClear();
    const n = harness({ tracker: TRK, positions: [pos('40')], books: [env([own({ orderid: '' })])] });
    await n.ex.process(SV, PROD, NOW);
    expect(alert).toHaveBeenCalledWith('owner-order-cancel-failed:t1', expect.stringContaining('could not be cancelled'));
    expect(alert).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('may be gone'));
  });

  it('dry-run says what it WOULD cancel and sell; cancels and places nothing, no alert', async () => {
    const h = harness({ tracker: TRK, positions: [pos('40')], books: [env([own()])] });
    const dry = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_USER_IDS: 'owner' });
    await expect(h.ex.process(SV, dry, NOW)).resolves.toEqual({
      status: 'DRY_RUN', reason: 'would cancel owner order(s) OWN1 (LIMIT SELL 80 @ 520) then SELL 40 SENSEX26NOV83600PE (CARRYFORWARD) at MARKET',
    });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });
});

describe('SentinelExitExecutor — cancel through the REAL session (SDK interceptor shapes)', () => {
  it('cancel answered {} (SDK timeout) and the SL still open in the book → CANCEL_UNCERTAIN, no exit', async () => {
    const h = harness();
    const sl = {
      orderid: 'SL1', variety: 'STOPLOSS', ordertype: 'STOPLOSS_MARKET', transactiontype: 'SELL', producttype: 'CARRYFORWARD',
      quantity: '100', status: 'trigger pending', symboltoken: '445566', exchange: 'MCX',
    };
    const client = {
      generateSession: jest.fn(), logout: jest.fn(), getRMS: jest.fn(), getProfile: jest.fn(),
      getAllHolding: jest.fn(), getTradeBook: jest.fn(),
      getPosition: jest.fn(async () => env([posRow('100')])),
      getOrderBook: jest.fn(async () => env([sl])),
      placeOrder: jest.fn(),
      cancelOrder: jest.fn(async () => ({})),
    };
    const factory = new PerUserBrokerSessionFactory(() => { throw new Error('no login'); });
    h.sessions.withOwnerSession.mockImplementation(async (_u: string, fn: any) =>
      factory.borrow(client as never, 'C1', (s) => fn(s, 'user-feed')));
    const cfg = parseAutoExitConfig({
      AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner',
      AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', AI_AUTO_EXIT_CANCEL_PROTECTIVE: 'true',
    });
    await expect(h.ex.process(V, cfg, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'CANCEL_UNCERTAIN' });
    expect(client.cancelOrder).toHaveBeenCalledTimes(1);
    expect(client.cancelOrder).toHaveBeenCalledWith({ variety: 'STOPLOSS', orderid: 'SL1' });
    expect(client.placeOrder).not.toHaveBeenCalled();
  });
});

/**
 * 2026-10-14 prod: one unanswered pre-order positions read at 09:16 (Angel's
 * busiest minute) turned an EXIT_NOW into FAILED: BROKER_READ with an empty
 * brokerMessage. Reads are side-effect free, so an unanswered one is retried
 * (500 ms, 1500 ms) while the attempt is still fresh; placeOrder never is.
 */
describe('SentinelExitExecutor — unanswered broker reads are retried, orders never', () => {
  const RATE = { status: 403, message: 'Access denied because of exceeding access rate' };
  const filledBook = env([{ orderid: 'O1', status: 'complete', text: '', symboltoken: '445566', exchange: 'MCX' }]);
  const sleeps = (h: ReturnType<typeof harness>) => h.sleep.mock.calls.map((c) => (c as unknown[])[0]);
  const LIVE_CP = parseAutoExitConfig({
    AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner',
    AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', AI_AUTO_EXIT_CANCEL_PROTECTIVE: 'true',
  });
  const sl = (status: string) => ({
    orderid: 'SL1', variety: 'STOPLOSS', ordertype: 'STOPLOSS_MARKET', transactiontype: 'SELL', producttype: 'CARRYFORWARD',
    quantity: '100', status, symboltoken: '445566', exchange: 'MCX', ordertag: '',
  });
  const exitDone = env([sl('cancelled'), { orderid: 'O1', status: 'complete', symboltoken: '445566', exchange: 'MCX' }]);
  afterEach(() => jest.useRealTimers());

  it('first positions read unanswered, second answered → proceeds and places exactly one order', async () => {
    const h = harness({ positions: [{}, env([posRow('100')]), env([posRow('0')])], books: [env([]), filledBook] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.getPositionsEnvelope).toHaveBeenCalledTimes(3); // 2 pre-order + 1 confirm
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(sleeps(h)[0]).toBe(500);
    expect(h.patches().some((p) => p.status === 'FAILED')).toBe(false);
  });

  it('all three positions reads unanswered → FAILED: BROKER_READ, brokerMessage says why and attempts=3, no order', async () => {
    const h = harness({ positions: [{}, {}, RATE] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_READ' });
    expect(h.session.getPositionsEnvelope).toHaveBeenCalledTimes(3);
    expect(sleeps(h)).toEqual([500, 1_500]);
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'FAILED', reason: 'BROKER_READ' }));
    const msg = h.lastPatch().brokerMessage as string;
    expect(msg).toContain('attempts=3');
    expect(msg).toContain('Access denied because of exceeding access rate');
    expect(msg).toContain('403');
  });

  it('an Angel errorcode in the last envelope is recorded', async () => {
    const h = harness({ positions: [{ status: false, message: 'Access denied', errorcode: 'AB1004', data: null }] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_READ' });
    expect(h.lastPatch().brokerMessage).toEqual(expect.stringContaining('AB1004'));
    expect(h.sessions.reloginOwner).not.toHaveBeenCalled();
  });

  describe('AG8001 "Invalid Token" (prod 2026-10-19: the JWT died at the 6 AM reset, the socket did not)', () => {
    const AG = { status: false, message: 'Invalid Token', errorcode: 'AG8001', data: null };

    it('re-logs in once and retries: the second attempt exits normally', async () => {
      const h = harness({
        positions: [AG, AG, AG, env([posRow('100')]), env([posRow('0')])],
        books: [env([]), filledBook],
      });
      await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
      expect(h.sessions.reloginOwner).toHaveBeenCalledTimes(1);
      expect(h.sessions.withOwnerSession).toHaveBeenCalledTimes(2);
      expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
      expect(h.calls.indexOf('relogin')).toBeLessThan(h.calls.findIndex((c) => c.startsWith('place')));
    });

    it('still rejected after the re-login → FAILED: BROKER_AUTH, no order, no second re-login', async () => {
      const h = harness({ positions: [AG] });
      await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_AUTH' });
      expect(h.sessions.reloginOwner).toHaveBeenCalledTimes(1);
      expect(h.sessions.withOwnerSession).toHaveBeenCalledTimes(2);
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
      expect(h.lastPatch().brokerMessage).toEqual(expect.stringContaining('still rejected after re-login'));
    });

    it('a failed re-login → FAILED: BROKER_AUTH without a second attempt', async () => {
      const h = harness({ positions: [AG] });
      h.sessions.reloginOwner.mockResolvedValueOnce(false);
      await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_AUTH' });
      expect(h.sessions.withOwnerSession).toHaveBeenCalledTimes(1);
      expect(h.lastPatch().brokerMessage).toEqual(expect.stringContaining('re-login failed'));
    });

    it('logs ONE loud error after 3 refusals in a row, not one per verdict', async () => {
      const h = harness({ positions: [AG] });
      const error = jest.spyOn((h.ex as any).logger, 'error').mockImplementation(() => undefined);
      for (let i = 0; i < 5; i++) await h.ex.process(V, LIVE, NOW);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toContain('BROKER SESSION DEAD');
    });
  });

  it('a thrown read counts as unanswered: order book throws thrice → FAILED: ORDER_BOOK_READ with the error and attempts=3', async () => {
    const h = harness({ books: [new Error('Angel One getOrderBook timed out after 15000ms')] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'ORDER_BOOK_READ' });
    expect(h.session.getOrderBookEnvelope).toHaveBeenCalledTimes(3);
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.lastPatch().brokerMessage).toEqual(expect.stringContaining('timed out after 15000ms'));
    expect(h.lastPatch().brokerMessage).toEqual(expect.stringContaining('attempts=3'));
  });

  it('a thrown book read followed by an answer → proceeds, one order', async () => {
    const h = harness({
      positions: [env([posRow('100')]), env([posRow('0')])],
      books: [new Error('Angel One getOrderBook timed out after 15000ms'), env([]), filledBook],
    });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('retries respect the verdict age budget: 600 ms left → one retry (500 ms) only, attempts=2', async () => {
    const h = harness({ positions: [{}] });
    const old = { ...V, createdAt: new Date(NOW.getTime() - 89_400) };
    await expect(h.ex.process(old, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_READ' });
    expect(h.session.getPositionsEnvelope).toHaveBeenCalledTimes(2);
    expect(sleeps(h)).toEqual([500]);
    expect(h.lastPatch().brokerMessage).toEqual(expect.stringContaining('attempts=2'));
  });

  it('retries respect the verdict age budget: 200 ms left → no retry at all', async () => {
    const h = harness({ positions: [{}] });
    const old = { ...V, createdAt: new Date(NOW.getTime() - 89_800) };
    await expect(h.ex.process(old, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_READ' });
    expect(h.session.getPositionsEnvelope).toHaveBeenCalledTimes(1);
    expect(h.sleep).not.toHaveBeenCalled();
    expect(h.lastPatch().brokerMessage).toEqual(expect.stringContaining('attempts=1'));
  });

  it('retries stop once the attempt has used its read-retry window (keeps the stale-claim bound finite)', async () => {
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const h = harness();
    // Each unanswered read takes 15 s (the cap): 15 + 0.5 fits the 30 s window, 30 + 1.5 does not.
    h.session.getPositionsEnvelope.mockImplementation(async () => { jest.setSystemTime(Date.now() + 15_000); return {}; });
    await expect(h.ex.process(V, { ...LIVE, maxVerdictAgeSec: 600 }, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_READ' });
    expect(h.session.getPositionsEnvelope).toHaveBeenCalledTimes(2);
    expect(sleeps(h)).toEqual([500]);
  });

  it('a BROKER_READ failure does not block the next EXIT_NOW on the same contract (no order was sent)', async () => {
    expect(UNKNOWN_FATE_REASONS).not.toContain('BROKER_READ');
    expect(UNKNOWN_FATE_REASONS).not.toContain('ORDER_BOOK_READ');
    const failed = harness({ positions: [{}] });
    await expect(failed.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_READ' });
    expect(failed.session.placeOrderClassified).not.toHaveBeenCalled();
    const next = harness({ positions: [env([posRow('100')]), env([posRow('0')])], books: [env([]), filledBook] });
    await expect(next.ex.process({ ...V, id: 'cm9verdict000000000000002' }, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(next.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('after a protective cancel the re-check read is retried even past the age budget (unexited AND unprotected is worse)', async () => {
    const h = harness({
      positions: [env([posRow('100')]), {}, env([posRow('100')]), env([posRow('0')])],
      books: [env([sl('trigger pending')]), env([sl('cancelled')]), env([sl('cancelled')]), exitDone],
    });
    const old = { ...V, createdAt: new Date(NOW.getTime() - 89_800) };
    await expect(h.ex.process(old, LIVE_CP, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('a cancel-confirm book read is retried', async () => {
    const h = harness({
      positions: [env([posRow('100')]), env([posRow('100')]), env([posRow('0')])],
      books: [env([sl('trigger pending')]), {}, env([sl('cancelled')]), env([sl('cancelled')]), exitDone],
    });
    await expect(h.ex.process(V, LIVE_CP, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(sleeps(h).slice(0, 2)).toEqual([1_000, 500]);
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('an uncertain placement settles from a RETRIED book read and is never re-sent', async () => {
    const tag = aiExitOrderTag(V.id, 'M');
    const mine = env([{ orderid: 'O9', ordertag: tag, status: 'open', symboltoken: '445566', exchange: 'MCX' }]);
    const h = harness({
      place: [{ orderId: '', status: 'UNCERTAIN', message: 'no definitive broker answer: {}' }],
      books: [env([]), {}, mine],
    });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'PLACED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.patches()).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'PLACED', brokerOrderId: 'O9' })]));
    expect(h.patches().some((p) => p.reason === 'ORDER_UNCERTAIN')).toBe(false);
  });
});

const DCFG = parseExitDisciplineConfig({});
const rec = (outcome: GateRecordV1['outcome'], justification: GateRecordV1['justification'] = null): GateRecordV1 =>
  ({ ...bypassRecord('DISABLED', DCFG, NOW), outcome, bypassReason: undefined, justification });
function gateStub(record: GateRecordV1, calls?: string[]) {
  return {
    enabled: () => true,
    load: jest.fn(async () => { calls?.push('gate-load'); return { kind: 'ready' } as never; }),
    decide: jest.fn(() => record),
  };
}
const FILLED_BOOK = env([{ orderid: 'O1', status: 'complete', averageprice: '527.10', filledshares: '100', exchorderupdatetime: '12-Oct-2026 15:30:04' }]);

describe('SentinelExitExecutor — exit gate (exit discipline §6/§7, Review Focus 1–2)', () => {
  it('GATED_THESIS_INTACT: SKIPPED, gate JSON on the row, no place, no cancel', async () => {
    const gate = gateStub(rec('GATED_THESIS_INTACT'));
    const h = harness({ gate });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'GATED_THESIS_INTACT' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(h.patches()).toEqual(expect.arrayContaining([
      expect.objectContaining({ side: 'SELL', quantity: 100, orderLtp: 50.25, gate: expect.objectContaining({ outcome: 'GATED_THESIS_INTACT' }) }),
    ]));
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'SKIPPED', reason: 'GATED_THESIS_INTACT' }));
    expect(gate.decide).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ltpNow: 50.25, productType: 'CARRYFORWARD', exchange: 'MCX' }));
  });

  it('AWAITING_CONFIRMATION: SKIPPED, nothing sent', async () => {
    const h = harness({ gate: gateStub(rec('AWAITING_CONFIRMATION', 'THESIS_BROKEN')) });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'AWAITING_CONFIRMATION' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('dry-run is gated too (a blocked verdict never records DRY_RUN)', async () => {
    const h = harness({ gate: gateStub(rec('GATED_THESIS_INTACT')) });
    await expect(h.ex.process(V, DRY_MCX_UNITS, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'GATED_THESIS_INTACT' });
  });

  it('a gated verdict never cancels a protective stop-loss (gate runs before cancelProtective)', async () => {
    const cfg = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner',
      AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', AI_AUTO_EXIT_CANCEL_PROTECTIVE: 'true' });
    const sl = { orderid: 'SL1', symboltoken: '445566', exchange: 'MCX', status: 'trigger pending', transactiontype: 'SELL',
      ordertype: 'STOPLOSS_MARKET', quantity: '100', producttype: 'CARRYFORWARD', variety: 'STOPLOSS', ordertag: '' };
    const h = harness({ gate: gateStub(rec('GATED_THESIS_INTACT')), books: [env([sl])] });
    await expect(h.ex.process(V, cfg, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'GATED_THESIS_INTACT' });
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('PASS (hard risk, first EXIT_NOW): sells; the gate load started BEFORE the positions read', async () => {
    const gate = gateStub(rec('PASS', 'HARD_RISK'));
    const h = harness({ gate, positions: [env([posRow('100')]), env([posRow('0')])], books: [env([]), FILLED_BOOK] });
    gate.load.mockImplementation(async () => { h.calls.push('gate-load'); return { kind: 'ready' } as never; });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.calls.indexOf('gate-load')).toBeGreaterThan(-1);
    expect(h.calls.indexOf('gate-load')).toBeLessThan(h.calls.indexOf('positions'));
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('BYPASS FACTS_UNREADABLE fails open: the exit proceeds as today', async () => {
    const h = harness({ gate: gateStub(bypassRecord('FACTS_UNREADABLE', DCFG, NOW, 'x')), positions: [env([posRow('100')]), env([posRow('0')])] });
    await h.ex.process(V, LIVE, NOW);
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('disabled: no load, no decide, the row records BYPASS DISABLED, behaviour unchanged', async () => {
    const gate = { enabled: () => false, load: jest.fn(), decide: jest.fn() };
    const h = harness({ gate, positions: [env([posRow('100')]), env([posRow('0')])] });
    await h.ex.process(V, LIVE, NOW);
    expect(gate.load).not.toHaveBeenCalled();
    expect(gate.decide).not.toHaveBeenCalled();
    expect(h.patches()).toEqual(expect.arrayContaining([expect.objectContaining({ gate: expect.objectContaining({ outcome: 'BYPASS', bypassReason: 'DISABLED' }) })]));
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('MANUAL never consults the gate — a gate that blocks everything changes nothing (E2)', async () => {
    const gate = gateStub(rec('GATED_THESIS_INTACT'));
    const h = harness({ gate, positions: [env([posRow('100')]), env([posRow('0')])] });
    await h.ex.execute('row1', V, LIVE, NOW, 'MANUAL');
    expect(gate.load).not.toHaveBeenCalled();
    expect(gate.decide).not.toHaveBeenCalled();
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.patches().some((p: any) => 'gate' in p)).toBe(false);
  });

  it('PRICE_TRIGGER never consults the gate (E2; the real ExitTrigger kind — merge point M1)', async () => {
    const gate = gateStub(rec('GATED_THESIS_INTACT'));
    const h = harness({ gate, positions: [env([posRow('100')]), env([posRow('0')])] });
    await h.ex.execute('row1', { ...V, id: 'trg_cm9trigger0000000000000001' }, LIVE, NOW, 'PRICE_TRIGGER');
    expect(gate.load).not.toHaveBeenCalled();
    expect(gate.decide).not.toHaveBeenCalled();
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('a guard failure (e.g. stale verdict) never starts the gate load', async () => {
    const gate = gateStub(rec('PASS', 'HARD_RISK'));
    const h = harness({ gate });
    await h.ex.process({ ...V, createdAt: new Date(NOW.getTime() - 10 * 60_000) }, LIVE, NOW);
    expect(gate.load).not.toHaveBeenCalled();
  });
});

/**
 * Task 7 proofs with the REAL ExitGateService (only its DB reads faked): the
 * pure rules, not a stub, decide. Hard risk sells on the FIRST EXIT_NOW; an
 * intact thesis never sells; unreadable facts fail open.
 */
describe('SentinelExitExecutor — real exit gate end to end', () => {
  const PACKET = {
    position: { symbol: 'CRUDEOIL15OCT268950CE', side: 'LONG', qty: 100, entryPrice: 45, ltp: 50.25, expiry: '2026-10-15',
      underlyingLtp: { available: true, value: 9003 } },
    money: { charges: 61, netPnl: 400, greenFloorPrice: 51, greenFloorArmed: true, floorBasis: 'noise' },
    thesis: { available: true, value: { invalidation: 8932 } },
    structure: { levelBook: { available: true, value: { vwap: 9000, atr14: 13.5 } } },
    flow: { noiseUnit: { available: true, value: { contract: { n: 1.2, method: 'atr14-1m', bars: 14, at: 'x' }, underlying: null } } },
    session: { nowUtc: '2026-10-12T09:59:50Z' },
  };
  // Only a HOLD before this verdict: this EXIT_NOW is the FIRST of its streak.
  const HOLD = { id: 'h1', verdict: 'HOLD', createdAt: new Date(NOW.getTime() - 10 * 60_000), underlying: 8998, support: 8946, resistance: 9020 };
  function realGate(o: { latched?: boolean; minutesToClose?: number; throws?: boolean } = {}) {
    const repo = {
      verdictPacket: jest.fn(async () => { if (o.throws) throw new Error('db down'); return PACKET; }),
      recentVerdicts: jest.fn(async () => [HOLD]),
      maxRiskPerTrade: jest.fn(async () => 2000),
      dailyLossLatched: jest.fn(async () => o.latched ?? false),
    };
    const clock = { minutesToClose: jest.fn(() => o.minutesToClose ?? 300) };
    return new ExitGateService(repo as never, clock as never, parseExitDisciplineConfig({}));
  }
  const gatePatch = (h: ReturnType<typeof harness>) => h.patches().find((p: any) => p.gate)?.gate as GateRecordV1 | undefined;

  it('thesis intact (floor breached by premium noise, underlying above VWAP and up since the HOLD) ⇒ no sell', async () => {
    const h = harness({ gate: realGate() as never });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'GATED_THESIS_INTACT' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(gatePatch(h)).toMatchObject({ outcome: 'GATED_THESIS_INTACT', facts: { ltpNow: 50.25, productType: 'CARRYFORWARD' } });
  });

  it('hard risk (daily-loss latch) sells on the FIRST EXIT_NOW', async () => {
    const h = harness({ gate: realGate({ latched: true }) as never, positions: [env([posRow('100')]), env([posRow('0')])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(gatePatch(h)).toMatchObject({ outcome: 'PASS', justification: 'HARD_RISK', persistence: { rule: 'BYPASS' } });
  });

  it('hard risk (INTRADAY product, 9 min to close — product read from the broker position) sells on the FIRST EXIT_NOW', async () => {
    const intraday = (n: string) => posRow(n, '50.25', { producttype: 'INTRADAY' });
    const h = harness({ gate: realGate({ minutesToClose: 9 }) as never, positions: [env([intraday('100')]), env([intraday('0')])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(gatePatch(h)).toMatchObject({ outcome: 'PASS', justification: 'HARD_RISK' });
  });

  it('hard risk with a protective SL and cancel-protective ON: cancels then sells (the gate only ever prevents)', async () => {
    const cfg = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner',
      AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', AI_AUTO_EXIT_CANCEL_PROTECTIVE: 'true' });
    const sl = (status: string) => ({ orderid: 'SL1', variety: 'STOPLOSS', ordertype: 'STOPLOSS_MARKET', transactiontype: 'SELL',
      producttype: 'CARRYFORWARD', quantity: '100', status, symboltoken: '445566', exchange: 'MCX', ordertag: '' });
    const h = harness({
      gate: realGate({ latched: true }) as never,
      positions: [env([posRow('100')]), env([posRow('100')]), env([posRow('0')])],
      books: [env([sl('trigger pending')]), env([sl('cancelled')]), env([sl('cancelled')]),
        env([sl('cancelled'), { orderid: 'O1', status: 'complete', symboltoken: '445566', exchange: 'MCX' }])],
    });
    await expect(h.ex.process(V, cfg, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('facts unreadable (DB down) ⇒ fails OPEN: the exit proceeds as today, BYPASS recorded', async () => {
    const h = harness({ gate: realGate({ throws: true }) as never, positions: [env([posRow('100')]), env([posRow('0')])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(gatePatch(h)).toMatchObject({ outcome: 'BYPASS', bypassReason: 'FACTS_UNREADABLE', error: expect.stringContaining('db down') });
  });
});

describe('SentinelExitExecutor — a faulting gate fails OPEN (the gate may only prevent a sell)', () => {
  it.each([
    ['decide throws', { enabled: () => true, load: jest.fn(async () => ({ kind: 'ready' })), decide: jest.fn(() => { throw new Error('bug'); }) }],
    ['load rejects', { enabled: () => true, load: jest.fn(() => Promise.reject(new Error('bug'))), decide: jest.fn() }],
  ])('%s ⇒ the exit proceeds, BYPASS FACTS_UNREADABLE recorded', async (_l, gate) => {
    const h = harness({ gate: gate as never, positions: [env([posRow('100')]), env([posRow('0')])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.patches()).toEqual(expect.arrayContaining([
      expect.objectContaining({ gate: expect.objectContaining({ outcome: 'BYPASS', bypassReason: 'FACTS_UNREADABLE', error: 'bug' }) }),
    ]));
  });
});

describe('SentinelExitExecutor — fill capture (E5)', () => {
  const COMPLETE = env([{ orderid: 'O1', status: 'complete', averageprice: '50.10', filledshares: '100', exchorderupdatetime: '12-Oct-2026 15:30:04', symboltoken: '445566', exchange: 'MCX' }]);

  it('a complete order is FILLED even while the positions read still lags (the PLACED-forever bug)', async () => {
    const h = harness({ books: [env([]), COMPLETE], positions: [env([posRow('100')]), env([posRow('100')])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.lastPatch()).toEqual(expect.objectContaining({
      status: 'FILLED', orderStatus: 'complete', fillPrice: 50.1, fillQty: 100, fillAt: new Date('2026-10-12T10:00:04Z'),
    }));
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('a complete order and an unanswered positions read is still FILLED from the order book', async () => {
    const h = harness({ books: [env([]), COMPLETE], positions: [env([posRow('100')]), {}] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('records orderLtp with the plan and orderSentAt with PLACED', async () => {
    const h = harness({ books: [env([]), COMPLETE] });
    await h.ex.process(V, LIVE, NOW);
    expect(h.patches()).toEqual(expect.arrayContaining([
      expect.objectContaining({ quantity: 100, orderLtp: 50.25 }),
      expect.objectContaining({ status: 'PLACED', orderSentAt: expect.any(Date) }),
    ]));
  });

  it('dry-run records the order LTP too (nothing sent, no orderSentAt)', async () => {
    const h = harness();
    await h.ex.process(V, DRY_MCX_UNITS, NOW);
    expect(h.patches()).toEqual(expect.arrayContaining([expect.objectContaining({ quantity: 100, orderLtp: 50.25 })]));
    expect(h.patches().some((p) => p.orderSentAt)).toBe(false);
  });

  it('flat positions with a fill in the book carries the fill too', async () => {
    const h = harness({ books: [env([]), env([{ orderid: 'O1', status: 'open' }])], positions: [env([posRow('100')]), env([posRow('0')])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'FILLED' });
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'FILLED', orderStatus: 'open' }));
  });

  it('still open after 10 s ⇒ left PLACED (the settle sweep finishes it)', async () => {
    const h = harness({ books: [env([]), env([{ orderid: 'O1', status: 'open' }])], positions: [env([posRow('100')]), env([posRow('100')])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'PLACED' });
    expect(h.patches().some((p) => p.status === 'FILLED')).toBe(false);
  });

  it('a rejected placement settled from the book carries orderSentAt (an order WAS sent)', async () => {
    const h = harness({ place: [{ orderId: '', status: 'REJECTED', message: 'Insufficient margin' }], books: [env([]), env([])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'REJECTED', reason: 'BROKER_REJECTED' });
    expect(h.lastPatch()).toEqual(expect.objectContaining({ status: 'REJECTED', orderSentAt: expect.any(Date) }));
  });
});

describe('SentinelExitExecutor — PRICE_TRIGGER (sentinel price triggers)', () => {
  const TV: PendingVerdict = {
    id: 'trg_cm9trigger0000000000000001', userId: 'owner', trackerId: 't1',
    symbol: 'CRUDEOIL15OCT268950CE', reason: 'PRICE_TRIGGER: CRUDEOIL19NOV26FUT < 8930 — fired at 8927', createdAt: NOW,
  };

  it('live: exactly one MARKET with the at-tag, then FILLED', async () => {
    const h = harness({ positions: [env([posRow('100')]), env([posRow('0')])] });
    await expect(h.ex.execute('row1', TV, LIVE, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'FILLED' });
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.session.placeOrderClassified.mock.calls[0][1]).toBe(aiExitOrderTag(TV.id, 'M', 'PRICE_TRIGGER'));
  });

  it('follows AI_AUTO_EXIT_MODE: dry-run records the order and sends nothing', async () => {
    const h = harness();
    const r = await h.ex.execute('row1', TV, DRY_MCX_UNITS, NOW, 'PRICE_TRIGGER');
    expect(r.status).toBe('DRY_RUN');
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
  });

  it('counts toward (and is stopped by) the AI daily cap', async () => {
    const h = harness({ counted: LIVE.dailyCap });
    await expect(h.ex.execute('row1', TV, LIVE, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'SKIPPED', reason: 'DAILY_CAP' });
    expect(h.repo.countCountedSince).toHaveBeenCalled();
  });

  it('AI switches apply: auto-exit disabled → SKIPPED: DISABLED, no broker call', async () => {
    const h = harness();
    const off = parseAutoExitConfig({ AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units' });
    await expect(h.ex.execute('row1', TV, off, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'SKIPPED', reason: 'DISABLED' });
    expect(h.sessions.withOwnerSession).not.toHaveBeenCalled();
  });

  it("a resting order (the owner's broker SL) → SKIPPED: OPEN_ORDER_EXISTS, like an AI verdict (cancel-protective off)", async () => {
    const h = harness({ books: [env([{ symboltoken: '445566', exchange: 'MCX', status: 'trigger pending', ordertag: '' }])] });
    await expect(h.ex.execute('row1', TV, LIVE, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
  });

  it('an at-tagged exit already in the book blocks a later AI verdict on the contract', async () => {
    const h = harness({ books: [env([{ symboltoken: '445566', exchange: 'MCX', status: 'complete', ordertag: 'atMtrigger0000000001' }])] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'PRIOR_AI_EXIT_TODAY' });
  });

  it('read retries respect the fire-time age budget, like an AI verdict (200 ms left → no retry)', async () => {
    const h = harness({ positions: [{}] });
    const old = { ...TV, createdAt: new Date(NOW.getTime() - 89_800) };
    await expect(h.ex.execute('row1', old, LIVE, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'FAILED', reason: 'BROKER_READ' });
    expect(h.session.getPositionsEnvelope).toHaveBeenCalledTimes(1);
    expect(h.sleep).not.toHaveBeenCalled();
  });

  describe('P2 compatibility: AI_AUTO_EXIT_CANCEL_PROTECTIVE takes exactly the AI branch', () => {
    const CP = { AI_AUTO_EXIT_CANCEL_PROTECTIVE: 'true' };
    const LIVE_CP = parseAutoExitConfig({
      AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', ...CP,
    });
    const DRY_CP = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', ...CP });
    const sl = (x: Record<string, unknown> = {}) => ({
      orderid: 'SL1', variety: 'STOPLOSS', ordertype: 'STOPLOSS_MARKET', transactiontype: 'SELL', producttype: 'CARRYFORWARD',
      quantity: '100', status: 'trigger pending', symboltoken: '445566', exchange: 'MCX', ordertag: '', ...x,
    });
    const done = (x: Record<string, unknown> = {}) => env([sl({ status: 'cancelled', ...x })]);
    const filledExit = env([sl({ status: 'cancelled' }), { orderid: 'O1', status: 'complete', symboltoken: '445566', exchange: 'MCX' }]);

    it('flag off: a resting SL-M → SKIPPED: OPEN_ORDER_EXISTS, nothing cancelled (EXIT_CANCEL_OWNER_ORDERS=off)', async () => {
      const h = harness({ books: [env([sl()])] });
      const off = parseAutoExitConfig({
        AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_QTY_UNITS: 'MCX:units', EXIT_CANCEL_OWNER_ORDERS: 'off',
      });
      await expect(h.ex.execute('row1', TV, off, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    });

    it('long with an SL-M SELL: SL cancelled, then exactly one SELL MARKET tagged at…', async () => {
      const h = harness({
        positions: [env([posRow('100')]), env([posRow('100')]), env([posRow('0')])],
        books: [env([sl()]), done(), done(), filledExit],
      });
      await expect(h.ex.execute('row1', TV, LIVE_CP, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'FILLED' });
      expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('STOPLOSS', 'SL1');
      expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
      expect(h.session.placeOrderClassified.mock.calls[0][1]).toBe(aiExitOrderTag(TV.id, 'M', 'PRICE_TRIGGER'));
      expect(h.calls.indexOf('cancel:STOPLOSS:SL1')).toBeLessThan(h.calls.findIndex((c) => c.startsWith('place')));
    });

    it('cancel answer not definitive and the SL still open → FAILED: CANCEL_UNCERTAIN, no exit order', async () => {
      const h = harness({ cancel: [{ status: 'UNCERTAIN', message: 'no definitive broker answer: {}' }], books: [env([sl()])] });
      await expect(h.ex.execute('row1', TV, LIVE_CP, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'FAILED', reason: 'CANCEL_UNCERTAIN' });
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    });

    it('the SL filled during the cancel and the position is flat → SKIPPED: OWNER_ORDER_FILLED', async () => {
      const h = harness({
        cancel: [{ status: 'REJECTED', message: 'Order already complete' }],
        positions: [env([posRow('100')]), env([posRow('0')])],
        books: [env([sl()]), done({ status: 'complete' })],
      });
      await expect(h.ex.execute('row1', TV, LIVE_CP, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_FILLED' });
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    });

    it('a non-protective open order → SKIPPED: OPEN_ORDER_EXISTS, nothing cancelled', async () => {
      const h = harness({ books: [env([sl({ transactiontype: 'BUY' })])] });
      await expect(h.ex.execute('row1', TV, LIVE_CP, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    });

    it('dry-run records what WOULD be cancelled and sold; cancels and places nothing', async () => {
      const h = harness({ books: [env([sl()])] });
      await expect(h.ex.execute('row1', TV, DRY_CP, NOW, 'PRICE_TRIGGER')).resolves.toEqual({
        status: 'DRY_RUN',
        reason: 'would cancel protective SL1 (STOPLOSS_MARKET SELL 100) then SELL 100 CRUDEOIL15OCT268950CE (CARRYFORWARD) at MARKET',
      });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    });

    it('the exit is definitively REJECTED after the cancel → REJECTED: UNPROTECTED_AFTER_CANCEL', async () => {
      const h = harness({
        place: [{ orderId: '', status: 'REJECTED', message: 'Insufficient margin' }],
        positions: [env([posRow('100')])],
        books: [env([sl()]), done()],
      });
      await expect(h.ex.execute('row1', TV, LIVE_CP, NOW, 'PRICE_TRIGGER'))
        .resolves.toEqual({ status: 'REJECTED', reason: 'UNPROTECTED_AFTER_CANCEL:BROKER_REJECTED' });
    });
  });
});

describe('SentinelExitExecutor — trade agent exit authority (TRADE_AGENT_AUTHORITY)', () => {
  const OWNER_ORDER_BOOK = env([{ orderid: 'O0', status: 'open', symboltoken: '445566', exchange: 'MCX', ordertype: 'LIMIT', transactiontype: 'BUY', quantity: '100', price: '40' }]);
  const flush = () => new Promise((r) => setImmediate(r));

  it('live: a gate that would block does NOT block; its facts are stored on the row (gateFacts) and the exit is sent', async () => {
    const gate = gateStub(rec('GATED_THESIS_INTACT'));
    const h = harness({ gate, authority: { live: true }, positions: [env([posRow('100')]), env([posRow('0')])], books: [env([]), FILLED_BOOK] });
    await h.ex.process(V, LIVE, NOW);
    expect(gate.load).toHaveBeenCalled();
    expect(gate.decide).toHaveBeenCalled();
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    expect(h.patches()).toEqual(expect.arrayContaining([
      expect.objectContaining({ side: 'SELL', quantity: 100, gate: expect.objectContaining({ outcome: 'GATED_THESIS_INTACT', gateFacts: true }) }),
    ]));
    expect(h.patches().some((p: any) => p.status === 'SKIPPED')).toBe(false);
  });

  it('live, AWAITING_CONFIRMATION: not applied either', async () => {
    const h = harness({ gate: gateStub(rec('AWAITING_CONFIRMATION', 'THESIS_BROKEN')), authority: { live: true }, positions: [env([posRow('100')]), env([posRow('0')])] });
    await h.ex.process(V, LIVE, NOW);
    expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
  });

  it('off (ports bound, not live): the gate blocks exactly as today, no gateFacts marker', async () => {
    const h = harness({ gate: gateStub(rec('GATED_THESIS_INTACT')), authority: { live: false } });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'GATED_THESIS_INTACT' });
    expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    expect(h.patches().some((p: any) => p.gate && 'gateFacts' in p.gate)).toBe(false);
  });

  it('live, paper tracker: the gate blocks as today (paper keeps today\'s rules)', async () => {
    const h = harness({ gate: gateStub(rec('GATED_THESIS_INTACT')), authority: { live: true } });
    await expect(h.ex.process({ ...V, trackerId: 'paper:x1' }, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'GATED_THESIS_INTACT' });
  });

  it('live: OPEN_ORDER_EXISTS → SKIPPED as today, and the owner is told once for the execution row (order described)', async () => {
    const h = harness({ authority: { live: true }, books: [OWNER_ORDER_BOOK] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    await flush();
    expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    expect(h.escalation.blockedExit).toHaveBeenCalledTimes(1);
    const arg = h.escalation.blockedExit.mock.calls[0][0] as Record<string, string>;
    expect(arg).toMatchObject({ userId: 'owner', trackerId: 't1', symbol: V.symbol, reason: 'thesis broken' });
    expect(arg.detail).toContain('OPEN_ORDER_EXISTS');
    expect(arg.detail).toContain('O0 (LIMIT BUY 100 @ 40)');
    expect(arg.detail).toContain('row1');
  });

  it('live: a throwing escalation never changes the outcome', async () => {
    const h = harness({ authority: { live: true }, books: [OWNER_ORDER_BOOK] });
    h.escalation.blockedExit.mockRejectedValueOnce(new Error('telegram down'));
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    await flush();
  });

  it('off: OPEN_ORDER_EXISTS → SKIPPED, nobody escalated', async () => {
    const h = harness({ authority: { live: false }, books: [OWNER_ORDER_BOOK] });
    await expect(h.ex.process(V, LIVE, NOW)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
    await flush();
    expect(h.escalation.blockedExit).not.toHaveBeenCalled();
  });

  it('live: the owner\'s own (owner-initiated) MANUAL exit blocked by an open order is not escalated (it is the owner)', async () => {
    const h = harness({ authority: { live: true }, books: [OWNER_ORDER_BOOK] });
    await h.ex.execute('row1', { ...V, id: 'man_x' }, LIVE, NOW, 'MANUAL', { ownerInitiated: true });
    await flush();
    expect(h.escalation.blockedExit).not.toHaveBeenCalled();
  });

  describe('owner order on the contract (spec §4.5b, owner 2026-11-27 "keep me alerting")', () => {
    const SV: PendingVerdict = { ...V, symbol: 'SENSEX26NOV83600PE' };
    const TRK = { id: 't1', userId: 'owner', status: 'OPEN', kind: 'POSITION', exchange: 'BFO', token: '1171', symbol: 'SENSEX26NOV83600PE', qty: 40 };
    const pos = (netqty: string) => env([{ tradingsymbol: 'SENSEX26NOV83600PE', symboltoken: '1171', exchange: 'BFO', producttype: 'CARRYFORWARD', netqty, ltp: '453.2' }]);
    const own = (x: Record<string, unknown> = {}) => ({
      orderid: 'OWN1', variety: 'NORMAL', ordertype: 'LIMIT', transactiontype: 'SELL', producttype: 'CARRYFORWARD',
      quantity: '80', price: '520', triggerprice: '0', status: 'open', symboltoken: '1171', exchange: 'BFO', ordertag: '', ...x,
    });
    // EXIT_CANCEL_OWNER_ORDERS defaults ON.
    const CFG = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner' });
    const cancelled = env([own({ status: 'cancelled' })]);
    const filled = env([own({ status: 'cancelled' }), { orderid: 'O1', status: 'complete', symboltoken: '1171', exchange: 'BFO' }]);
    let alert: jest.SpyInstance;
    beforeEach(() => { alert = jest.spyOn(opsAlert, 'sendOpsAlert').mockResolvedValue(true); });
    afterEach(() => alert.mockRestore());

    it.each(['AI', 'PRICE_TRIGGER'] as const)('live %s exit: the owner order is NOT cancelled (EXIT_CANCEL_OWNER_ORDERS ignored); SKIPPED OPEN_ORDER_EXISTS → blockedExit', async (trigger) => {
      expect(CFG.cancelOwnerOrders).toBe(true);
      const h = harness({ tracker: TRK, authority: { live: true }, positions: [pos('40')], books: [env([own()])] });
      const out = trigger === 'AI' ? await h.ex.process(SV, CFG, NOW) : await h.ex.execute('row1', { ...SV, id: 'trg_x' }, CFG, NOW, 'PRICE_TRIGGER');
      expect(out).toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      await flush();
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
      expect(h.escalation.blockedExit).toHaveBeenCalledTimes(1);
      expect(String((h.escalation.blockedExit.mock.calls[0][0] as { detail: string }).detail)).toContain('OWN1 (LIMIT SELL 80 @ 520)');
    });

    it('off: the owner order is cancelled and the exit sent, exactly as today; nobody escalated', async () => {
      const h = harness({ tracker: TRK, authority: { live: false }, positions: [pos('40'), pos('40'), pos('0')], books: [env([own()]), cancelled, cancelled, filled] });
      await expect(h.ex.process(SV, CFG, NOW)).resolves.toEqual({ status: 'FILLED' });
      expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('NORMAL', 'OWN1');
      await flush();
      expect(h.escalation.blockedExit).not.toHaveBeenCalled();
    });

    describe('AI_AUTO_EXIT_CANCEL_PROTECTIVE (owner ruling 2026-11-27: never cancel my order, alert me)', () => {
      // The owner's stop exactly covering the position: protective, so cancel-protective would cancel it today.
      const sl = (x: Record<string, unknown> = {}) => own({ orderid: 'SL1', variety: 'STOPLOSS', ordertype: 'STOPLOSS_MARKET', quantity: '40', price: '0', triggerprice: '400', ...x });
      const CP = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_CANCEL_PROTECTIVE: 'true' });
      const slGone = env([sl({ status: 'cancelled' })]);
      const slFilled = env([sl({ status: 'cancelled' }), { orderid: 'O1', status: 'complete', symboltoken: '1171', exchange: 'BFO' }]);

      it.each(['AI', 'PRICE_TRIGGER'] as const)('live %s exit: the owner\'s protective SL is NOT cancelled; SKIPPED OPEN_ORDER_EXISTS → blockedExit', async (trigger) => {
        expect(CP.cancelProtective).toBe(true);
        const h = harness({ tracker: TRK, authority: { live: true }, positions: [pos('40')], books: [env([sl()])] });
        const out = trigger === 'AI' ? await h.ex.process(SV, CP, NOW) : await h.ex.execute('row1', { ...SV, id: 'trg_x' }, CP, NOW, 'PRICE_TRIGGER');
        expect(out).toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
        await flush();
        expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
        expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
        expect(h.escalation.blockedExit).toHaveBeenCalledTimes(1);
        expect(String((h.escalation.blockedExit.mock.calls[0][0] as { detail: string }).detail)).toContain('SL1 (STOPLOSS_MARKET SELL 40 trg 400)');
      });

      it('off: the protective SL is cancelled as today; nobody escalated', async () => {
        const h = harness({ tracker: TRK, authority: { live: false }, positions: [pos('40'), pos('40'), pos('0')], books: [env([sl()]), slGone, slGone, slFilled] });
        await h.ex.process(SV, CP, NOW);
        expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('STOPLOSS', 'SL1');
        await flush();
        expect(h.escalation.blockedExit).not.toHaveBeenCalled();
      });

      it('live MANUAL owner-initiated (the owner\'s own Exit): the protective SL is cancelled as today', async () => {
        const h = harness({ tracker: TRK, authority: { live: true }, positions: [pos('40'), pos('40'), pos('0')], books: [env([sl()]), slGone, slGone, slFilled] });
        await h.ex.execute('row1', { ...SV, id: 'man_x' }, CP, NOW, 'MANUAL', { ownerInitiated: true });
        expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('STOPLOSS', 'SL1');
        expect(h.escalation.blockedExit).not.toHaveBeenCalled();
      });

      it('live MANUAL NOT owner-initiated (backstop / supreme exit): the protective SL is NOT cancelled → OPEN_ORDER_EXISTS + blockedExit', async () => {
        const h = harness({ tracker: TRK, authority: { live: true }, positions: [pos('40')], books: [env([sl()])] });
        await expect(h.ex.execute('row1', { ...SV, id: 'man_x' }, CP, NOW, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
        await flush();
        expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
        expect(h.escalation.blockedExit).toHaveBeenCalledTimes(1);
      });
    });

    it('live MANUAL owner-initiated (app Exit button / Telegram Exit or bx): the owner order is cancelled and the exit sent', async () => {
      const h = harness({ tracker: TRK, authority: { live: true }, positions: [pos('40'), pos('40'), pos('0')], books: [env([own()]), cancelled, cancelled, filled] });
      await expect(h.ex.execute('row1', { ...SV, id: 'man_x' }, CFG, NOW, 'MANUAL', { ownerInitiated: true })).resolves.toEqual({ status: 'FILLED' });
      expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('NORMAL', 'OWN1');
      await flush();
      expect(h.escalation.blockedExit).not.toHaveBeenCalled();
    });

    it.each([
      ['no options (backstop / supreme exit / desk fallback)', undefined],
      ['ownerInitiated false', { ownerInitiated: false }],
    ])('owner ruling 2026-11-27: live MANUAL %s → the owner order is NOT cancelled; SKIPPED OPEN_ORDER_EXISTS → blockedExit', async (_n, opts) => {
      const h = harness({ tracker: TRK, authority: { live: true }, positions: [pos('40')], books: [env([own()])] });
      await expect(h.ex.execute('row1', { ...SV, id: 'man_x' }, CFG, NOW, 'MANUAL', opts)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      await flush();
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
      expect(h.escalation.blockedExit).toHaveBeenCalledTimes(1);
    });

    it('off: MANUAL without ownerInitiated (today\'s desk manager / any caller) cancels the owner order exactly as today', async () => {
      const h = harness({ tracker: TRK, authority: { live: false }, positions: [pos('40'), pos('40'), pos('0')], books: [env([own()]), cancelled, cancelled, filled] });
      await expect(h.ex.execute('row1', { ...SV, id: 'man_x' }, CFG, NOW, 'MANUAL')).resolves.toEqual({ status: 'FILLED' });
      expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('NORMAL', 'OWN1');
      await flush();
      expect(h.escalation.blockedExit).not.toHaveBeenCalled();
    });
  });

  describe('F3 (owner OK 2026-11-30): a hard-risk exit may cancel the owner\'s exit-side resting order under live', () => {
    // Prod 2026-11-30 GOLDM29DEC26140000CE: 12 exits (HARD_LOSS ×5, SUPREME_EXIT ×7) SKIPPED OPEN_ORDER_EXISTS 09:37–09:48.
    const SV: PendingVerdict = { ...V, symbol: 'SENSEX26NOV83600PE', reason: 'exit: loss past the limit' };
    const TRK = { id: 't1', userId: 'owner', status: 'OPEN', kind: 'POSITION', exchange: 'BFO', token: '1171', symbol: 'SENSEX26NOV83600PE', qty: 40 };
    const pos = (netqty: string) => env([{ tradingsymbol: 'SENSEX26NOV83600PE', symboltoken: '1171', exchange: 'BFO', producttype: 'CARRYFORWARD', netqty, ltp: '453.2' }]);
    // The owner's exit-side SL-LIMIT (bigger than the position, so the owner path — not the protective scan — takes it).
    const sl = (x: Record<string, unknown> = {}) => ({
      orderid: 'SL1', variety: 'STOPLOSS', ordertype: 'STOPLOSS_LIMIT', transactiontype: 'SELL', producttype: 'CARRYFORWARD',
      quantity: '80', price: '399', triggerprice: '400', status: 'trigger pending', symboltoken: '1171', exchange: 'BFO', ordertag: '', ...x,
    });
    // Prod: EXIT_CANCEL_OWNER_ORDERS unset (default ON), AI_AUTO_EXIT_CANCEL_PROTECTIVE=true.
    const PROD = parseAutoExitConfig({ AI_AUTO_EXIT_ENABLED: 'true', AI_AUTO_EXIT_MODE: 'live', AI_AUTO_EXIT_USER_IDS: 'owner', AI_AUTO_EXIT_CANCEL_PROTECTIVE: 'true' });
    const slGone = env([sl({ status: 'cancelled' })]);
    const filled = env([sl({ status: 'cancelled' }), { orderid: 'O1', status: 'complete', symboltoken: '1171', exchange: 'BFO' }]);
    const HARD = [{ rule: 'HARD_LOSS' }];
    let alert: jest.SpyInstance;
    beforeEach(() => { alert = jest.spyOn(opsAlert, 'sendOpsAlert').mockResolvedValue(true); });
    afterEach(() => alert.mockRestore());

    const run = (h: ReturnType<typeof harness>, trigger: 'AI' | 'MANUAL', v: PendingVerdict = SV) =>
      trigger === 'AI' ? h.ex.process(v, PROD, NOW) : h.ex.execute('row1', { ...v, id: 'man_t1_1' }, PROD, NOW, 'MANUAL');

    it.each(['AI', 'MANUAL'] as const)('hard-loss %s exit cancels one exit-side owner SL-LIMIT on the same contract, re-reads the book (cancelled), then places the exit', async (trigger) => {
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: HARD, positions: [pos('40'), pos('40'), pos('0')], books: [env([sl()]), slGone, slGone, filled] });
      await expect(run(h, trigger)).resolves.toEqual({ status: 'FILLED' });
      expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
      expect(h.session.cancelOrderClassified).toHaveBeenCalledWith('STOPLOSS', 'SL1');
      const cancel = h.calls.indexOf('cancel:STOPLOSS:SL1');
      const place = h.calls.findIndex((c) => c.startsWith('place'));
      expect(h.calls[cancel + 1]).toBe('book');
      expect(place).toBeGreaterThan(cancel);
      expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
      expect(h.session.placeOrderClassified.mock.calls[0][0]).toEqual(expect.objectContaining({ side: 'SELL', quantity: 40, orderType: 'MARKET' }));
      // The alarm is read for this tracker: an open/snoozed hard-loss alarm, or the one this verdict answered.
      const q = h.prisma.tradeAlarm.findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }];
      expect(q[0].where).toEqual(expect.objectContaining({ trackerId: 't1', rule: { in: ['HARD_LOSS', 'HARD_LOSS_FAST'] } }));
      expect(JSON.stringify(q[0].where)).toContain(trigger === 'AI' ? SV.id : 'man_t1_1');
      await flush();
      expect(h.escalation.blockedExit).not.toHaveBeenCalled();
    });

    it('HARD_LOSS_FAST counts as hard risk too', async () => {
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: [{ rule: 'HARD_LOSS_FAST' }], positions: [pos('40'), pos('40'), pos('0')], books: [env([sl()]), slGone, slGone, filled] });
      await expect(run(h, 'MANUAL')).resolves.toEqual({ status: 'FILLED' });
      expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
    });

    it('hard-loss exit with an entry-side owner order → OPEN_ORDER_EXISTS, no cancel', async () => {
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: HARD, positions: [pos('40')], books: [env([sl({ transactiontype: 'BUY' })])] });
      await expect(run(h, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
      await flush();
      expect(h.escalation.blockedExit).toHaveBeenCalledTimes(1);
    });

    it('hard-loss exit with an owner order on another contract → no cancel (the exit goes)', async () => {
      const other = sl({ orderid: 'OTH', symboltoken: '9999', tradingsymbol: 'SENSEX26NOV83700PE' });
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: HARD, positions: [pos('40'), pos('0')], books: [env([other]), env([other, { orderid: 'O1', status: 'complete', symboltoken: '1171', exchange: 'BFO' }])] });
      await expect(run(h, 'MANUAL')).resolves.toEqual({ status: 'FILLED' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      expect(h.session.placeOrderClassified).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['AI, alarm FLOOR', 'AI', [{ rule: 'FLOOR' }]],
      ['AI, alarm LADDER', 'AI', [{ rule: 'LADDER' }]],
      ['AI, no alarm', 'AI', []],
      ['MANUAL supreme exit, alarm SUPREME_EXIT', 'MANUAL', [{ rule: 'SUPREME_EXIT' }]],
    ] as const)('discretionary exit (%s) → OPEN_ORDER_EXISTS, no cancel (unchanged)', async (_n, trigger, alarms) => {
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: [...alarms], positions: [pos('40')], books: [env([sl()])] });
      await expect(run(h, trigger)).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    });

    it('an unreadable alarm table → not hard risk (fail closed to today\'s no-cancel), OPEN_ORDER_EXISTS', async () => {
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: new Error('db down'), positions: [pos('40')], books: [env([sl()])] });
      await expect(run(h, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    });

    it('a price-trigger exit is never hard risk, even with a hard-loss alarm open', async () => {
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: HARD, positions: [pos('40')], books: [env([sl()])] });
      await expect(h.ex.execute('row1', { ...SV, id: 'trg_x' }, PROD, NOW, 'PRICE_TRIGGER')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    });

    it('HOLD-list position: a hard-loss exit still cancels nothing', async () => {
      const held = { ...PROD, hold: ['SENSEX26NOV83600PE'] };
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: HARD, positions: [pos('40')], books: [env([sl({ quantity: '40' })])] });
      await expect(h.ex.execute('row1', { ...SV, id: 'man_t1_1' }, held, NOW, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
    });

    it('cancel never shows as cancelled in the book → OWNER_ORDER_CANCEL_FAILED, no exit sent', async () => {
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: HARD, positions: [pos('40')], books: [env([sl()])] });
      await expect(run(h, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'OWNER_ORDER_CANCEL_FAILED' });
      expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    });

    it('5 blocked attempts on one tracker within 10 min → escalateBlocked sends 1 owner message (another tracker still gets its own)', async () => {
      const h = harness({ tracker: TRK, authority: { live: true }, positions: [pos('40')], books: [env([sl()])] });
      for (let n = 1; n <= 5; n++) {
        await expect(h.ex.execute(`row${n}`, { ...SV, id: `cm9verdict00000000000000${n}` }, PROD, NOW, 'AI')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      }
      await flush();
      expect(h.escalation.blockedExit).toHaveBeenCalledTimes(1);
      await h.ex.execute('row9', { ...SV, id: 'cm9verdict000000000000009', trackerId: 't2' }, PROD, NOW, 'AI');
      await flush();
      expect(h.escalation.blockedExit).toHaveBeenCalledTimes(2);
    });

    it('a blocked tracker is told again once 10 min have passed (by the attempt\'s injected now)', async () => {
      const h = harness({ tracker: TRK, authority: { live: true }, positions: [pos('40')], books: [env([sl()])] });
      const at = (ms: number) => new Date(NOW.getTime() + ms);
      const vAt = (n: number, ms: number) => ({ ...SV, id: `cm9verdict00000000000000${n}`, createdAt: new Date(at(ms).getTime() - 5_000) });
      await h.ex.execute('row1', vAt(1, 0), PROD, at(0), 'AI');
      await h.ex.execute('row2', vAt(2, 9 * 60_000), PROD, at(9 * 60_000), 'AI');
      await flush();
      expect(h.escalation.blockedExit).toHaveBeenCalledTimes(1);
      await h.ex.execute('row3', vAt(3, 10 * 60_000), PROD, at(10 * 60_000), 'AI');
      await flush();
      expect(h.escalation.blockedExit).toHaveBeenCalledTimes(2);
    });

    it('owner snoozed the HARD_LOSS alarm (Hold, snoozedUntil > now) → no cancel, OPEN_ORDER_EXISTS', async () => {
      const snoozed = [{ rule: 'HARD_LOSS', status: 'SNOOZED', snoozedUntil: new Date(NOW.getTime() + 5 * 60_000) }];
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: snoozed, positions: [pos('40')], books: [env([sl()])] });
      await expect(run(h, 'MANUAL')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    });

    it('the HARD_LOSS snooze has expired (snoozedUntil ≤ now) → the owner order is cancelled and the exit sent', async () => {
      const expired = [{ rule: 'HARD_LOSS', status: 'SNOOZED', snoozedUntil: new Date(NOW.getTime() - 60_000) }];
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: expired, positions: [pos('40'), pos('40'), pos('0')], books: [env([sl()]), slGone, slGone, filled] });
      await expect(run(h, 'MANUAL')).resolves.toEqual({ status: 'FILLED' });
      expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
    });

    it('a HARD_LOSS alarm answered by ANOTHER verdict, or already closed, is not this exit\'s → no cancel', async () => {
      for (const row of [
        { rule: 'HARD_LOSS', status: 'ANSWERED', answerVerdictId: 'cm9verdictOTHER' },
        { rule: 'HARD_LOSS', status: 'CLOSED' },
        { rule: 'HARD_LOSS', trackerId: 't2' },
      ]) {
        const h = harness({ tracker: TRK, authority: { live: true }, alarms: [row], positions: [pos('40')], books: [env([sl()])] });
        await expect(run(h, 'AI')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
        expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      }
    });

    it('a HARD_LOSS alarm this AI verdict answered (router answered it before executing) → cancel', async () => {
      const answered = [{ rule: 'HARD_LOSS', status: 'ANSWERED', answerVerdictId: SV.id }];
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: answered, positions: [pos('40'), pos('40'), pos('0')], books: [env([sl()]), slGone, slGone, filled] });
      await expect(run(h, 'AI')).resolves.toEqual({ status: 'FILLED' });
      expect(h.session.cancelOrderClassified).toHaveBeenCalledTimes(1);
    });

    // Final review 2026-12-01: the router's answerAll answers OPEN *and* SNOOZED alarms (OPEN_STATUSES), so the
    // owner's Hold (SNOOZED, snoozedUntil in the future) became ANSWERED by this verdict and the answered branch
    // cancelled the owner's order anyway. The answered branch now carries the same snooze condition.
    it('a HARD_LOSS alarm this verdict answered while the owner\'s Hold still runs (snoozedUntil > now) → no cancel, OPEN_ORDER_EXISTS', async () => {
      const held = [{ rule: 'HARD_LOSS', status: 'ANSWERED', answerVerdictId: SV.id, snoozedUntil: new Date(NOW.getTime() + 5 * 60_000) }];
      const h = harness({ tracker: TRK, authority: { live: true }, alarms: held, positions: [pos('40')], books: [env([sl()])] });
      await expect(run(h, 'AI')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    });

    it('router answerAll over the owner\'s SNOOZED hard-loss alarm, then the executor → no cancel (the Hold survives)', async () => {
      // One in-memory trade_alarms table shared by the real TradeAlarmRepository (router side) and the executor harness.
      const store: AlarmFixture[] = [{ id: 'al1', rule: 'HARD_LOSS', status: 'SNOOZED', snoozedUntil: new Date(NOW.getTime() + 5 * 60_000) }];
      const full = (r: AlarmFixture) => ({
        userId: 'owner', symbol: SV.symbol, urgency: 'urgent', reason: 'loss past the limit', wouldHave: 'EXIT_NOW HARD_LOSS',
        deadline: null, severityN: null, sourceRef: null, payload: null, raisedAt: NOW, lastRaisedAt: NOW, answeredAt: null,
        answer: null, alertedAt: null, alertCount: 1, telegramMessageId: null, trackerId: 't1', answerVerdictId: null, ...r,
      });
      const alarmPrisma = {
        tradeAlarm: {
          findMany: jest.fn(async (q: { where: Where }) => store.map(full).filter((r) => matches(r as unknown as Record<string, unknown>, q.where))),
          updateMany: jest.fn(async (q: { where: Where; data: Record<string, unknown> }) => {
            const hit = store.filter((r) => matches(full(r) as unknown as Record<string, unknown>, q.where));
            hit.forEach((r) => Object.assign(r, q.data));
            return { count: hit.length };
          }),
        },
      };
      const alarms = new TradeAlarmsService(new TradeAlarmRepository(alarmPrisma as never));
      const supreme = { confirm: jest.fn(async () => ({ decision: 'CONFIRM' as const, reason: 'agreed', latencyMs: 5 })) };
      const router = new ExitAuthorityRouter({ claim: jest.fn(), update: jest.fn() } as never, { isLive: () => true }, alarms, supreme);
      await expect(router.route({ ...SV, promptVersion: 'sentinel/v9' }, PROD)).resolves.toEqual({ kind: 'EXECUTE' });
      expect(store[0]).toEqual(expect.objectContaining({ status: 'ANSWERED', answerVerdictId: SV.id }));

      const h = harness({ tracker: TRK, authority: { live: true }, alarms: store, positions: [pos('40')], books: [env([sl()])] });
      await expect(run(h, 'AI')).resolves.toEqual({ status: 'SKIPPED', reason: 'OPEN_ORDER_EXISTS' });
      expect(h.session.cancelOrderClassified).not.toHaveBeenCalled();
      expect(h.session.placeOrderClassified).not.toHaveBeenCalled();
    });
  });
});
