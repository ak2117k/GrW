# Stock re-entry by zones (paper) — design

Date: 2026-12-07 · Owner decisions: "use my zone method, paper first", approach A.

## Why
On 7 Dec the owner exited SYRMA 1700CE at 09:19. A re-entry setup then formed (bounce off 1592–1602, a test of
1620–1628), and nothing in the app was watching: the re-entry watch logged `SKIP not-in-universe`, because it only covers
NIFTY, BANKNIFTY, SENSEX, CRUDEOIL, GOLD, SILVER and NATURALGAS. The owner wants every stock he trades watched for a
re-entry for the rest of that day, judged by his zone method, and alerted.

## Goals
- After an exited stock option position, watch that stock until the session ends.
- Signal a re-entry only on the owner's zone method, on CLOSED 15m bars:
  - BOUNCE: price touches a support zone (resistance for a put), and a confirming candle closes away from it within 3 candles.
  - BREAK: two 15m closes beyond a zone, with volume ≥ the zone code's volume rule (ZONE_VOLUME_X).
  - The OI defending the zone is checked where it is known (ZONE_OI_DROP rule); unknown OI does not block.
  - ROOM: the next zone must be ≥ 1.5× the risk away (ROOM_X), or no signal.
- On a signal: open a PAPER trade and send the owner a Telegram alert, through the existing re-entry watch.
- Every decision is recorded (reentry_watch_decisions), so the paper results can be scored.

## Non-goals
- No live orders for stocks, even if REENTRY_WATCH is switched to live later: a hard guard keeps stock re-entries paper.
- No change to the index / MCX re-entry rule (one candle back past the exit) or to anything in live trading.
- No new strategy for fresh entries: only re-entries after an exit.
- Not merging the rest of feature/zone-plan (its paper engine and the owner's open tweaks stay on that branch).

## Anti-goals
- Spending the broker allowance so the live trades starve: the stock watch's reads must go through the history budget
  as background work and stay small (one 15m read per watched stock per 15 minutes).
- A silent watch: when a stock's zones cannot be read, the decision row says so (category no-zones), as the zone watch now warns.

## Approach (picked: A)
- A (picked): put the owner's zone rules (the pure `findSetup` from feature/zone-plan, zone-plan.ts) inside the existing
  re-entry watch, for stocks. Reuses the exit tracking, cooldown, caps, AI judge, paper open, alerts and decision log.
- B: merge the whole zone-plan branch and point it at stocks — a second paper engine with unapproved tweaks.
- C: a stand-alone stock re-entry service — duplicates exit tracking, caps and alerts.

## Design
1. Copy the pure rules file `zone-plan.ts` (+ its spec) from feature/zone-plan to main unchanged (`modules/zone-plan/`),
   without its service, module or migration.
2. Re-entry watch: an exited position whose underlying is an NSE/BSE stock (not in REENTRY_UNIVERSE, not an MCX mini)
   becomes a STOCK watch instead of `SKIP not-in-universe`.
3. Stock context, once per 15m close per stock: the 15m bars and zones exactly as the zone watch builds them (chart
   reader + stored candles + broker backfill, `markZones`), the latest option-chain OI no older than 30 minutes, and
   volume vs the same 15m slot's median.
4. Decision: `findSetup` for BOTH directions (owner's zone-to-zone method: a rejection at resistance is a put),
   `afterTs` = the exit (or the last re-entry's exit). Same direction as the exited trade = SAME; the other = OPPOSITE.
   Cooldown (10 min), max 2 per original trade and the day cap (5, shared with the index watch) as today.
5. On a SIGNAL: the AI judge as today, then the paper trade through the existing `openPaper` (liquid ATM, 1 lot).
   The paper trade's agent already sees its zones (zone watch, paper = full view) for its stop and target.
   The alert names the zone, the setup (BOUNCE / BREAK), the stop zone and the zone ahead.
6. Stock watches are always paper: `isLiveSource` is false for stock underlyings, whatever the switch says.

## My calls (owner can correct)
- Both directions, not only the exited trade's direction (that is the owner's zone-to-zone method).
- Only REAL exits (the owner's own trades), not paper signal trades: keeps the allowance small. Paper exits can be added later.
- Stale OI (> 30 min) counts as unknown rather than blocking the signal.

## Left to the builder
- How the stock context reuses ZoneWatchService's load path (share the code, don't duplicate it).
- Whether a fresh option-chain capture can be requested for a watched stock; if not, OI stays whatever is stored.
- Test fixtures from the 7 Dec SYRMA session (bounce at 1592–1602 after the 09:19 exit).

## Success
- The SYRMA 7 Dec case replays to a recorded decision (WAIT or SIGNAL with its reason) instead of SKIP.
- After 20+ paper stock re-entries, their net P&L is shown to the owner before anything else is decided.
