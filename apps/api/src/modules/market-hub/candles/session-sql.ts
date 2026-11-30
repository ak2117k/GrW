import { Prisma } from '@prisma/client';
import { NSE_AUCTION_REGIME, NSE_SESSION, venueSession } from '../../exit-discipline/session-bars';

/**
 * SQL form of exit-discipline/session-bars (the one source of truth for venue sessions) for every reader of
 * candles_1m (2026-11-24). candles_1m keeps every tick-built minute of NSE/BSE lines — flat copies from ~02:00,
 * the 09:00–09:08 pre-open auction (BANKNIFTY 23-Nov 09:00 bar spanned 1,100 pts that never traded), flat bars to
 * 09:14 and after 15:30 — and flat MCX copies before 09:00. Readers keep only minutes STARTING inside the session:
 *   NSE / NFO / BSE / BFO  [09:15, 15:30) IST     MCX*  [09:00, 23:55) IST     anything else: no filter.
 * analysisMinuteFilter (opt-in, N15 / ATR / trend reads only): NSE / NFO / BSE / BFO end at the DATED closing-auction
 * cut (NSE_AUCTION_REGIME: 15:15 on IST days 2026-08-03..2026-12-06, else 15:30), decided per row by its IST date.
 * Storage, coverage and charts keep the default.
 */
const hhmm = (min: number): string => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

function columnSql(column: string, fn: string): Prisma.Sql {
  if (!/^[a-z_][a-z0-9_."]*$/i.test(column)) throw new Error(`${fn}: bad column ${column}`);
  return Prisma.raw(column);
}

/** `AND <column>'s IST time is inside the venue's session`, or an empty fragment for a venue with no known session. */
export function sessionMinuteFilter(exchange: string | null | undefined, column = 'ts'): Prisma.Sql {
  const s = venueSession(exchange);
  if (!s) return Prisma.empty;
  const col = columnSql(column, 'sessionMinuteFilter');
  return Prisma.sql` AND (${col} AT TIME ZONE 'Asia/Kolkata')::time >= ${hhmm(s.fromMin)}::time AND (${col} AT TIME ZONE 'Asia/Kolkata')::time < ${hhmm(s.toMin)}::time`;
}

/**
 * {@link sessionMinuteFilter} on the ANALYSIS window: for NSE / NFO / BSE / BFO the close depends on the row's IST
 * date (NSE_AUCTION_REGIME — closing-auction bars 15:15–15:29 dropped only while the 15:15 auction applies). Other
 * venues: the session filter unchanged.
 */
export function analysisMinuteFilter(exchange: string | null | undefined, column = 'ts'): Prisma.Sql {
  if (venueSession(exchange) !== NSE_SESSION) return sessionMinuteFilter(exchange, column);
  const col = columnSql(column, 'analysisMinuteFilter');
  const day = Prisma.sql`(${col} AT TIME ZONE 'Asia/Kolkata')::date`;
  const time = Prisma.sql`(${col} AT TIME ZONE 'Asia/Kolkata')::time`;
  const parts: Prisma.Sql[] = [];
  const first = NSE_AUCTION_REGIME[0];
  if (first) parts.push(Prisma.sql`(${day} < ${first.from}::date AND ${time} < ${hhmm(NSE_SESSION.toMin)}::time)`);
  NSE_AUCTION_REGIME.forEach((r, i) => {
    const next = NSE_AUCTION_REGIME[i + 1];
    parts.push(
      next
        ? Prisma.sql`(${day} >= ${r.from}::date AND ${day} < ${next.from}::date AND ${time} < ${hhmm(r.analysisToMin)}::time)`
        : Prisma.sql`(${day} >= ${r.from}::date AND ${time} < ${hhmm(r.analysisToMin)}::time)`,
    );
  });
  if (parts.length === 0) return sessionMinuteFilter(exchange, column);
  return Prisma.sql` AND ${time} >= ${hhmm(NSE_SESSION.fromMin)}::time AND (${Prisma.join(parts, ' OR ')})`;
}
