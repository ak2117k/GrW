import { Injectable, Logger } from '@nestjs/common';
import { AngelOneAdapterService } from '../../market-data/services/angel-one-adapter.service';
import { UserFeedManager } from '../../market-data/services/user-feed-manager.service';

/** `prevClose` and `volume` show whether `open` is really from today. */
export interface SwingQuote { open: number; ltp: number; prevClose: number; volume: number; high?: number; low?: number }
/** Angel One's limit for one quote call. */
const MAX_PER_CALL = 50;

/** Live NSE prices over the owner's own Angel One session. A stock that cannot be read is left out, never guessed. */
@Injectable()
export class SwingPricesService {
  private readonly log = new Logger(SwingPricesService.name);

  constructor(
    private readonly adapter: AngelOneAdapterService,
    private readonly feeds: UserFeedManager,
  ) {}

  async quotes(symbols: string[]): Promise<Map<string, SwingQuote>> {
    const out = new Map<string, SwingQuote>();
    const owner = (process.env.HUB_OWNER_USER_ID ?? '').trim();
    if (!owner || !symbols.length) return out;
    try {
      const tokens = new Map<string, string>();
      for (const symbol of symbols) {
        const found = await this.adapter.resolveSymbolToken(symbol, 'NSE');
        if (found) tokens.set(symbol, found.token);
      }
      const all = [...tokens];
      for (let i = 0; i < all.length; i += MAX_PER_CALL) {
        const part = all.slice(i, i + MAX_PER_CALL);
        const quotes = await this.feeds.fetchQuotes(owner, part.map(([, token]) => ({ token, exchange: 'NSE' })));
        for (const [symbol, token] of part) {
          const q = quotes.get(token);
          if (q && q.ltp > 0) out.set(symbol, { open: q.open ?? 0, ltp: q.ltp, prevClose: q.close ?? 0, volume: q.volume ?? 0, high: q.high, low: q.low });
        }
      }
    } catch (err) {
      this.log.warn(`[swing-plan] live prices not read: ${err instanceof Error ? err.message : err}`);
    }
    return out;
  }
}
