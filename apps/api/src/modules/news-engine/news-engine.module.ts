import { Inject, Logger, Module, type OnModuleInit, type Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AiGatewayModule } from '../ai-gateway/ai-gateway.module';
import type { MessagesTransport } from '../ai-gateway/transport.types';
import type { SessionClock } from '../market-hub/session-clock';
import { TradeSentinelModule } from '../trade-sentinel/trade-sentinel.module';
import {
  NEWS_THREAD_AGENT_DATA,
  NEWS_THREAD_LLM,
  newsThreadLlmProvider,
  PrismaThreadAgentData,
  ThreadAgentService,
  type ThreadAgentData,
  type ThreadCorroborator,
  type ThreadHistory,
  type ThreadMarketCheck,
} from './agent/thread-agent.service';
import { NewsEngineController } from './controllers/news-engine.controller';
import { NEWS_DESK_EVENT_RISK, NewsDeskProvider } from './desk/news-desk.provider';
import { newsDeskModeFrom, newsEngineModeFrom, type NewsDeskMode, type NewsEngineMode } from './domain/news-engine.types';
import { DeskEventRiskLines } from './event-risk/desk-event-risk.adapter';
import { EVENT_RISK_NOW, EVENT_RISK_SOURCE, EventRiskShadowService, PrismaEventRiskSource, type EventRiskSource } from './event-risk/event-risk-shadow.service';
import { CandleGradeMarket } from './grading/grade-market.adapter';
import { GraderService, NEWS_GRADE_CLOCK, NEWS_GRADE_MARKET, NEWS_GRADE_SOURCES, PrismaGradeSources, PrismaLiveLeadTrades, type GradeMarket, type GradeSources } from './grading/grader.service';
import { KindStatusController, NewsEngineOwnerGuard } from './grading/kind-status.controller';
import { NEWS_LIVE_LEADS, PromotionService } from './grading/promotion';
import { HistoryService } from './market/history.service';
import { MarketCheckService } from './market/market-check.service';
import { NEWS_CORROBORATOR, NEWS_DESK_MODE, NEWS_ENGINE_MODE, NEWS_PRICE_LINES, NEWS_GRADER, NEWS_HISTORY, NEWS_KIND_STATUS, NEWS_MARKET_CHECK, NEWS_THREAD_AGENT, NEWS_THREADER } from './news-engine.tokens';
import { NewsEngineRepository } from './repositories/news-engine.repository';
import { NEWS_THREAD_WAKE_POSITIONS, NewsThreadWakeService, TrackerExposureReader, type OpenExposureReader } from './sentinel/news-thread-wake';
import { CorroboratorService } from './sources/corroboration';
import { ensureSourcesSeeded } from './sources/source-registry';
import { SourceReliabilityService } from './sources/source-reliability.service';
import { ClaimExtractorService } from './threading/claim-extractor.service';
import { NEWS_THREADING_STORE, PrismaThreadingStore, ThreaderService, type ThreadingStore } from './threading/threader.service';

/** NEWS_ENGINE parsed once at boot (unset / unknown → off). */
export const newsEngineModeProvider: Provider = {
  provide: NEWS_ENGINE_MODE,
  useFactory: (): NewsEngineMode => newsEngineModeFrom(process.env.NEWS_ENGINE),
};

/** NEWS_DESK parsed once at boot (only `on` is on; unset / unknown → off): does the desk manager see news? */
export const newsDeskModeProvider: Provider = {
  provide: NEWS_DESK_MODE,
  useFactory: (): NewsDeskMode => newsDeskModeFrom(process.env.NEWS_DESK),
};

const off = (mode: NewsEngineMode) => mode === 'off';

/**
 * The scheduled services (every @Cron in the news engine) as factories that return null while NEWS_ENGINE=off — no
 * instance, so the scheduler mounts nothing (ops-manager pattern). Their token aliases (NEWS_THREADER, NEWS_GRADER,
 * NEWS_THREAD_AGENT) are then null too.
 */
export const newsEngineScheduledProviders: Provider[] = [
  {
    provide: ThreaderService,
    useFactory: (mode: NewsEngineMode, repo: NewsEngineRepository, claims: ClaimExtractorService, store: ThreadingStore) =>
      off(mode) ? null : new ThreaderService(repo, claims, store, mode),
    inject: [NEWS_ENGINE_MODE, NewsEngineRepository, ClaimExtractorService, NEWS_THREADING_STORE],
  },
  {
    provide: SourceReliabilityService,
    useFactory: (mode: NewsEngineMode, repo: NewsEngineRepository, prisma: PrismaService) => (off(mode) ? null : new SourceReliabilityService(repo, prisma, mode)),
    inject: [NEWS_ENGINE_MODE, NewsEngineRepository, PrismaService],
  },
  {
    provide: ThreadAgentService,
    useFactory: (
      mode: NewsEngineMode,
      repo: NewsEngineRepository,
      llm: MessagesTransport,
      corroborator: ThreadCorroborator,
      market: ThreadMarketCheck,
      history: ThreadHistory,
      data: ThreadAgentData,
      config?: ConfigService,
    ) => (off(mode) ? null : new ThreadAgentService(repo, llm, corroborator, market, history, data, mode, config)),
    inject: [
      NEWS_ENGINE_MODE,
      NewsEngineRepository,
      NEWS_THREAD_LLM,
      NEWS_CORROBORATOR,
      NEWS_MARKET_CHECK,
      NEWS_HISTORY,
      NEWS_THREAD_AGENT_DATA,
      { token: ConfigService, optional: true },
    ],
  },
  {
    provide: GraderService,
    useFactory: (mode: NewsEngineMode, repo: NewsEngineRepository, market: GradeMarket, sources: GradeSources, promotion: PromotionService, clock?: SessionClock) =>
      off(mode) ? null : new GraderService(repo, mode, market, sources, promotion, clock),
    inject: [NEWS_ENGINE_MODE, NewsEngineRepository, NEWS_GRADE_MARKET, NEWS_GRADE_SOURCES, PromotionService, { token: NEWS_GRADE_CLOCK, optional: true }],
  },
  {
    provide: EventRiskShadowService,
    useFactory: (mode: NewsEngineMode, repo: NewsEngineRepository, source: EventRiskSource, nowFn?: () => Date) =>
      off(mode) ? null : new EventRiskShadowService(mode, repo, source, nowFn),
    inject: [NEWS_ENGINE_MODE, NewsEngineRepository, EVENT_RISK_SOURCE, { token: EVENT_RISK_NOW, optional: true }],
  },
  {
    provide: NewsThreadWakeService,
    useFactory: (mode: NewsEngineMode, repo: NewsEngineRepository, positions: OpenExposureReader, events?: EventEmitter2) =>
      off(mode) ? null : new NewsThreadWakeService(repo, mode, positions, events),
    inject: [NEWS_ENGINE_MODE, NewsEngineRepository, NEWS_THREAD_WAKE_POSITIONS, { token: EventEmitter2, optional: true }],
  },
  { provide: NEWS_THREADER, useExisting: ThreaderService },
  { provide: NEWS_THREAD_AGENT, useExisting: ThreadAgentService },
  { provide: NEWS_GRADER, useExisting: GraderService },
];

/**
 * News engine (2026-11-29, docs/superpowers/specs/2026-11-29-news-engine-design.md, plan
 * docs/superpowers/plans/2026-11-29-news-engine.md, runbook docs/runbooks/news-engine.md): story threads with
 * corroboration, event link, market check and history feed an AI view with a probability per tradeable underlying;
 * every view is graded at its horizon end and each kind of news earns context → paper → live by evidence.
 *
 * NEWS_ENGINE = off (default) | shadow | on.
 *  - off: nothing runs — no scheduled instance (null providers), no AI call, no desk block (NewsDeskProvider.enabled()
 *    false → the packet and prompt are byte-identical), no source seeding, no row written. The read API answers
 *    (mode 'off'); the stateless helpers below are constructed but never called.
 *  - shadow: threads, views, grading, calibration, event-risk shadow — no trades. The desk sees nothing unless
 *    NEWS_DESK=on (then the `news` block + news leads as context and the NEWS prompt section).
 *  - on: shadow + paper trades for kinds in `paper`, live eligibility for kinds in `live`.
 *
 * Other modules' services (DeskMarketAdapter, NewsImpactRepository, SETUP_WATCH_MARKET, SIGNAL_INFO_BARS) are looked
 * up lazily through ModuleRef by MarketCheckService / CandleGradeMarket, so this module imports no trading module and
 * DeskManagerModule can import it (DESK_NEWS) without a cycle.
 */
@Module({
  imports: [PrismaModule, AiGatewayModule, TradeSentinelModule],
  controllers: [NewsEngineController, KindStatusController],
  providers: [
    newsEngineModeProvider,
    newsDeskModeProvider,
    NewsEngineRepository,
    // Threading (T2)
    PrismaThreadingStore,
    { provide: NEWS_THREADING_STORE, useExisting: PrismaThreadingStore },
    ClaimExtractorService,
    // Sources (T3)
    CorroboratorService,
    { provide: NEWS_CORROBORATOR, useExisting: CorroboratorService },
    // Market check + history (T4)
    MarketCheckService,
    { provide: NEWS_MARKET_CHECK, useExisting: MarketCheckService },
    HistoryService,
    { provide: NEWS_HISTORY, useExisting: HistoryService },
    // Thread agent (T5)
    PrismaThreadAgentData,
    { provide: NEWS_THREAD_AGENT_DATA, useExisting: PrismaThreadAgentData },
    newsThreadLlmProvider,
    // Grading + promotion (T6)
    CandleGradeMarket,
    { provide: NEWS_GRADE_MARKET, useExisting: CandleGradeMarket },
    { provide: NEWS_PRICE_LINES, useExisting: CandleGradeMarket },
    PrismaGradeSources,
    { provide: NEWS_GRADE_SOURCES, useExisting: PrismaGradeSources },
    PrismaLiveLeadTrades,
    { provide: NEWS_LIVE_LEADS, useExisting: PrismaLiveLeadTrades },
    PromotionService,
    { provide: NEWS_KIND_STATUS, useExisting: PromotionService },
    NewsEngineOwnerGuard,
    // Event risk (T8) + its desk lines
    PrismaEventRiskSource,
    { provide: EVENT_RISK_SOURCE, useExisting: PrismaEventRiskSource },
    DeskEventRiskLines,
    { provide: NEWS_DESK_EVENT_RISK, useExisting: DeskEventRiskLines },
    // Desk (T7): bound as DESK_NEWS by DeskManagerModule
    NewsDeskProvider,
    // Sentinel wake (T9)
    TrackerExposureReader,
    { provide: NEWS_THREAD_WAKE_POSITIONS, useExisting: TrackerExposureReader },
    ...newsEngineScheduledProviders,
  ],
  exports: [NEWS_ENGINE_MODE, NewsEngineRepository, NewsDeskProvider],
})
export class NewsEngineModule implements OnModuleInit {
  private readonly logger = new Logger(NewsEngineModule.name);

  constructor(
    @Inject(NEWS_ENGINE_MODE) private readonly mode: NewsEngineMode,
    private readonly repo: NewsEngineRepository,
  ) {}

  onModuleInit(): void {
    this.logger.log(
      `NEWS_ENGINE=${this.mode}: ${this.mode === 'off' ? 'nothing runs' : this.mode === 'shadow' ? 'threads, views and grading as context only, no trades' : 'shadow + paper/live by kind'}`,
    );
    if (off(this.mode)) return;
    // The source registry on day one (idempotent; a learned reliability survives), so source_id resolves at once.
    void ensureSourcesSeeded(this.repo).catch((e: unknown) => this.logger.warn(`news source seeding failed (retried on next use): ${e instanceof Error ? e.message : String(e)}`));
  }
}
