import { isLearningPaper, learningPaperWhere, notLearningPaperWhere, paperExitFill } from './paper-book';

describe('paper book vs learning', () => {
  it('a Telegram paper trade is Learning: live refused it or could not fill it', () => {
    expect(isLearningPaper({ strategy: 'TELEGRAM_SIGNAL_NO_FUNDS', entryTags: ['paper-why:gate-sl_side'] })).toBe(true);
    expect(isLearningPaper({ strategy: 'TELEGRAM_SIGNAL_NO_FUNDS', entryTags: [] })).toBe(true);
  });
  it('signal trading switched to paper: the call is a normal paper trade', () => {
    expect(isLearningPaper({ strategy: 'TELEGRAM_SIGNAL_NO_FUNDS', entryTags: ['paper-why:paper-mode'] })).toBe(false);
  });
  it('other strategies are Learning only when tagged', () => {
    expect(isLearningPaper({ strategy: 'REENTRY_WATCH', entryTags: [] })).toBe(false);
    expect(isLearningPaper({ strategy: 'REENTRY_WATCH', entryTags: ['paper-learning'] })).toBe(true);
    expect(isLearningPaper({ strategy: null })).toBe(false);
  });
  it('the DB filters keep rows with no strategy on the paper side (SQL NOT over NULL drops them)', () => {
    expect(learningPaperWhere.OR).toHaveLength(2);
    expect(JSON.stringify(notLearningPaperWhere)).toContain('"strategy":null');
  });
});

describe('paperExitFill (real exit slippage, 9 Nov – 3 Dec 2026)', () => {
  it('an option long sells below the price by what real exits lost', () => {
    expect(paperExitFill({ strategy: 'REENTRY_WATCH', exchange: 'NFO', symbol: 'NIFTY08DEC2626000CE', exitSide: 'SELL', price: 100 })).toBeCloseTo(99.28, 4);
    expect(paperExitFill({ strategy: 'REENTRY_WATCH', exchange: 'BFO', symbol: 'SENSEX26D1083400PE', exitSide: 'SELL', price: 100 })).toBeCloseTo(99.37, 4);
    expect(paperExitFill({ strategy: 'REENTRY_WATCH', exchange: 'MCX', symbol: 'CRUDEOIL17DEC265800CE', exitSide: 'BUY', price: 100 })).toBeCloseTo(100.06, 4);
  });
  it('futures, cash and the old scanner tracks are unchanged', () => {
    expect(paperExitFill({ strategy: 'REENTRY_WATCH', exchange: 'NFO', symbol: 'NIFTY29DEC26FUT', exitSide: 'SELL', price: 100 })).toBe(100);
    expect(paperExitFill({ strategy: 'watch', exchange: 'NFO', symbol: 'NIFTY08DEC2626000CE', exitSide: 'SELL', price: 100 })).toBe(100);
  });
});
