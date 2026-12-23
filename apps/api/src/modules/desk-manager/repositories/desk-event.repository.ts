import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { DeskEvent } from '../domain/desk-events';
import type { WakeReason } from '../domain/desk.types';

/** desk_events (stage 3, 2026-12-23). */
@Injectable()
export class DeskEventRepository {
  constructor(private readonly prisma: PrismaService) {}

  async insert(e: DeskEvent): Promise<void> {
    await this.prisma.deskEvent.create({ data: { ...e, what: JSON.parse(JSON.stringify(e.what)) as Prisma.InputJsonValue } });
  }

  async close(ids: string[], c: { at: Date; outcome: 'seen' | 'old'; runId: string | null }): Promise<void> {
    await this.prisma.deskEvent.updateMany({ where: { id: { in: ids }, closedAt: null }, data: { closedAt: c.at, outcome: c.outcome, runId: c.runId } });
  }

  async since(userId: string, from: Date): Promise<DeskEvent[]> {
    const rows = await this.prisma.deskEvent.findMany({ where: { userId, at: { gte: from } }, orderBy: { at: 'asc' } });
    return rows.map((r) => ({ ...r, kind: r.kind as WakeReason, what: (r.what ?? {}) as Record<string, unknown>, outcome: r.outcome as DeskEvent['outcome'] }));
  }
}
