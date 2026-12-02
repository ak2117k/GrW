import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { DeskOpsPort, HealthView } from '../../desk-manager/domain/desk.types';
import { OPEN_INCIDENT_STATUSES, type OpsMode } from '../domain/ops.types';
import { OPS_MODE } from '../ops-manager.tokens';

/** Newest open TRADING incidents handed to the desk packet (the desk caps health.incidents at 10 too). */
export const OPS_DESK_INCIDENTS_CAP = 10;
/** Each incident's note: the contract's last RED check note, cut to this many characters. */
export const OPS_DESK_NOTE_CAP = 200;

/**
 * DESK_OPS (M2 Task 29): the ops manager reports to the Supreme. The desk packet's health block lists the open
 * TRADING-severity ops incidents (stale feed, missing chain, silent plan agent) so the manager can FLAG_DATA_HOLE or
 * hold when an incident touches the data a decision needs.
 *
 * Read-only: ops_incidents + ops_checks, never written here. OPS_MANAGER=off → enabled() false and no DB read at all,
 * so the packet has no `health.incidents` key (byte-identical to before). A failed read rejects; DeskStateService
 * names it in failedBlocks ("ops: …") and the desk run carries on.
 */
@Injectable()
export class OpsDeskProvider implements DeskOpsPort {
  constructor(
    @Inject(OPS_MODE) private readonly mode: OpsMode,
    private readonly prisma: PrismaService,
  ) {}

  /** Generated-client delegates, untyped like OpsRepository (the ops models are new). */
  private get db(): any {
    return this.prisma as any;
  }

  enabled(): boolean {
    return this.mode !== 'off';
  }

  async openTradingIncidents(now: Date): Promise<NonNullable<HealthView['incidents']>> {
    if (!this.enabled()) return [];
    const rows: Array<{ contractId: string; severity: string; openedAt: Date }> = await this.db.opsIncident.findMany({
      where: { severity: 'TRADING', status: { in: [...OPEN_INCIDENT_STATUSES] } },
      orderBy: { openedAt: 'desc' },
      take: OPS_DESK_INCIDENTS_CAP,
      select: { contractId: true, severity: true, openedAt: true },
    });
    return Promise.all(
      rows.map(async (r) => {
        const red: { note?: string | null } | null = await this.db.opsCheck.findFirst({
          where: { contractId: r.contractId, status: 'RED', at: { lte: now } },
          orderBy: { at: 'desc' },
          select: { note: true },
        });
        return {
          contractId: r.contractId,
          severity: r.severity,
          openedAt: new Date(r.openedAt).toISOString(),
          note: String(red?.note ?? '').slice(0, OPS_DESK_NOTE_CAP),
        };
      }),
    );
  }
}
