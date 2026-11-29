# Infrastructure and operations check — GrW prod VPS (157.10.98.70)

Checked: Sun 2026-11-29 12:06–12:15 IST (taken from the VPS). Markets closed. Everything was read only.
All times are IST unless marked UTC.

## 1. Containers — WORKING
`docker ps -a` and `docker inspect` (restart count, health):

| container | status | restarts | started (IST) | image |
|---|---|---|---|---|
| grw-api | Up 11 h (no healthcheck defined) | 0 | 11-29 00:54 | grw-api:5bcd764f |
| grw-agents-trading | Up 11 h healthy | 0 | 11-29 00:54 | same |
| grw-agents-reading | Up 11 h healthy | 0 | 11-29 00:54 | same |
| grw-agents-background | Up 11 h healthy | 0 | 11-29 00:54 | same |
| grw-mbm | Up 5 d healthy | 1 | 11-24 12:01 | grw-mbm:current |
| grw-postgres | Up 7 d healthy | 0 | 11-22 00:36 | timescale/timescaledb:latest-pg17 |
| grw-redis | Up 7 d healthy | 0 | 11-22 00:36 | redis:7-alpine |
| grw-caddy | Up 7 d | 0 | 11-22 00:36 | caddy:2-alpine |

All containers run image 5bcd764f, which is the expected latest deploy. grw-api has restart=unless-stopped, **no memory limit and no Docker healthcheck**. The agents are capped at 160 MB each and use 16–36 MB.

## 2. VPS resources — DEGRADED (tight but not failing)
- 1 vCPU. Load average 0.24 / 0.20 / 0.14. CPU is about 83 % idle.
- RAM is 1919 MB in total: 1437 MB used, **481 MB available**, and **558 MB swap in use** (of 2 GB). grw-api uses 329 MB, grw-postgres 349 MB and grw-mbm 256 MB (its cap is 400 MB).
- Disk: `/` is 20 GB with **16 GB used (83 %) and 3.3 GB free**. /var/lib/docker takes 11 GB (Docker volumes 3.4 GB, images 5.7 GB of which 0.98 GB can be reclaimed). /opt/grw/backups takes 1.2 GB (3 dumps kept, KEEP_LOCAL=3) and /opt/grw/exports 125 MB.
- The kernel log has no OOM kills in the last 8 days. `systemctl --failed` lists only rc-local.service, which is harmless.
- Risk: the monthly restore test (section 5) builds a full copy of the 2.45 GB DB inside the same disk while only 3.3 GB is free.

## 3. Postgres — WORKING
- DB size is **2452 MB**: public schema 1235 MB and Timescale chunks 1198 MB.
- Hypertables: candles 576 MB, oi_snapshots 498 MB, backtest_bars 84 MB, candles_1m 40 MB.
- Largest plain tables: nifty_oi_history 344 MB (1.76 M rows), backtest_fo_eod 236 MB (0 live rows reported, so it may be an unanalysed or abandoned research table), option_chain_snapshots 133 MB, ai_calls 82 MB (13 k rows), instruments 71 MB, news_articles 57 MB, sentinel_verdicts 54 MB.
- Connections: 19 in total (1 active, 12 idle).
- Log over 48 h: 53 ERROR lines. Most are ad-hoc human or agent queries with wrong column names (`column ":"`, `created_at`, `time`, `messageId`, and others). They are not app errors.
- There are 5 `could not serialize access` errors, all within seconds of an API restart or deploy (11-27 13:00, 15:38, 17:24, 17:25; 11-29 00:54). This is boot contention and is not recurring.
- No FATAL, PANIC or out-of-memory entries.

## 4. Redis — WORKING
- 2.29 MB used of 128 MB maxmemory (policy noeviction). AOF and RDB status are ok. 0 evicted keys, 0 rejected connections, 33 clients, 18 keys.
- Bull queues: signal-review has 0 waiting/active/failed and 9 completed. news-fetch is empty. watch-rescore has 1 delayed job. **No failed jobs.**

## 5. Systemd timers / ops jobs
| unit | schedule | last run | result | status |
|---|---|---|---|---|
| grw-deploy | every 2 min | 11-29 12:09 "up to date (5bcd764)" | success | WORKING |
| grw-backup | daily 00:15 IST (18:45 UTC) | 11-29 00:15–00:17 | success | WORKING (one retry each night) |
| grw-mbm-export | daily 01:15 IST | 11-29 01:15 | success | WORKING |
| grw-restore-test | monthly, 1st of month 01:00 IST | 11-02 01:00 (per timer) | unknown | NOT VERIFIABLE |

- **Backups: present and recent.** Local copies are grw-20261126/27/28 at 414, 434 and 435 MB. R2 (`rclone lsl r2:grwbackus` run as the grw user) has a dump for every day from 11-23 to 11-28, with sizes matching the local files. Each dump is checked with `pg_restore --list` before it is kept.
  - Every night the R2 upload fails on its first attempt (`Failed to copy: NotImplemented ... status code 501`) and succeeds on attempt 2/3. It works today, but it has no margin: one more failure on the retry would give exit 3. The backup unit's failure alert goes to Telegram, which is now configured.
  - RESEARCH_BACKUP_DIR is not set in ops.env, so research files are not backed up. `r2:.../research-backup` is empty.
- **Restore test:** the timer says the last trigger was 2026-11-02 01:00 IST. The journal only goes back to 11-26, and /opt/grw/backups/restore.log is dated 10-08 and contains only `set_config`. So there is **no evidence that the November restore test passed.** The next run is 12-01 01:00 IST. It restores the 435 MB dump into a second database, which needs roughly another 2.4 GB on a disk with 3.3 GB free.
- **MBM export:** writes daily gz files for oi_snapshots, oi_wall_snapshots and option_chain_snapshots. For 11-24 to 11-27 they hold real data (oi_snapshots 1.3–6.9 MB a day; option_chain 433 rows on 11-27). The 11-28 files have 0 rows, which is expected for a Saturday. The unit still runs from an INTERIM drop-in that points at /opt/grw/bin/mbm-export.sh instead of the app checkout.
- **Deploys:** the deploy script deferred correctly during market hours on 11-27 ("market hours: deferring af213e1 / ffbcf50 / 5e70c06 / 929dc84 / 2ab3c8c / 80f7930 / 2005b65"). Timer deploys after that: b8ef33a at 15:36, 4631377 at 17:23 on 11-27, 181b126 at 20:23 on 11-28, and 5bcd764 at 00:53 on 11-29 (with migration 202611281900_telegram_outbox applied cleanly).
  - **However, the API was restarted by hand during NSE hours on Fri 11-27.** Caddy logged "connection refused" from upstream api:3001 at 10:16, 10:24, 10:43, 10:57, 11:09, 11:31, 11:44 and 12:59–13:00 IST, about 77 refused requests in total. Most are UI calls, including the websocket and /api/market-data/indices. In the same window there were many root SSH logins from the owner's IP, which fits forced deploys done outside the timer.
  - Each restart is a gap of a few seconds to a minute in feed, tracker and exit coverage during live trading.

## 6. Telegram outbox — DEGRADED (new, only one row)
- `telegram_outbox` was created by the 00:54 IST deploy today, so the record starts there. It has **1 row in total**: 11-29 00:54 IST, kind exit-authority, source authority-boot-check, ok=true ("TRADE_AGENT_AUTHORITY=live boot check").
- No errors. Nothing from before 00:54 can be verified from this table.
- TELEGRAM_ALERT_BOT_TOKEN (length 46), TELEGRAM_ALERT_CHAT_ID (length 9) and TELEGRAM_ALERT_OWNER_USER_ID are now set in grw-api, and both are set in ops.env. The old "alerts never configured" gap is closed.
- One `OwnerButtonsService getUpdates ... TimeoutError` in 48 h.
- Docker's DNS resolver logged 72 failed lookups of api.telegram.org in 48 h (see section 7), so some sends may fail.
- We will only know whether real alerts go out once Monday's session runs.

## 7. Error / exception counts in container logs, last 48 h
| container | lines | matching error/exception/fatal | top messages |
|---|---|---|---|
| grw-api | 6175 | 834 | 284 "Historical raw ... SUCCESS" (false hits on the word "errorcode"); **241 "Historical fetch throttled ... data:null"** plus 24+6+3+2+2 getHistoricalData "returning [] (not cached)", all in the 00:54–01:01 IST boot burst; 11 "Failed to get live quote ... no quote returned" (weekend, AB4030); 6 UnauthorizedException (expired UI JWT at 12:06); 1 owner-buttons getUpdates timeout |
| grw-agents-trading | 1 | 0 | only the "listening" line (no trading jobs on the weekend) |
| grw-agents-reading | 61 | 0 | news.sentiment ok lines |
| grw-agents-background | 1 | 0 | only the "listening" line |
| grw-mbm | 0 | 0 | logs nothing |
| grw-postgres | 1283 | 53 | ad-hoc query errors; 5 serialization errors at restarts |
| grw-caddy | 28 | 8 | upstream connection refused during API restarts |
| grw-redis | 2870 | 0 | — |

- Boot burst detail: 241 of 525 historical calls (46 %) were throttled in the first 7 minutes after the 00:54 boot, while LevelBookCron "Seeding level books for the session" ran. UserFeedSession reports PARTIAL series, for example "1/4 chunk(s) dropped to throttling" for token 495214 at FIFTEEN_MINUTE and ONE_DAY. This is the scarce-resource starvation pattern: after any restart, level books and candles can be seeded from incomplete history. A restart during market hours (as on 11-27) would hit the live session.
- Docker DNS (from the journal, 48 h): 447 "failed to query external DNS server" lines. By name: smartapisocket.angelone.in 308, api.telegram.org 72, apiconnect.angelone.in 53, Let's Encrypt 7 and aiplatform.googleapis.com 2. The resolvers are 8.8.8.8 and 8.8.4.4. The failures came in bursts outside market hours: Sat 03:00 IST (138), Sat 18:00–19:30 IST (256), and a few elsewhere. If a burst happens during market hours, Angel websocket reconnects and Telegram sends would fail.

## 8. External reachability (HTTPS GET only) — WORKING
- `https://grw.ak-2117k.workers.dev/` returns 200 in 0.77 s (Vite index.html).
- `https://157-10-98-70.sslip.io/healthz` returns 200 in 1.8 s. The response says status ok, db ok, feed active in websocket mode with 29 subscribed tokens and brokerAdapterAvailable=true, phase WEEKEND, and openPositions=27 (trade_trackers with status OPEN).
  - lastCandleAt is 2026-11-28T01:27Z (07:57 IST Saturday) and lastTrackerUpdateAt is 01:25Z. Those are odd times for a closed market; the market-data check should look at this.
  - lastVerdictAt is 11-27 16:21 IST, which means no sentinel verdicts during the Friday MCX evening session. That is for the sentinel check.
- `/api/healthz` returns 404 on both hosts. The health path is `/healthz` on the API host.

## 9. TLS — WORKING
- API host 157-10-98-70.sslip.io: Let's Encrypt (YE2) certificate, expires **2027-01-06** (38 days away). Caddy renews it automatically, and Caddy reached acme-v02 (it did log 7 DNS failures to it in 48 h).
- Web host grw.ak-2117k.workers.dev: Google Trust Services WE1 certificate managed by Cloudflare, expires 2027-01-31.

## 10. Angel broker session (owner) — WORKING
- The API log at boot (11-29 00:54 IST) shows `AngelOneAuthService Login attempt 1/3` followed by `Auto-login succeeded`, then `Angel One adapter connected`.
- After that: 284 historical calls returned status=true SUCCESS; `AngelOneWebSocketService WS ticks: 12–19 in 60s` keeps arriving (weekend trickle); healthz reports the feed as active.
- AB4030 "Unable to fetch market data" on quotes is expected on a weekend.
- broker_credentials has 1 row (ADMIN, angel_one, isActive=true). Its lastConnected and lastValidated columns are stuck at **2026-10-13 21:37**, so they are never updated and cannot be used to monitor the session. This is cosmetic.

## 11. AI transport (ai_calls) — WORKING
Provider and model: anthropic-vertex since 11-22. claude-cli was last used on 11-22 (8 calls). Over 2 days: claude-sonnet-5-5 636 calls and claude-opus-5-5 438.

| day (IST) | calls | errors | err % | avg latency | cost ₹ |
|---|---|---|---|---|---|
| 11-29 (Sun, so far) | 66 | 0 | 0 | 3.3 s | 34 |
| 11-28 (Sat) | 183 | 0 | 0 | 4.0 s | 140 |
| 11-27 | 1371 | 10 | 0.7 | 9.6 s | 5516 |
| 11-26 | 950 | 0 | 0 | 8.3 s | 2515 |
| 11-25 | 1487 | 0 | 0 | 9.6 s | 5062 |
| 11-24 | 650 | 0 | 0 | 9.4 s | 1853 |
| 11-23 | 1171 | 36 | 3.1 | 6.9 s | 2402 |
| 11-22 | 17 (9 vertex + 8 cli) | 0 | 0 | — | 11 |

- Error kinds over 7 days: **only BadRequestError (46)**, all "output_config.format.schema: Invalid ..." (structured-output schema rejected by Vertex). On 11-23 they were signal.vision 29, signal.info 6 and signal.image-setup 1; on 11-27 desk.manager 10. The last error was 11-27 10:43 IST, which matches the ffbcf50e grammar fix. **No errors since then (about 1,400 calls).**
- No timeouts, no rate-limit or auth errors, 0 fallbacks.
- stopReason: end_turn 5828, max_tokens 14 (truncated answers, worth a look), null 46 (the errors).
- Latency: p50 3.8 s, p95 32.3 s, max 79.6 s. Queued time p95 is 5 ms.
- Agent split works as designed (reading / trading / background containers; in-process 1 call). Background nightly jobs ran on trading nights: self-review.diagnose at 00:30 and 02:30, sentinel.overnight, news.brief 43–62 a day. Nothing ran in the early hours of 11-29 after the non-trading Saturday, which is likely expected.

## Ranked problems (most harmful to trading first)
1. **Manual API restarts during NSE hours (Fri 11-27).** There were 8 outage windows between 10:16 and 13:00 IST: Caddy refused upstream about 77 times while forced deploys bypassed the timer's market-hours guard. Every restart drops feed, tracker and exit coverage on live positions, and is followed by a burst of throttled history (problem 2).
2. **Post-boot historical throttling.** 46 % of Angel historical calls (241 of 525) were throttled in the first 7 minutes after boot. Level books and candles are seeded from PARTIAL series ("returning [] (not cached)"). A restart during the session therefore degrades level and stop inputs for the rest of that session.
3. **Docker DNS flakiness.** 447 failed external lookups in 48 h, mostly smartapisocket.angelone.in, apiconnect.angelone.in and api.telegram.org, against 8.8.8.8 and 8.8.4.4. They came in bursts outside market hours so far, but the same burst during market hours would break the Angel websocket, orders and Telegram alerts.
4. **No proof the restore test works, and disk headroom is thin.** The 11-02 run left no log (the journal starts 11-26). The next run on 12-01 restores a 2.45 GB DB into a disk with 3.3 GB free (83 % used). RAM is also tight: 481 MB available and 558 MB of swap in use on a 1-vCPU, 2 GB box, with grw-api having no memory limit and no healthcheck.
5. **The R2 backup upload fails on its first attempt every night** (HTTP 501 NotImplemented, retry 2/3 succeeds). There is one retry of margin, and research files are not backed up (RESEARCH_BACKUP_DIR is unset).
6. Telegram outbox only started at 00:54 today (1 row, ok). Real alert delivery is unverified until Monday's session.
7. Minor: grw-mbm-export still uses the INTERIM drop-in. broker_credentials.lastConnected and lastValidated are frozen at 10-13. 14 AI answers stopped at max_tokens. backtest_fo_eod is 236 MB with 0 live rows. The healthz values lastCandleAt (Sat 07:57 IST) and lastVerdictAt (Fri 16:21 IST) look odd and are for the market-data and sentinel checks.
