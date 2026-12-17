import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { istDay } from './market-day';

/** "ABC-EQ" -> "ABC". */
export const baseName = (tradingsymbol: string) => tradingsymbol.trim().toUpperCase().replace(/-(EQ|BE|BZ|BL|SM|ST)$/, '');

/** Shares by stock name that belong to the swing plan: bought today, possibly sold today, and delivered before today. */
export interface PlanShares { bought: Map<string, number>; sellable: Map<string, number>; holdings: Map<string, number> }
interface BookLine { kind: 'POSITION' | 'HOLDING'; symbol: string; exchange: string; qty: number }

/** The book without the plan's shares, so that only the owner's own shares become tracked trades. */
export function withoutPlanShares<T extends BookLine>(book: T[], plan: PlanShares): T[] {
  const left = { bought: new Map(plan.bought), sellable: new Map(plan.sellable), holdings: new Map(plan.holdings) };
  const planPart = (i: T) => {
    if (!['NSE', 'BSE'].includes(i.exchange.toUpperCase())) return null;
    if (i.kind === 'HOLDING') return left.holdings;
    return i.qty > 0 ? left.bought : left.sellable;
  };
  // The plan's own rows first, then what is left of its shares from any other row of the stock.
  const isPlanRow = (i: T) => planPart(i)?.get(baseName(i.symbol)) === Math.abs(i.qty);
  const taken = new Map<T, number>();
  for (const i of [...book.filter(isPlanRow), ...book.filter((x) => !isPlanRow(x))]) {
    const part = planPart(i);
    const name = baseName(i.symbol);
    const take = Math.min(part?.get(name) ?? 0, Math.abs(i.qty));
    if (take) part!.set(name, part!.get(name)! - take);
    taken.set(i, take);
  }
  return book.flatMap((i) => {
    const take = taken.get(i)!;
    if (!take) return [i];
    return Math.abs(i.qty) > take ? [{ ...i, qty: Math.sign(i.qty) * (Math.abs(i.qty) - take) }] : [];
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
    const plan: PlanShares = { bought: new Map(), sellable: new Map(), holdings: new Map() };
    if (userId !== (this.env.HUB_OWNER_USER_ID ?? '').trim()) return plan;
    const add = (to: Map<string, number>, name: string, qty: number) => to.set(baseName(name), (to.get(baseName(name)) ?? 0) + qty);
    try {
      const today = istDay(now);
      const [trades, buys] = await Promise.all([
        this.prisma.swingPlanRealTrade.findMany({ where: { OR: [{ exitDay: null }, { exitDay: today }] } }),
        // A buy on its way may already show in the account.
        this.prisma.swingPlanOrder.findMany({ where: { side: 'BUY', day: today, status: { in: ['CLAIMED', 'PLACED', 'UNCERTAIN'] } } }),
      ]);
      const sells = await this.prisma.swingPlanOrder.findMany({ where: { side: 'SELL', signalId: { in: trades.map((t) => t.id) }, day: { lt: today } } });
      for (const t of trades) {
        const soldBefore = sells.reduce((sum, o) => sum + (o.signalId === t.id && o.day < today ? o.fillQty : 0), 0);
        add(plan.sellable, t.tradingsymbol, t.qty - soldBefore);
        if (t.buyDay < today) add(plan.holdings, t.tradingsymbol, t.qty - soldBefore);
        else add(plan.bought, t.tradingsymbol, t.qty);
      }
      for (const o of buys) add(plan.bought, o.tradingsymbol, o.qty);
      return plan;
    } catch (err) {
      // Tracking the owner's other trades must go on.
      this.log.error(`[swing-plan] plan shares not read: ${err instanceof Error ? err.message : err}`);
      return { bought: new Map(), sellable: new Map(), holdings: new Map() };
    }
  }
}
