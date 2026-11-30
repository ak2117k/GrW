import { DeskEventRiskLines } from './desk-event-risk.adapter';
import type { RiskEvent } from './event-risk';

const ist = (s: string) => new Date(`${s}+05:30`);
const ev = (p: Partial<RiskEvent> & Pick<RiskEvent, 'id' | 'kind' | 'startsAt'>): RiskEvent => ({ scope: 'market', key: 'IN', title: p.kind, allDay: false, impact: 'high', ...p });

describe('DeskEventRiskLines (NEWS_DESK_EVENT_RISK port over Task 8 rule)', () => {
  const MPC = ev({ id: 'mpc', kind: 'rbi_mpc', title: 'RBI MPC decision', startsAt: ist('2026-12-04T10:00:00') });
  const FOMC = ev({ id: 'fomc', kind: 'fomc', title: 'FOMC', startsAt: ist('2026-12-10T00:30:00') });
  const EIA = ev({ id: 'eia', kind: 'eia_petroleum', scope: 'commodity', key: 'CRUDEOIL', title: 'EIA', startsAt: ist('2026-12-02T21:00:00') });

  it('inWindow on Thu 3 Dec for the Fri 4 Dec MPC; next event ahead otherwise; unaffected names get no line', async () => {
    const source = { highImpactEvents: jest.fn(async () => [MPC, FOMC, EIA]) };
    const lines = await new DeskEventRiskLines(source).lines(['banknifty', 'NIFTY', 'GOLD', 'TCS', 'NIFTY'], ist('2026-12-03T11:00:00'));
    expect(lines).toEqual([
      { underlying: 'BANKNIFTY', event: 'rbi_mpc: RBI MPC decision', startsAt: MPC.startsAt.toISOString(), inWindow: true },
      { underlying: 'NIFTY', event: 'rbi_mpc: RBI MPC decision', startsAt: MPC.startsAt.toISOString(), inWindow: true },
      { underlying: 'GOLD', event: 'fomc: FOMC', startsAt: FOMC.startsAt.toISOString(), inWindow: false },
    ]);
    // one calendar read per packet, a day back to a week ahead
    expect(source.highImpactEvents).toHaveBeenCalledTimes(1);
    expect(source.highImpactEvents).toHaveBeenCalledWith(ist('2026-12-02T11:00:00'), ist('2026-12-10T11:00:00'));
  });

  it('Wed 2 Dec: the MPC is ahead but not yet in window', async () => {
    const source = { highImpactEvents: jest.fn(async () => [MPC]) };
    const [line] = await new DeskEventRiskLines(source).lines(['NIFTY'], ist('2026-12-02T14:00:00'));
    expect(line).toMatchObject({ underlying: 'NIFTY', inWindow: false });
  });

  it('no underlyings → no read', async () => {
    const source = { highImpactEvents: jest.fn(async () => [MPC]) };
    expect(await new DeskEventRiskLines(source).lines([], ist('2026-12-03T11:00:00'))).toEqual([]);
    expect(source.highImpactEvents).not.toHaveBeenCalled();
  });
});
