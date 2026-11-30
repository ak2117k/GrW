import { Inject, Injectable } from '@nestjs/common';
import type { DeskNewsEventRisk } from '../../desk-manager/domain/desk.types';
import type { NewsDeskEventRiskPort } from '../desk/news-desk.provider';
import { EVENT_RISK_SOURCE, type EventRiskSource } from './event-risk-shadow.service';
import { eventAffects, familyOf, inEventRiskWindow, type RiskEvent } from './event-risk';

/** Events ahead read for the desk lines (the window is 1 trading day; a week shows what is coming). */
export const DESK_EVENT_RISK_AHEAD_MS = 7 * 86_400_000;
/** Read back this far so an event still in its window (all-day rows run to the end of their day) is seen. */
const BACK_MS = 86_400_000;

/**
 * Task 8's event-risk rule as the desk's NEWS_DESK_EVENT_RISK port (Task 10). For each packet underlying: the event
 * whose window holds `now` (inWindow true), else the next high-impact event ahead that affects it (inWindow false);
 * nothing when no affecting event is within a week. One read of market_events per packet. SHADOW / context only:
 * nothing here can block or delay an order.
 */
@Injectable()
export class DeskEventRiskLines implements NewsDeskEventRiskPort {
  constructor(@Inject(EVENT_RISK_SOURCE) private readonly source: Pick<EventRiskSource, 'highImpactEvents'>) {}

  async lines(underlyings: readonly string[], now: Date): Promise<DeskNewsEventRisk[]> {
    const names = [...new Set(underlyings.map((u) => String(u ?? '').trim().toUpperCase()).filter(Boolean))];
    if (!names.length) return [];
    const events = await this.source.highImpactEvents(new Date(now.getTime() - BACK_MS), new Date(now.getTime() + DESK_EVENT_RISK_AHEAD_MS));
    const out: DeskNewsEventRisk[] = [];
    for (const u of names) {
      const hit = inEventRiskWindow(u, now, events);
      const e: RiskEvent | null = hit?.event ?? nextAffecting(u, now, events);
      if (!e) continue;
      out.push({ underlying: u, event: `${e.kind}: ${e.title}`.slice(0, 160), startsAt: e.startsAt.toISOString(), inWindow: !!hit });
    }
    return out;
  }
}

function nextAffecting(u: string, now: Date, events: readonly RiskEvent[]): RiskEvent | null {
  const fam = familyOf(u);
  let best: RiskEvent | null = null;
  for (const e of events) {
    if (!(e.startsAt instanceof Date) || e.startsAt.getTime() <= now.getTime()) continue;
    if (!eventAffects(e).includes(fam)) continue;
    if (!best || e.startsAt.getTime() < best.startsAt.getTime()) best = e;
  }
  return best;
}
