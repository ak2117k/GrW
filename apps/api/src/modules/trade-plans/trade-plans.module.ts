import { Module, type Provider } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CronLeaseService } from '../../common/cron-lease/cron-lease.service';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { PrismaService } from '../../common/prisma/prisma.service';
import { bootJobsEnabled } from '../../common/utils/boot-jobs';
import { AiGatewayModule } from '../ai-gateway/ai-gateway.module';
import { AiSetupsModule } from '../ai-setups/ai-setups.module';
import { EntryEngineRepository } from '../entry-engine/entry-engine.repository';
import { ExitAuthorityModule } from '../exit-authority/exit-authority.module';
import { AUTHORITY_STATE, TRADE_ALARMS } from '../exit-authority/exit-authority.tokens';
import { GateGradesModule } from '../gate-grades/gate-grades.module';
import { GateBlockRepository } from '../gate-grades/gate-block.repository';
import { SentinelExecutorModule } from '../sentinel-executor/sentinel-executor.module';
import { OwnerBrokerSessionProvider } from '../sentinel-executor/services/owner-broker-session.provider';
import { SignalTraderRepository } from '../signal-trader/repositories/signal-trader.repository';
import { SIGNAL_QUOTES } from '../signal-trader/services/signal-trader.service';
import { SignalTraderModule } from '../signal-trader/signal-trader.module';
import { TradeSentinelModule } from '../trade-sentinel/trade-sentinel.module';
import { TradeTrackerModule } from '../trade-tracker/trade-tracker.module';
import { TradeTrackerService } from '../trade-tracker/services/trade-tracker.service';
import { OwnerOrdersAdapter } from './adapters/owner-orders.adapter';
import { PlanCoreModule } from './plan-core.module';
import { TradePlanRepository } from './repositories/trade-plan.repository';
import { PlanActuator } from './services/plan-actuator.service';
import { PlanAddService } from './services/plan-add.service';
import { PlanAdoptionService } from './services/plan-adoption.service';
import { PlanAgentLlmService } from './services/plan-agent-llm.service';
import { PLAN_GRADE_ALERT, PLAN_GRADE_NOW, PlanGradeCron } from './services/plan-grade.cron';
import { PlanHandoffService } from './services/plan-handoff.service';
import { PlanLookService } from './services/plan-look.service';
import { planNewsReporterProvider } from './services/plan-news-reporter.service';
import { PLAN_RECOVERY_ALERT, PlanRecoveryService } from './services/plan-recovery.service';
import { PlanReentryService } from './services/plan-reentry.service';
import { PLAN_SCHEDULER_CLOCK, PlanSchedulerService } from './services/plan-scheduler.service';
import { PlanStore } from './services/plan-store.service';
import type { TradePlansConfig } from './trade-plans.config';
import { OWNER_ORDERS, PLAN_ADD, PLAN_REENTRY, TRADE_PLANS_CONFIG } from './trade-plans.tokens';

const opt = (token: unknown) => ({ token: token as never, optional: true });

/**
 * The plan actuator. A factory because its PlanStore parameter is typed Pick<> (emits `Object` metadata — Nest would
 * never inject it and every ADD refusal would leave the pending ADD unresolved).
 */
export const planActuatorProvider: Provider = {
  provide: PlanActuator,
  useFactory: (repo: TradePlanRepository, prisma: PrismaService, cfg: TradePlansConfig, alarms?: never, authority?: never, quotes?: never, owner?: never, store?: PlanStore, reentry?: never, add?: never) =>
    new PlanActuator(repo, prisma, cfg, alarms ?? null, authority ?? null, quotes ?? null, owner ?? null, store ?? null, reentry ?? null, add ?? null),
  inject: [TradePlanRepository, PrismaService, TRADE_PLANS_CONFIG, opt(TRADE_ALARMS), opt(AUTHORITY_STATE), opt(SIGNAL_QUOTES), opt(OWNER_ORDERS), PlanStore, opt(PLAN_REENTRY), opt(PLAN_ADD)],
};

/*
 * SINGLE-PROCESS JOBS (carry: never in the AI-agent containers). The adoption sweep, boot recovery + silent-plan check,
 * the 15m scheduler and the nightly grade exist only in the main grw-api process: the agent containers run
 * `node dist/agents/main.js`, which boots no Nest module at all; a BOOT_JOBS=false process (one-shot scripts) gets none of the
 * four (and no ScheduleModule, see schedulingImports); the scheduler and the grade additionally hold a Redis cron lease (runExclusiveFailClosed) under their named crons.
 * With TRADE_PLANS=off (the default) none of the four is even instantiated: no timer, no cron, no event listener, no
 * job_runs row, no DB read, no log line — exactly today's app.
 */
const plansOn = (cfg: TradePlansConfig) => cfg.mode !== 'off';

export const planAdoptionProvider: Provider = {
  provide: PlanAdoptionService,
  useFactory: (repo: TradePlanRepository, store: PlanStore, prisma: PrismaService, cfg: TradePlansConfig, handoff?: PlanHandoffService, trackers?: TradeTrackerService, sessions?: OwnerBrokerSessionProvider, events?: EventEmitter2) =>
    plansOn(cfg) && bootJobsEnabled() ? new PlanAdoptionService(repo, store, prisma, cfg, handoff, trackers, sessions, events) : null,
  inject: [TradePlanRepository, PlanStore, PrismaService, TRADE_PLANS_CONFIG, opt(PlanHandoffService), opt(TradeTrackerService), opt(OwnerBrokerSessionProvider), opt(EventEmitter2)],
};

export const planRecoveryProvider: Provider = {
  provide: PlanRecoveryService,
  useFactory: (repo: TradePlanRepository, store: PlanStore, cfg: TradePlansConfig, prisma: PrismaService, looks: PlanLookService, actuator: PlanActuator, alert?: never, sessions?: OwnerBrokerSessionProvider) =>
    plansOn(cfg) && bootJobsEnabled() ? new PlanRecoveryService(repo, store, cfg, prisma, looks, actuator, alert ?? null, sessions ?? null) : null,
  inject: [TradePlanRepository, PlanStore, TRADE_PLANS_CONFIG, PrismaService, PlanLookService, PlanActuator, opt(PLAN_RECOVERY_ALERT), opt(OwnerBrokerSessionProvider)],
};

export const planSchedulerProvider: Provider = {
  provide: PlanSchedulerService,
  useFactory: (
    repo: TradePlanRepository,
    store: PlanStore,
    cfg: TradePlansConfig,
    looks: PlanLookService,
    actuator: PlanActuator,
    reentry?: never,
    add?: never,
    lease?: CronLeaseService,
    prisma?: PrismaService,
    clock?: never,
    sessions?: OwnerBrokerSessionProvider,
  ) =>
    plansOn(cfg) && bootJobsEnabled()
      ? new PlanSchedulerService(repo, store, cfg, looks, actuator, reentry ?? null, add ?? null, lease ?? null, prisma ?? null, clock ?? null, sessions ?? null)
      : null,
  inject: [TradePlanRepository, PlanStore, TRADE_PLANS_CONFIG, PlanLookService, PlanActuator, opt(PLAN_REENTRY), opt(PLAN_ADD), opt(CronLeaseService), PrismaService, opt(PLAN_SCHEDULER_CLOCK), opt(OwnerBrokerSessionProvider)],
};

export const planGradeProvider: Provider = {
  provide: PlanGradeCron,
  useFactory: (repo: TradePlanRepository, prisma: PrismaService, cfg: TradePlansConfig, gateBlocks?: GateBlockRepository, lease?: CronLeaseService, nowFn?: never, alert?: never) =>
    plansOn(cfg) && bootJobsEnabled() ? new PlanGradeCron(repo, prisma, cfg, gateBlocks ?? null, lease ?? null, nowFn ?? null, alert ?? null) : null,
  inject: [TradePlanRepository, PrismaService, TRADE_PLANS_CONFIG, opt(GateBlockRepository), opt(CronLeaseService), opt(PLAN_GRADE_NOW), opt(PLAN_GRADE_ALERT)],
};

/**
 * TRADE PLANS (M1, spec docs/superpowers/specs/2026-11-30-supreme-trader-design.md): the per-plan agent — the 15m
 * look (model call on the trading agent, job trade.plan), the actuator, plan re-entries, adoption of every open
 * tracker, boot recovery, the 15m scheduler and the nightly grade. The order-path pieces (config, repository, store,
 * fill hand-off, the Supreme's provider) live in PlanCoreModule, imported by the order path; this module imports the
 * order path (SignalTraderModule: SignalExecutorService, SIGNAL_QUOTES) and never the other way round — no module cycle.
 *
 * Flags: TRADE_PLANS=off|shadow|on, TRADE_PLAN_ADD=off|paper|on, TRADE_PLAN_REENTRY=off|paper|on — all default off.
 * Off: the four background jobs are not instantiated (see above) and every other provider is inert (each re-checks the
 * flag before any read or write). PLAN_ADD (Task 30) → PlanAddService: TRADE_PLAN_ADD unset/off → every add is
 * REFUSED ADD_OFF (with TRADE_PLANS off too: no read, no write).
 * The plan re-entry's and the plan ADD's live orders go through SignalExecutorService.place() — desk guard, the one order
 * gate, kill switch and LIVE_TRADING_ENABLED all stay in front of them.
 */
@Module({
  imports: [
    PrismaModule,
    PlanCoreModule,
    // SignalExecutorService + SIGNAL_QUOTES (plan re-entry orders and quotes).
    SignalTraderModule,
    // SentinelCycleService (the plan agent's look transport), ContextPacketService (market read).
    TradeSentinelModule,
    // TRADE_ALARMS / AUTHORITY_STATE: live EXIT / BOOK become SUPREME_EXIT alarms; ARM_SL needs the authority state.
    ExitAuthorityModule,
    // GateBlockRepository: every refused plan decision / order is a gate_block_grades row (M0).
    GateGradesModule,
    // ClaudeCliTransport + AiCallRepository for the plan agent's model call.
    AiGatewayModule,
    // SETUP_WATCH_MARKET: instrument master, underlying refs and LTPs for looks and re-entries.
    AiSetupsModule,
    // OwnerBrokerSessionProvider: the owner's BORROWED broker session (order book reads; never a second login).
    SentinelExecutorModule,
    // TradeTrackerService: adoption reacts to open-set changes.
    TradeTrackerModule,
  ],
  providers: [
    OwnerOrdersAdapter,
    { provide: OWNER_ORDERS, useExisting: OwnerOrdersAdapter },
    // Stateless Prisma readers, provided here as the re-entry watch and gate grades do (no module changes its exports).
    EntryEngineRepository,
    SignalTraderRepository,
    PlanAgentLlmService,
    planActuatorProvider,
    PlanLookService,
    PlanReentryService,
    { provide: PLAN_REENTRY, useExisting: PlanReentryService },
    // M1 Task 30: adding a lot to a winning plan (TRADE_PLAN_ADD=off|paper|on, default off).
    PlanAddService,
    { provide: PLAN_ADD, useExisting: PlanAddService },
    planAdoptionProvider,
    planRecoveryProvider,
    planSchedulerProvider,
    planGradeProvider,
    // M2 Task 28: news views REPORT into the plans they touch. null unless NEWS_ENGINE and TRADE_PLANS are both not off (BOOT_JOBS process only).
    planNewsReporterProvider,
  ],
  exports: [PlanLookService, PlanActuator, PLAN_REENTRY, OWNER_ORDERS],
})
export class TradePlansModule {}
