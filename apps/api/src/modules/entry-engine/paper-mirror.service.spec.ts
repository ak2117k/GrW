import { mirrorRefusal, PaperMirrorService } from './paper-mirror.service';
import { parseSignalTraderConfig } from '../signal-trader/domain/signal-trader.config';

const cfg = parseSignalTraderConfig({ SIGNAL_MAX_TRADES_PER_DAY: '5', HUB_OWNER_USER_ID: 'owner' });
const plan = { exchange: 'NFO', tradingsymbol: 'NIFTY08DEC2626000CE', side: 'BUY', limitPrice: 100, qty: 65, sl: 80 } as never;
const base = { plan, kind: 'CE' as const, strike: 26000, available: 20_000, deployed: 0, tradesToday: 0, lossToday: 0, cfg };

describe('mirrorRefusal: would live take this?', () => {
  it('yes: within the limits', () => expect(mirrorRefusal(base)).toBeNull());
  it('no stop', () => expect(mirrorRefusal({ ...base, plan: { ...(plan as object), sl: 0 } as never })?.key).toBe('no-stop'));
  it('past the trades-a-day limit', () => expect(mirrorRefusal({ ...base, tradesToday: 5 })?.key).toBe('trades-today'));
  it('past the daily loss stop', () => expect(mirrorRefusal({ ...base, lossToday: cfg.dailyLossStop })?.key).toBe('daily-loss'));
  it('not enough money, counting what open paper trades already use', () => {
    expect(mirrorRefusal({ ...base, available: 5_000 })?.key).toBe('funds');
    expect(mirrorRefusal({ ...base, deployed: 15_000 })?.key).toBe('funds');
  });
  it('funds unreadable: allowed, as live does', () => expect(mirrorRefusal({ ...base, available: null })).toBeNull());
});

describe('PaperMirrorService', () => {
  const now = new Date('2026-12-03T06:00:00Z');
  const row = (o: object) => ({ strategy: 'REENTRY_WATCH', entryTags: [], status: 'OPEN', entryPrice: 100, quantity: 65, pnl: 0, createdAt: now, exitTime: null, instrument: { exchange: 'NFO', symbol: 'NIFTY08DEC2626000CE' }, ...o });
  const svc = (rows: unknown[], net = 20_000) =>
    new PaperMirrorService({ trade: { findMany: jest.fn(async () => rows) } } as never, { getFunds: async () => ({ net }) } as never, cfg);
  const ask = { plan, kind: 'CE' as const, strike: 26000 };

  it('an open paper trade uses up money; a learning one does not', async () => {
    expect((await svc([row({}), row({}), row({})]).refusal(ask, now))?.key).toBe('funds');
    expect(await svc([row({ entryTags: ['paper-learning'] }), row({ entryTags: ['paper-learning'] }), row({ entryTags: ['paper-learning'] })]).refusal(ask, now)).toBeNull();
  });
  it('an unreadable paper book counts as refused, as live does when it cannot count', async () => {
    const s = new PaperMirrorService({ trade: { findMany: async () => { throw new Error('db'); } } } as never, { getFunds: async () => ({ net: 1e6 }) } as never, cfg);
    expect((await s.refusal(ask, now))?.key).toBe('unreadable');
  });
});
