import { Inject, Logger, Module, Optional, type OnModuleInit, type Provider, type Type } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { CronRecorderService } from '../../common/job-registry/cron-recorder.service';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AiGatewayModule } from '../ai-gateway/ai-gateway.module';
import { DeskMarketAdapter } from '../desk-manager/adapters/desk-market.adapter';
import { DESK_OPS } from '../desk-manager/domain/desk.types';
import type { HubExchange } from '../market-hub/hub.types';
import { MarketHubService } from '../market-hub/market-hub.service';
import { SelfReviewRunService } from '../self-review/services/self-review-run.service';
import { TelegramListenerService } from '../telegram-reader/services/telegram-listener.service';
import { HEALTH_CONTRACTS, windowOpen } from './contracts';
import { CodeFixQueueController } from './controllers/code-fix-queue.controller';
import { opsDiagnoserProviders } from './diagnosis/ops-diagnosis.service';
import {
  JOB_TRIGGERS,
  OPS_DIAGNOSER,
  opsModeFrom,
  type HealthContract,
  type JobTriggers,
  type OpsDiagnoser,
  type OpsMode,
  type Repair,
} from './domain/ops.types';
import { OpsFixTokenGuard } from './guards/ops-fix-token.guard';
import { OPS_CONTRACTS, OPS_MODE, OPS_REPAIRS } from './ops-manager.tokens';
import { buildRepairs, type FeedResubscriber, type LevelReseeder, type SelfReviewRerunner, type StuckRowsDb, type TelegramReconnector } from './repairs';
import { RERUN_JOBS } from './repairs/rerun-job';
import { OpsRepository } from './repositories/ops.repository';
import { OpsDeskProvider } from './services/ops-desk.provider';
import { OpsLoopService } from './services/ops-loop.service';
import { OpsNotifyService } from './services/ops-notify.service';

/**
 * Every job_runs name a `rerun-job:<alias>` repair may trigger: the RERUN_JOBS candidates, flattened. Only names the
 * recorder also DISCOVERED are triggerable, so the live set is the four real jobs (hub-candle-fixup,
 * InstrumentMasterRefreshCron.refreshDaily, oi-history-backfill, BillingSweepService.runDailySweep).
 */
export const OPS_TRIGGER_ALLOWLIST: readonly string[] = [...new Set(Object.values(RERUN_JOBS).flat())];

/**
 * A provider owned by another feature module, looked up when a repair runs (ModuleRef, strict: false) instead of
 * imported: OpsManagerModule then imports no feature module, so it adds no module cycle and boots even when one of
 * them is absent. A missing provider throws → the repair's guard reports FAILED with the reason.
 */
function lazy<T>(ref: ModuleRef, cls: Type<T>): () => T {
  return () => {
    let v: T | undefined;
    try {
      v = ref.get(cls, { strict: false });
    } catch {
      v = undefined;
    }
    if (!v) throw new Error(`${cls.name} is not available in this app`);
    return v;
  };
}

const HUB_EXCHANGES: readonly HubExchange[] = ['NSE', 'BSE', 'NFO', 'BFO', 'MCX'];
const isHubExchange = (x: string): x is HubExchange => (HUB_EXCHANGES as readonly string[]).includes(x);

/** The repair allowlist with its real dependencies (Task 4's wiring list). */
export function opsRepairsFactory(ref: ModuleRef, repo: OpsRepository, prisma: PrismaService, triggers?: JobTriggers | null): Repair[] {
  const hub = lazy(ref, MarketHubService);
  const desk = lazy(ref, DeskMarketAdapter);
  const telegram = lazy(ref, TelegramListenerService);
  const selfReview = lazy(ref, SelfReviewRunService);
  const levels: LevelReseeder = { reseed: (u, n) => desk().reseed(u, n) };
  const tg: TelegramReconnector = {
    status: () => telegram().status(),
    restart: () => telegram().restart(),
    hasListenableSession: () => telegram().hasListenableSession(),
  };
  const feed: FeedResubscriber = {
    staleLines: () => hub().status()?.candles?.lines?.stale ?? [],
    // An exchange the hub does not stream cannot hold a live slot: nothing to re-send.
    ensureSubscribed: async (r) => (isHubExchange(r.exchange) ? hub().ensureSubscribed({ exchange: r.exchange, token: r.token }) : 'NOT_LIVE'),
  };
  const review: SelfReviewRerunner = { run: (now, trigger, opts) => selfReview().run(now, trigger, opts) };
  return buildRepairs({
    repo,
    windowOpen: (w, now) => windowOpen(w, now),
    triggers: triggers ?? undefined,
    levels,
    telegram: tg,
    hub: feed,
    selfReview: review,
    db: prisma as unknown as StuckRowsDb,
    candleFixup: (day) => hub().candleFixup(day),
  });
}

/**
 * The loop, or null when OPS_MANAGER=off: no instance means the scheduler finds no @Interval to mount, so `off` runs
 * nothing at all (no tick, no job_runs row, no heartbeat, no AI).
 */
export const opsLoopProvider: Provider = {
  provide: OpsLoopService,
  useFactory: (
    mode: OpsMode,
    repo: OpsRepository,
    notify: OpsNotifyService,
    prisma: PrismaService,
    contracts: HealthContract[],
    repairs: Repair[],
    diagnoser?: OpsDiagnoser,
  ): OpsLoopService | null => (mode === 'off' ? null : new OpsLoopService(repo, notify, prisma, mode, contracts, repairs, diagnoser)),
  inject: [OPS_MODE, OpsRepository, OpsNotifyService, PrismaService, OPS_CONTRACTS, OPS_REPAIRS, { token: OPS_DIAGNOSER, optional: true }],
};

/**
 * Ops manager (2026-11-29, docs/superpowers/specs/2026-11-29-ops-manager-design.md; runbook docs/runbooks/ops-manager.md):
 * watches every part of the app against health contracts, repairs from an allowlist, diagnoses with AI, queues code
 * fixes. Never touches trades, positions, exit authority, risk limits, env, config or schema.
 *
 * OPS_MANAGER = off (default) | observe | on.
 *  - off: no loop instance, no trigger allowlist; the code-fix queue routes stay 404 unless OPS_FIX_TOKEN_SHA256 is set.
 *  - observe: checks, incidents, heartbeat, pages, digest, AI diagnosis; NO repair ever runs.
 *  - on: observe + allowlisted repairs; the rerun-job names are allowlisted on the job recorder.
 *
 * Feature-module services the repairs need (market hub, desk adapter, telegram reader, self-review runner) are looked
 * up lazily through ModuleRef, never imported, so this module adds no module cycle.
 */
@Module({
  imports: [PrismaModule, AiGatewayModule],
  controllers: [CodeFixQueueController],
  providers: [
    OpsRepository,
    OpsNotifyService,
    OpsFixTokenGuard,
    { provide: OPS_MODE, useFactory: () => opsModeFrom(process.env.OPS_MANAGER) },
    { provide: OPS_CONTRACTS, useValue: HEALTH_CONTRACTS },
    {
      provide: OPS_REPAIRS,
      useFactory: opsRepairsFactory,
      inject: [ModuleRef, OpsRepository, PrismaService, { token: JOB_TRIGGERS, optional: true }],
    },
    ...opsDiagnoserProviders,
    opsLoopProvider,
    // The Supreme's read port (M2 Task 29): open TRADING incidents for the desk packet's health block. Read-only;
    // enabled() false and no DB read while OPS_MANAGER=off. DeskManagerModule imports this module for it.
    OpsDeskProvider,
    { provide: DESK_OPS, useExisting: OpsDeskProvider },
  ],
  exports: [OpsRepository, DESK_OPS],
})
export class OpsManagerModule implements OnModuleInit {
  private readonly logger = new Logger(OpsManagerModule.name);

  constructor(
    @Inject(OPS_MODE) private readonly mode: OpsMode,
    @Optional() private readonly recorder?: CronRecorderService,
  ) {}

  onModuleInit(): void {
    if (this.mode !== 'on') {
      this.logger.log(`OPS_MANAGER=${this.mode}: ${this.mode === 'off' ? 'nothing runs' : 'checks and diagnosis only, no repairs'}`);
      return;
    }
    // Only `on` runs repairs, so only `on` makes the rerun jobs triggerable (the recorder's allowlist is empty otherwise).
    if (this.recorder) this.recorder.setTriggerAllowlist([...OPS_TRIGGER_ALLOWLIST]);
    else this.logger.warn('OPS_MANAGER=on but the job recorder is absent: rerun-job repairs will SKIP (JOB_TRIGGERS not wired)');
    this.logger.log('OPS_MANAGER=on: checks, diagnosis and allowlisted repairs');
  }
}
