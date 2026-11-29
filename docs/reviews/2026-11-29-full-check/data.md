# Full check 2026-11-29: market data and what the app shows

Scope: candle stores, option-chain/OI capture, instrument master, level books/chart-context, MBM, news/events, global cues/VIX, live feed, and which web pages depend on dead data.
Method: read-only psql on grw-postgres, `docker logs` (grw-api only has about 12 h of logs; it was recreated by the 00:54 IST deploy, so earlier log lines are gone), a GET to the internal mbm `/health` and `/behaviour/NIFTY` endpoints, and code in GrW-speed@5bcd764f (= prod).
Time: VPS clock 2026-11-29 06:36 UTC (12:06 IST, Sunday). Last NSE session Fri 11-27, last MCX session Fri 11-27 (ended 23:55 IST).

## Summary table

| Component | Status | Evidence |
|---|---|---|
| candles_1m: NIFTY / BANKNIFTY / FINNIFTY / SENSEX (+SENSEX fut) | WORKING | 11-27: 368 of 375 session bars each. 7 one-minute holes at the same minutes on every token (10:10, 10:43, 10:57, 11:09, 11:31, 11:44, 12:59). Prior days 371–375 |
| candles_1m: MCX CRUDEOIL / CRUDEOILM / GOLD / SILVER / NATURALGAS | WORKING | 11-27: 886 of 895 bars (09:00–23:55) each. NATURALGAS line 578249 only exists since 11-25 (rolled) |
| candles_1m: MIDCPNIFTY (NSE 99926074), BANKEX (BSE 12), INDIA VIX | BROKEN (never stored) | 0 rows ever in candles_1m. Index lines are pinned only on demand. VIX exists only in mbm_bars_1m (INDIAVIX, last 11-27 15:29 IST) |
| candles_1m: COPPER | DEGRADED | 578634 (COPPER30NOV26FUT, **expires Mon 11-30**) has only 121 bars on 11-27 (20:20–22:20). Boot log: "No FUT contracts found for COPPER" |
| candles_1m: stocks | WORKING | 53 NSE stock tokens on 11-27, 380–544 bars each. These are watch/position lines; there is no fixed "top stocks" set |
| candles_1m hygiene | DEGRADED (low) | Ghost off-session tick bars every night and weekend (e.g. 50 tokens at Sat 02:00 / Sun 12:06 IST; LALPATHLAB/BODALCHEM tick every 10 min on Sunday). Reads are session-filtered since cc2028a8, so this is storage noise only |
| Hub nightly fix-up (`hub-candle-fixup`, 00:15 IST Tue–Sat) | BROKEN (silent) | job_runs SUCCESS every night (last 11-28 00:15 IST, 97 s, 81 instruments marked covered for 1m). But NIFTY has **0 broker-sourced 1m bars since 11-16**. Only about 10 traded contracts per day get broker bars. It writes **no 1d and no 1h bar, ever** |
| candles_1d (hub) | BROKEN (never worked) | 712 rows, max ts 2026-09-30 18:30Z (the 10-01 bar). The table was created by the 10-08 migration, so these rows are the initial seed. candle_coverage 1d max day 10-27 (the old rule that marked days covered with no bars) |
| candles_1h (hub) | BROKEN (never worked) | 1,121 rows, max 2026-10-08 17:30Z. candle_coverage 1h max day 10-27 |
| Legacy Prisma `candles` (1m/5m/15m/1h/1d) | WORKING | 1d current to 11-27 for 204 instruments incl. NIFTY, BANKNIFTY, FINNIFTY, SENSEX, sector indices, MCX futures. Boot backfill fetched OK. MIDCPNIFTY and BANKEX are absent here too |
| Option chain: oi_snapshots | WORKING | 4.41 M rows, last 11-27 23:55 IST (MCX) / 15:30 IST (NFO/BFO). 11-27 rows: NIFTY 10.6k, BANKNIFTY 10.6k, FINNIFTY 10.6k, MIDCPNIFTY 10.5k, SENSEX 10.3k, GOLD 49k, SILVER 49k, CRUDEOIL 24.8k, NATURALGAS 24.6k |
| Option chain: CRUDEOILM | BROKEN since 11-26 17:30 IST | Last CRUDEOILM option oi_snapshot 2026-11-26 17:30 IST. The app's own inputs_health_alerts row on 11-27: "NO_CHAIN CRUDEOILM … 510 min while MCX is open" |
| Option chain: BANKEX | BROKEN (never captured) | No BANKEX rows in oi_snapshots, option_chain_snapshots or mbm_chain_snapshots |
| option_chain_snapshots / oi_wall_snapshots | WORKING (on demand) | NIFTY 72 snapshots on 11-27 (last 15:15 IST), BANKNIFTY 17, CRUDEOIL 14, GOLD 27. Stock chains on demand |
| mbm_chain_snapshots | WORKING | NIFTY and BANKNIFTY 148 each on 11-27. Stock chains on demand |
| nifty_oi_history (OI backfill) | WORKING | Last 11-27 15:35 IST (FIVE_MINUTE) |
| Instrument master refresh | WORKING, hygiene DEGRADED | Boot refresh 11-29 00:56 IST upserted 81,739 rows. But 25,910 rows are still `isActive=true` with expiry < today (NFO 20,137, MCX 3,500, BFO 2,273; all November expiries). 974 (exchange, token) pairs have more than one active row |
| Level books | DEGRADED | In-memory. Boot seeded only 5 books (NIFTY, BANKNIFTY, FINNIFTY, CRUDEOIL, COPPER). There is no seeded book for SENSEX, MIDCPNIFTY, BANKEX, GOLD, SILVER or NATURALGAS (built on demand, if at all). COPPER's book is on an expiring contract |
| Chart-context / S/R (`/signals/chart-context`) | WORKING (source OK) | Built from the legacy adapter and legacy `candles` (fresh), not from hub candles_1d. Live availability not checked: the endpoint needs auth |
| MBM (move-size model) | WORKING (30m), 60m off by design | 30m: 73 predictions on 11-27, all outcomes filled, live AUC 0.633 over 1,312. 60m was auto-demoted 11-26 ("live AUC 0.597 over 1200"), so it has no rows on 11-27. stock-move model scored 216/219 on 11-27 |
| News ingestion | WORKING | 839 articles 11-27, 72 so far today; last fetch 12:00 IST today; news_ai_reads and news_impacts written 12:00–12:15 IST today |
| News: AI sentiment | DEGRADED | Log: "AI sentiment engine unavailable (getaddrinfo ENOTFOUND ai-engine.invalid) — keyword analysis". inputs_health_alerts 11-27: "NATURALGAS: entry engine news input NO_DATA on 33/33 checks" |
| Market events | WORKING (one stale source) | All sources refreshed 12:15 IST today. "yahoo (estimate)" results not refreshed since 11-20 |
| Global cues (BZ=F, CL=F, ES=F) | WORKING | OK rows to 11-28 01:30 IST (US Friday close) |
| VIX / FII | DEGRADED | VIX only in mbm_bars_1m, nowhere in the hub or legacy candle tables. No FII table in prod (FII data exists only in research files) |
| Live feed / hub | NOT VERIFIABLE (closed); last session WORKING | Legacy WS subscribed 29 tokens at boot. Sunday: "WS ticks: 12 in 60s across 1 tokens". client_feed_reports 11-27: 27 offline and 6 stale browser reports, 17 recovered without reload, max 3,745 s since last tick. Boot quote seed: 18/29 OK, 11 sector indices AB4030 |
| Post-deploy historical burst | DEGRADED | Between 00:56 and 01:02 IST after the 00:54 deploy: 229 "Historical fetch throttled … ONE_DAY", 24 "returning [] (not cached)". On a trading-day deploy this starves charts and scanners |
| Web Charts page 1h / 1d / 1w / 1mo | BROKEN (silent) | HUB_SERVES_CHARTS=true, so these come from candles_1h / candles_1d. History stops at 10-08 (1h) / 10-01 (1d), then today's bar from 1m. The web ignores the `incomplete` field |

## Details and evidence

### 1. candles_1m (hub, tick and broker rows)
- Table range 2026-10-01 03:45Z to 2026-11-29 06:36Z. Last 7 days: 98,592 tick rows and 6,487 broker rows.
- 11-27 session bars (09:15–15:29 IST, 375 expected): NIFTY 99926000, BANKNIFTY 99926009, FINNIFTY 99926037, SENSEX 99919000 and SENSEX26DECFUT 1145756 each have 368. The missing minutes are the same on every token (one shared feed hiccup about every 15–40 min).
- Same check per day since 10-26: 364–375 on normal days. 11-10 and 11-24 are near-empty, but those are NSE holidays (Diwali Balipratipada, Guru Nanak Jayanti). 11-08 has 112 bars (Muhurat).
- MCX 11-27 (09:00–23:54 IST, 895 expected): 886 each for 576264 CRUDEOIL18DEC26FUT, 576265 CRUDEOILM18DEC26FUT, 495213 GOLD04DEC26FUT, 495214 SILVER04DEC26FUT, 578249 NATURALGAS28DEC26FUT.
- MIDCPNIFTY 99926074 and BANKEX BSE 12 (the token in market-hub/underlying.ts): **zero rows ever**. `signal-generator/services/index-volume.ts:40` still uses `99919012` for BANKEX, which is not in the master.
- NIFTY IT / NIFTY MIDCAP 50 are only partly stored (204 of 375 on 11-27). They are context lines, not underlyings.
- MCX feed tokens at boot: MarketFeedService first resolved far-month contracts (SILVER03SEP27FUT, CRUDEOILM17DEC27FUT, NATURALGAS23FEB27FUT). It then "synced from DB" to the near-month tokens above, which is correct, and COPPER to 578634 = COPPER30NOV26FUT, which expires Mon 11-30.

### 2. Hub nightly fix-up and candles_1d / candles_1h: dead, with a false SUCCESS
- Writer: `CandleStore.fixup()` (apps/api/src/modules/market-hub/candles/candle-store.ts:166), called by `MarketHubService.nightlyCandleFixup` at `0 15 0 * * 2-6` IST (market-hub.service.ts:309). The same CandleStore also reads through on chart requests. Nothing else writes candles_1d or candles_1h.
- job_runs `hub-candle-fixup`: SUCCESS every night, 72–124 s (11-24 holiday: 17 s).
- candle_coverage: 1m marked for 60–81 instruments per day up to 11-27. 1d and 1h last marked 10-27, when the old rule marked days covered with no bars (candle-store.ts:67-72 documents this). Since then the NEEDS_A_BAR rule keeps them uncovered, so every night re-asks and still gets nothing.
- Has it ever worked? candles_1d holds 712 rows with ts ≤ 2026-09-30 18:30Z and the table was created by migration 20261008120000, so those rows are the seed. candles_1h stops at 10-08. **No 1d or 1h bar has ever been written by the hub in prod.**
- The 1m part is also empty for indices and stocks. NIFTY's last broker-sourced 1m bar is 2026-11-16 15:07 IST. On 11-27 only 10 tokens have broker rows, all traded contracts (NIFTY01DEC26 PEs, BHARATFORG, BSE, CRUDEOIL 8350CE), most likely from interactive reads. The fix-up marked NIFTY 1m covered, which happens only on a successful answer. So the broker answered with **empty data**, not an error, for the index and stock windows.
- The legacy path on the same Angel account fetches ONE_DAY fine: boot log `NIFTY/1d: fetched=1`, "Historical raw … status=true … SUCCESS dataLen=1". The legacy `candles` 1d is current to 11-27 for 204 instruments. So the broker can serve daily bars; the hub fix-up path does not get them.
- Root cause not proven. The nightly report (FixupReport with samples) lives only in memory (`HubEngine.lastFixup`) and in a log line ("Candle fix-up …: … — NO daily bar written"), and both were lost when the container was recreated. `/healthz/detail` needs auth.
  - Lead (a): the 00:15 IST timing. Angel answers previous-day windows empty just after midnight, or the owner session is stale then. The 00:56 IST legacy fetch the same night worked.
  - Lead (b): the hub's `getCandleWindow` / Governor path itself.
- To confirm, read the warn line from the next fix-up (Tue 12-01 00:15 IST, for Mon 11-30). Or have the owner run `POST /api/admin/market-hub/fixup?day=2026-11-27` in the day and read the returned `samples`. That call writes, so it is outside this check.
- Readers of hub candles_1d / candles_1h:
  - The chart endpoint `GET /api/market-data/instruments/:token/candles` through `serveChartFromHub` (HUB_SERVES_CHARTS=true in prod). 1h, 1d, 1w and 1mo history come from these tables (candle-store.ts:146-150).
  - `night-report.repository.ts:157` (max ts / count of candles_1d).
  - `signal-intake.repository.ts:241`, now only a fallback behind candles_1m, so it is harmless.
  - The equity-sentinel F6 relative-volume spec plans ADV20 from candles_1d, which would be dead if built as specced.

### 3. Legacy `candles` table (Prisma, AngelOneAdapterService path)
- 1d: 31,234 rows, max 2026-11-26 18:30 (= 11-27 IST bar). 1h max 11-27 15:30 IST, 15m max 11-27 16:00 IST, 1m max 11-27 16:08 IST.
- Indices present: NIFTY, BANKNIFTY, FINNIFTY, SENSEX and 13 sector indices. Not present: MIDCPNIFTY, BANKEX.
- Off-session rows on Saturday exist too (15m 2026-11-28 01:15, 1m 01:27, stored without a timezone).
- `DailyCandleBackfillCron` boot run logs "BSE:SENSEX — broker returned no 1d candles from 2026-10-14T19:28". Its cursor for SENSEX is wrong, though the table holds SENSEX 1d to 11-27 from the other writer. Minor.

### 4. Option chain / OI
- oi_snapshots (hypertable): 4,411,695 rows, last 2026-11-27 18:25:11Z (23:55 IST).
- Per underlying on 11-27, rows (contracts): GOLD 49,218 (264), SILVER 49,111 (264), CRUDEOIL 24,814 (96), NATURALGAS 24,632 (88), BANKNIFTY 10,592 (101), NIFTY 10,590 (97), FINNIFTY 10,557 (101), MIDCPNIFTY 10,473 (163), SENSEX 10,300 (102), COPPER 6,534 (22).
- Single-contract stock rows include `031NSETEST`, `061NSETEST` and other NSE test instruments (129 rows each). That is noise.
- CRUDEOILM: last option snapshot 2026-11-26 12:00Z (17:30 IST). The app alerted NO_CHAIN on 11-27 12:00Z.
- BANKEX: none anywhere.
- option_chain_snapshots: NIFTY last 11-27 15:15 IST (72 that day), BANKNIFTY 17, CRUDEOIL 14, GOLD 27, MAZDOCK 222. MIDCPNIFTY last 11-26 12:20 IST, FINNIFTY last 10-16.
- mbm_chain_snapshots: NIFTY 148 and BANKNIFTY 148 on 11-27. Stocks on demand.
- nifty_oi_history: last ts 11-27 10:05Z.

### 5. Instrument master
- Boot refresh 11-29 00:56 IST: "Upserted 81,739 instruments", cache 114,470–115,519.
- Active but expired: NFO 20,137, MCX 3,500, BFO 2,273, all with November 2026 expiries; 9 from October.
- 974 (exchange, token) pairs have more than one active row. The token-reuse fix (db06d131) resolves contracts through contractByToken, but any naive token→symbol join still lands on old contracts. Example: NFO 58875 / 58872 resolve to `BANKNIFTY25AUG26…` and they tick daily.
- Synthetic `segment=COMMODITY` alias rows (GOLD, SILVER, CRUDEOIL, NATURALGAS, COPPER) share tokens with the real FUT rows.

### 6. Level books / chart-context
- LevelBookCron boot: "Seeded 5 level books" (universe NIFTY, BANKNIFTY, FINNIFTY, CRUDEOIL, COPPER).
- "No OR 15m candle … skipping" on Sunday is expected.
- CRUDEOIL/COPPER 1h/15m/5m boot backfill "broker returned no rows" on a weekend is expected. COPPER 1d also returned no rows.
- chart-context S/R uses `angelOneAdapter.getHistoricalData` and legacy candles, which are fresh, so it is not tied to dead candles_1d.

### 7. MBM
- mbm `/health`: models {NIFTY: [30m]}, lastRun 2026-11-27 10:00:45Z, live 30m AUC 0.6328 over 1,312.
- ai_models: `mbm-move-nifty-60m-20261020` active=false, gateReasons "DEMOTED 2026-11-26 live AUC 0.597 over 1200". This is the auto-demotion working, so 60m has no rows from 11-27.
- mbm_predictions 30m: 73 on 11-27, all with outcomes; data_quality ok on 749 of 749 in 10 days.
- mbm_bars_1m: NIFTY, BANKNIFTY, INDIAVIX and 8 EQ series, last 11-27 15:29 IST.
- grw-mbm container printed no log lines in 80 h.

### 8. News / events / cues
- news_articles 50,321 rows; 750–840 per weekday; last fetch 06:30Z today.
- Stale feeds: ET Tech since 11-27, ET Commodities since 11-26, CNBC Economy since 11-23.
- NewsSentimentService cannot reach the AI engine (`ai-engine.invalid`) and uses keyword analysis.
- market_events refreshed 06:45Z today. Yahoo earnings estimates have not refreshed since 11-20.
- global_price_snapshots BZ=F, CL=F, ES=F OK to 11-27 20:00Z.

### 9. Live feed
- grw-api boot: Angel WS connected, 29 tokens subscribed (6 indices, 13 sector indices, 5 stocks, 5 commodities).
- Quote seed 18/29: 11 sector indices AB4030 "Unable to fetch market data". This is expected on a weekend for some, but 99926015/027/039 fail on every quote.
- Hub lines are pinned on the owner session (HUB_SLOT_CAP=50). No hub-specific log lines are emitted, so subscription count and reconnects cannot be read from logs.
- client_feed_reports (browser): every weekday since 11-19 has 5–30 "offline" reports. 11-27: 27 offline, 6 stale, 17 recovered without reload, max 3,745 s since last tick.

### 10. Web pages on dead data
- `apps/web/src/pages/charts/ChartsPage.tsx` with `hooks/useChartData.ts` call `/market-data/instruments/:token/candles`.
  - Timeframes 1h (365 d window), 1d (365 d), 1w (730 d) and 1mo (3,650 d) are served by the hub from candles_1h / candles_1d.
  - Result: history ends 2026-10-08 (1h) / 2026-10-01 (1d, 1w, 1mo), then a gap, then only today's bar built from 1m.
  - The response carries `incomplete` ranges, but the web only logs them (`logGapDiagnostic`), so the user sees no warning.
- 1m/5m/15m/30m charts read candles_1m and are fine.
- No other web page calls the candle endpoint. Chart-context S/R and backtest use other paths.

## Ranked problems (most harmful to trading first)

1. **No index line for MIDCPNIFTY or BANKEX, and no BANKEX chain.** candles_1m has never held a MIDCPNIFTY (99926074) or BANKEX (BSE 12) row. BANKEX has no oi_snapshots or chain at all. Both are tradable signal underlyings (any F&O, live). A live trade there gets an exit sentinel and noise unit with no stored spot history and no OI. On BANKEX this is the same blindness the 11-26 fix targeted; it only pins once a position exists.
2. **CRUDEOILM option chain capture stopped 11-26 17:30 IST.** The CRUDEOILM18DEC26FUT line is live, so CRUDEOILM option trades run without OI walls. The app raised NO_CHAIN on 11-27.
3. **The hub nightly fix-up is a silent no-op that reports SUCCESS.** No 1d or 1h bar has ever been written. The 1m fix-up gets empty broker answers for every index and stock (NIFTY's last broker bar was 11-16). Tick bars, with their 7 or more missing minutes a day, are never corrected. Every night is recorded as SUCCESS. Cause unproven; see §2.
4. **Charts 1h/1d/1w/1mo silently show history ending 10-08 / 10-01.** HUB_SERVES_CHARTS=true routes them to dead candles_1h / candles_1d, and the web ignores `incomplete`. The owner reads daily and weekly levels from charts for the top-down method.
5. **COPPER front month expires Mon 11-30 and the feed cannot find a successor** ("No FUT contracts found for COPPER"). The level book is seeded on the expiring 578634 contract, which had only 121 bars on 11-27.
6. **The post-deploy historical burst throttles about 250 ONE_DAY calls in 6 minutes,** some returning [] that is not cached. A deploy during market hours would starve charts and scanners (see the scarce-resource ceilings).
7. **25,910 expired contracts are still `isActive`, and 974 tokens have duplicate active rows.** Any lookup that bypasses contractByToken resolves the wrong contract.
8. **News AI sentiment is down** (ENOTFOUND ai-engine.invalid), running on keyword fallback. NATURALGAS entry-engine news input was NO_DATA on 33/33 checks on 11-27.
9. **VIX is stored only by MBM, and there is no FII data in prod.** The hub has no VIX line.
10. **Ghost off-session tick bars and test instruments in oi_snapshots.** Reads filter them, so this is storage and analytics noise.
