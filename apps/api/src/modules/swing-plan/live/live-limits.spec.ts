import { checkLimits, DEFAULT_SETTINGS, floorToTick, type LiveSettings, riskRaised, settingsError, stopPrice } from './live-limits';

const facts = { used: 0, buysToday: 0, freeCash: 10_00_000 as number | null, lossToday: 0, price: 415 };
const check = (over: Partial<typeof facts> = {}, s: Partial<LiveSettings> = {}) => checkLimits({ ...DEFAULT_SETTINGS, ...s }, { ...facts, ...over });

describe('checkLimits', () => {
  it('buys as many shares as the money per trade allows', () => expect(check()).toEqual({ ok: true, qty: 48 }));
  it.each([
    ['one share costs more than the money per trade', { price: 20001 }, 'PRICE_TOO_HIGH'],
    ['the price is not a real price', { price: NaN }, 'PRICE_TOO_HIGH'],
    ['the total would be passed', { used: 490000 }, 'MAX_TOTAL'],
    ['the daily number is used up', { buysToday: 3 }, 'MAX_PER_DAY'],
    ['today already lost too much', { lossToday: 10000 }, 'DAILY_LOSS'],
    ['the cash is unknown', { freeCash: null }, 'CASH_UNKNOWN'],
    ['the cash is not a number', { freeCash: NaN }, 'CASH_UNKNOWN'],
    ['the buy would use money kept free', { freeCash: 1_19_919 }, 'NOT_ENOUGH_CASH'],
  ])('refuses when %s', (_n, over, reason) => expect(check(over)).toEqual({ ok: false, reason }));
  it('buys when the cash is just enough', () => expect(check({ freeCash: 1_19_920 })).toEqual({ ok: true, qty: 48 }));
});

describe('settingsError', () => {
  it('accepts the starting values', () => expect(settingsError(DEFAULT_SETTINGS)).toBeNull());
  it.each<[string, Record<string, unknown>]>([
    ['mode', { mode: 'YES' }],
    ['paused', { paused: 'no' }],
    ['perTrade', { perTrade: 999 }],
    ['perTrade', { perTrade: 2_00_001 }],
    ['perTrade', { perTrade: '20000' }],
    ['perTrade', { perTrade: NaN }],
    ['maxTotal', { maxTotal: 19_999 }],
    ['maxTotal', { maxTotal: 50_00_001 }],
    ['maxPerDay', { maxPerDay: 21 }],
    ['maxPerDay', { maxPerDay: 1.5 }],
    ['keepFree', { keepFree: -1 }],
    ['dailyLoss', { dailyLoss: 0 }],
    ['dailyLoss', { dailyLoss: undefined }],
  ])('refuses a wrong %s', (_f, over) => expect(settingsError({ ...DEFAULT_SETTINGS, ...over })).toEqual(expect.any(String)));
  it('refuses something that is not an object', () => expect(settingsError(null)).toEqual(expect.any(String)));
});

describe('riskRaised', () => {
  const raised = (over: Partial<LiveSettings>, from: Partial<LiveSettings> = {}) => riskRaised({ ...DEFAULT_SETTINGS, ...from }, { ...DEFAULT_SETTINGS, ...from, ...over });
  it.each<[Partial<LiveSettings>, Partial<LiveSettings>]>([
    [{ perTrade: 25000 }, {}], [{ maxTotal: 600000 }, {}], [{ maxPerDay: 4 }, {}], [{ dailyLoss: 20000 }, {}], [{ keepFree: 50000 }, {}], [{ mode: 'BUTTON' }, {}], [{ mode: 'AUTO' }, { mode: 'BUTTON' }], [{ paused: false }, { paused: true }],
  ])('asks first for %o', (over, from) => expect(raised(over, from)).toHaveLength(1));
  it('names the old and the new value', () => expect(raised({ perTrade: 25000 })).toEqual(['Money per trade: Rs 20,000 -> Rs 25,000']));
  it('saves lower risk at once', () =>
    expect(raised({ perTrade: 10000, maxTotal: 100000, maxPerDay: 1, dailyLoss: 5000, keepFree: 200000, mode: 'OFF', paused: true }, { mode: 'AUTO' })).toEqual([]));
});

describe('prices', () => {
  it('rounds down to the tick', () => {
    expect(floorToTick(332.32, 0.05)).toBe(332.3);
    expect(floorToTick(49.2, 0.05)).toBe(49.2);
    expect(floorToTick(0.29, 0.01)).toBe(0.29);
  });
  it('puts the stop 20% below the buy price', () => expect(stopPrice(415.4, 0.05)).toBe(332.3));
});
