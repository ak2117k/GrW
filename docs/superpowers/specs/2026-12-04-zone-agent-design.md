# Zones for the trade's own agent

Status: waiting for the owner's approval. Nothing built.

**Why (owner, 4 Dec):** when we enter a trade, its agent keeps reading the chart, draws the zones, checks whether they
are with us or against us, and uses them to exit. This should cut noise and show the safe time to exit.

## How it works
1. A trade opens and gets its agent, as today.
2. At every 15-minute close, code redraws the zones (the method in `research/zone-map/zones.mjs`) and finds the zone
   behind the trade (its protection) and the one ahead (its target).
3. The zone behind the trade has **turned** only when all three agree: a 15m close beyond it, its OI writers leaving, and
   volume at least 1.5x usual for that time of day. Otherwise it **holds**.
4. The agent gets one line: zone behind, zone ahead, holds / turned, and the numbers.
   - Holds: a dip inside the zone is noise. Keep the trade.
   - Turned: bring the stop closer and the target down to the next zone, or exit. The stop never moves further away.

The loss limits do not change. The agent cannot use a zone to hold past them.

## Scope
- NIFTY and BANKNIFTY first. NIFTY uses weekly OI, which is already saved about every 5 minutes.
- SENSEX later: the app has no SENSEX OI. Stocks and MCX later.
- Paper trades act on it. For live trades the result is recorded and sent to the owner on Telegram; the live agent does
  not see it. Live needs the owner's OK after about 20 paper trades.

## Approaches
- **A. A fixed rule moves the stop.** Easy to test, but cannot weigh news.
- **B. The trade's agent decides, with the zone facts from code.** Chosen by the owner.
- Letting the AI draw the zones itself was dropped: it could draw them differently on each look.

## Known risk
Price-only zones showed no edge in 10 years of tests. OI-backed zones are untested. That is why paper comes first.
