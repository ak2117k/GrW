import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { opsModeFrom, type HealthContract, type Repair } from './domain/ops.types';
import { OPS_CONTRACTS, OPS_MODE, OPS_REPAIRS } from './ops-manager.tokens';
import { OpsRepository } from './repositories/ops.repository';

/**
 * Ops manager (2026-11-29, docs/superpowers/specs/2026-11-29-ops-manager-design.md): watches every part of the app
 * against health contracts, repairs from an allowlist, diagnoses with AI, queues code fixes. Never touches trades,
 * positions, exit authority, risk limits, env, config or schema.
 *
 * SHELL (Task 1): repository + empty contract/repair lists; no loop yet, so nothing runs whatever OPS_MANAGER says.
 * Later tasks replace OPS_CONTRACTS / OPS_REPAIRS and add the loop, diagnoser and controller. OPS_MANAGER =
 * off | observe | on, default off.
 */
@Module({
  imports: [PrismaModule],
  providers: [
    OpsRepository,
    { provide: OPS_MODE, useFactory: () => opsModeFrom(process.env.OPS_MANAGER) },
    { provide: OPS_CONTRACTS, useValue: [] as HealthContract[] },
    { provide: OPS_REPAIRS, useValue: [] as Repair[] },
  ],
  exports: [OpsRepository],
})
export class OpsManagerModule {}
