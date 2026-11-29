import type { ProbeResult, RepairContext, RepairOutcome } from '../domain/ops.types';
import type { RepairSpec } from './index';

/** At most this many Angel historical calls per reseed run (the shared 350 ms historical gate). */
export const RESEED_HISTORY_BUDGET = 20;

/** DeskMarketAdapter.reseed — the level book the desk packet reads (shared in-memory book, else built from bars). */
export interface LevelReseeder {
  reseed(underlying: string, maxHistoricalCalls: number): Promise<{ underlying: string; found: boolean; historicalCalls: number; bars: number; daily: number; book: 'shared' | 'built' | 'none' }>;
}

/**
 * The underlyings a red contract names: `numbers.underlying`, then the comma list `numbers.missing` (the ones with no
 * book). `numbers.underlyings` (every packet name, healthy ones included) is used only when `missing` is absent or
 * empty — otherwise a spent missing name would hand the reseed to a healthy one. Upper-cased, de-duplicated, symbol
 * characters only.
 */
export function underlyingsOf(numbers: ProbeResult['numbers']): string[] {
  const has = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
  const raw = [numbers.underlying, has(numbers.missing) ? numbers.missing : numbers.underlyings].filter(has);
  const out: string[] = [];
  for (const v of raw) {
    for (const s of v.split(',')) {
      const u = s.trim().toUpperCase();
      if (/^[A-Z0-9&_-]{1,30}$/.test(u) && !out.includes(u)) out.push(u);
    }
  }
  return out;
}

/** `reseed-levels`: any time, 3 a day per underlying (`reseed-levels:<U>`), ≤ 20 history calls a run. */
export function reseedLevelsSpec(deps: { levels?: LevelReseeder }): RepairSpec {
  return {
    id: 'reseed-levels',
    window: 'always',
    maxPerDay: 3,
    cooldownMin: 0,
    targets: (ctx: RepairContext) => underlyingsOf(ctx.numbers),
    async act(_ctx: RepairContext, underlying: string | null): Promise<RepairOutcome> {
      if (!deps.levels) return { outcome: 'SKIPPED', detail: { reason: 'level reseeder not wired' } };
      if (!underlying) return { outcome: 'SKIPPED', detail: { reason: 'no underlying' } };
      const r = await deps.levels.reseed(underlying, RESEED_HISTORY_BUDGET);
      const detail = { ...r, historyBudget: RESEED_HISTORY_BUDGET };
      if (!r.found) return { outcome: 'FAILED', detail: { ...detail, reason: 'underlying not resolved' } };
      if (r.book === 'shared') return { outcome: 'SKIPPED', detail: { ...detail, reason: 'the shared LevelBookService book is served; a reseed does not change it' } };
      return r.book === 'built' ? { outcome: 'DONE', detail } : { outcome: 'FAILED', detail: { ...detail, reason: 'no level book after the reseed' } };
    },
  };
}
