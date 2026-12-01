import { Test } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { RiskManagerService } from './risk-manager.service';
import { SettingsService } from '../../settings/services/settings.service';
import { TradeRepository } from '../repositories/trade.repository';
import { PaperTradeService } from './paper-trade.service';

describe('RiskManagerService.getDailyRiskStatus', () => {
  it('reports capitalDeployed as the summed entry value of open trades', async () => {
    // Regression: capitalDeployed was read from an in-memory counter that
    // only advanced as a side effect of a matching market tick — so it sat
    // at ₹0 even with open positions. It must be derived from the open
    // trades the method already fetches (consistent with positionsUsed).
    const openTrades = [
      { entryPrice: 1000, quantity: 10 }, // ₹10,000
      { entryPrice: 250.5, quantity: 4 }, // ₹1,002
    ];
    const mod = await Test.createTestingModule({
      providers: [
        RiskManagerService,
        {
          provide: SettingsService,
          useValue: {
            getSettings: jest.fn().mockResolvedValue({
              maxDailyLoss: 5000,
              maxConcurrentPositions: 10,
              maxCapitalPerTrade: 200000,
            }),
          },
        },
        {
          provide: TradeRepository,
          useValue: {
            getDailyPnL: jest.fn().mockResolvedValue(0),
            getOpenTrades: jest.fn().mockResolvedValue(openTrades),
          },
        },
        {
          provide: PaperTradeService,
          useValue: { getVirtualBalance: jest.fn().mockReturnValue(2_000_000) },
        },
      ],
    }).compile();
    const svc = mod.get(RiskManagerService);

    const status = await svc.getDailyRiskStatus();

    expect(status.capitalDeployed).toBe(1000 * 10 + 250.5 * 4);
  });
});

describe('RiskManagerService — trade-rejection logging', () => {
  /**
   * Every rejection branch must emit one consistent, greppable
   * `[trade-rejected]` line via formatTradeRejection so the operator can
   * always answer "why was this not traded?" from the console.
   */
  const baseRequest = {
    symbol: 'TCS-EQ',
    token: '11536',
    exchange: 'NSE',
    side: 'BUY' as any,
    orderType: 'MARKET' as any,
    quantity: 10,
    positionType: 'INTRADAY' as any,
    price: 4000,
  };

  function buildModule(opts: {
    settings: any;
    openTrades?: any[];
    dailyPnl?: number;
    virtualBalance?: number;
  }) {
    return Test.createTestingModule({
      providers: [
        RiskManagerService,
        {
          provide: SettingsService,
          useValue: {
            getSettings: jest.fn().mockResolvedValue(opts.settings),
          },
        },
        {
          provide: TradeRepository,
          useValue: {
            getDailyPnL: jest.fn().mockResolvedValue(opts.dailyPnl ?? 0),
            getOpenTrades: jest.fn().mockResolvedValue(opts.openTrades ?? []),
          },
        },
        {
          provide: PaperTradeService,
          useValue: {
            getVirtualBalance: jest
              .fn()
              .mockReturnValue(opts.virtualBalance ?? 2_000_000),
          },
        },
      ],
    }).compile();
  }

  it('emits a [trade-rejected] line when the kill switch is active', async () => {
    const mod = await buildModule({
      settings: {
        maxDailyLoss: 5000,
        maxConcurrentPositions: 10,
        maxCapitalPerTrade: 200000,
        paperTrading: true,
        tradingHoursOnly: false,
      },
    });
    const svc = mod.get(RiskManagerService);
    svc.activateKillSwitch('test halt');
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    const result = await svc.validateTrade(baseRequest);

    expect(result.allowed).toBe(false);
    const line = warn.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith('[trade-rejected]'));
    expect(line).toBeDefined();
    expect(line).toContain('TCS-EQ');
    expect(line).toContain('stage=execution');
    expect(line).toContain('side=BUY');
    expect(line).toMatch(/reason="Kill switch active/);
    warn.mockRestore();
  });

  it('emits a [trade-rejected] line when the daily-loss breaker trips', async () => {
    const mod = await buildModule({
      settings: {
        maxDailyLoss: 5000,
        maxConcurrentPositions: 10,
        maxCapitalPerTrade: 200000,
        paperTrading: true,
        tradingHoursOnly: false,
      },
      dailyPnl: -6000,
    });
    const svc = mod.get(RiskManagerService);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    const result = await svc.validateTrade(baseRequest);

    expect(result.allowed).toBe(false);
    const line = warn.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith('[trade-rejected]'));
    expect(line).toBeDefined();
    expect(line).toContain('stage=execution');
    expect(line).toMatch(/reason="Max daily loss/);
    warn.mockRestore();
  });

  describe('isolated paper pool (Telegram paper track)', () => {
    const settings = { maxDailyLoss: 5000, maxConcurrentPositions: 2, maxCapitalPerTrade: 200000, paperTrading: true, tradingHoursOnly: false };
    const scanner = { entryPrice: 1, quantity: 1, isPaperTrade: true, strategy: 'anand-sniper-v25-combined' };
    const tg = { entryPrice: 1, quantity: 1, isPaperTrade: true, strategy: 'TELEGRAM_SIGNAL_NO_FUNDS' };
    const tgPaper = { ...baseRequest, isPaper: true, strategy: 'TELEGRAM_SIGNAL_NO_FUNDS' };

    it('a Telegram paper trade counts only its own open paper trades', async () => {
      const mod = await buildModule({ settings, openTrades: [scanner, scanner, tg] });
      const svc = mod.get(RiskManagerService);
      expect((await svc.validateTrade(tgPaper as any)).allowed).toBe(true);
    });

    it('its own pool is still capped by maxConcurrentPositions', async () => {
      const mod = await buildModule({ settings, openTrades: [scanner, tg, tg] });
      const svc = mod.get(RiskManagerService);
      expect((await svc.validateTrade(tgPaper as any)).reason).toMatch(/Max concurrent positions reached: 2\/2/);
    });

    it('carried (swing) paper trades have their own slots: two held swing picks do not block an intraday call', async () => {
      const swing = { ...tg, positionType: 'DELIVERY' };
      const mod = await buildModule({ settings, openTrades: [swing, swing] });
      const svc = mod.get(RiskManagerService);
      expect((await svc.validateTrade({ ...tgPaper, positionType: 'INTRADAY' } as any)).allowed).toBe(true);
      expect((await svc.validateTrade({ ...tgPaper, positionType: 'DELIVERY' } as any)).reason).toMatch(/Max concurrent positions reached: 2\/2/);
    });

    it('a learning-mode paper trade (tagged learn) skips the account caps; untagged or live never does', async () => {
      const mod = await buildModule({ settings, openTrades: [tg, tg, tg] });
      const svc = mod.get(RiskManagerService);
      expect((await svc.validateTrade({ ...tgPaper, entryTags: ['learn'] } as any)).allowed).toBe(true);
      expect((await svc.validateTrade(tgPaper as any)).allowed).toBe(false);
      // A live order is never a learning one: it meets the caps (counted on LIVE open trades, 2026-11-04).
      const live = { entryPrice: 1, quantity: 1, isPaperTrade: false, strategy: 'TELEGRAM_SIGNAL' };
      const liveMod = await buildModule({ settings, openTrades: [live, live] });
      expect((await liveMod.get(RiskManagerService).validateTrade({ ...tgPaper, isPaper: false, entryTags: ['learn'] } as any)).allowed).toBe(false);
    });

    it('2026-11-04: a LIVE order counts only live open trades — 10 stale paper trades no longer block it', async () => {
      const ten = { maxDailyLoss: 5000, maxConcurrentPositions: 10, maxCapitalPerTrade: 200000, paperTrading: true, tradingHoursOnly: false };
      const stale = [...Array.from({ length: 9 }, () => scanner), { entryPrice: 1, quantity: 1, isPaperTrade: true, strategy: null }];
      const liveGold = { ...baseRequest, symbol: 'GOLD27NOV26150000CE', exchange: 'MCX', isPaper: false, strategy: 'TELEGRAM_SIGNAL', quantity: 1, price: 569 };
      const mod = await buildModule({ settings: ten, openTrades: stale });
      expect(await mod.get(RiskManagerService).validateTrade(liveGold as any)).toEqual({ allowed: true });

      // Ten LIVE open trades still block it.
      const live = { entryPrice: 1, quantity: 1, isPaperTrade: false, strategy: 'TELEGRAM_SIGNAL' };
      const full = await buildModule({ settings: ten, openTrades: Array.from({ length: 10 }, () => live) });
      expect((await full.get(RiskManagerService).validateTrade(liveGold as any)).reason).toMatch(/Max concurrent positions reached: 10\/10/);

      // A paper order (no pool) still counts every open trade, as before.
      const paperOrder = { ...liveGold, isPaper: true, strategy: undefined };
      expect((await mod.get(RiskManagerService).validateTrade(paperOrder as any)).reason).toMatch(/Max concurrent positions reached: 10\/10/);
    });

    it('2026-11-19: a LIVE order\'s daily loss counts only live closed trades — a paper loss no longer blocks it', async () => {
      const mod = await buildModule({ settings, dailyPnl: -19166 });
      const repo = mod.get(TradeRepository) as unknown as { getDailyPnL: jest.Mock };
      repo.getDailyPnL.mockImplementation(async (_d: Date, o?: { isPaperTrade?: boolean }) => (o?.isPaperTrade === false ? 0 : -19166));
      const svc = mod.get(RiskManagerService);
      const liveGold = { ...baseRequest, symbol: 'GOLD27NOV26120000PE', exchange: 'MCX', isPaper: false, strategy: 'TELEGRAM_SIGNAL', quantity: 1, price: 280 };
      expect(await svc.validateTrade(liveGold as any)).toEqual({ allowed: true });
      // A real loss over the limit still blocks it.
      repo.getDailyPnL.mockImplementation(async () => -6000);
      expect((await svc.validateTrade(liveGold as any)).reason).toMatch(/Max daily loss limit reached: loss=6000/);
      // A paper order is not subject to the daily loss limit at all (owner 2026-12-01): it risks no money.
      repo.getDailyPnL.mockImplementation(async (_d: Date, o?: { isPaperTrade?: boolean }) => (o?.isPaperTrade === false ? 0 : -19166));
      expect(await svc.validateTrade({ ...liveGold, isPaper: true, strategy: undefined } as any)).toEqual({ allowed: true });
    });

    it('RISK_LIVE_POSITIONS_LIVE_ONLY=false rolls back to counting every open trade for a live order', async () => {
      const ten = { maxDailyLoss: 5000, maxConcurrentPositions: 10, maxCapitalPerTrade: 200000, paperTrading: true, tradingHoursOnly: false };
      const saved = process.env.RISK_LIVE_POSITIONS_LIVE_ONLY;
      process.env.RISK_LIVE_POSITIONS_LIVE_ONLY = 'false';
      try {
        const mod = await buildModule({ settings: ten, openTrades: Array.from({ length: 10 }, () => scanner) });
        const liveOrder = { ...baseRequest, isPaper: false, strategy: 'TELEGRAM_SIGNAL' };
        expect((await mod.get(RiskManagerService).validateTrade(liveOrder as any)).reason).toMatch(/Max concurrent positions reached: 10\/10/);
      } finally {
        if (saved === undefined) delete process.env.RISK_LIVE_POSITIONS_LIVE_ONLY;
        else process.env.RISK_LIVE_POSITIONS_LIVE_ONLY = saved;
      }
    });

    it('the same strategy as a LIVE order is never isolated (counts every LIVE open trade, whatever its strategy)', async () => {
      // 2026-11-04: live orders count live trades only (paper positions are not real exposure).
      const otherLive = { entryPrice: 1, quantity: 1, isPaperTrade: false, strategy: 'MANUAL' };
      const mod = await buildModule({ settings, openTrades: [otherLive, otherLive] });
      const svc = mod.get(RiskManagerService);
      expect((await svc.validateTrade({ ...tgPaper, isPaper: false } as any)).allowed).toBe(false);
    });
  });

  it('emits a [trade-rejected] line when max concurrent positions is reached', async () => {
    const mod = await buildModule({
      settings: {
        maxDailyLoss: 5000,
        maxConcurrentPositions: 2,
        maxCapitalPerTrade: 200000,
        paperTrading: true,
        tradingHoursOnly: false,
      },
      openTrades: [{ entryPrice: 1, quantity: 1 }, { entryPrice: 1, quantity: 1 }],
    });
    const svc = mod.get(RiskManagerService);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    const result = await svc.validateTrade(baseRequest);

    expect(result.allowed).toBe(false);
    const line = warn.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith('[trade-rejected]'));
    expect(line).toBeDefined();
    expect(line).toContain('stage=execution');
    expect(line).toMatch(/reason="Max concurrent positions/);
    warn.mockRestore();
  });

  it('emits a [trade-rejected] line when order value exceeds max capital per trade', async () => {
    const mod = await buildModule({
      settings: {
        maxDailyLoss: 5000,
        maxConcurrentPositions: 10,
        maxCapitalPerTrade: 1000,
        paperTrading: true,
        tradingHoursOnly: false,
      },
    });
    const svc = mod.get(RiskManagerService);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    const result = await svc.validateTrade(baseRequest);

    expect(result.allowed).toBe(false);
    const line = warn.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith('[trade-rejected]'));
    expect(line).toBeDefined();
    expect(line).toContain('stage=execution');
    expect(line).toMatch(/reason="Order value/);
    warn.mockRestore();
  });

  it('emits a [trade-rejected] line when paper cash is insufficient', async () => {
    const mod = await buildModule({
      settings: {
        maxDailyLoss: 5000,
        maxConcurrentPositions: 10,
        maxCapitalPerTrade: 200000,
        paperTrading: true,
        tradingHoursOnly: false,
      },
      virtualBalance: 100,
    });
    const svc = mod.get(RiskManagerService);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    const result = await svc.validateTrade(baseRequest);

    expect(result.allowed).toBe(false);
    const line = warn.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith('[trade-rejected]'));
    expect(line).toBeDefined();
    expect(line).toContain('stage=execution');
    expect(line).toMatch(/reason="Insufficient paper cash/);
    warn.mockRestore();
  });

  it('emits a [trade-rejected] line when a duplicate position exists', async () => {
    const mod = await buildModule({
      settings: {
        maxDailyLoss: 5000,
        maxConcurrentPositions: 10,
        maxCapitalPerTrade: 200000,
        paperTrading: false,
        tradingHoursOnly: false,
      },
      openTrades: [
        {
          entryPrice: 1,
          quantity: 1,
          side: 'BUY',
          instrument: { symbol: 'TCS-EQ', exchange: 'NSE' },
        },
      ],
    });
    const svc = mod.get(RiskManagerService);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    const result = await svc.validateTrade(baseRequest);

    expect(result.allowed).toBe(false);
    const line = warn.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith('[trade-rejected]'));
    expect(line).toBeDefined();
    expect(line).toContain('stage=execution');
    expect(line).toMatch(/reason="Duplicate position/);
    warn.mockRestore();
  });

  it('emits a [trade-rejected] line when outside trading hours', async () => {
    const mod = await buildModule({
      settings: {
        maxDailyLoss: 5000,
        maxConcurrentPositions: 10,
        maxCapitalPerTrade: 200000,
        paperTrading: false,
        tradingHoursOnly: true,
      },
    });
    const svc = mod.get(RiskManagerService);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    // Pin "now" outside any market session (03:00 IST).
    const realDate = Date;
    const fixed = new realDate('2026-05-18T03:00:00+05:30');
    jest
      .spyOn(global, 'Date')
      .mockImplementation(((...args: any[]) =>
        args.length ? new (realDate as any)(...args) : fixed) as any);

    const result = await svc.validateTrade(baseRequest);

    (global.Date as any).mockRestore();
    expect(result.allowed).toBe(false);
    const line = warn.mock.calls.map((c) => String(c[0])).find((s) => s.startsWith('[trade-rejected]'));
    expect(line).toBeDefined();
    expect(line).toContain('stage=execution');
    expect(line).toMatch(/reason="Outside trading hours/);
    warn.mockRestore();
  });

  it('ALLOWS a resting paper LIMIT order outside trading hours (it rests until next session)', async () => {
    const mod = await buildModule({
      settings: {
        maxDailyLoss: 5000,
        maxConcurrentPositions: 10,
        maxCapitalPerTrade: 200000,
        paperTrading: true,
        tradingHoursOnly: true,
      },
    });
    const svc = mod.get(RiskManagerService);
    const realDate = Date;
    const fixed = new realDate('2026-05-18T03:00:00+05:30'); // 03:00 IST — closed
    jest
      .spyOn(global, 'Date')
      .mockImplementation(((...args: any[]) =>
        args.length ? new (realDate as any)(...args) : fixed) as any);

    // Resting paper LIMIT order — exempt from the hours gate.
    const limitOk = await svc.validateTrade({
      ...baseRequest,
      orderType: 'LIMIT' as any,
      isPaper: true as any,
    } as any);
    // A MARKET order at the same closed time is still rejected.
    const marketBlocked = await svc.validateTrade({
      ...baseRequest,
      orderType: 'MARKET' as any,
      isPaper: true as any,
    } as any);
    // A LIVE limit order (isPaper:false) still respects the hours gate.
    const liveLimitBlocked = await svc.validateTrade({
      ...baseRequest,
      orderType: 'LIMIT' as any,
      isPaper: false as any,
    } as any);

    (global.Date as any).mockRestore();
    expect(limitOk.allowed).toBe(true);
    expect(marketBlocked.allowed).toBe(false);
    expect(marketBlocked.reason).toMatch(/Outside trading hours/);
    expect(liveLimitBlocked.allowed).toBe(false);
    expect(liveLimitBlocked.reason).toMatch(/Outside trading hours/);
  });
});

describe('RiskManagerService — F4: blocks carry their numbers; paper never counts against live', () => {
  const settings = { maxDailyLoss: 5000, maxConcurrentPositions: 10, maxCapitalPerTrade: 200000, paperTrading: true, tradingHoursOnly: false };
  const liveGold = { symbol: 'GOLD27NOV26118000PE', token: '1', exchange: 'MCX', side: 'BUY' as any, orderType: 'LIMIT' as any, quantity: 1, positionType: 'INTRADAY' as any, price: 280, isPaper: false, strategy: 'TELEGRAM_SIGNAL' };

  async function svcWith(o: { settings?: any; openTrades?: any[]; dailyPnl?: number; virtualBalance?: number }) {
    const mod = await Test.createTestingModule({
      providers: [
        RiskManagerService,
        { provide: SettingsService, useValue: { getSettings: jest.fn().mockResolvedValue(o.settings ?? settings) } },
        { provide: TradeRepository, useValue: { getDailyPnL: jest.fn().mockResolvedValue(o.dailyPnl ?? 0), getOpenTrades: jest.fn().mockResolvedValue(o.openTrades ?? []) } },
        { provide: PaperTradeService, useValue: { getVirtualBalance: jest.fn().mockReturnValue(o.virtualBalance ?? 2_000_000) } },
      ],
    }).compile();
    return mod.get(RiskManagerService);
  }
  let warn: jest.SpyInstance;
  beforeEach(() => (warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation()));
  afterEach(() => warn.mockRestore());

  it('live request + open PAPER trade on the same symbol → allowed (11-24 GOLD call blocked by paper cmwuudnn)', async () => {
    const paperGold = { entryPrice: 280, quantity: 1, side: 'BUY', isPaperTrade: true, strategy: 'TELEGRAM_SIGNAL_NO_FUNDS', instrument: { symbol: liveGold.symbol, exchange: 'MCX' } };
    const svc = await svcWith({ openTrades: [paperGold] });
    expect(await svc.validateTrade(liveGold as any)).toEqual({ allowed: true });
    // A LIVE open trade on the same symbol still blocks it.
    const svc2 = await svcWith({ openTrades: [{ ...paperGold, isPaperTrade: false }] });
    expect(await svc2.validateTrade(liveGold as any)).toMatchObject({ allowed: false, limitName: 'DUPLICATE', limitValue: null, exposureUsed: liveGold.symbol });
    // A paper request still sees the paper duplicate.
    expect(await svc.validateTrade({ ...liveGold, isPaper: true, strategy: undefined } as any)).toMatchObject({ allowed: false, limitName: 'DUPLICATE' });
  });

  it('RISK_LIVE_POSITIONS_LIVE_ONLY=false rolls back: a live request is a DUPLICATE of an open PAPER trade again', async () => {
    const paperGold = { entryPrice: 280, quantity: 1, side: 'BUY', isPaperTrade: true, strategy: 'TELEGRAM_SIGNAL_NO_FUNDS', instrument: { symbol: liveGold.symbol, exchange: 'MCX' } };
    const saved = process.env.RISK_LIVE_POSITIONS_LIVE_ONLY;
    process.env.RISK_LIVE_POSITIONS_LIVE_ONLY = 'false';
    try {
      const svc = await svcWith({ openTrades: [paperGold] });
      expect(await svc.validateTrade(liveGold as any)).toMatchObject({ allowed: false, limitName: 'DUPLICATE', exposureUsed: liveGold.symbol });
    } finally {
      if (saved === undefined) delete process.env.RISK_LIVE_POSITIONS_LIVE_ONLY;
      else process.env.RISK_LIVE_POSITIONS_LIVE_ONLY = saved;
    }
  });

  it('2026-12-01: the daily loss limit guards real money only — a paper request is not blocked by today\'s live loss', async () => {
    // The 12-01 GOLD paper re-entry: today's live loss 8822.15 vs limit 5000.
    const paperGold = { ...liveGold, isPaper: true, strategy: undefined };
    expect(await (await svcWith({ dailyPnl: -8822.15 })).validateTrade(paperGold as any)).toEqual({ allowed: true });
    // A live request with the same loss is still rejected, with its numbers.
    expect(await (await svcWith({ dailyPnl: -8822.15 })).validateTrade(liveGold as any)).toMatchObject({ allowed: false, limitName: 'MAX_DAILY_LOSS', limitValue: 5000, exposureUsed: 8822.15 });
    // The paper request still meets its other checks: kill switch, market hours.
    const k = await svcWith({ dailyPnl: -8822.15 });
    k.activateKillSwitch('halt');
    expect(await k.validateTrade(paperGold as any)).toMatchObject({ allowed: false, limitName: 'KILL_SWITCH' });
    const realDate = Date;
    const fixed = new realDate('2026-05-18T03:00:00+05:30');
    jest.spyOn(global, 'Date').mockImplementation(((...args: any[]) => (args.length ? new (realDate as any)(...args) : fixed)) as any);
    try {
      const h = await (await svcWith({ dailyPnl: -8822.15, settings: { ...settings, tradingHoursOnly: true } })).validateTrade({ ...paperGold, orderType: 'MARKET' } as any);
      expect(h).toMatchObject({ allowed: false, limitName: 'MARKET_HOURS' });
    } finally {
      (global.Date as any).mockRestore();
    }
  });

  it('live BUY with settings.paperTrading=true → paper-cash check not applied', async () => {
    const svc = await svcWith({ virtualBalance: 100 });
    expect(await svc.validateTrade(liveGold as any)).toEqual({ allowed: true });
    // A paper BUY still meets it, with its numbers.
    expect(await svc.validateTrade({ ...liveGold, isPaper: true, strategy: undefined } as any)).toMatchObject({ allowed: false, limitName: 'PAPER_CASH', limitValue: 100, exposureUsed: 280 });
  });

  it('each blocking check returns its limitName / limitValue / exposureUsed', async () => {
    // MAX_DAILY_LOSS — the 11-19 numbers.
    expect(await (await svcWith({ dailyPnl: -17661.63 })).validateTrade(liveGold as any)).toMatchObject({ allowed: false, limitName: 'MAX_DAILY_LOSS', limitValue: 5000, exposureUsed: 17661.63 });
    // MAX_CONCURRENT
    const live = { entryPrice: 1, quantity: 1, isPaperTrade: false, side: 'SELL', instrument: { symbol: 'X', exchange: 'NSE' } };
    expect(await (await svcWith({ openTrades: Array.from({ length: 10 }, () => live) })).validateTrade(liveGold as any)).toMatchObject({ allowed: false, limitName: 'MAX_CONCURRENT', limitValue: 10, exposureUsed: 10 });
    // MAX_CAPITAL — the futures notional block is only recorded, never changed (₹2,00,000 cap kept).
    const fut = { ...liveGold, symbol: 'NIFTY29DEC26FUT', exchange: 'NFO', price: 25745.98, quantity: 65 };
    const cap = await (await svcWith({})).validateTrade(fut as any);
    expect(cap).toMatchObject({ allowed: false, limitName: 'MAX_CAPITAL', limitValue: 200000, exposureUsed: 1673488.7 });
    expect(cap.reason).toMatch(/exceeds max capital per trade: 200000/);
    // KILL_SWITCH
    const k = await svcWith({});
    k.activateKillSwitch('halt');
    expect(await k.validateTrade(liveGold as any)).toMatchObject({ allowed: false, limitName: 'KILL_SWITCH', limitValue: null, exposureUsed: null });
    // MARKET_HOURS — 03:00 IST.
    const realDate = Date;
    const fixed = new realDate('2026-05-18T03:00:00+05:30');
    jest.spyOn(global, 'Date').mockImplementation(((...args: any[]) => (args.length ? new (realDate as any)(...args) : fixed)) as any);
    try {
      const h = await (await svcWith({ settings: { ...settings, tradingHoursOnly: true } })).validateTrade(liveGold as any);
      expect(h).toMatchObject({ allowed: false, limitName: 'MARKET_HOURS', limitValue: null, exposureUsed: '3:00' });
    } finally {
      (global.Date as any).mockRestore();
    }
  });
});
