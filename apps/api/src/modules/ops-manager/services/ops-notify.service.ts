import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { OPEN_INCIDENT_STATUSES, type OpsIncident } from '../domain/ops.types';
import { OpsRepository } from '../repositories/ops.repository';

const IST_OFFSET_MS = 5.5 * 3_600_000;

/** Digest slots, IST minutes after midnight: 08:15 (before MCX opens) and 21:00. */
export const DIGEST_SLOTS: ReadonlyArray<{ tag: string; minute: number }> = [
  { tag: '0815', minute: 8 * 60 + 15 },
  { tag: '2100', minute: 21 * 60 },
];
/**
 * A slot is sent by the first pass inside [slot, slot + 60 min). Off-session passes run every 30 min, so at least
 * one pass lands in the window; a boot at 15:00 does not send the morning digest late.
 */
export const DIGEST_GRACE_MIN = 60;

export interface DigestSlot {
  /** e.g. `ops-manager:digest:2026-11-29-0815` — the sendOpsAlert key and the telegram_outbox `source`. */
  key: string;
  /** UTC instant the slot starts. */
  start: Date;
}

/** The digest slot `now` falls in, or null between windows. */
export function digestSlotAt(now: Date): DigestSlot | null {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const ymd = ist.toISOString().slice(0, 10);
  const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  for (const s of DIGEST_SLOTS) {
    if (minute >= s.minute && minute < s.minute + DIGEST_GRACE_MIN) {
      const start = new Date(Date.parse(`${ymd}T00:00:00.000Z`) - IST_OFFSET_MS + s.minute * 60_000);
      return { key: `ops-manager:digest:${ymd}-${s.tag}`, start };
    }
  }
  return null;
}

const fmtIst = (d: Date | null | undefined): string =>
  d ? new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(5, 16).replace('T', ' ') + ' IST' : '-';

const fmtNumbers = (n: OpsIncident['numbers'] | undefined): string => {
  const parts = Object.entries(n ?? {})
    .slice(0, 8)
    .map(([k, v]) => `${k}=${v === null ? 'null' : String(v).slice(0, 40)}`);
  return parts.length ? parts.join(', ') : 'no numbers';
};

/**
 * Owner messages for the ops manager: a page for a TRADING breach, and the 08:15 / 21:00 IST digest.
 * Every send goes through sendOpsAlert (which records each attempt to telegram_outbox). Never throws.
 */
@Injectable()
export class OpsNotifyService {
  private readonly logger = new Logger(OpsNotifyService.name);
  /** Slot keys this process already sent (the cheap guard; telegram_outbox is the restart-proof one). */
  private readonly sentSlots = new Set<string>();

  constructor(
    private readonly repo: OpsRepository,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /**
   * Pages the owner at once about a red incident. The caller decides whether a page is due (realertMin) and stamps
   * last_paged_at. Resolves true when Telegram accepted it.
   */
  async pageNow(incident: OpsIncident, context: { purpose?: string; note?: string } = {}): Promise<boolean> {
    const lines = [
      `GrW ops: ${incident.severity} contract ${incident.contractId} is RED`,
      context.purpose ? `What: ${context.purpose}` : null,
      `Since: ${fmtIst(incident.openedAt)} (last red ${fmtIst(incident.lastRedAt)}), status ${incident.status}`,
      `Numbers: ${fmtNumbers(incident.numbers)}`,
      context.note ? `Note: ${context.note.slice(0, 300)}` : null,
      `Incident ${incident.id}`,
    ].filter((l): l is string => !!l);
    try {
      return await sendOpsAlert(`ops-manager:page:${incident.contractId}`, lines.join('\n'));
    } catch (err) {
      this.logger.warn(`page for ${incident.contractId} failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * Sends the digest when `now` is inside a slot window and that slot was not sent yet (this process, or — after a
   * restart — any row in telegram_outbox with the slot key). Returns whether a digest was attempted.
   */
  async digest(now: Date): Promise<boolean> {
    const slot = digestSlotAt(now);
    if (!slot || this.sentSlots.has(slot.key)) return false;
    if (await this.sentBefore(slot)) {
      this.sentSlots.add(slot.key);
      return false;
    }
    this.sentSlots.add(slot.key);
    try {
      const text = await this.digestText(now);
      await sendOpsAlert(slot.key, text);
      return true;
    } catch (err) {
      this.logger.warn(`digest ${slot.key} failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private async sentBefore(slot: DigestSlot): Promise<boolean> {
    const db = this.prisma as any;
    if (!db?.telegramOutbox?.findFirst) return false;
    try {
      const row = await db.telegramOutbox.findFirst({ where: { kind: 'ops', source: slot.key, sentAt: { gte: slot.start } }, select: { id: true } });
      return !!row;
    } catch {
      return false;
    }
  }

  /** Plain-text digest: open incidents by status, repairs and resolutions in the last 12 h. */
  async digestText(now: Date): Promise<string> {
    const since = new Date(now.getTime() - 12 * 3_600_000);
    const open = await this.repo.listIncidents({ status: [...OPEN_INCIDENT_STATUSES], limit: 50 });
    const closed = await this.repo.listIncidents({ status: ['REPAIRED', 'RESOLVED'], since, limit: 50 });
    const byStatus = (s: string) => open.filter((i) => i.status === s);
    const line = (i: OpsIncident, extra?: string | null) =>
      `- ${i.severity} ${i.contractId} (since ${fmtIst(i.openedAt)})${extra ? `: ${extra.slice(0, 200)}` : ''}`;
    const out: string[] = [`GrW ops digest ${fmtIst(now)}`];
    if (!open.length && !closed.length) {
      out.push('All contracts green. Nothing open.');
      return out.join('\n');
    }
    const section = (title: string, rows: string[]) => {
      if (rows.length) out.push('', `${title} (${rows.length})`, ...rows);
    };
    section('Owner action needed', byStatus('OWNER_ACTION').map((i) => line(i, i.ownerNote ?? i.diagnosis?.ownerAction ?? i.diagnosis?.reason)));
    section('Code fix waiting', byStatus('CODE_FIX').map((i) => line(i, [i.codeFix?.summary, i.prUrl].filter(Boolean).join(' ') || null)));
    section('Being diagnosed', byStatus('DIAGNOSING').map((i) => line(i, i.diagnosisStatus === 'PENDING_AI' ? 'AI diagnosis pending' : i.diagnosis?.cause)));
    section('Open', byStatus('OPEN').map((i) => line(i, fmtNumbers(i.numbers))));
    section('Repaired (12 h)', closed.filter((i) => i.status === 'REPAIRED').map((i) => line(i, `closed ${fmtIst(i.closedAt)}`)));
    section('Resolved (12 h)', closed.filter((i) => i.status === 'RESOLVED').map((i) => line(i, `closed ${fmtIst(i.closedAt)}`)));
    return out.join('\n');
  }
}
