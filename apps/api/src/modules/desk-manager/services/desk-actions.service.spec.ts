import { DeskExitActions } from './desk-exit-actions.service';
import { parseSignalTraderConfig } from '../../signal-trader/domain/signal-trader.config';
import { parseDeskManagerConfig, type DeskManagerConfig } from '../desk-manager.config';
import type { ActionContext, GuardState, ManagerDecision } from '../domain/desk.types';
import type { PendingEntryRow } from '../repositories/desk-actions.repository';
import type { DeskMarket, DeskRef } from './desk-actions.ports';
import { DESK_RUNNER_HEALTH } from './desk-actions.ports';
import { DeskActionsService, watchPacket, type OpenDecision } from './desk-actions.service';
import { PendingEntryWatchService } from './pending-entry-watch.service';
import type { PlanDeskPort } from '../../trade-plans/trade-plans.tokens';

// 2026-11-26 11:00 IST (a Thursday; NSE open).
const NOW = new Date('2026-11-26T05:30:00.000Z');
const OWNER = 'owner-1';
const ENV = {
  SENTINEL_TRIGGERS_ENABLED: 'true',
  AI_AUTO_EXIT_ENABLED: 'true',
  AI_AUTO_EXIT_MODE: 'live',
  AI_AUTO_EXIT_USER_IDS: OWNER,
  AI_AUTO_EXIT_QTY_UNITS: 'NFO:units,BFO:units,MCX:lots',
};

const optRow = (strike: number, kind: 'CE' | 'PE', token: string) => ({
  exch_seg: 'NFO', name: 'NIFTY', instrumenttype: 'OPTIDX', symbol: `NIFTY02DEC26${strike}${kind}`, token, expiry: '02DEC2026', strike: String(strike * 100), lotsize: '75', tick_size: '5',
});
const MASTER = [optRow(25900, 'CE', '501'), optRow(26000, 'CE', '502'), optRow(26100, 'CE', '503'), optRow(26000, 'PE', '602')];
const NIFTY_REF: DeskRef = { exchange: 'NSE', token: '26000', symbol: 'NIFTY' };

function cfgOf(mode: 'live' | 'shadow' | 'off'): DeskManagerConfig {
  return parseDeskManagerConfig({ DESK_MANAGER: mode, HUB_OWNER_USER_ID: OWNER });
}

function open(over: Partial<OpenDecision> = {}): OpenDecision {
  return {
    action: 'OPEN', underlying: 'NIFTY', side: 'BUY_CE', strikePolicy: 'ATM', expiryPolicy: 'NEAREST',
    entry: { type: 'NOW', validMin: 30 }, stop: { underlying: 25980 }, targets: { underlying: [26080, 26140] },
    confidence: 'high', reason: 'break and hold above 26000', evidence: ['ltp 26020', 'level 26000'], ...over,
  } as OpenDecision;
}

const scopeOf = (mode: string) => (mode === 'paper-news' ? 'news-paper' : mode === 'paper-desk' ? 'desk-paper' : 'desk');
function setup(o: { mode?: 'live' | 'shadow' | 'off'; spot?: number; premium?: number; guard?: Partial<GuardState>; entries?: number; busy?: Map<string, string>; minutesToClose?: number | null; health?: boolean; place?: jest.Mock; authority?: boolean; news?: { actsNow: jest.Mock }; planDesk?: Partial<PlanDeskPort>; flow?: { flowRead: jest.Mock } | null; scoped?: boolean; env?: Record<string, string> } = {}) {
  const cfg = cfgOf(o.mode ?? 'live');
  const rows = new Map<string, PendingEntryRow>();
  let seq = 0;
  const store = {
    // scoped: the rows themselves answer, by scope (paper news-lead rows vs every other manager entry), like the repository.
    entriesToday: jest.fn(async (_u: string, _n: Date, exclude?: string, scope: string = 'desk') =>
      o.scoped ? [...rows.values()].filter((r) => r.decisionId !== exclude && ['PENDING', 'FILLED'].includes(r.status) && scopeOf(r.mode) === scope).length : (o.entries ?? 0),
    ),
    busyUnderlyings: jest.fn(async (_u: string, _n: Date, exclude?: string, scope: string = 'desk') => {
      if (!o.scoped) return o.busy ?? new Map<string, string>();
      const m = new Map<string, string>();
      for (const r of rows.values()) if (r.decisionId !== exclude && ['PENDING', 'FILLED'].includes(r.status) && scopeOf(r.mode) === scope) m.set(r.underlying.toUpperCase(), `entry ${r.decisionId}`);
      return m;
    }),
    insertPending: jest.fn(async (r: Omit<PendingEntryRow, 'id' | 'createdAt' | 'orderRowId' | 'tradeId'> & { result?: unknown }) => {
      if ([...rows.values()].some((x) => x.decisionId === r.decisionId)) return null;
      const id = `row-${++seq}`;
      rows.set(id, { id, createdAt: NOW, orderRowId: null, tradeId: null, ...r, result: r.result ?? null });
      return id;
    }),
    move: jest.fn(async (id: string, from: string, to: string, data: { result?: unknown; orderRowId?: string | null; tradeId?: string | null } = {}) => {
      const r = rows.get(id);
      if (!r || r.status !== from) return false;
      rows.set(id, { ...r, status: to, ...(data.result !== undefined ? { result: data.result } : {}), ...(data.orderRowId !== undefined ? { orderRowId: data.orderRowId } : {}), ...(data.tradeId !== undefined ? { tradeId: data.tradeId } : {}) });
      return true;
    }),
    pendingRows: jest.fn(async () => [...rows.values()].filter((r) => r.status === 'PENDING')),
    filledSince: jest.fn(async () => [...rows.values()].filter((r) => r.status === 'FILLED')),
    setResult: jest.fn(async (id: string, result: unknown) => {
      const r = rows.get(id);
      if (r) rows.set(id, { ...r, result });
    }),
    orderTracker: jest.fn(async () => ({ status: 'FILLED', trackerId: 'trk-1' })),
    updateDecision: jest.fn(async () => undefined),
  };
  const prices = new Map<string, number>([['NSE:26000', o.spot ?? 26020], ['NFO:502', o.premium ?? 100], ['NFO:602', 90]]);
  const market: DeskMarket & { prices: Map<string, number> } = {
    prices,
    underlyingRef: jest.fn(async () => NIFTY_REF),
    ltps: jest.fn(async (refs: readonly DeskRef[]) => {
      const m = new Map<string, number>();
      for (const r of refs) {
        const k = `${r.exchange.toUpperCase()}:${r.token}`;
        const v = prices.get(k);
        if (v !== undefined) m.set(k, v);
      }
      return m;
    }),
    master: jest.fn(async () => MASTER),
    isOpen: jest.fn(() => true),
    minutesToClose: jest.fn(() => (o.minutesToClose === undefined ? 120 : o.minutesToClose)),
  };
  const place = o.place ?? jest.fn(async () => ({ kind: 'PLACED', orderRowId: 'ord-1', brokerOrderId: 'B1' }));
  const paper = { open: jest.fn(async () => ({ ok: true, tradeId: 'trade-1', entryPrice: 100 })) };
  const quotes = { ltp: jest.fn(async () => o.premium ?? 100) };
  const funds = { available: jest.fn(async () => 1_000_000) };
  const guardState: GuardState = { blocked: false, reasons: [], path: { realised: 0, open: 0, total: 0, peak: 0, drawdownFromPeak: 0, lossStreak: 0, closed: [] }, pausedUntil: null, pauseScope: null, ...o.guard };
  const guard = { check: jest.fn(async () => guardState), pause: jest.fn(async () => undefined), resume: jest.fn(async () => undefined) };
  const exits = { exit: jest.fn(async () => ({ status: 'DONE' as const, detail: 'exit sent' })), tighten: jest.fn(async () => ({ status: 'RECORDED' as const, detail: 'trigger armed', ref: 'v-1' })) };
  const moduleRef = { get: jest.fn(() => ({ opensBlocked: () => o.health === true })) };
  const traderCfg = parseSignalTraderConfig({});
  // Trade agent exit authority: undefined = ports absent (today), true / false = AUTHORITY_STATE.isLive().
  const briefs = { write: jest.fn(async () => undefined) };
  const authority = o.authority === undefined ? undefined : { isLive: () => o.authority as boolean };
  const briefPort = o.authority === undefined ? undefined : briefs;
  const svc = new DeskActionsService(cfg, traderCfg, store as never, market, { place } as never, paper as never, quotes, funds, guard, exits, undefined, moduleRef as never, { ...ENV, ...o.env }, briefPort, authority, o.news, o.planDesk as PlanDeskPort | undefined, o.flow ?? null);
  const ctx = (decisionId = 'dec-1'): ActionContext => ({ runId: 'run-1', decisionId, now: NOW, packet: watchPacket(NOW, cfg.mode), cfg });
  const watch = new PendingEntryWatchService(cfg, store as never, market, svc, exits, briefPort, authority);
  return { svc, store, market, place, paper, guard, exits, moduleRef, rows, ctx, watch, cfg, briefs };
}

describe('DeskActionsService OPEN', () => {
  it('refuses a second entry on the same underlying', async () => {
    const t = setup({ busy: new Map([['NIFTY', 'open position NIFTY02DEC2626000PE (tracker trk-9)']]) });
    const r = await t.svc.execute(open(), t.ctx());
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('NIFTY already has open position');
    expect(t.place).not.toHaveBeenCalled();
  });

  it('refuses in the last 30 min', async () => {
    const t = setup({ minutesToClose: 25 });
    const r = await t.svc.execute(open(), t.ctx());
    expect(r).toMatchObject({ status: 'REFUSED' });
    expect(r.detail).toContain('last 30 min');
  });

  it('refuses before live start on NSE', async () => {
    const t = setup();
    const early = new Date('2026-11-26T03:50:00.000Z'); // 09:20 IST
    const r = await t.svc.execute(open(), { ...t.ctx(), now: early });
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('before SIGNAL_LIVE_FROM_IST 09:45');
  });

  it('refuses when the venue is closed', async () => {
    const t = setup();
    (t.market.isOpen as jest.Mock).mockReturnValue(false);
    expect((await t.svc.execute(open(), t.ctx())).detail).toContain('NFO is closed');
  });

  it('refuses when guard blocked', async () => {
    const t = setup({ guard: { blocked: true, reasons: ['3 losers in a row ≥ 3'] } });
    const r = await t.svc.execute(open(), t.ctx());
    expect(r).toEqual({ status: 'REFUSED', detail: 'desk guard: 3 losers in a row ≥ 3' });
    expect(t.guard.check).toHaveBeenCalledWith(OWNER, 'manager', 'NIFTY', NOW);
  });

  it('refuses at 5 entries today', async () => {
    const t = setup({ entries: 5 });
    expect((await t.svc.execute(open(), t.ctx())).detail).toContain('5 manager entries today');
  });

  it('refuses when the runner health blocks opens', async () => {
    const t = setup({ health: true });
    expect((await t.svc.execute(open(), t.ctx())).detail).toContain('opens blocked');
    expect(t.moduleRef.get).toHaveBeenCalledWith(DESK_RUNNER_HEALTH, { strict: false });
  });

  it('refuses an underlying the owner put on the HOLD list by name', async () => {
    const t = setup();
    const svc = new DeskActionsService(t.cfg, parseSignalTraderConfig({}), t.store as never, t.market, { place: t.place } as never, t.paper as never, { ltp: async () => 100 }, undefined, t.guard, t.exits, undefined, undefined, { ...ENV, AI_AUTO_EXIT_HOLD: 'BSE,NIFTY' });
    expect((await svc.execute(open(), t.ctx())).detail).toContain('hold list');
  });

  it('a held CONTRACT blocks only while it is an open position (2026-11-27: expired NIFTY09NOV2624300CE blocked every NIFTY open)', async () => {
    const env = { ...ENV, AI_AUTO_EXIT_HOLD: 'NIFTY09NOV2624300CE,MAZDOCK29DEC261760PE' };
    const closed = setup();
    const svc = new DeskActionsService(closed.cfg, parseSignalTraderConfig({}), closed.store as never, closed.market, { place: closed.place } as never, closed.paper as never, { ltp: async () => 100 }, undefined, closed.guard, closed.exits, undefined, undefined, env);
    expect((await svc.execute(open(), closed.ctx())).detail ?? '').not.toContain('hold list');
    // Still open → the open-position rule refuses it (one position per underlying).
    const held = setup({ busy: new Map([['NIFTY', 'open position NIFTY02DEC2626000PE (tracker k9)']]) });
    const svc2 = new DeskActionsService(held.cfg, parseSignalTraderConfig({}), held.store as never, held.market, { place: held.place } as never, held.paper as never, { ltp: async () => 100 }, undefined, held.guard, held.exits, undefined, undefined, env);
    expect((await svc2.execute(open(), held.ctx())).detail).toContain('already has open position');
  });

  it('refuses when the 1-lot loss is above the class ceiling (never shrunk)', async () => {
    const t = setup();
    // 26020 → 25800: 220 × 0.5 × 75 + 1 × 75 = 8325 > INDEX_OPT 5000.
    const r = await t.svc.execute(open({ stop: { underlying: 25800 } }), t.ctx());
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('₹8325');
    expect(r.detail).toContain('₹5000 class ceiling');
    expect(t.place).not.toHaveBeenCalled();
    expect([...t.rows.values()][0].status).toBe('REFUSED');
  });

  it('NOW live calls place with source manager and no paper fallback on REJECTED', async () => {
    const place = jest.fn(async () => ({ kind: 'REJECTED', orderRowId: 'ord-1', reason: 'insufficient margin' }));
    const t = setup({ place });
    const r = await t.svc.execute(open(), t.ctx());
    expect(place).toHaveBeenCalledTimes(1);
    const arg = (place.mock.calls[0] as unknown[])[0] as Record<string, any>;
    expect(arg).toMatchObject({ decisionId: 'dec-1', ownerUserId: OWNER, source: 'manager', underlying: 'NIFTY', channel: 'desk-manager' });
    expect(arg.onRejected).toBeUndefined();
    expect(arg.plan).toMatchObject({ tradingsymbol: 'NIFTY02DEC2626000CE', lots: 1, qty: 75, side: 'BUY' });
    // premium SL = 100 − (40 × 0.5 × 75 + 1 × 75) / 75 = 100 − 21 = 79.
    expect(arg.plan.sl).toBe(79);
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toContain('insufficient margin');
    expect(t.paper.open).not.toHaveBeenCalled();
    expect([...t.rows.values()][0].status).toBe('REFUSED');
  });

  it('NOW live PLACED → DONE, row FILLED with the stop waiting', async () => {
    const t = setup();
    const r = await t.svc.execute(open(), t.ctx());
    expect(r).toMatchObject({ status: 'DONE', ref: 'ord-1' });
    const row = [...t.rows.values()][0];
    expect(row).toMatchObject({ status: 'FILLED', orderRowId: 'ord-1' });
    expect((row.result as any).stop).toEqual({ underlying: 25980, state: 'WAITING' });
  });

  it('live refuses when funds are short (no mini swap)', async () => {
    const t = setup();
    const svc = new DeskActionsService(t.cfg, parseSignalTraderConfig({}), t.store as never, t.market, { place: t.place } as never, t.paper as never, { ltp: async () => 100 }, { available: async () => 100 }, t.guard, t.exits, undefined, undefined, ENV);
    const r = await svc.execute(open(), t.ctx());
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toMatch(/^funds:/);
    expect(t.place).not.toHaveBeenCalled();
  });

  it('NOW shadow opens paper with the DESK_MANAGER brand', async () => {
    const t = setup({ mode: 'shadow' });
    const r = await t.svc.execute(open(), t.ctx());
    expect(r).toMatchObject({ status: 'DONE', ref: 'trade-1' });
    expect(t.place).not.toHaveBeenCalled();
    expect(t.guard.check).not.toHaveBeenCalled();
    const arg = (t.paper.open.mock.calls[0] as unknown[])[0] as Record<string, any>;
    expect(arg.brand).toEqual({ strategy: 'DESK_MANAGER', source: 'desk-manager', tags: ['desk-manager', 'desk-decision:dec-1'], label: 'Desk manager' });
    expect(arg).toMatchObject({ underlying: 'NIFTY', kind: 'CE', strike: 26000, expiry: '2026-12-02' });
  });

  it('shadow refuses BUY_FUT', async () => {
    const t = setup({ mode: 'shadow' });
    expect((await t.svc.execute(open({ side: 'BUY_FUT' }), t.ctx())).detail).toContain('BUY_FUT refused');
  });
});

describe('pending entries', () => {
  const zone = () => open({ entry: { type: 'ZONE', low: 25990, high: 26005, validMin: 30 } });

  it('ZONE creates PENDING and the watch fires inside the zone', async () => {
    const t = setup({ spot: 26020 });
    const r = await t.svc.execute(zone(), t.ctx());
    expect(r.status).toBe('PENDING');
    expect([...t.rows.values()][0]).toMatchObject({ status: 'PENDING', validUntil: new Date(NOW.getTime() + 30 * 60_000) });
    expect(t.place).not.toHaveBeenCalled();

    await t.watch.pass(new Date(NOW.getTime() + 5_000)); // 26020: outside the zone
    expect(t.place).not.toHaveBeenCalled();

    t.market.prices.set('NSE:26000', 26000);
    await t.watch.pass(new Date(NOW.getTime() + 10_000));
    expect(t.place).toHaveBeenCalledTimes(1);
    expect([...t.rows.values()][0]).toMatchObject({ status: 'FILLED', orderRowId: 'ord-1' });
    expect(t.store.updateDecision).toHaveBeenCalledWith('dec-1', expect.objectContaining({ status: 'DONE', orderRowId: 'ord-1' }));
    // The fire re-ran the checks with this decision excluded.
    expect(t.store.entriesToday).toHaveBeenLastCalledWith(OWNER, expect.any(Date), 'dec-1', 'desk');
  });

  it('BREAKOUT expires at validUntil', async () => {
    const t = setup({ spot: 26020 });
    await t.svc.execute(open({ entry: { type: 'BREAKOUT', triggerAbove: 26100, validMin: 15 } }), t.ctx());
    await t.watch.pass(new Date(NOW.getTime() + 15 * 60_000));
    expect([...t.rows.values()][0].status).toBe('EXPIRED');
    expect(t.place).not.toHaveBeenCalled();
    expect(t.store.updateDecision).toHaveBeenCalledWith('dec-1', expect.objectContaining({ status: 'REFUSED' }));
  });

  it('BREAKOUT fires at the trigger, LIVE by default (owner 12-10)', async () => {
    const t = setup({ spot: 26020 });
    await t.svc.execute(open({ entry: { type: 'BREAKOUT', triggerAbove: 26030, validMin: 15 } }), t.ctx());
    t.market.prices.set('NSE:26000', 26035);
    await t.watch.pass(new Date(NOW.getTime() + 5_000));
    expect(t.place).toHaveBeenCalledTimes(1);
  });

  it('pending claim prevents double fire', async () => {
    const t = setup({ spot: 26000 });
    await t.svc.execute(zone(), t.ctx());
    const later = new Date(NOW.getTime() + 5_000);
    await Promise.all([t.watch.pass(later), t.watch.pass(later)]);
    expect(t.place).toHaveBeenCalledTimes(1);
  });

  it('a fire that fails a check at fire time is REFUSED', async () => {
    const t = setup({ spot: 26000 });
    await t.svc.execute(zone(), t.ctx());
    (t.market.minutesToClose as jest.Mock).mockReturnValue(10);
    await t.watch.pass(new Date(NOW.getTime() + 5_000));
    expect(t.place).not.toHaveBeenCalled();
    expect([...t.rows.values()][0].status).toBe('REFUSED');
  });

  it('2026-12-03 SENSEX: the REAL exit actions accept the initial stop the watch sends (was always NOT_IN_PACKET)', async () => {
    const t = setup();
    await t.svc.execute(open(), t.ctx());
    await t.watch.pass(new Date(NOW.getTime() + 5_000));
    const create = jest.fn(async (_a: unknown) => ({ id: 'v-real' }));
    const market = { underlyingRef: async () => ({ exchange: 'NSE', token: '26000', symbol: 'NIFTY' }), ltps: async () => new Map([['NSE:26000', 26020]]) };
    const real = new DeskExitActions({ sentinelVerdict: { create } } as never, {} as never, {} as never, market as never);
    const args = t.exits.tighten.mock.calls[0] as unknown as Parameters<DeskExitActions['tighten']>;
    expect(await real.tighten(...args)).toMatchObject({ status: 'RECORDED', ref: 'v-real' });
    expect((create.mock.calls[0][0] as any).data).toMatchObject({ trackerId: 'trk-1', exitTrigger: { instrument: 'UNDERLYING', op: 'BELOW', price: 25980 } });
  });

  it('arms the underlying stop once the tracker exists', async () => {
    const t = setup();
    await t.svc.execute(open(), t.ctx());
    await t.watch.pass(new Date(NOW.getTime() + 5_000));
    expect(t.exits.tighten).toHaveBeenCalledWith('trk-1', 25980, expect.stringContaining('initial stop'), expect.objectContaining({ decisionId: 'dec-1', runId: 'run-1' }));
    expect((([...t.rows.values()][0].result as any).stop)).toMatchObject({ state: 'ARMED', ref: 'v-1' });
    await t.watch.pass(new Date(NOW.getTime() + 10_000));
    expect(t.exits.tighten).toHaveBeenCalledTimes(1);
  });

  it('shadow arms the stop on the paper tracker', async () => {
    const t = setup({ mode: 'shadow' });
    await t.svc.execute(open(), t.ctx());
    await t.watch.pass(new Date(NOW.getTime() + 5_000));
    expect(t.exits.tighten).toHaveBeenCalledWith('paper:trade-1', 25980, expect.any(String), expect.any(Object));
  });
});

describe('other actions', () => {
  const why = { reason: 'r', evidence: ['x 1'] };

  it('EXIT / TIGHTEN delegate to the exit actions', async () => {
    const t = setup();
    await t.svc.execute({ action: 'EXIT', trackerId: 'trk-1', ...why } as ManagerDecision, t.ctx());
    await t.svc.execute({ action: 'TIGHTEN', trackerId: 'trk-1', underlyingStop: 26000, ...why } as ManagerDecision, t.ctx());
    expect(t.exits.exit).toHaveBeenCalledWith('trk-1', 'EXIT', 'r', expect.any(Object));
    expect(t.exits.tighten).toHaveBeenCalledWith('trk-1', 26000, 'r', expect.any(Object));
  });

  it('PAUSE / RESUME: live → guard, shadow → recorded only', async () => {
    const live = setup();
    expect(await live.svc.execute({ action: 'PAUSE_ENTRIES', scope: 'NIFTY', minutes: 30, ...why } as ManagerDecision, live.ctx())).toMatchObject({ status: 'DONE' });
    expect(live.guard.pause).toHaveBeenCalledWith(OWNER, 'NIFTY', 30, NOW);
    const shadow = setup({ mode: 'shadow' });
    expect(await shadow.svc.execute({ action: 'RESUME', ...why } as ManagerDecision, shadow.ctx())).toMatchObject({ status: 'RECORDED' });
    expect(shadow.guard.resume).not.toHaveBeenCalled();
  });

  it('WATCH / NO_ACTION are recorded', async () => {
    const t = setup();
    expect((await t.svc.execute({ action: 'NO_ACTION', ...why } as ManagerDecision, t.ctx())).status).toBe('RECORDED');
  });
});

describe('trade briefs (trade agent exit authority)', () => {
  const TEXT = 'Plan: hold for 26080 while 15m closes stay above 25980; book at 26140.';
  const brief = (trackerId = 'trk-1'): ManagerDecision => ({ action: 'BRIEF', trackerId, text: TEXT, reason: 'trade brief', evidence: [] });

  it('a DONE live OPEN writes a brief composed from the decision once its tracker exists (by OPEN)', async () => {
    const t = setup({ authority: true });
    const r = await t.svc.execute(open({ proposalRef: 'reading:42' }), t.ctx());
    expect(r.status).toBe('DONE');
    await t.watch.pass(new Date(NOW.getTime() + 5_000));
    expect(t.briefs.write).toHaveBeenCalledTimes(1);
    const [trackerId, userId, text, by] = t.briefs.write.mock.calls[0] as unknown as [string, string, string, string];
    expect([trackerId, userId, by]).toEqual(['trk-1', OWNER, 'OPEN']);
    for (const s of ['BUY_CE NIFTY', 'NIFTY02DEC2626000CE', 'NOW on NIFTY', 'Stop (underlying): 25980', 'Targets (underlying): 26080 / 26140', 'break and hold above 26000', 'ltp 26020; level 26000', 'Lead: reading:42', 'decision dec-1']) {
      expect(text).toContain(s);
    }
    expect(([...t.rows.values()][0].result as any).brief).toEqual({ state: 'WRITTEN' });
    // The stop is still armed; the next pass writes nothing again.
    expect(t.exits.tighten).toHaveBeenCalledTimes(1);
    await t.watch.pass(new Date(NOW.getTime() + 10_000));
    expect(t.briefs.write).toHaveBeenCalledTimes(1);
  });

  it('a brief write failure never blocks the stop', async () => {
    const t = setup({ authority: true });
    t.briefs.write.mockRejectedValueOnce(new Error('db down') as never);
    await t.svc.execute(open(), t.ctx());
    await t.watch.pass(new Date(NOW.getTime() + 5_000));
    const res = [...t.rows.values()][0].result as any;
    expect(res.stop.state).toBe('ARMED');
    expect(res.brief).toEqual(expect.objectContaining({ state: 'FAILED' }));
  });

  it('off (isLive false or ports absent) and shadow paper OPENs: no brief', async () => {
    for (const t of [setup({ authority: false }), setup(), setup({ mode: 'shadow', authority: true })]) {
      await t.svc.execute(open(), t.ctx());
      await t.watch.pass(new Date(NOW.getTime() + 5_000));
      expect(t.briefs.write).not.toHaveBeenCalled();
      expect(([...t.rows.values()][0].result as any).brief).toBeUndefined();
    }
  });

  it('the BRIEF action writes via TRADE_BRIEFS by MANAGER (live)', async () => {
    const t = setup({ authority: true });
    const r = await t.svc.execute(brief(), t.ctx());
    expect(r.status).toBe('DONE');
    expect(t.briefs.write).toHaveBeenCalledWith('trk-1', OWNER, TEXT, 'MANAGER');
  });

  it('the BRIEF action: authority off → REFUSED, desk shadow → RECORDED, nothing written', async () => {
    const off = setup({ authority: false });
    expect((await off.svc.execute(brief(), off.ctx())).status).toBe('REFUSED');
    const none = setup();
    expect((await none.svc.execute(brief(), none.ctx())).status).toBe('REFUSED');
    const shadow = setup({ mode: 'shadow', authority: true });
    expect((await shadow.svc.execute(brief(), shadow.ctx())).status).toBe('RECORDED');
    for (const t of [off, none, shadow]) expect(t.briefs.write).not.toHaveBeenCalled();
  });
});

describe('DeskActionsService OPEN on a news lead (news engine, plan Task 7)', () => {
  type Acts = 'context' | 'paper' | 'live';
  const lead = (acts: Acts, o: { ref?: string; underlying?: string; direction?: 'UP' | 'DOWN'; threadId?: string } = {}) => ({
    ref: o.ref ?? `news:v1:${o.underlying ?? 'NIFTY'}`,
    kind: 'news' as const,
    at: NOW.toISOString(),
    underlying: o.underlying ?? 'NIFTY',
    text: 'UP NIFTY 70%',
    detail: { threadId: o.threadId ?? 'th-1', viewId: 'v1', kind: 'rates', kindState: acts, acts, direction: o.direction ?? 'UP' },
  });
  const port = (acts: Acts) => ({ actsNow: jest.fn(async () => acts) });
  const withLeads = (t: ReturnType<typeof setup>, leads: ReturnType<typeof lead>[], decisionId = 'dec-1', now = NOW) => {
    const c = t.ctx(decisionId);
    return { ...c, now, packet: { ...c.packet, proposals: { status: 'present' as const, value: leads, source: 'test' } } };
  };
  const onLead = (over: Partial<OpenDecision> = {}) => open({ proposalRef: 'news:v1:NIFTY', ...over });

  it('kind context: the OPEN is refused, nothing placed, no paper trade, no entry row', async () => {
    const t = setup({ mode: 'live', news: port('context') });
    const r = await t.svc.execute(onLead(), withLeads(t, [lead('context')]));
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toMatch(/kind rates is context — never OPEN on news alone unless the kind is live/);
    expect(t.place).not.toHaveBeenCalled();
    expect(t.paper.open).not.toHaveBeenCalled();
    expect(t.store.insertPending).not.toHaveBeenCalled();
  });

  it('a news ref that is not in the packet is refused', async () => {
    const t = setup({ mode: 'live', news: port('live') });
    const r = await t.svc.execute(open({ proposalRef: 'news:made-up:NIFTY' }), withLeads(t, [lead('live')]));
    expect(r).toMatchObject({ status: 'REFUSED', detail: 'news lead news:made-up:NIFTY is not in this packet' });
    expect(t.place).not.toHaveBeenCalled();
  });

  it('kind paper: NEWS_LEAD paper ledger (never a live order, even with the desk live); own row mode; the decision ref is a trade', async () => {
    const t = setup({ mode: 'live', news: port('paper') });
    const r = await t.svc.execute(onLead(), withLeads(t, [lead('paper')]));
    expect(r).toMatchObject({ status: 'DONE', ref: 'trade-1', refKind: 'trade' });
    expect(r.detail).toMatch(/^news-lead paper \(rates, thread th-1\)/);
    expect(t.place).not.toHaveBeenCalled();
    const arg = (t.paper.open.mock.calls[0] as unknown[])[0] as Record<string, any>;
    expect(arg.brand).toEqual({ strategy: 'NEWS_LEAD', source: 'news-engine', tags: ['news-lead', 'thread:th-1'], label: 'News lead' });
    expect([...t.rows.values()][0]).toMatchObject({ mode: 'paper-news', status: 'FILLED', tradeId: 'trade-1' });
    expect(t.store.entriesToday).toHaveBeenCalledWith(OWNER, NOW, undefined, 'news-paper');
    expect(t.store.busyUnderlyings).toHaveBeenCalledWith(OWNER, NOW, undefined, 'news-paper');
  });

  it('M2: paper leads respect the desk kill / daily-loss stop (no new paper-news when the guard blocks)', async () => {
    const t = setup({ mode: 'shadow', news: port('paper'), guard: { blocked: true, reasons: ['daily loss ₹5000 ≥ ₹5000'] } });
    const r = await t.svc.execute(onLead(), withLeads(t, [lead('paper')]));
    expect(r).toEqual({ status: 'REFUSED', detail: 'desk guard: daily loss ₹5000 ≥ ₹5000' });
    expect(t.paper.open).not.toHaveBeenCalled();
  });

  it('C1: a paper NIFTY lead open → a live NIFTY OPEN 20 min later is allowed (paper leads never count against the live caps)', async () => {
    const t = setup({ mode: 'live', scoped: true, news: port('paper') });
    expect((await t.svc.execute(onLead(), withLeads(t, [lead('paper')], 'dec-1'))).status).toBe('DONE');
    const later = new Date(NOW.getTime() + 20 * 60_000);
    const r = await t.svc.execute(open(), { ...t.ctx('dec-2'), now: later });
    expect(r.status).toBe('DONE');
    expect(t.place).toHaveBeenCalledTimes(1);
    expect(t.store.entriesToday).toHaveBeenLastCalledWith(OWNER, later, undefined, 'desk');
  });

  it('C1: paper leads have their own cap (NEWS_LEAD_MAX_ENTRIES) and their own one-per-underlying', async () => {
    const t = setup({ mode: 'live', scoped: true, news: port('paper') });
    expect((await t.svc.execute(onLead(), withLeads(t, [lead('paper')], 'dec-1'))).status).toBe('DONE');
    const again = await t.svc.execute(onLead(), withLeads(t, [lead('paper')], 'dec-2'));
    expect(again).toMatchObject({ status: 'REFUSED', detail: expect.stringContaining('NIFTY already has') });

    const capped = setup({ mode: 'live', scoped: true, news: port('paper'), env: { NEWS_LEAD_MAX_ENTRIES: '1' } });
    await capped.svc.execute(onLead(), withLeads(capped, [lead('paper')], 'dec-1'));
    const bn = lead('paper', { underlying: 'BANKNIFTY', ref: 'news:v1:BANKNIFTY' });
    const r = await capped.svc.execute(open({ underlying: 'BANKNIFTY', proposalRef: 'news:v1:BANKNIFTY' }), withLeads(capped, [bn], 'dec-2'));
    expect(r).toEqual({ status: 'REFUSED', detail: '1 paper news-lead entries today ≥ NEWS_LEAD_MAX_ENTRIES 1' });
    // The default cap is 3.
    const d = setup({ mode: 'live', news: port('paper'), entries: 3 });
    expect((await d.svc.execute(onLead(), withLeads(d, [lead('paper')]))).detail).toBe('3 paper news-lead entries today ≥ NEWS_LEAD_MAX_ENTRIES 3');
  });

  it('kind paper, ZONE entry: the pending fire also takes the paper path (lead carried on the decision)', async () => {
    const t = setup({ mode: 'live', spot: 26020, news: port('paper') });
    const r = await t.svc.execute(onLead({ entry: { type: 'ZONE', low: 25990, high: 26005, validMin: 30 } }), withLeads(t, [lead('paper')]));
    expect(r.status).toBe('PENDING');
    t.market.prices.set('NSE:26000', 26000);
    await t.watch.pass(new Date(NOW.getTime() + 10_000));
    expect(t.place).not.toHaveBeenCalled();
    expect(((t.paper.open.mock.calls[0] as unknown[])[0] as Record<string, any>).brand.strategy).toBe('NEWS_LEAD');
    expect(t.store.updateDecision).toHaveBeenCalledWith('dec-1', expect.objectContaining({ tradeId: 'trade-1' }));
  });

  it('kind live: the normal live path with every check', async () => {
    const t = setup({ mode: 'live', news: port('live') });
    const r = await t.svc.execute(onLead(), withLeads(t, [lead('live')]));
    expect(r.status).toBe('DONE');
    expect(t.place).toHaveBeenCalledTimes(1);
    expect(t.guard.check).toHaveBeenCalled();
    expect(t.paper.open).not.toHaveBeenCalled();
  });

  it('I1: underlying or side not the lead\'s → not a news-lead OPEN: the news ref is ignored and the desk mode routes it', async () => {
    const t = setup({ mode: 'live', news: port('context') });
    // A DOWN lead cited by a BUY_CE: ignored (even a context lead), the OPEN goes the desk's live path.
    const r = await t.svc.execute(onLead(), withLeads(t, [lead('context', { direction: 'DOWN' })]));
    expect(r.status).toBe('DONE');
    expect(t.place).toHaveBeenCalledTimes(1);
    expect(t.paper.open).not.toHaveBeenCalled();
    // A paper BANKNIFTY lead cited by a NIFTY OPEN: not a paper news OPEN either.
    const u = setup({ mode: 'live', news: port('paper') });
    const r2 = await u.svc.execute(open({ proposalRef: 'news:v1:BANKNIFTY' }), withLeads(u, [lead('paper', { underlying: 'BANKNIFTY', ref: 'news:v1:BANKNIFTY' })]));
    expect(r2.status).toBe('DONE');
    expect(u.place).toHaveBeenCalledTimes(1);
    expect(u.paper.open).not.toHaveBeenCalled();
  });

  it('I3: the kind state is re-read at act time — a live lead whose kind is no longer live is refused', async () => {
    const t = setup({ mode: 'live', news: port('paper') });
    const r = await t.svc.execute(onLead(), withLeads(t, [lead('live')]));
    expect(r).toEqual({ status: 'REFUSED', detail: 'news lead news:v1:NIFTY: kind rates is no longer live (now paper)' });
    expect(t.place).not.toHaveBeenCalled();
    const none = setup({ mode: 'live' });
    expect((await none.svc.execute(onLead(), withLeads(none, [lead('live')]))).detail).toMatch(/news engine is not wired/);
  });

  it('I3: … and again at fire time (ZONE live lead, kind demoted before the fire → REFUSED, nothing placed)', async () => {
    const news = port('live');
    const t = setup({ mode: 'live', spot: 26020, news });
    expect((await t.svc.execute(onLead({ entry: { type: 'ZONE', low: 25990, high: 26005, validMin: 30 } }), withLeads(t, [lead('live')]))).status).toBe('PENDING');
    news.actsNow.mockResolvedValue('context');
    t.market.prices.set('NSE:26000', 26000);
    await t.watch.pass(new Date(NOW.getTime() + 10_000));
    expect(t.place).not.toHaveBeenCalled();
    expect([...t.rows.values()][0].status).toBe('REFUSED');
    expect(([...t.rows.values()][0].result as { detail: string }).detail).toMatch(/no longer live \(now context\)/);
  });

  it('news engine Task 6 C1: a live news-lead OPEN is tagged news-lead-live + thread:<id> on the persisted decision (the grader reads it)', async () => {
    const t = setup({ mode: 'live', news: port('live') });
    const r = await t.svc.execute(onLead(), withLeads(t, [lead('live')]));
    expect(r.status).toBe('DONE');
    expect(t.place).toHaveBeenCalled();
    expect(([...t.rows.values()][0].decision as Record<string, unknown>).tags).toEqual(['news-lead-live', 'thread:th-1']);
    // a non-news live OPEN carries no tags
    const plain = setup({ mode: 'live', news: port('live') });
    await plain.svc.execute(open(), withLeads(plain, []));
    expect([...plain.rows.values()][0].decision).not.toHaveProperty('tags');
  });

  it('I4: a live OPEN citing a news thread whose kind is not live is flagged on the decision (never blocked); a live kind is not', async () => {
    const t = setup({ mode: 'live', news: port('live') });
    const r = await t.svc.execute(open({ evidence: ['ltp 26020', 'RBI thread th-1 says hike'] }), withLeads(t, [lead('context')]));
    expect(r.status).toBe('DONE');
    expect(([...t.rows.values()][0].decision as Record<string, unknown>).newsCitedNotLive).toEqual(['th-1']);
    const l = setup({ mode: 'live', news: port('live') });
    await l.svc.execute(open({ evidence: ['ltp 26020', 'thread th-1'] }), withLeads(l, [lead('live')]));
    expect([...l.rows.values()][0].decision).not.toHaveProperty('newsCitedNotLive');
  });

  it('round 2: fire fails closed — a paper-news row without a valid lead, or a malformed lead, is REFUSED (never fired on the desk mode)', async () => {
    for (const newsLead of [undefined, { threadId: 'th-1', acts: 'live' }, { threadId: 7, viewId: 'v1', acts: 'paper' }]) {
      const t = setup({ mode: 'live', news: port('live') });
      const decision = { ...open(), runId: 'run-1', ...(newsLead === undefined ? {} : { newsLead }) };
      const mode = newsLead === undefined ? 'paper-news' : 'live';
      await t.store.insertPending({ decisionId: 'dec-9', userId: OWNER, underlying: 'NIFTY', mode, decision, validUntil: NOW, status: 'FILLED' } as never);
      const row = [...t.rows.values()][0];
      const r = await t.svc.fire(row, NOW);
      expect(r.status).toBe('REFUSED');
      expect(r.detail).toMatch(/news lead/);
      expect(t.place).not.toHaveBeenCalled();
      expect(t.paper.open).not.toHaveBeenCalled();
      expect([...t.rows.values()][0].status).toBe('REFUSED');
    }
  });

  it('round 2: I4 also scans proposalRef (an ignored context news ref on a live OPEN is flagged)', async () => {
    const t = setup({ mode: 'live', news: port('context') });
    const r = await t.svc.execute(onLead(), withLeads(t, [lead('context', { direction: 'DOWN' })]));
    expect(r.status).toBe('DONE');
    expect(([...t.rows.values()][0].decision as Record<string, unknown>).newsCitedNotLive).toEqual(['th-1']);
  });

  it('a non-news proposalRef is untouched (today\'s path)', async () => {
    const t = setup({ mode: 'live' });
    expect((await t.svc.execute(open({ proposalRef: 'reading:m1' }), t.ctx())).status).toBe('DONE');
    expect(t.place).toHaveBeenCalledTimes(1);
    expect(t.store.entriesToday).toHaveBeenCalledWith(OWNER, NOW, undefined, 'desk');
  });
});

describe('DISPATCH_PLAN and plan-owned trades (M1 Task 15)', () => {
  const why = { reason: 'r', evidence: ['x 1'] };
  const DISPATCH = {
    action: 'DISPATCH_PLAN',
    underlying: 'NIFTY',
    direction: 'LONG',
    setup: 'RANGE',
    entry: { low: 25950, high: 25980 },
    stop: { underlying: 25900 },
    targets: { underlying: [26080, 26140] },
    waitFor: null,
    standAsideIf: null,
    maxReentries: 2,
    validMin: 120,
    note: 'range low retest',
    ...why,
  } as unknown as ManagerDecision;
  const port = (o: { enabled?: boolean; owns?: boolean | Error } = {}) => ({
    enabled: jest.fn(() => o.enabled ?? true),
    block: jest.fn(),
    dispatch: jest.fn(async (): Promise<{ status: 'DONE' | 'REFUSED' | 'FAILED'; detail: string; planId?: string }> => ({ status: 'DONE', detail: 'plan set', planId: 'plan-1' })),
    ownsTracker: jest.fn(async () => {
      if (o.owns instanceof Error) throw o.owns;
      return o.owns ?? false;
    }),
  });

  it('DISPATCH_PLAN with an enabled port: dispatch called with the owner id; result DONE, ref plan-1', async () => {
    const p = port();
    const t = setup({ planDesk: p });
    const r = await t.svc.execute(DISPATCH, t.ctx('dec-9'));
    expect(r).toEqual({ status: 'DONE', detail: 'plan set', ref: 'plan-1' });
    expect(p.dispatch).toHaveBeenCalledTimes(1);
    const [input, c] = p.dispatch.mock.calls[0] as unknown as [Record<string, unknown>, Record<string, unknown>];
    expect(c).toEqual({ userId: OWNER, runId: 'run-1', decisionId: 'dec-9', now: NOW });
    expect(input).toMatchObject({ underlying: 'NIFTY', direction: 'LONG', setup: 'RANGE', reason: 'r', note: 'range low retest', maxReentries: 2 });
    expect(input).not.toHaveProperty('action');
    expect(input).not.toHaveProperty('evidence');
  });

  it('DISPATCH_PLAN: port absent: REFUSED plans not wired', async () => {
    const t = setup();
    expect(await t.svc.execute(DISPATCH, t.ctx())).toEqual({ status: 'REFUSED', detail: 'plans not wired' });
  });

  it('DISPATCH_PLAN: port disabled: REFUSED plans not wired, no dispatch', async () => {
    const p = port({ enabled: false });
    const t = setup({ planDesk: p });
    expect(await t.svc.execute(DISPATCH, t.ctx())).toEqual({ status: 'REFUSED', detail: 'plans not wired' });
    expect(p.dispatch).not.toHaveBeenCalled();
  });

  it('DISPATCH_PLAN: desk mode off: REFUSED, no dispatch', async () => {
    const p = port();
    const t = setup({ mode: 'off', planDesk: p });
    expect(await t.svc.execute(DISPATCH, t.ctx())).toMatchObject({ status: 'REFUSED', detail: 'mode off' });
    expect(p.dispatch).not.toHaveBeenCalled();
  });

  it('DISPATCH_PLAN: a REFUSED dispatch maps through; no planId means no ref', async () => {
    const p = port();
    p.dispatch.mockResolvedValueOnce({ status: 'REFUSED', detail: 'max live plans 8' });
    const t = setup({ planDesk: p });
    expect(await t.svc.execute(DISPATCH, t.ctx())).toEqual({ status: 'REFUSED', detail: 'max live plans 8' });
  });

  it('TIGHTEN on a tracker owned by a plan: REFUSED PLAN_OWNS and exits.tighten not called', async () => {
    const p = port({ owns: true });
    const t = setup({ planDesk: p });
    const r = await t.svc.execute({ action: 'TIGHTEN', trackerId: 'trk-1', underlyingStop: 26000, ...why } as ManagerDecision, t.ctx());
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toMatch(/^PLAN_OWNS: plan .+ owns this trade$/);
    expect(p.ownsTracker).toHaveBeenCalledWith('trk-1');
    expect(t.exits.tighten).not.toHaveBeenCalled();
  });

  it('EXIT / BOOK on a plan-owned tracker: REFUSED PLAN_OWNS, exits.exit not called', async () => {
    const p = port({ owns: true });
    const t = setup({ planDesk: p });
    for (const action of ['EXIT', 'BOOK'] as const) {
      const r = await t.svc.execute({ action, trackerId: 'trk-1', ...why } as ManagerDecision, t.ctx());
      expect(r.status).toBe('REFUSED');
      expect(r.detail).toMatch(/^PLAN_OWNS: /);
    }
    expect(t.exits.exit).not.toHaveBeenCalled();
  });

  it('BRIEF on a plan-owned tracker: REFUSED PLAN_OWNS like TIGHTEN, no brief written; not owned → unchanged path', async () => {
    const owned = setup({ authority: true, planDesk: port({ owns: true }) });
    const brief: ManagerDecision = { action: 'BRIEF', trackerId: 'trk-1', text: 'Plan: hold for 26080 while 15m closes stay above 25980.', reason: 'trade brief', evidence: [] };
    const r = await owned.svc.execute(brief, owned.ctx());
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toMatch(/^PLAN_OWNS: plan .+ owns this trade$/);
    expect(owned.briefs.write).not.toHaveBeenCalled();
    const free = setup({ authority: true, planDesk: port({ owns: false }) });
    expect((await free.svc.execute(brief, free.ctx())).status).toBe('DONE');
    expect(free.briefs.write).toHaveBeenCalledTimes(1);
  });

  it('TIGHTEN when ownsTracker false: unchanged path', async () => {
    const p = port({ owns: false });
    const t = setup({ planDesk: p });
    const r = await t.svc.execute({ action: 'TIGHTEN', trackerId: 'trk-1', underlyingStop: 26000, ...why } as ManagerDecision, t.ctx());
    expect(r).toEqual({ status: 'RECORDED', detail: 'trigger armed', ref: 'v-1' });
    expect(t.exits.tighten).toHaveBeenCalledWith('trk-1', 26000, 'r', expect.any(Object));
  });

  it('ownership read throws: protective path stays legacy (EXIT goes through)', async () => {
    const p = port({ owns: new Error('db down') });
    const t = setup({ planDesk: p });
    expect(await t.svc.execute({ action: 'EXIT', trackerId: 'trk-1', ...why } as ManagerDecision, t.ctx())).toMatchObject({ status: 'DONE' });
    expect(t.exits.exit).toHaveBeenCalledTimes(1);
  });

  it('enabled() throws: protective EXIT fails open and still calls exits.exit', async () => {
    const p = { ...port({ owns: true }), enabled: jest.fn((): boolean => { throw new Error('flag read failed'); }) };
    const t = setup({ planDesk: p });
    expect(await t.svc.execute({ action: 'EXIT', trackerId: 'trk-1', ...why } as ManagerDecision, t.ctx())).toMatchObject({ status: 'DONE' });
    expect(t.exits.exit).toHaveBeenCalledTimes(1);
    expect(p.ownsTracker).not.toHaveBeenCalled();
  });

  it('port disabled: ownership is never read (no I/O) and EXIT is unchanged', async () => {
    const p = port({ enabled: false, owns: true });
    const t = setup({ planDesk: p });
    expect(await t.svc.execute({ action: 'EXIT', trackerId: 'trk-1', ...why } as ManagerDecision, t.ctx())).toMatchObject({ status: 'DONE' });
    expect(p.ownsTracker).not.toHaveBeenCalled();
  });
});

describe('signals only (owner 2026-12-24)', () => {
  const packet = (action: string) => ({ proposals: { status: 'present', source: 't', value: [{ ref: 'engine:1', kind: 'engine', at: '', underlying: 'NIFTY', text: '', detail: { action } }] } });
  const go = async (env: Record<string, string>, proposalRef: string | null, action = 'ENTER_CE') => {
    const t = setup({ spot: 26020, env });
    const r = await t.svc.execute(open({ proposalRef } as never), { ...t.ctx(), packet: packet(action) } as never);
    return { r, sent: t.place.mock.calls.length + t.rows.size };
  };
  it('on: an OPEN with no signal, or whose signal says no, is refused before anything is sent or stored', async () => {
    for (const [ref, action] of [[null, 'ENTER_CE'], ['engine:1', 'NO_TRADE'], ['engine:1', 'ENTER_PE']] as const) {
      const { r, sent } = await go({ DESK_SIGNALS_ONLY: 'on' }, ref, action);
      expect(r).toMatchObject({ status: 'REFUSED', detail: expect.stringMatching(/^signals only/) });
      expect(sent).toBe(0);
    }
  });
  it('on with a matching signal, or off: goes on as before', async () => {
    const off = await go({}, null);
    const on = await go({ DESK_SIGNALS_ONLY: 'on' }, 'engine:1');
    expect(off.r.status).not.toBe('REFUSED');
    expect(on.r.status).toBe(off.r.status);
    expect(on.sent).toBe(off.sent);
  });
});

describe('12-10 replay rules: breakouts on paper only with DESK_BREAKOUT_PAPER=on, volume + OI flow gate', () => {
  const P = { DESK_BREAKOUT_PAPER: 'on' };
  const brk = () => open({ entry: { type: 'BREAKOUT', triggerAbove: 26030, validMin: 15 } });
  const fire = async (t: ReturnType<typeof setup>) => {
    t.market.prices.set('NSE:26000', 26035);
    await t.watch.pass(new Date(NOW.getTime() + 5_000));
  };

  it('DESK_BREAKOUT_PAPER=on: a live-desk BREAKOUT waits in the paper bucket and fires a PAPER trade, never a live order', async () => {
    const t = setup({ spot: 26020, env: P });
    const r = await t.svc.execute(brk(), t.ctx());
    expect(r.status).toBe('PENDING');
    expect(r.detail).toMatch(/breakout entries run on paper/);
    expect([...t.rows.values()][0].mode).toBe('paper-desk');
    await fire(t);
    expect(t.place).not.toHaveBeenCalled();
    expect(t.paper.open).toHaveBeenCalledTimes(1);
    const arg = (t.paper.open.mock.calls[0] as any[])[0];
    expect(arg.brand.tags).toContain('desk-breakout-paper');
    expect(arg.brand.label).toBe('Desk manager (breakout, paper)');
    expect([...t.rows.values()][0]).toMatchObject({ status: 'FILLED', tradeId: 'trade-1' });
  });

  it('DESK_ENTRIES_PAPER=on: a NOW and a ZONE entry are PAPER trades too, never a live order', async () => {
    for (const entry of [{ type: 'NOW', validMin: 15 }, { type: 'ZONE', low: 26000, high: 26040, validMin: 15 }]) {
      const t = setup({ spot: 26020, env: { DESK_ENTRIES_PAPER: 'on' } });
      await t.svc.execute(open({ entry } as never), t.ctx());
      if (entry.type === 'ZONE') await fire(t);
      expect(t.place).not.toHaveBeenCalled();
      expect(t.paper.open).toHaveBeenCalledTimes(1);
      expect([...t.rows.values()][0]).toMatchObject({ mode: 'paper-desk', status: 'FILLED' });
    }
  });

  it('a paper breakout uses no live slot: with the live cap full of paper breakouts a live ZONE entry still goes', async () => {
    const t = setup({ spot: 26020, scoped: true, env: P });
    // Paper breakouts up to the cap (the paper bucket's own one-per-underlying refuses the later NIFTY ones).
    for (let i = 1; i <= t.cfg.maxEntries; i++) await t.svc.execute(brk(), t.ctx(`b${i}`));
    expect(await t.store.entriesToday(OWNER, NOW, undefined, 'desk-paper')).toBe(1);
    expect(await t.store.entriesToday(OWNER, NOW, undefined, 'desk')).toBe(0);
    const busyNifty = await t.svc.execute(open(), t.ctx('live-1'));
    expect(busyNifty.status).toBe('DONE');
    expect(t.place).toHaveBeenCalledTimes(1);
  });

  it('a ZONE / NOW entry stays live', async () => {
    const t = setup();
    const r = await t.svc.execute(open(), t.ctx());
    expect(r.status).toBe('DONE');
    expect(t.place).toHaveBeenCalledTimes(1);
    expect([...t.rows.values()][0].mode).toBe('live');
  });

  it('shadow desk: unchanged (paper as always, no paper-desk bucket)', async () => {
    const t = setup({ mode: 'shadow', spot: 26020, env: P });
    await t.svc.execute(brk(), t.ctx());
    expect([...t.rows.values()][0].mode).toBe('shadow');
  });

  it('flow against (volume under average) → live OPEN refused with the numbers, nothing sent', async () => {
    const flow = { flowRead: jest.fn(async () => ({ volRatio: 0.4, volLine: 'NFO:58875', oi: null })) };
    const t = setup({ flow });
    const r = await t.svc.execute(open(), t.ctx());
    expect(r.status).toBe('REFUSED');
    expect(r.detail).toMatch(/flow gate: volume below average — last 15m volume 0.40×/);
    expect(t.place).not.toHaveBeenCalled();
    expect(flow.flowRead).toHaveBeenCalledWith('NIFTY', NOW);
  });

  it('flow fine, flow unreadable, or DESK_FLOW_GATE=off → the live OPEN is sent', async () => {
    const ok = setup({ flow: { flowRead: jest.fn(async () => ({ volRatio: 1.3, oi: null })) } });
    expect((await ok.svc.execute(open(), ok.ctx())).status).toBe('DONE');
    const broken = setup({ flow: { flowRead: jest.fn(async () => { throw new Error('db down'); }) } });
    expect((await broken.svc.execute(open(), broken.ctx())).status).toBe('DONE');
    const off = setup({ flow: { flowRead: jest.fn(async () => ({ volRatio: 0.1, oi: null })) }, env: { DESK_FLOW_GATE: 'off' } });
    expect((await off.svc.execute(open(), off.ctx())).status).toBe('DONE');
  });

  it('a live breakout (default) IS flow-gated; a paper one is not', async () => {
    const gated = setup({ spot: 26020, flow: { flowRead: jest.fn(async () => ({ volRatio: 0.1, oi: null })) } });
    await gated.svc.execute(brk(), gated.ctx());
    await fire(gated);
    expect(gated.place).not.toHaveBeenCalled();
    expect([...gated.rows.values()][0].status).toBe('REFUSED');
    const flow = { flowRead: jest.fn(async () => ({ volRatio: 0.1, oi: null })) };
    const t = setup({ spot: 26020, flow, env: P });
    await t.svc.execute(brk(), t.ctx());
    await fire(t);
    expect(t.paper.open).toHaveBeenCalledTimes(1);
    expect(flow.flowRead).not.toHaveBeenCalled();
  });
});
