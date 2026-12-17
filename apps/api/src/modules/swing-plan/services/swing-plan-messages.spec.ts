import type { EveningReport, SwingSignal, SwingTrade } from '../domain/plan.types';
import { eveningText, morningText } from './swing-plan-messages';

const signal = (symbol: string, close: number, result: SwingSignal['result'] = 'BUY'): SwingSignal => ({ id: symbol, day: '20261217', symbol, close, result, settled: false });
const trade = (symbol: string, buy: number, lastClose: number, over: Partial<SwingTrade> = {}): SwingTrade => ({
  id: symbol, signalId: symbol, symbol, buyDay: '20261201', buy, held: 5, lastClose, exitDay: null, exitPrice: null, reason: null, split: false, ...over,
});
const strong: EveningReport = {
  day: { day: '20261217', above: 850, total: 1328, signals: 2 },
  signals: [signal('ABC', 412.5), signal('XYZ', 1208)],
  sold: [trade('PQR', 100, 80, { exitDay: '20261217', exitPrice: 80, reason: 'STOP' })],
  open: [trade('AAA', 100, 138.5)],
};
const on = (ist: string) => new Date(`${ist}+05:30`);
const EVENING = on('2026-12-17T18:40');

describe('eveningText', () => {
  it('lists the stocks to buy in a strong market', () => {
    expect(eveningText(strong, EVENING)).toBe(
      [
        'SWING PLAN (PAPER) - 17 Dec 2026',
        'Market strength 64% (850 of 1,328) - BUY allowed',
        'Buy at the next open:',
        '  ABC    close Rs 412.50',
        '  XYZ    close Rs 1,208.00',
        'Sold today: PQR, stop, -Rs 20,300',
        'Open: 1 trade, +Rs 38,200',
      ].join('\n'),
    );
  });
  it("says DON'T BUY in a weak market and counts what was skipped", () => {
    const weak = { ...strong, day: { day: '20261217', above: 629, total: 1336, signals: 3 }, signals: ['A', 'B', 'C'].map((s) => signal(s, 10, 'WEAK_MARKET')), sold: [] };
    expect(eveningText(weak, EVENING)).toBe(
      ['SWING PLAN (PAPER) - 17 Dec 2026', "Market strength 47% (629 of 1,336) - DON'T BUY", '3 stocks passed the rules and were skipped.', 'Open: 1 trade, +Rs 38,200'].join('\n'),
    );
  });
  it('never tells the owner to buy while the kill switch is on', () => {
    const text = eveningText(strong, EVENING, false);
    expect(text).toContain('The kill switch is on. Do not buy.');
    expect(text).toContain('2 stocks passed the rules: ABC, XYZ');
    expect(text).not.toMatch(/BUY allowed|Buy at/);
  });
  it('never rounds a weak 59.9% up to 60%', () => expect(eveningText({ ...strong, day: { ...strong.day, above: 599, total: 1000 } }, EVENING)).toContain("59.9% (599 of 1,000) - DON'T BUY"));
  it('names stocks not bought because they are held or their profit is not known', () => {
    const text = eveningText({ ...strong, signals: [signal('H', 1, 'ALREADY_HOLDING'), signal('P', 1, 'PROFIT_UNKNOWN')] }, EVENING);
    expect(text).toContain('No new stocks to buy.');
    expect(text).toContain('Already holding: H');
    expect(text).toContain('Profit not known, not bought: P');
  });
  it('says LATE once the next market open has passed', () => {
    expect(eveningText(strong, on('2026-12-18T09:20'))).toContain('LATE - too late to buy at the open');
    expect(eveningText(strong, on('2026-12-18T07:30'))).not.toContain('LATE');
  });
  it('is not late over a weekend', () => expect(eveningText({ ...strong, day: { ...strong.day, day: '20261218' } }, on('2026-12-20T12:00'))).not.toContain('LATE'));
});

describe('morningText', () => {
  it('says BUY or SKIP with the opening price', () => {
    const text = morningText('20261218', [
      { symbol: 'ABC', close: 412.5, open: 415, verdict: 'BUY' },
      { symbol: 'XYZ', close: 1208, open: 1171, verdict: 'SKIP' },
    ]);
    expect(text).toBe(
      ['SWING PLAN (PAPER) - morning check, 18 Dec 2026', 'BUY   ABC  opened Rs 415.00 (+0.6%)   stop Rs 332.00', 'SKIP  XYZ  opened Rs 1,171.00 (-3.1%)   opened too low'].join('\n'),
    );
  });
  it('never says BUY when the price could not be read', () => {
    const text = morningText('20261218', [{ symbol: 'ABC', close: 412.5, open: null, verdict: 'UNKNOWN' }]);
    expect(text).toContain('ABC  Could not check - look at the price yourself');
    expect(text).not.toContain('BUY');
  });
});
