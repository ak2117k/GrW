import { Injectable, Logger, Optional } from '@nestjs/common';
import { MultiTimeframeReaderService } from '../../trade-sentinel/services/multi-timeframe-reader.service';
import { ZoneWatchService } from '../../trade-sentinel/zones/zone-watch.service';
import { bullishExposure } from '../domain/exposure';
import type { DeskTradeChartPort, PositionChart } from '../domain/desk.types';
import { positionChart } from '../domain/position-chart';

/**
 * A live position's chart for the desk manager (owner 8 Dec): the zone view the trade's agent last saw (ZoneWatchService
 * keeps it from the sentinel's 30 s pass) and the multi-timeframe read the sentinel already caches. No broker call of its
 * own: both are in-memory reads (the trend read loads once, then is served from cache). Never throws.
 */
@Injectable()
export class DeskTradeChartAdapter implements DeskTradeChartPort {
  private readonly logger = new Logger(DeskTradeChartAdapter.name);

  constructor(
    @Optional() private readonly zones?: ZoneWatchService,
    @Optional() private readonly charts?: MultiTimeframeReaderService,
  ) {}

  async chartFor(
    p: { trackerId: string; symbol: string; exchange: string; underlying: string | null; qty: number },
    userId: string,
    now: Date,
  ): Promise<PositionChart | null> {
    try {
      const zone = this.zones?.latest(p.trackerId, now) ?? null;
      const u = p.underlying?.trim().toUpperCase();
      // Same cache key the sentinel and the zone watch use: SYMBOL with MCX or NSE.
      const mtf = u && this.charts ? await this.charts.read(u, p.exchange === 'MCX' ? 'MCX' : 'NSE', userId).catch(() => null) : null;
      return positionChart(zone, mtf, bullishExposure(p.symbol, p.qty), this.zones?.lastBar(p.trackerId, now) ?? null);
    } catch (e) {
      this.logger.warn(`[desk-chart] ${p.symbol}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }
}
