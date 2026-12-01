import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { underlyingFromSymbol } from '../../desk-manager/domain/packet-blocks';
import { sessionFor } from '../../trade-sentinel/market-sessions';
import { defaultPlanFromFill } from '../domain/default-plan';
import { isTerminal } from '../domain/plan-transitions';
import type { LegKind, LegMode, NewPlanEvent, PlanActor, PlanPatch, PlanStatus, TradePlanRow } from '../domain/plan.types';
import { TradePlanRepository } from '../repositories/trade-plan.repository';
import { parseTradePlansConfig, type TradePlansConfig } from '../trade-plans.config';
import { TRADE_PLANS_CONFIG, type PlanEntryFill, type PlanHandOffPort } from '../trade-plans.tokens';
import { PlanStore } from './plan-store.service';

/**
 * M1 Task 19 — the executor's hand-off into plans (spec 2026-11-30 §9a.1, §9a.2). Every entry-side fill of an app order
 * lands on a plan, so no trade is ever without an owner:
 *  - intent ENTRY, no planId (signal trader, entry engine) → a DEFAULT plan for the tracker (defaultPlanFromFill) and a
 *    LIVE ENTRY leg;
 *  - planId + REENTRY → a REENTRY leg, status IN_TRADE, reEntriesUsed + 1, the new tracker bound;
 *  - planId + ENTRY (a dispatched setup's first entry) → an ENTRY leg, status IN_TRADE, tracker bound;
 *  - planId + ADD → an ADD leg, lotsOpen + lots (SL / thesis untouched), the plan's pending ADD resolved FILLED.
 * A planId that is missing / terminal / another user's falls back to the DEFAULT plan, so the position is still owned.
 *
 * Idempotent per orderRowId (the executor reports PARTIAL and FILLED, and resume() can repeat a fill): the legs already
 * booked for the order are read first; only qty beyond them is booked (a top-up leg on the same plan), and the plan's
 * counters (status, reEntriesUsed) move only on the order's first leg. The leg is written BEFORE the plan counters, so a
 * failure in between under-counts (the adoption sweep then reconciles lots from the broker) and never double-counts.
 *
 * TRADE_PLANS=off (or no config wired) → returns at once: no read, no write.
 */

/** A fact write (a fill, a bind) re-reads and re-applies on a version conflict a few times: facts always land. */
const FACT_ATTEMPTS = 4;

type FactWrite = { patch: PlanPatch; events: Array<Omit<NewPlanEvent, 'planId' | 'version'>> } | null;

/**
 * Version-locked write of a fact onto a plan: `f` is recomputed from each freshly read version. null = plan gone /
 * terminal / lost every race (logged by the caller). `f` returning null = nothing to write (returns the plan as read).
 */
export async function landPlanFact(
  repo: Pick<TradePlanRepository, 'byId' | 'updateWithEvents'>,
  planId: string,
  f: (plan: TradePlanRow) => FactWrite,
): Promise<TradePlanRow | null> {
  for (let attempt = 0; attempt < FACT_ATTEMPTS; attempt++) {
    const plan = await repo.byId(planId);
    if (!plan || isTerminal(plan.status)) return null;
    const w = f(plan);
    if (!w) return plan;
    const written = await repo.updateWithEvents(
      plan.id,
      plan.version,
      w.patch,
      w.events.map((e) => ({ ...e, planId: plan.id, version: plan.version })),
    );
    if (written) return written;
  }
  return null;
}

/** Today's (IST) close of the venue; tomorrow's when `now` is already past it. */
export function venueCloseAt(exchange: string, now: Date): Date {
  const IST = 330 * 60_000;
  const ist = new Date(now.getTime() + IST);
  const midnight = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - IST;
  const close = midnight + sessionFor(exchange).closeMin * 60_000;
  return new Date(close > now.getTime() ? close : close + 86_400_000);
}

type LegRef = { id: string; planId: string; kind: string; qty: number; lots: number };

@Injectable()
export class PlanHandoffService implements PlanHandOffPort {
  private readonly logger = new Logger(PlanHandoffService.name);
  private readonly cfg: TradePlansConfig;

  constructor(
    private readonly repo: TradePlanRepository,
    private readonly store: PlanStore,
    private readonly prisma: PrismaService,
    @Optional() @Inject(TRADE_PLANS_CONFIG) cfg?: TradePlansConfig,
  ) {
    // No config wired → env-less defaults: TRADE_PLANS off, nothing runs.
    this.cfg = cfg ?? parseTradePlansConfig({});
  }

  async onEntryFill(f: PlanEntryFill): Promise<void> {
    if (this.cfg.mode === 'off') return;
    const qty = Math.abs(Math.round(Number(f.qty)));
    if (!Number.isFinite(qty) || qty <= 0 || !f.trackerId || !f.orderRowId) {
      this.logger.warn(`[trade-plans] hand-off ${f.orderRowId}: no qty / tracker / order id — nothing booked`);
      return;
    }
    const lots = Math.max(0, Math.round(Number(f.lots) || 0));

    const prior = (await this.prisma.tradePlanLeg.findMany({
      where: { signalOrderId: f.orderRowId },
      select: { id: true, planId: true, kind: true, qty: true, lots: true },
    })) as LegRef[];
    if (prior.length) return this.topUp(f, prior, qty, lots);

    if (!f.planId) return this.entryDefault(f, qty, lots);

    const plan = await this.repo.byId(f.planId);
    if (!plan || isTerminal(plan.status) || plan.userId !== f.userId) {
      this.logger.warn(`[trade-plans] hand-off ${f.orderRowId}: plan ${f.planId} ${plan ? (plan.userId !== f.userId ? 'is another user\'s' : plan.status) : 'not found'} — the fill gets a DEFAULT plan`);
      return this.entryDefault(f, qty, lots);
    }
    if (f.intent === 'ADD') return this.addFill(plan, f, qty, lots);
    return this.positionFill(plan, f, qty, lots);
  }

  /** A repeat of an order already booked: only qty beyond the booked legs is new (PARTIAL → FILLED). */
  private async topUp(f: PlanEntryFill, prior: LegRef[], qty: number, lots: number): Promise<void> {
    const bookedQty = prior.reduce((s, l) => s + Math.abs(l.qty), 0);
    if (qty <= bookedQty) return; // already booked: idempotent
    const bookedLots = prior.reduce((s, l) => s + Math.abs(l.lots), 0);
    const addLots = Math.max(0, lots - bookedLots);
    const planId = prior[0].planId;
    const plan = await this.repo.byId(planId);
    if (!plan || isTerminal(plan.status)) {
      this.logger.warn(`[trade-plans] hand-off ${f.orderRowId}: +${qty - bookedQty} qty but plan ${planId} is ${plan?.status ?? 'gone'} — not booked`);
      return;
    }
    const kind = prior[0].kind as LegKind;
    await this.leg(planId, f, kind, qty - bookedQty, addLots);
    if (addLots > 0) {
      const w = await landPlanFact(this.repo, planId, (p) => ({
        patch: { lotsOpen: p.lotsOpen + addLots },
        events: [this.legEvent(f, kind, qty - bookedQty, addLots, 'TOP_UP')],
      }));
      if (!w) this.logger.warn(`[trade-plans] hand-off ${f.orderRowId}: top-up lots not written on ${planId}`);
    }
  }

  /** No plan (or an unusable one): the tracker gets its DEFAULT plan. A plan the adoption sweep already made is kept. */
  private async entryDefault(f: PlanEntryFill, qty: number, lots: number): Promise<void> {
    const underlying = (f.underlying ?? '').trim().toUpperCase() || underlyingFromSymbol(f.contract.tradingsymbol) || f.contract.tradingsymbol;
    const draft = defaultPlanFromFill({
      userId: f.userId,
      trackerId: f.trackerId,
      underlying,
      underlyingRef: null,
      contract: f.contract,
      side: f.side,
      qty,
      lots,
      sl: f.sl,
      targets: f.targets,
      now: f.at,
      venueClose: venueCloseAt(f.contract.exchange, f.at),
      cfg: this.cfg,
    });
    const { row, created } = await this.repo.createForTracker({ ...draft, trackerId: f.trackerId });
    if (created) {
      await this.repo.appendEvent({
        planId: row.id,
        at: f.at,
        actor: 'code',
        kind: 'PLAN_SET',
        payload: { status: row.status, createdBy: row.createdBy, body: row.body as unknown as Record<string, unknown>, orderRowId: f.orderRowId },
        barTs: null,
        version: row.version,
      });
      await this.leg(row.id, f, 'ENTRY', qty, lots);
      return;
    }
    // The sweep (or another fill) planned this tracker first. Book the app's leg only when the plan has none yet: an
    // existing leg already carries this position (the sweep's lots come from the broker), never count it twice.
    const open = await this.repo.openLegs(row.id);
    if (open.length) {
      this.logger.log(`[trade-plans] hand-off ${f.orderRowId}: tracker ${f.trackerId} already on plan ${row.id} with ${open.length} leg(s) — leg not double-booked`);
      return;
    }
    await this.leg(row.id, f, 'ENTRY', qty, lots);
  }

  /** ENTRY / REENTRY fill on a plan: the plan has a position on this tracker now. */
  private async positionFill(plan: TradePlanRow, f: PlanEntryFill, qty: number, lots: number): Promise<void> {
    const kind: LegKind = f.intent === 'REENTRY' ? 'REENTRY' : 'ENTRY';
    await this.leg(plan.id, f, kind, qty, lots);
    try {
      const w = await landPlanFact(this.repo, plan.id, (p) => {
        const sameTrade = p.status === 'IN_TRADE' && p.trackerId === f.trackerId;
        const to: PlanStatus = 'IN_TRADE';
        const events: Array<Omit<NewPlanEvent, 'planId' | 'version'>> = [];
        if (p.status !== to) events.push({ at: f.at, actor: 'code', kind: 'STATUS', payload: { from: p.status, to, cause: `${kind}_FILL`, orderRowId: f.orderRowId, trackerId: f.trackerId }, barTs: null });
        events.push(this.legEvent(f, kind, qty, lots));
        return {
          patch: {
            status: to,
            trackerId: f.trackerId,
            lotsOpen: (sameTrade ? p.lotsOpen : 0) + lots,
            ...(kind === 'REENTRY' ? { reEntriesUsed: p.reEntriesUsed + 1 } : {}),
          },
          events,
        };
      });
      if (!w) this.logger.error(`[trade-plans] hand-off ${f.orderRowId}: ${kind} leg booked but plan ${plan.id} not updated (gone or lost every race)`);
    } catch (err) {
      // e.g. the tracker is already bound to another live plan (unique index): the leg stands, the sweep reconciles.
      this.logger.error(`[trade-plans] hand-off ${f.orderRowId}: plan ${plan.id} update failed: ${(err as Error).message}`);
    }
  }

  /** ADD fill: lots only — the plan's SL / targets / thesis are never touched by an ADD. */
  private async addFill(plan: TradePlanRow, f: PlanEntryFill, qty: number, lots: number): Promise<void> {
    await this.leg(plan.id, f, 'ADD', qty, lots);
    const w = await landPlanFact(this.repo, plan.id, (p) => ({
      patch: { lotsOpen: p.lotsOpen + lots, ...(p.trackerId ? {} : { trackerId: f.trackerId }) },
      events: [this.legEvent(f, 'ADD', qty, lots)],
    }));
    if (!w) this.logger.error(`[trade-plans] hand-off ${f.orderRowId}: ADD leg booked but plan ${plan.id} lots not updated`);
    const r = await this.store.resolvePendingAdd(plan.id, 'FILLED', f.at, 'code', f.orderRowId);
    if (!r.ok) this.logger.warn(`[trade-plans] hand-off ${f.orderRowId}: pending ADD on ${plan.id} not resolved (${r.reason})`);
  }

  private async leg(planId: string, f: PlanEntryFill, kind: LegKind, qty: number, lots: number, mode: LegMode = 'LIVE', decidedBy: PlanActor = 'code'): Promise<void> {
    await this.repo.addLeg({
      planId,
      kind,
      mode,
      signalOrderId: f.orderRowId,
      trackerId: f.trackerId,
      exchange: f.contract.exchange,
      token: f.contract.token,
      tradingsymbol: f.contract.tradingsymbol,
      lots,
      qty,
      price: f.price,
      underlyingPrice: f.underlyingPrice,
      at: f.at,
      decidedBy,
    });
  }

  private legEvent(f: PlanEntryFill, kind: LegKind, qty: number, lots: number, note?: string): Omit<NewPlanEvent, 'planId' | 'version'> {
    return {
      at: f.at,
      actor: 'code',
      kind: 'LEG',
      payload: { kind, mode: 'LIVE', orderRowId: f.orderRowId, source: f.source, qty, lots, price: f.price, trackerId: f.trackerId, ...(note ? { note } : {}) },
      barTs: null,
    };
  }
}
