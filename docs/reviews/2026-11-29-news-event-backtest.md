# News event-risk backtest — "skip new entries 1 trading day before a high-impact event"

**Headline:** No evidence either way (n small). In every pooled energy cut, the inside-window mean was at or above the outside mean. But the CRUDEOIL/NATURALGAS baseline took a full 1R stop-out on 22 of 24 sessions, so that sign rests on two trades. In EIA-only windows the baseline was stopped out 8 times out of 8 (−1.00R, against −0.44R outside; clustered CI −1.86R … 0.00R, too few to say). No group's inside net mean is below 0 with its whole 95% CI. 55% of crude sessions since coverage (12 of 22) touch a window, so the rule would block crude on most days. The rule stays in shadow.

Generated 2026-11-29 22:43 IST from prod (read-only SELECTs). Export period: 2026-09-01 → 2026-11-29 22:43 IST; each underlying is compared only from the date the stored calendar covers it (below). Script: `apps/api/scripts/news-event-backtest.ts` (how to run: `docs/reviews/news-event-backtest-README.md`). The rule is **shadow only** — this report decides nothing.

## Rule tested

An entry is *inside* when it falls from IST 00:00 of the last trading day before a high-impact `market_events` row up to the event start (all-day events: through the end of the event day), for the underlyings that event moves (US macro → Indian indices + MCX bullion/energy; India macro → Indian indices; EIA/OPEC → their commodity; company events → that stock). Entries on underlyings no event moves are excluded; so are entries before the calendar covers the underlying.

## Calendar coverage

Coverage start per underlying = the latest, over every event family that moves it, of the window start of that family's first stored row.

| Family | First stored row | Past rows in period | Upcoming rows |
|---|---|---|---|
| company | 2026-10-08 09:15 IST | 21 | 21 |
| eia_natgas | 2026-10-22 20:00 IST | 6 | 1 |
| eia_petroleum | 2026-10-21 20:00 IST | 6 | 2 |
| macro | 2026-10-28 23:30 IST | 4 | 1 |
| opec | 2026-11-01 16:30 IST | 2 | 0 |

## Holiday calendar gaps

| Year | NSE holiday list | MCX holiday list |
|---|---|---|
| 2026 | yes | **empty** (weekends + NSE-listed MCX closures only) |
| 2027 | **missing** (weekends only) | **empty** (weekends + NSE-listed MCX closures only) |

## Results (gross P&L as stored; baseline in R)

| Group | Window | n | Mean | 95% CI | Win rate (95% CI) | Median | Total | Clusters |
|---|---|---|---|---|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) | inside | 2 | ₹-7 | ₹-1,569 … ₹1,554 | 50% (9%–91%) | ₹-7 | ₹-14 | 2 |
| Signal TAKE (live orders, trade_trackers P&L) | outside | 5 | ₹-566 | ₹-1,261 … ₹129 | 20% (4%–62%) | ₹-602 | ₹-2,831 | 5 |
| Signal PAPER (unfunded TAKE, paper ledger) | inside | 42 | ₹905 | ₹-283 … ₹2,093 | 52% (38%–67%) | ₹60 | ₹38,027 | 15 |
| Signal PAPER (unfunded TAKE, paper ledger) | outside | 124 | ₹1,659 | ₹-766 … ₹4,085 | 46% (37%–55%) | ₹-16 | ₹2,05,761 | 22 |
| Desk OPEN (supreme manager) | inside | 0 | — | — | — (—–—) | — | ₹0 | 0 |
| Desk OPEN (supreme manager) | outside | 0 | — | — | — (—–—) | — | ₹0 | 0 |
| Other paper trades (engine, re-entry, scanner, …) | inside | 19 | ₹283 | ₹-887 … ₹1,453 | 42% (23%–64%) | ₹-108 | ₹5,377 | 3 |
| Other paper trades (engine, re-entry, scanner, …) | outside | 37 | ₹1,212 | ₹-764 … ₹3,188 | 54% (38%–69%) | ₹208 | ₹44,855 | 10 |
| Baseline NSE (frozen params) | inside | 20 | 0.23R | -0.53R … 0.98R | 40% (22%–61%) | -1.00R | 4.54R | 5 |
| Baseline NSE (frozen params) | outside | 105 | 0.31R | -0.07R … 0.70R | 39% (30%–49%) | -1.00R | 32.67R | 30 |
| Baseline MCX (frozen params) | inside | 17 | 0.60R | -1.24R … 2.45R | 18% (6%–41%) | -1.00R | 10.24R | 9 |
| Baseline MCX (frozen params) | outside | 43 | 0.36R | -0.47R … 1.18R | 26% (15%–40%) | -1.00R | 15.33R | 17 |
| Baseline NSE (original params: ATR14, no session minimum) | inside | 22 | 0.20R | -0.48R … 0.88R | 41% (23%–61%) | -1.00R | 4.38R | 7 |
| Baseline NSE (original params: ATR14, no session minimum) | outside | 121 | 0.23R | -0.09R … 0.55R | 39% (31%–48%) | -1.00R | 27.73R | 32 |
| Baseline MCX (original params: ATR14, no session minimum) | inside | 18 | 1.80R | -1.80R … 5.40R | 17% (6%–39%) | -1.00R | 32.43R | 9 |
| Baseline MCX (original params: ATR14, no session minimum) | outside | 43 | 0.72R | -1.19R … 2.64R | 26% (15%–40%) | -1.00R | 31.17R | 17 |

Clusters: inside = distinct event windows, outside = distinct IST days. The bootstrap resamples whole clusters.

| Group | Entries inside / outside | No closed outcome | Excluded: unaffected / before coverage | Inside − outside, Welch 95% CI | Clustered bootstrap 95% CI | Verdict |
|---|---|---|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) | 3 / 5 | 1 | 1 / 0 | ₹-215 … ₹1,333 | ₹95 … ₹1,011 | too few to say (2 inside in 2 windows / 5 outside; need ≥ 20 per side and ≥ 5 windows) |
| Signal PAPER (unfunded TAKE, paper ledger) | 43 / 125 | 2 | 67 / 4 | ₹-3,440 … ₹1,932 | ₹-3,330 … ₹1,745 | no detectable difference (CI spans 0) |
| Desk OPEN (supreme manager) | 3 / 2 | 5 | 0 / 0 | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Other paper trades (engine, re-entry, scanner, …) | 19 / 37 | 0 | 65 / 5 | ₹-3,178 … ₹1,320 | ₹-3,823 … ₹1,421 | too few to say (19 inside in 3 windows / 37 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (frozen params) | 20 / 105 | 0 | 0 / 27 | -0.91R … 0.74R | -1.03R … 0.78R | no detectable difference (CI spans 0) |
| Baseline MCX (frozen params) | 17 / 43 | 0 | 0 / 12 | -1.75R … 2.24R | -2.30R … 2.20R | too few to say (17 inside in 9 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (original params: ATR14, no session minimum) | 22 / 121 | 0 | 0 / 33 | -0.78R … 0.72R | -0.84R … 0.72R | no detectable difference (CI spans 0) |
| Baseline MCX (original params: ATR14, no session minimum) | 18 / 43 | 0 | 0 / 13 | -2.91R … 5.07R | -2.90R … 3.88R | too few to say (18 inside in 9 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |

## Net of costs (app decisions)

Charges from the app's own model, `trade-sentinel/charges.estimateCharges` (Angel One / NSE 2026-08 rates; segment from the tradingsymbol — options flat ₹20/leg brokerage, STT 0.1 % on the sell leg, NSE exchange rates also used for BSE/MCX; MCX turnover scaled by `contractValueFactor`). The question: is the inside mean NET of costs below 0 with its whole 95 % CI?

| Group | Window | n | Mean | 95% CI | Win rate (95% CI) | Median | Total | Clusters |
|---|---|---|---|---|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) | inside (net) | 2 | ₹-90 | ₹-1,885 … ₹1,705 | 50% (9%–91%) | ₹-90 | ₹-180 | 2 |
| Signal TAKE (live orders, trade_trackers P&L) | outside (net) | 5 | ₹-633 | ₹-1,336 … ₹70 | 0% (0%–43%) | ₹-671 | ₹-3,164 | 5 |
| Signal PAPER (unfunded TAKE, paper ledger) | inside (net) | 42 | ₹807 | ₹-375 … ₹1,989 | 48% (33%–62%) | ₹-16 | ₹33,893 | 15 |
| Signal PAPER (unfunded TAKE, paper ledger) | outside (net) | 124 | ₹1,540 | ₹-878 … ₹3,958 | 40% (32%–49%) | ₹-135 | ₹1,90,997 | 22 |
| Desk OPEN (supreme manager) | inside (net) | 0 | — | — | — (—–—) | — | ₹0 | 0 |
| Desk OPEN (supreme manager) | outside (net) | 0 | — | — | — (—–—) | — | ₹0 | 0 |
| Other paper trades (engine, re-entry, scanner, …) | inside (net) | 19 | ₹169 | ₹-1,000 … ₹1,337 | 42% (23%–64%) | ₹-425 | ₹3,202 | 3 |
| Other paper trades (engine, re-entry, scanner, …) | outside (net) | 37 | ₹981 | ₹-980 … ₹2,942 | 54% (38%–69%) | ₹139 | ₹36,302 | 10 |

| Group | Inside net mean < 0 (whole CI)? | Net inside − outside, clustered CI | Closed but no cost data |
|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) | no | ₹57 … ₹1,018 | 0 |
| Signal PAPER (unfunded TAKE, paper ledger) | no | ₹-3,287 … ₹1,737 | 0 |
| Desk OPEN (supreme manager) | no | — | 0 |
| Other paper trades (engine, re-entry, scanner, …) | no | ₹-3,599 … ₹1,520 | 0 |

## By underlying (stratified)

Per-underlying inside − outside difference; the stratified estimate weights each underlying by its inside n (bootstrap resamples clusters within each underlying).

| Group | Stratified inside − outside | 95% CI | Per underlying (u: n in / n out, diff) |
|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) | ₹730 | ₹-26 … ₹1,252 | CRUDEOIL: 2/3, ₹730 |
| Signal PAPER (unfunded TAKE, paper ledger) | ₹102 | ₹-975 … ₹924 | ABCAPITAL: 1/1, ₹-6,787; BANKNIFTY: 7/12, ₹-2,052; CRUDEOIL: 10/16, ₹-276; GOLD: 1/27, ₹-5,678; LAURUSLABS: 1/2, ₹14,179; MCX: 2/3, ₹10,035; NATURALGAS: 3/0, —; NIFTY: 5/18, ₹1,658; NYKAA: 1/1, ₹468; SENSEX: 10/22, ₹153; SILVER: 1/2, ₹-10,977 |
| Desk OPEN (supreme manager) | — | — | — |
| Other paper trades (engine, re-entry, scanner, …) | ₹352 | ₹-757 … ₹1,838 | BANKNIFTY: 4/6, ₹2,183; CRUDEOIL: 5/9, ₹864; NIFTY: 2/8, ₹-1,581; SENSEX: 6/0, —; SILVER: 2/2, ₹-2,660 |
| Baseline NSE (frozen params) | -0.20R | -1.17R … 0.84R | BANKNIFTY: 6/16, -0.24R; IDEA: 2/27, -0.75R; NIFTY: 6/16, -0.19R; SENSEX: 6/16, 0.01R |
| Baseline MCX (frozen params) | 0.73R | -0.68R … 1.96R | CRUDEOIL: 12/9, 0.06R; GOLD: 2/16, 2.68R; NATURALGAS: 1/2, 0.00R; SILVER: 2/16, 3.18R |
| Baseline NSE (original params: ATR14, no session minimum) | 0.03R | -0.86R … 0.97R | BANKNIFTY: 6/16, -0.07R; IDEA: 2/29, -0.62R; NESTLEIND: 1/3, 1.78R; NIFTY: 6/16, -0.02R; SENSEX: 6/16, 0.11R; UNOMINDA: 1/0, — |
| Baseline MCX (original params: ATR14, no session minimum) | 1.85R | -0.34R … 4.84R | CRUDEOIL: 12/9, 1.49R; GOLD: 2/16, 4.32R; NATURALGAS: 2/2, 4.23R; SILVER: 2/16, -0.82R |

## Energy: CRUDEOIL / NATURALGAS (EIA, OPEC and US macro windows)

| Group | Inside n | Inside mean | Outside n | Outside mean | Inside − outside, Welch 95% CI | Clustered bootstrap 95% CI | Verdict |
|---|---|---|---|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) | 2 (2 win.) | ₹-7 | 3 | ₹-737 | ₹-987 … ₹2,446 | ₹-26 … ₹1,252 | too few to say (2 inside in 2 windows / 3 outside; need ≥ 20 per side and ≥ 5 windows) |
| Signal PAPER (unfunded TAKE, paper ledger) | 13 (8 win.) | ₹-123 | 16 | ₹-151 | ₹-1,230 … ₹1,286 | ₹-981 … ₹1,314 | too few to say (13 inside in 8 windows / 16 outside; need ≥ 20 per side and ≥ 5 windows) |
| Desk OPEN (supreme manager) | 0 (0 win.) | — | 0 | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Other paper trades (engine, re-entry, scanner, …) | 5 (2 win.) | ₹515 | 9 | ₹-349 | ₹-1,081 … ₹2,809 | ₹-25 … ₹3,283 | too few to say (5 inside in 2 windows / 9 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (frozen params) | 0 (0 win.) | — | 0 | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (frozen params) | 13 (9 win.) | -0.31R | 11 | -0.44R | -1.74R … 1.99R | -1.69R … 1.69R | too few to say (13 inside in 9 windows / 11 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (original params: ATR14, no session minimum) | 0 (0 win.) | — | 0 | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (original params: ATR14, no session minimum) | 14 (9 win.) | 1.50R | 11 | -0.41R | -2.46R … 6.27R | -0.98R … 5.50R | too few to say (14 inside in 9 windows / 11 outside; need ≥ 20 per side and ≥ 5 windows) |

### EIA-only windows

Inside = entries in an EIA petroleum / natural gas window only (OPEC and US-macro windows dropped); outside = every energy entry outside any window. "≤ −1" counts results at or below −1 (for R rows: a full stop-out).

| Group | Inside n (≤ −1) | Inside mean | Outside n (≤ −1) | Outside mean | Inside − outside, Welch 95% CI | Clustered bootstrap 95% CI | Verdict |
|---|---|---|---|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) | 2 (1) | ₹-7 | 3 (2) | ₹-737 | ₹-987 … ₹2,446 | ₹-26 … ₹1,252 | too few to say (2 inside in 2 windows / 3 outside; need ≥ 20 per side and ≥ 5 windows) |
| Signal PAPER (unfunded TAKE, paper ledger) | 10 (2) | ₹151 | 16 (7) | ₹-151 | ₹-1,170 … ₹1,773 | ₹-830 … ₹1,515 | too few to say (10 inside in 6 windows / 16 outside; need ≥ 20 per side and ≥ 5 windows) |
| Desk OPEN (supreme manager) | 0 (0) | — | 0 (0) | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Other paper trades (engine, re-entry, scanner, …) | 1 (0) | ₹1,863 | 9 (4) | ₹-349 | — | — | too few to say (1 inside in 1 windows / 9 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (frozen params) | 0 (0) | — | 0 (0) | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (frozen params) | 8 (8) | -1.00R | 11 (10) | -0.44R | -1.82R … 0.69R | -1.86R … 0.00R | too few to say (8 inside in 5 windows / 11 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (original params: ATR14, no session minimum) | 0 (0) | — | 0 (0) | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (original params: ATR14, no session minimum) | 9 (8) | -0.06R | 11 (9) | -0.41R | -1.96R … 2.66R | -1.42R … 2.33R | too few to say (9 inside in 5 windows / 11 outside; need ≥ 20 per side and ≥ 5 windows) |

Full-stop losses in the energy cut (all windows): Baseline NSE (frozen params): inside 0/0, outside 0/0; Baseline MCX (frozen params): inside 12/13, outside 10/11; Baseline NSE (original params: ATR14, no session minimum): inside 0/0, outside 0/0; Baseline MCX (original params: ATR14, no session minimum): inside 12/14, outside 9/11.

## Exposure: held through the event vs exited before it

Inside entries split by whether the position was still open at the event time (exit ≥ the window end); each half against all outside entries. The window definition is unchanged.

| Group | Inside n | Inside mean | Outside n | Outside mean | Inside − outside, Welch 95% CI | Clustered bootstrap 95% CI | Verdict |
|---|---|---|---|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) — held through the event | 0 (0 win.) | — | 5 | ₹-566 | — | — | too few to say (0 inside in 0 windows / 5 outside; need ≥ 20 per side and ≥ 5 windows) |
| Signal TAKE (live orders, trade_trackers P&L) — exited before the event | 2 (2 win.) | ₹-7 | 5 | ₹-566 | ₹-215 … ₹1,333 | ₹95 … ₹1,011 | too few to say (2 inside in 2 windows / 5 outside; need ≥ 20 per side and ≥ 5 windows) |
| Signal PAPER (unfunded TAKE, paper ledger) — held through the event | 0 (0 win.) | — | 124 | ₹1,659 | — | — | too few to say (0 inside in 0 windows / 124 outside; need ≥ 20 per side and ≥ 5 windows) |
| Signal PAPER (unfunded TAKE, paper ledger) — exited before the event | 42 (15 win.) | ₹905 | 124 | ₹1,659 | ₹-3,440 … ₹1,932 | ₹-3,330 … ₹1,745 | no detectable difference (CI spans 0) |
| Desk OPEN (supreme manager) — held through the event | 0 (0 win.) | — | 0 | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Desk OPEN (supreme manager) — exited before the event | 0 (0 win.) | — | 0 | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Other paper trades (engine, re-entry, scanner, …) — held through the event | 0 (0 win.) | — | 37 | ₹1,212 | — | — | too few to say (0 inside in 0 windows / 37 outside; need ≥ 20 per side and ≥ 5 windows) |
| Other paper trades (engine, re-entry, scanner, …) — exited before the event | 19 (3 win.) | ₹283 | 37 | ₹1,212 | ₹-3,178 … ₹1,320 | ₹-3,823 … ₹1,421 | too few to say (19 inside in 3 windows / 37 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (frozen params) — held through the event | 0 (0 win.) | — | 105 | 0.31R | — | — | too few to say (0 inside in 0 windows / 105 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (frozen params) — exited before the event | 20 (5 win.) | 0.23R | 105 | 0.31R | -0.91R … 0.74R | -1.03R … 0.78R | no detectable difference (CI spans 0) |
| Baseline MCX (frozen params) — held through the event | 3 (1 win.) | 5.08R | 43 | 0.36R | -8.48R … 17.92R | — | too few to say (3 inside in 1 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (frozen params) — exited before the event | 14 (9 win.) | -0.36R | 43 | 0.36R | -2.30R … 0.88R | -2.39R … 0.74R | too few to say (14 inside in 9 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (original params: ATR14, no session minimum) — held through the event | 0 (0 win.) | — | 121 | 0.23R | — | — | too few to say (0 inside in 0 windows / 121 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (original params: ATR14, no session minimum) — exited before the event | 22 (7 win.) | 0.20R | 121 | 0.23R | -0.78R … 0.72R | -0.84R … 0.72R | no detectable difference (CI spans 0) |
| Baseline MCX (original params: ATR14, no session minimum) — held through the event | 2 (1 win.) | 6.73R | 43 | 0.72R | -93.00R … 105.02R | — | too few to say (2 inside in 1 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (original params: ATR14, no session minimum) — exited before the event | 16 (9 win.) | 1.19R | 43 | 0.72R | -3.61R … 4.53R | -2.93R … 3.12R | too few to say (16 inside in 9 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |

Inside closed entries with no exit time: Signal TAKE 0, Signal PAPER 0, Desk OPEN 0, Other paper trades 0, Baseline NSE 0, Baseline MCX 0, Baseline NSE 0, Baseline MCX 0.

## Event timing: NSE hours vs evening / overnight vs all-day

NSE hours = a timed event starting 09:15–15:30 IST; evening / overnight = any other timed event (US data, EIA, FOMC, India CPI at 16:00); all-day = company rows with no time (results estimates, board meetings).

| Group | Inside n | Inside mean | Outside n | Outside mean | Inside − outside, Welch 95% CI | Clustered bootstrap 95% CI | Verdict |
|---|---|---|---|---|---|---|---|
| Signal TAKE (live orders, trade_trackers P&L) — NSE hours | 0 (0 win.) | — | 5 | ₹-566 | — | — | too few to say (0 inside in 0 windows / 5 outside; need ≥ 20 per side and ≥ 5 windows) |
| Signal TAKE (live orders, trade_trackers P&L) — evening / overnight | 2 (2 win.) | ₹-7 | 5 | ₹-566 | ₹-215 … ₹1,333 | ₹95 … ₹1,011 | too few to say (2 inside in 2 windows / 5 outside; need ≥ 20 per side and ≥ 5 windows) |
| Signal TAKE (live orders, trade_trackers P&L) — all-day | 0 (0 win.) | — | 5 | ₹-566 | — | — | too few to say (0 inside in 0 windows / 5 outside; need ≥ 20 per side and ≥ 5 windows) |
| Signal PAPER (unfunded TAKE, paper ledger) — NSE hours | 0 (0 win.) | — | 124 | ₹1,659 | — | — | too few to say (0 inside in 0 windows / 124 outside; need ≥ 20 per side and ≥ 5 windows) |
| Signal PAPER (unfunded TAKE, paper ledger) — evening / overnight | 37 (11 win.) | ₹26 | 124 | ₹1,659 | ₹-4,137 … ₹870 | ₹-4,076 … ₹114 | no detectable difference (CI spans 0) |
| Signal PAPER (unfunded TAKE, paper ledger) — all-day | 5 (4 win.) | ₹7,414 | 124 | ₹1,659 | ₹-3,393 … ₹14,903 | ₹-2,034 … ₹11,674 | too few to say (5 inside in 4 windows / 124 outside; need ≥ 20 per side and ≥ 5 windows) |
| Desk OPEN (supreme manager) — NSE hours | 0 (0 win.) | — | 0 | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Desk OPEN (supreme manager) — evening / overnight | 0 (0 win.) | — | 0 | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Desk OPEN (supreme manager) — all-day | 0 (0 win.) | — | 0 | — | — | — | too few to say (0 inside in 0 windows / 0 outside; need ≥ 20 per side and ≥ 5 windows) |
| Other paper trades (engine, re-entry, scanner, …) — NSE hours | 0 (0 win.) | — | 37 | ₹1,212 | — | — | too few to say (0 inside in 0 windows / 37 outside; need ≥ 20 per side and ≥ 5 windows) |
| Other paper trades (engine, re-entry, scanner, …) — evening / overnight | 19 (3 win.) | ₹283 | 37 | ₹1,212 | ₹-3,178 … ₹1,320 | ₹-3,823 … ₹1,421 | too few to say (19 inside in 3 windows / 37 outside; need ≥ 20 per side and ≥ 5 windows) |
| Other paper trades (engine, re-entry, scanner, …) — all-day | 0 (0 win.) | — | 37 | ₹1,212 | — | — | too few to say (0 inside in 0 windows / 37 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (frozen params) — NSE hours | 0 (0 win.) | — | 105 | 0.31R | — | — | too few to say (0 inside in 0 windows / 105 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (frozen params) — evening / overnight | 18 (4 win.) | 0.27R | 105 | 0.31R | -0.93R … 0.86R | -1.01R … 0.96R | too few to say (18 inside in 4 windows / 105 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (frozen params) — all-day | 2 (1 win.) | -0.20R | 105 | 0.31R | -10.94R … 9.92R | — | too few to say (2 inside in 1 windows / 105 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (frozen params) — NSE hours | 0 (0 win.) | — | 43 | 0.36R | — | — | too few to say (0 inside in 0 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (frozen params) — evening / overnight | 17 (9 win.) | 0.60R | 43 | 0.36R | -1.75R … 2.24R | -2.30R … 2.20R | too few to say (17 inside in 9 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (frozen params) — all-day | 0 (0 win.) | — | 43 | 0.36R | — | — | too few to say (0 inside in 0 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (original params: ATR14, no session minimum) — NSE hours | 0 (0 win.) | — | 121 | 0.23R | — | — | too few to say (0 inside in 0 windows / 121 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (original params: ATR14, no session minimum) — evening / overnight | 18 (4 win.) | 0.28R | 121 | 0.23R | -0.83R … 0.92R | -0.86R … 0.86R | too few to say (18 inside in 4 windows / 121 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline NSE (original params: ATR14, no session minimum) — all-day | 4 (3 win.) | -0.15R | 121 | 0.23R | -2.03R … 1.27R | -1.25R … 0.51R | too few to say (4 inside in 3 windows / 121 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (original params: ATR14, no session minimum) — NSE hours | 0 (0 win.) | — | 43 | 0.72R | — | — | too few to say (0 inside in 0 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (original params: ATR14, no session minimum) — evening / overnight | 18 (9 win.) | 1.80R | 43 | 0.72R | -2.91R … 5.07R | -2.90R … 3.88R | too few to say (18 inside in 9 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |
| Baseline MCX (original params: ATR14, no session minimum) — all-day | 0 (0 win.) | — | 43 | 0.72R | — | — | too few to say (0 inside in 0 windows / 43 outside; need ≥ 20 per side and ≥ 5 windows) |

## Mechanical baseline

Frozen parameters: breakout = first 15m close beyond the prior 4 bars of the session (none in the last 2), stop 1 × ATR (mean 15m true range of the prior 56 bars), else exit at the session's last bar; one entry per underlying per session; sessions with < 20 bars skipped; R units, no costs. **The ATR window (14 → 56) and the minimum session length (0 → 20 bars) were changed after seeing this data** (a 14-bar ATR gave 25–30R outliers on thin MCX evening-only sessions on NSE holidays); the original-parameter rows are reported as a sensitivity check. NSE and MCX are reported separately — R is not comparable across them.

## Events

| Event | Family | Starts | Affects | App entries inside | Baseline entries inside | Baseline mean R inside |
|---|---|---|---|---|---|---|
| TCS results (estimate) (results) | company | 2026-10-08 09:15 IST | TCS | 0 | 0 | — |
| NESTLEIND results (estimate) (results) | company | 2026-10-15 09:15 IST | NESTLEIND | 0 | 0 | — |
| LTM results (estimate) (results) | company | 2026-10-16 09:15 IST | LTM | 0 | 0 | — |
| PNB results (estimate) (results) | company | 2026-10-16 09:15 IST | PNB | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | eia_petroleum | 2026-10-21 20:00 IST | CRUDEOIL | 0 | 0 | — |
| HAVELLS results (estimate) (results) | company | 2026-10-22 09:15 IST | HAVELLS | 0 | 0 | — |
| EIA weekly natural gas storage report (eia_natgas) | eia_natgas | 2026-10-22 20:00 IST | NATURALGAS | 0 | 0 | — |
| PAYTM results (estimate) (results) | company | 2026-10-26 09:15 IST | PAYTM | 0 | 0 | — |
| ADANIPORTS results (estimate) (results) | company | 2026-10-28 09:15 IST | ADANIPORTS | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | eia_petroleum | 2026-10-28 20:00 IST | CRUDEOIL | 0 | 0 | — |
| FOMC rate decision (fomc) | macro | 2026-10-28 23:30 IST | 11 underlyings | 3 | 6 | 0.09R |
| SUZLON results (estimate) (results) | company | 2026-10-29 09:15 IST | SUZLON | 0 | 0 | — |
| LAURUSLABS results (estimate) (results) | company | 2026-10-29 09:15 IST | LAURUSLABS | 1 | 0 | — |
| EIA weekly natural gas storage report (eia_natgas) | eia_natgas | 2026-10-29 20:00 IST | NATURALGAS | 0 | 0 | — |
| NAVINFLUOR results (estimate) (results) | company | 2026-10-30 09:15 IST | NAVINFLUOR | 0 | 0 | — |
| ABCAPITAL results (estimate) (results) | company | 2026-10-30 09:15 IST | ABCAPITAL | 1 | 0 | — |
| OPEC+ seven-country monthly production meeting (opec) | opec | 2026-11-01 16:30 IST | CRUDEOIL | 2 | 1 | -1.00R |
| MARICO results (estimate) (results) | company | 2026-11-02 09:15 IST | MARICO | 0 | 0 | — |
| MCX results (estimate) (results) | company | 2026-11-03 09:15 IST | MCX | 2 | 0 | — |
| US midterm election results (us_election) | macro | 2026-11-04 05:30 IST | 11 underlyings | 7 | 4 | 1.07R |
| APOLLOHOSP results (estimate) (results) | company | 2026-11-04 09:15 IST | APOLLOHOSP | 0 | 0 | — |
| NYKAA results (estimate) (results) | company | 2026-11-04 09:15 IST | NYKAA | 1 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | eia_petroleum | 2026-11-04 21:00 IST | CRUDEOIL | 1 | 1 | -1.00R |
| TITAN results (estimate) (results) | company | 2026-11-05 09:15 IST | TITAN | 0 | 0 | — |
| UNOMINDA results (estimate) (results) | company | 2026-11-05 09:15 IST | UNOMINDA | 0 | 0 | — |
| BHARTIARTL results (estimate) (results) | company | 2026-11-05 09:15 IST | BHARTIARTL | 0 | 0 | — |
| EIA weekly natural gas storage report (eia_natgas) | eia_natgas | 2026-11-05 21:00 IST | NATURALGAS | 0 | 0 | — |
| HINDALCO results (estimate) (results) | company | 2026-11-06 09:15 IST | HINDALCO | 0 | 0 | — |
| US CPI release (us_cpi) | macro | 2026-11-10 19:00 IST | 11 underlyings | 8 | 9 | 2.03R |
| IDEA results (estimate) (results) | company | 2026-11-12 09:15 IST | IDEA | 0 | 2 | -0.20R |
| India CPI inflation release (india_cpi) | macro | 2026-11-12 16:00 IST | 7 underlyings | 25 | 6 | 0.36R |
| EIA weekly petroleum status report (eia_petroleum) | eia_petroleum | 2026-11-12 22:30 IST | CRUDEOIL | 4 | 2 | -1.00R |
| GRASIM results (estimate) (results) | company | 2026-11-13 09:15 IST | GRASIM | 0 | 0 | — |
| EIA weekly natural gas storage report (eia_natgas) | eia_natgas | 2026-11-13 21:00 IST | NATURALGAS | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | eia_petroleum | 2026-11-18 21:00 IST | CRUDEOIL | 2 | 2 | -1.00R |
| EIA weekly natural gas storage report (eia_natgas) | eia_natgas | 2026-11-19 21:00 IST | NATURALGAS | 2 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | eia_petroleum | 2026-11-25 21:00 IST | CRUDEOIL | 3 | 2 | -1.00R |
| EIA weekly natural gas storage report (eia_natgas) | eia_natgas | 2026-11-25 22:30 IST | NATURALGAS | 1 | 1 | -1.00R |
| OPEC+ 42nd ONOMM + 69th JMMC (opec) | opec | 2026-11-29 16:30 IST | CRUDEOIL | 5 | 1 | -1.00R |
| NDRINVIT board meeting: Other business matters (board_meeting) | company | 2026-11-30 09:15 IST (upcoming) | NDRINVIT | 0 | 0 | — |
| SADHNANIQ board meeting: Other business matters (board_meeting) | company | 2026-11-30 09:15 IST (upcoming) | SADHNANIQ | 0 | 0 | — |
| POWERGRID board meeting: Fund Raising (board_meeting) | company | 2026-11-30 09:15 IST (upcoming) | POWERGRID | 0 | 0 | — |
| UNITEDPOLY board meeting: Fund Raising (board_meeting) | company | 2026-11-30 09:15 IST (upcoming) | UNITEDPOLY | 0 | 0 | — |
| LEEL board meeting: Other business matters (board_meeting) | company | 2026-11-30 09:15 IST (upcoming) | LEEL | 0 | 0 | — |
| RUBFILA board meeting: Other business matters (board_meeting) | company | 2026-12-01 09:15 IST (upcoming) | RUBFILA | 0 | 0 | — |
| MANCREDIT board meeting: Fund Raising (board_meeting) | company | 2026-12-01 09:15 IST (upcoming) | MANCREDIT | 0 | 0 | — |
| DOLLEX board meeting: Fund Raising/Other business matters (board_meeting) | company | 2026-12-01 09:15 IST (upcoming) | DOLLEX | 0 | 0 | — |
| COMSYN board meeting: Other business matters (board_meeting) | company | 2026-12-01 09:15 IST (upcoming) | COMSYN | 0 | 0 | — |
| POONAWALLA board meeting: Fund Raising (board_meeting) | company | 2026-12-01 09:15 IST (upcoming) | POONAWALLA | 0 | 0 | — |
| SUPRIYA board meeting: Buyback (board_meeting) | company | 2026-12-02 09:15 IST (upcoming) | SUPRIYA | 0 | 0 | — |
| PATELENG board meeting: Fund Raising (board_meeting) | company | 2026-12-02 09:15 IST (upcoming) | PATELENG | 0 | 0 | — |
| DAVANGERE board meeting: Other business matters (board_meeting) | company | 2026-12-02 09:15 IST (upcoming) | DAVANGERE | 0 | 0 | — |
| SHUKRAMED board meeting: Fund Raising (board_meeting) | company | 2026-12-02 09:15 IST (upcoming) | SHUKRAMED | 0 | 0 | — |
| SUKHJITS board meeting: Buyback (board_meeting) | company | 2026-12-02 09:15 IST (upcoming) | SUKHJITS | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | eia_petroleum | 2026-12-02 21:00 IST (upcoming) | CRUDEOIL | 0 | 0 | — |
| JKSHAH financial results: Financial Results (results) | company | 2026-12-03 09:15 IST (upcoming) | JKSHAH | 0 | 0 | — |
| ATALREAL board meeting: Fund Raising/Other business matters (board_meeting) | company | 2026-12-03 09:15 IST (upcoming) | ATALREAL | 0 | 0 | — |
| EIA weekly natural gas storage report (eia_natgas) | eia_natgas | 2026-12-03 21:00 IST (upcoming) | NATURALGAS | 0 | 0 | — |
| IREDA board meeting: Fund Raising (board_meeting) | company | 2026-12-04 09:15 IST (upcoming) | IREDA | 0 | 0 | — |
| RBI monetary policy decision (rbi_mpc) | macro | 2026-12-04 10:00 IST (upcoming) | 7 underlyings | 0 | 0 | — |
| STEAMHOUSE board meeting: Other business matters (board_meeting) | company | 2026-12-05 09:15 IST (upcoming) | STEAMHOUSE | 0 | 0 | — |
| LATTEYS financial results: Financial Results (results) | company | 2026-12-05 09:15 IST (upcoming) | LATTEYS | 0 | 0 | — |
| RNBDENIMS financial results: Financial Results (results) | company | 2026-12-05 09:15 IST (upcoming) | RNBDENIMS | 0 | 0 | — |
| EIA weekly petroleum status report (eia_petroleum) | eia_petroleum | 2026-12-09 21:00 IST (upcoming) | CRUDEOIL | 0 | 0 | — |

## Candle coverage (15m bars built from candles_1m, session only)

"Sessions" counts sessions from the underlying's calendar coverage start; "Sessions touching a window" = those with at least one 15m bar inside an event-risk window — roughly how often the rule would block it.

| Underlying | 15m bars | From | To | Sessions | Sessions touching a window |
|---|---|---|---|---|---|
| APOLLOHOSP | 11 | 2026-10-12 | 2026-11-20 | 2 | 0 (0%) |
| BANKNIFTY | 808 | 2026-10-12 | 2026-11-27 | 23 | 6 (26%) |
| BHARTIARTL | 9 | 2026-11-06 | 2026-11-06 | 1 | 0 (0%) |
| CRUDEOIL | 1909 | 2026-10-05 | 2026-11-27 | 22 | 12 (55%) |
| GOLD | 1045 | 2026-11-04 | 2026-11-27 | 19 | 2 (11%) |
| IDEA | 792 | 2026-10-12 | 2026-11-27 | 33 | 2 (6%) |
| LAURUSLABS | 60 | 2026-11-09 | 2026-11-12 | 3 | 0 (0%) |
| LTM | 7 | 2026-11-20 | 2026-11-20 | 1 | 0 (0%) |
| MCX | 33 | 2026-11-06 | 2026-11-08 | 2 | 0 (0%) |
| NATURALGAS | 232 | 2026-11-18 | 2026-11-27 | 7 | 4 (57%) |
| NESTLEIND | 87 | 2026-10-15 | 2026-10-21 | 4 | 1 (25%) |
| NIFTY | 881 | 2026-10-07 | 2026-11-27 | 23 | 6 (26%) |
| PAYTM | 72 | 2026-11-12 | 2026-11-20 | 5 | 0 (0%) |
| PNB | 5 | 2026-11-17 | 2026-11-19 | 2 | 0 (0%) |
| POONAWALLA | 790 | 2026-10-12 | 2026-11-27 | 33 | 0 (0%) |
| SENSEX | 806 | 2026-10-12 | 2026-11-27 | 23 | 6 (26%) |
| SILVER | 1045 | 2026-11-04 | 2026-11-27 | 19 | 2 (11%) |
| SUZLON | 75 | 2026-10-12 | 2026-11-05 | 5 | 0 (0%) |
| TCS | 25 | 2026-10-19 | 2026-10-19 | 1 | 0 (0%) |
| TITAN | 3 | 2026-11-06 | 2026-11-06 | 1 | 0 (0%) |
| UNOMINDA | 25 | 2026-11-05 | 2026-11-05 | 1 | 1 (100%) |
## Reading (written by hand after the run, 2026-11-29; review round 2)

- **No evidence either way, because n is small.** No inside − outside interval for any group, underlying or cut excludes 0, except the ones built on 2–5 trades (the Signal TAKE rows), and those are labelled too few.
  - The sample is the stored calendar only. The period has 4 macro, 6 EIA petroleum, 6 EIA natural gas and 2 OPEC high-impact rows (18 timed windows), plus 21 company rows, mostly *estimated* results dates.
  - Macro coverage starts with the FOMC 28 Oct window (27 Oct 00:00 IST). Earlier entries are excluded, not counted as "outside".
- **Energy: the sign is fragile.** In the pooled energy cuts, the inside mean is at or above the outside mean in every group:

  | Group | Inside | Outside |
  |---|---|---|
  | Signal PAPER | ₹−123 (13) | ₹−151 (16) |
  | Other paper | ₹+515 (5) | ₹−349 (9) |
  | Baseline MCX | −0.31R (13) | −0.44R (11) |
  | Signal TAKE | ₹−7 (2) | ₹−737 (3) |

  But the MCX energy baseline lost a full 1R on 22 of 24 sessions (12 of 13 inside, 10 of 11 outside), so its sign rests on two trades.
- **EIA-only windows.** OPEC and US-macro windows are dropped here.
  - The baseline was stopped out 8 times out of 8: −1.00R, against −0.44R outside (10 of 11 stopped). Clustered CI −1.86R … 0.00R, in 5 windows. That is too few to say, but it leans toward skip.
  - App trades in EIA windows were not worse: Signal PAPER ₹+151 (10) vs ₹−151 outside.
- **How often the rule would bite.** Since coverage, 55% of CRUDEOIL sessions (12 of 22) and 57% of NATURALGAS sessions (4 of 7) touch an event-risk window. Acting on the rule would block crude on most trading days. Indices: 26%. GOLD and SILVER: 11%.
- **Net of costs (app fee model).** No group's inside mean is below 0 with its whole CI. Signal PAPER inside net is ₹+807 (CI ₹−375 … ₹+1,989); other paper is ₹+169 (CI ₹−1,000 … ₹+1,337).
- **Stratified by underlying.** The raw Signal PAPER gap (₹905 inside vs ₹1,659 outside) is mostly underlying mix: the weighted per-underlying difference is ₹+102 (CI ₹−975 … ₹+924). A few large trades dominate the means; the medians are ₹+60 inside and ₹−16 outside.
- **Exposure.** No app entry inside a window was still open at the event (0 of 63). The app results inside the window therefore describe the day before the event, not the event move.
- **Timing.** Every app entry inside a window was in an evening/overnight or all-day window. The RBI MPC on 4 Dec will be the first NSE-hours window. Signal PAPER inside evening/overnight windows: ₹+26 (37) vs ₹+1,659 outside, clustered CI ₹−4,076 … ₹+114, which is not significant.
- **Baseline per exchange (frozen parameters).**
  - NSE: +0.23R inside (20, 5 windows) vs +0.31R outside (105). No detectable difference.
  - MCX: +0.60R (17) vs +0.36R (43). Too few to say.
  - The ATR window and the session minimum were changed after seeing this data. Under the original parameters: NSE +0.20R vs +0.23R; MCX +1.80R vs +0.72R, with wide intervals.
- **Calendar gaps.** The MCX 2026 holiday list is empty, and 2027 has neither an NSE nor an MCX list. In those years, windows across a holiday use weekends only.
- **Next.** The shadow recorder (`event_risk_shadow`) now collects every desk OPEN and signal entry.
  - Re-run after the RBI MPC (4 Dec), FOMC (9 Dec), US CPI (10 Dec) and India CPI (14 Dec) windows, and after more EIA weeks. Watch the EIA-only baseline cut in particular.
  - The rule may act only when this backtest and the shadow record both show the inside mean below outside and the inside net mean below 0, with ≥ 20 closed entries per side in ≥ 5 windows. The owner should also weigh how often it would block crude.
