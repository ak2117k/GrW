import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { mcxProxyParent } from '../../signal-trader/domain/mcx-chain';
import { MarketSheetService } from './market-sheet.service';

const INDICES = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'];
const COMMODITIES = ['CRUDEOIL', 'NATURALGAS', 'GOLD', 'SILVER', 'COPPER'];

/**
 * Keeps the market sheet ready (2026-12-23): 20 s after every 15-minute candle closes, the pages of the main indices and
 * commodities and of every name held or called today are read again. Database reads only, one name at a time.
 */
@Injectable()
export class MarketSheetRefresherService {
  private readonly logger = new Logger(MarketSheetRefresherService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly sheets: MarketSheetService,
  ) {}

  @Cron('20 */15 9-23 * * 1-5', { name: 'market-sheet-refresh', timeZone: 'Asia/Kolkata' })
  async tick(): Promise<void> {
    await this.refresh(new Date());
  }

  /** Never throws. */
  async refresh(now: Date): Promise<void> {
    if (process.env.MARKET_SHEET !== 'shadow' || this.running) return;
    this.running = true;
    const started = Date.now();
    let failed = 0;
    try {
      const ist = new Date(now.getTime() + 19_800_000);
      const stocksOpen = ist.getUTCHours() * 60 + ist.getUTCMinutes() <= 15 * 60 + 45;
      const wanted = await this.names(ist).catch((err: Error) => {
        this.logger.warn(`[market-sheet] held / called names: ${err.message}`);
        return [] as string[];
      });
      const commodity = (n: string) => COMMODITIES.includes(mcxProxyParent(n) ?? n);
      const names = [...new Set([...INDICES, ...COMMODITIES, ...wanted])].filter((n) => stocksOpen || commodity(n));
      for (const n of names) await this.sheets.prepare(n, now).catch(() => failed++);
      this.logger.log(`[market-sheet] ${names.length} pages ready in ${Date.now() - started} ms${failed ? `, ${failed} failed` : ''}`);
    } finally {
      this.running = false;
    }
  }

  /** Underlyings of today's signals and of the open positions. */
  private async names(ist: Date): Promise<string[]> {
    const today = new Date(`${ist.toISOString().slice(0, 10)}T00:00:00+05:30`);
    const rows = await this.prisma.$queryRaw<Array<{ name: string }>>`
      SELECT upper("underlying") AS name FROM "trade_signals" WHERE "received_at" >= ${today}
      UNION
      SELECT upper(i.name) FROM "trade_trackers" t
      JOIN "instruments" i ON i.token = t.token AND i.exchange::text = t.exchange AND i.symbol = t.symbol
      WHERE t.status = 'OPEN' AND t.kind = 'POSITION'`;
    return rows.map((r) => r.name).filter(Boolean);
  }
}
