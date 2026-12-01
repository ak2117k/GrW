# Plan replay — November 2026 (M1 Task 18)

Generated 2026-12-01T11:30:47.860Z by `apps/api/scripts/plan-replay.ts` from a read-only prod export. Code rules only (no AI): RANGE and TREND_PULLBACK (`apps/api/src/modules/trade-plans/replay/plan-replay.ts`).

## Pass rule (stated before the run)

Per setup, November sessions 2026-11-02..2026-11-30, shipped rules (1 lot, CAP_INSIDE_NOISE applied): **trades ≥ 20 AND net Rs after charges > 0 AND net > 0 with the single best trade removed ⇒ PASS**; < 20 trades ⇒ INSUFFICIENT (NO-GO); else FAIL (NO-GO). One setting only — nothing was tuned on this data. The 2-lot / rule-off runs below are information.

## Data

| line | source | 15m bars | sessions replayed | thin buckets (<10 one-minute rows) | first | last |
|---|---|---|---|---|---|---|
| NIFTY (NSE) | candles_1m → rollToAnalysisBuckets | 592 | 20 | 10 | 2026-10-27 | 2026-12-01 |
| BANKNIFTY (NSE) | candles_1m → rollToAnalysisBuckets | 592 | 20 | 10 | 2026-10-27 | 2026-12-01 |
| SENSEX (BSE) | candles_1m → rollToAnalysisBuckets | 592 | 20 | 12 | 2026-10-27 | 2026-12-01 |
| CRUDEOIL (MCX) | candles_1m → rollToAnalysisBuckets | 1493 | 23 | 22 | 2026-10-27 | 2026-12-01 |
| GOLD (MCX) | candles_1m → rollToAnalysisBuckets | 1155 | 21 | 20 | 2026-11-04 | 2026-12-01 |
| LUPIN (NSE) | candles_1m → rollToAnalysisBuckets; broker 15m cache for 19 earlier sessions | 501 | 17 | 1 | 2026-10-27 | 2026-12-01 |
| MAZDOCK (NSE) | candles_1m → rollToAnalysisBuckets; broker 15m cache for 12 earlier sessions | 408 | 17 | 0 | 2026-11-03 | 2026-12-01 |
| NIFTY01DEC2625800CE | broker 15m cache | 26 | (cap check on 12-01 only) | — | 2026-11-30 | 2026-12-01 |

Broker 15m cache check, LUPIN: 18 of 41 overlapping buckets differ from candles_1m by > 0.05% in high, low or close (bars saved while still forming). Cache-built sessions are therefore lower quality; results are shown with and without them.
Broker 15m cache check, MAZDOCK: 11 of 120 overlapping buckets differ from candles_1m by > 0.05% in high, low or close (bars saved while still forming). Cache-built sessions are therefore lower quality; results are shown with and without them.

Sizing: 1 lot ATM option proxy, delta 0.5, premium proxy 0.5% of spot (charges only); Rs/point/lot: NIFTY 65 (NFO lot 65), BANKNIFTY 30 (NFO lot 30), SENSEX 20 (BFO lot 20), CRUDEOIL 100 (100 bbl, factor 1), GOLD 10 (as GOLDM: lotSize 100 x factor 0.1), LUPIN 425 (NFO lot 425), MAZDOCK 225 (NFO lot 225). Cap Rs 2000/order, re-entries 4/plan, stop after 3 losing, retest window 8 bars, no entry in the venue's last 30 min, square-off at the last analysis bar.

## Result by setup (November, shipped rules)

| | trades | win (net>0) | gross | charges | net | avg N15 |
|---|---|---|---|---|---|---|
| RANGE | 126 | 17% | −Rs 61,649 | Rs 7,191 | **−Rs 68,840** | -0.32 |
| TREND_PULLBACK | 36 | 22% | Rs 1,878 | Rs 2,096 | **−Rs 217** | -0.01 |
| ALL | 162 | 19% | −Rs 59,771 | Rs 9,286 | **−Rs 69,057** | -0.25 |
| RANGE, excl. broker-cache sessions | 100 | 15% | −Rs 61,628 | Rs 5,807 | **−Rs 67,435** | -0.37 |
| TREND_PULLBACK, excl. broker-cache sessions | 31 | 23% | Rs 3,085 | Rs 1,830 | **Rs 1,255** | 0.03 |

- **RANGE: FAIL — NO-GO (net −Rs 68,840, without best trade −Rs 73,408)** (excl. broker-cache sessions: FAIL — NO-GO (net −Rs 67,435, without best trade −Rs 72,004))
- **TREND_PULLBACK: FAIL — NO-GO (net −Rs 217, without best trade −Rs 7,902)** (excl. broker-cache sessions: FAIL — NO-GO (net Rs 1,255, without best trade −Rs 6,429))

### By line

| | trades | win (net>0) | gross | charges | net | avg N15 |
|---|---|---|---|---|---|---|
| NIFTY RANGE | 15 | 13% | −Rs 9,307 | Rs 921 | **−Rs 10,228** | -0.38 |
| NIFTY TREND_PULLBACK | 3 | 33% | Rs 3,552 | Rs 192 | **Rs 3,360** | 0.80 |
| BANKNIFTY RANGE | 12 | 33% | −Rs 2,580 | Rs 760 | **−Rs 3,340** | -0.04 |
| BANKNIFTY TREND_PULLBACK | 4 | 0% | −Rs 4,793 | Rs 245 | **−Rs 5,039** | -0.75 |
| SENSEX RANGE | 13 | 0% | −Rs 14,246 | Rs 789 | **−Rs 15,035** | -0.67 |
| SENSEX TREND_PULLBACK | 2 | 50% | Rs 3,790 | Rs 131 | **Rs 3,660** | 1.29 |
| CRUDEOIL RANGE | 31 | 13% | −Rs 17,690 | Rs 1,674 | **−Rs 19,365** | -0.36 |
| CRUDEOIL TREND_PULLBACK | 11 | 27% | Rs 5,048 | Rs 608 | **Rs 4,440** | 0.25 |
| GOLD RANGE | 24 | 8% | −Rs 17,710 | Rs 1,404 | **−Rs 19,113** | -0.51 |
| GOLD TREND_PULLBACK | 11 | 18% | −Rs 4,512 | Rs 654 | **−Rs 5,166** | -0.35 |
| LUPIN RANGE | 15 | 33% | Rs 2,165 | Rs 830 | **Rs 1,336** | 0.00 |
| LUPIN TREND_PULLBACK | 3 | 0% | −Rs 952 | Rs 164 | **−Rs 1,116** | -0.36 |
| MAZDOCK RANGE | 16 | 31% | −Rs 2,280 | Rs 813 | **−Rs 3,094** | -0.16 |
| MAZDOCK TREND_PULLBACK | 2 | 50% | −Rs 254 | Rs 102 | **−Rs 356** | -0.17 |

### Exit reasons

| | trades | win (net>0) | gross | charges | net | avg N15 |
|---|---|---|---|---|---|---|
| RANGE CAP_STOP | 1 | 0% | −Rs 2,000 | Rs 56 | **−Rs 2,056** | -0.54 |
| RANGE RANGE_BREAK | 17 | 0% | −Rs 14,738 | Rs 977 | **−Rs 15,715** | -0.53 |
| RANGE SESSION_END | 6 | 100% | Rs 6,394 | Rs 341 | **Rs 6,054** | 0.69 |
| RANGE SL | 86 | 0% | −Rs 94,707 | Rs 4,841 | **−Rs 99,549** | -0.73 |
| RANGE TARGET | 16 | 100% | Rs 43,402 | Rs 976 | **Rs 42,427** | 1.70 |
| TREND_PULLBACK SESSION_END | 7 | 71% | Rs 21,761 | Rs 432 | **Rs 21,329** | 2.08 |
| TREND_PULLBACK SL | 22 | 0% | −Rs 24,365 | Rs 1,258 | **−Rs 25,623** | -0.77 |
| TREND_PULLBACK TRAIL | 7 | 43% | Rs 4,483 | Rs 406 | **Rs 4,077** | 0.26 |

### First entries vs re-entries

| | trades | win (net>0) | gross | charges | net | avg N15 |
|---|---|---|---|---|---|---|
| first entry | 97 | 16% | −Rs 49,209 | Rs 5,579 | **−Rs 54,789** | -0.33 |
| re-entry | 65 | 22% | −Rs 10,561 | Rs 3,707 | **−Rs 14,268** | -0.14 |

Re-entries refused in this run: CAP_INSIDE_NOISE 18, re-entry count / losing-streak limit 5.

## vs the legacy re-entry watch (paper, November)

| underlying | legacy paper trades | legacy win | legacy GROSS | replay trades (all setups) | replay win | replay gross | replay net |
|---|---|---|---|---|---|---|---|
| BANKNIFTY | 5 | 60% | Rs 12,063 | 16 | 25% | −Rs 7,374 | −Rs 8,379 |
| CRUDEOIL | 9 | 56% | −Rs 981 | 42 | 17% | −Rs 12,642 | −Rs 14,925 |
| GOLD | 6 | 50% | Rs 32,690 | 35 | 11% | −Rs 22,222 | −Rs 24,279 |
| NIFTY | 7 | 71% | Rs 4,240 | 18 | 17% | −Rs 5,756 | −Rs 6,868 |
| SENSEX | 5 | 20% | −Rs 4,175 | 15 | 7% | −Rs 10,455 | −Rs 11,375 |
| SILVER | 2 | 50% | −Rs 2,046 | 0 | — | Rs 0 | Rs 0 |
| **all** | 34 | 53% | Rs 41,790 | 162 | 19% | −Rs 59,771 | −Rs 69,057 |

Legacy figures are `trades.pnl` (GROSS by design, no charges) of closed REENTRY_WATCH paper trades entered in November, each a 1-lot real option fill model of the paper engine; replay figures are the delta-0.5 proxy. Different universes (legacy has SILVER, no stocks) and different sizing — read as a sanity comparison, not a contest.

## CAP_INSIDE_NOISE — the hard Rs 2,000 cap inside one 15m swing

Rule (plan-agent-validate.ts): RE_ENTER / ADD refused when the cap, as an underlying distance, is < 1 N15. Underlying basis here: cap distance = 2000 / (Rs per point x lots x delta 0.5).

| run | trades taken (rule off) | flagged (cap < 1 N15) | flagged first entries | flagged re-entries (code refuses) | refused with rule on |
|---|---|---|---|---|---|
| 1 lot | 176 | 35 | 21 | 14 | 18 |
| 2 lots | 188 | 169 | 90 | 79 | 128 |

What the flagged trades did (rule off, so they were taken; the cap stop is the tighter of the structural SL and the cap):

| | trades | win (net>0) | gross | charges | net | avg N15 |
|---|---|---|---|---|---|---|
| 1 lot, flagged | 35 | 34% | Rs 32,540 | Rs 2,132 | **Rs 30,408** | 0.36 |
| 1 lot, not flagged | 141 | 18% | −Rs 45,480 | Rs 8,035 | **−Rs 53,515** | -0.25 |
| 2 lots, flagged | 169 | 17% | −Rs 46,694 | Rs 11,715 | **−Rs 58,409** | -0.14 |
| 2 lots, flagged re-entries | 79 | 19% | Rs 32,674 | Rs 5,535 | **Rs 27,139** | 0.02 |
| 2 lots, not flagged | 19 | 16% | −Rs 14,958 | Rs 1,161 | **−Rs 16,119** | -0.45 |

By line (rule off):

| line | 1 lot: trades | 1 lot: flagged | 1 lot: flagged net | 2 lots: trades | 2 lots: flagged | 2 lots: flagged on expiry day | 2 lots: flagged net | 2 lots: CAP_STOP exits among flagged |
|---|---|---|---|---|---|---|---|---|
| NIFTY | 18 | 4 | −Rs 1,395 | 21 | 21 | 1 | −Rs 12,649 | 11 |
| BANKNIFTY | 18 | 8 | −Rs 6,703 | 21 | 21 | 0 | −Rs 12,898 | 15 |
| SENSEX | 17 | 5 | −Rs 1,443 | 19 | 19 | 3 | −Rs 23,848 | 13 |
| CRUDEOIL | 50 | 12 | Rs 45,250 | 51 | 49 | 0 | Rs 47,921 | 30 |
| GOLD | 37 | 4 | −Rs 7,003 | 39 | 33 | 0 | −Rs 49,074 | 19 |
| LUPIN | 18 | 2 | Rs 1,702 | 19 | 17 | 0 | −Rs 5,400 | 5 |
| MAZDOCK | 18 | 0 | Rs 0 | 18 | 9 | 0 | −Rs 2,459 | 2 |

NIFTY on its weekly expiry days (2 lots, rule off): 1 trades, 1 flagged. Note: on the underlying basis an ATM option's premium swing on expiry day is understated (gamma) — the 12-01 contract row below measures it on premium directly.

Flagged trades, 2 lots (rule off):

| sym | day | setup | dir | entry (IST) | entry | exit (IST) | exit | reason | SL / eff. | N15 | cap dist | noise | inside 1L/2L | re-entry | N15 P&L | net |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| NIFTY | 11-02 | RANGE | SHORT | 12:15 | 23350.33 | 12:30 | 23286.05 | TARGET | 23379.94 / 23379.94 | 39.48 | 30.77 | 39.48  | Y/Y |  | 1.63 | Rs 4,097 |
| NIFTY | 11-02 | RANGE | LONG | 12:45 | 23292.02 | 13:00 | 23262.25 | SL | 23262.25 / 23262.25 | 39.69 | 30.77 | 39.69  | Y/Y | Y | -0.75 | −Rs 2,008 |
| NIFTY | 11-02 | TREND_PULLBACK | SHORT | 14:15 | 23281.5 | 14:30 | 23301 | SL | 23301 / 23301 | 37.8 | 30.77 | 37.8  | Y/Y | Y | -0.52 | −Rs 1,341 |
| NIFTY | 11-03 | RANGE | SHORT | 12:45 | 23688.5 | 13:15 | 23719.26 | CAP_STOP | 23719.55 / 23719.26 | 41.39 | 30.77 | 41.39  | Y/Y |  | -0.74 | −Rs 2,072 |
| NIFTY | 11-04 | RANGE | LONG | 12:00 | 23763.8 | 13:15 | 23868.45 | TARGET | 23727.83 / 23733.04 | 63.04 | 30.77 | 63.04  | Y/Y |  | 1.66 | Rs 6,717 |
| NIFTY | 11-09 | RANGE | SHORT | 14:00 | 24951.4 | 14:00 | 24982.16 | CAP_STOP | 24999.7 / 24982.16 | 64.39 | 30.77 | 64.39  | Y/Y |  | -0.48 | −Rs 2,074 |
| NIFTY | 11-09 | RANGE | SHORT | 14:15 | 24999.39 | 14:15 | 25030.15 | CAP_STOP | 25045.48 / 25030.15 | 61.45 | 30.77 | 61.45  | Y/Y | Y | -0.5 | −Rs 2,074 |
| NIFTY | 11-11 | RANGE | LONG | 12:15 | 25324.15 | 12:15 | 25297.22 | SL | 25297.22 / 25297.22 | 45.37 | 30.77 | 45.37  | Y/Y |  | -0.59 | −Rs 1,826 |
| NIFTY | 11-11 | TREND_PULLBACK | SHORT | 12:45 | 25298.75 | 15:00 | 25125.8 | SESSION_END | 25342.9 / 25329.51 | 46 | 30.77 | 46  | Y/Y | Y | 3.76 | Rs 11,148 |
| NIFTY | 11-13 | RANGE | LONG | 13:45 | 25085.93 | 14:15 | 25060.95 | SL | 25060.95 / 25060.95 | 33.3 | 30.77 | 33.3  | Y/Y |  | -0.75 | −Rs 1,699 |
| NIFTY | 11-16 | RANGE | SHORT | 11:45 | 25251.96 | 12:00 | 25282.72 | CAP_STOP | 25287.03 / 25282.72 | 46.76 | 30.77 | 46.76  | Y/Y |  | -0.66 | −Rs 2,074 |
| NIFTY | 11-18 | RANGE | LONG | 12:15 | 25219.7 | 12:30 | 25188.94 | CAP_STOP | 25179.5 / 25188.94 | 53.6 | 30.77 | 53.6  | Y/Y |  | -0.57 | −Rs 2,074 |
| NIFTY | 11-19 | RANGE | SHORT | 13:45 | 25388.86 | 14:00 | 25415.23 | SL | 25415.23 / 25415.23 | 35.16 | 30.77 | 35.16  | Y/Y |  | -0.75 | −Rs 1,789 |
| NIFTY | 11-20 | RANGE | SHORT | 14:00 | 25745.05 | 14:00 | 25766.2 | RANGE_BREAK | 25767.89 / 25767.89 | 42.17 | 30.77 | 42.17  | Y/Y |  | -0.5 | −Rs 1,451 |
| NIFTY | 11-23 | RANGE | LONG | 11:45 | 25536.64 | 12:00 | 25505.88 | CAP_STOP | 25477.58 / 25505.88 | 78.75 | 30.77 | 78.75  | Y/Y |  | -0.39 | −Rs 2,075 |
| NIFTY | 11-23 | RANGE | LONG | 12:15 | 25512.25 | 12:45 | 25481.49 | CAP_STOP | 25449.86 / 25481.49 | 83.19 | 30.77 | 83.19  | Y/Y | Y | -0.37 | −Rs 2,075 |
| NIFTY | 11-23 | RANGE | LONG | 13:00 | 25488.35 | 13:00 | 25463.7 | RANGE_BREAK | 25449.06 / 25457.59 | 68.99 | 30.77 | 68.99  | Y/Y | Y | -0.36 | −Rs 1,679 |
| NIFTY | 11-26 | RANGE | LONG | 13:00 | 25880.54 | 13:00 | 25849.78 | CAP_STOP | 25834.53 / 25849.78 | 61.34 | 30.77 | 61.34  | Y/Y |  | -0.5 | −Rs 2,075 |
| NIFTY | 11-26 | TREND_PULLBACK | SHORT | 13:15 | 25848 | 14:30 | 25878.76 | CAP_STOP | 25892.17 / 25878.76 | 53.21 | 30.77 | 53.21  | Y/Y | Y | -0.58 | −Rs 2,075 |
| NIFTY | 11-27 | RANGE | LONG | 10:30 | 25801 | 10:30 | 25770.24 | CAP_STOP | 25768.42 / 25770.24 | 64.57 | 30.77 | 64.57  | Y/Y |  | -0.48 | −Rs 2,075 |
| NIFTY | 11-27 | RANGE | LONG | 12:30 | 25681.04 | 13:15 | 25650.28 | CAP_STOP | 25638.47 / 25650.28 | 56.77 | 30.77 | 56.77  | Y/Y | Y | -0.54 | −Rs 2,075 |
| BANKNIFTY | 11-02 | RANGE | LONG | 11:30 | 54802.04 | 11:45 | 54735.38 | CAP_STOP | 54724.68 / 54735.38 | 103.15 | 66.67 | 103.15  | Y/Y |  | -0.65 | −Rs 2,075 |
| BANKNIFTY | 11-02 | RANGE | SHORT | 12:15 | 54957.54 | 13:00 | 54764.68 | TARGET | 55040.67 / 55024.2 | 110.83 | 66.67 | 110.83  | Y/Y | Y | 1.74 | Rs 5,700 |
| BANKNIFTY | 11-02 | TREND_PULLBACK | SHORT | 14:15 | 54713.6 | 14:30 | 54780.26 | CAP_STOP | 54804.89 / 54780.26 | 102.58 | 66.67 | 102.58  | Y/Y | Y | -0.65 | −Rs 2,075 |
| BANKNIFTY | 11-03 | RANGE | LONG | 12:15 | 55435.58 | 12:45 | 55587.83 | TARGET | 55352.54 / 55368.92 | 110.72 | 66.67 | 110.72  | Y/Y |  | 1.38 | Rs 4,483 |
| BANKNIFTY | 11-03 | RANGE | SHORT | 13:00 | 55587.8 | 13:15 | 55652.71 | SL | 55652.71 / 55652.71 | 98.52 | 66.67 | 98.52  | Y/Y | Y | -0.66 | −Rs 2,023 |
| BANKNIFTY | 11-03 | TREND_PULLBACK | LONG | 13:45 | 55606.6 | 14:15 | 55539.94 | CAP_STOP | 55512.04 / 55539.94 | 104.09 | 66.67 | 104.09  | Y/Y | Y | -0.64 | −Rs 2,075 |
| BANKNIFTY | 11-04 | RANGE | LONG | 11:45 | 55544.4 | 11:45 | 55477.74 | CAP_STOP | 55423.46 / 55477.74 | 173.88 | 66.67 | 173.88  | Y/Y |  | -0.38 | −Rs 2,075 |
| BANKNIFTY | 11-04 | RANGE | LONG | 12:00 | 55471.6 | 13:30 | 55778.16 | TARGET | 55365.61 / 55404.94 | 169.38 | 66.67 | 169.38  | Y/Y | Y | 1.81 | Rs 9,106 |
| BANKNIFTY | 11-04 | TREND_PULLBACK | LONG | 13:45 | 55815.55 | 14:00 | 55748.89 | CAP_STOP | 55734.94 / 55748.89 | 120.32 | 66.67 | 120.32  | Y/Y | Y | -0.55 | −Rs 2,075 |
| BANKNIFTY | 11-09 | RANGE | SHORT | 14:15 | 59440.6 | 14:15 | 59507.26 | CAP_STOP | 59564.5 / 59507.26 | 165.2 | 66.67 | 165.2  | Y/Y |  | -0.4 | −Rs 2,077 |
| BANKNIFTY | 11-09 | RANGE | SHORT | 14:45 | 59569.92 | 15:00 | 59636.58 | CAP_STOP | 59684.62 / 59636.58 | 152.93 | 66.67 | 152.93  | Y/Y | Y | -0.44 | −Rs 2,077 |
| BANKNIFTY | 11-11 | RANGE | LONG | 14:45 | 60643.2 | 14:45 | 60576.54 | CAP_STOP | 60510.44 / 60576.54 | 177.02 | 66.67 | 177.02  | Y/Y |  | -0.38 | −Rs 2,078 |
| BANKNIFTY | 11-13 | RANGE | LONG | 12:00 | 60977.41 | 12:00 | 60910.75 | CAP_STOP | 60884.52 / 60910.75 | 123.86 | 66.67 | 123.86  | Y/Y |  | -0.54 | −Rs 2,078 |
| BANKNIFTY | 11-13 | TREND_PULLBACK | SHORT | 14:15 | 60943.3 | 14:30 | 60997.35 | SL | 60997.35 / 60997.35 | 101.8 | 66.67 | 101.8  | Y/Y | Y | -0.53 | −Rs 1,701 |
| BANKNIFTY | 11-16 | RANGE | LONG | 14:00 | 61320.67 | 15:00 | 61413.45 | SESSION_END | 61234.37 / 61254.01 | 115.07 | 66.67 | 115.07  | Y/Y |  | 0.81 | Rs 2,698 |
| BANKNIFTY | 11-18 | RANGE | LONG | 12:45 | 62019.25 | 13:00 | 61952.59 | CAP_STOP | 61886.95 / 61952.59 | 176.4 | 66.67 | 176.4  | Y/Y |  | -0.38 | −Rs 2,079 |
| BANKNIFTY | 11-18 | TREND_PULLBACK | SHORT | 13:15 | 61865.2 | 13:45 | 61931.86 | CAP_STOP | 62042.11 / 61931.86 | 133.92 | 66.67 | 133.92  | Y/Y | Y | -0.5 | −Rs 2,079 |
| BANKNIFTY | 11-26 | RANGE | LONG | 13:00 | 63768.27 | 13:30 | 63701.61 | CAP_STOP | 63638.31 / 63701.61 | 173.29 | 66.67 | 173.29  | Y/Y |  | -0.38 | −Rs 2,080 |
| BANKNIFTY | 11-26 | TREND_PULLBACK | SHORT | 14:30 | 63684.25 | 14:45 | 63750.91 | CAP_STOP | 63810.92 / 63750.91 | 171.94 | 66.67 | 171.94  | Y/Y | Y | -0.39 | −Rs 2,080 |
| BANKNIFTY | 11-27 | RANGE | LONG | 13:15 | 63204.4 | 14:30 | 63137.74 | CAP_STOP | 63080.51 / 63137.74 | 165.18 | 66.67 | 165.18  | Y/Y |  | -0.4 | −Rs 2,079 |
| BANKNIFTY | 11-27 | RANGE | LONG | 14:45 | 63156.9 | 15:00 | 63090.24 | CAP_STOP | 63061.86 / 63090.24 | 140.38 | 66.67 | 140.38  | Y/Y | Y | -0.47 | −Rs 2,079 |
| SENSEX | 11-02 | RANGE | LONG | 12:30 | 75345.48 | 12:30 | 75249.06 | SL | 75249.06 / 75249.06 | 128.56 | 100 | 128.56  | Y/Y |  | -0.75 | −Rs 2,001 |
| SENSEX | 11-03 | RANGE | SHORT | 13:00 | 76626.88 | 13:15 | 76705.87 | SL | 76705.87 / 76705.87 | 105.31 | 100 | 105.31  | Y/Y |  | -0.75 | −Rs 1,653 |
| SENSEX | 11-04 | RANGE | LONG | 11:45 | 76866.03 | 11:45 | 76766.03 | CAP_STOP | 76721.15 / 76766.03 | 202.61 | 100 | 202.61  | Y/Y |  | -0.49 | −Rs 2,073 |
| SENSEX | 11-04 | TREND_PULLBACK | SHORT | 12:00 | 76723.8 | 12:15 | 76823.8 | CAP_STOP | 76923.14 / 76823.8 | 201.38 | 100 | 201.38  | Y/Y | Y | -0.5 | −Rs 2,073 |
| SENSEX | 11-06 | RANGE | SHORT | 13:00 | 80029.76 | 13:00 | 80129.76 | CAP_STOP | 80178.62 / 80129.76 | 198.48 | 100 | 198.48  | Y/Y |  | -0.5 | −Rs 2,074 |
| SENSEX | 11-06 | RANGE | SHORT | 13:15 | 80106.19 | 13:15 | 80206.19 | CAP_STOP | 80233.96 / 80206.19 | 197.44 | 100 | 197.44  | Y/Y | Y | -0.51 | −Rs 2,074 |
| SENSEX | 11-09 | RANGE | SHORT | 13:45 | 80849.4 | 14:00 | 80949.4 | CAP_STOP | 80998.3 / 80949.4 | 198.53 | 100 | 198.53  | Y/Y |  | -0.5 | −Rs 2,075 |
| SENSEX | 11-11 | RANGE | LONG | 12:15 | 82143.5 | 12:15 | 82097.49 | RANGE_BREAK | 82062.05 / 82062.05 | 153.95 | 100 | 153.95  | Y/Y |  | -0.3 | −Rs 997 |
| SENSEX | 11-11 | TREND_PULLBACK | SHORT | 12:45 | 82064.36 | 15:00 | 81503.85 | SESSION_END | 82216.6 / 82164.36 | 155.16 | 100 | 155.16  | Y/Y | Y | 3.61 | Rs 11,117 |
| SENSEX | 11-13 | RANGE | LONG | 13:45 | 81386.6 | 14:15 | 81310.88 | SL | 81310.88 / 81310.88 | 100.97 | 100 | 100.97  | Y/Y |  | -0.75 | −Rs 1,590 |
| SENSEX | 11-16 | RANGE | SHORT | 12:00 | 82049.68 | 12:00 | 82149.68 | CAP_STOP | 82169.83 / 82149.68 | 160.21 | 100 | 160.21  | Y/Y |  | -0.62 | −Rs 2,075 |
| SENSEX | 11-18 | RANGE | LONG | 12:15 | 82023 | 12:30 | 81923 | CAP_STOP | 81898.3 / 81923 | 166.27 | 100 | 166.27  | Y/Y |  | -0.6 | −Rs 2,075 |
| SENSEX | 11-19 | RANGE | SHORT | 13:45 | 82579.98 | 14:00 | 82663.83 | SL | 82663.83 / 82663.83 | 111.81 | 100 | 111.81  | Y/Y |  | -0.75 | −Rs 1,752 |
| SENSEX | 11-23 | RANGE | LONG | 11:45 | 83074.46 | 11:45 | 82974.46 | CAP_STOP | 82882.25 / 82974.46 | 256.28 | 100 | 256.28  | Y/Y |  | -0.39 | −Rs 2,076 |
| SENSEX | 11-23 | RANGE | LONG | 12:00 | 82964.35 | 12:30 | 82864.35 | CAP_STOP | 82826.38 / 82864.35 | 258.39 | 100 | 258.39  | Y/Y | Y | -0.39 | −Rs 2,076 |
| SENSEX | 11-23 | RANGE | LONG | 12:45 | 82921.63 | 13:00 | 82821.63 | CAP_STOP | 82749.49 / 82821.63 | 287.68 | 100 | 287.68  | Y/Y | Y | -0.35 | −Rs 2,076 |
| SENSEX | 11-26 | RANGE | LONG | 13:00 | 84247.58 | 13:00 | 84147.58 | CAP_STOP | 84093.83 / 84147.58 | 205.01 | 100 | 205.01  | Y/Y |  | -0.49 | −Rs 2,076 |
| SENSEX | 11-26 | TREND_PULLBACK | SHORT | 13:15 | 84102.93 | 14:30 | 84202.93 | CAP_STOP | 84284.4 / 84202.93 | 176.14 | 100 | 176.14  | Y/Y | Y | -0.57 | −Rs 2,076 |
| SENSEX | 11-27 | RANGE | LONG | 12:30 | 83596.63 | 13:15 | 83496.63 | CAP_STOP | 83456.56 / 83496.63 | 186.77 | 100 | 186.77  | Y/Y |  | -0.54 | −Rs 2,076 |
| CRUDEOIL | 11-02 | RANGE | SHORT | 13:00 | 9589.8 | 14:00 | 9523.48 | TARGET | 9608.4 / 9608.4 | 24.79 | 20 | 24.79  | Y/Y |  | 2.68 | Rs 6,558 |
| CRUDEOIL | 11-02 | RANGE | LONG | 14:15 | 9529 | 14:15 | 9509 | CAP_STOP | 9503.54 / 9509 | 34.93 | 20 | 34.93  | Y/Y | Y | -0.57 | −Rs 2,062 |
| CRUDEOIL | 11-02 | RANGE | LONG | 14:30 | 9512.8 | 14:30 | 9492.8 | CAP_STOP | 9486.4 / 9492.8 | 35.21 | 20 | 35.21  | Y/Y | Y | -0.57 | −Rs 2,062 |
| CRUDEOIL | 11-03 | RANGE | SHORT | 14:45 | 9307.43 | 15:15 | 9254.23 | TARGET | 9339.15 / 9327.43 | 42.29 | 20 | 42.29  | Y/Y |  | 1.26 | Rs 5,247 |
| CRUDEOIL | 11-03 | TREND_PULLBACK | SHORT | 18:30 | 9221 | 23:45 | 9110 | SESSION_END | 9275.68 / 9241 | 51.36 | 20 | 51.36  | Y/Y | Y | 2.16 | Rs 11,019 |
| CRUDEOIL | 11-04 | RANGE | LONG | 14:30 | 9085.32 | 14:45 | 9065.32 | CAP_STOP | 9048.36 / 9065.32 | 49.29 | 20 | 49.29  | Y/Y |  | -0.41 | −Rs 2,061 |
| CRUDEOIL | 11-04 | RANGE | LONG | 15:45 | 9004.16 | 15:45 | 8984.16 | CAP_STOP | 8964.68 / 8984.16 | 52.64 | 20 | 52.64  | Y/Y | Y | -0.38 | −Rs 2,061 |
| CRUDEOIL | 11-04 | TREND_PULLBACK | SHORT | 18:00 | 8980 | 23:45 | 8381 | SESSION_END | 9017.25 / 9000 | 52.5 | 20 | 52.5  | Y/Y | Y | 11.41 | Rs 59,751 |
| CRUDEOIL | 11-05 | RANGE | SHORT | 12:45 | 8272 | 12:45 | 8292 | CAP_STOP | 8297.47 / 8292 | 34.93 | 20 | 34.93  | Y/Y |  | -0.57 | −Rs 2,060 |
| CRUDEOIL | 11-05 | TREND_PULLBACK | LONG | 13:30 | 8305 | 14:00 | 8285 | CAP_STOP | 8260.11 / 8285 | 39.79 | 20 | 39.79  | Y/Y | Y | -0.5 | −Rs 2,060 |
| CRUDEOIL | 11-06 | RANGE | LONG | 13:15 | 8581.57 | 13:15 | 8562 | RANGE_BREAK | 8552.86 / 8561.57 | 38.29 | 20 | 38.29  | Y/Y |  | -0.51 | −Rs 2,018 |
| CRUDEOIL | 11-06 | TREND_PULLBACK | SHORT | 19:30 | 8538 | 20:15 | 8558 | CAP_STOP | 8595.68 / 8558 | 47.36 | 20 | 47.36  | Y/Y | Y | -0.42 | −Rs 2,060 |
| CRUDEOIL | 11-09 | RANGE | SHORT | 13:30 | 8505.43 | 14:00 | 8412.83 | TARGET | 8534.15 / 8525.43 | 38.29 | 20 | 38.29  | Y/Y |  | 2.42 | Rs 9,184 |
| CRUDEOIL | 11-09 | RANGE | SHORT | 15:00 | 8503.86 | 16:15 | 8408.46 | TARGET | 8537.29 / 8523.86 | 44.57 | 20 | 44.57  | Y/Y | Y | 2.14 | Rs 9,463 |
| CRUDEOIL | 11-09 | RANGE | LONG | 16:30 | 8405.97 | 16:30 | 8385.97 | CAP_STOP | 8370.07 / 8385.97 | 47.86 | 20 | 47.86  | Y/Y | Y | -0.42 | −Rs 2,060 |
| CRUDEOIL | 11-11 | RANGE | LONG | 12:45 | 8089.82 | 14:00 | 8072.36 | SL | 8072.36 / 8072.36 | 23.29 | 20 | 23.29  | Y/Y |  | -0.75 | −Rs 1,806 |
| CRUDEOIL | 11-11 | RANGE | LONG | 14:15 | 8073.16 | 14:30 | 8053.16 | CAP_STOP | 8051.68 / 8053.16 | 28.64 | 20 | 28.64  | Y/Y | Y | -0.7 | −Rs 2,059 |
| CRUDEOIL | 11-11 | RANGE | SHORT | 15:30 | 8160.79 | 15:30 | 8180.79 | CAP_STOP | 8188.43 / 8180.79 | 36.86 | 20 | 36.86  | Y/Y | Y | -0.54 | −Rs 2,059 |
| CRUDEOIL | 11-11 | TREND_PULLBACK | LONG | 15:45 | 8173 | 16:30 | 8153 | CAP_STOP | 8150.5 / 8153 | 39 | 20 | 39  | Y/Y | Y | -0.51 | −Rs 2,059 |
| CRUDEOIL | 11-13 | RANGE | SHORT | 11:00 | 8332.22 | 11:30 | 8352.22 | CAP_STOP | 8355.57 / 8352.22 | 31.14 | 20 | 31.14  | Y/Y |  | -0.64 | −Rs 2,060 |
| CRUDEOIL | 11-13 | TREND_PULLBACK | LONG | 11:45 | 8359 | 13:15 | 8339.57 | TRAIL | 8327.86 / 8339 | 24.29 | 20 | 24.29  | Y/Y | Y | -0.8 | −Rs 2,003 |
| CRUDEOIL | 11-13 | TREND_PULLBACK | LONG | 17:00 | 8343 | 19:00 | 8323.47 | SL | 8323.47 / 8323.47 | 33.07 | 20 | 33.07  | Y/Y | Y | -0.59 | −Rs 2,013 |
| CRUDEOIL | 11-13 | TREND_PULLBACK | LONG | 22:45 | 8361 | 23:45 | 8372 | SESSION_END | 8319.72 / 8341 | 40.57 | 20 | 40.57  | Y/Y | Y | 0.27 | Rs 1,036 |
| CRUDEOIL | 11-16 | RANGE | LONG | 14:15 | 8320 | 14:30 | 8300 | CAP_STOP | 8298.25 / 8300 | 33.5 | 20 | 33.5  | Y/Y |  | -0.6 | −Rs 2,060 |
| CRUDEOIL | 11-16 | RANGE | LONG | 14:45 | 8297.22 | 14:45 | 8277.22 | CAP_STOP | 8269.57 / 8277.22 | 36.86 | 20 | 36.86  | Y/Y | Y | -0.54 | −Rs 2,060 |
| CRUDEOIL | 11-16 | RANGE | LONG | 15:00 | 8278 | 17:15 | 8258 | CAP_STOP | 8250.93 / 8258 | 38.14 | 20 | 38.14  | Y/Y | Y | -0.52 | −Rs 2,060 |
| CRUDEOIL | 11-16 | RANGE | LONG | 19:00 | 8233.45 | 19:30 | 8213.45 | CAP_STOP | 8211.11 / 8213.45 | 29.79 | 20 | 29.79  | Y/Y | Y | -0.67 | −Rs 2,060 |
| CRUDEOIL | 11-17 | RANGE | LONG | 12:45 | 7947.18 | 13:00 | 7985.93 | TARGET | 7931.65 / 7931.65 | 20.71 | 20 | 20.71  | Y/Y | Y | 1.87 | Rs 3,808 |
| CRUDEOIL | 11-17 | RANGE | SHORT | 13:45 | 7986.55 | 14:15 | 8000 | RANGE_BREAK | 8005.9 / 8005.9 | 25.79 | 20 | 25.79  | Y/Y | Y | -0.52 | −Rs 1,405 |
| CRUDEOIL | 11-17 | TREND_PULLBACK | LONG | 16:00 | 8027 | 22:30 | 8057.95 | TRAIL | 7977.75 / 8007 | 30.5 | 20 | 30.5  | Y/Y | Y | 1.01 | Rs 3,029 |
| CRUDEOIL | 11-18 | RANGE | LONG | 11:30 | 7912.02 | 11:45 | 7893.97 | SL | 7893.97 / 7893.97 | 24.07 | 20 | 24.07  | Y/Y |  | -0.75 | −Rs 1,864 |
| CRUDEOIL | 11-18 | TREND_PULLBACK | SHORT | 13:30 | 7893 | 15:00 | 7913 | CAP_STOP | 7920.15 / 7913 | 28.29 | 20 | 28.29  | Y/Y | Y | -0.71 | −Rs 2,059 |
| CRUDEOIL | 11-18 | TREND_PULLBACK | SHORT | 20:15 | 7900 | 20:30 | 7920 | CAP_STOP | 7925.11 / 7920 | 38.21 | 20 | 38.21  | Y/Y | Y | -0.52 | −Rs 2,059 |
| CRUDEOIL | 11-18 | TREND_PULLBACK | SHORT | 21:15 | 7880 | 23:45 | 7715 | SESSION_END | 7928.43 / 7900 | 44.86 | 20 | 44.86  | Y/Y | Y | 3.68 | Rs 16,415 |
| CRUDEOIL | 11-19 | RANGE | SHORT | 11:30 | 7789.73 | 14:30 | 7809.73 | CAP_STOP | 7811.54 / 7809.73 | 29.07 | 20 | 29.07  | Y/Y |  | -0.69 | −Rs 2,059 |
| CRUDEOIL | 11-19 | TREND_PULLBACK | LONG | 15:45 | 7813 | 16:15 | 7793 | CAP_STOP | 7779.68 / 7793 | 34.64 | 20 | 34.64  | Y/Y | Y | -0.58 | −Rs 2,059 |
| CRUDEOIL | 11-20 | RANGE | LONG | 13:15 | 7693.61 | 13:45 | 7673.61 | CAP_STOP | 7670.79 / 7673.61 | 30.43 | 20 | 30.43  | Y/Y |  | -0.66 | −Rs 2,059 |
| CRUDEOIL | 11-23 | RANGE | LONG | 14:00 | 7716.97 | 16:15 | 7696.97 | CAP_STOP | 7693.07 / 7696.97 | 31.86 | 20 | 31.86  | Y/Y |  | -0.63 | −Rs 2,059 |
| CRUDEOIL | 11-24 | RANGE | LONG | 21:15 | 7473.09 | 21:15 | 7453.09 | CAP_STOP | 7442.82 / 7453.09 | 40.36 | 20 | 40.36  | Y/Y |  | -0.5 | −Rs 2,058 |
| CRUDEOIL | 11-25 | RANGE | LONG | 12:15 | 7468.43 | 12:15 | 7455 | RANGE_BREAK | 7449.15 / 7449.15 | 25.71 | 20 | 25.71  | Y/Y |  | -0.52 | −Rs 1,402 |
| CRUDEOIL | 11-26 | RANGE | LONG | 14:30 | 7762.48 | 14:30 | 7742.48 | CAP_STOP | 7731.04 / 7742.48 | 41.93 | 20 | 41.93  | Y/Y |  | -0.48 | −Rs 2,059 |
| CRUDEOIL | 11-26 | TREND_PULLBACK | SHORT | 15:00 | 7743 | 15:30 | 7763 | CAP_STOP | 7767.57 / 7763 | 31.14 | 20 | 31.14  | Y/Y | Y | -0.64 | −Rs 2,059 |
| CRUDEOIL | 11-27 | RANGE | LONG | 13:45 | 8001.41 | 14:30 | 7981.41 | CAP_STOP | 7979.18 / 7981.41 | 29.64 | 20 | 29.64  | Y/Y |  | -0.67 | −Rs 2,059 |
| CRUDEOIL | 11-27 | RANGE | LONG | 16:15 | 7965.73 | 16:15 | 7945.73 | CAP_STOP | 7942.54 / 7945.73 | 30.93 | 20 | 30.93  | Y/Y | Y | -0.65 | −Rs 2,059 |
| CRUDEOIL | 11-27 | RANGE | LONG | 16:30 | 7947.54 | 17:30 | 7927.54 | CAP_STOP | 7921.93 / 7927.54 | 34.14 | 20 | 34.14  | Y/Y | Y | -0.59 | −Rs 2,059 |
| CRUDEOIL | 11-27 | RANGE | LONG | 17:45 | 7935.27 | 18:15 | 7915.27 | CAP_STOP | 7910.47 / 7915.27 | 33.07 | 20 | 33.07  | Y/Y | Y | -0.6 | −Rs 2,059 |
| CRUDEOIL | 11-30 | RANGE | LONG | 11:00 | 7823.27 | 11:30 | 7807.47 | SL | 7807.47 / 7807.47 | 21.07 | 20 | 21.07  | Y/Y |  | -0.75 | −Rs 1,639 |
| CRUDEOIL | 11-30 | RANGE | LONG | 11:45 | 7823.3 | 12:15 | 7807.4 | SL | 7807.4 / 7807.4 | 21.21 | 20 | 21.21  | Y/Y | Y | -0.75 | −Rs 1,649 |
| CRUDEOIL | 11-30 | TREND_PULLBACK | SHORT | 13:15 | 7785 | 15:00 | 7805 | CAP_STOP | 7813.72 / 7805 | 23.43 | 20 | 23.43  | Y/Y | Y | -0.85 | −Rs 2,059 |
| GOLD | 11-04 | RANGE | SHORT | 10:45 | 139877.72 | 10:45 | 140077.72 | CAP_STOP | 140130.57 / 140077.72 | 337.14 | 200 | 337.14  | Y/Y |  | -0.59 | −Rs 2,070 |
| GOLD | 11-05 | RANGE | LONG | 10:45 | 145488 | 10:45 | 145288 | CAP_STOP | 145265.68 / 145288 | 402.64 | 200 | 402.64  | Y/Y |  | -0.5 | −Rs 2,071 |
| GOLD | 11-06 | RANGE | SHORT | 13:15 | 142076.38 | 13:45 | 142276.38 | CAP_STOP | 142297.25 / 142276.38 | 294.5 | 200 | 294.5  | Y/Y |  | -0.68 | −Rs 2,071 |
| GOLD | 11-06 | TREND_PULLBACK | LONG | 15:45 | 142201 | 18:30 | 142106.94 | TRAIL | 141999.68 / 142001 | 300.64 | 200 | 300.64  | Y/Y | Y | -0.31 | −Rs 1,013 |
| GOLD | 11-06 | TREND_PULLBACK | LONG | 21:45 | 142208 | 23:00 | 142008 | CAP_STOP | 141970.04 / 142008 | 359.93 | 200 | 359.93  | Y/Y | Y | -0.56 | −Rs 2,071 |
| GOLD | 11-09 | TREND_PULLBACK | SHORT | 12:15 | 143691 | 16:45 | 143607.43 | TRAIL | 143988.14 / 143891 | 234.29 | 200 | 234.29  | Y/Y | Y | 0.36 | Rs 761 |
| GOLD | 11-09 | TREND_PULLBACK | SHORT | 20:15 | 143760 | 21:30 | 143960 | CAP_STOP | 143981.64 / 143960 | 221.29 | 200 | 221.29  | Y/Y | Y | -0.9 | −Rs 2,071 |
| GOLD | 11-11 | RANGE | SHORT | 12:45 | 141907.84 | 14:15 | 141585.06 | TARGET | 142058.32 / 142058.32 | 200.64 | 200 | 200.64  | Y/Y |  | 1.61 | Rs 3,150 |
| GOLD | 11-12 | RANGE | LONG | 12:30 | 138464.88 | 13:45 | 138267.25 | SL | 138267.25 / 138267.25 | 263.5 | 200 | 263.5  | Y/Y |  | -0.75 | −Rs 2,047 |
| GOLD | 11-13 | RANGE | LONG | 11:15 | 136953.29 | 11:15 | 136754.43 | SL | 136754.43 / 136754.43 | 265.14 | 200 | 265.14  | Y/Y |  | -0.75 | −Rs 2,059 |
| GOLD | 11-13 | RANGE | LONG | 11:30 | 136905 | 11:30 | 136749.25 | SL | 136749.25 / 136749.25 | 275.5 | 200 | 275.5  | Y/Y | Y | -0.57 | −Rs 1,628 |
| GOLD | 11-13 | RANGE | LONG | 12:15 | 136570 | 16:45 | 136392.54 | SL | 136392.54 / 136392.54 | 284.93 | 200 | 284.93  | Y/Y | Y | -0.62 | −Rs 1,845 |
| GOLD | 11-16 | RANGE | LONG | 11:15 | 135372.16 | 11:15 | 135191.68 | SL | 135191.68 / 135191.68 | 240.64 | 200 | 240.64  | Y/Y |  | -0.75 | −Rs 1,875 |
| GOLD | 11-16 | TREND_PULLBACK | SHORT | 17:15 | 135285 | 20:00 | 135375.05 | TRAIL | 135422.25 / 135422.25 | 220.5 | 200 | 220.5  | Y/Y | Y | -0.41 | −Rs 972 |
| GOLD | 11-16 | TREND_PULLBACK | SHORT | 20:45 | 135140 | 22:30 | 135340 | CAP_STOP | 135456.29 / 135340 | 288.57 | 200 | 288.57  | Y/Y | Y | -0.69 | −Rs 2,070 |
| GOLD | 11-18 | RANGE | LONG | 13:30 | 131012.72 | 13:45 | 130854.57 | SL | 130854.57 / 130854.57 | 210.86 | 200 | 210.86  | Y/Y |  | -0.75 | −Rs 1,651 |
| GOLD | 11-18 | RANGE | LONG | 16:30 | 130958.07 | 16:30 | 130841 | RANGE_BREAK | 130783.86 / 130783.86 | 232.29 | 200 | 232.29  | Y/Y | Y | -0.5 | −Rs 1,241 |
| GOLD | 11-18 | TREND_PULLBACK | SHORT | 18:45 | 130858 | 19:00 | 131041.4 | SL | 131041.4 / 131041.4 | 282.79 | 200 | 282.79  | Y/Y | Y | -0.65 | −Rs 1,903 |
| GOLD | 11-19 | RANGE | LONG | 14:00 | 129221.05 | 17:15 | 129021.05 | CAP_STOP | 129013.9 / 129021.05 | 276.21 | 200 | 276.21  | Y/Y |  | -0.72 | −Rs 2,068 |
| GOLD | 11-20 | RANGE | SHORT | 11:30 | 122773.86 | 11:30 | 122973.86 | CAP_STOP | 123332.29 / 122973.86 | 744.57 | 200 | 744.57  | Y/Y |  | -0.27 | −Rs 2,068 |
| GOLD | 11-20 | RANGE | SHORT | 11:45 | 123083.38 | 13:30 | 123283.38 | CAP_STOP | 123682.25 / 123283.38 | 798.5 | 200 | 798.5  | Y/Y | Y | -0.25 | −Rs 2,068 |
| GOLD | 11-20 | RANGE | SHORT | 13:45 | 123263.57 | 13:45 | 123463.57 | CAP_STOP | 123633.86 / 123463.57 | 493.71 | 200 | 493.71  | Y/Y | Y | -0.41 | −Rs 2,068 |
| GOLD | 11-20 | TREND_PULLBACK | LONG | 14:15 | 123480 | 14:30 | 123280 | CAP_STOP | 123133.86 / 123280 | 506.29 | 200 | 506.29  | Y/Y | Y | -0.4 | −Rs 2,068 |
| GOLD | 11-23 | RANGE | SHORT | 12:15 | 125097.64 | 12:30 | 125297.64 | CAP_STOP | 125332.72 / 125297.64 | 313.43 | 200 | 313.43  | Y/Y |  | -0.64 | −Rs 2,068 |
| GOLD | 11-24 | RANGE | LONG | 19:15 | 124460 | 19:45 | 124260 | CAP_STOP | 124226.82 / 124260 | 350.36 | 200 | 350.36  | Y/Y |  | -0.57 | −Rs 2,068 |
| GOLD | 11-24 | RANGE | LONG | 20:00 | 124335.18 | 20:30 | 124135.18 | CAP_STOP | 124028.65 / 124135.18 | 408.71 | 200 | 408.71  | Y/Y | Y | -0.49 | −Rs 2,068 |
| GOLD | 11-25 | RANGE | LONG | 11:00 | 121482.23 | 11:00 | 121282.23 | CAP_STOP | 121277.54 / 121282.23 | 272.93 | 200 | 272.93  | Y/Y |  | -0.73 | −Rs 2,067 |
| GOLD | 11-26 | RANGE | SHORT | 14:15 | 122666.5 | 15:30 | 122215.4 | TARGET | 122947 / 122866.5 | 374 | 200 | 374  | Y/Y |  | 1.21 | Rs 4,435 |
| GOLD | 11-26 | RANGE | LONG | 15:45 | 122238.5 | 15:45 | 122057 | SL | 122057 / 122057 | 242 | 200 | 242  | Y/Y | Y | -0.75 | −Rs 1,882 |
| GOLD | 11-26 | TREND_PULLBACK | SHORT | 17:00 | 122066 | 17:15 | 122266 | CAP_STOP | 122364.88 / 122266 | 368.79 | 200 | 368.79  | Y/Y | Y | -0.54 | −Rs 2,067 |
| GOLD | 11-27 | RANGE | LONG | 16:45 | 125699.25 | 17:15 | 125499.25 | CAP_STOP | 125485.5 / 125499.25 | 285 | 200 | 285  | Y/Y |  | -0.7 | −Rs 2,067 |
| GOLD | 11-27 | RANGE | LONG | 18:15 | 125322.63 | 18:45 | 125122.63 | CAP_STOP | 125104.75 / 125122.63 | 290.5 | 200 | 290.5  | Y/Y | Y | -0.69 | −Rs 2,067 |
| GOLD | 11-30 | RANGE | LONG | 11:00 | 125294.77 | 11:00 | 125094.77 | CAP_STOP | 125058.47 / 125094.77 | 315.07 | 200 | 315.07  | Y/Y |  | -0.63 | −Rs 2,068 |
| LUPIN | 11-02 | RANGE | LONG | 12:45 | 2017.38 | 13:00 | 2012.68 | CAP_STOP | 2010.54 / 2012.68 | 9.11 | 4.71 | 9.11  | Y/Y |  | -0.52 | −Rs 2,058 |
| LUPIN | 11-03 | RANGE | LONG | 14:15 | 1992.3 | 15:00 | 2003.1 | SESSION_END | 1986.9 / 1987.6 | 7.21 | 4.71 | 7.21  | Y/Y |  | 1.5 | Rs 4,520 |
| LUPIN | 11-05 | RANGE | LONG | 12:15 | 1968.28 | 12:30 | 1963.58 | CAP_STOP | 1958.45 / 1963.58 | 13.11 | 4.71 | 13.11  | Y/Y |  | -0.36 | −Rs 2,058 |
| LUPIN | 11-05 | RANGE | SHORT | 14:00 | 1987.15 | 14:30 | 1991.85 | CAP_STOP | 1993.91 / 1991.85 | 9.01 | 4.71 | 9.01  | Y/Y | Y | -0.52 | −Rs 2,058 |
| LUPIN | 11-05 | RANGE | SHORT | 14:45 | 1987.55 | 15:00 | 1983 | SESSION_END | 1993.11 / 1992.25 | 7.41 | 4.71 | 7.41  | Y/Y | Y | 0.61 | Rs 1,868 |
| LUPIN | 11-06 | RANGE | SHORT | 13:45 | 1985.72 | 13:45 | 1989.26 | SL | 1989.26 / 1989.26 | 4.71 | 4.71 | 4.71  | Y/Y |  | -0.75 | −Rs 1,565 |
| LUPIN | 11-09 | RANGE | LONG | 13:45 | 2004.12 | 14:30 | 2022.07 | TARGET | 1998.66 / 1999.42 | 7.28 | 4.71 | 7.28  | Y/Y |  | 2.47 | Rs 7,555 |
| LUPIN | 11-09 | RANGE | SHORT | 14:45 | 2023 | 15:00 | 2019 | SESSION_END | 2027.61 / 2027.61 | 6.81 | 4.71 | 6.81  | Y/Y | Y | 0.59 | Rs 1,635 |
| LUPIN | 11-11 | RANGE | SHORT | 13:15 | 2012.9 | 14:00 | 2017.1 | SL | 2017.1 / 2017.1 | 5.6 | 4.71 | 5.6  | Y/Y |  | -0.75 | −Rs 1,846 |
| LUPIN | 11-13 | RANGE | LONG | 11:30 | 2018.53 | 11:45 | 2014.55 | SL | 2014.55 / 2014.55 | 5.3 | 4.71 | 5.3  | Y/Y |  | -0.75 | −Rs 1,752 |
| LUPIN | 11-17 | RANGE | LONG | 13:15 | 1954.82 | 14:30 | 1951.9 | RANGE_BREAK | 1950.56 / 1950.56 | 5.68 | 4.71 | 5.68  | Y/Y |  | -0.51 | −Rs 1,302 |
| LUPIN | 11-18 | RANGE | SHORT | 12:45 | 1962.35 | 13:30 | 1967.05 | CAP_STOP | 1968.81 / 1967.05 | 8.61 | 4.71 | 8.61  | Y/Y |  | -0.55 | −Rs 2,057 |
| LUPIN | 11-19 | RANGE | SHORT | 13:00 | 1991.5 | 13:30 | 1994.18 | SL | 1994.18 / 1994.18 | 5.36 | 4.71 | 5.36  | Y/Y |  | -0.5 | −Rs 1,200 |
| LUPIN | 11-20 | RANGE | SHORT | 13:15 | 2005.52 | 13:15 | 2008.5 | RANGE_BREAK | 2009.97 / 2009.97 | 5.94 | 4.71 | 5.94  | Y/Y |  | -0.5 | −Rs 1,328 |
| LUPIN | 11-23 | RANGE | LONG | 13:00 | 1983.5 | 13:30 | 1980 | RANGE_BREAK | 1979 / 1979 | 6.01 | 4.71 | 6.01  | Y/Y |  | -0.58 | −Rs 1,548 |
| LUPIN | 11-23 | TREND_PULLBACK | SHORT | 13:45 | 1980 | 15:00 | 1980.2 | SESSION_END | 1984.58 / 1984.58 | 5.16 | 4.71 | 5.16  | Y/Y | Y | -0.04 | −Rs 148 |
| LUPIN | 11-30 | RANGE | SHORT | 12:45 | 2103.38 | 13:45 | 2108.08 | CAP_STOP | 2112.75 / 2108.08 | 12.49 | 4.71 | 12.49  | Y/Y |  | -0.38 | −Rs 2,058 |
| MAZDOCK | 11-03 | RANGE | LONG | 12:45 | 1807.26 | 13:30 | 1798.38 | CAP_STOP | 1794.48 / 1798.38 | 17.04 | 8.89 | 17.04  | Y/Y |  | -0.52 | −Rs 2,050 |
| MAZDOCK | 11-04 | RANGE | LONG | 11:30 | 1802.41 | 13:00 | 1819.5 | TARGET | 1793.38 / 1793.53 | 12.04 | 8.89 | 12.04  | Y/Y |  | 1.42 | Rs 3,785 |
| MAZDOCK | 11-04 | RANGE | SHORT | 13:15 | 1819 | 13:15 | 1825.2 | SL | 1825.2 / 1825.2 | 8.99 | 8.89 | 8.99  | Y/Y | Y | -0.69 | −Rs 1,448 |
| MAZDOCK | 11-06 | RANGE | SHORT | 12:15 | 1816.53 | 13:30 | 1825.41 | CAP_STOP | 1826.35 / 1825.41 | 13.09 | 8.89 | 13.09  | Y/Y |  | -0.68 | −Rs 2,050 |
| MAZDOCK | 11-12 | RANGE | LONG | 12:45 | 1907.1 | 13:30 | 1900.28 | SL | 1900.28 / 1900.28 | 9.44 | 8.89 | 9.44  | Y/Y |  | -0.72 | −Rs 1,587 |
| MAZDOCK | 11-13 | RANGE | LONG | 12:15 | 1900.09 | 13:00 | 1892.02 | SL | 1892.02 / 1892.02 | 10.76 | 8.89 | 10.76  | Y/Y |  | -0.75 | −Rs 1,868 |
| MAZDOCK | 11-25 | RANGE | SHORT | 11:30 | 1810.18 | 11:30 | 1817.75 | SL | 1817.75 / 1817.75 | 10.09 | 8.89 | 10.09  | Y/Y |  | -0.75 | −Rs 1,756 |
| MAZDOCK | 11-25 | RANGE | SHORT | 11:45 | 1811.8 | 13:15 | 1792.55 | TARGET | 1817.97 / 1817.97 | 10.54 | 8.89 | 10.54  | Y/Y | Y | 1.83 | Rs 4,270 |
| MAZDOCK | 11-27 | RANGE | LONG | 13:30 | 1889.07 | 15:00 | 1890.4 | SESSION_END | 1880.76 / 1880.76 | 11.09 | 8.89 | 11.09  | Y/Y |  | 0.12 | Rs 244 |

## Named owner cases

### NIFTY 2026-11-30 (the legacy judge vetoed re-entries 25x)

Legacy re-entry watch that day: 47 SIGNAL rows, 25 vetoed by the AI entry judge, 0 paper trades opened.

Ranges read: 14:45 25821.3–25964.9 (N15 29.28). Breaks: none.

_no trades_

NIFTY 15m bars 2026-11-30 (analysis session):

| bar (IST) | low | high | close |
|---|---|---|---|
| 09:15 | 25730.3 | 25832.45 | 25819.85 |
| 09:30 | 25818.05 | 25864.7 | 25842.5 |
| 09:45 | 25801.15 | 25844.9 | 25805.55 |
| 10:00 | 25751.05 | 25819.85 | 25778.6 |
| 10:15 | 25778.6 | 25839.85 | 25838.15 |
| 10:30 | 25823.6 | 25852.7 | 25824.15 |
| 10:45 | 25821.3 | 25846.3 | 25841.6 |
| 11:00 | 25828.95 | 25859.4 | 25858.85 |
| 11:15 | 25845.4 | 25864.3 | 25856.7 |
| 11:30 | 25841.25 | 25860.5 | 25846.45 |
| 11:45 | 25833.35 | 25860.4 | 25843.3 |
| 12:00 | 25843.7 | 25900 | 25877.1 |
| 12:15 | 25871.95 | 25899.7 | 25895.8 |
| 12:30 | 25879.55 | 25902.25 | 25895.5 |
| 12:45 | 25892.15 | 25928.5 | 25914.55 |
| 13:00 | 25912.7 | 25933.05 | 25930.8 |
| 13:15 | 25930 | 25964 | 25949.55 |
| 13:30 | 25937.2 | 25958.2 | 25956.85 |
| 13:45 | 25944.5 | 25964.9 | 25947.7 |
| 14:00 | 25928.85 | 25954.8 | 25942.9 |
| 14:15 | 25919.25 | 25962.9 | 25927.9 |
| 14:30 | 25914.55 | 25932.3 | 25922.55 |
| 14:45 | 25920.25 | 25957.25 | 25955.5 |
| 15:00 | 25933.8 | 25986.5 | 25971.6 |

### LUPIN 2026-11-30 (owner: range 2092–2106.7, breakout 13:45)

Ranges read: 12:30 2069.3–2106.5 (touches 2/2, N15 12.49). Breaks: 13:45 UP 2106.5.

| sym | day | setup | dir | entry (IST) | entry | exit (IST) | exit | reason | SL / eff. | N15 | cap dist | noise | inside 1L/2L | re-entry | N15 P&L | net |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| LUPIN | 11-30 | RANGE | SHORT | 12:45 | 2103.38 | 13:45 | 2112.75 | SL | 2112.75 / 2112.75 | 12.49 | 9.41 | 12.49  | Y/Y |  | -0.75 | −Rs 2,044 |

### NIFTY 25800CE 2026-12-01 14:11–14:20 (expiry day, 2 lots)

| 15m bar (IST) | open | high | low | close | range |
|---|---|---|---|---|---|
| 13:30 | 132.2 | 145.75 | 109.55 | 109.85 | 36.2 |
| 13:45 | 109.85 | 118.6 | 82.1 | 109.85 | 36.5 |
| 14:00 | 110.65 | 136 | 95.1 | 114.75 | 40.9 |
| 14:15 | 114.75 | 138.6 | 87.7 | 132.05 | 50.9 |
| 14:30 | 132.45 | 191.5 | 129.9 | 151.3 | 61.6 |
| 14:45 | 151.3 | 180.55 | 148.25 | 160.5 | 32.3 |
| 15:00 | 159.55 | 219 | 159.55 | 215.35 | 59.45 |

- premium N15 on bars closed by 14:00: 45.13; cap as premium distance: 1 lot 30.77, 2 lots 15.38 ⇒ 1 lot INSIDE, 2 lots INSIDE the noise
- premium N15 on bars closed by 14:15: 45.20; cap as premium distance: 1 lot 30.77, 2 lots 15.38 ⇒ 1 lot INSIDE, 2 lots INSIDE the noise
- premium N15 on bars closed by 14:30: 46.65; cap as premium distance: 1 lot 30.77, 2 lots 15.38 ⇒ 1 lot INSIDE, 2 lots INSIDE the noise

NIFTY 12-01 replay (cap judged on the CONTRACT premium N15), 1 lot and 2 lots:

| sym | day | setup | dir | entry (IST) | entry | exit (IST) | exit | reason | SL / eff. | N15 | cap dist | noise | inside 1L/2L | re-entry | N15 P&L | net |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| NIFTY | 12-01 | RANGE | LONG | 13:45 | 25876.4 | 15:00 | 25989.7 | SESSION_END | 25840.25 / 25840.25 | 48.2 | 61.54 | 47.82 (prem) | Y/Y |  | 2.35 | Rs 3,614 |
| NIFTY x2 | 12-01 | RANGE | LONG | 13:45 | 25876.4 | 15:00 | 25989.7 | SESSION_END | 25840.25 / 25845.64 | 48.2 | 30.77 | 47.82 (prem) | Y/Y |  | 2.35 | Rs 7,275 |

Ranges read 12-01: 12:45 25864.35–26044.2; breaks: none; refused CAP_INSIDE_NOISE (1 lot) 0.

## Every November trade (shipped rules)

| sym | day | setup | dir | entry (IST) | entry | exit (IST) | exit | reason | SL / eff. | N15 | cap dist | noise | inside 1L/2L | re-entry | N15 P&L | net |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| NIFTY | 11-02 | RANGE | SHORT | 12:15 | 23350.33 | 12:30 | 23286.05 | TARGET | 23379.94 / 23379.94 | 39.48 | 61.54 | 39.48  | n/Y |  | 1.63 | Rs 2,025 |
| NIFTY | 11-02 | RANGE | LONG | 12:45 | 23292.02 | 13:00 | 23262.25 | SL | 23262.25 / 23262.25 | 39.69 | 61.54 | 39.69  | n/Y | Y | -0.75 | −Rs 1,027 |
| NIFTY | 11-02 | TREND_PULLBACK | SHORT | 14:15 | 23281.5 | 14:30 | 23301 | SL | 23301 / 23301 | 37.8 | 61.54 | 37.8  | n/Y | Y | -0.52 | −Rs 694 |
| NIFTY | 11-03 | RANGE | SHORT | 12:45 | 23688.5 | 13:15 | 23719.55 | SL | 23719.55 / 23719.55 | 41.39 | 61.54 | 41.39  | n/Y |  | -0.75 | −Rs 1,069 |
| NIFTY | 11-04 | RANGE | LONG | 12:00 | 23763.8 | 13:15 | 23868.45 | TARGET | 23727.83 / 23727.83 | 63.04 | 61.54 | 63.04  | Y/Y |  | 1.66 | Rs 3,335 |
| NIFTY | 11-09 | RANGE | SHORT | 14:00 | 24951.4 | 14:15 | 24999.7 | SL | 24999.7 / 24999.7 | 64.39 | 61.54 | 64.39  | Y/Y |  | -0.75 | −Rs 1,630 |
| NIFTY | 11-11 | RANGE | LONG | 12:15 | 25324.15 | 12:15 | 25297.22 | SL | 25297.22 / 25297.22 | 45.37 | 61.54 | 45.37  | n/Y |  | -0.59 | −Rs 936 |
| NIFTY | 11-11 | TREND_PULLBACK | SHORT | 12:45 | 25298.75 | 15:00 | 25125.8 | SESSION_END | 25342.9 / 25342.9 | 46 | 61.54 | 46  | n/Y | Y | 3.76 | Rs 5,550 |
| NIFTY | 11-13 | RANGE | LONG | 13:45 | 25085.93 | 14:15 | 25060.95 | SL | 25060.95 / 25060.95 | 33.3 | 61.54 | 33.3  | n/Y |  | -0.75 | −Rs 873 |
| NIFTY | 11-16 | RANGE | SHORT | 11:45 | 25251.96 | 12:00 | 25287.03 | SL | 25287.03 / 25287.03 | 46.76 | 61.54 | 46.76  | n/Y |  | -0.75 | −Rs 1,201 |
| NIFTY | 11-18 | RANGE | LONG | 12:15 | 25219.7 | 12:30 | 25179.5 | SL | 25179.5 / 25179.5 | 53.6 | 61.54 | 53.6  | n/Y |  | -0.75 | −Rs 1,367 |
| NIFTY | 11-19 | RANGE | SHORT | 13:45 | 25388.86 | 14:00 | 25415.23 | SL | 25415.23 / 25415.23 | 35.16 | 61.54 | 35.16  | n/Y |  | -0.75 | −Rs 918 |
| NIFTY | 11-20 | RANGE | SHORT | 14:00 | 25745.05 | 14:00 | 25766.2 | RANGE_BREAK | 25767.89 / 25767.89 | 42.17 | 61.54 | 42.17  | n/Y |  | -0.5 | −Rs 749 |
| NIFTY | 11-23 | RANGE | LONG | 11:45 | 25536.64 | 12:45 | 25477.58 | SL | 25477.58 / 25477.58 | 78.75 | 61.54 | 78.75  | Y/Y |  | -0.75 | −Rs 1,980 |
| NIFTY | 11-26 | RANGE | LONG | 13:00 | 25880.54 | 13:00 | 25834.53 | SL | 25834.53 / 25834.53 | 61.34 | 61.54 | 61.34  | n/Y |  | -0.75 | −Rs 1,556 |
| NIFTY | 11-26 | TREND_PULLBACK | SHORT | 13:15 | 25848 | 14:30 | 25892.17 | SL | 25892.17 / 25892.17 | 53.21 | 61.54 | 53.21  | n/Y | Y | -0.83 | −Rs 1,496 |
| NIFTY | 11-27 | RANGE | LONG | 10:30 | 25801 | 10:30 | 25768.42 | SL | 25768.42 / 25768.42 | 64.57 | 61.54 | 64.57  | Y/Y |  | -0.5 | −Rs 1,120 |
| NIFTY | 11-27 | RANGE | LONG | 12:30 | 25681.04 | 13:15 | 25647.2 | RANGE_BREAK | 25638.47 / 25638.47 | 56.77 | 61.54 | 56.77  | n/Y | Y | -0.6 | −Rs 1,161 |
| BANKNIFTY | 11-02 | RANGE | LONG | 11:30 | 54802.04 | 11:45 | 54724.68 | SL | 54724.68 / 54724.68 | 103.15 | 133.33 | 103.15  | n/Y |  | -0.75 | −Rs 1,221 |
| BANKNIFTY | 11-02 | RANGE | SHORT | 12:15 | 54957.54 | 13:00 | 54764.68 | TARGET | 55040.67 / 55040.67 | 110.83 | 133.33 | 110.83  | n/Y | Y | 1.74 | Rs 2,826 |
| BANKNIFTY | 11-02 | TREND_PULLBACK | SHORT | 14:15 | 54713.6 | 14:30 | 54804.89 | SL | 54804.89 / 54804.89 | 102.58 | 133.33 | 102.58  | n/Y | Y | -0.89 | −Rs 1,430 |
| BANKNIFTY | 11-03 | RANGE | LONG | 12:15 | 55435.58 | 12:45 | 55587.83 | TARGET | 55352.54 / 55352.54 | 110.72 | 133.33 | 110.72  | n/Y |  | 1.38 | Rs 2,218 |
| BANKNIFTY | 11-03 | RANGE | SHORT | 13:00 | 55587.8 | 13:15 | 55652.71 | SL | 55652.71 / 55652.71 | 98.52 | 133.33 | 98.52  | n/Y | Y | -0.66 | −Rs 1,035 |
| BANKNIFTY | 11-03 | TREND_PULLBACK | LONG | 13:45 | 55606.6 | 14:15 | 55512.04 | SL | 55512.04 / 55512.04 | 104.09 | 133.33 | 104.09  | n/Y | Y | -0.91 | −Rs 1,479 |
| BANKNIFTY | 11-04 | RANGE | LONG | 11:45 | 55544.4 | 13:30 | 55778.66 | TARGET | 55423.46 / 55423.46 | 173.88 | 133.33 | 173.88  | Y/Y |  | 1.35 | Rs 3,446 |
| BANKNIFTY | 11-04 | TREND_PULLBACK | LONG | 13:45 | 55815.55 | 14:00 | 55735.89 | SL | 55735.89 / 55735.89 | 120.32 | 133.33 | 120.32  | n/Y | Y | -0.66 | −Rs 1,256 |
| BANKNIFTY | 11-09 | RANGE | SHORT | 14:15 | 59440.6 | 14:30 | 59530.7 | RANGE_BREAK | 59564.5 / 59564.5 | 165.2 | 133.33 | 165.2  | Y/Y |  | -0.55 | −Rs 1,413 |
| BANKNIFTY | 11-11 | RANGE | LONG | 14:45 | 60643.2 | 15:00 | 60510.44 | SL | 60510.44 / 60510.44 | 177.02 | 133.33 | 177.02  | Y/Y |  | -0.75 | −Rs 2,053 |
| BANKNIFTY | 11-13 | RANGE | LONG | 12:00 | 60977.41 | 12:00 | 60884.52 | SL | 60884.52 / 60884.52 | 123.86 | 133.33 | 123.86  | n/Y |  | -0.75 | −Rs 1,456 |
| BANKNIFTY | 11-13 | TREND_PULLBACK | SHORT | 14:15 | 60943.3 | 14:30 | 60997.35 | SL | 60997.35 / 60997.35 | 101.8 | 133.33 | 101.8  | n/Y | Y | -0.53 | −Rs 874 |
| BANKNIFTY | 11-16 | RANGE | LONG | 14:00 | 61320.67 | 15:00 | 61413.45 | SESSION_END | 61234.37 / 61234.37 | 115.07 | 133.33 | 115.07  | n/Y |  | 0.81 | Rs 1,325 |
| BANKNIFTY | 11-18 | RANGE | LONG | 12:45 | 62019.25 | 13:00 | 61886.95 | SL | 61886.95 / 61886.95 | 176.4 | 133.33 | 176.4  | Y/Y |  | -0.75 | −Rs 2,046 |
| BANKNIFTY | 11-26 | RANGE | LONG | 13:00 | 63768.27 | 13:30 | 63638.31 | SL | 63638.31 / 63638.31 | 173.29 | 133.33 | 173.29  | Y/Y |  | -0.75 | −Rs 2,012 |
| BANKNIFTY | 11-27 | RANGE | LONG | 13:15 | 63204.4 | 15:00 | 63080.51 | SL | 63080.51 / 63080.51 | 165.18 | 133.33 | 165.18  | Y/Y |  | -0.75 | −Rs 1,921 |
| SENSEX | 11-02 | RANGE | LONG | 12:30 | 75345.48 | 12:30 | 75249.06 | SL | 75249.06 / 75249.06 | 128.56 | 200 | 128.56  | n/Y |  | -0.75 | −Rs 1,024 |
| SENSEX | 11-03 | RANGE | SHORT | 13:00 | 76626.88 | 13:15 | 76705.87 | SL | 76705.87 / 76705.87 | 105.31 | 200 | 105.31  | n/Y |  | -0.75 | −Rs 850 |
| SENSEX | 11-04 | RANGE | LONG | 11:45 | 76866.03 | 11:45 | 76769.02 | RANGE_BREAK | 76721.15 / 76721.15 | 202.61 | 200 | 202.61  | Y/Y |  | -0.48 | −Rs 1,030 |
| SENSEX | 11-06 | RANGE | SHORT | 13:00 | 80029.76 | 13:15 | 80178.62 | SL | 80178.62 / 80178.62 | 198.48 | 200 | 198.48  | n/Y |  | -0.75 | −Rs 1,548 |
| SENSEX | 11-09 | RANGE | SHORT | 13:45 | 80849.4 | 14:00 | 80998.3 | SL | 80998.3 / 80998.3 | 198.53 | 200 | 198.53  | n/Y |  | -0.75 | −Rs 1,549 |
| SENSEX | 11-11 | RANGE | LONG | 12:15 | 82143.5 | 12:15 | 82097.49 | RANGE_BREAK | 82062.05 / 82062.05 | 153.95 | 200 | 153.95  | n/Y |  | -0.3 | −Rs 522 |
| SENSEX | 11-11 | TREND_PULLBACK | SHORT | 12:45 | 82064.36 | 15:00 | 81503.85 | SESSION_END | 82216.6 / 82216.6 | 155.16 | 200 | 155.16  | n/Y | Y | 3.61 | Rs 5,535 |
| SENSEX | 11-13 | RANGE | LONG | 13:45 | 81386.6 | 14:15 | 81310.88 | SL | 81310.88 / 81310.88 | 100.97 | 200 | 100.97  | n/Y |  | -0.75 | −Rs 819 |
| SENSEX | 11-16 | RANGE | SHORT | 12:00 | 82049.68 | 12:00 | 82169.83 | SL | 82169.83 / 82169.83 | 160.21 | 200 | 160.21  | n/Y |  | -0.75 | −Rs 1,262 |
| SENSEX | 11-18 | RANGE | LONG | 12:15 | 82023 | 12:30 | 81898.3 | SL | 81898.3 / 81898.3 | 166.27 | 200 | 166.27  | n/Y |  | -0.75 | −Rs 1,308 |
| SENSEX | 11-19 | RANGE | SHORT | 13:45 | 82579.98 | 14:00 | 82663.83 | SL | 82663.83 / 82663.83 | 111.81 | 200 | 111.81  | n/Y |  | -0.75 | −Rs 900 |
| SENSEX | 11-23 | RANGE | LONG | 11:45 | 83074.46 | 12:15 | 82930.03 | RANGE_BREAK | 82882.25 / 82882.25 | 256.28 | 200 | 256.28  | Y/Y |  | -0.56 | −Rs 1,505 |
| SENSEX | 11-26 | RANGE | LONG | 13:00 | 84247.58 | 13:00 | 84093.83 | SL | 84093.83 / 84093.83 | 205.01 | 200 | 205.01  | Y/Y |  | -0.75 | −Rs 1,598 |
| SENSEX | 11-26 | TREND_PULLBACK | SHORT | 13:15 | 84102.93 | 14:30 | 84284.4 | SL | 84284.4 / 84284.4 | 176.14 | 200 | 176.14  | n/Y | Y | -1.03 | −Rs 1,875 |
| SENSEX | 11-27 | RANGE | LONG | 12:30 | 83596.63 | 13:15 | 83490.83 | RANGE_BREAK | 83456.56 / 83456.56 | 186.77 | 200 | 186.77  | n/Y |  | -0.57 | −Rs 1,119 |
| CRUDEOIL | 11-02 | RANGE | SHORT | 13:00 | 9589.8 | 14:00 | 9523.48 | TARGET | 9608.4 / 9608.4 | 24.79 | 40 | 24.79  | n/Y |  | 2.68 | Rs 3,255 |
| CRUDEOIL | 11-02 | RANGE | LONG | 14:15 | 9529 | 14:30 | 9503.54 | SL | 9503.54 / 9503.54 | 34.93 | 40 | 34.93  | n/Y | Y | -0.73 | −Rs 1,327 |
| CRUDEOIL | 11-03 | RANGE | SHORT | 14:45 | 9307.43 | 15:15 | 9254.23 | TARGET | 9339.15 / 9339.15 | 42.29 | 40 | 42.29  | Y/Y |  | 1.26 | Rs 2,600 |
| CRUDEOIL | 11-04 | RANGE | LONG | 14:30 | 9085.32 | 14:45 | 9048.36 | SL | 9048.36 / 9048.36 | 49.29 | 40 | 49.29  | Y/Y |  | -0.75 | −Rs 1,901 |
| CRUDEOIL | 11-05 | RANGE | SHORT | 12:45 | 8272 | 12:45 | 8297.47 | SL | 8297.47 / 8297.47 | 34.93 | 40 | 34.93  | n/Y |  | -0.73 | −Rs 1,327 |
| CRUDEOIL | 11-05 | TREND_PULLBACK | LONG | 13:30 | 8305 | 19:15 | 8414.02 | TRAIL | 8260.11 / 8265 | 39.79 | 40 | 39.79  | n/Y | Y | 2.74 | Rs 5,388 |
| CRUDEOIL | 11-06 | RANGE | LONG | 13:15 | 8581.57 | 13:15 | 8562 | RANGE_BREAK | 8552.86 / 8552.86 | 38.29 | 40 | 38.29  | n/Y |  | -0.51 | −Rs 1,032 |
| CRUDEOIL | 11-09 | RANGE | SHORT | 13:30 | 8505.43 | 14:00 | 8412.83 | TARGET | 8534.15 / 8534.15 | 38.29 | 40 | 38.29  | n/Y |  | 2.42 | Rs 4,568 |
| CRUDEOIL | 11-11 | RANGE | LONG | 12:45 | 8089.82 | 14:00 | 8072.36 | SL | 8072.36 / 8072.36 | 23.29 | 40 | 23.29  | n/Y |  | -0.75 | −Rs 927 |
| CRUDEOIL | 11-11 | RANGE | LONG | 14:15 | 8073.16 | 14:30 | 8051.68 | SL | 8051.68 / 8051.68 | 28.64 | 40 | 28.64  | n/Y | Y | -0.75 | −Rs 1,127 |
| CRUDEOIL | 11-11 | RANGE | SHORT | 15:30 | 8160.79 | 15:30 | 8188.43 | SL | 8188.43 / 8188.43 | 36.86 | 40 | 36.86  | n/Y | Y | -0.75 | −Rs 1,435 |
| CRUDEOIL | 11-11 | TREND_PULLBACK | LONG | 15:45 | 8173 | 16:30 | 8150.5 | SL | 8150.5 / 8150.5 | 39 | 40 | 39  | n/Y | Y | -0.58 | −Rs 1,178 |
| CRUDEOIL | 11-13 | RANGE | SHORT | 11:00 | 8332.22 | 11:30 | 8355.57 | SL | 8355.57 / 8355.57 | 31.14 | 40 | 31.14  | n/Y |  | -0.75 | −Rs 1,221 |
| CRUDEOIL | 11-13 | TREND_PULLBACK | LONG | 11:45 | 8359 | 13:15 | 8339.57 | TRAIL | 8327.86 / 8327.86 | 24.29 | 40 | 24.29  | n/Y | Y | -0.8 | −Rs 1,025 |
| CRUDEOIL | 11-13 | TREND_PULLBACK | LONG | 17:00 | 8343 | 19:00 | 8323.47 | SL | 8323.47 / 8323.47 | 33.07 | 40 | 33.07  | n/Y | Y | -0.59 | −Rs 1,030 |
| CRUDEOIL | 11-16 | RANGE | LONG | 14:15 | 8320 | 14:30 | 8298.25 | SL | 8298.25 / 8298.25 | 33.5 | 40 | 33.5  | n/Y |  | -0.65 | −Rs 1,141 |
| CRUDEOIL | 11-16 | RANGE | LONG | 14:45 | 8297.22 | 15:00 | 8269.57 | SL | 8269.57 / 8269.57 | 36.86 | 40 | 36.86  | n/Y | Y | -0.75 | −Rs 1,435 |
| CRUDEOIL | 11-16 | RANGE | LONG | 17:15 | 8275.22 | 17:15 | 8247.57 | SL | 8247.57 / 8247.57 | 36.86 | 40 | 36.86  | n/Y | Y | -0.75 | −Rs 1,435 |
| CRUDEOIL | 11-16 | RANGE | LONG | 19:00 | 8233.45 | 19:30 | 8211.11 | SL | 8211.11 / 8211.11 | 29.79 | 40 | 29.79  | n/Y | Y | -0.75 | −Rs 1,170 |
| CRUDEOIL | 11-17 | RANGE | LONG | 12:30 | 7947 | 12:30 | 7932 | SL | 7932 / 7932 | 20 | 40 | 20  | n/n |  | -0.75 | −Rs 804 |
| CRUDEOIL | 11-17 | RANGE | LONG | 12:45 | 7947.18 | 13:00 | 7985.93 | TARGET | 7931.65 / 7931.65 | 20.71 | 40 | 20.71  | n/Y | Y | 1.87 | Rs 1,880 |
| CRUDEOIL | 11-17 | RANGE | SHORT | 13:45 | 7986.55 | 14:15 | 8000 | RANGE_BREAK | 8005.9 / 8005.9 | 25.79 | 40 | 25.79  | n/Y | Y | -0.52 | −Rs 726 |
| CRUDEOIL | 11-17 | TREND_PULLBACK | LONG | 16:00 | 8027 | 22:30 | 8057.95 | TRAIL | 7977.75 / 7987 | 30.5 | 40 | 30.5  | n/Y | Y | 1.01 | Rs 1,491 |
| CRUDEOIL | 11-18 | RANGE | LONG | 11:30 | 7912.02 | 11:45 | 7893.97 | SL | 7893.97 / 7893.97 | 24.07 | 40 | 24.07  | n/Y |  | -0.75 | −Rs 956 |
| CRUDEOIL | 11-18 | TREND_PULLBACK | SHORT | 13:30 | 7893 | 15:00 | 7913.83 | TRAIL | 7920.15 / 7920.15 | 28.29 | 40 | 28.29  | n/Y | Y | -0.74 | −Rs 1,095 |
| CRUDEOIL | 11-18 | TREND_PULLBACK | SHORT | 20:15 | 7900 | 20:30 | 7925.11 | SL | 7925.11 / 7925.11 | 38.21 | 40 | 38.21  | n/Y | Y | -0.66 | −Rs 1,308 |
| CRUDEOIL | 11-19 | RANGE | SHORT | 11:30 | 7789.73 | 14:30 | 7811.54 | SL | 7811.54 / 7811.54 | 29.07 | 40 | 29.07  | n/Y |  | -0.75 | −Rs 1,143 |
| CRUDEOIL | 11-19 | TREND_PULLBACK | LONG | 15:45 | 7813 | 16:15 | 7779.68 | SL | 7779.68 / 7779.68 | 34.64 | 40 | 34.64  | n/Y | Y | -0.96 | −Rs 1,718 |
| CRUDEOIL | 11-20 | RANGE | LONG | 13:15 | 7693.61 | 13:45 | 7670.79 | SL | 7670.79 / 7670.79 | 30.43 | 40 | 30.43  | n/Y |  | -0.75 | −Rs 1,194 |
| CRUDEOIL | 11-23 | RANGE | LONG | 14:00 | 7716.97 | 16:15 | 7693.07 | SL | 7693.07 / 7693.07 | 31.86 | 40 | 31.86  | n/Y |  | -0.75 | −Rs 1,248 |
| CRUDEOIL | 11-24 | RANGE | LONG | 21:15 | 7473.09 | 21:15 | 7442.82 | SL | 7442.82 / 7442.82 | 40.36 | 40 | 40.36  | Y/Y |  | -0.75 | −Rs 1,566 |
| CRUDEOIL | 11-25 | RANGE | LONG | 12:15 | 7468.43 | 12:15 | 7455 | RANGE_BREAK | 7449.15 / 7449.15 | 25.71 | 40 | 25.71  | n/Y |  | -0.52 | −Rs 725 |
| CRUDEOIL | 11-26 | RANGE | LONG | 14:30 | 7762.48 | 14:30 | 7731.04 | SL | 7731.04 / 7731.04 | 41.93 | 40 | 41.93  | Y/Y |  | -0.75 | −Rs 1,624 |
| CRUDEOIL | 11-26 | TREND_PULLBACK | SHORT | 15:00 | 7743 | 15:30 | 7767.57 | SL | 7767.57 / 7767.57 | 31.14 | 40 | 31.14  | n/Y | Y | -0.79 | −Rs 1,281 |
| CRUDEOIL | 11-27 | RANGE | LONG | 13:45 | 8001.41 | 14:30 | 7979.18 | SL | 7979.18 / 7979.18 | 29.64 | 40 | 29.64  | n/Y |  | -0.75 | −Rs 1,165 |
| CRUDEOIL | 11-27 | RANGE | LONG | 16:15 | 7965.73 | 16:15 | 7942.54 | SL | 7942.54 / 7942.54 | 30.93 | 40 | 30.93  | n/Y | Y | -0.75 | −Rs 1,212 |
| CRUDEOIL | 11-27 | RANGE | LONG | 16:30 | 7947.54 | 18:00 | 7921.93 | SL | 7921.93 / 7921.93 | 34.14 | 40 | 34.14  | n/Y | Y | -0.75 | −Rs 1,333 |
| CRUDEOIL | 11-27 | TREND_PULLBACK | SHORT | 18:45 | 7891 | 23:45 | 7736 | SESSION_END | 7953.47 / 7931 | 28.93 | 40 | 28.93  | n/Y | Y | 5.36 | Rs 7,684 |
| CRUDEOIL | 11-30 | RANGE | LONG | 11:00 | 7823.27 | 11:30 | 7807.47 | SL | 7807.47 / 7807.47 | 21.07 | 40 | 21.07  | n/Y |  | -0.75 | −Rs 843 |
| CRUDEOIL | 11-30 | RANGE | LONG | 11:45 | 7823.3 | 12:15 | 7807.4 | SL | 7807.4 / 7807.4 | 21.21 | 40 | 21.21  | n/Y | Y | -0.75 | −Rs 848 |
| CRUDEOIL | 11-30 | RANGE | LONG | 12:45 | 7807 | 12:45 | 7792 | SL | 7792 / 7792 | 20 | 40 | 20  | n/n | Y | -0.75 | −Rs 803 |
| CRUDEOIL | 11-30 | TREND_PULLBACK | SHORT | 13:15 | 7785 | 15:00 | 7813.72 | SL | 7813.72 / 7813.72 | 23.43 | 40 | 23.43  | n/Y | Y | -1.23 | −Rs 1,488 |
| GOLD | 11-04 | RANGE | SHORT | 10:45 | 139877.72 | 10:45 | 140130.57 | SL | 140130.57 / 140130.57 | 337.14 | 400 | 337.14  | n/Y |  | -0.75 | −Rs 1,323 |
| GOLD | 11-05 | RANGE | LONG | 10:45 | 145488 | 10:45 | 145265.68 | SL | 145265.68 / 145265.68 | 402.64 | 400 | 402.64  | Y/Y |  | -0.55 | −Rs 1,171 |
| GOLD | 11-06 | RANGE | SHORT | 13:15 | 142076.38 | 13:45 | 142297.25 | SL | 142297.25 / 142297.25 | 294.5 | 400 | 294.5  | n/Y |  | -0.75 | −Rs 1,163 |
| GOLD | 11-06 | TREND_PULLBACK | LONG | 15:45 | 142201 | 18:30 | 142106.94 | TRAIL | 141999.68 / 141999.68 | 300.64 | 400 | 300.64  | n/Y | Y | -0.31 | −Rs 530 |
| GOLD | 11-06 | TREND_PULLBACK | LONG | 21:45 | 142208 | 23:00 | 141970.04 | SL | 141970.04 / 141970.04 | 359.93 | 400 | 359.93  | n/Y | Y | -0.66 | −Rs 1,249 |
| GOLD | 11-09 | RANGE | LONG | 11:45 | 143919.16 | 11:45 | 143798 | RANGE_BREAK | 143774.68 / 143774.68 | 192.64 | 400 | 192.64  | n/n |  | -0.63 | −Rs 666 |
| GOLD | 11-09 | TREND_PULLBACK | SHORT | 12:15 | 143691 | 16:45 | 143607.43 | TRAIL | 143988.14 / 143988.14 | 234.29 | 400 | 234.29  | n/Y | Y | 0.36 | Rs 357 |
| GOLD | 11-09 | TREND_PULLBACK | SHORT | 18:00 | 143850 | 18:30 | 143958.04 | SL | 143958.04 / 143958.04 | 174.07 | 400 | 174.07  | n/n | Y | -0.62 | −Rs 600 |
| GOLD | 11-09 | TREND_PULLBACK | SHORT | 20:15 | 143760 | 21:30 | 143981.64 | SL | 143981.64 / 143981.64 | 221.29 | 400 | 221.29  | n/Y | Y | -1 | −Rs 1,167 |
| GOLD | 11-11 | RANGE | SHORT | 12:45 | 141907.84 | 14:15 | 141585.06 | TARGET | 142058.32 / 142058.32 | 200.64 | 400 | 200.64  | n/Y |  | 1.61 | Rs 1,551 |
| GOLD | 11-11 | RANGE | LONG | 16:00 | 141304.18 | 17:15 | 141189.64 | SL | 141189.64 / 141189.64 | 152.71 | 400 | 152.71  | n/n | Y | -0.75 | −Rs 632 |
| GOLD | 11-12 | RANGE | LONG | 12:30 | 138464.88 | 13:45 | 138267.25 | SL | 138267.25 / 138267.25 | 263.5 | 400 | 263.5  | n/Y |  | -0.75 | −Rs 1,047 |
| GOLD | 11-13 | RANGE | LONG | 11:15 | 136953.29 | 11:15 | 136754.43 | SL | 136754.43 / 136754.43 | 265.14 | 400 | 265.14  | n/Y |  | -0.75 | −Rs 1,053 |
| GOLD | 11-13 | RANGE | LONG | 11:30 | 136905 | 11:30 | 136749.25 | SL | 136749.25 / 136749.25 | 275.5 | 400 | 275.5  | n/Y | Y | -0.57 | −Rs 838 |
| GOLD | 11-13 | RANGE | LONG | 12:15 | 136570 | 16:45 | 136392.54 | SL | 136392.54 / 136392.54 | 284.93 | 400 | 284.93  | n/Y | Y | -0.62 | −Rs 946 |
| GOLD | 11-13 | TREND_PULLBACK | SHORT | 18:30 | 136406 | 19:00 | 136639.56 | SL | 136639.56 / 136639.56 | 195.64 | 400 | 195.64  | n/n | Y | -1.19 | −Rs 1,226 |
| GOLD | 11-16 | RANGE | LONG | 11:15 | 135372.16 | 11:15 | 135191.68 | SL | 135191.68 / 135191.68 | 240.64 | 400 | 240.64  | n/Y |  | -0.75 | −Rs 961 |
| GOLD | 11-16 | TREND_PULLBACK | SHORT | 17:15 | 135285 | 20:00 | 135375.05 | TRAIL | 135422.25 / 135422.25 | 220.5 | 400 | 220.5  | n/Y | Y | -0.41 | −Rs 509 |
| GOLD | 11-16 | TREND_PULLBACK | SHORT | 20:45 | 135140 | 23:45 | 134550 | SESSION_END | 135456.29 / 135456.29 | 288.57 | 400 | 288.57  | n/Y | Y | 2.04 | Rs 2,886 |
| GOLD | 11-17 | RANGE | LONG | 14:45 | 134274 | 15:30 | 134197.11 | SL | 134197.11 / 134197.11 | 183.79 | 400 | 183.79  | n/n |  | -0.42 | −Rs 444 |
| GOLD | 11-17 | TREND_PULLBACK | SHORT | 18:45 | 134276 | 20:00 | 134384.39 | SL | 134384.39 / 134384.39 | 190.79 | 400 | 190.79  | n/n | Y | -0.57 | −Rs 601 |
| GOLD | 11-18 | RANGE | LONG | 13:30 | 131012.72 | 13:45 | 130854.57 | SL | 130854.57 / 130854.57 | 210.86 | 400 | 210.86  | n/Y |  | -0.75 | −Rs 849 |
| GOLD | 11-18 | RANGE | LONG | 16:30 | 130958.07 | 16:30 | 130841 | RANGE_BREAK | 130783.86 / 130783.86 | 232.29 | 400 | 232.29  | n/Y | Y | -0.5 | −Rs 644 |
| GOLD | 11-18 | TREND_PULLBACK | SHORT | 18:45 | 130858 | 19:00 | 131041.4 | SL | 131041.4 / 131041.4 | 282.79 | 400 | 282.79  | n/Y | Y | -0.65 | −Rs 975 |
| GOLD | 11-19 | RANGE | LONG | 14:00 | 129221.05 | 17:15 | 129013.9 | SL | 129013.9 / 129013.9 | 276.21 | 400 | 276.21  | n/Y |  | -0.75 | −Rs 1,094 |
| GOLD | 11-20 | RANGE | SHORT | 11:30 | 122773.86 | 11:30 | 123173.86 | CAP_STOP | 123332.29 / 123173.86 | 744.57 | 400 | 744.57  | Y/Y |  | -0.54 | −Rs 2,056 |
| GOLD | 11-23 | RANGE | SHORT | 12:15 | 125097.64 | 12:30 | 125325 | RANGE_BREAK | 125332.72 / 125332.72 | 313.43 | 400 | 313.43  | n/Y |  | -0.73 | −Rs 1,194 |
| GOLD | 11-24 | RANGE | LONG | 19:15 | 124460 | 20:30 | 124226.82 | SL | 124226.82 / 124226.82 | 350.36 | 400 | 350.36  | n/Y |  | -0.67 | −Rs 1,223 |
| GOLD | 11-25 | RANGE | LONG | 11:00 | 121482.23 | 11:00 | 121277.54 | SL | 121277.54 / 121277.54 | 272.93 | 400 | 272.93  | n/Y |  | -0.75 | −Rs 1,081 |
| GOLD | 11-26 | RANGE | SHORT | 14:15 | 122666.5 | 15:30 | 122215.4 | TARGET | 122947 / 122947 | 374 | 400 | 374  | n/Y |  | 1.21 | Rs 2,194 |
| GOLD | 11-26 | RANGE | LONG | 15:45 | 122238.5 | 15:45 | 122057 | SL | 122057 / 122057 | 242 | 400 | 242  | n/Y | Y | -0.75 | −Rs 965 |
| GOLD | 11-26 | TREND_PULLBACK | SHORT | 17:00 | 122066 | 17:30 | 122364.88 | SL | 122364.88 / 122364.88 | 368.79 | 400 | 368.79  | n/Y | Y | -0.81 | −Rs 1,551 |
| GOLD | 11-27 | RANGE | LONG | 16:45 | 125699.25 | 17:15 | 125485.5 | SL | 125485.5 / 125485.5 | 285 | 400 | 285  | n/Y |  | -0.75 | −Rs 1,126 |
| GOLD | 11-27 | RANGE | LONG | 18:15 | 125322.63 | 18:45 | 125104.75 | SL | 125104.75 / 125104.75 | 290.5 | 400 | 290.5  | n/Y | Y | -0.75 | −Rs 1,147 |
| GOLD | 11-30 | RANGE | LONG | 11:00 | 125294.77 | 11:00 | 125058.47 | SL | 125058.47 / 125058.47 | 315.07 | 400 | 315.07  | n/Y |  | -0.75 | −Rs 1,239 |
| LUPIN | 11-02 | RANGE | LONG | 12:45 | 2017.38 | 13:00 | 2010.54 | SL | 2010.54 / 2010.54 | 9.11 | 9.41 | 9.11  | n/Y |  | -0.75 | −Rs 1,507 |
| LUPIN | 11-03 | RANGE | LONG | 14:15 | 1992.3 | 15:00 | 2003.1 | SESSION_END | 1986.9 / 1986.9 | 7.21 | 9.41 | 7.21  | n/Y |  | 1.5 | Rs 2,237 |
| LUPIN | 11-05 | RANGE | LONG | 12:15 | 1968.28 | 14:00 | 1986.19 | TARGET | 1958.45 / 1958.87 | 13.11 | 9.41 | 13.11  | Y/Y |  | 1.37 | Rs 3,745 |
| LUPIN | 11-05 | RANGE | SHORT | 14:15 | 1989 | 15:00 | 1983 | SESSION_END | 1993.8 / 1993.8 | 8.79 | 9.41 | 8.79  | n/Y | Y | 0.68 | Rs 1,218 |
| LUPIN | 11-06 | RANGE | SHORT | 13:45 | 1985.72 | 13:45 | 1989.26 | SL | 1989.26 / 1989.26 | 4.71 | 9.41 | 4.71  | n/Y |  | -0.75 | −Rs 806 |
| LUPIN | 11-09 | RANGE | LONG | 13:45 | 2004.12 | 14:30 | 2022.07 | TARGET | 1998.66 / 1998.66 | 7.28 | 9.41 | 7.28  | n/Y |  | 2.47 | Rs 3,754 |
| LUPIN | 11-09 | RANGE | SHORT | 14:45 | 2023 | 15:00 | 2019 | SESSION_END | 2027.61 / 2027.61 | 6.81 | 9.41 | 6.81  | n/Y | Y | 0.59 | Rs 794 |
| LUPIN | 11-11 | RANGE | SHORT | 13:15 | 2012.9 | 14:00 | 2017.1 | SL | 2017.1 / 2017.1 | 5.6 | 9.41 | 5.6  | n/Y |  | -0.75 | −Rs 946 |
| LUPIN | 11-11 | TREND_PULLBACK | LONG | 14:15 | 2014.5 | 14:45 | 2012.12 | SL | 2012.12 / 2012.12 | 4.36 | 9.41 | 4.36  | n/n | Y | -0.55 | −Rs 560 |
| LUPIN | 11-13 | RANGE | LONG | 11:30 | 2018.53 | 11:45 | 2014.55 | SL | 2014.55 / 2014.55 | 5.3 | 9.41 | 5.3  | n/Y |  | -0.75 | −Rs 900 |
| LUPIN | 11-17 | RANGE | LONG | 13:15 | 1954.82 | 14:30 | 1951.9 | RANGE_BREAK | 1950.56 / 1950.56 | 5.68 | 9.41 | 5.68  | n/Y |  | -0.51 | −Rs 675 |
| LUPIN | 11-18 | RANGE | SHORT | 12:45 | 1962.35 | 13:30 | 1968.81 | SL | 1968.81 / 1968.81 | 8.61 | 9.41 | 8.61  | n/Y |  | -0.75 | −Rs 1,426 |
| LUPIN | 11-19 | RANGE | SHORT | 13:00 | 1991.5 | 13:30 | 1994.18 | SL | 1994.18 / 1994.18 | 5.36 | 9.41 | 5.36  | n/Y |  | -0.5 | −Rs 624 |
| LUPIN | 11-19 | TREND_PULLBACK | LONG | 13:45 | 1992 | 15:00 | 1990.1 | SESSION_END | 1989.51 / 1989.51 | 3.99 | 9.41 | 3.99  | n/n | Y | -0.48 | −Rs 458 |
| LUPIN | 11-20 | RANGE | SHORT | 13:15 | 2005.52 | 13:15 | 2008.5 | RANGE_BREAK | 2009.97 / 2009.97 | 5.94 | 9.41 | 5.94  | n/Y |  | -0.5 | −Rs 687 |
| LUPIN | 11-23 | RANGE | LONG | 13:00 | 1983.5 | 13:30 | 1980 | RANGE_BREAK | 1979 / 1979 | 6.01 | 9.41 | 6.01  | n/Y |  | -0.58 | −Rs 798 |
| LUPIN | 11-23 | TREND_PULLBACK | SHORT | 13:45 | 1980 | 15:00 | 1980.2 | SESSION_END | 1984.58 / 1984.58 | 5.16 | 9.41 | 5.16  | n/Y | Y | -0.04 | −Rs 98 |
| LUPIN | 11-30 | RANGE | SHORT | 12:45 | 2103.38 | 13:45 | 2112.75 | SL | 2112.75 / 2112.75 | 12.49 | 9.41 | 12.49  | Y/Y |  | -0.75 | −Rs 2,044 |
| MAZDOCK | 11-03 | RANGE | LONG | 12:45 | 1807.26 | 13:30 | 1798.2 | RANGE_BREAK | 1794.48 / 1794.48 | 17.04 | 17.78 | 17.04  | n/Y |  | -0.53 | −Rs 1,069 |
| MAZDOCK | 11-04 | RANGE | LONG | 11:30 | 1802.41 | 13:00 | 1819.5 | TARGET | 1793.38 / 1793.38 | 12.04 | 17.78 | 12.04  | n/Y |  | 1.42 | Rs 1,869 |
| MAZDOCK | 11-04 | RANGE | SHORT | 13:15 | 1819 | 13:15 | 1825.2 | SL | 1825.2 / 1825.2 | 8.99 | 17.78 | 8.99  | n/Y | Y | -0.69 | −Rs 747 |
| MAZDOCK | 11-05 | RANGE | LONG | 13:30 | 1842.8 | 15:00 | 1839.23 | SL | 1839.23 / 1839.23 | 6.14 | 17.78 | 6.14  | n/n |  | -0.58 | −Rs 452 |
| MAZDOCK | 11-06 | RANGE | SHORT | 12:15 | 1816.53 | 13:30 | 1826.35 | SL | 1826.35 / 1826.35 | 13.09 | 17.78 | 13.09  | n/Y |  | -0.75 | −Rs 1,154 |
| MAZDOCK | 11-09 | RANGE | SHORT | 13:00 | 1864.63 | 13:00 | 1870.54 | SL | 1870.54 / 1870.54 | 7.88 | 17.78 | 7.88  | n/n |  | -0.75 | −Rs 715 |
| MAZDOCK | 11-09 | RANGE | SHORT | 13:15 | 1865 | 14:15 | 1870.53 | SL | 1870.53 / 1870.53 | 7.86 | 17.78 | 7.86  | n/n | Y | -0.7 | −Rs 672 |
| MAZDOCK | 11-12 | RANGE | LONG | 12:45 | 1907.1 | 13:30 | 1900.28 | SL | 1900.28 / 1900.28 | 9.44 | 17.78 | 9.44  | n/Y |  | -0.72 | −Rs 817 |
| MAZDOCK | 11-12 | TREND_PULLBACK | SHORT | 13:45 | 1904 | 15:00 | 1908.76 | SL | 1908.76 / 1908.76 | 7.52 | 17.78 | 7.52  | n/n | Y | -0.63 | −Rs 586 |
| MAZDOCK | 11-13 | RANGE | LONG | 12:15 | 1900.09 | 13:00 | 1892.02 | SL | 1892.02 / 1892.02 | 10.76 | 17.78 | 10.76  | n/Y |  | -0.75 | −Rs 958 |
| MAZDOCK | 11-13 | TREND_PULLBACK | SHORT | 13:15 | 1891.5 | 15:00 | 1889 | SESSION_END | 1901.5 / 1901.5 | 8.2 | 17.78 | 8.2  | n/n | Y | 0.3 | Rs 230 |
| MAZDOCK | 11-18 | RANGE | LONG | 14:45 | 1823.2 | 15:00 | 1819.01 | SL | 1819.01 / 1819.01 | 5.59 | 17.78 | 5.59  | n/n |  | -0.75 | −Rs 522 |
| MAZDOCK | 11-19 | RANGE | LONG | 13:15 | 1833.77 | 13:45 | 1843.55 | TARGET | 1828.17 / 1828.17 | 7.46 | 17.78 | 7.46  | n/n |  | 1.31 | Rs 1,048 |
| MAZDOCK | 11-19 | RANGE | SHORT | 14:00 | 1847.19 | 15:00 | 1852.02 | SL | 1852.02 / 1852.02 | 6.43 | 17.78 | 6.43  | n/n | Y | -0.75 | −Rs 594 |
| MAZDOCK | 11-25 | RANGE | SHORT | 11:30 | 1810.18 | 11:30 | 1817.75 | SL | 1817.75 / 1817.75 | 10.09 | 17.78 | 10.09  | n/Y |  | -0.75 | −Rs 901 |
| MAZDOCK | 11-25 | RANGE | SHORT | 11:45 | 1811.8 | 13:15 | 1792.55 | TARGET | 1817.97 / 1817.97 | 10.54 | 17.78 | 10.54  | n/Y | Y | 1.83 | Rs 2,112 |
| MAZDOCK | 11-25 | RANGE | LONG | 13:45 | 1793.15 | 15:00 | 1797 | SESSION_END | 1787.01 / 1787.01 | 8.18 | 17.78 | 8.18  | n/n | Y | 0.47 | Rs 382 |
| MAZDOCK | 11-27 | RANGE | LONG | 13:30 | 1889.07 | 15:00 | 1890.4 | SESSION_END | 1880.76 / 1880.76 | 11.09 | 17.78 | 11.09  | n/Y |  | 0.12 | Rs 98 |
