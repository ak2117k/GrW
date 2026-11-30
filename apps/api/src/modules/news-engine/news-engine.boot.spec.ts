import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test, type TestingModule } from '@nestjs/testing';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { PrismaService } from '../../common/prisma/prisma.service';
import { DeskManagerModule } from '../desk-manager/desk-manager.module';
import { DESK_NEWS } from '../desk-manager/domain/desk.types';
import { DeskStateRepository } from '../desk-manager/repositories/desk-state.repository';
import { DeskActionsService } from '../desk-manager/services/desk-actions.service';
import { DeskStateService } from '../desk-manager/services/desk-state.service';
import { SentinelCycleService } from '../trade-sentinel/services/sentinel-cycle.service';
import { TradeSentinelModule } from '../trade-sentinel/trade-sentinel.module';
import { NEWS_THREAD_AGENT_DATA, NEWS_THREAD_LLM, PrismaThreadAgentData, ThreadAgentService } from './agent/thread-agent.service';
import { NewsEngineController } from './controllers/news-engine.controller';
import { NEWS_DESK_EVENT_RISK, NewsDeskProvider } from './desk/news-desk.provider';
import { DeskEventRiskLines } from './event-risk/desk-event-risk.adapter';
import { EVENT_RISK_SOURCE, EventRiskShadowService, PrismaEventRiskSource } from './event-risk/event-risk-shadow.service';
import { CandleGradeMarket } from './grading/grade-market.adapter';
import { GraderService, NEWS_GRADE_MARKET, NEWS_GRADE_SOURCES, PrismaGradeSources, PrismaLiveLeadTrades } from './grading/grader.service';
import { KindStatusController, NewsEngineOwnerGuard } from './grading/kind-status.controller';
import { NEWS_LIVE_LEADS, PromotionService } from './grading/promotion';
import { HistoryService } from './market/history.service';
import { MarketCheckService } from './market/market-check.service';
import { NewsEngineModule } from './news-engine.module';
import { NEWS_CORROBORATOR, NEWS_ENGINE_MODE, NEWS_GRADER, NEWS_HISTORY, NEWS_KIND_STATUS, NEWS_MARKET_CHECK, NEWS_THREAD_AGENT, NEWS_THREADER } from './news-engine.tokens';
import { NewsEngineRepository } from './repositories/news-engine.repository';
import { NEWS_THREAD_WAKE_POSITIONS, NewsThreadWakeService, TrackerExposureReader } from './sentinel/news-thread-wake';
import { CorroboratorService } from './sources/corroboration';
import { SourceReliabilityService } from './sources/source-reliability.service';
import { ThreaderService } from './threading/threader.service';

/**
 * Boot proof for the Task 10 wiring: the REAL NewsEngineModule with its real imports (PrismaModule → a recording
 * fake client, the real AiGatewayModule with the shipped config) plus the app's ScheduleModule / EventEmitterModule /
 * global ConfigModule, so DI resolution and the scheduler's discovery of every news-engine @Cron are exercised. Fakes:
 * Prisma (every call recorded) and TradeSentinelModule (the sentinel's market/news/Redis stack; only its
 * SentinelCycleService — the shared CLI slot — is reached here, and never at boot).
 *
 * The desk side: DeskManagerModule's own metadata must import NewsEngineModule and bind DESK_NEWS → NewsDeskProvider;
 * that exact binding is then resolved next to the real DeskStateRepository, and the three desk consumers are checked
 * to inject DESK_NEWS.
 */
const NEWS_CRONS = [
  'news-engine-thread',
  'news-engine-source-reliability',
  'news-engine-agent',
  'news-engine-agent-presession',
  'news-engine-grade',
  'news-engine-event-risk',
  'news-engine-sentinel-wake',
];

/** A Prisma stand-in that answers every model method / raw query with empty results and records each call. */
function recordingPrisma() {
  const calls: string[] = [];
  const fn = (name: string) =>
    jest.fn(async (...args: unknown[]) => {
      calls.push(name);
      if (name.endsWith('.upsert') || name.endsWith('.create')) return { id: `id-${calls.length}`, ...((args[0] as { create?: object })?.create ?? {}) };
      if (name.endsWith('.findMany') || name === '$queryRaw' || name === '$queryRawUnsafe') return [];
      if (name.endsWith('.count')) return 0;
      return null;
    });
  const models = new Map<string, Record<string, jest.Mock>>();
  const prisma = new Proxy({} as Record<string, unknown>, {
    get(_t, key: string | symbol) {
      if (typeof key === 'symbol' || key === 'then') return undefined;
      if (key.startsWith('$')) {
        if (key === '$transaction') return jest.fn(async (x: unknown) => (typeof x === 'function' ? (x as (p: unknown) => unknown)(prisma) : Promise.all(x as unknown[])));
        if (!models.has(key)) models.set(key, { fn: fn(key) });
        return models.get(key)!.fn;
      }
      if (!models.has(key)) {
        models.set(
          key,
          new Proxy({} as Record<string, jest.Mock>, {
            get(m, method: string | symbol) {
              if (typeof method === 'symbol' || method === 'then') return undefined;
              m[method] ??= fn(`${key}.${method}`);
              return m[method];
            },
          }),
        );
      }
      return models.get(key);
    },
  });
  return { prisma, calls };
}

async function boot(mode: string | undefined, desk?: string) {
  if (mode === undefined) delete process.env.NEWS_ENGINE;
  else process.env.NEWS_ENGINE = mode;
  if (desk === undefined) delete process.env.NEWS_DESK;
  else process.env.NEWS_DESK = desk;
  const { prisma, calls } = recordingPrisma();
  @Global()
  @Module({ providers: [{ provide: PrismaService, useValue: prisma }], exports: [PrismaService] })
  class FakePrismaModule {}
  @Module({ providers: [{ provide: SentinelCycleService, useValue: {} }], exports: [SentinelCycleService] })
  class FakeTradeSentinelModule {}
  // The desk's exact DESK_NEWS binding, read from DeskManagerModule (not retyped here).
  const deskNews = (Reflect.getMetadata('providers', DeskManagerModule) as unknown[]).find((p) => (p as { provide?: unknown }).provide === DESK_NEWS);
  @Module({ imports: [NewsEngineModule], providers: [deskNews as never, DeskStateRepository], exports: [DeskStateRepository] })
  class DeskSliceModule {}
  const ref: TestingModule = await Test.createTestingModule({
    imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), ScheduleModule.forRoot(), EventEmitterModule.forRoot(), FakePrismaModule, NewsEngineModule, DeskSliceModule],
  })
    .overrideModule(PrismaModule)
    .useModule(FakePrismaModule)
    .overrideModule(TradeSentinelModule)
    .useModule(FakeTradeSentinelModule)
    .compile();
  await ref.init();
  return { ref, calls };
}

const SCHEDULED = [ThreaderService, SourceReliabilityService, ThreadAgentService, GraderService, EventRiskShadowService, NewsThreadWakeService] as const;

describe('NewsEngineModule wiring (boot proof)', () => {
  const saved = process.env.NEWS_ENGINE;
  const savedDesk = process.env.NEWS_DESK;
  let ref: TestingModule | undefined;
  afterEach(async () => {
    await ref?.close();
    ref = undefined;
    if (saved === undefined) delete process.env.NEWS_ENGINE;
    else process.env.NEWS_ENGINE = saved;
    if (savedDesk === undefined) delete process.env.NEWS_DESK;
    else process.env.NEWS_DESK = savedDesk;
  });

  it('NEWS_ENGINE unset: boots, no scheduled instance, no cron mounted, no DB read, desk port disabled', async () => {
    const b = await boot(undefined);
    ref = b.ref;
    expect(ref.get(NEWS_ENGINE_MODE)).toBe('off');
    for (const cls of SCHEDULED) expect(ref.get(cls, { strict: false })).toBeNull();
    for (const tok of [NEWS_THREADER, NEWS_THREAD_AGENT, NEWS_GRADER]) expect(ref.get(tok, { strict: false })).toBeNull();
    const jobs = [...ref.get(SchedulerRegistry).getCronJobs().keys()];
    expect(jobs.filter((j) => j.startsWith('news-engine'))).toEqual([]);
    expect(ref.get(SchedulerRegistry).getIntervals()).toEqual([]);
    // The desk sees the real provider through its own binding, and it is off: no block, no leads, no read.
    const news = ref.get(DeskStateRepository, { strict: false }) as unknown as { news?: NewsDeskProvider };
    expect(news.news).toBeInstanceOf(NewsDeskProvider);
    expect(news.news!.enabled()).toBe(false);
    expect(await news.news!.block(new Date(), ['NIFTY'])).toEqual({ views: [], eventRisk: [] });
    expect(await news.news!.leads(new Date(0), new Date())).toEqual([]);
    await new Promise((r) => setTimeout(r, 50));
    expect(b.calls).toEqual([]);
  });

  it('final fix I1: NEWS_ENGINE=shadow with NEWS_DESK unset: the engine runs but the desk port is disabled (no block, no leads, no news read)', async () => {
    const b = await boot('shadow');
    ref = b.ref;
    expect(ref.get(NEWS_ENGINE_MODE)).toBe('shadow');
    const news = (ref.get(DeskStateRepository, { strict: false }) as unknown as { news: NewsDeskProvider }).news;
    expect(news.enabled()).toBe(false);
    expect(await news.block(new Date(), ['NIFTY'])).toEqual({ views: [], eventRisk: [] });
    expect(await news.leads(new Date(0), new Date())).toEqual([]);
  });

  it('NEWS_ENGINE=shadow + NEWS_DESK=on: every service and port resolves to its real implementation; all 7 crons mount; sources seeded', async () => {
    const b = await boot('shadow', 'on');
    ref = b.ref;
    expect(ref.get(NEWS_ENGINE_MODE)).toBe('shadow');
    for (const cls of SCHEDULED) expect(ref.get(cls, { strict: false })).toBeInstanceOf(cls);
    expect(ref.get(NEWS_THREADER, { strict: false })).toBe(ref.get(ThreaderService, { strict: false }));
    expect(ref.get(NEWS_THREAD_AGENT, { strict: false })).toBe(ref.get(ThreadAgentService, { strict: false }));
    expect(ref.get(NEWS_GRADER, { strict: false })).toBe(ref.get(GraderService, { strict: false }));
    const jobs = [...ref.get(SchedulerRegistry).getCronJobs().keys()];
    expect(jobs.filter((j) => j.startsWith('news-engine')).sort()).toEqual([...NEWS_CRONS].sort());
    const s = { strict: false };
    expect(ref.get(NEWS_CORROBORATOR, s)).toBeInstanceOf(CorroboratorService);
    expect(ref.get(NEWS_MARKET_CHECK, s)).toBeInstanceOf(MarketCheckService);
    expect(ref.get(NEWS_HISTORY, s)).toBeInstanceOf(HistoryService);
    expect(ref.get(NEWS_THREAD_AGENT_DATA, s)).toBeInstanceOf(PrismaThreadAgentData);
    expect(typeof (ref.get(NEWS_THREAD_LLM, s) as { messages?: { create?: unknown } }).messages?.create).toBe('function');
    expect(ref.get(NEWS_GRADE_MARKET, s)).toBeInstanceOf(CandleGradeMarket);
    expect(ref.get(NEWS_GRADE_SOURCES, s)).toBeInstanceOf(PrismaGradeSources);
    expect(ref.get(NEWS_LIVE_LEADS, s)).toBeInstanceOf(PrismaLiveLeadTrades);
    expect(ref.get(NEWS_KIND_STATUS, s)).toBeInstanceOf(PromotionService);
    expect(ref.get(EVENT_RISK_SOURCE, s)).toBeInstanceOf(PrismaEventRiskSource);
    expect(ref.get(NEWS_DESK_EVENT_RISK, s)).toBeInstanceOf(DeskEventRiskLines);
    expect(ref.get(NEWS_THREAD_WAKE_POSITIONS, s)).toBeInstanceOf(TrackerExposureReader);
    expect(ref.get(NewsEngineController, s)).toBeInstanceOf(NewsEngineController);
    expect(ref.get(KindStatusController, s)).toBeInstanceOf(KindStatusController);
    expect(ref.get(NewsEngineOwnerGuard, s)).toBeInstanceOf(NewsEngineOwnerGuard);
    expect(ref.get(NewsEngineRepository, s)).toBeInstanceOf(NewsEngineRepository);
    // The desk provider is on and reaches the event-risk lines (Task 8 rule over market_events).
    const desk = (ref.get(DeskStateRepository, s) as unknown as { news: NewsDeskProvider }).news;
    expect(desk.enabled()).toBe(true);
    // final fix I4: the thread agent's data reader has the grading price lines.
    expect((ref.get(NEWS_THREAD_AGENT_DATA, s) as unknown as { gradeMarket: unknown }).gradeMarket).toBe(ref.get(CandleGradeMarket, s));
    expect((desk as unknown as { eventRisk: unknown }).eventRisk).toBe(ref.get(NEWS_DESK_EVENT_RISK, s));
    // Boot seeds the source registry (idempotent upserts by name), and reads nothing else.
    await new Promise((r) => setTimeout(r, 50));
    expect(b.calls.length).toBeGreaterThan(0);
    expect(b.calls.every((c) => c === 'newsSource.upsert')).toBe(true);
  });
});

describe('DeskManagerModule DESK_NEWS wiring (metadata)', () => {
  it('imports NewsEngineModule and binds DESK_NEWS → NewsDeskProvider', () => {
    expect(Reflect.getMetadata('imports', DeskManagerModule)).toContain(NewsEngineModule);
    expect(Reflect.getMetadata('providers', DeskManagerModule)).toContainEqual({ provide: DESK_NEWS, useExisting: NewsDeskProvider });
    expect(Reflect.getMetadata('exports', NewsEngineModule)).toContain(NewsDeskProvider);
  });

  it('DeskStateRepository, DeskStateService and DeskActionsService all inject DESK_NEWS (unbound in actions ⇒ every news OPEN refused)', () => {
    for (const cls of [DeskStateRepository, DeskStateService, DeskActionsService]) {
      const tokens = ((Reflect.getMetadata('self:paramtypes', cls) as Array<{ param: unknown }> | undefined) ?? []).map((m) => m.param);
      expect(tokens).toContain(DESK_NEWS);
    }
  });
});
