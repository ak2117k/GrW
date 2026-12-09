/**
 * NSE's own public MCP servers in the advisor (owner 9 Dec 2026). Pure: which NSE tools a question needs, and how
 * their answers are shown to the model. Research use only (NSE: "for educational and research purposes"); never used
 * by any trading decision.
 *
 *   bhavcopy  https://mcp.nseindia.in/bhavcopy/cm/mcp  end-of-day NSE equities and indices, ~5 years
 *   cmmkt     https://mcp.nseindia.in/cmmkt/mcp        live NSE cash market + indices (1-5 min behind)
 */
export type NseServer = 'bhavcopy' | 'cmmkt';

export const NSE_MCP_URLS: Record<NseServer, string> = {
  bhavcopy: 'https://mcp.nseindia.in/bhavcopy/cm/mcp',
  cmmkt: 'https://mcp.nseindia.in/cmmkt/mcp',
};

export interface NseCall {
  server: NseServer;
  tool: string;
  args: Record<string, unknown>;
  /** What the block is, for the model. */
  label: string;
}

/** Names that are indices or commodities, not NSE stocks (stock tools would not know them). */
const NOT_STOCKS = new Set(['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'NIFTYNXT50', 'SENSEX', 'BANKEX', 'SENSEX50', 'CRUDEOIL', 'CRUDEOILM', 'GOLD', 'GOLDM', 'SILVER', 'SILVERM', 'NATURALGAS', 'NATGASMINI', 'COPPER', 'ZINC']);

const MARKET_RE = /\b(MARKET|MARKETS|NIFTY|BANK ?NIFTY|INDEX|INDICES|VIX|BREADTH|ADVANCES?|DECLINES?|GAINERS?|LOSERS?|MOVERS?|SECTORS?|SECTORAL|ROTATION|TODAY'?S SESSION|CLOSING BELL|MARKET WRAP)\b/;
const SECTOR_RE = /\b(SECTORS?|SECTORAL|ROTATION|THEMES?|THEMATIC)\b/;

/**
 * The NSE calls for a question. `stock` = the one stock the advisor's research step found in it (null for none).
 * Empty = the question needs no NSE data.
 */
export function nseCallsFor(question: string, stock: string | null): NseCall[] {
  const q = ` ${String(question ?? '').toUpperCase()} `;
  const calls: NseCall[] = [];
  if (MARKET_RE.test(q)) {
    calls.push({ server: 'cmmkt', tool: 'cm_get_market_wrap', args: {}, label: 'NSE market wrap (live indices, sectors, breadth, VIX; stale outside 09:15-15:30 IST)' });
    calls.push({ server: 'bhavcopy', tool: 'get_market_mood', args: { date: 'today' }, label: 'NSE market mood (India VIX level and its change, end of day)' });
  }
  if (SECTOR_RE.test(q)) {
    calls.push({ server: 'bhavcopy', tool: 'get_index_movers', args: { date: 'today', period: '1M', n: 8, scope: 'equity' }, label: 'NSE index movers over 1 month (sector rotation, end of day)' });
  }
  const s = stock?.trim().toUpperCase();
  if (s && !NOT_STOCKS.has(s)) {
    calls.push({ server: 'bhavcopy', tool: 'get_price_performance', args: { symbol: s }, label: `${s} price performance 1W-1Y (end of day, NOT adjusted for splits / bonus)` });
    calls.push({ server: 'bhavcopy', tool: 'get_52_week_high_low', args: { symbol: s }, label: `${s} 52-week high / low (end of day)` });
    calls.push({ server: 'cmmkt', tool: 'cm_get_stock_quote', args: { symbol: s }, label: `${s} live quote (1-5 min behind)` });
  }
  return calls;
}

/** Max characters of one tool's answer shown to the model. */
export const NSE_TEXT_MAX = 4000;

/** The <nse_data> block: each call's answer, or why it is missing. Null when there were no calls. */
export function renderNse(results: Array<{ call: NseCall; text: string | null; error?: string | null }>): string | null {
  if (results.length === 0) return null;
  const lines = [
    'Source: NSE public MCP servers (mcp.nseindia.in). For research only. Live data is 1-5 minutes behind; end-of-day prices are not adjusted for splits or bonuses.',
  ];
  for (const r of results) {
    lines.push('', `## ${r.call.label}`);
    if (r.text) lines.push(r.text.length > NSE_TEXT_MAX ? `${r.text.slice(0, NSE_TEXT_MAX)} …(cut)` : r.text);
    else lines.push(`NOT AVAILABLE: ${r.error ?? 'no answer from NSE'} — say so.`);
  }
  return lines.join('\n');
}
