import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { istMinutes, lastDueTradingDay } from '../../ops-manager/contracts/window';
import { splitFactor } from '../domain/series';
import type { DayBar, Series } from '../domain/types';
import { LIVE_DEPS, type SwingDeps } from '../services/swing-plan.deps';
import { type SwingQuote, SwingPricesService } from '../services/swing-prices.service';
import { ChartinkClient } from './chartink.client';
import { sameClause } from './clause';
import { eventText, scanText } from './messages';
import { type TradeEvent, type SwingTrade, closeAll, onSignal, openTrade, restateTrade, step } from './trade';
import { type Pick, type SavedTrade, type Screener, ScreenerRepository } from './screener.repository';

/** For each screener. */
export const MAX_OPEN = 20;
const SCAN_FROM = 15 * 60 + 10;
const SCAN_TO = 15 * 60 + 25;
const OPEN_MIN = 9 * 60 + 15;
const CLOSE_MIN = 15 * 60 + 30;
/** The last look of the day, when day-180 sales are made. */
const LAST_LOOK = 15 * 60 + 25;
/** More than any price band allows in one day without a split. */
const WILD = 0.21;
const compact = (ymd: string | null) => (ymd ?? '').replace(/-/g, '');
const istDay = (at: Date) => new Date(at.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');

/** Small bonuses: the gap looks like a normal fall, but the exchange's restated previous close gives them away. */
const SMALL_BONUS = [4 / 5, 5 / 6, 6 / 7, 7 / 8, 10 / 11];
const near = (a: number, b: number, by: number) => Math.abs(a / b - 1) < by;
type Move = Parameters<typeof step>[1];

/** A quote that is complete and makes sense. */
const sane = (q: SwingQuote): q is Required<SwingQuote> => {
  const { open, high = 0, low = 0, ltp, volume } = q;
  return volume > 0 && open > 0 && low > 0 && low <= ltp && ltp <= high && low <= open && open <= high;
};
/** Still the last stored day's quote: before the first trade, or on a holiday missing from our calendar. */
const isOld = (q: SwingQuote, last?: DayBar) => !!last && near(q.open, last.o, 1e-4) && near(q.high ?? 0, last.h, 1e-4) && near(q.low ?? 0, last.l, 1e-4);

/**
 * The started screeners, on paper: at 15:10 Chartink says which stocks match, they are bought at the live price, and
 * every trade is followed each 5 minutes of the market day. There is no real-money mode.
 * Rule for every doubt: buy nothing, keep the trade as it is, and tell the owner. A missing price is never guessed.
 */
@Injectable()
export class ScreenerRunnerService {
  private readonly log = new Logger(ScreenerRunnerService.name);
  /** Mad prints in a row, by symbol. */
  private readonly wild = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly repo: ScreenerRepository,
    private readonly prices: SwingPricesService,
    private readonly chartink: ChartinkClient,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
  ) {}

  @Cron('*/5 9-15 * * 1-5', { name: 'screener-watch', timeZone: 'Asia/Kolkata' })
  async job(): Promise<void> {
    if (bootJobsEnabled()) await this.tick(new Date());
  }

  /** One look: first the open trades, then (15:10 to 15:25, until it has worked once) the scan. Never two at a time. */
  tick(now: Date): Promise<void> {
    return this.alone(async () => {
      const day = istDay(now);
      const minute = istMinutes(now);
      if (compact(lastDueTradingDay(now, 0)) !== day || minute < OPEN_MIN || minute >= CLOSE_MIN) return;
      try {
        await this.watch(day, minute);
      } catch (err) {
        // The scan must not be lost because one look at the trades failed.
        this.log.error(`[screener] watch failed: ${err instanceof Error ? err.message : err}`);
        await this.deps.send(`screener:watch:${day}`, `SCREENERS (PAPER) - could not check the open trades: ${err instanceof Error ? err.message : err}. It tries again every 5 minutes.`);
      }
      if (minute >= SCAN_FROM && minute <= SCAN_TO) for (const x of await this.repo.running()) await this.scan(x, day, minute);
    });
  }

  private alone<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** False when the kill switch is on or cannot be read. */
  private async buying(): Promise<boolean> {
    return this.deps.entryAllowed().catch(() => false);
  }

  // ---- open trades ----

  private async watch(day: string, minute: number): Promise<void> {
    const saved = await this.repo.live();
    if (!saved.length) return;
    const buying = await this.buying();
    const symbols = [...new Set(saved.map((s) => s.trade.symbol))];
    const quotes = await this.prices.quotes(symbols);
    const fresh = [...new Set(saved.filter((s) => s.trade.seen?.day !== day).map((s) => s.trade.symbol))];
    const series = await this.repo.series(fresh);
    const holding = new Map<string, number>();
    for (const s of saved) holding.set(s.screenerId, (holding.get(s.screenerId) ?? 0) + Number(s.trade.phase === 'HOLD'));
    const unread = new Set<string>();
    const locked = new Set<string>();

    for (const s of saved) {
      const t = s.trade;
      const events: TradeEvent[] = [];
      const move = (bar: Move, canBuy: boolean) => {
        const before = t.phase === 'HOLD';
        const open = holding.get(s.screenerId)!;
        events.push(...step(t, bar, canBuy && open < MAX_OPEN));
        holding.set(s.screenerId, open + Number(t.phase === 'HOLD') - Number(before));
      };
      // First look of the day: days this app missed are taken from NSE's daily prices, before today's.
      const history = series.get(t.symbol);
      if (history && t.seen?.day !== day) this.catchUp(t, history, day, (bar) => move(bar, false));

      const q = quotes.get(t.symbol);
      const bar = q ? this.piece(t, day, q, history) : null;
      if (bar) {
        move({ ...bar, eod: minute >= LAST_LOOK }, buying);
        if (bar.locked) locked.add(t.symbol);
      } else if (t.seen?.day !== day) unread.add(t.symbol);
      await this.repo.save(s);
      for (const e of events) await this.tell(s, e);
    }
    if (locked.size) {
      await this.deps.send(`screener:locked:${day}`, `SCREENERS (PAPER) - locked at the lower limit, so it can't be sold now: ${[...locked].join(', ')}. It sells at the first real price if the stop is broken.`);
    }
    if (unread.size && minute >= LAST_LOOK) {
      await this.deps.send(`screener:unread:${day}`, `SCREENERS (PAPER) - no usable price today for ${[...unread].join(', ')}. Their stops were not checked. Look at them yourself (halted, renamed or delisted?).`);
    }
  }

  /**
   * Runs the stored days after the trade's last one. A split on the way restates the trade first. Sales only: a stop
   * order would have worked while this app was down, but it could not have bought back at a price it never saw.
   */
  private catchUp(t: SwingTrade, h: Series, today: string, move: (b: Move) => void): void {
    const missed = h.days.filter((d) => d.d > t.lastDay && d.d < today);
    if (!missed.length) return;
    // Stored prices are already restated for later splits, so the trade's own last day shows by how much.
    const own = h.days.find((d) => d.d === t.lastDay);
    const q = own ? splitFactor(t.last, own.c) : null;
    if (q !== null) restateTrade(t, q);
    for (const d of missed) move({ d: d.d, o: d.o, h: d.h, l: d.l, c: d.c, eod: true, locked: d.h === d.l && d.c < t.last });
  }

  /** What happened to the price since the last look, or null when the quote cannot be trusted. */
  private piece(t: SwingTrade, day: string, q: SwingQuote, history?: Series): Omit<Move, 'eod'> | null {
    if (!sane(q)) return null;
    const { high, low, ltp } = q;
    if (t.seen?.day !== day) {
      const stored = history?.days.filter((d) => d.d < day).pop();
      if (isOld(q, stored)) return null;
      const last = stored?.c ?? t.last;
      const moved = q.prevClose / last;
      const split = splitFactor(last, q.open);
      const bonus = split === null ? SMALL_BONUS.find((r) => near(moved, r, 0.01)) : undefined;
      if (split !== null) {
        // The exchange restates its previous close on a split day; a bad print leaves it alone.
        if (near(moved, 1, 0.02)) return null;
      } else if (bonus === undefined && !near(moved, 1, 0.03)) return null;
      const factor = split ?? bonus;
      if (factor !== undefined) {
        restateTrade(t, factor);
        this.log.log(`[screener] ${t.symbol}: prices restated by ${factor.toFixed(4)} for a split or bonus`);
      }
      t.seen = { day, high, low };
      return { d: day, o: q.open, h: high, l: low, c: ltp, locked: high === low && ltp < t.last };
    }
    const seen = t.seen;
    const last = t.last;
    if (Math.abs(ltp / last - 1) > WILD) {
      // One mad print is ignored, two in a row are believed.
      const times = (this.wild.get(t.symbol) ?? 0) + 1;
      this.wild.set(t.symbol, times);
      if (times < 2) return null;
    } else this.wild.delete(t.symbol);
    const bar = { d: day, o: last, h: Math.max(last, ltp, high > seen.high ? high : 0), l: Math.min(last, ltp, low < seen.low ? low : Infinity), c: ltp, locked: high === low && ltp < q.prevClose };
    t.seen = { day, high: Math.max(seen.high, high), low: Math.min(seen.low, low) };
    return bar;
  }

  private async tell({ id, trade: t }: SavedTrade, e: TradeEvent): Promise<void> {
    await this.deps.send(`screener:${id}:${e.type}:${t.legs.length}`, eventText(t, e)).catch(() => false);
  }

  // ---- the 15:10 scan ----

  private async scan(x: Screener, day: string, minute: number): Promise<void> {
    if (await this.repo.scanned(x.id, day)) return;
    try {
      const now = await this.chartink.screener(x.slug);
      if (!x.rule || !x.planClause || !now.clause || !sameClause(now.clause, x.planClause)) {
        // The exit was chosen for other rules, so nothing is bought until the owner has looked.
        await this.repo.setStatus(x.id, 'RULES_CHANGED');
        await this.deps.send(`screener:changed:${x.id}:${day}`, `${x.name} (PAPER) - its rules on Chartink changed, so buying has stopped. Make a new report and press Start again. Open trades are still followed.`);
        return;
      }
      const matched = (await this.chartink.live(x.slug, now.clause)).sort();
      const quotes = await this.prices.quotes(matched);
      if (matched.length && !quotes.size) throw new Error(`the broker gave no price for ${matched.join(', ')}`);
      const [series, buying, live] = [await this.repo.series(matched), await this.buying(), await this.repo.live()];
      const saved = live.filter((s) => s.screenerId === x.id);
      const trades = saved.map((s) => s.trade);
      let holding = trades.filter((t) => t.phase === 'HOLD').length;
      const picks: Pick[] = [];
      const opened: SwingTrade[] = [];
      const ended: SwingTrade[] = [];
      for (const symbol of matched) {
        const q = quotes.get(symbol);
        const pick = (result: Pick['result']) => picks.push({ symbol, price: q?.ltp ?? 0, result });
        if (!q || !sane(q) || isOld(q, series.get(symbol)?.days.filter((d) => d.d < day).pop())) pick('NO_PRICE');
        else if (!buying) pick('KILL_SWITCH');
        // Locked at the upper limit all day: nobody is selling, so a paper buy would be a lie.
        else if (q.high === q.low) pick('NO_SELLERS');
        else {
          const { verdict, endWait } = onSignal(trades, symbol, day, holding, MAX_OPEN);
          pick(verdict);
          if (verdict !== 'BUY') continue;
          for (const t of endWait) ended.push(Object.assign(t, { phase: 'DONE' }));
          opened.push({ ...openTrade(symbol, day, q.ltp, x.rule), seen: { day, high: q.high, low: q.low } });
          holding++;
        }
      }
      await this.repo.saveScan({ screenerId: x.id, day, picks }, opened, saved.filter((s) => ended.includes(s.trade)));
      await this.deps.send(`screener:scan:${x.id}:${day}`, scanText(x.name, day, picks, x.rule, holding)).catch(() => false);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.log.warn(`[screener] scan ${x.slug} ${day}: ${why}`);
      if (minute >= SCAN_TO - 4) await this.deps.send(`screener:noscan:${x.id}:${day}`, `${x.name} (PAPER) - today's scan did NOT run: ${why}. Nothing was bought.`);
    }
  }

  // ---- kill switch ----

  /** Closes every paper trade at the live price. One without a price stays open and is reported as skipped. */
  squareOffAll(now = new Date()): Promise<{ attempted: number; closed: number; skipped: number }> {
    return this.alone(async () => {
      const saved = await this.repo.live();
      const quotes = await this.prices.quotes([...new Set(saved.map((s) => s.trade.symbol))]);
      let closed = 0;
      for (const s of saved) {
        const price = quotes.get(s.trade.symbol)?.ltp;
        if (!price) continue;
        closeAll(s.trade, istDay(now), price);
        await this.repo.save(s);
        closed++;
      }
      return { attempted: saved.length, closed, skipped: saved.length - closed };
    });
  }
}
