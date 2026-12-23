import { randomUUID } from 'crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { istDayStart } from '../../signal-trader/domain/execution';
import { DESK_MANAGER_CONFIG, type DeskManagerConfig } from '../desk-manager.config';
import { freshMinutes, type DeskEvent } from '../domain/desk-events';
import type { WakeReason } from '../domain/desk.types';
import { DeskEventRepository } from '../repositories/desk-event.repository';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/**
 * What happened today and which desk run saw it. Memory is the truth while the app runs; the table is written
 * behind it, in order, so a slow or failed database never delays or stops the desk. After a restart the table
 * gives back the day. DESK_EVENTS=off (default): nothing is kept, stored or read.
 */
@Injectable()
export class DeskEventLog {
  private readonly log = new Logger(DeskEventLog.name);
  /** Today's events, closed ones included (so a restore running late never re-opens one). */
  private readonly events = new Map<string, DeskEvent>();
  /** One write at a time: a close never reaches the table before its insert. */
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly repo: DeskEventRepository,
    @Inject(DESK_MANAGER_CONFIG) private readonly cfg: DeskManagerConfig,
  ) {}

  /** DESK_EVENTS=on: the manager reads the events. Otherwise they are only recorded. */
  get shown(): boolean {
    return this.cfg.events === 'on';
  }

  record(kind: WakeReason, key: string | null, what: Record<string, unknown>, at: Date): void {
    const userId = this.owner();
    if (!userId) return;
    const dayStart = istDayStart(at);
    for (const [id, e] of this.events) if (e.at < dayStart) this.events.delete(id);
    const expiresAt = new Date(at.getTime() + freshMinutes(kind) * 60_000);
    const e: DeskEvent = { id: randomUUID(), userId, at, kind, key, what, expiresAt, closedAt: null, outcome: null, runId: null };
    this.events.set(e.id, e);
    const row = { ...e };
    this.write('insert', () => this.repo.insert(row));
  }

  /** Events no finished run has seen, oldest first. One that is past its time is marked old here. */
  open(now: Date): DeskEvent[] {
    const waiting = [...this.events.values()].filter((e) => e.closedAt === null);
    this.close(waiting.filter((e) => e.expiresAt <= now), now, 'old', null);
    return waiting.filter((e) => e.closedAt === null).sort((a, b) => a.at.getTime() - b.at.getTime());
  }

  /** A run that FINISHED had these. A failed run never calls this, so the next run gets them again. */
  seenBy(runId: string, ids: string[], at: Date): void {
    const seen = ids.map((id) => this.events.get(id)).filter((e): e is DeskEvent => !!e && e.closedAt === null);
    this.close(seen, at, 'seen', runId);
  }

  /** After a restart: today's stored events back into memory. Returns the ones brought back; [] when off or on a database failure. */
  async restore(now: Date): Promise<DeskEvent[]> {
    const userId = this.owner();
    if (!userId) return [];
    try {
      const back = (await this.repo.since(userId, istDayStart(now))).filter((e) => !this.events.has(e.id));
      for (const e of back) this.events.set(e.id, e);
      return back;
    } catch (e) {
      this.log.warn(`[desk-events] could not read today's events, starting empty: ${errText(e)}`);
      return [];
    }
  }

  private owner(): string | null {
    return this.cfg.mode === 'off' || this.cfg.events === 'off' ? null : this.cfg.ownerUserId;
  }

  private close(events: DeskEvent[], at: Date, outcome: 'seen' | 'old', runId: string | null): void {
    if (!events.length) return;
    for (const e of events) Object.assign(e, { closedAt: at, outcome, runId });
    const ids = events.map((e) => e.id);
    this.write('close', () => this.repo.close(ids, { at, outcome, runId }));
  }

  private write(what: string, fn: () => Promise<void>): void {
    this.writes = this.writes.then(fn).catch((e) => this.log.warn(`[desk-events] ${what} failed (kept in memory): ${errText(e)}`));
  }
}
