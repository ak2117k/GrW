import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { sendOpsAlert } from '../../../common/utils/ops-alert';
import { OPEN_INCIDENT_STATUSES, type OpsIncident } from '../domain/ops.types';
import { OpsRepository } from '../repositories/ops.repository';

const IST_OFFSET_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;

/** Digest slots, IST minutes after midnight: 08:15 (before MCX opens) and 21:00. */
export const DIGEST_SLOTS: ReadonlyArray<{ tag: string; minute: number }> = [
  { tag: '0815', minute: 8 * 60 + 15 },
  { tag: '2100', minute: 21 * 60 },
];
/**
 * A slot is sent by the first pass inside [slot, slot + 60 min) whose send succeeds. Off-session passes run every
 * 30 min, so at least one pass lands in the window; a boot at 15:00 does not send the morning digest late.
 */
export const DIGEST_GRACE_MIN = 60;

export interface DigestSlot {
  /** e.g. `ops-manager:digest:2026-11-29-0815` — the sendOpsAlert key and the telegram_outbox `source`. */
  key: string;
  /** UTC instant the slot starts. */
  start: Date;
}

const istDayStartMs = (now: Date): number => {
  const ymd = new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  return Date.parse(`${ymd}T00:00:00.000Z`) - IST_OFFSET_MS;
};

/** The digest slot `now` falls in, or null between windows. */
export function digestSlotAt(now: Date): DigestSlot | null {
  const day = istDayStartMs(now);
  const ymd = new Date(day + IST_OFFSET_MS).toISOString().slice(0, 10);
  const minute = Math.floor((now.getTime() - day) / 60_000);
  for (const s of DIGEST_SLOTS) {
    if (minute >= s.minute && minute < s.minute + DIGEST_GRACE_MIN) {
      return { key: `ops-manager:digest:${ymd}-${s.tag}`, start: new Date(day + s.minute * 60_000) };
    }
  }
  return null;
}

/** Start of the slot before the latest slot that started at or before `now` (the digest's "since last digest"). */
export function previousSlotStart(now: Date): Date {
  const day = istDayStartMs(now);
  const starts = [-1, 0]
    .flatMap((d) => DIGEST_SLOTS.map((s) => day + d * DAY_MS + s.minute * 60_000))
    .filter((t) => t <= now.getTime())
    .sort((a, b) => a - b);
  return new Date(starts[starts.length - 2] ?? starts[0] ?? now.getTime() - DAY_MS);
}

const fmtIst = (d: Date | null | undefined): string =>
  d ? new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(5, 16).replace('T', ' ') + ' IST' : '-';

const fmtNumbers = (n: OpsIncident['numbers'] | undefined): string => {
  const parts = Object.entries(n ?? {})
    .slice(0, 8)
    .map(([k, v]) => `${k}=${v === null ? 'null' : String(v).slice(0, 40)}`);
  return parts.length ? parts.join(', ') : 'no numbers';
};

export interface PageItem {
  incident: OpsIncident;
  purpose?: string;
  note?: string;
}

/**
 * Owner messages for the ops manager: pages for TRADING breaches (batched per pass), and the 08:15 / 21:00 IST
 * digest. Every send goes through sendOpsAlert, which records each attempt to telegram_outbox and holds its own
 * 30-min cooldown per key — so page keys are per incident set, and different incidents never block each other.
 * Never throws.
 */
@Injectable()
export class OpsNotifyService {
  private readonly logger = new Logger(OpsNotifyService.name);
  /** Slot keys this process already sent (the cheap guard; telegram_outbox ok=true is the restart-proof one). */
  private readonly sentSlots = new Set<string>();
  /** Env the alert bot is read from (specs override). Values are only checked for presence, never logged. */
  env: Record<string, string | undefined> = process.env;

  constructor(
    private readonly repo: OpsRepository,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  /** Whether the alert bot is configured at all (unconfigured: nothing can ever be delivered). */
  alertConfigured(): boolean {
    return !!(this.env.TELEGRAM_ALERT_BOT_TOKEN ?? '').trim() && !!(this.env.TELEGRAM_ALERT_CHAT_ID ?? '').trim();
  }

  /** One incident's page. */
  async pageNow(incident: OpsIncident, context: { purpose?: string; note?: string } = {}): Promise<boolean> {
    return this.pageBatch([{ incident, ...context }]);
  }

  /**
   * One message for every incident due a page in this pass. The caller decides who is due (realertMin) and stamps
   * last_paged_at. Resolves true when Telegram accepted it.
   */
  async pageBatch(items: PageItem[], opts: { retry?: boolean } = {}): Promise<boolean> {
    if (!items.length) return false;
    const blocks = items.map(({ incident: i, purpose, note }) =>
      [
        `${i.severity} contract ${i.contractId} is RED`,
        purpose ? `  What: ${purpose}` : null,
        `  Since: ${fmtIst(i.openedAt)} (last red ${fmtIst(i.lastRedAt)}), status ${i.status}`,
        `  Numbers: ${fmtNumbers(i.numbers)}`,
        note ? `  Note: ${note.slice(0, 300)}` : null,
        `  Incident ${i.id}`,
      ]
        .filter((l): l is string => !!l)
        .join('\n'),
    );
    const head = items.length === 1 ? 'GrW ops:' : `GrW ops: ${items.length} TRADING contracts red`;
    // sendOpsAlert holds a 30-min cooldown per key from the first attempt, even a failed one; the one retry after a
    // failed send uses its own key so it is not swallowed by that cooldown.
    const key = `ops-manager:page:${items.map((x) => x.incident.id).sort().join('+')}${opts.retry ? ':retry' : ''}`;
    try {
      return await sendOpsAlert(key, [head, ...blocks].join('\n'));
    } catch (err) {
      this.logger.warn(`page failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /**
   * Sends the digest when `now` is inside a slot window and that slot was not delivered yet (this process, or —
   * after a restart — an ok=true telegram_outbox row with the slot key). The slot is marked only after a
   * successful send (or when the bot is unconfigured, where nothing can succeed); a failed send is retried by the
   * next pass in the window. Returns whether a digest was delivered.
   */
  async digest(now: Date): Promise<boolean> {
    const slot = digestSlotAt(now);
    if (!slot || this.sentSlots.has(slot.key)) return false;
    if (await this.sentBefore(slot)) {
      this.sentSlots.add(slot.key);
      return false;
    }
    try {
      const text = await this.digestText(now);
      const ok = await sendOpsAlert(slot.key, text);
      if (ok || !this.alertConfigured()) this.sentSlots.add(slot.key);
      return ok;
    } catch (err) {
      this.logger.warn(`digest ${slot.key} failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private async sentBefore(slot: DigestSlot): Promise<boolean> {
    const db = this.prisma as any;
    if (!db?.telegramOutbox?.findFirst) return false;
    try {
      const row = await db.telegramOutbox.findFirst({ where: { kind: 'ops', source: slot.key, ok: true, sentAt: { gte: slot.start } }, select: { id: true } });
      return !!row;
    } catch {
      return false;
    }
  }

  /** Plain-text digest: open incidents by status; repairs and resolutions closed since the previous slot. */
  async digestText(now: Date): Promise<string> {
    const open = await this.repo.listIncidents({ status: [...OPEN_INCIDENT_STATUSES], limit: 50 });
    const closed = await this.repo.listClosedSince(previousSlotStart(now), 50);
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
    section('Repaired since last digest', closed.filter((i) => i.status === 'REPAIRED').map((i) => line(i, `closed ${fmtIst(i.closedAt)}`)));
    section('Resolved since last digest', closed.filter((i) => i.status === 'RESOLVED').map((i) => line(i, `closed ${fmtIst(i.closedAt)}`)));
    return out.join('\n');
  }
}
