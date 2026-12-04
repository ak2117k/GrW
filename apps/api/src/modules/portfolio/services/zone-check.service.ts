import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';

const DAYS = 90;

export interface ZoneCheckRow {
  id: string;
  book: 'live' | 'paper';
  symbol: string;
  entryTime: string | null;
  status: 'OPEN' | 'CLOSED';
  /** Did the zones back the entry. */
  agreed: boolean;
  /** Gross rupees as the trade really ended; null while open. */
  actualPnl: number | null;
  /** Gross rupees had the zone rule exited it; the actual result when the rule never exited first. */
  zonePnl: number | null;
  zoneExit: string | null;
}

type Trade = { entryPrice: number | null; exitPrice: number | null; pnl: number | null; status: string };

/** The rupees the zone exit would have made, scaled from the trade's own result (so lot and contract size are right). */
export function zonePnlOf(t: Trade, zonePrice: number | null): number | null {
  if (t.status !== 'CLOSED' || t.pnl === null) return null;
  if (zonePrice === null) return t.pnl;
  if (t.entryPrice === null || t.exitPrice === null || t.exitPrice === t.entryPrice) return null;
  return Math.round((t.pnl / (t.exitPrice - t.entryPrice)) * (zonePrice - t.entryPrice) * 100) / 100;
}

/** Journal → Zones: each trade's zone verdict at entry and what the zone exit would have made (written by ZoneWatchService). */
@Injectable()
export class ZoneCheckService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string): Promise<ZoneCheckRow[]> {
    const recs = await this.prisma.paperExitShadow.findMany({
      where: { rule: 'ZONE', createdAt: { gte: new Date(Date.now() - DAYS * 86_400_000) } },
      orderBy: { createdAt: 'desc' },
    });
    const ids = recs.map((r) => r.tradeId);
    const base = { id: true, entryPrice: true, exitPrice: true, pnl: true, status: true, entryTime: true } as const;
    const [paper, live] = await Promise.all([
      this.prisma.trade.findMany({ where: { id: { in: ids }, userId }, select: { ...base, instrument: { select: { symbol: true } } } }),
      this.prisma.tradeTracker.findMany({ where: { id: { in: ids }, userId }, select: { ...base, symbol: true } }),
    ]);
    type Row = Trade & { symbol: string; book: 'live' | 'paper'; entryTime: Date | null };
    const by = new Map<string, Row>([
      ...paper.map((t) => [t.id, { ...t, symbol: t.instrument.symbol, book: 'paper' as const }] as const),
      ...live.map((t) => [t.id, { ...t, book: 'live' as const }] as const),
    ]);
    return recs.flatMap((r) => {
      const t = by.get(r.tradeId);
      if (!t) return [];
      const closed = t.status === 'CLOSED';
      return [{
        id: r.tradeId, book: t.book, symbol: t.symbol, entryTime: t.entryTime?.toISOString() ?? null, status: closed ? ('CLOSED' as const) : ('OPEN' as const),
        agreed: (r.detail as { agree?: boolean } | null)?.agree === true,
        actualPnl: closed ? t.pnl : null, zonePnl: zonePnlOf(t, r.price), zoneExit: r.reason,
      }];
    });
  }
}
