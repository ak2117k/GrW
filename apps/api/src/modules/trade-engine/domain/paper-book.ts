import type { Prisma } from '@prisma/client';

/**
 * Two kinds of simulated trade (owner 2026-12-03: "paper should be the mirror of the live one"):
 * - PAPER: what live would have done. The only one that counts in paper P&L and the paper balance.
 * - LEARNING: a trade live refused or could not fill. Kept for the nightly review, never counted.
 * The strategy names are signal-trader's SIGNAL_PAPER_STRATEGY etc., kept literal (that module imports this one).
 */
export const PAPER_LEARNING_TAG = 'paper-learning';
const TELEGRAM = 'TELEGRAM_SIGNAL_NO_FUNDS';
/** SIGNAL_TRADING=paper: nothing was refused, the whole trader was on paper. */
const PAPER_MODE_TAG = 'paper-why:paper-mode';

export function isLearningPaper(t: { strategy?: string | null; entryTags?: readonly string[] | null }): boolean {
  const tags = t.entryTags ?? [];
  return tags.includes(PAPER_LEARNING_TAG) || (t.strategy === TELEGRAM && !tags.includes(PAPER_MODE_TAG));
}

export const learningPaperWhere = {
  OR: [{ entryTags: { has: PAPER_LEARNING_TAG } }, { strategy: TELEGRAM, NOT: { entryTags: { has: PAPER_MODE_TAG } } }],
} satisfies Prisma.TradeWhereInput;

/** The opposite of learningPaperWhere. `strategy: null` is spelled out: in SQL, NOT (NULL = 'x') drops the row. */
export const notLearningPaperWhere = {
  NOT: { entryTags: { has: PAPER_LEARNING_TAG } },
  OR: [{ strategy: null }, { strategy: { not: TELEGRAM } }, { entryTags: { has: PAPER_MODE_TAG } }],
} satisfies Prisma.TradeWhereInput;

/** The paper tracks that stand in for a live one (the older scanner tracks keep their own fills). */
export const MIRRORED_PAPER_STRATEGIES: readonly string[] = [TELEGRAM, 'ENGINE_ENTRY', 'REENTRY_WATCH', 'AI_SETUP', 'NEWS_LEAD', 'DESK_MANAGER'];

/** Average % a real option exit filled worse than the price it was sent at (ai_exit_executions, to 2026-12-03). */
const OPTION_EXIT_SLIPPAGE_PCT: Record<string, number> = { NFO: 0.72, BFO: 0.63, MCX: 0.06 };

/** The price a paper exit fills at: the trigger price, less what real option exits lose on the way out. */
export function paperExitFill(i: { strategy?: string | null; exchange?: string | null; symbol?: string | null; exitSide: string; price: number }): number {
  if (!MIRRORED_PAPER_STRATEGIES.includes(i.strategy ?? '') || !/\d(CE|PE)$/.test(i.symbol ?? '')) return i.price;
  const pct = OPTION_EXIT_SLIPPAGE_PCT[String(i.exchange ?? '').toUpperCase()] ?? 0;
  return i.price * (1 + ((i.exitSide === 'BUY' ? 1 : -1) * pct) / 100);
}
