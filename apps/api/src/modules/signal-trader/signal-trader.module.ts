import { Module } from '@nestjs/common';
import { DeskGuardModule } from '../desk-manager/desk-guard.module';
import { ConfigService } from '@nestjs/config';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { MarketDataModule } from '../market-data/market-data.module';
import { AngelOneAdapterService } from '../market-data/services/angel-one-adapter.service';
import { UserFeedManager } from '../market-data/services/user-feed-manager.service';
import { TickFirstQuotes } from './adapters/tick-first-quotes';
import { MARKET_HOLIDAYS } from '../market-data/services/market-holidays.service';
import { CredentialDecryptorModule } from '../credential-vault/execution/credential-decryptor.module';
import { CredentialVaultModule } from '../credential-vault/credential-vault.module';
import { BrokerOverviewService } from '../credential-vault/services/broker-overview.service';
import { PerUserBrokerSessionFactory } from '../auto-execution/services/per-user-broker-session.factory';
import { OwnerBrokerSessionProvider } from '../sentinel-executor/services/owner-broker-session.provider';
import { SessionClock, parseLateClose } from '../market-hub/session-clock';
import { TradeEngineModule } from '../trade-engine/trade-engine.module';
import { MarketSheetModule } from '../market-sheet/market-sheet.module';
import { TradeTrackerModule } from '../trade-tracker/trade-tracker.module';
import { TradeSentinelModule } from '../trade-sentinel/trade-sentinel.module';
import { TelegramOwnerAlerts } from '../trade-sentinel/adapters/owner-alert.telegram.adapter';
import { PaperSentinelModule } from '../paper-sentinel/paper-sentinel.module';
import { AiGatewayModule } from '../ai-gateway/ai-gateway.module';
import { MbmModule } from '../mbm/mbm.module';
import { parseSignalTraderConfig } from './domain/signal-trader.config';
import { usableFunds } from './domain/funds';
import { SignalTraderRepository } from './repositories/signal-trader.repository';
import { SignalJudgeService } from './services/signal-judge.service';
import { SignalContextService } from './services/signal-context.service';
import { SignalExecutorService } from './services/signal-executor.service';
import { SignalPaperService } from './services/signal-paper.service';
import { SignalOiCheckService } from './services/signal-oi-check.service';
import { SignalSecondCheckService } from './services/signal-second-check.service';
import { SIGNAL_BARS, SignalPaperWatchService, type BarsLike } from './services/signal-paper-watch.service';
import {
  SIGNAL_FUNDS,
  SIGNAL_INSTRUMENT_MASTER,
  SIGNAL_MARKET_EVENTS,
  SIGNAL_OWNER_ALERTS,
  SIGNAL_PAPER,
  SIGNAL_QUOTES,
  SIGNAL_SESSION_CLOCK,
  SIGNAL_TRADER_CONFIG,
  SIGNAL_TRADER_ENV,
  SignalTraderService,
  type FundsLike,
  type QuotesLike,
} from './services/signal-trader.service';
import { SignalTraderController } from './controllers/signal-trader.controller';
import { MarketEventsRepository } from '../news-events/events/market-events.repository';
import { GateGradesModule } from '../gate-grades/gate-grades.module';
import { PlanCoreModule } from '../trade-plans/plan-core.module';
import { OrderGateService } from './services/order-gate.service';

/**
 * Telegram signal trading — stream X (docs/superpowers/plans/2026-10-23-telegram-signals-contract.md).
 * Consumes `signal.ready` / `signal.update` (EventEmitter2) from signal-intake. SIGNAL_TRADING
 * defaults to shadow: no order is ever placed unless it is `live` AND LIVE_TRADING_ENABLED=true AND
 * the SL can be executed by the sentinel's price-trigger exit path.
 */
@Module({
  imports: [
    PrismaModule,
    DeskGuardModule,
    MarketDataModule,
    CredentialDecryptorModule,
    CredentialVaultModule,
    TradeEngineModule,
    TradeTrackerModule,
    MarketSheetModule,
    TradeSentinelModule,
    PaperSentinelModule,
    AiGatewayModule,
    MbmModule,
    // M1 Task 27: the one order gate records its blocks (GateBlockRepository) and reads plan facts / hands plan fills
    // off (PLAN_GATE_READER, PLAN_HANDOFF from PlanCoreModule — never the plan agent's module). With ORDER_GATE and
    // TRADE_PLANS unset the gate does not evaluate legacy orders and the hand-off returns at once: placement unchanged.
    GateGradesModule,
    PlanCoreModule,
  ],
  controllers: [SignalTraderController],
  providers: [
    SignalTraderRepository,
    SignalJudgeService,
    SignalContextService,
    SignalExecutorService,
    OrderGateService,
    SignalTraderService,
    SignalPaperService,
    SignalOiCheckService,
    SignalSecondCheckService,
    SignalPaperWatchService,
    { provide: SIGNAL_PAPER, useExisting: SignalPaperService },
    {
      // The owner's usable RMS margin (`net`, see usableFunds) — the same sanitized funds read trade-setup
      // sizes with (BrokerOverviewService, own-account session: never a second login over the live feed).
      provide: SIGNAL_FUNDS,
      useFactory: (overview: BrokerOverviewService, feeds: UserFeedManager): FundsLike => ({
        available: async (userId) => usableFunds(await overview.getFunds(userId)),
        // Angel margin calculator (SmartAPI marginApi) over the owner's LIVE feed session: leased, never a
        // fresh login (leaseRestClient returns null instead). Any failure → the caller uses the estimate.
        margin: async (userId, position) => {
          const lease = feeds.leaseRestClient(userId);
          if (!lease) throw new Error('no live owner session to ask the margin calculator');
          try {
            const client = lease.client as { marginApi?: (p: unknown) => Promise<unknown> };
            if (typeof client.marginApi !== 'function') throw new Error('SDK has no marginApi');
            return await Promise.race([
              client.marginApi({ positions: [position] }),
              new Promise((_, reject) => setTimeout(() => reject(new Error('marginApi timed out after 7 s')), 7_000).unref?.()),
            ]);
          } finally {
            lease.release();
          }
        },
      }),
      inject: [BrokerOverviewService, UserFeedManager],
    },
    // The owner's broker session, exactly as the sentinel executor borrows it (no second login).
    PerUserBrokerSessionFactory,
    OwnerBrokerSessionProvider,
    { provide: SIGNAL_TRADER_CONFIG, useFactory: () => parseSignalTraderConfig(process.env) },
    { provide: SIGNAL_TRADER_ENV, useValue: process.env },
    // F4 2026-11-30: the owner Telegram alert (SENTINEL_OWNER_ALERTS gate) for "risk manager blocked >2 live calls today".
    { provide: SIGNAL_OWNER_ALERTS, useFactory: () => new TelegramOwnerAlerts(process.env) },
    // 2026-11-04: the judge's `events` block reads market_events directly (read-only; PrismaModule above).
    { provide: SIGNAL_MARKET_EVENTS, useClass: MarketEventsRepository },
    {
      provide: SIGNAL_SESSION_CLOCK,
      useFactory: (config: ConfigService) =>
        new SessionClock({ holidays: MARKET_HOLIDAYS, mcxLateClose: parseLateClose(config.get<string>('hub.mcxLateClose')) }),
      inject: [ConfigService],
    },
    { provide: SIGNAL_INSTRUMENT_MASTER, useExisting: AngelOneAdapterService },
    {
      provide: SIGNAL_QUOTES,
      // Live tick first, REST quote only as the fallback (2026-11-19: a TAKE on CRUDEOIL 7500 PE died
      // as "no fresh quote" while REST quotes were rate-limited; see adapters/tick-first-quotes.ts).
      useFactory: (feeds: UserFeedManager): QuotesLike => new TickFirstQuotes(feeds),
      inject: [UserFeedManager],
    },
    {
      // The paper exit shadow's noise unit: the contract's 1-min bars (a historical read, never an order).
      provide: SIGNAL_BARS,
      useFactory: (feeds: UserFeedManager): BarsLike => ({
        minuteBars: async (userId, token, exchange, from, to) => {
          const c = await feeds.fetchCandles(userId, token, exchange, '1m', from, to);
          return c.map((b) => ({ ts: b.timestamp.getTime(), open: b.open, high: b.high, low: b.low, close: b.close }));
        },
        // A carried (BTST / POSITIONAL) paper trade's noise scale: the contract's daily ATR (read once a day per trade).
        dailyBars: async (userId, token, exchange, from, to) => {
          const c = await feeds.fetchCandles(userId, token, exchange, '1d', from, to);
          return c.map((b) => ({ high: b.high, low: b.low, close: b.close }));
        },
      }),
      inject: [UserFeedManager],
    },
  ],
  // The AI message reader reuses the judge's market packet and the owner user id.
  exports: [SignalContextService, SIGNAL_TRADER_CONFIG, SignalExecutorService, SIGNAL_QUOTES, SIGNAL_FUNDS],
})
export class SignalTraderModule {}
