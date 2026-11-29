import { lastDueTradingDay, minutesSinceAnyOpen, minutesSinceOpen, nonTradingDaysBetween, windowOpen } from './window';

/** An IST wall-clock instant. */
const ist = (s: string) => new Date(`${s}+05:30`);

describe('windowOpen', () => {
  const sunday = ist('2026-11-29T11:00:00');
  const wednesday = ist('2026-12-02T11:00:00');

  it('nse-session is closed on Sunday 11:00 IST', () => {
    expect(windowOpen('nse-session', sunday)).toBe(false);
  });

  it('nse-session is open on a weekday at 11:00 IST, closed at 16:00 IST', () => {
    expect(windowOpen('nse-session', wednesday)).toBe(true);
    expect(windowOpen('nse-session', ist('2026-12-02T16:00:00'))).toBe(false);
  });

  it('nse-session is closed on an NSE holiday (2026-11-24)', () => {
    expect(windowOpen('nse-session', ist('2026-11-24T11:00:00'))).toBe(false);
  });

  it('mcx-session is open on a weekday evening and closed on Sunday', () => {
    expect(windowOpen('mcx-session', ist('2026-12-02T21:00:00'))).toBe(true);
    expect(windowOpen('mcx-session', sunday)).toBe(false);
  });

  it('any-venue follows the venues', () => {
    expect(windowOpen('any-venue', sunday)).toBe(false);
    expect(windowOpen('any-venue', ist('2026-12-02T21:00:00'))).toBe(true);
    expect(windowOpen('any-venue', ist('2026-12-02T08:00:00'))).toBe(false);
  });

  it('nightly is 00:00–08:30 IST on any day', () => {
    expect(windowOpen('nightly', ist('2026-11-29T03:00:00'))).toBe(true);
    expect(windowOpen('nightly', ist('2026-12-02T08:29:00'))).toBe(true);
    expect(windowOpen('nightly', ist('2026-12-02T08:30:00'))).toBe(false);
    expect(windowOpen('nightly', wednesday)).toBe(false);
  });

  it('trading-day is the NSE trading date', () => {
    expect(windowOpen('trading-day', wednesday)).toBe(true);
    expect(windowOpen('trading-day', sunday)).toBe(false);
    expect(windowOpen('trading-day', ist('2026-11-24T11:00:00'))).toBe(false);
  });

  it('always is always open', () => {
    expect(windowOpen('always', sunday)).toBe(true);
  });
});

describe('session helpers', () => {
  it('minutesSinceOpen counts from the venue open, null when closed', () => {
    expect(minutesSinceOpen('NSE', ist('2026-12-02T09:20:00'))).toBe(5);
    expect(minutesSinceOpen('MCX', ist('2026-12-02T09:20:00'))).toBe(20);
    expect(minutesSinceOpen('NSE', ist('2026-11-29T11:00:00'))).toBeNull();
  });

  it('minutesSinceAnyOpen takes the longest-open venue', () => {
    expect(minutesSinceAnyOpen(ist('2026-12-02T09:20:00'))).toBe(20);
    expect(minutesSinceAnyOpen(ist('2026-11-29T11:00:00'))).toBeNull();
  });

  it('lastDueTradingDay skips the weekend and days not yet due', () => {
    const due = 24 * 60 + 45; // a 00:15 nightly job for the previous day
    expect(lastDueTradingDay(ist('2026-12-01T00:10:00'), due)).toBe('2026-11-27');
    expect(lastDueTradingDay(ist('2026-12-01T01:00:00'), due)).toBe('2026-11-30');
    expect(lastDueTradingDay(ist('2026-11-29T11:00:00'), due)).toBe('2026-11-27');
    // the 11-24 holiday is skipped
    expect(lastDueTradingDay(ist('2026-11-25T10:00:00'), due)).toBe('2026-11-23');
  });

  it('nonTradingDaysBetween counts whole days strictly between', () => {
    expect(nonTradingDaysBetween(ist('2026-11-28T00:15:00'), ist('2026-12-01T00:15:00'))).toBe(1);
    expect(nonTradingDaysBetween(ist('2026-11-27T00:15:00'), ist('2026-11-28T00:15:00'))).toBe(0);
  });
});
