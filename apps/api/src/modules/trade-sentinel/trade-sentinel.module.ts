import { Module } from '@nestjs/common';
import { PrismaManagerTrackers } from './adapters/manager-trackers.prisma';
import { MANAGER_TRACKERS } from './ports/manager-trackers.port';
import { ConfigService } from '@nestjs/config';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { MarketDataModule } from '../market-data/market-data.module';
import { UserFeedManager } from '../market-data/services/user-feed-manager.service';
import { SignalGeneratorModule } from '../signal-generator/signal-generator.module';
import { NewsModule } from '../news/news.module';
import { MarketCuesModule } from '../market-cues/market-cues.module';
import { MarketCuesService } from '../market-cues/market-cues.service';

import { SentinelController } from './controllers/sentinel.controller';
import { OpenPositionsRepository } from './repositories/open-positions.repository';
import { SentinelVerdictRepository } from './repositories/sentinel-verdict.repository';
import { WatchedPositionRepository } from './repositories/watched-position.repository';
import { SentinelThesisRepository } from './repositories/sentinel-thesis.repository';
import { OPEN_POSITIONS, OI_WALL_SOURCE } from './ports/open-positions.port';
import { ENGINE_OWNERSHIP_PROBE, RosterService } from './services/roster.service';
import { TripwireService } from './services/tripwire.service';
import {
  CHART_CONTEXT_SHIM,
  ContextPacketService,
  NEWS_SHIM,
} from './services/context-packet.service';
import { ThesisService } from './services/thesis.service';
import { ANTHROPIC_CLIENT, SentinelAgentService } from './services/sentinel-agent.service';
import { OiWallSnapshotService } from './services/oi-wall-snapshot.service';
import { OiReadService } from './services/oi-read.service';
import { ZoneWatchService } from './zones/zone-watch.service';
import { EntryJudgeService } from './services/entry-judge.service';
import { MTF_BAR_HISTORY, MultiTimeframeReaderService } from './services/multi-timeframe-reader.service';
import { SentinelCycleService, TICK_SOURCE } from './services/sentinel-cycle.service';
import { SentinelRunnerService } from './services/sentinel-runner.service';
import { TickSensorBook } from './services/tick-sensor-book';
import { TickTripwireService } from './services/tick-tripwire.service';
import { HubTickStream } from './adapters/hub-tick-stream.adapter';
import { TICK_STREAM } from './ports/tick-stream.port';
import { EngineOwnershipAdapter } from './adapters/engine-ownership.adapter';
import { SentinelChartContextAdapter } from './adapters/chart-context.adapter';
import { ClaudeCliTransport } from './adapters/claude-cli.transport';
import { AiGatewayModule } from '../ai-gateway/ai-gateway.module';
import { AI_GATEWAY, type AiGateway } from '../ai-gateway/ai-gateway.service';
import { jobFor, SentinelGatewayTransport } from '../ai-gateway/sentinel/sentinel-gateway.transport';
import { AiCallRepository } from '../ai-gateway/audit/ai-call.repository';
import { aiCallsRecordingOn } from '../ai-gateway/audit/recorded-transport';
import { AI_HEALTH, aiHealthOf, directOrFailoverTransport } from '../ai-gateway/audit/failover-transport';
import { judgeTransportFrom, type MessagesTransport } from './services/llm-transport';
import { SentinelNewsAdapter } from './adapters/news.adapter';
import { SentinelOiWallSource } from './adapters/oi-wall.adapter';
import { SentinelTickSource } from './adapters/tick-source.adapter';
import { SentinelOvernightEvidenceAdapter } from './adapters/overnight-evidence.adapter';
import { OVERNIGHT_EVIDENCE } from './ports/overnight-evidence.port';
import { SCORECARD_PROVIDER } from './ports/scorecard.port';
import { NightAnalysisController } from './controllers/night-analysis.controller';
import { OvernightScorecardModule } from '../overnight-scorecard/overnight-scorecard.module';
import { ScorecardService } from '../overnight-scorecard/scorecard.service';
import { MACRO_CUES } from './ports/market-cues.port';
import { SentinelOvernightService } from './services/sentinel-overnight.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PrismaCandleRepo } from '../market-hub/candles/candle-repository';
import { EXIT_DISCIPLINE_CONFIG, parseExitDisciplineConfig, withSessionExitTuning, type ExitTuningReader } from '../exit-discipline/config';
import { SESSION_TUNING } from '../self-review/tuning/tunables';
import { REJUDGE_CONFIG, parseRejudgeConfig } from './services/rejudge-suppression';
import { EXIT_ATTEMPTS, FUTILE_REJUDGE_CONFIG, parseFutileRejudgeConfig } from './services/futile-rejudge';
import { isIntradayProduct, JUDGE_GATE_CONFIG, parseJudgeGateConfig } from './services/judge-gate';
import { PrismaExitAttemptReader } from './repositories/exit-attempt.reader';
import { MinuteBarsReader } from './adapters/minute-bars.reader';
import { NewsEventsCoreModule } from '../news-events/news-events-core.module';
import { NewsWatchBook } from './services/news-watch-book';
import { NewsWakeService } from './services/news-wake.service';
import { HighImpactNewsBook } from './services/high-impact-news-book';
import { NewsIndexModule } from '../news-events/index/news-index.module';
import { NewsIndexService } from '../news-events/index/news-index.service';
import { MarketEventsModule } from '../news-events/events/market-events.module';
import { EventsService } from '../news-events/events/events.service';
import { MbmModule } from '../mbm/mbm.module';
import { NEWS_INDEX } from './ports/news-index.port';
import { MARKET_EVENTS } from './ports/events.port';
import { PaperLookRepository } from './paper/paper-look.repository';
import { OWNER_ALERTS } from './ports/owner-alerts.port';
import { TelegramOwnerAlerts } from './adapters/owner-alert.telegram.adapter';
import { LADDER_PLANS } from './ports/ladder-plans.port';
import { PrismaLadderPlanReader } from './repositories/ladder-plan.reader';
import { parseLadderMode } from '../exit-discipline/target-ladder';
import { CLOSE_PRODUCTS } from './ports/close-products.port';
import { CloseProductBook } from '../intraday-carry/close-product-book';
import { ExitAuthorityModule } from '../exit-authority/exit-authority.module';
import { TRACKER_WAKE } from '../exit-authority/exit-authority.tokens';
import { HARD_LOSS_PROBE, type HardLossProbe } from '../exit-authority/services/escalation-runner.service';
import { ALARM_CHART_READER } from './services/alarm-chart';
import { alarmChartReaderFor } from './repositories/alarm-chart.reader';

/**
 * Trade Sentinel — Stage 0 (shadow). Watches open Angel One positions and
 * records the exits it WOULD have taken. It places no orders.
 *
 * READ THIS BEFORE STRENGTHENING THE CLAIM. `sentinel-cycle.service.spec.ts`
 * proves that no order-placing module is reachable by following imports from
 * `sentinel-cycle.service.ts`. That is the property, and it is a real one — it
 * is what makes shadow mode structural rather than a `dryRun` flag someone can
 * flip. It is NOT the claim that nothing in this module's injector can reach a
 * broker. It plainly can:
 *
 *   - `SentinelOiWallSource` -> `OiWallService` -> `OptionsChainService` -> feed
 *     -> `AngelOneAdapterService.placeOrder`;
 *   - `SentinelChartContextAdapter` and `SentinelTickSource` reach the same
 *     adapter through the signal-generator and market-data services.
 *
 * That is exactly what the ports are for. The cycle depends on `OiWallSource`,
 * `TickSource`, `ChartContextShim`, `NewsShim`, `OpenPositionsPort` and
 * `EngineOwnershipProbe` — six interfaces that between them expose seven
 * read-only methods (plus the news & events v2 readers `NewsIndexReader` and
 * `EventsReader`: synchronous in-memory `peek`s and an `onAdded` subscription,
 * none of which reaches a broker) — and THIS FILE is the only place the broker-capable
 * implementations behind them are named. A composition root is the correct home
 * for that edge, because it is the one file where a human decides what is wired
 * to what and a reviewer can see the whole decision at once. Adding an executor
 * would have to happen here, in the open.
 *
 * The interface-typed ports all need an explicit token: an interface erases at
 * runtime, so `design:paramtypes` emits `Object` and Nest cannot resolve the
 * parameter by type.
 */
@Module({
  imports: [
    OvernightScorecardModule,
    PrismaModule,
    // Instrument master (token/expiry/underlying resolution) for the tick source.
    MarketDataModule,
    // Level book (`SignalGeneratorService`, `LevelBookService`) and the OI walls.
    // `@Global`, but imported explicitly so the dependency is visible here.
    SignalGeneratorModule,
    NewsModule,
    // US closes/futures, FII/DII, FII index OI, GIFT Nifty, NSE pre-open — the
    // owner's own shadow sentinel only (free sources; see the module's note).
    // Off unless MARKET_CUES_ENABLED. Reaches no broker: HTTP to public endpoints.
    MarketCuesModule,
    // The AI gateway. Provides the ONE `ClaudeCliTransport` instance — shared by
    // the flag-off CLI binding below and the gateway's own CLI provider — and
    // the gateway the sentinel is served by when AI_GATEWAY_SENTINEL=true.
    AiGatewayModule,
    // News & events v2 config + singletons; HTTP/DB-free from here.
    NewsEventsCoreModule,
    // News & events v2 (docs/superpowers/specs/2026-10-16-news-events-design.md): the
    // in-memory news index and events calendar. HTTP to news/NSE/Yahoo and DB reads
    // live there; the cycle sees only the two ports below (NEWS_INDEX, MARKET_EVENTS).
    NewsIndexModule,
    MarketEventsModule,
    // MBM M3 (MBM_PACKET): the fail-open, cached market-behaviour client for the packet block.
    MbmModule,
    // Trade agent exit authority (2026-11-27): TRADE_ALARMS / AUTHORITY_STATE / TRADE_BRIEFS for the cycle, the
    // agent. Inert while TRADE_AGENT_AUTHORITY=off. The cycle sees only the port interfaces (the structural spec
    // still holds); the authority's own backstop exits go through its late-bound OWNER_EXIT (ManualExitService,
    // bound in SentinelExecutorModule), named there in the open, not here.
    ExitAuthorityModule,
  ],
  controllers: [SentinelController, NightAnalysisController],
  providers: [
    // Desk manager trades ride their own stop, not the flat HARD_LOSS_EXIT_RUPEES (desk-manager plan Task 7).
    PrismaManagerTrackers,
    { provide: MANAGER_TRACKERS, useExisting: PrismaManagerTrackers },
    {
      provide: ANTHROPIC_CLIENT,
      /**
       * WHICH TRANSPORT SERVES THE SENTINEL — `SENTINEL_JUDGE=api|cli`.
       *
       * `api` (the default) is the Anthropic API: schema-ENFORCED replies, typed
       * errors, prompt caching, billed per token. It is the only path that works
       * in a deployed container and the only one licensed to serve other
       * tenants.
       *
       * `cli` shells out to a local `claude -p` on the operator's own Claude
       * subscription. It exists because shadow mode produces hundreds of
       * high-effort Opus verdicts a day, which is real money on the API and
       * nothing on a subscription already paid for. It needs an interactive
       * OAuth session on the host, so it is for a developer's machine — see
       * `ClaudeCliTransport`'s class note for what it gives up.
       *
       * Anything other than `cli` resolves to `api`: a misspelt value must land
       * on the transport that works from configuration alone, not on the one
       * that works from a laptop.
       *
       * NEITHER CONSTRUCTION VALIDATES ITS CREDENTIALS. The SDK does not throw
       * on a missing ANTHROPIC_API_KEY — it fails on the first REQUEST, as an
       * API error both services already classify and degrade from; the CLI fails
       * the same way on an expired session. So a deploy with neither boots fine
       * and the sentinel simply records no verdicts, which is right for a
       * default-off feature. It is NOT a boot-time guarantee — do not read it as
       * one.
       *
       * `AI_GATEWAY_SENTINEL=true` (default OFF) serves the SAME calls through the
       * AI gateway instead (`SentinelGatewayTransport`): the same provider choice
       * (the gateway derives sentinel routes from `SENTINEL_JUDGE` with this very
       * `judgeTransportFrom`), the same request object, the same reply object, no
       * fallback — plus one `ai_calls` audit row per call and, on the API path,
       * the daily budget meter. Note the meter is a real gate: on the API it
       * REFUSES a call whose model has no entry in `config/ai-model-prices.json`
       * (e.g. an unpriced SENTINEL_MODEL_* override) or whose worst case would
       * cross AI_API_DAILY_CAP_INR, and the sentinel records that as no verdict.
       * `golden/sentinel-golden.spec.ts` proves the sentinel's observable
       * behaviour is otherwise identical. Any value other than `true` binds
       * exactly the pre-gateway factory, unchanged.
       *
       * RAW CALL LEDGER (flag off). The direct transport is wrapped in a
       * `RecordedTransport` that writes one `ai_calls` row per call (request and
       * reply text capped at ~60 KB each, CLI/API token usage, latency, error),
       * fire-and-forget: the provider, request and reply objects are unchanged.
       * `AI_CALLS_RECORD=off` binds exactly the unwrapped transport.
       *
       * ROUTE FAILOVER (2026-11-27, trade agent exit authority Task 2). `AI_FAILOVER=on` (default on
       * when TRADE_AGENT_AUTHORITY=live, else off) serves the direct path from `AI_FAILOVER_CHAIN`
       * (default vertex,cli; +api when ANTHROPIC_API_KEY is set) — one recorded transport per route,
       * the first answer wins, and SENTINEL_JUDGE is superseded by the chain. Off: exactly today's
       * transport. The gateway path (AI_GATEWAY_SENTINEL=true) is unchanged either way.
       */
      useFactory: (
        config: ConfigService,
        cli: ClaudeCliTransport,
        gateway: AiGateway,
        calls: AiCallRepository,
      ): MessagesTransport =>
        config.get<string>('AI_GATEWAY_SENTINEL')?.trim().toLowerCase() === 'true'
          ? new SentinelGatewayTransport(gateway)
          : directOrFailoverTransport({
              judge: judgeTransportFrom(config.get<string>('SENTINEL_JUDGE')),
              cli,
              apiKey: config.get<string>('ANTHROPIC_API_KEY'),
              record: aiCallsRecordingOn(config.get<string>('AI_CALLS_RECORD')),
              audit: calls,
              jobOf: jobFor,
              env: {
                AI_FAILOVER: config.get<string>('AI_FAILOVER'),
                AI_FAILOVER_CHAIN: config.get<string>('AI_FAILOVER_CHAIN'),
                TRADE_AGENT_AUTHORITY: config.get<string>('TRADE_AGENT_AUTHORITY'),
                ANTHROPIC_API_KEY: config.get<string>('ANTHROPIC_API_KEY'),
              },
              caller: 'sentinel',
            }),
      inject: [ConfigService, ClaudeCliTransport, AI_GATEWAY, AiCallRepository],
    },
    // AI_HEALTH (exit authority): the sentinel's failover instance — allDownSince() is the first time
    // every route failed, null once any answers. Failover off / gateway path: a stub that is never down.
    { provide: AI_HEALTH, useFactory: (client: MessagesTransport) => aiHealthOf(client), inject: [ANTHROPIC_CLIENT] },

    // Adapters — the narrow ports, bound to the real services.
    { provide: OPEN_POSITIONS, useClass: OpenPositionsRepository },
    { provide: ENGINE_OWNERSHIP_PROBE, useClass: EngineOwnershipAdapter },
    { provide: OI_WALL_SOURCE, useClass: SentinelOiWallSource },
    { provide: NEWS_SHIM, useClass: SentinelNewsAdapter },
    // Bound to the SAME instance the tick source injects by class, so the level
    // book is derived once per symbol per minute rather than twice.
    SentinelChartContextAdapter,
    { provide: CHART_CONTEXT_SHIM, useExisting: SentinelChartContextAdapter },
    { provide: TICK_SOURCE, useClass: SentinelTickSource },
    // Exit discipline (docs/superpowers/specs/2026-10-14-exit-discipline-design.md):
    // the parsed EXIT_DISCIPLINE_* config, and the candles_1m reader the tick
    // source measures the noise unit from — a DATABASE read, never a broker call.
    // 2026-11-05: floor arm/trail + spike-bank N may be self-review overrides, fixed per session (SESSION_TUNING).
    {
      provide: EXIT_DISCIPLINE_CONFIG,
      useFactory: (tuning?: ExitTuningReader) => withSessionExitTuning(parseExitDisciplineConfig(process.env), tuning),
      inject: [{ token: SESSION_TUNING, optional: true }],
    },
    // Re-judge suppression (default ON; SENTINEL_REJUDGE_SUPPRESSION=false rolls back).
    { provide: REJUDGE_CONFIG, useFactory: () => parseRejudgeConfig(process.env) },
    // Futile re-judge suppression (default ON; SENTINEL_FUTILE_REJUDGE_SUPPRESSION=false rolls back):
    // held positions (AI_AUTO_EXIT_HOLD) and exits that cannot run. The reader is a
    // READ-ONLY view of ai_exit_executions — no executor dependency, no broker.
    { provide: FUTILE_REJUDGE_CONFIG, useFactory: () => parseFutileRejudgeConfig(process.env) },
    { provide: EXIT_ATTEMPTS, useClass: PrismaExitAttemptReader },
    // Judge gate (default ON; SENTINEL_JUDGE_GATE=false rolls back): held positions
    // heartbeat-only (≤ 1 / 30 min), ≤ 1 judgement per position per
    // SENTINEL_MIN_JUDGE_INTERVAL_SEC (900) with safety bypasses, routine-wake tier
    // upgrade under risk, and the sinceLastVerdict packet delta (SENTINEL_PACKET_DELTA).
    { provide: JUDGE_GATE_CONFIG, useFactory: () => parseJudgeGateConfig(process.env) },
    // Owner alerts (SENTINEL_OWNER_ALERTS, default on): a Telegram message over the existing ops bot
    // for a LIVE cash position's square-off decision or EXIT_NOW, which nothing automatic carries out.
    // Bound for the live cycle only — the paper cycle is built without it, so paper never alerts.
    { provide: OWNER_ALERTS, useFactory: () => new TelegramOwnerAlerts(process.env) },
    // Target ladder for REAL positions (exit-discipline/target-ladder.ts; TARGET_LADDER=on|observe|off, default
    // on): live signal trades and the owner's manual F&O trades. A READ-ONLY view of signal_orders and of the
    // stops proposed on sentinel_verdicts. Bound for the live cycle only — the paper cycle is built without it.
    {
      provide: LADDER_PLANS,
      useFactory: (prisma: PrismaService) => {
        const mode = parseLadderMode(process.env.TARGET_LADDER);
        return mode === 'off' ? null : new PrismaLadderPlanReader(prisma, mode);
      },
      inject: [PrismaService],
    },
    {
      provide: MinuteBarsReader,
      useFactory: (prisma: PrismaService) => new MinuteBarsReader(new PrismaCandleRepo(prisma as never)),
      inject: [PrismaService],
    },
    // News, options-chain and market-data reads for the overnight review. Reaches
    // the broker through those services, exactly like the adapters above — so it
    // is bound here, behind `OvernightEvidenceSource`, and nowhere else.
    { provide: OVERNIGHT_EVIDENCE, useClass: SentinelOvernightEvidenceAdapter },
    // A position's latest scorecard for the overnight packet (SENTINEL_SCORECARD=on).
    // The no-op default answers "none" until the overnight-scorecard module's
    // ScorecardService is bound here instead (useExisting).
    // Overnight scorecard engine (stream B); latest() returns null unless SCORECARD_ENABLED=on.
    { provide: SCORECARD_PROVIDER, useExisting: ScorecardService },
    // The live packet's macro reads the market-cues CACHE through this port —
    // `peek`, no I/O. The overnight adapter reaches the same instance lazily.
    { provide: MACRO_CUES, useExisting: MarketCuesService },

    SentinelVerdictRepository,
    WatchedPositionRepository,
    SentinelThesisRepository,
    RosterService,
    TripwireService,
    ContextPacketService,
    // Correctness review F2/F3: the packet's flow.oiRead and indicators reads (optional deps there).
    OiReadService,
    MultiTimeframeReaderService,
    ZoneWatchService,
    // F3 broker history over the owner's session; the reader sees only the BarHistory port.
    { provide: MTF_BAR_HISTORY, useExisting: UserFeedManager },
    // F4 (2026-11-16): the AI entry judge the entry engine and the re-entry watch ask before opening.
    EntryJudgeService,
    ThesisService,
    SentinelAgentService,
    OiWallSnapshotService,
    SentinelCycleService,
    SentinelRunnerService,
    // Trade agent exit authority ports IMPLEMENTED here (ExitAuthorityModule's late-bound forwarders find them):
    // TRACKER_WAKE = the runner's per-tracker wake; HARD_LOSS_PROBE = the fast guard's hard-loss reading on a quick
    // price (the backstop's "still past the limit?"); ALARM_CHART_READER = closed 5m/15m bars + N15 for the alarm look.
    { provide: TRACKER_WAKE, useExisting: SentinelRunnerService },
    {
      provide: HARD_LOSS_PROBE,
      // productIntraday: the broker product the carry engine last read (CloseProductBook, ≤5 min old, else unknown) —
      // the deadline backstop does not sell a position converted to carry-forward.
      useFactory: (cycle: SentinelCycleService, products: CloseProductBook): HardLossProbe => ({
        stillPastLimit: (trackerId: string) => cycle.hardLossStillPast(trackerId),
        productIntraday: (trackerId: string) => {
          const p = products.productTypeOf(trackerId);
          return p === null ? null : isIntradayProduct(p);
        },
      }),
      inject: [SentinelCycleService, CloseProductBook],
    },
    { provide: ALARM_CHART_READER, useFactory: alarmChartReaderFor, inject: [PrismaService] },
    // Part B — tick-driven price sensors. The hub is reached ONLY through this
    // port binding (composition root), so the cycle's walk never reaches it.
    TickSensorBook,
    { provide: TICK_STREAM, useClass: HubTickStream },
    TickTripwireService,
    // After-close (15:45 NSE / 23:45 MCX) and pre-open (08:30) reviews, and the
    // 09:10 pre-open check (NSE F&O, on the pre-open IEP). Shadow only; shares
    // the cycle's judge cap. Off unless SENTINEL_SHADOW_ENABLED.
    SentinelOvernightService,
    // News & events v2: the packet, the tick source and the wake service read these
    // through type-only ports — `peek` is synchronous, no I/O. Bound HERE only.
    { provide: NEWS_INDEX, useExisting: NewsIndexService },
    { provide: MARKET_EVENTS, useExisting: EventsService },
    // News & events v2 push wakes. The index is reached ONLY through the NEWS_INDEX
    // port binding above; unbound, NewsWakeService subscribes to nothing.
    NewsWatchBook,
    NewsWakeService,
    // News impact: HIGH impacts ('news.impact.high') as one fresh headline per cluster for the news sensor.
    HighImpactNewsBook,
    // Paper exit shadow stage 2: the paper looks' table (read by the packet's memory block too).
    PaperLookRepository,
    // Intraday carry (2026-11-04): each open tracker's broker product + the CARRY/EXIT window, a
    // broker-free in-memory cache that IntradayCarryModule fills from warm position-book reads.
    { provide: CloseProductBook, useFactory: () => new CloseProductBook() },
    { provide: CLOSE_PRODUCTS, useExisting: CloseProductBook },
  ],
  // SentinelChartContextAdapter + NEWS_SHIM: read-only context blocks for the signal-trader judge.
  // The rest: the pieces PaperSentinelModule builds its second, paper-only cycle from — the same
  // sensors, packet, thesis, judge and configs as the live one.
  exports: [
    SentinelCycleService,
    SentinelRunnerService,
    SentinelChartContextAdapter,
    NEWS_SHIM,
    TripwireService,
    ContextPacketService,
    OiReadService,
    MultiTimeframeReaderService,
    ZoneWatchService,
    EntryJudgeService,
    ThesisService,
    SentinelAgentService,
    OiWallSnapshotService,
    PaperLookRepository,
    TICK_SOURCE,
    EXIT_DISCIPLINE_CONFIG,
    REJUDGE_CONFIG,
    FUTILE_REJUDGE_CONFIG,
    JUDGE_GATE_CONFIG,
    MARKET_EVENTS,
    CloseProductBook,
    AI_HEALTH,
  ],
})
export class TradeSentinelModule {}
