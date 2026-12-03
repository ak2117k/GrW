import { Inject, Injectable, Logger } from '@nestjs/common';
import { contractValueFactor } from '@td/shared';
import { PrismaService } from '../../common/prisma/prisma.service';
import { BrokerOverviewService } from '../credential-vault/services/broker-overview.service';
import { istDayStartUtc } from '../sentinel-executor/domain/exit-order';
import { fundsCheck, requiredFunds, usableFunds } from '../signal-trader/domain/funds';
import type { EntryPlan } from '../signal-trader/domain/gate';
import type { SignalTraderConfig } from '../signal-trader/domain/signal-trader.config';
import { MIRRORED_PAPER_STRATEGIES, isLearningPaper } from '../trade-engine/domain/paper-book';

export const PAPER_MIRROR_CONFIG = Symbol('PAPER_MIRROR_CONFIG');

export interface MirrorAsk {
  plan: EntryPlan;
  kind: 'CE' | 'PE';
  strike: number;
}
export interface MirrorRefusal {
  key: 'no-stop' | 'trades-today' | 'daily-loss' | 'funds' | 'unreadable';
  why: string;
}

/** Would the live trader refuse this entry? Its own limits (stop, trades a day, daily loss, funds). null = it would take it. */
export function mirrorRefusal(
  i: MirrorAsk & { available: number | null; deployed: number; tradesToday: number; lossToday: number; cfg: Pick<SignalTraderConfig, 'maxTradesPerDay' | 'dailyLossStop' | 'fundsBufferPct' | 'futMarginPct'> },
): MirrorRefusal | null {
  if (!(i.plan.sl > 0)) return { key: 'no-stop', why: 'no stop-loss' };
  if (i.tradesToday >= i.cfg.maxTradesPerDay) return { key: 'trades-today', why: `${i.tradesToday} of ${i.cfg.maxTradesPerDay} trades already taken today` };
  if (i.lossToday >= i.cfg.dailyLossStop) return { key: 'daily-loss', why: `loss today ₹${Math.round(i.lossToday)} reached the ₹${i.cfg.dailyLossStop} stop` };
  const left = i.available === null ? null : i.available - i.deployed;
  const f = fundsCheck(left, requiredFunds(i.plan, { instrumentKind: i.kind, strike: i.strike }, i.cfg));
  return f.funds.ok === false ? { key: 'funds', why: f.detail } : null;
}

/** Holds paper entries to live's limits, counted over the paper book itself (learning trades use nothing up). */
@Injectable()
export class PaperMirrorService {
  private readonly logger = new Logger(PaperMirrorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly broker: BrokerOverviewService,
    @Inject(PAPER_MIRROR_CONFIG) private readonly cfg: SignalTraderConfig,
  ) {}

  async refusal(ask: MirrorAsk, now = new Date()): Promise<MirrorRefusal | null> {
    try {
      const day = istDayStartUtc(now);
      const open = ['OPEN', 'PARTIALLY_FILLED'];
      const rows = await this.prisma.trade.findMany({
        where: { isPaperTrade: true, strategy: { in: [...MIRRORED_PAPER_STRATEGIES] }, OR: [{ status: { in: open } }, { createdAt: { gte: day } }, { exitTime: { gte: day } }] },
        include: { instrument: true },
      });
      const book = rows.filter((t) => !isLearningPaper(t));
      const deployed = book
        .filter((t) => open.includes(t.status))
        .reduce((s, t) => s + (t.entryPrice ?? 0) * t.quantity * contractValueFactor(t.instrument?.exchange, t.instrument?.symbol), 0);
      const pnlToday = book.filter((t) => t.status === 'CLOSED' && t.exitTime && t.exitTime >= day).reduce((s, t) => s + (t.pnl ?? 0), 0);
      const owner = this.cfg.ownerUserId;
      const available = owner ? await this.broker.getFunds(owner).then(usableFunds).catch(() => null) : null;
      return mirrorRefusal({ ...ask, available, deployed, tradesToday: book.filter((t) => t.createdAt >= day).length, lossToday: Math.max(0, -pnlToday), cfg: this.cfg });
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[paper-mirror] paper book unreadable: ${why}`);
      return { key: 'unreadable', why: `paper book unreadable: ${why}` };
    }
  }
}
