import { Injectable, Logger } from '@nestjs/common';
import { SettingsService } from '../../settings/services/settings.service';
import { TradeRepository } from '../repositories/trade.repository';
import { PaperTradeService } from './paper-trade.service';
import {
  ExecuteTradeDto,
  RiskValidation,
  DailyRiskStatus,
} from '../dto/trade.dto';
import {
  MARKET_OPEN_HOUR,
  MARKET_OPEN_MINUTE,
  MARKET_CLOSE_HOUR,
  MARKET_CLOSE_MINUTE,
  MCX_OPEN_HOUR,
  MCX_OPEN_MINUTE,
  MCX_CLOSE_HOUR,
  MCX_CLOSE_MINUTE,
} from '@td/shared/constants';
import { formatTradeRejection } from '../../../common/utils/trade-rejection-log';

/**
 * Paper strategies whose open positions form their own concurrent-positions pool (paper only).
 * The strings are signal-trader's SIGNAL_PAPER_STRATEGY and entry-engine's ENGINE_ENTRY_STRATEGY; kept
 * literal so trade-engine does not import them.
 */
export const ISOLATED_PAPER_STRATEGIES: ReadonlySet<string> = new Set(['TELEGRAM_SIGNAL_NO_FUNDS', 'ENGINE_ENTRY', 'REENTRY_WATCH', 'AI_SETUP']);
/** The entry tag of a learning-mode Telegram paper trade (no stop, no account caps). */
export const LEARNING_PAPER_TAG = 'learn';

/**
 * RISK_LIVE_POSITIONS_LIVE_ONLY (default on; 'false' / '0' / 'off' = rollback): a live order's
 * max-concurrent-positions check counts live open trades only, not paper ones (see checkMaxConcurrentPositions),
 * and its DUPLICATE check matches live open trades only (see checkDuplicatePosition).
 */
export function livePositionsLiveOnly(raw: string | undefined = process.env.RISK_LIVE_POSITIONS_LIVE_ONLY): boolean {
  return !['false', '0', 'off'].includes(String(raw ?? '').trim().toLowerCase());
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function isLearningPaper(r: Pick<ExecuteTradeDto, 'isPaper' | 'strategy'> & { entryTags?: string[] }): boolean {
  return r.isPaper === true && !!r.strategy && ISOLATED_PAPER_STRATEGIES.has(r.strategy) && (r.entryTags ?? []).includes(LEARNING_PAPER_TAG);
}

/**
 * Risk Manager Service
 *
 * NON-NEGOTIABLE safety layer. Every trade MUST pass through validateTrade()
 * before execution. This service cannot be bypassed.
 */
@Injectable()
export class RiskManagerService {
  private readonly logger = new Logger(RiskManagerService.name);

  /** Kill switch state — when active, ALL trades are rejected. */
  private killSwitchActive = false;
  private killSwitchReason = '';
  private killSwitchTimestamp: Date | null = null;

  /** Running total of today's unrealized P&L (updated externally). */
  private currentUnrealizedPnl = 0;

  /** Capital currently deployed in open positions. */
  private currentCapitalDeployed = 0;

  constructor(
    private readonly settingsService: SettingsService,
    private readonly tradeRepository: TradeRepository,
    private readonly paperTradeService: PaperTradeService,
  ) {}

  /**
   * Validate a trade request against ALL risk rules.
   * ALL checks must pass. Returns { allowed: false, reason } on first failure.
   */
  async validateTrade(request: ExecuteTradeDto): Promise<RiskValidation> {
    // 0. Kill switch — absolute first check, no exceptions
    if (this.killSwitchActive) {
      const reason = `Kill switch active: ${this.killSwitchReason}`;
      this.logger.warn(
        formatTradeRejection({
          symbol: request.symbol,
          side: request.side,
          stage: 'execution',
          reason,
        }),
      );
      return { allowed: false, reason, limitName: 'KILL_SWITCH', limitValue: null, exposureUsed: null };
    }

    // The Telegram paper LEARNING track (owner 2026-10-27, for some days): every call is paper-traded
    // to test the AI judge, so the account caps (daily loss, positions, capital) do not apply to it.
    // Paper only, its own isolated strategy, tagged 'learn'; the kill switch above still applies.
    if (isLearningPaper(request)) return { allowed: true };

    const settings = await this.settingsService.getSettings();

    // 1. Max daily loss check
    const dailyLossCheck = await this.checkMaxDailyLoss(
      settings.maxDailyLoss,
      request,
    );
    if (!dailyLossCheck.allowed) return dailyLossCheck;

    // 2. Max concurrent positions check
    const positionCheck = await this.checkMaxConcurrentPositions(
      settings.maxConcurrentPositions,
      request,
    );
    if (!positionCheck.allowed) return positionCheck;

    // 3. Max capital per trade check
    const capitalCheck = this.checkMaxCapitalPerTrade(
      request,
      settings.maxCapitalPerTrade,
    );
    if (!capitalCheck.allowed) return capitalCheck;

    // 3b. Available paper cash check — paper BUY orders cannot exceed the
    // virtual cash balance. SELL orders are not gated here: closing a long
    // returns cash, and opening a short credits cash. This mirrors what a
    // real brokerage margin engine would reject before the order leaves.
    // A LIVE order never meets the virtual paper cash (F4 2026-11-30): prod user_settings has
    // paperTrading=true, so this check ran on live BUYs too — paper must never count against live.
    if (settings.paperTrading && request.side === 'BUY' && request.isPaper !== false) {
      const paperCashCheck = this.checkPaperCashSufficient(request);
      if (!paperCashCheck.allowed) return paperCashCheck;
    }

    // 4. Market hours check
    if (settings.tradingHoursOnly) {
      const hoursCheck = this.checkMarketHours(request);
      if (!hoursCheck.allowed) return hoursCheck;
    }

    // 5. Duplicate position check
    const duplicateCheck = await this.checkDuplicatePosition(request);
    if (!duplicateCheck.allowed) return duplicateCheck;

    this.logger.log(
      `Trade validated: ${request.side} ${request.symbol} x${request.quantity}`,
    );
    return { allowed: true };
  }

  /**
   * Check if kill switch is currently active.
   */
  isKillSwitchActive(): boolean {
    return this.killSwitchActive;
  }

  /**
   * Activate the kill switch. This immediately blocks ALL new trades.
   * The caller is responsible for closing existing positions.
   */
  activateKillSwitch(reason: string): void {
    this.killSwitchActive = true;
    this.killSwitchReason = reason;
    this.killSwitchTimestamp = new Date();
    this.logger.error(
      `KILL SWITCH ACTIVATED: ${reason} at ${this.killSwitchTimestamp.toISOString()}`,
    );
  }

  /**
   * Deactivate the kill switch. Should only be done manually/deliberately.
   */
  deactivateKillSwitch(): void {
    this.logger.warn('Kill switch DEACTIVATED');
    this.killSwitchActive = false;
    this.killSwitchReason = '';
    this.killSwitchTimestamp = null;
  }

  /**
   * Update the current unrealized P&L (called by PositionManagerService).
   */
  updateUnrealizedPnl(unrealizedPnl: number): void {
    this.currentUnrealizedPnl = unrealizedPnl;
  }

  /**
   * Update capital currently deployed in open positions.
   */
  updateCapitalDeployed(capital: number): void {
    this.currentCapitalDeployed = capital;
  }

  /**
   * Get a snapshot of the current daily risk status.
   */
  async getDailyRiskStatus(): Promise<DailyRiskStatus> {
    const settings = await this.settingsService.getSettings();
    const realizedPnl = await this.tradeRepository.getDailyPnL(new Date());
    const openTrades = await this.tradeRepository.getOpenTrades();
    const totalDailyLoss = realizedPnl + this.currentUnrealizedPnl;

    // Capital deployed = summed entry value of every open trade. Derived
    // from the open trades (not the mutable currentCapitalDeployed counter,
    // which only advances on a matching tick) so it is restart-safe and
    // consistent with positionsUsed.
    const capitalDeployed = openTrades.reduce(
      (sum, t) => sum + (t.entryPrice ?? 0) * t.quantity,
      0,
    );

    return {
      dailyLossUsed: Math.abs(Math.min(0, totalDailyLoss)),
      dailyLossLimit: settings.maxDailyLoss,
      positionsUsed: openTrades.length,
      positionsLimit: settings.maxConcurrentPositions,
      capitalDeployed,
      capitalLimit: settings.maxCapitalPerTrade * settings.maxConcurrentPositions,
      killSwitchActive: this.killSwitchActive,
    };
  }

  // ------------------------------------------------------------------
  //  Private risk checks
  // ------------------------------------------------------------------

  private async checkMaxDailyLoss(
    maxDailyLoss: number,
    request: ExecuteTradeDto,
  ): Promise<RiskValidation> {
    // The daily loss limit guards REAL money only (owner 2026-12-01): a GOLD paper re-entry was refused
    // "Max daily loss limit reached: loss=8822.15, limit=5000" by today's live loss. A paper trade risks no
    // money and is the experiment that measures the rule, so a paper request skips this check entirely.
    if (request.isPaper === true) return { allowed: true };

    // A LIVE order counts only LIVE closed trades (prod 2026-11-19): the paper learning track lost ₹19,166
    // on paper, and that blocked three approved live MCX calls (GOLD 120000 PE, CRUDEOIL 7400/7450 PE)
    // as "Max daily loss limit reached" — the same paper-counts-as-real bug as the positions check above.
    // The unrealized figure is the trade-engine's own (paper) positions, so it is left out too. Real
    // money's daily stop is the signal trader's daily_signal_loss (its trackers' P&L) and the exit gate's
    // HARD_DAILY_LOSS. RISK_LIVE_POSITIONS_LIVE_ONLY=false rolls this back with the positions check.
    const liveOnly = request.isPaper === false && livePositionsLiveOnly();
    const realizedPnl = liveOnly
      ? await this.tradeRepository.getDailyPnL(new Date(), { isPaperTrade: false })
      : await this.tradeRepository.getDailyPnL(new Date());
    const totalDailyPnl = realizedPnl + (liveOnly ? 0 : this.currentUnrealizedPnl);

    // If total P&L is negative and exceeds the max daily loss threshold
    if (totalDailyPnl < 0 && Math.abs(totalDailyPnl) >= maxDailyLoss) {
      const reason = `Max daily loss limit reached: loss=${Math.abs(totalDailyPnl).toFixed(2)}, limit=${maxDailyLoss}`;
      this.logger.warn(
        formatTradeRejection({
          symbol: request.symbol,
          side: request.side,
          stage: 'execution',
          reason,
        }),
      );
      return { allowed: false, reason, limitName: 'MAX_DAILY_LOSS', limitValue: maxDailyLoss, exposureUsed: round2(Math.abs(totalDailyPnl)) };
    }

    return { allowed: true };
  }

  private async checkMaxConcurrentPositions(
    maxPositions: number,
    request: ExecuteTradeDto,
  ): Promise<RiskValidation> {
    const all = await this.tradeRepository.getOpenTrades();
    // An isolated PAPER track (the Telegram paper test) has its own pool of open positions, so the
    // paper scanner's trades cannot starve it (and vice versa). Paper only: a live order always
    // counts every open trade.
    const pool = request.isPaper === true && request.strategy && ISOLATED_PAPER_STRATEGIES.has(request.strategy) ? request.strategy : null;
    // Inside that pool, carried (BTST / POSITIONAL) paper trades held for days have their own slots,
    // so a few swing picks cannot block the day's intraday calls (owner 2026-10-27).
    const carried = (positionType: unknown) => String(positionType ?? 'INTRADAY').toUpperCase() !== 'INTRADAY';
    // A LIVE order counts only LIVE open trades (prod 2026-11-04): the 9 stale scanner paper trades the
    // owner keeps open + 1 old WATCH paper trade filled maxConcurrentPositions (10/10), so every live
    // signal entry since 2026-11-03 13:17 IST came back liveGateBlocked='risk_manager' — 14 calls, zero
    // real orders, the GOLD27NOV26150000CE call of 4 Nov among them. A paper position is not real
    // exposure. RISK_LIVE_POSITIONS_LIVE_ONLY=false rolls back to counting every open trade.
    const liveOnly = request.isPaper === false && livePositionsLiveOnly();
    const openTrades = pool
      ? all.filter((t) => t.isPaperTrade === true && t.strategy === pool && carried(t.positionType) === carried(request.positionType))
      : liveOnly
        ? all.filter((t) => t.isPaperTrade === false)
        : all;

    if (openTrades.length >= maxPositions) {
      const reason = `Max concurrent positions reached: ${openTrades.length}/${maxPositions}`;
      this.logger.warn(
        formatTradeRejection({
          symbol: request.symbol,
          side: request.side,
          stage: 'execution',
          reason,
        }),
      );
      return { allowed: false, reason, limitName: 'MAX_CONCURRENT', limitValue: maxPositions, exposureUsed: openTrades.length };
    }

    return { allowed: true };
  }

  private checkMaxCapitalPerTrade(
    request: ExecuteTradeDto,
    maxCapital: number,
  ): RiskValidation {
    const estimatedPrice = request.price ?? request.triggerPrice ?? 0;
    const orderValue = estimatedPrice * request.quantity;

    if (orderValue > maxCapital) {
      const reason = `Order value ${orderValue.toFixed(2)} exceeds max capital per trade: ${maxCapital}`;
      this.logger.warn(
        formatTradeRejection({
          symbol: request.symbol,
          side: request.side,
          stage: 'execution',
          reason,
        }),
      );
      // Recorded, not changed (F4): a futures call's notional always exceeds the ₹2,00,000 cap — owner's decision.
      return { allowed: false, reason, limitName: 'MAX_CAPITAL', limitValue: maxCapital, exposureUsed: round2(orderValue) };
    }

    return { allowed: true };
  }

  /**
   * Paper-only: reject BUY orders that exceed the available virtual cash.
   * For MARKET orders, request.price is often undefined — we fall back to
   * triggerPrice. If we still can't estimate (both undefined), we allow
   * the order through and let the simulator fill it; the worst case is a
   * temporary negative balance until next tick triggers PositionManager.
   */
  private checkPaperCashSufficient(
    request: ExecuteTradeDto,
  ): RiskValidation {
    const estimatedPrice = request.price ?? request.triggerPrice ?? 0;
    if (estimatedPrice <= 0) {
      // Cannot estimate — let the simulator handle it. Logged so we notice
      // if this is happening often and need a better price source.
      this.logger.debug(
        `Paper cash check skipped — no estimable price for ${request.symbol} ` +
          `(price=${request.price}, triggerPrice=${request.triggerPrice})`,
      );
      return { allowed: true };
    }
    const orderValue = estimatedPrice * request.quantity;
    const available = this.paperTradeService.getVirtualBalance();
    if (orderValue > available) {
      const reason =
        `Insufficient paper cash: need ₹${orderValue.toLocaleString('en-IN', { maximumFractionDigits: 0 })}, ` +
        `available ₹${available.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
      this.logger.warn(
        formatTradeRejection({
          symbol: request.symbol,
          side: request.side,
          stage: 'execution',
          reason,
        }),
      );
      return { allowed: false, reason, limitName: 'PAPER_CASH', limitValue: round2(available), exposureUsed: round2(orderValue) };
    }
    return { allowed: true };
  }

  private checkMarketHours(request: ExecuteTradeDto): RiskValidation {
    // Resting paper orders (LIMIT / STOPLOSS) are exempt from the trading-hours
    // gate: their whole point is to sit unfilled until price reaches them, and
    // the paper engine only fills them on live ticks (which arrive during market
    // hours anyway). This lets a trader stage a resting order after hours for
    // the next session. MARKET orders still need a live fill, and LIVE orders
    // (isPaper === false) still respect hours + the LIVE_TRADING_ENABLED gate.
    const isResting =
      request.orderType === 'LIMIT' ||
      request.orderType === 'STOPLOSS' ||
      request.orderType === 'STOPLOSS_MARKET';
    const isPaperOrder = request.isPaper !== false; // missing ⇒ paper-safe default
    if (isResting && isPaperOrder) {
      return { allowed: true };
    }

    const exchange = request.exchange;
    const now = new Date();
    // Convert to IST (UTC+5:30)
    const istOffset = 5.5 * 60 * 60 * 1000;
    const istTime = new Date(now.getTime() + istOffset + now.getTimezoneOffset() * 60 * 1000);
    const hours = istTime.getHours();
    const minutes = istTime.getMinutes();
    const timeInMinutes = hours * 60 + minutes;

    let openMinutes: number;
    let closeMinutes: number;

    if (exchange === 'MCX') {
      openMinutes = MCX_OPEN_HOUR * 60 + MCX_OPEN_MINUTE;
      closeMinutes = MCX_CLOSE_HOUR * 60 + MCX_CLOSE_MINUTE;
    } else {
      openMinutes = MARKET_OPEN_HOUR * 60 + MARKET_OPEN_MINUTE;
      closeMinutes = MARKET_CLOSE_HOUR * 60 + MARKET_CLOSE_MINUTE;
    }

    if (timeInMinutes < openMinutes || timeInMinutes > closeMinutes) {
      const reason = `Outside trading hours for ${exchange}: current IST ${hours}:${String(minutes).padStart(2, '0')}, market ${Math.floor(openMinutes / 60)}:${String(openMinutes % 60).padStart(2, '0')}-${Math.floor(closeMinutes / 60)}:${String(closeMinutes % 60).padStart(2, '0')}`;
      this.logger.warn(
        formatTradeRejection({
          symbol: request.symbol,
          side: request.side,
          stage: 'execution',
          reason,
        }),
      );
      return { allowed: false, reason, limitName: 'MARKET_HOURS', limitValue: null, exposureUsed: `${hours}:${String(minutes).padStart(2, '0')}` };
    }

    return { allowed: true };
  }

  private async checkDuplicatePosition(
    request: ExecuteTradeDto,
  ): Promise<RiskValidation> {
    const all = await this.tradeRepository.getOpenTrades();
    // A LIVE order is a duplicate only of a LIVE open trade (F4 2026-11-30): the 11-24 21:11 live GOLD
    // call was blocked by an open PAPER trade (TELEGRAM_SIGNAL_NO_FUNDS) on the same contract. A paper
    // position is not real exposure. A paper order still sees every open trade, as before.
    // Rollback: RISK_LIVE_POSITIONS_LIVE_ONLY=false (same switch as the positions check).
    const liveOnly = request.isPaper === false && livePositionsLiveOnly();
    const openTrades = liveOnly ? all.filter((t) => t.isPaperTrade === false) : all;

    const duplicate = openTrades.find(
      (trade) =>
        (trade as any).instrument?.symbol === request.symbol &&
        (trade as any).instrument?.exchange === request.exchange &&
        trade.side === request.side,
    );

    if (duplicate) {
      const reason = `Duplicate position: already have an open ${request.side} position in ${request.symbol} on ${request.exchange}`;
      this.logger.warn(
        formatTradeRejection({
          symbol: request.symbol,
          side: request.side,
          stage: 'execution',
          reason,
        }),
      );
      return { allowed: false, reason, limitName: 'DUPLICATE', limitValue: null, exposureUsed: request.symbol };
    }

    return { allowed: true };
  }
}
