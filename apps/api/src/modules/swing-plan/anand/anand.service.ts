import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { bootJobsEnabled } from '../../../common/utils/boot-jobs';
import { istMinutes, lastDueTradingDay } from '../../ops-manager/contracts/window';
import { appendBar, splitFactor } from '../domain/series';
import type { DayBar, Series } from '../domain/types';
import { type Env, LIVE_DEPS, type SwingDeps } from '../services/swing-plan.deps';
import { type SwingQuote, SwingPricesService } from '../services/swing-prices.service';
import { bookedText, scanText } from './anand-messages';
import { macdRulesPass, pricesPass, profitPasses } from './anand-rules';
import { type AnandEvent, type AnandTrade, closeAll, onSignal, openTrade, restateTrade, step } from './anand-trade';
import { AnandRepository, type Pick, type SavedTrade } from './anand.repository';

/** ANAND_SWING_PLAN: `paper` turns it on; unset or anything else is off. There is no real-money mode. */
export const anandOn = (env: Env = process.env) => (env.ANAND_SWING_PLAN ?? '').trim().toLowerCase() === 'paper';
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
 * ANAND SWING on paper: scans at 15:10 with live prices, then follows every trade each 5 minutes of the market day.
 * Rule for every doubt: buy nothing, keep the trade as it is, and tell the owner. A missing price is never guessed.
 */
@Injectable()
export class AnandService {
  private readonly log = new Logger(AnandService.name);
  /** Mad prints in a row, by symbol. */
  private readonly wild = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly repo: AnandRepository,
    private readonly prices: SwingPricesService,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
    @Optional() @Inject('SWING_PLAN_DEPS') private readonly deps: SwingDeps = LIVE_DEPS,
  ) {}

  @Cron('*/5 9-15 * * 1-5', { name: 'anand-swing-watch', timeZone: 'Asia/Kolkata' })
  async job(): Promise<void> {
    if (bootJobsEnabled()) await this.tick(new Date());
  }

  /** One look: first the open trades, then (15:10 to 15:25, until it has worked once) the scan. Never two at a time. */
  tick(now: Date): Promise<void> {
    return this.alone(async () => {
      const day = istDay(now);
      const minute = istMinutes(now);
      if (!anandOn(this.env) || compact(lastDueTradingDay(now, 0)) !== day || minute < OPEN_MIN || minute >= CLOSE_MIN) return;
      try {
        await this.watch(day, minute);
      } catch (err) {
        // The scan must not be lost because one look at the trades failed.
        this.log.error(`[anand] watch failed: ${err instanceof Error ? err.message : err}`);
        await this.deps.send(`anand:watch:${day}`, `ANAND SWING (PAPER) - could not check the open trades: ${err instanceof Error ? err.message : err}. It tries again every 5 minutes.`);
      }
      if (minute >= SCAN_FROM && minute <= SCAN_TO) await this.scan(day, minute, now);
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
    let holding = saved.filter((s) => s.trade.phase === 'HOLD').length;
    const unread = new Set<string>();
    const locked = new Set<string>();

    for (const s of saved) {
      const t = s.trade;
      const events: AnandEvent[] = [];
      const move = (bar: Move, canBuy: boolean) => {
        const before = t.phase === 'HOLD';
        events.push(...step(t, bar, canBuy && holding < MAX_OPEN));
        holding += Number(t.phase === 'HOLD') - Number(before);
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
      for (const e of events) await this.tell(t, e);
    }
    if (locked.size) {
      await this.deps.send(`anand:locked:${day}`, `ANAND SWING (PAPER) - locked at the lower limit, so it can't be sold now: ${[...locked].join(', ')}. It sells at the first real price if the stop is broken.`);
    }
    if (unread.size && minute >= LAST_LOOK) {
      await this.deps.send(`anand:unread:${day}`, `ANAND SWING (PAPER) - no usable price today for ${[...unread].join(', ')}. Their stops were not checked. Look at them yourself (halted, renamed or delisted?).`);
    }
  }

  /**
   * Runs the stored days after the trade's last one. A split on the way restates the trade first. Sales only: a stop
   * order would have worked while this app was down, but it could not have bought back at a price it never saw.
   */
  private catchUp(t: AnandTrade, h: Series, today: string, move: (b: Move) => void): void {
    const missed = h.days.filter((d) => d.d > t.lastDay && d.d < today);
    if (!missed.length) return;
    // Stored prices are already restated for later splits, so the trade's own last day shows by how much.
    const own = h.days.find((d) => d.d === t.lastDay);
    const q = own ? splitFactor(t.last, own.c) : null;
    if (q !== null) restateTrade(t, q);
    for (const d of missed) move({ d: d.d, o: d.o, h: d.h, l: d.l, c: d.c, eod: true, locked: d.h === d.l && d.c < t.last });
  }

  /** What happened to the price since the last look, or null when the quote cannot be trusted. */
  private piece(t: AnandTrade, day: string, q: SwingQuote, history?: Series): Omit<Move, 'eod'> | null {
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
        this.log.log(`[anand] ${t.symbol}: prices restated by ${factor.toFixed(4)} for a split or bonus`);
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

  private async tell(t: AnandTrade, e: AnandEvent): Promise<void> {
    await this.deps.send(`anand:${t.symbol}:${t.signalDay}:${e.type}:${t.legs.length}`, bookedText(t, e)).catch(() => false);
  }

  // ---- the 15:10 scan ----

  private async scan(day: string, minute: number, now: Date): Promise<void> {
    if (await this.repo.scanned(day)) return;
    const fail = async (why: string) => {
      this.log.warn(`[anand] scan ${day}: ${why}`);
      if (minute >= SCAN_TO - 4) await this.deps.send(`anand:noscan:${day}`, `ANAND SWING (PAPER) - today's scan did NOT run: ${why}. Nothing was bought.`);
    };
    try {
      const profits = await this.repo.profits();
      const names = [...profits].filter(([, years]) => profitPasses(years, day)).map(([symbol]) => symbol);
      if (!names.length) return await fail('no company passes the profit rules, so the profit figures are probably out of date');
      const before = compact(lastDueTradingDay(new Date(now.getTime() - 86_400_000), 0));
      const series = await this.repo.series(names);
      const ready = names.filter((s) => series.get(s)?.days.at(-1)?.d === before);
      if (ready.length < names.length / 2) return await fail(`the stored prices do not reach the last trading day (${ready.length} of ${names.length} stocks)`);
      const quotes = await this.prices.quotes(ready);
      if (quotes.size < ready.length / 2) return await fail(`the broker gave prices for only ${quotes.size} of ${ready.length} stocks`);

      const buying = await this.buying();
      const saved = await this.repo.live();
      const trades = saved.map((s) => s.trade);
      let holding = trades.filter((t) => t.phase === 'HOLD').length;
      const picks: Pick[] = [];
      const opened: AnandTrade[] = [];
      const ended: AnandTrade[] = [];
      let unread = names.length - ready.length;
      for (const symbol of ready.sort()) {
        const s = series.get(symbol)!;
        const q = quotes.get(symbol);
        if (!q || !this.addToday(s, day, q)) {
          unread++;
          continue;
        }
        const pass = pricesPass(s);
        if (pass === 'NO') continue;
        const pick = (result: Pick['result']) => picks.push({ symbol, price: q.ltp, result, macdRules: macdRulesPass(s) });
        if (pass === 'LOW_CAP') pick('LOW_CAP');
        else if (!buying) pick('KILL_SWITCH');
        // Locked at the upper limit all day: nobody is selling, so a paper buy would be a lie.
        else if (q.high === q.low) pick('NO_SELLERS');
        else {
          const { verdict, endWait } = onSignal(trades, symbol, day, holding, MAX_OPEN);
          pick(verdict);
          if (verdict !== 'BUY') continue;
          for (const t of endWait) ended.push(Object.assign(t, { phase: 'DONE' }));
          opened.push({ ...openTrade(symbol, day, q.ltp), seen: { day, high: q.high!, low: q.low! } });
          holding++;
        }
      }
      await this.repo.saveScan({ day, checked: names.length, unread, picks }, opened, saved.filter((s) => ended.includes(s.trade)));
      await this.deps.send(`anand:scan:${day}`, scanText(day, names.length, unread, picks, holding)).catch(() => false);
    } catch (err) {
      await fail(err instanceof Error ? err.message : String(err));
    }
  }

  /** Adds today's bar so far to the stored history (in memory only). False when the quote is not clearly today's. */
  private addToday(s: Series, day: string, q: SwingQuote): boolean {
    const last = s.days[s.days.length - 1];
    if (!sane(q) || isOld(q, last)) return false;
    // A split needs both the gap and a restated previous close; anything in between is not read today.
    const split = splitFactor(last.c, q.open) !== null;
    if (split === near(q.prevClose, last.c, 0.02)) return false;
    appendBar(s, { d: day, o: q.open, h: q.high, l: q.low, c: q.ltp, avg: q.ltp, v: q.volume });
    return true;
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
