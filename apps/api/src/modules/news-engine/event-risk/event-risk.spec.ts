import { eventAffects, inEventRiskWindow, isTradingDay, previousTradingDay, type RiskEvent } from './event-risk';

const ev = (p: Partial<RiskEvent> & Pick<RiskEvent, 'kind' | 'startsAt'>): RiskEvent => ({
  id: p.id ?? `${p.kind}-${p.startsAt}`,
  scope: p.scope ?? 'market',
  key: p.key ?? 'IN',
  title: p.title ?? p.kind,
  allDay: p.allDay ?? false,
  impact: p.impact ?? 'high',
  ...p,
});
/** IST wall time → Date. */
const ist = (s: string) => new Date(`${s}:00+05:30`);

describe('event-risk window', () => {
  const mpc = ev({ id: 'mpc', kind: 'rbi_mpc', startsAt: ist('2026-12-04T10:00') }); // Fri

  it('RBI MPC Fri 10:00: Thursday (the trading day before) and Friday pre-event are inside', () => {
    expect(inEventRiskWindow('NIFTY', ist('2026-12-03T10:30'), [mpc])).toEqual({ event: mpc, startsAt: mpc.startsAt });
    expect(inEventRiskWindow('BANKNIFTY', ist('2026-12-03T00:00'), [mpc])?.event.id).toBe('mpc');
    expect(inEventRiskWindow('SENSEX', ist('2026-12-04T09:59'), [mpc])?.event.id).toBe('mpc');
  });

  it('RBI MPC: Wednesday, the event minute itself and after are outside; non-affected underlyings never match', () => {
    expect(inEventRiskWindow('NIFTY', ist('2026-12-02T23:59'), [mpc])).toBeNull();
    expect(inEventRiskWindow('NIFTY', ist('2026-12-04T10:00'), [mpc])).toBeNull();
    expect(inEventRiskWindow('NIFTY', ist('2026-12-04T14:00'), [mpc])).toBeNull();
    expect(inEventRiskWindow('GOLD', ist('2026-12-03T10:30'), [mpc])).toBeNull();
    expect(inEventRiskWindow('RELIANCE', ist('2026-12-03T10:30'), [mpc])).toBeNull();
  });

  it('skips an NSE holiday: a Wednesday event after the Tue 24 Nov holiday reaches back to Monday for NSE', () => {
    const cpi = ev({ id: 'cpi', kind: 'india_cpi', startsAt: ist('2026-11-25T16:00') });
    expect(isTradingDay('2026-11-24', 'NSE')).toBe(false);
    expect(previousTradingDay('2026-11-25', 'NSE')).toBe('2026-11-23');
    expect(inEventRiskWindow('NIFTY', ist('2026-11-23T09:20'), [cpi])?.event.id).toBe('cpi');
    expect(inEventRiskWindow('NIFTY', ist('2026-11-21T12:00'), [cpi])).toBeNull(); // Saturday before the Monday
  });

  it('MCX keeps its own calendar: the NSE holiday is an MCX trading day', () => {
    const eia = ev({ id: 'eia', kind: 'eia_petroleum', scope: 'commodity', key: 'CRUDEOIL', startsAt: ist('2026-11-25T21:00') });
    expect(isTradingDay('2026-11-24', 'MCX')).toBe(true);
    expect(previousTradingDay('2026-11-25', 'MCX')).toBe('2026-11-24');
    expect(inEventRiskWindow('CRUDEOIL', ist('2026-11-24T19:00'), [eia])?.event.id).toBe('eia');
    expect(inEventRiskWindow('CRUDEOILM', ist('2026-11-25T20:59'), [eia])?.event.id).toBe('eia');
    expect(inEventRiskWindow('CRUDEOIL', ist('2026-11-23T22:00'), [eia])).toBeNull();
    expect(inEventRiskWindow('NATURALGAS', ist('2026-11-24T19:00'), [eia])).toBeNull();
  });

  it('a Monday event reaches back over the weekend to Friday', () => {
    const us = ev({ id: 'uscpi', kind: 'us_cpi', key: 'US', startsAt: ist('2026-11-16T19:00') });
    expect(inEventRiskWindow('GOLD', ist('2026-11-13T10:00'), [us])?.event.id).toBe('uscpi');
    expect(inEventRiskWindow('NIFTY', ist('2026-11-13T10:00'), [us])?.event.id).toBe('uscpi');
    expect(inEventRiskWindow('GOLD', ist('2026-11-12T23:00'), [us])).toBeNull();
  });

  it('a Monday event after a Friday holiday (Gandhi Jayanti 2 Oct) reaches back to Thursday', () => {
    const res = ev({ id: 'res', kind: 'results', scope: 'company', key: 'TCS', allDay: true, startsAt: ist('2026-10-05T09:15') });
    expect(previousTradingDay('2026-10-05', 'NSE')).toBe('2026-10-01');
    expect(inEventRiskWindow('TCS', ist('2026-10-01T11:00'), [res])?.event.id).toBe('res');
    expect(inEventRiskWindow('TCS', ist('2026-09-30T15:00'), [res])).toBeNull();
  });

  it('an all-day company event covers the whole event day and only its own symbol', () => {
    const res = ev({ id: 'tcs', kind: 'results', scope: 'company', key: 'TCS', allDay: true, startsAt: ist('2026-10-08T09:15') });
    expect(inEventRiskWindow('TCS', ist('2026-10-08T15:20'), [res])?.event.id).toBe('tcs');
    expect(inEventRiskWindow('TCS', ist('2026-10-07T10:00'), [res])?.event.id).toBe('tcs');
    expect(inEventRiskWindow('TCS', ist('2026-10-09T00:00'), [res])).toBeNull();
    expect(inEventRiskWindow('TCS', ist('2026-10-06T15:00'), [res])).toBeNull();
    expect(inEventRiskWindow('NIFTY', ist('2026-10-08T10:00'), [res])).toBeNull();
  });

  it('only high impact counts; expiry never; the nearest event wins', () => {
    expect(inEventRiskWindow('NIFTY', ist('2026-12-03T10:30'), [ev({ kind: 'rbi_mpc', impact: 'medium', startsAt: ist('2026-12-04T10:00') })])).toBeNull();
    expect(eventAffects({ kind: 'monthly_expiry', scope: 'expiry', key: 'NIFTY', impact: 'high' })).toEqual([]);
    const fomc = ev({ id: 'fomc', kind: 'fomc', key: 'US', startsAt: ist('2026-12-09T23:30') });
    const uscpi = ev({ id: 'cpi', kind: 'us_cpi', key: 'US', startsAt: ist('2026-12-10T19:00') });
    expect(inEventRiskWindow('GOLD', ist('2026-12-09T20:00'), [uscpi, fomc])?.event.id).toBe('fomc');
    expect(inEventRiskWindow('GOLD', ist('2026-12-10T10:00'), [uscpi, fomc])?.event.id).toBe('cpi');
  });

  it('commodity scope maps to its family (NATGASMINI → NATURALGAS) and opec to CRUDEOIL', () => {
    expect(eventAffects({ kind: 'eia_natgas', scope: 'commodity', key: 'NATURALGAS', impact: 'high' })).toEqual(['NATURALGAS']);
    expect(eventAffects({ kind: 'opec', scope: 'commodity', key: 'OPEC', impact: 'high' })).toEqual(['CRUDEOIL']);
    const ng = ev({ id: 'ng', kind: 'eia_natgas', scope: 'commodity', key: 'NATURALGAS', startsAt: ist('2026-11-19T21:00') });
    expect(inEventRiskWindow('NATGASMINI', ist('2026-11-18T18:00'), [ng])?.event.id).toBe('ng');
  });

  it('garbage in → null, never a throw', () => {
    expect(inEventRiskWindow('', ist('2026-12-03T10:30'), [mpc])).toBeNull();
    expect(inEventRiskWindow('NIFTY', new Date('nope'), [mpc])).toBeNull();
    expect(inEventRiskWindow('NIFTY', ist('2026-12-03T10:30'), [{ ...mpc, startsAt: new Date('bad') }])).toBeNull();
  });
});

describe('event-risk review round 1', () => {
  it('familyOf maps only known MCX symbols, never a stock that merely starts with a metal name', () => {
    const { familyOf } = jest.requireActual('./event-risk');
    expect(familyOf('GOLDM')).toBe('GOLD');
    expect(familyOf('SILVERMIC')).toBe('SILVER');
    expect(familyOf('NATGASMINI')).toBe('NATURALGAS');
    expect(familyOf('CRUDEOILM')).toBe('CRUDEOIL');
    expect(familyOf('GOLDIAM')).toBe('GOLDIAM');
    expect(familyOf('GOLDBEES')).toBe('GOLDBEES');
    expect(familyOf('LEADSTAR')).toBe('LEADSTAR');
  });

  it('a year with no holiday list is reported and warned once (weekends-only fallback)', () => {
    const { holidayCoverage } = jest.requireActual('./event-risk');
    const { Logger } = jest.requireActual('@nestjs/common');
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(holidayCoverage(2026)).toEqual({ nse: true, mcx: false });
    expect(holidayCoverage(2027)).toEqual({ nse: false, mcx: false });
    expect(isTradingDay('2027-01-26', 'NSE')).toBe(true);
    expect(isTradingDay('2027-01-27', 'NSE')).toBe(true);
    const calls = warn.mock.calls.filter((c) => String(c[0]).includes('2027') && String(c[0]).includes('NSE'));
    expect(calls).toHaveLength(1);
    warn.mockRestore();
  });
});
