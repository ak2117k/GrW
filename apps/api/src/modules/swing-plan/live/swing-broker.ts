import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { UserBrokerSession } from '../../auto-execution/services/per-user-broker-session.factory';
import { AngelOneAdapterService } from '../../market-data/services/angel-one-adapter.service';
import { tickRupees } from '../../sentinel-executor/domain/exit-order';
import { OwnerBrokerSessionProvider } from '../../sentinel-executor/services/owner-broker-session.provider';
import { answeredPositions } from '../../trade-tracker/services/trade-tracker.service';
import type { Env } from '../services/swing-plan.deps';

export interface SwingInstrument { token: string; tradingsymbol: string; tick: number }
export interface BrokerOrder { tradingsymbol: string; token: string; side: 'BUY' | 'SELL'; qty: number; limitPrice: number }
/** UNCERTAIN: the order may exist. NOT_SENT: it certainly does not. */
export type Placement = { status: 'PLACED'; orderId: string } | { status: 'REJECTED' | 'UNCERTAIN' | 'NOT_SENT'; message: string };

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
        return s.placeOrderClassified({ symbol: o.tradingsymbol, token: o.token, exchange: 'NSE', side: o.side, orderType: 'LIMIT', positionType: 'DELIVERY', quantity: o.qty, price: o.limitPrice }, tag);
      });
    } catch (err) {
      return { status: sent ? 'UNCERTAIN' : 'NOT_SENT', message: errText(err) };
    }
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

  async cancel(orderId: string): Promise<void> {
    const r = await this.read('cancel', (s) => s.cancelOrderClassified('NORMAL', orderId));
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
