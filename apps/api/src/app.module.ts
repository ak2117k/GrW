import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bull';
import { schedulingImports } from './common/utils/scheduling-imports';
import { CronLeaseModule } from './common/cron-lease';
import { JobRegistryModule } from './common/job-registry';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ClsModule } from 'nestjs-cls';
import configuration from './config/configuration';
import { PrismaModule } from './common/prisma/prisma.module';
import { SecretsModule } from './common/secrets/secrets.module';
import { KmsModule } from './common/crypto/kms/kms.module';
import { TenantModule } from './common/tenant/tenant.module';
import { TenantContextInterceptor } from './common/tenant/tenant-context.interceptor';
import { AuditModule } from './common/audit/audit.module';
import { ConsentModule } from './modules/consent/consent.module';
import { AuthModule } from './modules/auth/auth.module';
import { MarketDataModule } from './modules/market-data/market-data.module';
import { SettingsModule } from './modules/settings/settings.module';
import { AlertsModule } from './modules/alerts/alerts.module';
import { SignalGeneratorModule } from './modules/signal-generator/signal-generator.module';
import { PortfolioModule } from './modules/portfolio/portfolio.module';
import { TradeEngineModule } from './modules/trade-engine/trade-engine.module';
import { NewsModule } from './modules/news/news.module';
import { BacktestModule } from './modules/backtest/backtest.module';
import { OptionsChainModule } from './modules/options-chain/options-chain.module';
import { AIAdvisorModule } from './modules/ai-advisor/ai-advisor.module';
import { AutoTradeModule } from './modules/auto-trade/auto-trade.module';
import { InsightsModule } from './modules/insights/insights.module';
import { CredentialVaultModule } from './modules/credential-vault/credential-vault.module';
import { ChartinkModule } from './modules/chartink/chartink.module';
import { FundamentalsModule } from './modules/fundamentals/fundamentals.module';
import { WatchMonitorModule } from './modules/watch-monitor/watch-monitor.module';
import { StrategyReviewModule } from './modules/strategy-review/strategy-review.module';
import { StrategyBuilderAiModule } from './modules/strategy-builder-ai/strategy-builder-ai.module';
import { UngatedTrackModule } from './modules/ungated-track/ungated-track.module';
import { AdaptiveStopTrackModule } from './modules/adaptive-stop-track/adaptive-stop-track.module';
import { AnandDualTrackModule } from './modules/anand-dual-track/anand-dual-track.module';
import { BreakoutSwingTrackModule } from './modules/breakout-swing-track/breakout-swing-track.module';
import { SwingPlanModule } from './modules/swing-plan/swing-plan.module';
import { StockSellModule } from './modules/stock-sell/stock-sell.module';
import { SellFuturesModule } from './modules/sell-futures-track/sell-futures.module';
import { SubscriptionModule } from './modules/subscription/subscription.module';
import { BillingModule } from './modules/billing/billing.module';
import { SignalFanoutModule } from './modules/signal-fanout/signal-fanout.module';
import { AutoExecutionModule } from './modules/auto-execution/auto-execution.module';
import { TradeTrackerModule } from './modules/trade-tracker/trade-tracker.module';
import { MarketHubModule } from './modules/market-hub/market-hub.module';
import { TradeSentinelModule } from './modules/trade-sentinel/trade-sentinel.module';
import { SentinelExecutorModule } from './modules/sentinel-executor/sentinel-executor.module';
import { IntradayCarryModule } from './modules/intraday-carry/intraday-carry.module';
import { ExitAuthorityModule } from './modules/exit-authority/exit-authority.module';
import { MbmModule } from './modules/mbm/mbm.module';
import { NightReportModule } from './modules/night-report/night-report.module';
import { SignalBoardModule } from './modules/signal-board/signal-board.module';
import { LevelBreakLogModule } from './modules/level-break-log/level-break-log.module';
import { OvernightScorecardModule } from './modules/overnight-scorecard/overnight-scorecard.module';
import { SelfReviewModule } from './modules/self-review/self-review.module';
import { StockMoveModule } from './modules/stock-move/stock-move.module';
import { NewsImpactModule } from './modules/news-impact/news-impact.module';
import { NewsAiModule } from './modules/news-ai/news-ai.module';
import { StockMonitorModule } from './modules/stock-monitor/stock-monitor.module';
import { TelegramModule } from './modules/telegram/telegram.module';
import { SignalIntakeModule } from './modules/signal-intake/signal-intake.module';
import { TelegramReaderModule } from './modules/telegram-reader/telegram-reader.module';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { HealthModule } from './modules/health/health.module';
import { TradeCoreModule } from './modules/trade-core/trade-core.module';
import { SignalTraderModule } from './modules/signal-trader/signal-trader.module';
import { MessageReaderModule } from './modules/message-reader/message-reader.module';
import { AiSetupsModule } from './modules/ai-setups/ai-setups.module';
import { DeskManagerModule } from './modules/desk-manager/desk-manager.module';
import { TradePlansModule } from './modules/trade-plans/trade-plans.module';
import { ExitNoiseModule } from './modules/exit-noise/exit-noise.module';
import { PaperMirrorModule } from './modules/entry-engine/paper-mirror.module';
import { EntryEngineModule } from './modules/entry-engine/entry-engine.module';
import { ReentryWatchModule } from './modules/reentry-watch/reentry-watch.module';
import { GateGradesModule } from './modules/gate-grades/gate-grades.module';
import { PreOpenOutlookModule } from './modules/pre-open-outlook/pre-open-outlook.module';
import { SanityAuditModule } from './modules/sanity-audit/sanity-audit.module';
import { InputsHealthModule } from './modules/inputs-health/inputs-health.module';
import { OpsManagerModule } from './modules/ops-manager/ops-manager.module';
import { NewsEngineModule } from './modules/news-engine/news-engine.module';
import { PortfolioReviewModule } from './modules/portfolio-review/portfolio-review.module';

@Module({
  imports: [
    // Global configuration from .env
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
    }),

    // Bull queue with Redis backend
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        redis: {
          host: config.get<string>('redis.host'),
          port: config.get<number>('redis.port'),
          password: config.get<string>('redis.password') || undefined,
          // TLS-only managed Redis (Upstash/ElastiCache). undefined => plain TCP.
          tls: config.get<Record<string, never> | undefined>('redis.tls'),
          // Force IPv4 to avoid AAAA-lookup ENOTFOUND on container networks.
          family: config.get<number>('redis.family'),
        },
      }),
    }),

    // Cron / interval scheduling — REGISTERED ONLY WHEN BOOT JOBS ARE ON.
    // See `schedulingImports` for why this is a whole-module switch rather
    // than a guard inside each @Cron method.
    ...schedulingImports(),

    // Distributed lease for scheduled work. @Global, so no feature module has
    // to import it — the ~47 @Cron/@Interval jobs are spread across most of
    // them, and requiring each to remember an import is how an unleased job
    // ships. Inert unless CRON_LEASE_ENABLED=true, and it says so at boot.
    CronLeaseModule,

    // Evidence spine for scheduled work: JobRunnerService is the single seam a
    // @Cron passes through, taking the lease and recording the run in one step
    // so the two can never drift apart. @Global for the same reason as above.
    JobRegistryModule,

    // Central global rate limiter (TDA-004 Task 6). ONE app-wide throttler
    // ('default'), config-driven from rateLimit.* (GLOBAL_RATE_TTL/LIMIT). The
    // local ThrottlerModule that AuthModule used to register was removed; the
    // auth controller's @Throttle({ default: ... }) decorators now bind to this
    // central throttler. Storage is left DEFAULT (in-memory): the gated
    // Redis-backed ThrottlerStorage is deferred to prod wiring (see
    // common/ratelimit/redis.provider.ts).
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        throttlers: [
          {
            name: 'default',
            ttl: config.get<number>('rateLimit.ttl', 60_000),
            limit: config.get<number>('rateLimit.limit', 120),
          },
        ],
      }),
    }),

    // Request-scoped CLS store (TDA-003). Mounted as middleware so the store
    // exists BEFORE guards run, letting the TenantContextInterceptor populate it
    // from req.user after JwtAuthGuard authenticates the request.
    // `global: true` so ClsService is injectable outside AppModule — notably in
    // the @Global TenantModule's TenantContextService (without it the app fails to
    // boot with "ClsService not available in TenantModule").
    ClsModule.forRoot({ global: true, middleware: { mount: true } }),

    // In-process domain events (Telegram signals: telegram.message -> signal.ready).
    EventEmitterModule.forRoot(),

    // Shared tenant context (TDA-003) — provides/exports TenantContextService
    // for PrismaService and others to inject.
    TenantModule,

    // Database
    PrismaModule,

    // Secrets + KMS provider abstractions (TDA-004 Tasks 1 & 3). Both @Global,
    // selected by config (SECRETS_PROVIDER / KMS_PROVIDER, 'local' default).
    // The 'aws' adapters are dynamic-import skeletons, never constructed unless
    // explicitly selected, so the dev/test build never needs @aws-sdk/*.
    SecretsModule,
    KmsModule,
    // Tamper-evident audit log (TDA-008) — @Global; exposes the ADMIN-only
    // read/verify/export surface at /api/admin/audit.
    AuditModule,

    // Versioned consent & disclaimer gate (TDA-009) — @Global; exposes
    // /api/consent/* + /api/admin/consent/publish and the ConsentGuard /
    // hasAcceptedCurrent seam that TDA-011 consumes.
    ConsentModule,

    // Authentication — signup/verify/login/refresh/logout + global JwtAuthGuard
    AuthModule,

    // Market data — live feeds, candles, OI, instruments
    MarketDataModule,

    // Settings & Alerts
    SettingsModule,
    AlertsModule,

    // Signal generation — strategy scanning, scoring, WebSocket broadcast
    SignalGeneratorModule,

    // Portfolio tracking & performance analytics
    PortfolioModule,

    // Trade engine — order execution, position tracking, risk management
    TradeEngineModule,

    // News aggregation with AI sentiment analysis
    NewsModule,

    // Backtesting — strategy backtest engine
    BacktestModule,

    // Options chain — live Greeks, IV, OI analysis
    OptionsChainModule,

    // AI-powered trading advisor — insights, chat, weekly reports
    AIAdvisorModule,

    // AI Insights — section-level Claude analysis via MCP
    InsightsModule,

    // Auto-trade — signal-to-trade automation with approval workflow
    AutoTradeModule,

    // Per-tenant credential vault (TDA-005) — envelope-encrypted broker creds,
    // validated Connect Angel One flow, isolated decrypt-for-execution seam.
    CredentialVaultModule,

    // Chartink — webhook-driven scanner alerts feeding the setup pipeline
    ChartinkModule,

    // Fundamentals — Yahoo Finance-sourced stock fundamentals (24h cache)
    FundamentalsModule,

    // Watch Monitor — Stage 2 trade watch lifecycle, scoring, options selection
    WatchMonitorModule,

    // Strategy Review — read-only analytics over stored trading history
    StrategyReviewModule,

    // Strategy Builder — deterministic checklist for everyone; owner-only Claude review / suggest
    StrategyBuilderAiModule,

    // Ungated Track — shadow paper-trade pipeline for unfiltered signals
    UngatedTrackModule,

    // Adaptive-Stop Track — shadow track with vol-stop / risk-first sizing
    AdaptiveStopTrackModule,

    // Anand Dual-Track — intraday (5%) and swing (10%) analysis logs
    AnandDualTrackModule,

    // Breakout-Swing Track — breakout variant of the Anand swing track
    BreakoutSwingTrackModule,
    SwingPlanModule,
    StockSellModule,

    // SELL-Futures Track — shorts the stock future on bearish signals (paper)
    SellFuturesModule,

    // Subscription — TDA-007 plan-gating (Intraday/Swing) + me/admin endpoints
    SubscriptionModule,

    // Billing / payments — TDA-015 Razorpay checkout + idempotent webhook that
    // drives SubscriptionService grant/revoke (payment state = access).
    BillingModule,

    // Signal fan-out engine (TDA-010) — one central signal → one sanitized
    // fan-out job → one independent execute-user job per eligible user, with
    // per-user rate isolation, retry/backoff, and a DLQ. TDA-011 fills the
    // per-user execution pipeline behind the AUTO_EXECUTION_PORT seam.
    SignalFanoutModule,
    AutoExecutionModule,

    // Per-trade tracker (design feature 1) — persistent tracker per Angel One
    // position/holding with entry/exit, holding + day high/low, LTP and P&L,
    // filled from periodic broker snapshots + live socket ticks.
    TradeTrackerModule,
    MarketHubModule,

    // Trade Sentinel — Stage 0 (shadow). Watches the open positions the tracker
    // maintains and RECORDS the exits it would have taken; it places no orders
    // and imports no execution module. Its scheduled tick is off unless
    // SENTINEL_SHADOW_ENABLED=true, because every tick can spend Anthropic API
    // credit. See trade-sentinel.module.ts for exactly what its ports are
    // wired to and what that does and does not guarantee.
    TradeSentinelModule,

    // Sentinel auto-exit — closes an owner F&O position on an EXIT_NOW verdict.
    // Inert unless AI_AUTO_EXIT_ENABLED=true (no timer, no query, no broker call);
    // meets TradeSentinelModule only in the database.
    SentinelExecutorModule,

    // Intraday carry (2026-11-04): the close-time CARRY / EXIT decision for MIS F&O positions —
    // Angel convertPosition (verified on the position book) or an EXIT_NOW for the executor above;
    // paper simulated. INTRADAY_CARRY=live|off (default live); live only for INTRADAY_CARRY_USERS.
    IntradayCarryModule,

    // Trade agent exit authority (2026-11-27, docs/superpowers/specs/2026-11-27-trade-agent-exit-authority-design.md):
    // rule sellers become alarms the trade agent answers, supreme confirm, Telegram owner escalation, backstops.
    // TRADE_AGENT_AUTHORITY=off (default) changes nothing. Imported by its consumers too; listed here so it is visible.
    ExitAuthorityModule,

    // Market-behaviour model M2 (observe only): 1m bar refresher + fail-open proxy to the
    // MBM service. Inert unless MBM_ENABLED=observe|on.
    MbmModule,

    // Night report: one read-only morning page (GET /api/night-report) over the
    // night since the last NSE close. Reads only.
    NightReportModule,
    // The Signals page: a session's night setups / ideas + the day's Telegram calls and watches. Reads only.
    SignalBoardModule,
    // NIFTY level-break research log (OI around each break + follow-through); inert for trading.
    LevelBreakLogModule,
    // Overnight scorecard + news ideas (SCORECARD_ENABLED / NEWS_IDEAS_ENABLED, default off).
    OvernightScorecardModule,
    // Self-review loop: nightly verification of every call, bounded owner-approved tuning
    // (SELF_REVIEW_ENABLED, default true). @Global: serves TUNING_READER + the night-report section.
    SelfReviewModule,
    // Stock big-move model, read side (shadow): the nightly stock_move_scores book for the scorecard,
    // the night report and the sentinel packet. @Global, read-only, empty until the writer ships.
    StockMoveModule,
    // News impact: cluster/classify/relevance every article, batched cheap-LLM impact, HIGH-impact
    // sentinel wake + ops alert, reactions for the self-review. @Global read ports (digest, ideas, review).
    NewsImpactModule,
    // News AI (2026-11-23): Claude reads every relevant article (news.sentiment, Sonnet) and writes the news
    // page brief (news.brief, Opus). Stores news_ai_reads / news_briefs only. NEWS_AI=off disables.
    NewsAiModule,

    // Target-profit stock monitor (design feature 2) — per-user watched stocks
    // with an upside profit target captured at add-time; a poller sweeps live
    // socket quotes and, on a hit, flips to TARGET_HIT and fires a persisted
    // Alert + a WS `alert` toast.
    StockMonitorModule,

    // Telegram signal scorecard — ingests admin-curated channel signals, tracks
    // each outcome against market data, and serves an admin-only win-rate
    // scorecard. Read-only: never imports trade-engine (no order placement).
    TelegramModule,

    // Telegram signal INTAKE (stream S): telegram.message → pre-filter → rule parser (LLM fallback on the
    // shared, never the live, model slot) → trade_signals + signal_clusters → signal.ready / signal.update.
    // Places nothing. SIGNAL_INTAKE=off disables it.
    SignalIntakeModule,

    // Telegram READER: the owner's chosen channels via the owner's own Telegram account (MTProto).
    // Persists every message and emits telegram.message. TELEGRAM_READER=on|off; inert without a session.
    TelegramReaderModule,

    // SP2 trade core — M1: strategy catalogue, immutable versions, per-user
    // selections. M2: Risk Wall, per-user limits, persistent kill switch (its
    // "on" also calls the silos' square-off paths). Paper only; nothing trades until M5.
    TradeCoreModule,

    // Telegram signal TRADING (stream X): signal.ready → hard-cap gate → AI judge → LIMIT entry.
    // SIGNAL_TRADING=off|shadow|live (default shadow: no order). Live also needs LIVE_TRADING_ENABLED.
    SignalTraderModule,

    // AI message reader: every Telegram post read by the AI and checked against our live data → message_readings.
    // MESSAGE_READER=off (default) | shadow | on; inert unless AI agents are on. Never creates a signal or an order.
    MessageReaderModule,

    // AI setups: a CONFIRMED instrument claim from the reader → guards → packet → Opus → code checks → ai_setups.
    // AI_SETUPS=off (default) | paper. No live mode; never a broker order.
    AiSetupsModule,
    // Desk manager (2026-11-26): off unless DESK_MANAGER=shadow|live.
    DeskManagerModule,
    // Trade plans (M1, 2026-11-30): per-setup plans the Supreme dispatches; the plan agent looks on closed 15m bars.
    // TRADE_PLANS / TRADE_PLAN_ADD / TRADE_PLAN_REENTRY = off (default) | shadow|paper | on. Off: no job, no cron, no read.
    TradePlansModule,

    // "Noise or real?" read at every AI exit (paper, signal paper, real) — RECORD ONLY, fired after the
    // exit decision and never awaited; a 5-min sweep fills the 15 / 30-min follow-up for the night review.
    // @Global (ExitNoiseReadService, injected @Optional()). EXIT_NOISE_READS=off disables it.
    ExitNoiseModule,

    // Entry engine stage 1 — news + trend + OI → ENTER_CE / ENTER_PE / NO_TRADE every 15 min, every
    // evaluation recorded (entry_engine_decisions). ENTRY_ENGINE=off|observe|paper (default observe:
    // records only); paper opens PAPER trades only (strategy ENGINE_ENTRY). Never a broker order.
    PaperMirrorModule,
    EntryEngineModule,
    // Re-entry watch (2026-11-05): after an option exit, watch the underlying for a SAME / OPPOSITE re-entry.
    // REENTRY_WATCH=paper|off (default paper); PAPER trades only (strategy REENTRY_WATCH). Never a broker order.
    ReentryWatchModule,
    // Gate block grades (M0 F7, 2026-11-30): every judge refusal is a gate_block_grades row, graded nightly at
    // 23:58 IST by what the underlying did next (N15 units). Records and grades only; never an order.
    GateGradesModule,

    // Pre-open outlook (2026-11-02) — global prices every 30 min (global_price_snapshots), the 08:30 IST
    // outlook per underlying (pre_open_outlooks, ops alert, night report, the engine's PRE_OPEN news path)
    // and the off-hours news fetch. Observe only. PRE_OPEN_OUTLOOK / GLOBAL_PRICES / NEWS_OFFHOURS_FETCH=off.
    PreOpenOutlookModule,

    // Sanity audit — invariants on every trade / exit / feed every 5 min; each violation stored once in
    // sanity_violations and alerted once (ops bot). DETECTION ONLY: never modifies or blocks a trade.
    // SANITY_AUDIT=off disables it; SANITY_AUDIT_SINCE (default 2026-10-30T09:30Z) is the alert cutoff.
    SanityAuditModule,

    // Inputs health (2026-11-04) — every 15 min in each underlying's session: 1m bars, option chain, news
    // pipeline and the entry engine's news input; one ops alert per (problem, underlying, IST day), deduped
    // in inputs_health_alerts. DETECTION ONLY. INPUTS_HEALTH=off disables it (default on).
    InputsHealthModule,

    // Ops manager (2026-11-29) — health contracts per app part, allowlisted repairs, AI diagnosis, code-fix
    // queue. Never touches trades/positions/risk/env. OPS_MANAGER = off | observe | on (default off).
    OpsManagerModule,

    // News engine (2026-11-29) — story threads, corroboration, AI views with a probability per underlying, grading,
    // per-kind calibration and promotion, event-risk shadow. NEWS_ENGINE = off | shadow | on (default off: nothing runs).
    NewsEngineModule,

    // Portfolio review (2026-11-02) — GET /api/portfolio-review: the caller's real book analysed (P&L
    // sources, behaviour patterns, holdings tags, ranked suggestions, owner-only AI summary). Read-only;
    // stores each report in portfolio_reviews.
    PortfolioReviewModule,

    // Liveness + keep-warm probe (/healthz) — pinged by the keep-warm cron so
    // the free-tier stack rarely cold-starts and logins stay fast.
    HealthModule,
  ],
  providers: [
    // Global tenant-context interceptor (TDA-003 §3). Runs after JwtAuthGuard,
    // so req.user is available; copies { userId, role } into the CLS store.
    { provide: APP_INTERCEPTOR, useClass: TenantContextInterceptor },

    // Central global rate limiter (TDA-004 Task 6). Declared in the root module
    // so — by NestJS module-scan order — it runs BEFORE JwtAuthGuard (declared
    // in the imported AuthModule): unauthenticated floods are rejected (429)
    // before hitting auth. Replaces AuthModule's old per-handler throttler.
    { provide: APP_GUARD, useClass: ThrottlerGuard },

    // NOTE: the global RBAC guard (RolesGuard) is intentionally NOT registered
    // here. NestJS executes global enhancers in MODULE-SCAN order, and the root
    // AppModule is scanned BEFORE its imported AuthModule — so a RolesGuard
    // APP_GUARD declared here would run BEFORE JwtAuthGuard (declared in
    // AuthModule) and read req.user before authentication populates it,
    // 403-ing every @Roles/@AdminOnly route (including valid ADMINs). RolesGuard
    // is therefore co-located with JwtAuthGuard in AuthModule, immediately after
    // it, so array order guarantees Jwt-then-Roles. See auth.module.ts.
  ],
})
export class AppModule {}
