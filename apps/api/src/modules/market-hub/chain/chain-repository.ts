import { Prisma } from '@prisma/client';
import type { OptionsChainEntry } from '@td/shared/types';
import { contractsByTokens } from '../../../common/instruments/contract-by-token';
import type { PrismaService } from '../../../common/prisma/prisma.service';
import type { HubExchange, InstrumentRef } from '../hub.types';
import { INDEX_UNDERLYINGS } from '../underlying';
import type { ChainContract, FutureContract, HubChain, OiRow } from './chain.types';
import { localMidnight, nextYmd, ymdLocal } from './chain-dates';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASELINE_LOOKBACK_MS = 10 * DAY_MS;
/**
 * Venues a hub chain can live on. BFO carries only the bounded SENSEX/BANKEX/SENSEX50 index F&O the
 * master refresh keeps (master-contract.ts keepMasterRow), so adding it cannot pull in BSE stock options.
 */
const CHAIN_EXCHANGES: readonly HubExchange[] = ['NFO', 'BFO', 'MCX'];
/**
 * The paper path writes rows like NFO:PAPER-CRUDEOIL-261117-8500-PE. They are not listed contracts, and one read first
 * made crude's chain an NFO chain, so its OI capture stopped at the NSE close (prod 2026-11-06 and 11-09).
 */
const LISTED_TOKEN = { not: { startsWith: 'PAPER-' } } as const;
const OPEN_TRADE_STATUSES = ['OPEN', 'PARTIALLY_FILLED'];

/**
 * A stored chain carries no Greeks provenance, so derive it: 'broker' when any leg has an IV
 * (it had Greeks from somewhere), else 'none'. Local vs broker cannot be told apart after the fact.
 */
function storedGreeksSource(entries: readonly OptionsChainEntry[]): 'broker' | 'none' {
  const hasIv = entries.some((e) => (e?.ceData?.iv ?? 0) > 0 || (e?.peData?.iv ?? 0) > 0);
  return hasIv ? 'broker' : 'none';
}

export interface ChainRepo {
  /** Active CE/PE contracts of exactly `name` expiring on `expiry` (YYYY-MM-DD), NFO, BFO or MCX. */
  contracts(name: string, expiry: string): Promise<ChainContract[]>;
  /** Distinct expiries (YYYY-MM-DD, ascending) of `name`'s options on or after `today` (IST YYYY-MM-DD). */
  expiries(name: string, today: string): Promise<string[]>;
  /** Where the underlying's price lives: index map, MCX nearest future of exactly `name`, or NSE cash. */
  underlyingRef(name: string, exchange: HubExchange, expiry: string): Promise<InstrumentRef | null>;
  /** Master name + expiry of each derivative ref (held positions → chain keys). Unknown refs are skipped. */
  describe(refs: readonly InstrumentRef[]): Promise<Array<{ name: string; expiry: string }>>;
  /** Each instrument's LAST oi strictly before `before` (within 10 days). */
  baseline(instrumentIds: readonly string[], before: Date): Promise<Map<string, number>>;
  writeOi(rows: readonly OiRow[]): Promise<number>;
  writeChainSnapshot(chain: HubChain): Promise<void>;
  /** Latest HUB-written chain for (underlying, expiry), labelled with the caller's venue; null when none. */
  latestChainSnapshot(underlying: string, expiry: string, exchange: HubExchange): Promise<HubChain | null>;
  pruneOi(before: Date): Promise<number>;
}

/** The widened OI capture's reads (stock futures, on-demand stock chains); kept off ChainRepo so its fakes stay small. */
export interface OiCaptureRepo {
  /** Active NFO futures (stock and index) expiring on or after `today` (IST YYYY-MM-DD). */
  futures(today: string): Promise<FutureContract[]>;
  /**
   * Master names of the NFO option underlyings a channel call named since `since` or an open trade
   * holds, oldest first (so a daily cap admits the earliest). Index names are NOT filtered here.
   */
  optionCallUnderlyings(since: Date): Promise<string[]>;
}

/** The chain's database reads and writes. Names are matched EXACTLY (CRUDEOIL ≠ CRUDEOILM). */
export class PrismaChainRepo implements ChainRepo, OiCaptureRepo {
  constructor(private readonly prisma: PrismaService) {}

  async contracts(name: string, expiry: string): Promise<ChainContract[]> {
    const rows = await this.prisma.instrument.findMany({
      where: {
        name: name.toUpperCase(),
        exchange: { in: [...CHAIN_EXCHANGES] },
        optionType: { in: ['CE', 'PE'] },
        isActive: true,
        token: LISTED_TOKEN,
        expiry: { gte: localMidnight(expiry), lt: localMidnight(nextYmd(expiry)) },
      },
      select: { id: true, token: true, symbol: true, exchange: true, strike: true, optionType: true, lotSize: true },
    });
    return rows
      .filter((r) => r.strike !== null && (r.optionType === 'CE' || r.optionType === 'PE'))
      .map((r) => ({
        instrumentId: r.id,
        ref: { exchange: r.exchange as HubExchange, token: r.token, symbol: r.symbol },
        strike: Number(r.strike),
        optionType: r.optionType as 'CE' | 'PE',
        lotSize: r.lotSize,
      }));
  }

  async expiries(name: string, today: string): Promise<string[]> {
    const rows = await this.prisma.instrument.findMany({
      where: {
        name: name.toUpperCase(),
        exchange: { in: [...CHAIN_EXCHANGES] },
        optionType: { in: ['CE', 'PE'] },
        isActive: true,
        token: LISTED_TOKEN,
        expiry: { gte: localMidnight(today) },
      },
      select: { expiry: true },
      distinct: ['expiry'],
      orderBy: { expiry: 'asc' },
    });
    return [...new Set(rows.filter((r) => r.expiry).map((r) => ymdLocal(r.expiry as Date)))];
  }

  async underlyingRef(name: string, exchange: HubExchange, expiry: string): Promise<InstrumentRef | null> {
    const n = name.toUpperCase();
    const index = INDEX_UNDERLYINGS[n];
    if (index) return { ...index };
    if (exchange === 'MCX') {
      const fut = await this.prisma.instrument.findFirst({
        where: { name: n, exchange: 'MCX', isActive: true, optionType: null, symbol: { endsWith: 'FUT' }, expiry: { gte: localMidnight(expiry) } },
        orderBy: { expiry: 'asc' },
      });
      return fut ? { exchange: 'MCX', token: fut.token, symbol: fut.symbol } : null;
    }
    for (const symbol of [`${n}-EQ`, n]) {
      const cash = await this.prisma.instrument.findFirst({ where: { symbol, exchange: 'NSE' } });
      if (cash) return { exchange: 'NSE', token: cash.token, symbol: cash.symbol };
    }
    return null;
  }

  async describe(refs: readonly InstrumentRef[]): Promise<Array<{ name: string; expiry: string }>> {
    const derivatives = refs.filter((r) => CHAIN_EXCHANGES.includes(r.exchange));
    if (derivatives.length === 0) return [];
    // Through contractsByTokens (symbol hint): a re-used token also names an expired contract of another
    // underlying, which would add a dead (name, expiry) chain to capture.
    const rows = await contractsByTokens(this.prisma, derivatives.map((r) => ({ exchange: r.exchange, token: r.token, symbol: r.symbol })));
    const out = new Map<string, { name: string; expiry: string }>();
    for (const r of rows) {
      if (!r || !r.name || !r.expiry) continue;
      const e = { name: r.name.toUpperCase(), expiry: ymdLocal(r.expiry) };
      out.set(`${e.name}:${e.expiry}`, e);
    }
    return [...out.values()];
  }

  async baseline(instrumentIds: readonly string[], before: Date): Promise<Map<string, number>> {
    if (instrumentIds.length === 0) return new Map();
    const since = new Date(before.getTime() - BASELINE_LOOKBACK_MS);
    const rows = await this.prisma.$queryRaw<Array<{ instrumentId: string; oi: bigint }>>`
      SELECT DISTINCT ON ("instrumentId") "instrumentId", "oi"
      FROM "oi_snapshots"
      WHERE "instrumentId" IN (${Prisma.join([...instrumentIds])})
        AND "timestamp" < ${before} AND "timestamp" >= ${since}
      ORDER BY "instrumentId", "timestamp" DESC`;
    return new Map(rows.map((r) => [r.instrumentId, Number(r.oi)]));
  }

  async writeOi(rows: readonly OiRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    const res = await this.prisma.oISnapshot.createMany({
      data: rows.map((r) => ({
        instrumentId: r.instrumentId,
        oi: BigInt(Math.round(r.oi)),
        oiChange: r.oiChange === null ? null : BigInt(Math.round(r.oiChange)),
        volume: BigInt(Math.round(r.volume)),
        ltp: r.ltp != null && Number.isFinite(r.ltp) && r.ltp > 0 ? r.ltp : null,
        timestamp: r.at,
      })),
    });
    return res.count;
  }

  async futures(today: string): Promise<FutureContract[]> {
    const rows = await this.prisma.instrument.findMany({
      where: {
        exchange: 'NFO',
        optionType: null,
        isActive: true,
        symbol: { endsWith: 'FUT' },
        expiry: { gte: localMidnight(today) },
      },
      select: { id: true, token: true, symbol: true, name: true, expiry: true },
    });
    return rows
      .filter((r) => r.name && r.expiry)
      .map((r) => ({
        instrumentId: r.id,
        ref: { exchange: 'NFO' as const, token: r.token, symbol: r.symbol },
        name: (r.name as string).toUpperCase(),
        expiry: ymdLocal(r.expiry as Date),
      }));
  }

  async optionCallUnderlyings(since: Date): Promise<string[]> {
    const [signals, trades] = await Promise.all([
      this.prisma.telegramSignal.findMany({
        where: { createdAt: { gte: since }, exchange: 'NFO', token: { not: null } },
        select: { token: true, symbol: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.trade.findMany({
        where: { status: { in: OPEN_TRADE_STATUSES }, instrument: { exchange: 'NFO', optionType: { in: ['CE', 'PE'] } } },
        select: { instrument: { select: { name: true } } },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    // Through contractsByTokens (symbol hint, call time): a re-used token also names an expired contract of
    // another underlying, whose chain would then be captured instead of the called one.
    const calls = [...new Map(signals.map((s) => [s.token as string, s])).values()];
    const rows = calls.length > 0 ? await contractsByTokens(this.prisma, calls.map((s) => ({ exchange: 'NFO', token: s.token as string, symbol: s.symbol, at: s.createdAt }))) : [];
    const names = [
      ...rows.map((r) => (r && r.name && (r.optionType === 'CE' || r.optionType === 'PE') ? r.name.toUpperCase() : undefined)),
      ...trades.map((t) => t.instrument?.name?.toUpperCase()),
    ].filter((n): n is string => !!n);
    return [...new Set(names)];
  }

  /**
   * Master names of the NFO stock/index option underlyings the owner's own positions (trade_trackers) traded
   * since `since` — entered or exited today — or still hold. Resolved through contractsByTokens (tokens are
   * reused across expiries). Indices are filtered out by addExtraTarget.
   */
  async tradedUnderlyings(since: Date): Promise<string[]> {
    const rows = await this.prisma.tradeTracker.findMany({
      where: {
        exchange: 'NFO',
        OR: [{ entryTime: { gte: since } }, { exitTime: { gte: since } }, { status: 'OPEN' }],
      },
      select: { token: true, symbol: true, entryTime: true },
      orderBy: { entryTime: 'asc' },
    });
    const refs = rows.filter((r) => /(CE|PE)$/i.test(r.symbol));
    if (refs.length === 0) return [];
    const found = await contractsByTokens(this.prisma, refs.map((r) => ({ exchange: 'NFO', token: r.token, symbol: r.symbol, at: r.entryTime ?? since })));
    const names = found.map((r) => (r && r.name && (r.optionType === 'CE' || r.optionType === 'PE') ? r.name.toUpperCase() : undefined));
    return [...new Set(names.filter((n): n is string => !!n))];
  }

  async writeChainSnapshot(chain: HubChain): Promise<void> {
    await this.prisma.optionChainSnapshot.create({
      data: {
        underlying: chain.underlying.toUpperCase(),
        // Same encoding as OptionsChainService.persistSnapshot (a @db.Date column).
        expiryDate: new Date(chain.expiry),
        spotPrice: chain.spot ?? 0,
        source: 'HUB',
        strikeCount: chain.entries.length,
        chainJson: chain.entries as unknown as Prisma.InputJsonValue,
        capturedAt: new Date(chain.at),
      },
    });
  }

  /** A snapshot row does not store its venue; the caller (who knows it from the contracts) passes it. */
  async latestChainSnapshot(underlying: string, expiry: string, exchange: HubExchange): Promise<HubChain | null> {
    const u = underlying.toUpperCase();
    const row = await this.prisma.optionChainSnapshot.findFirst({
      where: { underlying: u, expiryDate: new Date(expiry), source: 'HUB' },
      orderBy: { capturedAt: 'desc' },
    });
    if (!row) return null;
    const spot = Number(row.spotPrice);
    const entries = (Array.isArray(row.chainJson) ? row.chainJson : []) as unknown as OptionsChainEntry[];
    return {
      underlying: u,
      expiry,
      exchange,
      spot: spot > 0 ? spot : null,
      at: row.capturedAt.getTime(),
      greeks: storedGreeksSource(entries),
      entries,
    };
  }

  async pruneOi(before: Date): Promise<number> {
    const res = await this.prisma.oISnapshot.deleteMany({ where: { timestamp: { lt: before } } });
    return res.count;
  }
}
