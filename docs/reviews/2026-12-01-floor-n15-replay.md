# F8 replay: floor / profit-lock confirm on the underlying N15 (FLOOR_CONFIRM_BASIS=n15)

**Verdict: NO-GO.** Over 83 November trips, n15 would have lost **−₹23,632 net after charges** compared with what
actually happened. The spec §9a.8 pass rule (≥ 30 trips and net saved ≥ ₹0) fails on the money test, not the count.
A sensitivity run that checks the band and the n15 trip at every bar close, as the live code does on every pass, gives
**−₹21,673. That is also NO-GO.**
`FLOOR_CONFIRM_BASIS` stays at its default `1m`. The code ships dark in commit c57530d0.

- **Script:** `apps/api/scripts/floor-n15-replay.ts`. `--print-sql` prints the export SQL; the export ran read-only
  against prod (`default_transaction_read_only=on`).
- **Run:** 2026-12-01.
- **Charges:** `estimateCharges` in `apps/api/src/modules/trade-sentinel/charges.ts`. This is the app's own
  round-trip charge model. Net = gross − estimateCharges(entry, exit). Saved = alt net − actual net.

## Prod config the replay depends on

| Flag | Prod |
|---|---|
| `HARD_LOSS_CEILING_BY_CLASS` | **ON** (set). n15 needs it: the tick only carries `underlyingN15` when it is on (tick-source.adapter.ts:490). |
| `FLOOR_CONFIRM_BASIS` | not set (= `1m`) |
| `FLOOR_NOISE_CONFIRM_N` | not set (= 1.0) |
| `HARD_LOSS_EXIT_RUPEES` | 2000 |

The replay used prod's own ceiling table. It was passed straight into the script and never printed.

## What was replayed

**Which trips.** Every **live, FILLED** November exit (IST, 1–30 Nov), counting the first filled one per position:
- `FLOOR_HARD_EXIT` code-rule verdicts: GREEN_TO_RED (26), FLOOR_BREAK_GREEN (36) and HWM_UNDERLYING_MOVE (2).
- `TARGET_LADDER` TARGET_TRAIL (19).
- That makes 83 trips. MAX_LOSS and last-target exits are out of scope, and SKIPPED or FAILED rows are not counted.

**At the trip.** The replay reads the verdict's own packet.
- **Adverse move:** how far the underlying had moved against the position, from `money.anchors.best.underlying` to `position.underlyingLtp`.
- **N15:** `n15FromBars` on the underlying's 15-minute buckets closed by the decision. This is the same read the cycle makes.
- **When n15 holds:** n15 holds a trip when the adverse move is under 1.0 × N15.
  - For the profit lock, it holds only a lock crossing; a target-stage stop crossing is never held.
- **No N15 or no best point:** n15 falls back to today's 1-minute confirm, so the exit is the SAME.

**After a held trip.** The replay walks forward in 15-minute windows from the decision. Nothing is decided on 1-minute bars; they are only rolled up. In each window, in this order:
1. **Hard loss cap.** If the window touches the cap, the trade exits at the price where net = −cap. Cap and limit come from `lossLimitForTrade` with prod's ceiling table.
2. **Hard loss band at the window close.** `hardLossReading`, measured in N15 from the best point.
3. **n15 trip at the window close.** The premium is still through the stop (the floor, or the ladder stop on the packet) AND the underlying is ≥ 1 N15 against from the best point.
4. **Otherwise** the trade is marked at +60 min (MARK_60) or the session's last bar (SESSION_END).

**Approximations:**
- The floor and the best point stay fixed during the walk. In reality a new best would ratchet both up.
- The 20-s two-read confirm is not modelled.
- An AI EXIT_NOW during the walk is not modelled.
- **The bias runs both ways.**
  - **Generous to n15:** the MARK_60 and SESSION_END wins are unrealised marks, and the held trade could still have given them back.
  - **Harsh on n15:** the headline run checks steps 2–3 only at each 15-minute window close. The cap (step 1) is checked on every bar, but the live code checks the band and the n15 trip on every ~30-s cycle pass. So a held loser can fall through to the ₹ cap inside a window before the run ever looks at the ₹2k band or the earlier N15 confirm.
  - **The sensitivity run** (`--check-every bar`) measures the second effect. It checks steps 2–3 at every bar close inside the window. This models the per-pass check; the rule itself is still read in N15, so it is not a 1-minute decision rule.
  - The sensitivity result is in the next section. Both runs are NO-GO.

## Result

- **Trips counted:** 83.
- **SAME (n15 exits too, or unmeasurable):** 27.
- **HELD:** 56.
  - Better: 21. Worse: 34. One unchanged.
- **Where the losses come from:**
  - Hard-loss cap or band exits: 9 held trips, each one worse than the actual exit.
  - Later N15-confirmed exits, at a lower premium: 12 trips, every one worse.
- **Where the wins come from:** mostly MARK_60 marks, which are unrealised.

### Both runs

| Run | When the band and the n15 trip are checked | Trips | Held | Better / worse | Net saved incl. charges | Verdict |
|---|---|---|---|---|---|---|
| Headline (`--check-every window`) | each 15-minute window close | 83 | 56 | 21 / 34 | **−₹23,632** | **NO-GO** |
| Sensitivity (`--check-every bar`) | every bar close (the live per-pass check) | 83 | 56 | 20 / 35 | **−₹21,673** | **NO-GO** |

**How the held trips ended in the sensitivity run:**

| Exit | Trips |
|---|---|
| HARD_LOSS_CAP | 7 |
| N15_CONFIRMED | 20 |
| MARK_60 | 23 |
| SESSION_END | 6 |

- Checking every pass moves exits away from the cap to earlier N15 confirms: 7 cap exits instead of 9, and 20 confirmed exits instead of 12.
- That recovers about ₹2k, but the result stays well below ₹0.
- The headline table below is the window run. The script reproduces either run from the same fixture.

**The 25950CE case from the root-cause doc.** It is not in the table, and this is expected. Its exit on 11-30 09:54 was an
**AI judge EXIT_NOW**, not a code-rule trip: prod has no FILLED floor or ladder rule row for it. So F8 as built would not
have changed that exit. What decides that case is the judge's reading of the floor.

## Table

Trips counted: **83** (unreplayable, not counted: 0). Held under n15: **56** (better 21, worse 34). Net saved incl. charges: **−₹23,632**. Verdict: **NO-GO**.

| # | IST | Symbol | Rule | Side | Adverse (pts) | N15 | Adverse N15 | n15 | Alt exit | Fill | Alt | Net actual | Net alt | Saved |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 2026-11-02 12:27 | SUZLON23NOV2638CE | HWM_UNDERLYING_MOVE | LONG | 0.17 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 0.52 | — | ₹576 | ₹576 | ₹0 |
| 2 | 2026-11-03 18:18 | CRUDEOILM17NOV269300CE | GREEN_TO_RED | LONG | 14 | 51.43 | 0.27 | HELD | HARD_LOSS BAND_UNDERLYING 19:04 | 431.21 | 319.25 | −₹134 | −₹4,606 | −₹4,472 |
| 3 | 2026-11-03 19:23 | CRUDEOILM17NOV269100PE | HWM_UNDERLYING_MOVE | LONG | 75 | 73.5 | 1.02 | SAME | underlying 1.02 N15 against ⇒ n15 exits too | 549.4 | — | ₹4,346 | ₹4,346 | ₹0 |
| 4 | 2026-11-04 12:23 | NIFTY09NOV2623650PE | GREEN_TO_RED | LONG | 26.7 | 62.73 | 0.43 | HELD | N15_CONFIRMED 12:54 | 133.5 | 105.65 | −₹509 | −₹4,124 | −₹3,615 |
| 5 | 2026-11-04 14:07 | IDEA23NOV2614CE | GREEN_TO_RED | LONG | 0.05 | 0.05 | 1 | SAME | underlying 1 N15 against ⇒ n15 exits too | 0.09 | — | −₹71 | −₹71 | ₹0 |
| 6 | 2026-11-05 10:58 | SUZLON23NOV2640CE | FLOOR_BREAK_GREEN | LONG | 0.05 | 0.2 | 0.25 | HELD | MARK_60 11:59 | 0.82 | 0.8 | ₹60 | −₹193 | −₹254 |
| 7 | 2026-11-06 09:59 | TITAN23NOV265000CE | GREEN_TO_RED | LONG | 12.8 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 84.6 | — | −₹670 | −₹670 | ₹0 |
| 8 | 2026-11-06 10:33 | NIFTY09NOV2624650CE | FLOOR_BREAK_GREEN | LONG | 25.45 | 58.52 | 0.43 | HELD | N15_CONFIRMED 11:04 | 167.6 | 146.85 | ₹2,748 | ₹54 | −₹2,694 |
| 9 | 2026-11-06 10:41 | NIFTY09NOV2624650CE | FLOOR_BREAK_GREEN | LONG | 51.6 | 58.52 | 0.88 | HELD | N15_CONFIRMED 10:57 | 152.95 | 141.7 | ₹0 | −₹1,460 | −₹1,460 |
| 10 | 2026-11-06 11:41 | FORCEMOT23NOV2619000CE | GREEN_TO_RED | LONG | 69 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 654.85 | — | −₹1,023 | −₹1,023 | ₹0 |
| 11 | 2026-11-06 12:57 | ATHERENERG23NOV261780CE | FLOOR_BREAK_GREEN | LONG | 6.8 | 12 | 0.57 | HELD | MARK_60 13:58 | 65.3 | 74.6 | ₹864 | ₹4,347 | ₹3,483 |
| 12 | 2026-11-06 13:33 | NIFTY09NOV2624700PE | FLOOR_BREAK_GREEN | LONG | 12.05 | 56.29 | 0.21 | HELD | N15_CONFIRMED 13:49 | 133.05 | 110.15 | −₹17 | −₹4,477 | −₹4,459 |
| 13 | 2026-11-06 14:31 | ATHERENERG23NOV261780CE | FLOOR_BREAK_GREEN | LONG | 3.8 | 9.53 | 0.4 | HELD | MARK_60 15:32 | 73.3 | 74.5 | ₹746 | ₹1,195 | ₹449 |
| 14 | 2026-11-06 14:34 | MCX23NOV263550CE | GREEN_TO_RED | LONG | 8.1 | 19.91 | 0.41 | HELD | MARK_60 15:35 | 98.2 | 109 | −₹719 | ₹1,708 | ₹2,427 |
| 15 | 2026-11-06 15:02 | MCX23NOV263550CE | FLOOR_BREAK_GREEN | LONG | 8.2 | 18.47 | 0.44 | HELD | SESSION_END 15:41 | 104.9 | 108.25 | ₹517 | ₹1,269 | ₹753 |
| 16 | 2026-11-06 15:14 | MCX23NOV263550CE | FLOOR_BREAK_GREEN | LONG | 9.2 | 18.47 | 0.5 | HELD | SESSION_END 15:41 | 107.35 | 108.25 | ₹797 | ₹999 | ₹202 |
| 17 | 2026-11-06 16:49 | GOLDM27NOV26140000PE | GREEN_TO_RED | LONG | 119 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 2244.5 | — | −₹189 | −₹189 | ₹0 |
| 18 | 2026-11-09 15:09 | COCHINSHIP23NOV261260CE | FLOOR_BREAK_GREEN | LONG | 3.9 | 6.88 | 0.57 | HELD | SESSION_END 15:32 | 62.9 | 63.85 | ₹2,667 | ₹3,047 | ₹379 |
| 19 | 2026-11-09 21:02 | CRUDEOILM17NOV268200PE | GREEN_TO_RED | LONG | 20 | 60.36 | 0.33 | HELD | N15_CONFIRMED 21:18 | 270.1 | 242.6 | −₹220 | −₹770 | −₹549 |
| 20 | 2026-11-11 09:41 | ADANIGREEN23NOV261520CE | FLOOR_BREAK_GREEN | LONG | 9.4 | 6.14 | 1.53 | SAME | underlying 1.53 N15 against ⇒ n15 exits too | 18.15 | — | ₹1,943 | ₹1,943 | ₹0 |
| 21 | 2026-11-11 10:54 | UNIONBANK23NOV26205CE | FLOOR_BREAK_GREEN | LONG | 1.23 | 1.02 | 1.21 | SAME | underlying 1.21 N15 against ⇒ n15 exits too | 3.48 | — | ₹677 | ₹677 | ₹0 |
| 22 | 2026-11-11 11:31 | CAMS23NOV26730CE | FLOOR_BREAK_GREEN | LONG | 2.4 | 6.3 | 0.38 | HELD | HARD_LOSS_CAP 12:22 | 25.25 | 22.36 | −₹622 | −₹3,003 | −₹2,381 |
| 23 | 2026-11-12 09:46 | SENSEX26N1282000CE | FLOOR_BREAK_GREEN | LONG | 52.28 | 196.04 | 0.27 | HELD | MARK_60 10:47 | 385 | 386.85 | ₹852 | ₹889 | ₹37 |
| 24 | 2026-11-12 10:07 | SENSEX26N1282000CE | FLOOR_BREAK_GREEN | LONG | 29.26 | 197.05 | 0.15 | HELD | MARK_60 11:08 | 422.3 | 313.75 | ₹1,495 | −₹673 | −₹2,168 |
| 25 | 2026-11-12 10:22 | IDEA23NOV2615CE | FLOOR_BREAK_GREEN | LONG | 0.02 | 0.1 | 0.2 | HELD | MARK_60 11:23 | 0.11 | 0.11 | ₹1,368 | ₹1,368 | ₹0 |
| 26 | 2026-11-12 10:24 | SENSEX26N1281800CE | GREEN_TO_RED | LONG | 54.77 | 201.47 | 0.27 | HELD | MARK_60 11:25 | 499.05 | 423.75 | −₹205 | −₹1,709 | −₹1,504 |
| 27 | 2026-11-12 12:46 | NIFTY17NOV2625200PE | GREEN_TO_RED | LONG | 14.35 | 52.62 | 0.27 | HELD | MARK_60 13:47 | 171.55 | 164.75 | −₹485 | −₹1,368 | −₹883 |
| 28 | 2026-11-12 13:13 | ALKEM23NOV265250CE | GREEN_TO_RED | LONG | 23 | 40.61 | 0.57 | HELD | HARD_LOSS_CAP 13:28 | 171.05 | 159.58 | −₹1,569 | −₹3,001 | −₹1,432 |
| 29 | 2026-11-12 14:30 | PAYTM23NOV261960CE | FLOOR_BREAK_GREEN | LONG | 2.2 | 13.22 | 0.17 | HELD | MARK_60 15:31 | 37.8 | 47.55 | ₹2,078 | ₹9,137 | ₹7,059 |
| 30 | 2026-11-12 14:44 | CRUDEOILM17NOV268100PE | GREEN_TO_RED | LONG | 17 | 36.29 | 0.47 | HELD | MARK_60 15:45 | 171.75 | 203.65 | −₹87 | ₹1,506 | ₹1,593 |
| 31 | 2026-11-12 15:02 | BLUESTARCO23NOV261600PE | GREEN_TO_RED | LONG | 3.4 | 5.3 | 0.64 | HELD | SESSION_END 15:40 | 46.55 | 43.85 | −₹449 | −₹1,326 | −₹876 |
| 32 | 2026-11-12 15:52 | CRUDEOIL17NOV268250PE | TARGET_TRAIL | LONG | 15 | 35.36 | 0.42 | SAME | target-stage stop (never held) | 290.1 | — | −₹231 | −₹231 | ₹0 |
| 33 | 2026-11-13 09:34 | PAYTM23NOV261980CE | GREEN_TO_RED | LONG | 4.9 | 12.83 | 0.38 | HELD | HARD_LOSS_CAP 09:54 | 38.55 | 35.7 | −₹933 | −₹2,997 | −₹2,063 |
| 34 | 2026-11-13 09:41 | PAYTM23NOV261980CE | TARGET_TRAIL | LONG | 4.4 | 12.83 | 0.34 | SAME | target-stage stop (never held) | 40 | — | ₹262 | ₹262 | ₹0 |
| 35 | 2026-11-13 13:05 | SENSEX26N1981300PE | GREEN_TO_RED | LONG | 26.88 | 121.64 | 0.22 | HELD | MARK_60 14:06 | 550 | 592.95 | −₹87 | ₹771 | ₹858 |
| 36 | 2026-11-16 15:22 | CRUDEOIL17NOV268350PE | GREEN_TO_RED | LONG | 17 | 39.43 | 0.43 | HELD | MARK_60 16:23 | 131.5 | 126.4 | −₹522 | −₹1,031 | −₹509 |
| 37 | 2026-11-16 17:22 | CRUDEOIL17NOV268350PE | TARGET_TRAIL | LONG | 8 | 36.86 | 0.22 | HELD | MARK_60 18:23 | 162.7 | 162.4 | ₹863 | ₹833 | −₹30 |
| 38 | 2026-11-16 18:04 | CRUDEOIL17NOV268350PE | FLOOR_BREAK_GREEN | LONG | 14 | 31.36 | 0.45 | HELD | MARK_60 19:05 | 158.6 | 164.8 | ₹874 | ₹1,493 | ₹619 |
| 39 | 2026-11-16 18:29 | CRUDEOIL17NOV268350PE | FLOOR_BREAK_GREEN | LONG | 11 | 29.14 | 0.38 | HELD | N15_CONFIRMED 18:45 | 175.6 | 147.7 | ₹2,231 | −₹555 | −₹2,786 |
| 40 | 2026-11-16 19:18 | CRUDEOIL17NOV268350PE | FLOOR_BREAK_GREEN | LONG | 14 | 29.79 | 0.47 | HELD | MARK_60 20:19 | 171.4 | 224.9 | ₹3,372 | ₹8,715 | ₹5,342 |
| 41 | 2026-11-16 19:55 | CRUDEOIL17NOV268350PE | FLOOR_BREAK_GREEN | LONG | 16 | 31.07 | 0.51 | HELD | MARK_60 20:56 | 191.2 | 250.4 | ₹4,219 | ₹10,131 | ₹5,912 |
| 42 | 2026-11-16 20:15 | CRUDEOIL17NOV268250PE | GREEN_TO_RED | LONG | 24 | 34 | 0.71 | HELD | MARK_60 21:16 | 141 | 147.7 | −₹874 | −₹205 | ₹669 |
| 43 | 2026-11-17 10:34 | GOLDM27NOV26134500CE | FLOOR_BREAK_GREEN | LONG | 90 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 2572.5 | — | ₹150 | ₹150 | ₹0 |
| 44 | 2026-11-17 10:43 | GOLDM27NOV26134500CE | FLOOR_BREAK_GREEN | LONG | 51 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 2606 | — | ₹240 | ₹240 | ₹0 |
| 45 | 2026-11-17 11:06 | BLUESTARCO23NOV261640CE | TARGET_TRAIL | LONG | 5.6 | 11.45 | 0.49 | HELD | HARD_LOSS_CAP 11:43 | 36.3 | 26.37 | ₹223 | −₹2,999 | −₹3,223 |
| 46 | 2026-11-17 11:39 | PNB23NOV26150CE | FLOOR_BREAK_GREEN | LONG | 0.13 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 2.92 | — | ₹2,631 | ₹2,631 | ₹0 |
| 47 | 2026-11-17 12:04 | NIFTY17NOV2625400CE | GREEN_TO_RED | LONG | 9.85 | 38.7 | 0.25 | HELD | HARD_LOSS_CAP 12:05 | 112.3 | 101.91 | −₹1,627 | −₹4,999 | −₹3,372 |
| 48 | 2026-11-17 13:14 | NIFTY17NOV2625450PE | FLOOR_BREAK_GREEN | LONG | 21.8 | 33.63 | 0.65 | HELD | HARD_LOSS_CAP 13:16 | 87.7 | 69.48 | ₹914 | −₹4,999 | −₹5,913 |
| 49 | 2026-11-17 13:49 | LICHSGFIN23NOV26615CE | TARGET_TRAIL | LONG | 0.5 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 12.25 | — | ₹630 | ₹630 | ₹0 |
| 50 | 2026-11-18 09:43 | GOLDM27NOV26131500PE | TARGET_TRAIL | LONG | 133 | 234.8 | 0.57 | HELD | N15_CONFIRMED 09:59 | 2250.5 | 2140.5 | −₹4 | −₹1,102 | −₹1,098 |
| 51 | 2026-11-18 10:06 | NIFTY23NOV2625150CE | TARGET_TRAIL | LONG | 21.4 | 56.24 | 0.38 | HELD | N15_CONFIRMED 10:37 | 249.55 | 221.35 | −₹97 | −₹1,927 | −₹1,830 |
| 52 | 2026-11-18 10:58 | IDEA23NOV2612PE | GREEN_TO_RED | LONG | 0.02 | 0.07 | 0.29 | HELD | SESSION_END 11:57 | 0.11 | 0.12 | −₹62 | ₹652 | ₹714 |
| 53 | 2026-11-18 22:33 | NATURALGAS20NOV26315CE | GREEN_TO_RED | LONG | 1.6 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 6.88 | — | −₹1,130 | −₹1,130 | ₹0 |
| 54 | 2026-11-19 09:53 | BANKNIFTY23NOV2662300CE | GREEN_TO_RED | LONG | 70.25 | 164.27 | 0.43 | HELD | MARK_60 10:54 | 392.9 | 470 | −₹671 | ₹1,639 | ₹2,310 |
| 55 | 2026-11-19 10:20 | SENSEX26N1982300CE | TARGET_TRAIL | LONG | 60.43 | 176.74 | 0.34 | HELD | MARK_60 11:21 | 164.65 | 147.2 | −₹446 | −₹1,143 | −₹697 |
| 56 | 2026-11-19 11:28 | BAJAJ-AUTO23NOV2610800CE | TARGET_TRAIL | LONG | 11 | 78.5 | 0.14 | HELD | MARK_60 12:29 | 106.62 | 97.15 | −₹577 | −₹1,995 | −₹1,418 |
| 57 | 2026-11-19 11:50 | BAJAJ-AUTO23NOV2610900CE | GREEN_TO_RED | LONG | 13 | 72 | 0.18 | HELD | HARD_LOSS_CAP 12:30 | 80.35 | 63.36 | −₹455 | −₹3,000 | −₹2,545 |
| 58 | 2026-11-19 12:42 | BANKNIFTY23NOV2662300CE | TARGET_TRAIL | LONG | 52.85 | 140.27 | 0.38 | HELD | MARK_60 13:43 | 567.8 | 755.5 | ₹335 | ₹5,958 | ₹5,623 |
| 59 | 2026-11-19 13:46 | PAYTM23NOV261760CE | TARGET_TRAIL | LONG | 3.2 | 20.01 | 0.16 | HELD | MARK_60 14:47 | 18.8 | 21.65 | −₹834 | ₹1,229 | ₹2,063 |
| 60 | 2026-11-19 17:16 | NATURALGAS20NOV26315CE | GREEN_TO_RED | LONG | 0.4 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 6.75 | — | −₹125 | −₹125 | ₹0 |
| 61 | 2026-11-19 17:38 | NATURALGAS20NOV26315CE | FLOOR_BREAK_GREEN | LONG | 1 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 8.25 | — | ₹1,434 | ₹1,434 | ₹0 |
| 62 | 2026-11-19 18:01 | NATURALGAS20NOV26315CE | FLOOR_BREAK_GREEN | LONG | 1.1 | 1.8 | 0.61 | HELD | N15_CONFIRMED 18:47 | 7.35 | 6.05 | ₹749 | −₹874 | −₹1,623 |
| 63 | 2026-11-19 19:22 | NATURALGAS20NOV26310CE | FLOOR_BREAK_GREEN | LONG | 1.3 | 2.3 | 0.57 | HELD | N15_CONFIRMED 19:53 | 11.25 | 10.35 | ₹2,678 | ₹1,554 | −₹1,123 |
| 64 | 2026-11-20 09:40 | LTM23NOV264100CE | FLOOR_BREAK_GREEN | LONG | 12.7 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 139.55 | — | ₹8,100 | ₹8,100 | ₹0 |
| 65 | 2026-11-20 09:49 | PAYTM23NOV261760CE | TARGET_TRAIL | LONG | 7.8 | 19.54 | 0.4 | SAME | target-stage stop (never held) | 25 | — | −₹1,024 | −₹1,024 | ₹0 |
| 66 | 2026-11-20 10:13 | LTM23NOV264200CE | TARGET_TRAIL | LONG | 20.9 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 72.6 | — | −₹495 | −₹495 | ₹0 |
| 67 | 2026-11-20 10:41 | LTM23NOV264200CE | FLOOR_BREAK_GREEN | LONG | 10.6 | 71.84 | 0.15 | HELD | HARD_LOSS_CAP 11:16 | 100.8 | 77.32 | ₹517 | −₹3,000 | −₹3,517 |
| 68 | 2026-11-20 11:09 | APOLLOHOSP23NOV269100CE | TARGET_TRAIL | LONG | 9 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 92.05 | — | −₹563 | −₹563 | ₹0 |
| 69 | 2026-11-20 12:15 | GOLDM27NOV26119000PE | TARGET_TRAIL | LONG | -5 | 413.43 | -0.01 | HELD | MARK_60 13:16 | 1334 | 1317.5 | ₹258 | ₹93 | −₹165 |
| 70 | 2026-11-20 13:43 | APOLLOHOSP23NOV269200CE | TARGET_TRAIL | LONG | 7.5 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 99.15 | — | ₹1,981 | ₹1,981 | ₹0 |
| 71 | 2026-11-20 14:14 | NATURALGAS20NOV26295PE | FLOOR_BREAK_GREEN | LONG | 0.6 | 2.22 | 0.27 | HELD | N15_CONFIRMED 14:30 | 5.45 | 4.45 | ₹178 | −₹2,319 | −₹2,496 |
| 72 | 2026-11-20 16:54 | COPPER23NOV261110PE | FLOOR_BREAK_GREEN | LONG | 1 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 3.79 | — | ₹535 | ₹535 | ₹0 |
| 73 | 2026-11-23 10:51 | GOLDM27NOV26126500CE | GREEN_TO_RED | LONG | 85 | 373.43 | 0.23 | HELD | MARK_60 11:52 | 1146.5 | 1174 | ₹177 | ₹451 | ₹275 |
| 74 | 2026-11-23 17:58 | CRUDEOILM16DEC267250PE | GREEN_TO_RED | LONG | 18 | 33.71 | 0.53 | HELD | MARK_60 18:58 | 217.65 | 236 | −₹33 | ₹151 | ₹183 |
| 75 | 2026-11-24 18:03 | CRUDEOILM16DEC267300PE | FLOOR_BREAK_GREEN | LONG | 18 | 14.43 | 1.25 | SAME | underlying 1.25 N15 against ⇒ n15 exits too | 309.73 | — | ₹51 | ₹51 | ₹0 |
| 76 | 2026-11-25 09:50 | SENSEX26NOV83700PE | TARGET_TRAIL | LONG | 105.39 | 169.66 | 0.62 | HELD | N15_CONFIRMED 10:21 | 365.7 | 297.15 | ₹160 | −₹2,578 | −₹2,738 |
| 77 | 2026-11-25 11:10 | HEROMOTOCO29DEC265800CE | GREEN_TO_RED | LONG | 8 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 139 | — | −₹379 | −₹379 | ₹0 |
| 78 | 2026-11-25 12:11 | DMART29DEC263550CE | FLOOR_BREAK_GREEN | LONG | 6.9 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 129.55 | — | ₹1,395 | ₹1,395 | ₹0 |
| 79 | 2026-11-25 12:32 | DMART29DEC263600CE | TARGET_TRAIL | LONG | 4.4 | — | — | SAME | no N15 (⇒ the 1-minute confirm, today) | 109.5 | — | −₹340 | −₹340 | ₹0 |
| 80 | 2026-11-27 10:38 | NIFTY01DEC2625750PE | FLOOR_BREAK_GREEN | LONG | 18.45 | 64.57 | 0.29 | HELD | MARK_60 11:39 | 156.9 | 184.45 | ₹4,473 | ₹8,050 | ₹3,576 |
| 81 | 2026-11-27 11:03 | NIFTY01DEC2625700PE | FLOOR_BREAK_GREEN | LONG | 16.45 | 64.3 | 0.26 | HELD | MARK_60 12:04 | 159.1 | 146.55 | ₹2,776 | ₹1,146 | −₹1,629 |
| 82 | 2026-11-27 11:27 | NIFTY01DEC2625650PE | FLOOR_BREAK_GREEN | LONG | 13.1 | 64.49 | 0.2 | HELD | MARK_60 12:28 | 152.85 | 135.45 | ₹274 | −₹1,985 | −₹2,259 |
| 83 | 2026-11-27 14:49 | BHARATFORG29DEC261760PE | TARGET_TRAIL | LONG | 3.3 | 8.21 | 0.4 | HELD | SESSION_END 15:40 | 54 | 53.25 | −₹197 | −₹572 | −₹374 |


## Decision

NO-GO: `FLOOR_CONFIRM_BASIS` stays `1m`. Holding premium-floor and profit-lock breaks until the underlying confirms 1 N15 cost more
than it saved. The held losers ran into the hard-loss cap or confirmed lower. This is consistent with the owner memory that the
noise gate "has no skill".
