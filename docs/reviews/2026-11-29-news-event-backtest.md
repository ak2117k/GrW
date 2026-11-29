# News event-risk backtest — "skip new entries 1 trading day before a high-impact event"

Generated 2026-11-29 22:06 IST from prod (read-only SELECTs). Period: 2026-09-01 → 2026-11-29 22:06 IST. Script: `apps/api/scripts/news-event-backtest.ts` (how to run: `docs/reviews/news-event-backtest-README.md`).

## Rule tested

An entry is *inside* when it falls from IST 00:00 of the last trading day before a high-impact `market_events` row up to the event start (all-day events: through the end of the event day), for the underlyings that event moves (US macro → Indian indices + MCX bullion/energy; India macro → Indian indices; EIA/OPEC → their commodity; company events → that stock). Trading calendar = NSE holidays / MCX calendar. Only underlyings that at least one event in the period affects are compared; entries on other underlyings are counted as excluded. The rule is **shadow only** — this report decides nothing.

## Results

| Group | Window | n | Mean | 95% CI | Win rate (95% CI) | Median | Total | Days |
|---|---|---|---|---|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) | inside | 2 | ₹-7 | ₹-1,569 … ₹1,554 | 50% (9%–91%) | ₹-130 | ₹-14 | 2 |
| Signal TAKE (live orders, trade_trackers P&L) | outside | 5 | ₹-566 | ₹-1,261 … ₹129 | 20% (4%–62%) | ₹-602 | ₹-2,831 | 5 |
| Signal PAPER (unfunded TAKE, paper ledger) | inside | 44 | ₹840 | ₹-314 … ₹1,995 | 52% (38%–66%) | ₹44 | ₹36,970 | 11 |
| Signal PAPER (unfunded TAKE, paper ledger) | outside | 126 | ₹1,602 | ₹-787 … ₹3,990 | 45% (37%–54%) | ₹-59 | ₹2,01,799 | 22 |
| Desk OPEN (supreme manager) | inside | 0 | — | — | — (—–—) | — | ₹0 | 0 |
| Desk OPEN (supreme manager) | outside | 0 | — | — | — (—–—) | — | ₹0 | 0 |
| Other paper trades (engine, re-entry, scanner, …) | inside | 19 | ₹283 | ₹-887 … ₹1,453 | 42% (23%–64%) | ₹-108 | ₹5,377 | 4 |
| Other paper trades (engine, re-entry, scanner, …) | outside | 37 | ₹1,212 | ₹-764 … ₹3,188 | 54% (38%–69%) | ₹208 | ₹44,855 | 10 |
| Mechanical baseline: 15m breakout, 1 ATR stop, session-end exit | inside | 41 | 0.25R | -0.54R … 1.04R | 27% (16%–42%) | -1.00R | 10.19R | 16 |
| Mechanical baseline: 15m breakout, 1 ATR stop, session-end exit | outside | 181 | 0.39R | 0.07R … 0.71R | 36% (30%–44%) | -1.00R | 69.87R | 36 |

| Group | Entries inside / outside | No closed outcome | Excluded (unaffected underlying) | Inside − outside, Welch 95% CI | Day-clustered bootstrap 95% CI | Verdict |
|---|---|---|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) | 3 / 5 | 1 | 1 | ₹-215 … ₹1,333 | ₹95 … ₹1,011 | too few to say (have 2 inside on 2 days / 5 outside; need ≥ 20 closed per side and ≥ 5 in-window days) |
| Signal PAPER (unfunded TAKE, paper ledger) | 45 / 127 | 2 | 67 | ₹-3,399 … ₹1,877 | ₹-3,315 … ₹1,203 | no detectable difference (CI spans 0) — no evidence that skipping helps |
| Desk OPEN (supreme manager) | 3 / 2 | 5 | 0 | — | — | too few to say (have 0 inside on 0 days / 0 outside; need ≥ 20 closed per side and ≥ 5 in-window days) |
| Other paper trades (engine, re-entry, scanner, …) | 19 / 42 | 5 | 65 | ₹-3,178 … ₹1,320 | ₹-4,006 … ₹1,168 | too few to say (have 19 inside on 4 days / 37 outside; need ≥ 20 closed per side and ≥ 5 in-window days) |
| Mechanical baseline: 15m breakout, 1 ATR stop, session-end exit | 41 / 181 | 0 | 0 | -1.00R … 0.72R | -0.99R … 0.82R | no detectable difference (CI spans 0) — no evidence that skipping helps |

P&L is realised and gross of charges as stored in the app ledgers (trade_trackers / trades). The mechanical baseline (first 15m close beyond the prior 4 bars, stop 1 × ATR = mean 15m true range of the prior 56 bars, else session-end exit, one entry per underlying per session, sessions with < 20 bars skipped) is in R = multiples of that ATR, without costs; it shows whether the window itself is worse for a plain breakout, independent of the app's judgement.

## Events

| Event | Starts | Affects | App entries inside | Baseline entries inside | Baseline mean R inside |
|---|---|---|---|---|---|
| TCS results (estimate) (results) | 2026-10-08 09:15 IST | TCS | 0 | 0 | — |
| NESTLEIND results (estimate) (results) | 2026-10-15 09:15 IST | NESTLEIND | 0 | 0 | — |
| PNB results (estimate) (results) | 2026-10-16 09:15 IST | PNB | 0 | 0 | — |
| LTM results (estimate) (results) | 2026-10-16 09:15 IST | LTM | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | 2026-10-21 20:00 IST | CRUDEOIL | 0 | 2 | -1.00R |
| HAVELLS results (estimate) (results) | 2026-10-22 09:15 IST | HAVELLS | 0 | 0 | — |
| EIA weekly natural gas storage report (eia_natgas) | 2026-10-22 20:00 IST | NATURALGAS | 0 | 0 | — |
| PAYTM results (estimate) (results) | 2026-10-26 09:15 IST | PAYTM | 0 | 0 | — |
| ADANIPORTS results (estimate) (results) | 2026-10-28 09:15 IST | ADANIPORTS | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | 2026-10-28 20:00 IST | CRUDEOIL | 2 | 2 | -1.00R |
| FOMC rate decision (fomc) | 2026-10-28 23:30 IST | 11 underlyings | 3 | 6 | 0.09R |
| SUZLON results (estimate) (results) | 2026-10-29 09:15 IST | SUZLON | 0 | 0 | — |
| LAURUSLABS results (estimate) (results) | 2026-10-29 09:15 IST | LAURUSLABS | 1 | 0 | — |
| EIA weekly natural gas storage report (eia_natgas) | 2026-10-29 20:00 IST | NATURALGAS | 0 | 0 | — |
| ABCAPITAL results (estimate) (results) | 2026-10-30 09:15 IST | ABCAPITAL | 1 | 0 | — |
| NAVINFLUOR results (estimate) (results) | 2026-10-30 09:15 IST | NAVINFLUOR | 0 | 0 | — |
| OPEC+ seven-country monthly production meeting (opec) | 2026-11-01 16:30 IST | CRUDEOIL | 2 | 1 | -1.00R |
| MARICO results (estimate) (results) | 2026-11-02 09:15 IST | MARICO | 0 | 0 | — |
| MCX results (estimate) (results) | 2026-11-03 09:15 IST | MCX | 2 | 0 | — |
| US midterm election results (us_election) | 2026-11-04 05:30 IST | 11 underlyings | 7 | 4 | 1.07R |
| NYKAA results (estimate) (results) | 2026-11-04 09:15 IST | NYKAA | 1 | 0 | — |
| APOLLOHOSP results (estimate) (results) | 2026-11-04 09:15 IST | APOLLOHOSP | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | 2026-11-04 21:00 IST | CRUDEOIL | 1 | 1 | -1.00R |
| BHARTIARTL results (estimate) (results) | 2026-11-05 09:15 IST | BHARTIARTL | 0 | 0 | — |
| TITAN results (estimate) (results) | 2026-11-05 09:15 IST | TITAN | 0 | 0 | — |
| UNOMINDA results (estimate) (results) | 2026-11-05 09:15 IST | UNOMINDA | 0 | 0 | — |
| EIA weekly natural gas storage report (eia_natgas) | 2026-11-05 21:00 IST | NATURALGAS | 0 | 0 | — |
| HINDALCO results (estimate) (results) | 2026-11-06 09:15 IST | HINDALCO | 0 | 0 | — |
| US CPI release (us_cpi) | 2026-11-10 19:00 IST | 11 underlyings | 8 | 9 | 1.96R |
| IDEA results (estimate) (results) | 2026-11-12 09:15 IST | IDEA | 0 | 2 | -0.20R |
| India CPI inflation release (india_cpi) | 2026-11-12 16:00 IST | 7 underlyings | 25 | 6 | 0.36R |
| EIA weekly petroleum status report (eia_petroleum) | 2026-11-12 22:30 IST | CRUDEOIL | 4 | 2 | -1.00R |
| GRASIM results (estimate) (results) | 2026-11-13 09:15 IST | GRASIM | 0 | 0 | — |
| EIA weekly natural gas storage report (eia_natgas) | 2026-11-13 21:00 IST | NATURALGAS | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | 2026-11-18 21:00 IST | CRUDEOIL | 2 | 2 | -1.00R |
| EIA weekly natural gas storage report (eia_natgas) | 2026-11-19 21:00 IST | NATURALGAS | 2 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | 2026-11-25 21:00 IST | CRUDEOIL | 3 | 2 | -1.00R |
| EIA weekly natural gas storage report (eia_natgas) | 2026-11-25 22:30 IST | NATURALGAS | 1 | 1 | -1.00R |
| OPEC+ 42nd ONOMM + 69th JMMC (opec) | 2026-11-29 16:30 IST | CRUDEOIL | 5 | 1 | -1.00R |
| NDRINVIT board meeting: Other business matters (board_meeting) | 2026-11-30 09:15 IST (upcoming) | NDRINVIT | 0 | 0 | — |
| LEEL board meeting: Other business matters (board_meeting) | 2026-11-30 09:15 IST (upcoming) | LEEL | 0 | 0 | — |
| POWERGRID board meeting: Fund Raising (board_meeting) | 2026-11-30 09:15 IST (upcoming) | POWERGRID | 0 | 0 | — |
| UNITEDPOLY board meeting: Fund Raising (board_meeting) | 2026-11-30 09:15 IST (upcoming) | UNITEDPOLY | 0 | 0 | — |
| SADHNANIQ board meeting: Other business matters (board_meeting) | 2026-11-30 09:15 IST (upcoming) | SADHNANIQ | 0 | 0 | — |
| COMSYN board meeting: Other business matters (board_meeting) | 2026-12-01 09:15 IST (upcoming) | COMSYN | 0 | 0 | — |
| POONAWALLA board meeting: Fund Raising (board_meeting) | 2026-12-01 09:15 IST (upcoming) | POONAWALLA | 0 | 0 | — |
| MANCREDIT board meeting: Fund Raising (board_meeting) | 2026-12-01 09:15 IST (upcoming) | MANCREDIT | 0 | 0 | — |
| DOLLEX board meeting: Fund Raising/Other business matters (board_meeting) | 2026-12-01 09:15 IST (upcoming) | DOLLEX | 0 | 0 | — |
| RUBFILA board meeting: Other business matters (board_meeting) | 2026-12-01 09:15 IST (upcoming) | RUBFILA | 0 | 0 | — |
| SHUKRAMED board meeting: Fund Raising (board_meeting) | 2026-12-02 09:15 IST (upcoming) | SHUKRAMED | 0 | 0 | — |
| SUKHJITS board meeting: Buyback (board_meeting) | 2026-12-02 09:15 IST (upcoming) | SUKHJITS | 0 | 0 | — |
| DAVANGERE board meeting: Other business matters (board_meeting) | 2026-12-02 09:15 IST (upcoming) | DAVANGERE | 0 | 0 | — |
| SUPRIYA board meeting: Buyback (board_meeting) | 2026-12-02 09:15 IST (upcoming) | SUPRIYA | 0 | 0 | — |
| PATELENG board meeting: Fund Raising (board_meeting) | 2026-12-02 09:15 IST (upcoming) | PATELENG | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | 2026-12-02 21:00 IST (upcoming) | CRUDEOIL | 0 | 0 | — |
| ATALREAL board meeting: Fund Raising/Other business matters (board_meeting) | 2026-12-03 09:15 IST (upcoming) | ATALREAL | 0 | 0 | — |
| JKSHAH financial results: Financial Results (results) | 2026-12-03 09:15 IST (upcoming) | JKSHAH | 0 | 0 | — |
| EIA weekly natural gas storage report (eia_natgas) | 2026-12-03 21:00 IST (upcoming) | NATURALGAS | 0 | 0 | — |
| RBI monetary policy decision (rbi_mpc) | 2026-12-04 10:00 IST (upcoming) | 7 underlyings | 0 | 0 | — |
| RNBDENIMS financial results: Financial Results (results) | 2026-12-05 09:15 IST (upcoming) | RNBDENIMS | 0 | 0 | — |
| STEAMHOUSE board meeting: Other business matters (board_meeting) | 2026-12-05 09:15 IST (upcoming) | STEAMHOUSE | 0 | 0 | — |
| LATTEYS financial results: Financial Results (results) | 2026-12-05 09:15 IST (upcoming) | LATTEYS | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | 2026-12-09 21:00 IST (upcoming) | CRUDEOIL | 0 | 0 | — |

## Candle coverage (15m bars built from candles_1m, session only)

| Underlying | 15m bars | From | To |
|---|---|---|---|
| APOLLOHOSP | 11 | 2026-10-12 | 2026-11-20 |
| BANKNIFTY | 808 | 2026-10-12 | 2026-11-27 |
| BHARTIARTL | 9 | 2026-11-06 | 2026-11-06 |
| CRUDEOIL | 1871 | 2026-10-05 | 2026-11-27 |
| GOLD | 1009 | 2026-11-04 | 2026-11-27 |
| IDEA | 792 | 2026-10-12 | 2026-11-27 |
| LAURUSLABS | 60 | 2026-11-09 | 2026-11-12 |
| LTM | 7 | 2026-11-20 | 2026-11-20 |
| MCX | 33 | 2026-11-06 | 2026-11-08 |
| NATURALGAS | 224 | 2026-11-18 | 2026-11-27 |
| NESTLEIND | 87 | 2026-10-15 | 2026-10-21 |
| NIFTY | 881 | 2026-10-07 | 2026-11-27 |
| PAYTM | 72 | 2026-11-12 | 2026-11-20 |
| PNB | 5 | 2026-11-17 | 2026-11-19 |
| POONAWALLA | 790 | 2026-10-12 | 2026-11-27 |
| SENSEX | 806 | 2026-10-12 | 2026-11-27 |
| SILVER | 1009 | 2026-11-04 | 2026-11-27 |
| SUZLON | 75 | 2026-10-12 | 2026-11-05 |
| TCS | 25 | 2026-10-19 | 2026-10-19 |
| TITAN | 3 | 2026-11-06 | 2026-11-06 |
| UNOMINDA | 25 | 2026-11-05 | 2026-11-05 |
## Reading (written by hand after the run, 2026-11-29)

- **No group shows that skipping helped.** Every inside − outside interval spans 0; the only group whose clustered interval excludes 0 (Signal TAKE, ₹95 … ₹1,011) has 2 inside trades and is labelled too few — ignore it.
- **Sample is small and clustered.** The stored calendar starts 2026-10-08, so the period is ~7 weeks: 10 distinct macro/commodity windows plus ~25 results "estimate" dates (estimated, not confirmed dates). The app-decision groups have 2–44 closed inside entries on 2–16 days. Means are dominated by a few big trades (paper medians are near ₹0 while means are ₹+800 … ₹+1,600) — read the medians and the day-clustered intervals, not the means.
- **Mechanical baseline:** inside 41 entries, mean +0.25R (CI −0.54 … +1.04), win 27 %; outside 181, mean +0.39R (CI +0.07 … +0.71), win 36 %. Pointing the "worse inside" way, but the difference interval (−0.99R … +0.82R) is wide; no evidence either way. Costs not included.
- **Desk OPEN:** 5 OPEN decisions since the desk went live (27 Nov), all refused — no outcome to measure yet.
- **What would change this:** the shadow recorder (`event_risk_shadow`) collects every desk OPEN / signal entry with its realised P&L from now on; re-run this script after the RBI MPC (4 Dec), FOMC (9 Dec), US CPI (10 Dec) and India CPI (14 Dec) windows. Before the rule may act it needs ≥ 20 closed entries per side on ≥ 5 in-window days AND a clustered interval below 0, in both this backtest and the shadow record.
- **Verdict:** keep the event-risk rule in shadow. The backtest gives no support for skipping entries the trading day before high-impact events.
