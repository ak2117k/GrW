import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { GateDirection } from './domain/grade';

export interface GateBlockInput {
  /** Who blocked: 'reentry-judge' now; M1 adds 'order-gate', 'plan.wait', … (free text, no CHECK). */
  source: string;
  /** The blocked decision's own id in its source (re-entry: the reentry_watch_decisions row id). */
  refId: string;
  underlying: string;
  direction: GateDirection;
  at: Date;
  /** The underlying's price at the block (the grade's reference). */
  refPrice: number;
}

export interface GateBlockRow extends GateBlockInput {
  id: string;
}

const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v));

/**
 * gate_block_grades (M0 F7): one row per gate block, graded nightly by GateBlockGraderService. Raw SQL only (the
 * Prisma client is not regenerated for this model; the model sits in schema.prisma for parity).
 */
@Injectable()
export class GateBlockRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Record one block; idempotent on (source, refId) — a second record of the same block is a no-op. */
  async record(row: GateBlockInput): Promise<void> {
    await this.prisma.$executeRaw`
      INSERT INTO "gate_block_grades" ("id", "source", "ref_id", "underlying", "direction", "at", "ref_price")
      VALUES (${randomUUID()}, ${row.source}, ${row.refId}, ${row.underlying}, ${row.direction}, ${row.at}, ${row.refPrice})
      ON CONFLICT ("source", "ref_id") DO NOTHING`;
  }

  /** The ungraded blocks with `at` in [from, to), oldest first. */
  async ungradedBetween(from: Date, to: Date): Promise<GateBlockRow[]> {
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>`
      SELECT "id", "source", "ref_id", "underlying", "direction", "at", "ref_price" FROM "gate_block_grades"
      WHERE "at" >= ${from} AND "at" < ${to} AND "graded_at" IS NULL
      ORDER BY "at"`;
    return rows.map((r) => ({
      id: String(r.id), source: String(r.source), refId: String(r.ref_id), underlying: String(r.underlying),
      direction: r.direction === 'SHORT' ? 'SHORT' : 'LONG', at: r.at as Date, refPrice: num(r.ref_price),
    }));
  }

  /** Write a grade once: only a still-ungraded row is updated. True when this call graded it. */
  async writeGrade(id: string, g: { move60mN15: number | null; moveCloseN15: number | null }, gradedAt: Date): Promise<boolean> {
    const n = await this.prisma.$executeRaw`
      UPDATE "gate_block_grades" SET "move_60m_n15" = ${g.move60mN15}, "move_close_n15" = ${g.moveCloseN15}, "graded_at" = ${gradedAt}
      WHERE "id" = ${id} AND "graded_at" IS NULL`;
    return n > 0;
  }
}
