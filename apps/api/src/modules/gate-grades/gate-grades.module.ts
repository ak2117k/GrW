import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { EntryEngineRepository } from '../entry-engine/entry-engine.repository';
import { SignalTraderRepository } from '../signal-trader/repositories/signal-trader.repository';
import { GateBlockGraderService } from './gate-block-grader.service';
import { GateBlockRepository } from './gate-block.repository';

/**
 * GATE BLOCK GRADES (M0 F7, 2026-11-30): every gate block becomes a gate_block_grades row (GateBlockRepository.record)
 * and is graded nightly at 23:58 IST by what the underlying did next, in N15 units (GateBlockGraderService). The
 * entry engine's / signal trader's repositories are stateless Prisma readers, provided here as the re-entry watch
 * does, so neither module changes its exports.
 */
@Module({
  imports: [PrismaModule],
  providers: [GateBlockRepository, GateBlockGraderService, EntryEngineRepository, SignalTraderRepository],
  exports: [GateBlockRepository, GateBlockGraderService],
})
export class GateGradesModule {}
