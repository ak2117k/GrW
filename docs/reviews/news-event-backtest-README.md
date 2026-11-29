# News event-risk backtest — how to run

Tests the news-engine rule "skip new entries 1 trading day before a high-impact event for the affected underlyings"
(plan `docs/superpowers/plans/2026-11-29-news-engine.md` Task 8). The rule itself is **shadow only**
(`apps/api/src/modules/news-engine/event-risk/`): it never blocks or delays an order.

## Steps (prod is read-only: the export is one SELECT)

```bash
# 1. Generate the export query (since = first day to include)
npx tsx apps/api/scripts/news-event-backtest.ts --print-sql --since 2026-09-01 > q.sql

# 2. Run it read-only on prod (one JSON document; drop the leading "SET" line)
scp -i ~/.ssh/grw_oracle q.sql root@157.10.98.70:/tmp/q.sql
ssh -i ~/.ssh/grw_oracle root@157.10.98.70 "docker cp /tmp/q.sql grw-postgres:/tmp/q.sql && \
  docker exec grw-postgres psql -U grw -d grw -v ON_ERROR_STOP=1 -c 'SET default_transaction_read_only = on' -At -f /tmp/q.sql" \
  | sed '1d' > data.json

# 3. Build the report
npx tsx apps/api/scripts/news-event-backtest.ts --data data.json --out docs/reviews/<YYYY-MM-DD>-news-event-backtest.md --headline "<one line: what the data shows>"
```


On Windows Git Bash pass `--data "$(cygpath -m data.json)"` if the path is under /tmp. The headline is written by
the person running it, after reading the tables, and must say exactly what the data shows. A hand-written
"Reading" section may be appended below the generated tables.

## What it compares

- **Window** (`event-risk.ts`): from IST 00:00 of the last trading day before the event's date up to the event
  start; all-day events run through the end of the event day.
  - Holidays: NSE from `MARKET_HOLIDAYS`, MCX from its own calendar. A missing year is warned once and falls back
    to weekends only; the report lists these gaps.
  - Only `impact = 'high'` rows count.
  - What each event moves: US macro → Indian indices + GOLD/SILVER/CRUDEOIL/NATURALGAS; India macro → Indian
    indices; EIA/OPEC → their commodity; company events → that stock.
- **Period**: entries are compared only from the date the stored calendar covers their underlying. That date is
  the window start of the first stored row of every event family that moves the underlying (families: macro,
  eia_petroleum, eia_natgas, opec, company); the latest of these counts. Earlier entries are excluded and counted.
- **App entries**:
  - Sources: signal_decisions TAKE (trade_trackers via signal_orders) and PAPER (trades via plan.paper.tradeId),
    desk_manager_decisions OPEN, and other closed paper trades.
  - P&L: gross as stored, and net of the app's charge model (`trade-sentinel/charges.estimateCharges`, MCX value
    factor from `contractValueFactor`).
  - Entries on underlyings that no event moves are excluded and counted.
- **Mechanical baseline**: built on 15m bars from candles_1m.
  - Session only. MCX runs to 23:55 in the US-winter late close, and uses the most-traded FUT token per day.
  - Parameters are `BASELINE_PARAMS`, frozen: first 15m close beyond the prior 4 bars, stop 1 × the mean 15m true
    range of the prior 56 bars, else exit at session end; one entry per underlying per session; sessions under 20
    bars skipped.
  - The 56 / 20 values were chosen after seeing the 2026-11-29 data. The original values (ATR14, no session
    minimum) are reported as a sensitivity row.
  - Reported per exchange (NSE, MCX), in R units, without costs.
- **Cuts**:
  - By underlying: stratified, weighted by inside n.
  - Energy: CRUDEOIL / NATURALGAS.
  - Exposure: held through the event vs exited before it.
  - Event timing: NSE hours / evening–overnight / all-day.
- **Stats**:
  - n, mean with t 95% CI, median, win rate with Wilson 95% CI.
  - Inside − outside: a Welch CI, and a clustered bootstrap CI (inside clustered by event window, outside by IST
    day; seeded, 2000 reps).
  - A verdict needs ≥ 20 closed entries per side in ≥ 5 windows.

## Acting on it

The rule stays shadow-only. The owner may switch it to acting only when this backtest AND the
`event_risk_shadow` record both show that skipping helped: the inside mean below the outside mean, with its
clustered interval below 0, and the inside net mean below 0. Spec:
`src/modules/news-engine/event-risk/news-event-backtest.spec.ts`.
