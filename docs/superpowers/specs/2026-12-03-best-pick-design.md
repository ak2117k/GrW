# Best pick: Supreme's second look (design, awaiting owner approval)

**Why.** The owner wants one place that looks at every way of finding a trade, compares the candidates again, and takes only the best fit for the money available. Losses since 9 Nov came from poor entries, not exits.

**Goal.** At most 2 well-argued trades a day, or none. Paper first.
**Not a goal.** Recovering past losses by taking bigger size; predicting direction (past studies found no reliable edge).

## How it works
1. **Collect.** At 10:00, 12:00 and 14:00 (and 18:30 for commodities), take the ideas still open from Supreme's existing list: Telegram calls, message reader, AI setups, entry engine, news. Same underlying and direction = one idea. About 15 a day over 11 underlyings today.
2. **Filter in code.** Drop an idea if 1 lot costs more than the free funds, the loss at its stop is over Rs 2,000, it has no stop, the reward is under the desk's minimum reward:risk, or the price has already left the entry.
3. **Second analysis.** One AI call sees the best 5 side by side (daily + 15m chart, option-chain OI, news). It must give the strongest reason against each, then pick one or none. News may support a pick, never be the only reason.
4. **Trade.** Opened through the shared paper opener, so live's limits and real exit slippage apply. The paper sentinel manages it.

Every idea and the reason it lost is stored, so picks can be graded against what was rejected.

## Going live
Only with the owner's OK, after at least 20 closed picks that are net positive after charges and beat the average of the ideas it rejected.

## Approaches
- **A (picked, owner said "go for it"):** a step on top of Supreme's existing ideas. Smallest change, reuses its data and limits.
- B: one AI agent per method. Costs more AI calls, server has ~350 MB free.
- C: scan all 213 F&O stocks. Earlier tests found no edge; add later only if picks are too rare.
