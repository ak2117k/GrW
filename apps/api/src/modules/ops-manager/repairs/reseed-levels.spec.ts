import { buildRepairs } from './index';
import { RESEED_HISTORY_BUDGET, underlyingsOf, type LevelReseeder } from './reseed-levels';
import type { RepairContext } from '../domain/ops.types';

const NOW = new Date('2026-11-25T05:30:00Z'); // NSE open: reseed is allowed any time
const ctx = (numbers: RepairContext['numbers']): RepairContext => ({ incidentId: 'i', contractId: 'c', numbers, now: NOW });

function levels(book: 'shared' | 'built' | 'none' = 'built', found = true): LevelReseeder & { reseed: jest.Mock } {
  return { reseed: jest.fn(async (u: string) => ({ underlying: u, found, historicalCalls: 3, bars: 40, daily: 20, book })) };
}

describe('reseed-levels', () => {
  it('reads the underlyings from the incident numbers', () => {
    expect(underlyingsOf({ underlying: 'nifty' })).toEqual(['NIFTY']);
    expect(underlyingsOf({ missing: 'SENSEX, BANKEX,sensex', other: 1 })).toEqual(['SENSEX', 'BANKEX']);
    expect(underlyingsOf({ missing: "x'; drop" })).toEqual([]);
  });

  it('M1: targets `missing` first; `underlyings` (the whole packet) only when `missing` is absent or empty', () => {
    expect(underlyingsOf({ underlyings: 'NIFTY,BANKNIFTY,GOLD', missing: 'GOLD' })).toEqual(['GOLD']);
    expect(underlyingsOf({ underlyings: 'NIFTY,GOLD', missing: null })).toEqual(['NIFTY', 'GOLD']);
    expect(underlyingsOf({ underlyings: 'NIFTY,GOLD', missing: '  ' })).toEqual(['NIFTY', 'GOLD']);
    expect(underlyingsOf({ underlyings: 'NIFTY,GOLD' })).toEqual(['NIFTY', 'GOLD']);
    expect(underlyingsOf({ underlying: 'SENSEX', underlyings: 'NIFTY', missing: 'GOLD' })).toEqual(['SENSEX', 'GOLD']);
  });

  it('M1: a level-book incident reseeds only the missing underlying; once its day limit is spent, no healthy packet name is reseeded', async () => {
    const lv = levels();
    const repo = { actionsToday: jest.fn(async (_k: string) => 0), lastAction: jest.fn(async () => null) };
    const r = buildRepairs({ repo, levels: lv }).find((x) => x.id === 'reseed-levels')!;
    const numbers = { underlyings: 'NIFTY,BANKNIFTY,GOLD', missing: 'GOLD', missingCount: 1 };
    await r.run(ctx(numbers));
    expect(lv.reseed).toHaveBeenCalledWith('GOLD', RESEED_HISTORY_BUDGET);
    lv.reseed.mockClear();
    repo.actionsToday.mockImplementation(async (k: string) => (k === 'reseed-levels:GOLD' ? 3 : 0));
    const out = await r.run(ctx(numbers));
    expect(lv.reseed).not.toHaveBeenCalled();
    expect(out.outcome).toBe('SKIPPED');
  });

  it('reseeds one underlying per run within the history budget, keyed reseed-levels:<U>, in session too', async () => {
    const lv = levels();
    const repo = { actionsToday: jest.fn(async () => 0), lastAction: jest.fn(async () => null) };
    const r = buildRepairs({ repo, levels: lv, venueOpen: () => true }).find((x) => x.id === 'reseed-levels')!;
    const out = await r.run(ctx({ missing: 'SENSEX,BANKEX' }));
    expect(lv.reseed).toHaveBeenCalledTimes(1);
    expect(lv.reseed).toHaveBeenCalledWith('SENSEX', RESEED_HISTORY_BUDGET);
    expect(RESEED_HISTORY_BUDGET).toBeLessThanOrEqual(20);
    expect(repo.actionsToday).toHaveBeenCalledWith('reseed-levels:SENSEX', NOW);
    expect(out).toMatchObject({ outcome: 'DONE', detail: { actionKey: 'reseed-levels:SENSEX', historicalCalls: 3, book: 'built' } });
    expect(r.keyOf!(ctx({ missing: 'SENSEX,BANKEX' }))).toBe('reseed-levels:SENSEX');
  });

  it('3 a day per underlying: a spent one is passed over for the next', async () => {
    const lv = levels();
    const repo = { actionsToday: jest.fn(async (k: string) => (k === 'reseed-levels:SENSEX' ? 3 : 0)), lastAction: jest.fn(async () => null) };
    const r = buildRepairs({ repo, levels: lv }).find((x) => x.id === 'reseed-levels')!;
    const out = await r.run(ctx({ missing: 'SENSEX,BANKEX' }));
    expect(lv.reseed).toHaveBeenCalledWith('BANKEX', RESEED_HISTORY_BUDGET);
    expect(out.detail.actionKey).toBe('reseed-levels:BANKEX');
  });

  it('no book after the reseed → FAILED (counts toward the day); unknown underlying → FAILED', async () => {
    const repo = { actionsToday: jest.fn(async () => 0), lastAction: jest.fn(async () => null) };
    const noBook = buildRepairs({ repo, levels: levels('none') }).find((x) => x.id === 'reseed-levels')!;
    expect((await noBook.run(ctx({ underlying: 'NIFTY' }))).outcome).toBe('FAILED');
    const unknown = buildRepairs({ repo, levels: levels('none', false) }).find((x) => x.id === 'reseed-levels')!;
    expect((await unknown.run(ctx({ underlying: 'NOPE' }))).detail.reason).toBe('underlying not resolved');
  });

  it('the shared LevelBookService book is served → SKIPPED, not DONE', async () => {
    const repo = { actionsToday: jest.fn(async () => 0), lastAction: jest.fn(async () => null) };
    const r = buildRepairs({ repo, levels: levels('shared') }).find((x) => x.id === 'reseed-levels')!;
    const out = await r.run(ctx({ underlying: 'NIFTY' }));
    expect(out).toMatchObject({ outcome: 'SKIPPED', detail: { book: 'shared', actionKey: 'reseed-levels:NIFTY' } });
  });
});
