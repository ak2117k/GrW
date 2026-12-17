import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { GttStop, UserBrokerSession } from '../../auto-execution/services/per-user-broker-session.factory';
import { AngelOneAdapterService } from '../../market-data/services/angel-one-adapter.service';
import { findOrderByTag, isDeadOrderStatus, tickRupees } from '../../sentinel-executor/domain/exit-order';
import { OwnerBrokerSessionProvider } from '../../sentinel-executor/services/owner-broker-session.provider';
import { answeredHoldings, answeredPositions } from '../../trade-tracker/services/trade-tracker.service';
import type { Env } from '../services/swing-plan.deps';
import { baseName } from './swing-held.port';

export interface SwingInstrument { token: string; tradingsymbol: string; tick: number }
export interface BrokerOrder { tradingsymbol: string; token: string; side: 'BUY' | 'SELL'; qty: number; limitPrice: number; /** Makes it a one-day stop order. */ trigger?: number }
/** FIRED: Angel One has sent the sale to the exchange. UNKNOWN: no clear answer. */
export type StopState = 'ACTIVE' | 'GONE' | 'FIRED' | 'UNKNOWN';
/** UNCERTAIN: the order may exist. NOT_SENT: it certainly does not. */
export type Placement = { status: 'PLACED'; orderId: string } | { status: 'REJECTED' | 'UNCERTAIN' | 'NOT_SENT'; message: string };

const STOP_STATES: Record<string, StopState> = { NEW: 'ACTIVE', ACTIVE: 'ACTIVE', CANCELLED: 'GONE', EXPIRED: 'GONE', SENTTOEXCHANGE: 'FIRED', TRIGGERED: 'FIRED' };
const MOST_PAGES = 50;
const TAG_WAIT_MS = 3_000;
type Row = Record<string, unknown>;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The only place the swing plan talks to Angel One about orders, through the owner's existing session. It never logs in. */
@Injectable()
export class SwingBroker {
  private readonly log = new Logger(SwingBroker.name);

  constructor(
    private readonly sessions: OwnerBrokerSessionProvider,
    private readonly adapter: AngelOneAdapterService,
    private readonly prisma: PrismaService,
    @Optional() @Inject('SWING_PLAN_ENV') private readonly env: Env = process.env,
  ) {}

  /** `lastCheck` runs inside the session, right before sending; a text from it stops the order. */
  async place(o: BrokerOrder, tag: string, lastCheck: () => Promise<string | null>): Promise<Placement> {
    let sent = false;
    try {
      return await this.withSession(async (s): Promise<Placement> => {
        const no = await lastCheck();
        if (no) return { status: 'NOT_SENT', message: no };
        sent = true;
        return s.placeOrderClassified({ symbol: o.tradingsymbol, token: o.token, exchange: 'NSE', side: o.side, positionType: 'DELIVERY', quantity: o.qty, price: o.limitPrice, ...(o.trigger ? { orderType: 'STOPLOSS', variety: 'STOPLOSS', triggerPrice: o.trigger } : { orderType: 'LIMIT' }) }, tag);
      });
    } catch (err) {
      return { status: sent ? 'UNCERTAIN' : 'NOT_SENT', message: errText(err) };
    }
  }

  /** `place`, and when the answer is unclear, one look in the order book for the tag. */
  async placeAndFind(o: BrokerOrder, tag: string, lastCheck: () => Promise<string | null>, sleep: (ms: number) => Promise<void>): Promise<Placement> {
    const answer = await this.place(o, tag, lastCheck);
    if (answer.status !== 'UNCERTAIN') return answer;
    await sleep(TAG_WAIT_MS);
    const mine = findOrderByTag((await this.orders()) ?? [], tag);
    if (!mine) return answer;
    return isDeadOrderStatus(mine.status) ? { status: 'REJECTED', message: mine.text || mine.status } : { status: 'PLACED', orderId: mine.orderId };
  }

  /** A stop that stays at Angel One until it is used or cancelled (GTT). `orderId` is its number. */
  async createStop(stop: GttStop): Promise<Placement> {
    let sent = false;
    try {
      return await this.withSession(async (s): Promise<Placement> => {
        sent = true;
        return s.createGtt!(stop);
      });
    } catch (err) {
      return { status: sent ? 'UNCERTAIN' : 'NOT_SENT', message: errText(err) };
    }
  }
  /** Asks for the cancel. Only `stopState` shows whether it worked. */
  async cancelStop(id: string, token: string): Promise<void> {
    await this.read('stop cancel', (s) => s.cancelGtt!(id, token));
  }
  async stopState(id: string): Promise<{ state: StopState; qty: number | null }> {
    const answer = (await this.read('stop', (s) => s.getGttEnvelope!(id))) as { status?: unknown; data?: Row | null } | null;
    const rule = answer?.status === true ? answer.data : null;
    const state = STOP_STATES[String(rule?.status ?? '').toUpperCase()] ?? 'UNKNOWN';
    if (state === 'UNKNOWN') this.log.warn(`[swing-plan] stop ${id} not understood: ${JSON.stringify(answer)?.slice(0, 300)}`);
    return { state, qty: Number(rule?.qty) || null };
  }
  /** The number of a waiting sell stop like this one, null when there is none, undefined when Angel One did not answer. */
  async findStop(token: string, qty: number, trigger: number): Promise<string | null | undefined> {
    for (let page = 1; page <= MOST_PAGES; page++) {
      const rows = answeredPositions(await this.read('stop list', (s) => s.listGttEnvelope!(page))) as Row[] | null;
      if (!rows) return undefined;
      const mine = rows.find((r) => String(r.symboltoken) === token && r.transactiontype === 'SELL' && Number(r.qty) === qty && Math.abs(Number(r.triggerprice) - trigger) < 0.005);
      if (mine) return String(mine.id);
      if (!rows.length) return null;
    }
    return undefined;
  }

  /**
   * Shares in the account by name without its series (the series and Angel One's token can change), or null when Angel One did not answer. It is the most there can be: shares
   * sold today may still be counted.
   */
  async shares(): Promise<Map<string, number> | null> {
    const book = await this.read('shares', async (s) => ({ holdings: answeredHoldings(await s.getHoldingsEnvelope()), positions: answeredPositions(await s.getPositionsEnvelope()) }));
    if (!book?.holdings || !book.positions) return null;
    const out = new Map<string, number>();
    const add = (r: Row, qty: number) => {
      const name = baseName(String(r.tradingsymbol));
      if ((r.exchange === 'NSE' || r.exchange === 'BSE') && qty > 0) out.set(name, (out.get(name) ?? 0) + qty);
    };
    const n = (x: unknown) => Number(x) || 0;
    for (const r of book.holdings as Row[]) add(r, Math.max(n(r.quantity), n(r.realisedquantity) + n(r.t1quantity)));
    for (const r of book.positions as Row[]) add(r, n(r.netqty));
    return out;
  }

  /** Cash that can be used now, or null when it can't be read. */
  async freeCash(): Promise<number | null> {
    const funds = await this.read('funds', (s) => s.getFunds());
    const net = (funds as { net?: unknown } | null)?.net;
    if (typeof net !== 'number' && (typeof net !== 'string' || !net.trim())) return null;
    return Number.isFinite(Number(net)) ? Number(net) : null;
  }

  /** Today's order book, or null when Angel One did not answer. */
  orders(): Promise<unknown[] | null> {
    return this.read('order book', async (s) => answeredPositions(await s.getOrderBookEnvelope()));
  }

  async cancel(orderId: string, variety: 'NORMAL' | 'STOPLOSS' = 'NORMAL'): Promise<void> {
    const r = await this.read('cancel', (s) => s.cancelOrderClassified(variety, orderId));
    this.log.warn(`[swing-plan] cancel ${orderId}: ${r ? `${r.status} ${r.message}` : 'no answer'}`);
  }

  /** The stock's NSE row: normal series first. Null when it or its price step is unknown. */
  async instrument(symbol: string): Promise<SwingInstrument | null> {
    const found = await this.adapter.resolveSymbolToken(symbol, 'NSE');
    if (!found) return null;
    const row = await this.prisma.instrument.findFirst({ where: { exchange: 'NSE', symbol: found.tradingSymbol, token: found.token }, select: { tickSize: true } });
    return row?.tickSize ? { token: found.token, tradingsymbol: found.tradingSymbol, tick: tickRupees(row.tickSize, 'NSE') } : null;
  }

  private withSession<T>(fn: (s: UserBrokerSession) => Promise<T>): Promise<T> {
    const owner = (this.env.HUB_OWNER_USER_ID ?? '').trim();
    if (!owner) throw new Error('HUB_OWNER_USER_ID is not set');
    return this.sessions.withOwnerSession(owner, fn);
  }
  private async read<T>(what: string, fn: (s: UserBrokerSession) => Promise<T>): Promise<T | null> {
    try {
      return await this.withSession(fn);
    } catch (err) {
      this.log.warn(`[swing-plan] ${what} not read: ${errText(err)}`);
      return null;
    }
  }
}
