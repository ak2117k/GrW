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
npx tsx apps/api/scripts/news-event-backtest.ts --data data.json --out docs/reviews/<YYYY-MM-DD>-news-event-backtest.md
```

On Windows Git Bash pass `--data "$(cygpath -m data.json)"` if the path is under /tmp.

## What it compares

- Window (`event-risk.ts`): from IST 00:00 of the last trading day before the event's date up to the event start
  (all-day events: through the end of the event day). NSE holidays from `MARKET_HOLIDAYS`, MCX from its own calendar.
  Only `impact = 'high'` rows; US macro → Indian indices + GOLD/SILVER/CRUDEOIL/NATURALGAS, India macro → Indian
  indices, EIA/OPEC → their commodity, company events → that stock.
- App entries: signal_decisions TAKE (P&L from trade_trackers via signal_orders) and PAPER (P&L from trades via
  plan.paper.tradeId), desk_manager_decisions OPEN, other closed paper trades. Realised gross P&L as stored.
  Entries on underlyings no event affects are excluded (and counted).
- Mechanical baseline on 15m bars built from candles_1m (session only; MCX = the most-traded FUT token per day):
  first 15m close beyond the prior 4 bars, stop 1 × mean 15m true range of the prior 56 bars, else session-end
  exit; one per underlying per session; R units, no costs.
- Stats: n, mean with t 95% CI, median, win rate with Wilson 95% CI, inside − outside Welch CI and a day-clustered
  bootstrap CI (seeded, 2000 reps). A verdict needs ≥ 20 closed entries per side and ≥ 5 in-window days.

## Acting on it

The owner switches the rule from shadow to acting only when this backtest AND the `event_risk_shadow` record both
show that skipping helped (clustered interval below 0). Spec: `src/modules/news-engine/event-risk/news-event-backtest.spec.ts`.
