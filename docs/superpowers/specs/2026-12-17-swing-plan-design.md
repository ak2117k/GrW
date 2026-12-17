# Swing Plan (paper and real) - Design Spec

**Date:** 2026-12-17
**Status:** APPROVED by the owner on 2026-12-17. The DDPI check comes last, before any real buying. Nothing is built yet.
**Checked against:** `origin/main` at `0dec18c7` and the production server on 2026-12-17.

Items marked **(my call)** were decided by Claude, not by the owner. Please check those first.

> **Kept simple (owner, 17 Dec 2026).** These extras are **not** being built. Ignore them wherever they appear below: shadow trades for skipped signals (section 7), the same-day comparison, CSV downloads, the strength history tab, and the Yes/No profit button. Skipped signals are still saved, so the comparison can be done by hand later.

---

## 1. What it is

Each evening after the market closes, the app will:

1. download NSE's free daily price file;
2. work out which stocks pass the ARYAN_TEST4 rules;
3. work out market strength;
4. if strength is above 60%, send the stocks to the owner on Telegram, check them again when the market opens, and open a **paper** trade at that opening price in each one that still lines up;
5. follow every paper trade until the 20% stop is hit or 120 trading days have passed;
6. show everything on a new page, **Swing Plan**;
7. when the owner turns it on, also buy with **real money**, either when the owner taps **Buy** in Telegram or automatically.

Every approved signal always gets a paper trade. A real trade is an extra record linked to it, so the two can be compared. Sections 4 to 9 describe the shared parts and paper trading. **Section 16 describes real orders.**

**Why:** the 2-year test made +Rs 15.0 lakh, but about Rs 14.5 lakh of that came from signals in April to June 2026, and the rules were chosen using those same years. The plan needs a record on new picks before any real money goes in. Doing the evening check by hand on three Chartink pages would be easy to forget.

### Goals
- A trustworthy paper record of the plan, kept without any daily work from the owner.
- One clear message each evening: buy these tomorrow, or don't buy.
- Evidence on whether the market-strength rule really helps.

### Not included
- Borrowed money (MTF), futures or options. Real trades are delivery shares only.
- Reading or copying Chartink pages, or using Chartink alerts.
- Changing the existing Swing, Intraday or Breakout Swing pages.
- ARYAN_TEST3, trailing stops, or editing the rules on screen.
- A limited-cash account (see section 12).

### What would make this a failure
- It places a real order the owner did not allow, or buys the same signal twice.
- It buys shares and leaves them without a stop.
- It stops working and nobody notices.
- The paper results can't be compared with the backtest because the rules drifted.

---

## 2. What exists today

| Finding | Effect on the design |
|---|---|
| Chartink alerts last reached the app on 23 Sep 2026. The reason has not been confirmed. | The plan must not depend on them. |
| `chartink-process.service.ts` rejects alerts outside 09:15-15:00. The rules need closing prices. | Alerts would be the wrong input even if they worked. |
| Scanners named "ANAND SWING" create Swing entries, and `AnandDualTrackService.emitFanout` passes those to auto-execution. | This feature must be a separate module that never calls `SignalFanoutService`. Real orders use their own path (section 16). |
| The Swing page uses a 10% target and 10% stop, checked every 30 seconds. | Not reusable: different exits, and this plan needs only one check a day. |
| The server has about 1.6 GB of free disk and 166 MB of available memory. | The full price history can't be stored or loaded at once. See section 5. |
| The server can reach NSE's daily price file, monthly market-cap file and symbol-change list (all returned HTTP 200 on 17 Dec). | All price data is free and uses no Angel One requests. |

---

## 3. Ways to build it

| Option | Good | Bad |
|---|---|---|
| A. Chartink alerts | Chartink's exact picks | Needs Chartink Premium; alerts arrive during the day, not at the close; alerts are not arriving now; market strength still has to be calculated separately |
| B. Owner uploads a Chartink CSV each evening | Chartink's exact picks, little code | Daily manual work; a missed day leaves a hole in the record |
| **C. App calculates everything from NSE files** | Automatic, free, uses the same rules as the backtest | Not identical to Chartink: it found 507 of Chartink's 558 picks (91%) and added 84 that Chartink did not have |

**Chosen: C**, because the owner said "go ahead" with a separate paper page and C is the only option that runs by itself.

---

## 4. The rules

The rules are fixed in code as version `TEST4-v1`. Each trade stores the version, so a later change can never be mixed into old results.

### 4.1 Stock rules (all must pass at the day's close)

| # | Rule |
|---|---|
| 1 | Highest close of the last 5 days > 1.05 x highest of the 120 closes ending 6 days ago (Chartink: `6 days ago max(120, close)`; the close 5 days ago is in neither group) |
| 2 | Volume > its 5-day average (the average includes today) |
| 3 | Close > previous close |
| 4 | Weekly MACD line (12, 26) > monthly MACD line (12, 26) |
| 5 | Close > daily Supertrend (7, 3) |
| 6 | Close > weekly Supertrend (7, 3) |
| 7 | Daily RSI (14) > 64 |
| 8 | Volume > 2,00,000 shares, as traded that day (not split-adjusted) |
| 9 | Daily ADX (14) > 14 |
| 10 | Day's average price > Rs 14 (stands in for Chartink's VWAP) |
| 11 | Market cap > Rs 2,000 crore |
| 12 | Weekly EMA 80 > weekly EMA 200 |
| 13 | Latest yearly net profit > Rs 30 crore |
| 14 | Weekly Hull 20 > weekly Hull 80 |

- Weekly and monthly values include the current, unfinished week and month.
- The stock needs more than 130 trading days of history.
- The reference code is `research/anand-swing/settings-search-2026-12-16/eng.js` (indicators) and `lib.js` (rule settings). Port these formulas exactly. Do not swap in the app's existing indicator helpers unless a test shows the same numbers.

### 4.2 Market strength

`stocks closing above their own 50-day EMA / stocks counted`

A stock is counted when it is in NSE series EQ or BE, has more than 60 trading days of history, and close x volume is at least Rs 2 crore that day. Buy only when the result is **greater than 60%** on the signal day.

The tested figure wrongly included about 70 ETFs. Version 1 keeps them so the results stay comparable **(my call)**; this changed the decision on only 16 of 1,722 days.

### 4.3 Buying and selling (paper)

| Item | Rule |
|---|---|
| Buy | Next trading day's opening price, Rs 1,00,000 per trade |
| Morning check | Skip the stock if it opens more than 2% below the signal day's close. Result: `WEAK_OPEN` |
| Charges | 0.3% of the buy amount for buy and sell together |
| Already holding | One open trade per stock. A new signal is ignored while one is open |
| Stop | 20% below the buy price, checked against each day's low, from the buy day onward |
| Stop price used | The stop price, or the day's opening price if it opened below the stop (after the buy day) |
| Time exit | Close of trading day 120. The buy day is day 1, counting days the stock traded |
| Split or bonus while open | Adjust the buy price and stop by the same factor, and show a note |

A signal is bought or skipped using only what was known by the next opening price. Nothing is decided later.

### 4.4 Why buy at the next open (tested 17 Dec 2026)

The owner asked for a next-day check, and also asked what happens if waiting misses the move. Both were tested with the 20% stop, 120 days and the 60% market rule. Profit is at Rs 1 lakh per trade.

| When to buy | Chartink picks: trades / profit | 2 years, rebuilt: trades / profit |
|---|---|---|
| Same day, at the close | 135 / Rs 11.1 lakh | 178 / Rs 11.6 lakh |
| Next open, no check | 135 / Rs 9.7 lakh | 178 / Rs 10.6 lakh |
| **Next open, skip if it opens more than 2% down** | **134 / Rs 9.9 lakh** | **176 / Rs 10.9 lakh** |
| Next close, only if higher than the signal close | 89 / Rs 4.4 lakh | 115 / Rs 6.5 lakh |
| Second open, only if every rule passes again | 43 / Rs 3.0 lakh | 63 / Rs 4.0 lakh |
| Limit order at the signal close, up to 3 days | 135 / Rs 8.9 lakh | 177 / Rs 9.5 lakh |

- A strict next-day check removes good trades as well as bad ones. Stocks that closed lower the next day did as well as those that closed higher.
- Waiting for a dip is worse. Of 135 Chartink trades, 20 never came back to the signal price within 3 days; they won 70% of the time and made Rs 4.0 lakh.
- Buying the same day gained about 0.7% per trade, but the test used the exact closing price and volume. At 15:20 those are not final, and NSE's file arrives only in the evening. Version 1 therefore buys at the next open and also shows what a same-day purchase would have made, so the real difference is measured.
- The 2% check changed only 1 or 2 trades, so it is a safety check, not a proven improvement.

Scripts: `research/anand-swing/loss-cut-2026-12-17/next-day-check.js` and `same-day-vs-wait.js`.

---

## 5. Data

### 5.1 Sources

| Data | Source | How often |
|---|---|---|
| Open, high, low, close, average price, volume | NSE `sec_bhavdata_full_DDMMYYYY.csv` | Every trading evening |
| Number of shares, for market cap | `mcap` file inside NSE's `PRDDMMYY.zip` | First trading day of each month |
| Changed stock names | NSE `symbolchange.csv` | Every run |
| Yearly net profit | Starting file from the research folder (`fund7.json`: consolidated, else standalone) | See 5.4 |

### 5.2 Storing prices in little space **(my call)**

Ten years of daily rows would be over 5 million rows. The rules don't need that. Keep **one database row per stock** holding two compact arrays:

- the last 400 daily bars;
- all weekly bars back to the start of the research data, needed for the 200-week average.

Measured size is about 45 MB of data, and about 170 MB on disk after a few days of updates. Monthly closes are stored the same way. Process stocks in batches of 100 so the job's extra memory stays under about 60 MB.

### 5.3 Splits and bonuses

Use the same method as the backtest: an overnight opening drop of more than 21% is treated as a split or bonus and matched to a standard ratio; an opening price more than 1.9 times the last close is treated as a reverse split. When one is found, rescale the stock's stored history and any open trade.

Known limit: small bonuses, such as 1 for 5, look like ordinary falls and are not adjusted. The backtest has the same limit.

### 5.4 Net profit

A year's profit counts from 61 days after the year ends, as in the backtest. March 2026 figures are therefore valid until the end of May 2027, so no automatic download is needed in version 1.

If a stock passes every other rule but its profit is unknown, **do not buy it**. List it as "Profit not known" with a Yes/No choice for the owner. The answer applies to later signals only, never to one already skipped. From 1 June each year the page shows a reminder to load the new profit file.

### 5.5 Starting data

Build the starting arrays once on the owner's computer from the research price files, then load them on the server with a script. The raw files are in a temporary folder; `research/anand-swing/fetch.js` can download them again.

---

## 6. Evening job

Cron name `swing-plan-nightly`, Monday to Friday, every 30 minutes from 18:30 to 23:00 IST, plus a catch-up at 07:30 IST. It does nothing if the day is already processed.

1. Find every trading day after the last processed one, and handle them **oldest first**.
2. Download the file. Read the date **inside** the file and reject it if it isn't the requested day, because NSE sometimes serves the previous day's file on a holiday.
3. Apply name changes, splits and new bars.
4. Open paper trades for the previous day's approved signals, at this day's open.
5. Check open trades for the stop and for day 120.
6. Calculate market strength, then the stock rules.
7. Save the signals and their result: `BUY` (may become `WEAK_OPEN` the next day), `WEAK_MARKET`, `ALREADY_HOLDING` or `PROFIT_UNKNOWN`.
8. Save the day as processed. Steps 3 to 8 are **one database transaction**, so a crash can't leave half a day.
9. Send the Telegram message.

If a stock has no price on the next trading day, its buy waits for up to 5 trading days and is then cancelled as `NOT_TRADED` **(my call)**.

---

### Morning check

Cron name `swing-plan-morning`, 09:16 IST on trading days. It runs only when there are approved signals. It reads the opening price of just those stocks through the app's existing Angel One quote service and sends BUY or SKIP for each. The evening file remains the official record: it sets the paper price and repeats the 2% check. If the live price can't be read, the message says **"Could not check - look at the price yourself"** and never says BUY.

---

## 7. Testing whether the market rule works

Signals skipped for a weak market are also followed as **shadow trades**, using the same stop and 120 days. They are never counted in the plan's results. They appear in one comparison row: "Bought" against "Skipped because the market was weak".

Without this, the paper test could never show whether the 60% rule helped.

---

## 8. Telegram

Use the existing `sendOpsAlert`, which already records every message. One message per trading day:

```
SWING PLAN (PAPER) - 17 Dec 2026
Market strength 64% (850 of 1,328) - BUY allowed
Buy at tomorrow's open:
  ABC    close Rs 412.50
  XYZ    close Rs 1,208.00
Sold today: PQR, stop, -Rs 20,300
Open: 14 trades, +Rs 38,200
```

```
SWING PLAN (PAPER) - 17 Dec 2026
Market strength 47% (629 of 1,336) - DON'T BUY
3 stocks passed the rules and were skipped.
Open: 14 trades, +Rs 38,200
```

Next morning at 09:16:

```
SWING PLAN (PAPER) - morning check, 18 Dec 2026
BUY   ABC  opened Rs 415.00 (+0.6%)   stop Rs 332.00
SKIP  XYZ  opened Rs 1,171.00 (-3.1%) opened too low
```

- If the day was processed after the next market open, the message says **"LATE - too late to buy at the open"**. The paper trade still uses the open price and is marked late.
- If there is no file by 23:00 on an expected trading day, send one warning.

---

## 9. The page

Route `/swing-plan`, admin only, in the side menu as **Swing Plan**. It only reads saved results, so it doesn't need live prices.

```
Swing Plan                                 Last updated: 17 Dec, 18:34
+-------------------+----------+-----------+------------+------------+
| Market strength   | Open     | Closed    | Win rate   | Profit     |
| 47%  DON'T BUY    | 14       | 9         | 44%        | +Rs 38,200 |
+-------------------+----------+-----------+------------+------------+
Money needed for open trades: Rs 14,00,000

[Today's signals] [Open trades] [Closed trades] [Skipped] [Strength history]

Stock  Bought on  Buy price  Stop     Price now  Day     Profit
ABC    18 Dec     415.00     332.00   441.20     12/120  +Rs 6,013

Did the market rule help?   Bought: 23 trades, average +1.7%
                            Skipped: 11 trades, average -2.4%
What if we bought the same day?  +Rs 41,900 instead of +Rs 38,200
```

(All trade numbers above are examples.)

- Profit includes charges. Open trades use the latest closing price.
- Show a red banner if the last processed day is older than the last trading day.
- While fewer than 30 trades have closed, show "Too early to judge" beside the win rate.
- Each tab can be downloaded as a CSV file.

---

## 10. Code and database

New module `apps/api/src/modules/swing-plan/`:

| File | Job |
|---|---|
| `domain/indicators.ts`, `domain/rules.ts`, `domain/strength.ts`, `domain/exits.ts` | Pure calculations, no database or network |
| `services/nse-eod.client.ts` | Downloads and checks NSE files |
| `services/swing-plan-nightly.service.ts` | The evening job |
| `repositories/swing-plan.repository.ts` | Database access |
| `controllers/swing-plan.controller.ts` | `GET /api/swing-plan/summary`, `/signals`, `/trades`, `/strength`; `POST /api/swing-plan/profit/:symbol` |

| Table | Holds |
|---|---|
| `swing_plan_series` | One row per stock: daily, weekly and monthly arrays, shares, last date |
| `swing_plan_days` | One row per processed day: counts, strength, buy allowed, processed time |
| `swing_plan_signals` | Date, stock, close, rule values, result; unique on version + date + stock |
| `swing_plan_trades` | `PLAN` or `SHADOW`, buy, stop, day count, exit, reason, profit, version, late flag |
| `swing_plan_profit` | Stock, year, net profit, source |

Add the tables with a normal Prisma migration. Web: `pages/swing-plan/SwingPlanPage.tsx`, one hook and one service file, following the Breakout Swing page.

---

## 11. Safety

- **Real orders live in one place.** Only `swing-plan/live/` may send an order. The rest of the module must not import any order code, and nothing in it may import `signal-fanout`, `auto-execution`, `trade-engine` or `signal-trader`. An automated test fails the build if it does.
- **Kill switch.** Add `swing-plan` to `GuardedEntry` so no new paper trade opens while the switch is on, and add a step to `silo-square-off.adapter.ts` that closes open paper trades using `ExitPriceService`, as the Swing track does. Shadow trades are left alone.
- **Silent failure.** Add an ops-manager health check that turns red if the last expected trading day was not processed by 08:00 the next morning, or if the number of stocks read falls below 1,500.
- **Switches.** `SWING_PLAN=off | paper` (default `off`) and, separately, a master lock for real orders, `SWING_PLAN_LIVE_ALLOWED` (default `false`). The owner then picks Off, Button or Automatic on the page (16.3). `LIVE_TRADING_ENABLED` is already `true` on the server, so it gives no protection here: the swing lock must be off by default on its own.
- **Disk.** The loader stops if less than 700 MB is free. Daily files are deleted once processed.

---

## 12. Choices to check **(my calls)**

1. **Every approved signal is paper traded.** The backtest had up to 121 trades open at once, about Rs 1.2 crore. The page shows the money needed. A Rs 20 lakh account has to choose between signals, and no way of choosing has been tested, so paper trading has no cash limit. Real trading does (section 16.3).
2. **Paper trades start fresh** on the first evening. Past backtest trades are not loaded, so the page only ever shows new evidence.
3. **The picks won't match Chartink exactly.** Once a month the owner can send the ARYAN_TEST4 CSV and Claude will compare the two.

---

## 13. How we know it is right

Before the switch is turned on:

1. **Same answers as the backtest.** Replaying signals from 16 Dec 2024 to 14 Dec 2026, valued at the 15 Dec 2026 close, must give the "Rebuilt copy only" results in `ARYAN_TEST4-2-Year-Backtest.xlsx`:

   | Check | Expected |
   |---|---|
   | Signals | 833 |
   | Skipped, weak market | 399 |
   | Trades | 178 |
   | Still open | 37 |
   | Win rate | 43.3% |
   | Profit | +Rs 10,64,624 |

   These figures are with the morning check off. With it on, the replay must give 176 trades and about +Rs 10.9 lakh.
   Any difference must be explained stock by stock, not accepted as "close enough".
2. **Same strength figure.** 15 Dec 2026 must give 629 of 1,336.
3. **Short history is enough.** Signals using the compact arrays must match signals using the full history.
4. **Edge cases have tests:** open below the stop, stop on the buy day, day 120, split while open, changed name, stock not traded, holiday file, two missed days, running the job twice, and a crash halfway.
5. **Server check.** The first run's memory and disk use are measured and reported.

---

## 14. Order of work

| Step | Result |
|---|---|
| 1 | Calculations and the replay test. Stop here if section 13 doesn't match |
| 2 | Tables, starting data, NSE download and evening job, with the switch off |
| 3 | Telegram, health check and kill switch |
| 4 | The page |
| 5 | Deploy with both switches off, load the starting data, check the server, then ask the owner before setting `SWING_PLAN=paper` |
| 6 | Build real orders (section 16) against a fake broker, with `SWING_PLAN_LIVE_ALLOWED=false` |
| 7 | One-share test with the owner present (section 16.7), then Button, then Automatic, each turned on only by the owner |

Pushing any branch can change the live site, so nothing is pushed without the owner's approval.

---

## 15. When to judge it

- **First look after 3 months**, only to check that it runs properly and that its picks agree with Chartink.
- **Judge the results after at least 30 closed trades.** Trades can last 120 trading days (about 6 months), and early closes are mostly stop losses, so early results will look worse than the plan really is.
- **Real money** follows the stages in section 16.6.

---

## 16. Real orders

### 16.1 Two ways to buy

| Real buying setting | What happens |
|---|---|
| Off | Paper only. Telegram messages have no Buy button |
| Button | The owner decides on each stock by tapping a button |
| Automatic | The app buys every stock that passes the morning check, within the limits in 16.3. The evening message has a **Skip** button |

**Button messages**

```
Evening:   ABC   close Rs 412.50          [Buy at open]  [Skip]
Morning:   ABC   opened Rs 415.00 - OK    [Buy now]      [Skip]
After tap: Buy 48 ABC, about Rs 19,920? Stop Rs 332.00   [Confirm]  [Cancel]
Done:      BOUGHT 48 ABC at Rs 415.40. Stop set at Rs 332.30.
```

- **Buy at open** in the evening is approval in advance. The app buys at 09:16 only if the morning check passes. It can be cancelled until 09:15.
- **Buy now** needs a second tap on **Confirm**, which works for 2 minutes. It stops working at 15:00.
- Taps are accepted only from the owner's Telegram account, as the existing Exit button does. `TELEGRAM_ALERT_OWNER_USER_ID` must be set, and it is today.
- Telegram allows only one reader of button taps. Add the swing buttons to the existing `OwnerButtonsService` under a new prefix. Do not start a second reader. That reader runs only while the exit authority is live, so if it stops, the app must warn the owner that the buttons are not working.

### 16.2 Placing a buy

1. Check in this order: switch, kill switch, pause, market open, morning check, not already held, limits, free cash, permission to sell.
2. Save the order with a unique key (`version + signal date + stock`) **before** contacting Angel One. The key can never be used twice.
3. Send one **limit** buy for delivery, at up to 0.5% above the current price, through the owner's existing session (`OwnerBrokerSessionProvider`).
4. If it isn't filled within 2 minutes, cancel what is left. Keep any shares already bought.
5. If Angel One's answer is unclear, look in the order book using the order's tag. **Never send again.** Tell the owner to check.
6. Place the stop straight away (16.4).

Copy these safety steps from `SignalExecutorService`, but do not call it. It works in lots and passes its trades to the AI agents.

### 16.3 Settings the owner can change at any time

The owner chose Rs 20,000 per trade on 17 Dec 2026 and asked for these to be changeable, not fixed. They are stored in the database and edited on the Swing Plan page. **A change works from the next buy, with no deploy or restart.**

| Setting | Starting value | Allowed range |
|---|---|---|
| Real buying: Off / Button / Automatic | Off | Automatic only after its stage in 16.6 |
| Money per trade | **Rs 20,000 (owner)** | Rs 1,000 to Rs 2,00,000 |
| Money in all open swing trades | Rs 5,00,000, about 25 trades (my call) | At least one trade's money, up to Rs 50,00,000 |
| New buys per day | 3 (my call) | 0 to 20 |
| Cash always left free for other trading | Rs 1,00,000 (my call) | 0 or more |
| Stop new buys for the day when swing trades closed that day lost | Rs 10,000 (my call) | More than 0 |

```
Swing Plan > Settings
Real buying              ( ) Off   ( ) Button   ( ) Automatic
Money per trade          [ 20,000 ]     one stop loses about Rs 4,000
Total money in trades    [ 5,00,000 ]   room for 25 trades, 7 used
New buys per day         [ 3 ]
Keep free                [ 1,00,000 ]
Daily loss limit         [ 10,000 ]
                                         [Save]
Last changed: 17 Dec, 18:40 - money per trade 25,000 -> 20,000
```

- Read the settings from the database just before each buy, never from a saved copy. If they can't be read, don't buy.
- Show what will change and ask for confirmation when a change raises the risk: more money, more buys, a higher loss limit, less free cash, or moving to Button or Automatic. Reducing risk saves straight away.
- Changes affect **new buys only**. Open trades keep their shares and stop. An order already sent isn't changed.
- If the total is set below what is already invested, nothing is sold. New buys wait until there is room.
- Keep a history of every change: old value, new value, time and user. Each real order stores the settings it used.
- Admin only. The server checks the ranges too, not just the page.
- Shares bought = money per trade / limit price, rounded down. If one share costs more than the money per trade, don't buy it. Mark it `PRICE_TOO_HIGH`.
- `SWING_PLAN_LIVE_ALLOWED=true | false` on the server, default `false`, is the master lock. While it is `false`, the page can't turn real buying on.
- **The plan's rules can't be changed here:** the 20% stop, 120 days, 60% market rule and scanner values. Changing them would mix two different plans in one record. They need a new tested version.
- Paper trades stay at Rs 1,00,000 each so they can be compared with the backtest. Compare paper and real in percent, not rupees.

**Other limits**

- A 20% stop on Rs 20,000 loses about Rs 4,000, or more if the price opens below it.
- Swing money is counted only from real swing trades. Do not use the existing `MAX_CAPITAL` check: the open fix tickets say it seems to count paper trades.
- Swing trades must not use up the limits for index, option or commodity trading, and the other way round.
- In Automatic, if more stocks pass than the limits allow, buy the one with the highest traded value first, because it is easiest to buy and sell. This choice is **untested**. Step 1 must compare it with random choice in the backtest before Automatic is allowed.
- Stocks in series BE are paper only, because they can't be sold until the shares are delivered.

### 16.4 Stop and selling

A normal stop order lasts one day, but these trades can last six months.

- Use Angel One's **GTT** order, which stays active for a long time. The software library already supports it, but this app has never used it. Set it at 20% below the actual buy price, for exactly the number of shares bought.
- On the buy day, if a GTT isn't accepted yet, use a one-day stop order and place the GTT the next morning.
- **If neither stop can be placed, send an urgent Telegram message and keep retrying.** New real buys stop until it is fixed.
- Every trading day at 09:05 and 15:40, check that each real trade has the right number of shares and one active stop. Report any difference. Renew a GTT before it expires.
- A GTT becomes a limit order, so a very large fall can jump past it. If the price is below the stop and the shares are still held, warn the owner and offer a **Sell now** button.
- After a split or bonus, replace the stop. A real crash looks the same from prices, so the owner is asked first.
- **Day 120:** at 15:15, cancel the stop and send a limit sell. If it isn't filled by 15:25, put the stop back and try again the next day.
- When the app did not see how something ended, it **asks with Telegram buttons** and changes nothing by itself: shares missing from the account (sold by hand?), a stop or sale that ended unseen, and a buy from an earlier day.
- If the owner says he sold the shares in the Angel One app, close the trade and cancel the stop. Never sell shares the owner bought separately: sell at most the number this plan bought.

### 16.5 Keeping other parts of the app away

- The AI auto-exit accepts only index, option and commodity exchanges today (`EXCHANGE_NOT_FNO`), so it does not sell stocks. Bought shares will still appear as tracked trades, where other checks may react.
- Mark them as `SWING_PLAN` and exclude them from the loss alarms, trade sentinel, desk manager, portfolio exits and stock re-entry watch. Without this, tools built for small intraday losses could interfere with a 20% stop. A test must cover each one.
- **Kill switch:** stops new buys, cancels unfilled buys and sells real swing shares, because the project rule says it closes all positions. A separate **Pause buying** button on the page stops new buys but keeps the shares and their stops.

### 16.6 Stages

| Stage | Turned on when |
|---|---|
| 1. Paper | The backtest check in section 13 passes |
| 2. Button, real money | At least 10 trading days of paper without a missed evening or wrong price, the one-share test passed, and the owner turns it on |
| 3. Automatic, real money | At least 10 real button buys with no duplicate, no missing stop and no share-count difference, at least one real sale completed, and the owner turns it on |
| 4. Larger amounts | At least 30 closed trades, profit after charges above zero even without the 5 best trades, and bought trades doing better than skipped ones |

Stages 2 and 3 show that the **software** works, not that the **plan** makes money. Only stage 4 looks at profit, so the amounts stay small until then.

### 16.7 To check with Angel One before any real buy

1. **Permission to sell.** Selling delivered shares through the API normally needs DDPI on the account, or a TPIN approval each time. If DDPI isn't active, the stop may not be able to sell. The app must refuse real buys until this is confirmed.
2. Whether a GTT sell is accepted on the buy day and the day after, before the shares are delivered.
3. How long a GTT stays active, and how many are allowed.
4. What happens to a GTT on the morning of a split or bonus. If Angel One keeps it at the old price, it sells all the shares at the open, and the new shares arrive later without a stop. The code does not solve this.
5. **One-share test, with the owner present:** buy one share of a low-priced stock, place the stop, read it back, find it in the list, restart the app, cancel it and sell the share. Also:
   - Keep one share overnight, to see how Angel One shows it the next morning.
   - Let one stop fire, to learn its real status names and how its sale looks in the order book.

### 16.8 Extra code and tests

- `live/swing-order.service.ts`, `live/swing-stop.service.ts`, `live/swing-live-check.service.ts`, `live/live-limits.ts`.
- Table `swing_plan_orders`: unique key, trade, side, quantity, price, broker order number, tag, status, and which way it was started (`BUTTON`, `AUTO`, `STOP`, `DAY_120`, `KILL_SWITCH`).
- Tables `swing_plan_settings` (current values) and `swing_plan_settings_history` (every change). Endpoints `GET` and `PUT /api/swing-plan/settings`.
- The page shows **Paper** and **Real** side by side, including the difference in buy price.
- Tests using a fake broker: double tap, tap by someone else, old button, restart halfway through an order, unclear answer, part-filled order, rejected stop, missing stop, not enough cash, each limit, a setting changed between the evening and 09:16, unreadable settings, one share dearer than the money per trade, kill switch, owner sells by hand, owner already holds the same stock, and split while held.
