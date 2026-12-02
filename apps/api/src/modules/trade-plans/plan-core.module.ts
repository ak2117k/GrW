import { Logger, Module, type Provider } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaModule } from '../../common/prisma/prisma.module';
import type { PlanEffect } from './domain/plan-transitions';
import type { TradePlanRow } from './domain/plan.types';
import { TradePlanRepository } from './repositories/trade-plan.repository';
import { PlanActuator, type ActContext, type ActResult } from './services/plan-actuator.service';
import { PlanDeskProvider } from './services/plan-desk.provider';
import { PlanHandoffService } from './services/plan-handoff.service';
import { PlanStore } from './services/plan-store.service';
import { parseTradePlansConfig, type TradePlansConfig } from './trade-plans.config';
import { PLAN_DESK, PLAN_GATE_READER, PLAN_HANDOFF, PLAN_OWNERSHIP, TRADE_PLANS_CONFIG } from './trade-plans.tokens';

const log = new Logger('PlanCoreModule');

/** TRADE_PLANS* parsed once per process. Problems (bad values, a cap clamped) are logged once — none with every flag unset. */
export const tradePlansConfigProvider: Provider = {
  provide: TRADE_PLANS_CONFIG,
  useFactory: (): TradePlansConfig => {
    const cfg = parseTradePlansConfig(process.env);
    for (const p of cfg.problems) log.warn(`[trade-plans] config: ${p}`);
    return cfg;
  },
};

/**
 * The Supreme's ARM_SL goes to the PlanActuator, which lives in TradePlansModule (it needs the exit authority, the
 * signal quotes and the re-entry port — the order path must never import those through this module). Bound late:
 * found on first use anywhere in the app (ModuleRef, strict: false). Not in this process (a script that boots only the
 * desk) ⇒ FAILED with the reason, never silent, never thrown (PlanDeskProvider writes the status into its detail).
 */
export function lateActuator(ref: Pick<ModuleRef, 'get'>): Pick<PlanActuator, 'act'> {
  let found: PlanActuator | null = null;
  return {
    act: async (plan: TradePlanRow, effect: PlanEffect, ctx: ActContext): Promise<ActResult> => {
      if (!found) {
        try {
          found = ref.get(PlanActuator, { strict: false }) ?? null;
        } catch {
          found = null;
        }
      }
      if (!found) return { status: 'FAILED', detail: 'plan actuator not bound in this process (TradePlansModule not loaded)' };
      return found.act(plan, effect, ctx);
    },
  };
}

/**
 * PLAN CORE (M1 Task 27): the trade-plan pieces the ORDER PATH and the desk need — config, repository, the
 * version-locked store, the executor's fill hand-off and the Supreme's plan provider — and nothing else. It imports no
 * feature module, so SignalTraderModule, DeskManagerModule and ReentryWatchModule import it without a module cycle and
 * the order path never imports the plan agent (TradePlansModule).
 *
 * Bindings: PLAN_GATE_READER → TradePlanRepository (order gate facts), PLAN_HANDOFF → PlanHandoffService (no-op while
 * TRADE_PLANS=off), PLAN_DESK / PLAN_OWNERSHIP → PlanDeskProvider (enabled() false and both ownership reads false with
 * no I/O while the flags are off). Nothing here has a timer, a cron or a boot hook.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    tradePlansConfigProvider,
    TradePlanRepository,
    PlanStore,
    PlanHandoffService,
    {
      // Factory: the actuator parameter is typed Pick<> (emits `Object` metadata), so it is passed explicitly.
      provide: PlanDeskProvider,
      useFactory: (repo: TradePlanRepository, store: PlanStore, cfg: TradePlansConfig, ref: ModuleRef) => new PlanDeskProvider(repo, store, cfg, lateActuator(ref)),
      inject: [TradePlanRepository, PlanStore, TRADE_PLANS_CONFIG, ModuleRef],
    },
    { provide: PLAN_GATE_READER, useExisting: TradePlanRepository },
    { provide: PLAN_HANDOFF, useExisting: PlanHandoffService },
    { provide: PLAN_DESK, useExisting: PlanDeskProvider },
    { provide: PLAN_OWNERSHIP, useExisting: PlanDeskProvider },
  ],
  exports: [TRADE_PLANS_CONFIG, TradePlanRepository, PlanStore, PlanHandoffService, PlanDeskProvider, PLAN_GATE_READER, PLAN_HANDOFF, PLAN_DESK, PLAN_OWNERSHIP],
})
export class PlanCoreModule {}
