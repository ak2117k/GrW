import { parseExitDisciplineConfig } from '../exit-discipline/config';
import type { TickReading } from '../trade-sentinel/services/sentinel-cycle.service';
import { PaperSentinelService, type PaperPosition } from './paper-sentinel.service';

const OWNER = 'owner-1';
// Thu 29 Oct 2026 11:30 IST — NFO open.
const NOW = new Date('2026-10-29T06:00:00.000Z');

const reading = (over: Partial<TickReading> = {}): TickReading => ({
  segment: 'OPT',
  side: 'LONG',
  entryPrice: 100,
  qty: 75,
  ltp: 100,
  underlyingLtp: 24000,
  underlyingLtpAt: null,
  underlyingLtpSource: 'hub',
  underlyingLtpReason: null,
  structureSymbol: 'NIFTY',
  nearestSupport: null,
  nearestResistance: null,
  structureReason: null,
  structureAt: null,
  structureSource: 'test',
  holdingHigh: null,
  holdingLow: null,
  entryTime: new Date('2026-10-29T04:00:00.000Z'),
  expiry: null,
  volumeRatio: null,
  freshNewsCount: null,
  factorValues: {},
  factorsReason: null,
  ...over,
});

const pos = (over: Partial<PaperPosition> = {}): PaperPosition => ({
  tradeId: 'T1',
  userId: OWNER,
  symbol: 'NIFTY04NOV2524000CE',
  exchange: 'NFO',
  token: '111',
  side: 'BUY',
  quantity: 75,
  entryPrice: 100,
  entryTime: new Date('2026-10-29T04:00:00.000Z'),
  product: 'INTRADAY',
  decisionId: 'D1',
  ltp: 100,
  ltpAt: NOW,
  ...over,
});

const verdict = (over: Record<string, unknown> = {}) => ({
  verdict: 'HOLD',
  confidence: 'high',
  thesisStatus: 'INTACT',
  recoveryAvailable: true,
  reason: 'ok',
  evidence: ['money.netPnl'],
  invalidationPoint: 'x',
  reviewIn: 300,
  ...over,
});

function make(opts: { judge?: Record<string, unknown>; env?: Record<string, string>; noise?: { record: jest.Mock }; recordTriggerCheck?: jest.Mock } = {}) {
  for (const [k, v] of Object.entries(opts.env ?? {})) process.env[k] = v;
  let n = 0;
  const looks: Array<Record<string, unknown>> = [];
  const record = jest.fn(async (input: Record<string, unknown>) => {
    const row = { ...input, id: `L${++n}`, tradeId: String(input.trackerId).slice('paper:'.length), createdAt: new Date() };
    looks.unshift(row);
    return row;
  });
  const recentForTracker = jest.fn(async (trackerId: string, limit: number) => looks.filter((l) => l.trackerId === trackerId).slice(0, limit));
  const history = jest.fn().mockResolvedValue([]);
  const upsert = jest.fn().mockResolvedValue({});
  const tickForRow = jest.fn(async (_id: string, row: { lastLtp: number }) => reading({ ltp: row.lastLtp }));
  const judge = jest.fn().mockResolvedValue(verdict(opts.judge));
  const prisma = {
    paperExitShadow: { findMany: jest.fn().mockResolvedValue([]), upsert },
    coreRiskLimit: { findFirst: jest.fn().mockResolvedValue(null) },
    coreJournal: { findUnique: jest.fn().mockResolvedValue(null) },
  };
  const svc = new PaperSentinelService(
    { evaluate: jest.fn().mockReturnValue({ fires: [], heartbeat: true, shouldEvaluate: true, trigger: 'FIRE' }) } as never,
    { build: jest.fn(async () => ({ position: {}, money: { netPnl: 0, greenFloorPrice: null, greenFloorArmed: false } })) } as never,
    { ensureFor: jest.fn().mockResolvedValue({ direction: 'LONG', reason: 'r', levelPrice: null, targetPrice: null, invalidation: null, source: 'INFERRED' }) } as never,
    { judge, promptVersion: 'sentinel-test' } as never,
    { captureAndCompare: jest.fn().mockResolvedValue({ now: null, prev: null }) } as never,
    { record, recentForTracker, history, recordTriggerCheck: opts.recordTriggerCheck ?? jest.fn().mockResolvedValue(undefined) } as never,
    prisma as never,
    { get: () => undefined } as never,
    { tickForRow } as never,
    // Discipline off: the live gate BYPASSes (DISABLED) and the executor exits — the simplest live path.
    parseExitDisciplineConfig({ EXIT_DISCIPLINE_ENABLED: 'false' }),
    undefined, undefined, undefined, undefined, undefined, undefined,
    opts.noise as never,
  );
  return { svc, record, judge, upsert, tickForRow };
}

describe('PaperSentinelService — the live sentinel cycle on paper trades', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  type Roster = Array<{ trackerId: string; watched: boolean; reason: string }>;
  const rosterOf = (svc: PaperSentinelService): Roster => (svc as unknown as { roster(u: string): Roster }).roster(OWNER);
  const eq = (over: Partial<PaperPosition> = {}) => pos({ tradeId: 'EQ', exchange: 'NSE', symbol: 'SAKAR-EQ', token: '222', quantity: 100, entryPrice: 500, ltp: 500, product: 'INTRADAY', ...over });

  it('roster: F&O before equity, oldest first, capped at PAPER_SENTINEL_MAX, every left-out trade with its reason', async () => {
    const t = make({ env: { PAPER_SENTINEL_MAX: '1' } });
    t.svc.observe(
      [
        pos({ tradeId: 'NEW', entryTime: new Date('2026-10-29T05:00:00.000Z') }),
        pos({ tradeId: 'OLD', entryTime: new Date('2026-10-29T03:50:00.000Z') }),
        // The oldest of all, but a stock never takes an F&O slot.
        eq({ entryTime: new Date('2026-10-29T03:46:00.000Z') }),
      ],
      NOW,
    );
    await t.svc.idle();
    const roster = rosterOf(t.svc);
    expect(roster.map((e) => e.trackerId)).toEqual(['paper:OLD', 'paper:NEW', 'paper:EQ']);
    expect(roster.find((e) => e.trackerId === 'paper:OLD')).toMatchObject({ watched: true });
    expect(roster.find((e) => e.trackerId === 'paper:NEW')).toMatchObject({ watched: false, reason: expect.stringContaining('PAPER_SENTINEL_MAX') });
    expect(roster.find((e) => e.trackerId === 'paper:EQ')).toMatchObject({ watched: false, reason: expect.stringContaining('PAPER_SENTINEL_MAX') });
    // Only the watched one was priced and judged.
    expect(t.tickForRow.mock.calls.map((c) => c[0])).toEqual(['paper:OLD']);
  });

  it('roster: equity fills the slots F&O leaves, oldest first; NSE and BSE both', async () => {
    const t = make({ env: { PAPER_SENTINEL_MAX: '3' } });
    t.svc.observe(
      [
        eq({ tradeId: 'EQ2', exchange: 'BSE', entryTime: new Date('2026-10-29T05:00:00.000Z') }),
        eq({ tradeId: 'EQ1', entryTime: new Date('2026-10-29T04:30:00.000Z') }),
        eq({ tradeId: 'EQ3', entryTime: new Date('2026-10-29T05:10:00.000Z') }),
        pos({ tradeId: 'FNO' }),
      ],
      NOW,
    );
    await t.svc.idle();
    const roster = rosterOf(t.svc);
    expect(roster.map((e) => [e.trackerId, e.watched])).toEqual([
      ['paper:FNO', true],
      ['paper:EQ1', true],
      ['paper:EQ2', true],
      ['paper:EQ3', false],
    ]);
    expect(roster[3].reason).toContain('PAPER_SENTINEL_MAX (3)');
  });

  it('PAPER_SENTINEL_EQUITY=off: F&O only, the stock left out with its reason; another exchange is never watched', async () => {
    const t = make({ env: { PAPER_SENTINEL_EQUITY: 'off' } });
    t.svc.observe([pos(), eq(), pos({ tradeId: 'CDS', exchange: 'CDS', symbol: 'USDINR' })], NOW);
    await t.svc.idle();
    const roster = rosterOf(t.svc);
    expect(roster.find((e) => e.trackerId === 'paper:T1')).toMatchObject({ watched: true });
    expect(roster.find((e) => e.trackerId === 'paper:EQ')).toMatchObject({ watched: false, reason: expect.stringContaining('PAPER_SENTINEL_EQUITY=off') });
    expect(roster.find((e) => e.trackerId === 'paper:CDS')).toMatchObject({ watched: false, reason: expect.stringContaining('CDS') });
    expect(t.tickForRow.mock.calls.map((c) => c[0])).toEqual(['paper:T1']);
  });

  it('a cash paper trade is read through the live tick source as an NSE row', async () => {
    const t = make();
    t.svc.observe([eq({ ltp: 505 })], NOW);
    await t.svc.idle();
    const [trackerId, row] = t.tickForRow.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(trackerId).toBe('paper:EQ');
    expect(row).toMatchObject({ symbol: 'SAKAR-EQ', exchange: 'NSE', token: '222', qty: 100, entryPrice: 500, lastLtp: 505 });
    expect(t.record.mock.calls[0][0]).toMatchObject({ trackerId: 'paper:EQ' });
  });

  it('an EXIT_NOW on an NSE paper trade is the AI_EXIT, and the close handler gets the price', async () => {
    const t = make({ judge: { verdict: 'EXIT_NOW', thesisStatus: 'BROKEN' } });
    const handler = jest.fn().mockResolvedValue(undefined);
    t.svc.onExit(handler);
    t.svc.observe([eq({ ltp: 488.5 })], NOW);
    await t.svc.idle();
    expect(t.upsert).toHaveBeenCalledTimes(1);
    expect(t.upsert.mock.calls[0][0].create).toMatchObject({ tradeId: 'EQ', rule: 'AI_EXIT', price: 488.5 });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ tradeId: 'EQ', rule: 'AI_EXIT', price: 488.5 }));
  });

  it('an UNDERLYING exitTrigger on a stock arms on the stock’s own price and fires as AI_TRIGGER', async () => {
    const t = make();
    t.record.mockImplementation(async (input: Record<string, unknown>) => ({
      ...input,
      id: 'L1',
      tradeId: 'EQ',
      createdAt: new Date(),
      exitTrigger: { v: 1, instrument: 'UNDERLYING', op: 'BELOW', price: 490, watch: null },
    }));
    const handler = jest.fn().mockResolvedValue(undefined);
    t.svc.onExit(handler);
    const at = (s: number) => new Date(Date.now() + s * 1000);
    t.svc.observe([eq({ ltp: 500, ltpAt: at(0) })], at(0));
    await t.svc.idle();
    t.svc.observe([eq({ ltp: 498, ltpAt: at(30) })], at(30));
    await t.svc.idle();
    expect(t.upsert).not.toHaveBeenCalled();
    t.svc.observe([eq({ ltp: 489, ltpAt: at(60) })], at(60));
    await t.svc.idle();
    expect(t.upsert).toHaveBeenCalledTimes(1);
    expect(t.upsert.mock.calls[0][0].create).toMatchObject({ tradeId: 'EQ', rule: 'AI_TRIGGER', price: 489 });
    expect(t.upsert.mock.calls[0][0].create.detail.trigger).toMatchObject({ instrument: 'PREMIUM', proposedInstrument: 'UNDERLYING', op: 'BELOW', price: 490 });
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ tradeId: 'EQ', rule: 'AI_TRIGGER', price: 489 }));
  });

  it('reads the position through the live tick source, as a signed, uncounted row with its running high/low', async () => {
    const t = make();
    t.svc.observe([pos({ side: 'SELL', ltp: 104 })], NOW);
    await t.svc.idle();
    const [trackerId, row, opts] = t.tickForRow.mock.calls[0] as unknown as [string, Record<string, unknown>, Record<string, unknown>];
    expect(trackerId).toBe('paper:T1');
    expect(row).toMatchObject({ qty: -75, entryPrice: 100, lastLtp: 104, holdingHigh: 104, holdingLow: 100, kind: 'POSITION', exchange: 'NFO', token: '111' });
    expect(opts).toEqual({ uncounted: true });
  });

  it('every look goes to the paper look table, keyed paper:<tradeId>', async () => {
    const t = make();
    t.svc.observe([pos()], NOW);
    await t.svc.idle();
    expect(t.record).toHaveBeenCalledTimes(1);
    expect(t.record.mock.calls[0][0]).toMatchObject({ trackerId: 'paper:T1', userId: OWNER, verdict: 'HOLD', promptVersion: 'sentinel-test' });
    expect(t.upsert).not.toHaveBeenCalled();
  });

  it('an EXIT_NOW the live gate lets through is the AI_EXIT, at the LTP; the trade is then off the roster', async () => {
    const t = make({ judge: { verdict: 'EXIT_NOW', thesisStatus: 'BROKEN' } });
    t.svc.observe([pos({ ltp: 92 })], NOW);
    await t.svc.idle();
    expect(t.upsert).toHaveBeenCalledTimes(1);
    const arg = t.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ tradeId_rule: { tradeId: 'T1', rule: 'AI_EXIT' } });
    expect(arg.create).toMatchObject({ tradeId: 'T1', decisionId: 'D1', rule: 'AI_EXIT', price: 92 });
    expect(arg.create.detail.gate.outcome).toBe('BYPASS');
    expect(arg.update).toEqual({});

    // The live position would be flat now: no more looks.
    t.svc.observe([pos({ ltp: 90 })], new Date(NOW.getTime() + 30_000));
    await t.svc.idle();
    expect(t.record).toHaveBeenCalledTimes(1);
  });

  it('a HOLD with a protective exitTrigger is armed on the next fresh price and fires as AI_TRIGGER', async () => {
    const t = make({ judge: { exitTrigger: { instrument: 'PREMIUM', op: 'BELOW', price: 95 } } });
    // The cycle persists the trigger exactly as live (exitTriggerRecord); make the look carry a stored one.
    t.record.mockImplementation(async (input: Record<string, unknown>) => ({
      ...input,
      id: 'L1',
      tradeId: 'T1',
      createdAt: new Date(),
      exitTrigger: { v: 1, instrument: 'PREMIUM', op: 'BELOW', price: 95, watch: null },
    }));
    const at = (s: number) => new Date(Date.now() + s * 1000);
    t.svc.observe([pos({ ltp: 100, ltpAt: at(0) })], at(0));
    await t.svc.idle();
    t.svc.observe([pos({ ltp: 99, ltpAt: at(30) })], at(30));
    await t.svc.idle();
    expect(t.upsert).not.toHaveBeenCalled();
    t.svc.observe([pos({ ltp: 94, ltpAt: at(60) })], at(60));
    await t.svc.idle();
    expect(t.upsert).toHaveBeenCalledTimes(1);
    expect(t.upsert.mock.calls[0][0].create).toMatchObject({ rule: 'AI_TRIGGER', price: 94 });
    expect(t.upsert.mock.calls[0][0].create.detail.trigger).toMatchObject({ instrument: 'PREMIUM', op: 'BELOW', price: 95, refPrice: 99 });
  });

  it('as live: an UNDERLYING stop arms beside the armed PREMIUM stop, and the PREMIUM one still fires', async () => {
    const t = make({ judge: { exitTrigger: { instrument: 'PREMIUM', op: 'BELOW', price: 95 } } });
    const at = (s: number) => new Date(Date.now() + s * 1000);
    t.svc.observe([pos({ ltp: 100, ltpAt: at(0) })], at(0));
    await t.svc.idle();
    const h = (t.svc as any).book.get('T1');
    h.armed = { PREMIUM: { lookId: 'L0', instrument: 'PREMIUM', op: 'BELOW', price: 95, armedAt: Date.now(), refPrice: 100 } };
    h.pending = { lookId: 'L1', seenAt: Date.now(), exitTrigger: { v: 1, instrument: 'UNDERLYING', op: 'BELOW', price: 23900, watch: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' } } };
    h.reading = { underlyingLtp: 24000 };
    h.readingAt = Date.now();
    h.ltpAt = new Date();
    await (t.svc as any).stepTriggers(new Date());
    expect(Object.keys(h.armed).sort()).toEqual(['PREMIUM', 'UNDERLYING']);
    h.ltp = 94;
    await (t.svc as any).stepTriggers(new Date());
    expect(t.upsert.mock.calls[0][0].create.detail.trigger).toMatchObject({ instrument: 'PREMIUM', price: 95 });
  });

  describe('trigger check (record only)', () => {
    /** A long NIFTY call (wants UP), the AI's invalidation 23900 underlying, N 10 on the underlying. */
    const look = (input: Record<string, unknown>) => ({
      ...input,
      id: 'L1',
      tradeId: 'T1',
      createdAt: new Date(),
      invalidationPoint: 'NIFTY 5m close below 23,900',
      netPnl: -300,
      packet: {
        position: { symbol: 'NIFTY04NOV2524000CE', side: 'LONG', qty: 75, entryPrice: 100, ltp: 99, underlyingLtp: { available: true, value: 24000 } },
        money: { netPnl: -300, greenFloorArmed: false },
        flow: { noiseUnit: { available: true, value: { contract: null, underlying: { n: 10, method: 'atr14-1m', bars: 60, at: 'x' } } } },
      },
      exitTrigger: { v: 1, instrument: 'UNDERLYING', op: 'BELOW', price: 23980, watch: { exchange: 'NSE', token: '26000', symbol: 'NIFTY' } },
    });

    const run = async (t: ReturnType<typeof make>) => {
      t.record.mockImplementation(async (input: Record<string, unknown>) => look(input));
      const base = Date.now();
      const clock = jest.spyOn(Date, 'now');
      const at = (s: number) => {
        clock.mockReturnValue(base + s * 1000);
        return new Date(base + s * 1000);
      };
      t.tickForRow.mockImplementation(async (_id: string, row: { lastLtp: number }) => reading({ ltp: row.lastLtp, underlyingLtp: 24000 }));
      t.svc.observe([pos({ ltp: 100, ltpAt: at(0) })], at(0));
      await t.svc.idle();
      t.svc.observe([pos({ ltp: 99, ltpAt: at(30) })], at(30));
      await t.svc.idle();
      t.tickForRow.mockImplementation(async (_id: string, row: { lastLtp: number }) => reading({ ltp: row.lastLtp, underlyingLtp: 23970 }));
      t.svc.observe([pos({ ltp: 95, ltpAt: at(60) })], at(60));
      await t.svc.idle();
      t.svc.observe([pos({ ltp: 94, ltpAt: at(90) })], at(90));
      await t.svc.idle();
      clock.mockRestore();
      for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    };

    it('arming stores the check on the look, the AI_TRIGGER shadow and noise read carry it', async () => {
      const noise = { record: jest.fn().mockResolvedValue(undefined) };
      const recordTriggerCheck = jest.fn().mockResolvedValue(undefined);
      const t = make({ noise, recordTriggerCheck });
      await run(t);
      expect(recordTriggerCheck).toHaveBeenCalledTimes(1);
      const [lookId, check] = recordTriggerCheck.mock.calls[0];
      expect(lookId).toBe('L1');
      expect(check).toMatchObject({
        op: 'BELOW', instrument: 'UNDERLYING', triggerPrice: 23980, refPrice: 24000, distance: -20, distanceN: 2,
        invalidation: 23900, insideInvalidation: true, positionWant: 'UP', purpose: 'CUT_LOSS', tight: true,
      });
      expect(t.upsert).toHaveBeenCalledTimes(1);
      expect(t.upsert.mock.calls[0][0].create).toMatchObject({ rule: 'AI_TRIGGER', detail: { triggerCheck: check } });
      expect(noise.record).toHaveBeenCalledWith(expect.objectContaining({ exitRule: 'AI_TRIGGER', context: expect.objectContaining({ triggerCheck: check }) }));
    });

    it('CUT_LOSS yardstick: the watched underlying\'s N15 widens the armed level; it fires there, with the AI\'s level recorded', async () => {
      const recordTriggerCheck = jest.fn().mockResolvedValue(undefined);
      const t = make({ recordTriggerCheck });
      const n15 = jest.fn().mockResolvedValue({ n: 20, bars: 14, method: 'atr14-15m', at: 'x' });
      (t.svc as unknown as { n15Reader: unknown }).n15Reader = { n15 };
      t.record.mockImplementation(async (input: Record<string, unknown>) => look(input));
      const base = Date.now();
      const clock = jest.spyOn(Date, 'now');
      const at = (s: number) => { clock.mockReturnValue(base + s * 1000); return new Date(base + s * 1000); };
      const under = (u: number) => t.tickForRow.mockImplementation(async (_id: string, row: { lastLtp: number }) => reading({ ltp: row.lastLtp, underlyingLtp: u }));
      under(24000);
      t.svc.observe([pos({ ltp: 100, ltpAt: at(0) })], at(0));
      await t.svc.idle();
      t.svc.observe([pos({ ltp: 99, ltpAt: at(30) })], at(30));
      await t.svc.idle();
      // 23975 is past the AI's 23980 but inside 1.5 × N15 = 30 from 24000: no fire.
      under(23975);
      t.svc.observe([pos({ ltp: 96, ltpAt: at(60) })], at(60));
      await t.svc.idle();
      t.svc.observe([pos({ ltp: 96, ltpAt: at(90) })], at(90));
      await t.svc.idle();
      expect(t.upsert).not.toHaveBeenCalled();
      under(23960);
      t.svc.observe([pos({ ltp: 94, ltpAt: at(120) })], at(120));
      await t.svc.idle();
      t.svc.observe([pos({ ltp: 93, ltpAt: at(150) })], at(150));
      await t.svc.idle();
      clock.mockRestore();
      for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
      expect(n15).toHaveBeenCalledWith({ exchange: 'NSE', token: '26000', symbol: 'NIFTY' }, expect.any(Date));
      expect(recordTriggerCheck.mock.calls[0][1]).toMatchObject({ triggerPrice: 23980, wouldArmAt: 23970, n15: 20, acted: true });
      expect(t.upsert).toHaveBeenCalledTimes(1);
      expect(t.upsert.mock.calls[0][0].create).toMatchObject({
        rule: 'AI_TRIGGER', reason: expect.stringContaining('BELOW 23970 crossed'), detail: { trigger: { price: 23970, proposedPrice: 23980 } },
      });
    });

    it('a failing check write never blocks arming or the exit', async () => {
      const recordTriggerCheck = jest.fn().mockRejectedValue(new Error('db down'));
      const t = make({ recordTriggerCheck });
      await run(t);
      expect(recordTriggerCheck).toHaveBeenCalledTimes(1);
      expect(t.upsert).toHaveBeenCalledTimes(1);
      expect(t.upsert.mock.calls[0][0].create).toMatchObject({ rule: 'AI_TRIGGER' });
    });
  });

  it('a trade still open whose quote missed this sweep stays on the roster with its last LTP; a closed one leaves', async () => {
    const t = make();
    t.svc.observe([pos({ tradeId: 'A', ltp: 101 }), pos({ tradeId: 'B', ltp: 102 })], NOW);
    await t.svc.idle();
    // Next sweep: A's quote failed (not priced) but A is open; B is gone (closed).
    t.svc.observe([], new Date(NOW.getTime() + 30_000), new Set(['A']));
    await t.svc.idle();
    const roster = (t.svc as unknown as { roster(u: string): Array<{ trackerId: string }> }).roster(OWNER);
    expect(roster.map((e) => e.trackerId)).toEqual(['paper:A']);
    const lastRowForA = t.tickForRow.mock.calls.filter((c) => c[0] === 'paper:A').pop() as unknown as [string, { lastLtp: number; updatedAt: Date }];
    expect(lastRowForA[1]).toMatchObject({ lastLtp: 101, updatedAt: NOW });
  });

  it('an AI exit is handed to the close handler (the paper watch closes the trade); PAPER_SENTINEL_CLOSES=off records only', async () => {
    const t = make({ judge: { verdict: 'EXIT_NOW', thesisStatus: 'BROKEN' } });
    const handler = jest.fn().mockResolvedValue(undefined);
    t.svc.onExit(handler);
    t.svc.observe([pos({ ltp: 92 })], NOW);
    await t.svc.idle();
    expect(t.upsert).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ tradeId: 'T1', rule: 'AI_EXIT', price: 92 }));

    const off = make({ judge: { verdict: 'EXIT_NOW' }, env: { PAPER_SENTINEL_CLOSES: 'off' } });
    const h2 = jest.fn();
    off.svc.onExit(h2);
    off.svc.observe([pos({ ltp: 92 })], NOW);
    await off.svc.idle();
    expect(off.upsert).toHaveBeenCalledTimes(1);
    expect(h2).not.toHaveBeenCalled();
  });

  it('an AI exit recorded while the trade stayed open is closed late, at the recorded price', async () => {
    const t = make();
    const at = new Date('2026-10-29T06:04:05.000Z');
    (t as unknown as { svc: { prisma: { paperExitShadow: { findMany: jest.Mock } } } }).svc.prisma.paperExitShadow.findMany.mockResolvedValue([
      { tradeId: 'T1', rule: 'AI_EXIT', price: 124, reason: 'AI EXIT_NOW (PASS)', wouldExitAt: at },
    ]);
    const handler = jest.fn().mockResolvedValue(undefined);
    t.svc.onExit(handler);
    t.svc.observe([pos({ ltp: 120 })], NOW);
    await t.svc.idle();
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ tradeId: 'T1', rule: 'AI_EXIT', price: 124, at, reason: expect.stringContaining('closed late') }));
    // Already exited: no further looks.
    expect(t.record).not.toHaveBeenCalled();
  });

  it('the noise read is fired after the AI exit is recorded and closed, never awaited: a hanging or throwing read cannot block or fail the exit', async () => {
    const hang = { record: jest.fn(() => new Promise(() => undefined)) };
    const t = make({ judge: { verdict: 'EXIT_NOW', thesisStatus: 'BROKEN' }, noise: hang });
    const handler = jest.fn().mockResolvedValue(undefined);
    t.svc.onExit(handler);
    t.svc.observe([pos({ ltp: 92 })], NOW);
    await t.svc.idle();
    expect(t.upsert).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ tradeId: 'T1', rule: 'AI_EXIT', price: 92 }));
    await new Promise((r) => setImmediate(r));
    expect(hang.record).toHaveBeenCalledWith(expect.objectContaining({
      source: 'signal_paper', refId: 'T1', exitRule: 'AI_EXIT', trackerId: 'paper:T1', tradeId: 'T1', exitPrice: 92, underlyingNow: 24000,
      position: { symbol: 'NIFTY04NOV2524000CE', exchange: 'NFO', token: '111', side: 'LONG' },
    }));
    // The read starts only after the close handler ran.
    expect(handler.mock.invocationCallOrder[0]).toBeLessThan(hang.record.mock.invocationCallOrder[0]);

    const boom = { record: jest.fn(() => { throw new Error('db down'); }) };
    const b = make({ judge: { verdict: 'EXIT_NOW', thesisStatus: 'BROKEN' }, noise: boom });
    const h2 = jest.fn().mockResolvedValue(undefined);
    b.svc.onExit(h2);
    b.svc.observe([pos({ ltp: 92 })], NOW);
    await b.svc.idle();
    await new Promise((r) => setImmediate(r));
    expect(boom.record).toHaveBeenCalled();
    expect(b.upsert).toHaveBeenCalledTimes(1);
    expect(h2).toHaveBeenCalledTimes(1);
  });

  it('PAPER_SENTINEL=off (or PAPER_EXIT_SHADOW=off) stops it entirely', async () => {
    for (const env of [{ PAPER_SENTINEL: 'off' }, { PAPER_EXIT_SHADOW: 'off' }] as Array<Record<string, string>>) {
      const t = make({ env });
      t.svc.observe([pos()], NOW);
      await t.svc.idle();
      expect(t.tickForRow).not.toHaveBeenCalled();
      expect(t.record).not.toHaveBeenCalled();
      process.env = { ...saved };
    }
  });
});
