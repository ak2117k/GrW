import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { PortfolioService } from '../services/portfolio.service';
import { LivePerformanceService } from '../services/live-performance.service';
import { ZoneCheckService } from '../services/zone-check.service';
import { CurrentUser } from '../../../common/decorators';
import {
  DateRangeDto,
  JournalFilterDto,
  MonthlyReportDto,
  ChartTradesQueryDto,
} from '../dto/portfolio.dto';

@ApiTags('Portfolio')
@Controller('api/portfolio')
export class PortfolioController {
  constructor(
    private readonly portfolioService: PortfolioService,
    private readonly livePerformance: LivePerformanceService,
    private readonly zoneCheck: ZoneCheckService,
  ) {}

  /**
   * LIVE (real-money) dashboard for the caller: broker trackers (manual + model
   * positions) with AI-agent / manual / trigger exit attribution, realised P&L by
   * IST exit day, open unrealised P&L. Paper trades are not included.
   */
  @Get('live/dashboard')
  @ApiOperation({ summary: 'Live trading dashboard (real broker trades, no paper)' })
  async getLiveDashboard(@CurrentUser('userId') userId: string) {
    return this.livePerformance.getDashboard(userId);
  }

  /** LIVE trade journal for the caller (newest activity first). */
  @Get('live/journal')
  @ApiOperation({ summary: 'Live trade journal (real broker trades, with who closed each)' })
  async getLiveJournal(@CurrentUser('userId') userId: string) {
    const trades = await this.livePerformance.listLiveTrades(userId);
    return { trades, total: trades.length };
  }

  /** Journal → Zones: did the zones back each trade, and would the zone exit have done better. */
  @Get('zone-check')
  @ApiOperation({ summary: 'Zone verdict and zone-exit result per trade (last 90 days)' })
  async getZoneCheck(@CurrentUser('userId') userId: string) {
    return { trades: await this.zoneCheck.list(userId) };
  }

  @Get('summary')
  @ApiOperation({ summary: 'Get overall portfolio summary' })
  @ApiResponse({ status: 200, description: 'Portfolio summary returned' })
  async getSummary() {
    return this.portfolioService.getSummary();
  }

  @Get('equity-curve')
  @ApiOperation({ summary: 'Get equity curve data' })
  @ApiResponse({ status: 200, description: 'Equity curve data returned' })
  async getEquityCurve(@Query() dto: DateRangeDto) {
    const now = new Date();
    const from = dto.from ? new Date(dto.from) : new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    const to = dto.to ? new Date(dto.to) : now;
    return this.portfolioService.getEquityCurve(from, to);
  }

  @Get('daily-pnl')
  @ApiOperation({ summary: 'Get daily P&L data' })
  @ApiResponse({ status: 200, description: 'Daily P&L data returned' })
  async getDailyPnl(@Query() dto: DateRangeDto) {
    const now = new Date();
    const from = dto.from ? new Date(dto.from) : new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const to = dto.to ? new Date(dto.to) : now;
    return this.portfolioService.getDailyPnL(from, to);
  }

  @Get('segments')
  @ApiOperation({ summary: 'Get P&L breakdown by segment' })
  @ApiResponse({ status: 200, description: 'Segment breakdown returned' })
  async getSegments() {
    return this.portfolioService.getSegmentBreakdown();
  }

  @Get('strategies')
  @ApiOperation({ summary: 'Get performance by strategy' })
  @ApiResponse({ status: 200, description: 'Strategy performance returned' })
  async getStrategies() {
    return this.portfolioService.getStrategyPerformance();
  }

  @Get('journal')
  @ApiOperation({ summary: 'Get trade journal (paginated, filtered)' })
  @ApiResponse({ status: 200, description: 'Trade journal returned' })
  async getJournal(@Query() dto: JournalFilterDto) {
    return this.portfolioService.getTradeJournal({
      from: dto.from ? new Date(dto.from) : undefined,
      to: dto.to ? new Date(dto.to) : undefined,
      strategy: dto.strategy,
      segment: dto.segment,
      paperLive: dto.paperLive,
      status: dto.status,
      side: dto.side,
      vixRegime: dto.vixRegime,
      exitReasonTag: dto.exitReasonTag,
      page: dto.page ?? 1,
      limit: dto.limit ?? 20,
      sortBy: dto.sortBy ?? 'date',
      order: dto.order ?? 'desc',
    });
  }

  @Get('chart-trades')
  @ApiOperation({ summary: 'Get the paper positions on an instrument (by token), shaped for chart annotation' })
  @ApiResponse({ status: 200, description: 'Position markers returned' })
  async getChartTrades(@Query() dto: ChartTradesQueryDto) {
    return this.portfolioService.getChartTrades(dto.token);
  }

  @Get('monthly-report')
  @ApiOperation({ summary: 'Get monthly performance report' })
  @ApiResponse({ status: 200, description: 'Monthly report returned' })
  async getMonthlyReport(@Query() dto: MonthlyReportDto) {
    return this.portfolioService.getMonthlyReport(dto.year, dto.month);
  }
}
