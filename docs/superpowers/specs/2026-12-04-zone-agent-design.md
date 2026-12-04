# Zones for the trade's own agent

Status: built 4 Dec with the owner's change below. Deployed 4 Dec.

**Owner's change (4 Dec):** live watching for every trade. Price is checked against the zone every 30 seconds, OI and volume
are refreshed every minute from the newest saved data. All instruments, not only NIFTY and BANKNIFTY. "Turned" still needs a
15m close. Where OI or volume is missing (SENSEX has neither), a zone can be tested but never counts as turned.
Usual volume is the same time of day once 5 days exist (data from 4 Dec), until then today's earlier candles.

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
- Paper trades: the agent sees the zones and acts on them.
- Live trades (owner, 4 Dec: protect the money): the agent is woken and shown the zone only once it has turned, so a zone
  can add a reason to exit, never one to hold. The owner gets a Telegram message.
- Zones do not choose or block signals. Journal -> Zones records how the method does on each trade.

## Approaches
- **A. A fixed rule moves the stop.** Easy to test, but cannot weigh news.
- **B. The trade's agent decides, with the zone facts from code.** Chosen by the owner.
- Letting the AI draw the zones itself was dropped: it could draw them differently on each look.

## Known risk
Price-only zones showed no edge in 10 years of tests. OI-backed zones are untested. That is why paper comes first.
