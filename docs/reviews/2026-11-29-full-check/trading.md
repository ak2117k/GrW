# Live trading pipeline check: 2026-11-29 (Sun, markets closed)

Scope: the last 5 trading sessions, Fri 11-20, Mon 11-23, Wed 11-25, Thu 11-26 and Fri 11-27. Tue 11-24 was an NSE holiday (Guru Nanak Jayanti), with MCX open only in the evening.
Method: read-only psql on grw-postgres, `printenv` (flags only, no secrets), container logs, and code on GrW-speed main (5bcd764f).
All times are IST.

**Caveat:** about 50 fixes landed between 11-28 16:28 and 11-29 00:21 and were deployed at 00:54 on 11-29. They cover the desk guard, hold-list matching, sentinel cadence, the telegram reader, vision, authority and the outbox. Everything below about 11-27 shows the OLD code. None of the fixes has run in a market session yet.

## Funnel per stage (11-26 + 11-27; 11-25 for context)

| Stage | 11-25 | 11-26 | 11-27 | Where calls are lost |
|---|---|---|---|---|
| telegram_messages stored | 205 | 182 | 173 | No ingest gap. All 8 enabled channels posted on each NSE day. The 11-24 dip (95) is the holiday. The listener is alive: last message 11-29. |
| signal_message_classes (all classed) | 205/205 | 182/182 | 173/173 | 0 lost. Images ARE vision-read: 81 of 102 media on 11-26, 75 of 98 on 11-27, parser=vision. The rest are rule/recap/empty. |
| class = SIGNAL | 14 | 21 | 17 | UPDATE_ORPHAN 6 / 7 / 6 per day (images "update (not linked)" or "no earlier signal"). LLM_NOT_SIGNAL 2 / 3 / 1. On 11-23, 28 vision calls failed with a 400 (LLM_FAILED); none since. |
| trade_signals (with token) | 14 (13) | 21 (21) | 17 (15) | 3 rows have no token. All 3 are channel typos (CRUDEOIL 74500 PE, SENSEX 25850 PE, SENSEX 62500 PE), so they are correctly UNRESOLVED. |
| message_readings (reader, MESSAGE_READER=shadow) | 90 | 179 | 170 | Shadow mode, so it adds no trades. The reader called 7 (11-26) and 5 (11-27) messages a CALL where the rules said INFO. These are mostly no-SL option or NSE-cash tips (BHEL 420PE, SX 84000CE, ANGELONE 380CE), so the gate would have dropped them anyway. |
| signal_decisions | 14 | 21 | 17 | 1:1 with signals. No PENDING or stuck rows. |
| → TAKE | 0 | 2 | 1 | |
| → PAPER | 8 | 13 | 10 | Judge SKIP: 7 + 6. Before 09:30 (SIGNAL_LIVE_FROM_IST): 2 on 11-26, 0 on 11-27. Funds INSUFFICIENT: MIDCPNIFTY ×2 on 11-26, BSE on 11-27 (account had ₹10.8k–26.6k free against ₹38–43k needed). NSE cash with no auto-exit venue: KMEW, HINDOILEXP, ICIL. Judge TAKE but delayed_no_room: BHEL. |
| → SKIP | 6 | 6 | 6 | entry_tolerance 3, price_moved/pre_send_price 2 (judge said TAKE; LTP left the band before send), instrument_resolved 2 (the typos), market_hours 2, sl_enforceable 2, trigger_expired 1. |
| signal_orders | 0 | 2 | 1 | SYRMA 1500CE (11-26 14:53) was CANCELLED, unfilled after 60 s. CRUDEOILM 8200CE (11-27 10:39) FAILED with `DESK_GUARD: drawdown ₹5153 ≥ ₹5000`. |
| Live fills | 0 | 1 | **0** | CRUDEOILM16DEC268050CE ×50 filled at 296.04 (11-26 17:11). |
| Exits of app trades | – | PRICE_TRIGGER at 275.1, −₹1,047 after 19 min | – | Correct (the SL was hit). |

**Signal-trader realised P&L, last 5 sessions:**

| Date | Trade | P&L |
|---|---|---|
| 11-20 | CRUDEOILM | −₹1,182 |
| 11-23 | — | +₹18 |
| 11-24 | — | +₹116 |
| 11-25 | (no trade) | — |
| 11-26 | — | −₹1,047 |
| 11-27 | (no trade) | — |
| **Total** | 4 trades in 5 sessions | **−₹2,095** |

Out of 107 channel SIGNALs (11-20 to 11-27), 7 reached an order and 5 filled.

Note: `telegram_signals` (legacy) has had 0 rows since 11-20. The live store is `trade_signals`.

## Component status

### Telegram ingest: WORKING
- 173–205 messages per NSE day across 8 enabled channels. Last message 11-29.
- `parseStatus` was 'pending' on everything until 11-27. It began mirroring the class from 11-28 (fix 008bd65c). This is cosmetic.
- `lastSeenMsgId` = 0 on 3 enabled channels (MCX COMODITY CALL OPTION, Sonic Bull, Stock Gainers), even though they post daily. It should move from 11-28 (008bd65c). NOT VERIFIED yet: no new posts on those channels since the deploy.

### Signal intake / vision: WORKING
- 100% of messages classed.
- vision calls: 84 on 11-26, 78 on 11-27, with 0 ai_calls errors on those days.
- On 11-23, 28 messages were LLM_FAILED with a vision 400 (lost for that day).
- 11-27 had 1 LLM_SKIPPED ("image too old").

### Message reader (shadow): WORKING (observe only)
- 90 / 179 / 170 readings, error 0, ai about 2.6 s.
- 11-28: 7 readings STALE (weekend).

### Signal judge + gate: WORKING, but it lets almost nothing through
- Every signal is decided. The judge's TAKE share is fine: 6 of 21 on 11-26 and 4 of 17 on 11-27.
- **TAKE → live is lost mainly to funds, the 09:30 start, NSE cash (no auto-exit venue), price moving before send, and the desk guard.**
- `risk_cap` fails on nearly every option, but SIGNAL_RISK_CAP_GATE=off makes it non-blocking ("1 lot anyway"), so it is not a loss point.
- The paper path lost one learning row. On 11-27 09:38, BSE was "Trade rejected: Max daily loss limit reached: loss=12482.44, limit=5000". The paper risk manager counted that morning's paper ai-skip losses (−₹12,482) against the ₹5,000 live limit.

### Order placement (Angel): DEGRADED (1 live fill in 3 sessions)
- 11-26 SYRMA: a limit order unfilled within 60 s and cancelled, so the call was lost.
- 11-27 CRUDEOIL: blocked by the desk guard (see problem #1).
- No broker rejects. Every order placed had a broker order id.

### Desk manager (DESK_MANAGER=live): DEGRADED
- `desk_manager_runs` exist only for 11-27 (first live day): 288 runs, 10:24:57–23:53:35, about every 3 min.
- 10 errors, all at 10:24–10:43: "compiled grammar is too large" 400 (fixed by ffbcf50e).
- avg ai_ms 13.8 s, max 46.8 s. 11:00–12:00 averaged 31.8 s.
- 2 runs never finished: 11:31:13 and 17:25:14. They have `finished_at` NULL, no reply and no error, and they stay stale.
- Decisions:

| Action | Count | Outcome |
|---|---|---|
| NO_ACTION | 607 | – |
| WATCH | 36 | – |
| FLAG_DATA_HOLE | 33 | – |
| TIGHTEN | 15 | all armed as price triggers |
| BOOK | 2 | 1 DONE (BHARATFORG 14:29, filled); 1 REFUSED (tracker already closed) |
| BRIEF | 1 | – |
| OPEN | 5 | all 5 REFUSED |

- The 5 OPENs were refused as follows:
  - CRUDEOIL ×3: funds INSUFFICIENT, with ₹30,454, ₹1,309 and ₹29,408 free against about ₹38.5k needed.
  - NIFTY 11:42: "NIFTY is on the owner's hold list (AI_AUTO_EXIT_HOLD **NIFTY09NOV2624300CE**)". An expired contract on the hold list blocked the whole underlying. Main now matches exactly (`holdNames` `h === u`), so this is fixed but not yet proven live.
  - NIFTY 13:04: desk guard drawdown ₹5,058.
- FLAG_DATA_HOLE themes: the "day" and "trend15m" blocks timed out for every instrument; NIFTY/SENSEX/CRUDEOIL instrument blocks were missing; the level book was empty; recentExits was unavailable. The manager decided with a hollow packet for much of 11-27. W4 fixes (pre-warmed 15m cache, level books) were deployed 11-29 but are untested.
- The manager placed 0 live entries.

### Desk guard: BROKEN on 11-27 (fix deployed, unverified)
- `desk_guard_events`: 2 rows, both blocked, at 10:39 (signal CRUDEOIL, ₹5,153) and 13:03 (manager NIFTY, ₹5,058).
- The app's own realised P&L that day was 0. Owner trades were +₹1,227 at 10:39.
- The ₹5k drawdown matches the owner's HELD MAZDOCK put unrealised (−₹5,099 at 10:16, −₹5,211 at 12:20). The guard counted an owner manual, hold-listed position and stopped app entries for the day.
- Main now says the guard counts only app trades with a `signal_orders` row and not on the hold list (pnl-path.ts:52, ce8d8d0b / 4fda131c / 8e476d55).
- `desk_guard_state` is empty, so there is no pause in force.

### Trade sentinel looks: DEGRADED (cadence)
- `sentinel_verdicts` per day:

| Date | Verdicts | Trackers |
|---|---|---|
| 11-25 | 450 | 20 |
| 11-26 | 56 | 11 |
| 11-27 | 68 | 14 |

- First look comes 0.2–2.1 min after entry on every position.
- **Gaps over 10 min while the venue was open, on live (non-held) positions: 5 positions.**

| Date | Position | Max gap |
|---|---|---|
| 11-27 | CRUDEOIL16DEC268350CE | 19.2 min (6 looks in 61 min) |
| 11-25 | CRUDEOILM 7800CE | 15.6 min |
| 11-26 | IDEA 13CE | 15.6 min |
| 11-26 | CRUDEOILM 8050CE | 15.2 min |
| 11-27 | NIFTY 25750PE | 14.4 min |

- The held MAZDOCK was looked at every ~30 min, even when `reviewInSec` was 300.
- Fix 6524383d (11-28) changes this to "live every 10 min, held hourly"; unverified.
- `paper_sentinel_looks`: 54 on 11-26, 52 on 11-27 (alive).

### Exit execution (AI_AUTO_EXIT live): WORKING, with caveats
- `ai_exit_executions` FILLED per day: 9 on 11-25, 5 on 11-26, 11 on 11-27. Types: FLOOR_HARD_EXIT, PRICE_TRIGGER, TARGET_LADDER, INTRADAY_CARRY, MANUAL, and one "Hard risk".
- Skips:
  - 11-25: OPEN_ORDER_EXISTS ×6 (the known SENSEX −₹3,646 case). There have been none since 11-25.
  - EXCHANGE_NOT_FNO: 24 on 11-25 (owner's NSE cash shorts).
  - OWNER_HOLD: 10 on 11-26 and 13 on 11-27, all MAZDOCK.
  - GATED_THESIS_INTACT: 8 on 11-26. Example: NATIONALUM's ₹2,000 hard-loss exit was gated 4× from −₹2,156 to −₹2,530 and finally sold at the ₹3,000 absolute cap at −₹3,092. BSE (11-27) also sold at the ₹3,000 cap (−₹3,394).
- **11-20: DAILY_CAP stopped exits for 5 hours.** COPPER23NOV261110PE got 205 SKIPPED/DAILY_CAP rows from 18:16 to 23:30 (AI_AUTO_EXIT_DAILY_CAP=15). Target-trail and green-floor exits were ignored and it closed at −₹325 instead of in profit. 11-27 had 11 fills, so the cap is within reach on a busy owner day.
- Stuck row: 1 `ai_exit_executions` row has been PLACED since 10-14 16:31 (CRUDEOIL17NOV269000CE, orderStatus complete, tracker CLOSED). It is cosmetic but never reconciled.
- `latencyMs` was negative on some fills (−453, −226). Fixed in aa5a88c5.

### Exit authority / trade alarms: NOT VERIFIABLE
- TRADE_AGENT_AUTHORITY=live. The boot check was sent (`telegram_outbox`, 11-29 00:54). Ports are bound and owner-button polling is running (2 getUpdates 502/timeout warnings).
- `trade_alarms` has **0 rows ever**. The feature merged 11-27 17:19 with default off, so it has never run in a market session. Monday is its first live day.

### Open positions / held list: DEGRADED (owner decision)
- 27 OPEN trackers: 26 HOLDING (demat, dated 10-12) and 1 POSITION.
- The POSITION is **MAZDOCK29DEC261760PE ×225**: entered 11-25 12:13 at 44.9, last LTP 25.2, **−₹4,433**.
  - The sentinel said EXIT_NOW / BROKEN on every look all of 11-27. The 11-27 worst was −₹5,267.
  - Every exit was SKIPPED as OWNER_HOLD. The STOCK_OPT hard-loss ceiling is ₹3,000.
- AI_AUTO_EXIT_HOLD has 10 entries. 9 are expired contracts (Oct/Nov: RELIANCE27OCT, IDEA27OCT, SUZLON27OCT, IDEA23NOV, NIFTY09NOV, LAURUSLABS23NOV, DIVISLAB23NOV ×2, PAYTM23NOV) plus MAZDOCK.
- Paper: 11 stale open paper trades since 09-18 (owner said keep). Several are past expiry and log "OPEN past its contract expiry" 24× per boot.

### Paper engines: running but inert
- **ENTRY_ENGINE=paper:** 295–311 decisions per day. ENTER 36 / 18 / 48 on 11-25 / 26 / 27.
  - Only **1 paper trade in 3 sessions** (SILVER PE on 11-25, +₹8,503). The AI entry judge returned WAIT on almost every ENTER.
  - Its 2–3 week scoring gate will not get a sample at this rate.
- **AI_SETUPS=paper:** 15 rows in 3 days, 0 trades.
  - 11 were SKIPPED "market closed": they ran at 22:40 and 09:05 on NFO, and 19:25.
  - Others were "after last entry time", "open live position", or missing data (bars15m timed out, no instrument for BHARATFORGE).
  - Progress toward the ≥20-traded gate is 0.
- **Signal paper learn (SIGNAL_PAPER_LEARN=on): WORKING.** Paper trade counts were 9 / 13 / 6, P&L +₹9,506 / −₹758 / +₹2,978.

### Kill switch / loss limits: configured but never exercised
- `core_kill_switch`: 0 rows ever, so it has never been activated and is inactive.
- `core_risk_limits` (owner): maxDailyLoss ₹5,000 (BLOCK_ENTRIES), maxRiskPerTrade ₹3,000, maxOpenPositions 10 (OPTIONS_BUY 2), optionsMaxPremiumPerTrade ₹2 lakh.
- Other limits in env:

| Setting | Value |
|---|---|
| HARD_LOSS_EXIT_RUPEES | 2000 |
| HARD_LOSS_ABS_RUPEES | 3500 |
| HARD_LOSS_CEILING_BY_CLASS | INDEX_OPT 5k / STOCK_OPT 3k / GOLD 7.5k / MCX 5k |
| SIGNAL_MAX_TRADES_PER_DAY | 5 |
| SIGNAL_MAX_LOTS | 1 |
| Desk guard drawdown | ₹5,000 |

- The api and agents-trading containers have identical trading env.
- Account-level realised P&L from trade_trackers, mostly the owner's manual trades:

| Date | Realised |
|---|---|
| 11-20 | −₹6,374 |
| 11-23 | −₹2,556 |
| 11-24 | +₹371 |
| 11-25 | −₹8,127 |
| 11-26 | −₹10,205 |
| 11-27 | +₹2,409 |

- The ₹5k daily-loss limit was exceeded on 11-25 and 11-26 by owner trades. It only blocks app entries, so it had no effect on those losses.
- `daily_performance` is empty, so there is no daily P&L rollup.

## Ranked problems (most harmful to trading first)

1. **The desk guard counted the owner's held MAZDOCK loss as app drawdown and blocked all app entries on 11-27.** It blocked the signal CRUDEOIL TAKE (10:39) and the manager NIFTY OPEN (13:04), so the app made 0 live entries. A fix was deployed on 11-29 but is unverified. Check the first `desk_guard_events` on Monday.
2. **Funds starvation.** The account showed ₹1.3k–30k free against ₹38–43k needed. 3 judge-TAKEs went to paper and 3 manager OPENs were refused on 11-26/27 for funds alone. The owner's own positions and margin are using the capital the app trades with.
3. **The MAZDOCK put is held through −₹4.4k (worst −₹5.3k) against a ₹3k ceiling**, with the sentinel saying EXIT_NOW on every 11-27 look. This is the owner's hold-list choice. The hold list also carries 9 expired contracts, which made the old code refuse NIFTY manager OPENs; fixed on main by exact match.
4. **The AI_AUTO_EXIT_DAILY_CAP=15 can silently disable all exits for the rest of the day.** On 11-20 it caused 205 skipped exits over 5 h on COPPER. On 11-27, 11 fills were already used.
5. **The desk manager decides on hollow packets and its runs can hang.** 33 FLAG_DATA_HOLE (day / trend15m timeouts, missing NIFTY/SENSEX/CRUDEOIL blocks), 2 runs left unfinished, and 10 grammar-400 failures at the start.
6. **Sentinel cadence gaps of 14–19 min on 5 live positions while the venue was open**, and 30-min looks on the held position. The 10-min fix is unverified.
7. **The paper engines starve their own gates.** ENTRY_ENGINE made 1 trade in 3 sessions (the AI judge always says WAIT). AI_SETUPS made 0 trades, with 11 of 15 runs scheduled when the market was closed.
8. **Exit authority / trade_alarms has never run** (0 rows). It is live for the first time on Monday, so watch it.
9. **Smaller items:**
   - SYRMA limit cancelled unfilled after 60 s (1 TAKE lost).
   - The paper daily-loss check uses paper losses against the live ₹5k limit (1 learning row lost).
   - 1 PLACED row stuck since 10-14.
   - `daily_performance` is never written.
   - `lastSeenMsgId` = 0 on 3 channels.
