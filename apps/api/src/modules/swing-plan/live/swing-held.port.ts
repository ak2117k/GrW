import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { istDay } from './market-day';

/** "ABC-EQ" -> "ABC". */
export const baseName = (tradingsymbol: string) => tradingsymbol.trim().toUpperCase().replace(/-(EQ|BE|BZ|BL|SM|ST)$/, '');

/** Shares by stock name that belong to the swing plan, in today's positions and in the delivered holdings. */
export interface PlanShares { positions: Map<string, number>; holdings: Map<string, number> }
interface BookLine { kind: 'POSITION' | 'HOLDING'; symbol: string; exchange: string; qty: number }

/** The book without the plan's shares, so that only the owner's own shares become tracked trades. */
export function withoutPlanShares<T extends BookLine>(book: T[], plan: PlanShares): T[] {
  return book.flatMap((i) => {
    const cash = i.exchange.toUpperCase() === 'NSE' || i.exchange.toUpperCase() === 'BSE';
    const mine = cash ? (i.kind === 'POSITION' ? plan.positions : plan.holdings).get(baseName(i.symbol)) ?? 0 : 0;
    const left = Math.abs(i.qty) - mine;
    if (!mine) return [i];
    return left > 0 ? [{ ...i, qty: Math.sign(i.qty) * left }] : [];
  });
}

/**
 * Which shares belong to the swing plan (spec 16.5). The trade tracker leaves them out, so the sentinel, its loss alarms,
 * the desk manager, portfolio review and the re-entry watch, which all read tracked trades, never act on them.
 */
@Injectable()
export class SwingHeldShares {
  private readonly log = new Logger(SwingHeldShares.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  async of(userId: string, now = new Date()): Promise<PlanShares> {
    const plan: PlanShares = { positions: new Map(), holdings: new Map() };
    if (userId !== (this.env.HUB_OWNER_USER_ID ?? '').trim()) return plan;
    const add = (to: Map<string, number>, name: string, qty: number) => to.set(baseName(name), (to.get(baseName(name)) ?? 0) + qty);
    try {
      const today = istDay(now);
      const [trades, buys] = await Promise.all([
        this.prisma.swingPlanRealTrade.findMany({ where: { OR: [{ exitDay: null }, { exitDay: today }] } }),
        // A buy on its way may already show in the account.
        this.prisma.swingPlanOrder.findMany({ where: { side: 'BUY', day: today, status: { in: ['CLAIMED', 'PLACED', 'UNCERTAIN'] } } }),
      ]);
      for (const t of trades) {
        add(plan.positions, t.tradingsymbol, t.qty);
        if (t.buyDay < today) add(plan.holdings, t.tradingsymbol, t.qty);
      }
      for (const o of buys) add(plan.positions, o.tradingsymbol, o.qty);
      return plan;
    } catch (err) {
      // Tracking the owner's other trades must go on.
      this.log.error(`[swing-plan] plan shares not read: ${err instanceof Error ? err.message : err}`);
      return { positions: new Map(), holdings: new Map() };
    }
  }
}
