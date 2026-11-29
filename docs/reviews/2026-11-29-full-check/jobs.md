# Full check 2026-11-29: background and night jobs, and the AI agents

Checked at Sun 2026-11-29 12:06 IST (taken from the VPS). Prod is on 5bcd764f. grw-api and the three agent containers were
recreated at 00:54 IST today, so container logs only go back to 00:54. For anything earlier the evidence is DB rows,
`job_runs` and the systemd journal (which starts at the 11-21 reboot). All checks were read-only.

## 0. Scheduler inventory (code, main = 5bcd764f)

- There are 123 `@Cron`/`@Interval` decorators in apps/api/src, plus about 30 `setInterval` loops (sentinel exit poller,
  desk-manager runner, telegram listener watchdog, agent health, paper matcher, reconciler, and others). There are also 4
  systemd timers on the VPS: grw-backup, grw-mbm-export, grw-restore-test and grw-deploy.
- `apps/api/src/agents/main.ts` has no scheduler. It only serves AI calls (HTTP on :5300) for its AGENT_GROUP.
- **Only 6 jobs write to `job_runs`**: core-broker-corpus, core-mtf-interest, core-recon-nightly, core-skip-followup,
  hub-candle-fixup and hub-oi-prune. All 6 had 100% SUCCESS in the last 7 days. Every other cron leaves no central run
  record, so it can only be judged by its output table. That is how this report checks them.
- Night and background crons relevant to this area: self-review 00:30 Tue-Sat, missed-moves 02:30 Tue-Sat, catch-up 09:00
  Mon-Fri, auto-apply 01:15 Tue-Sat, sanity-audit every 5 min, setup-grade 18:40/23:45, desk-grade 23:45,
  message-reader score 18:30, scorecard outcomes 18:30, signal-intake outcomes 16:20, trade-setups 23:50/08:50/15:00/16:15,
  sentinel overnight 15:45 (equity) / 23:45 (MCX) / 00:03 (MCX late), news-ideas 23:30/08:40, intraday-carry score 10:20,
  exit-noise follow every 5 min, instrument master 08:00 + 09:20, daily candle backfill 15:35/23:35/23:45,
  hub-candle-fixup 00:15, oi-history-backfill 01:30, hub-oi-prune 02:45, ai-calls-size-watch 02:50, billing sweep 02:00,
  options-chain 02:00, weekly report Sun 23:00, plus the systemd mbm-export 01:15 IST and backup 00:15 IST.
- The night report has **no cron**. It is built on demand by night-report.controller, so it is not a scheduled job.

## 1. Nightly self-review: scoring WORKING, AI diagnosis BROKEN for 6 sessions

Query: self_review_runs joined to ai_calls (job `self-review.diagnose`), last 10 days.

- The runs fire on schedule: 00:30, 02:30 and 09:00 for every session from 11-19 through 11-27. The last run was
  11-28 02:30 IST (session 11-27). Scoring output is real: `verification_results` has 2,847 rows and `decision_grades`
  has 1,185 rows in 7 days (11-23: 294, 11-24: 126, 11-25: 347, 11-26: 203, 11-27: 215). The last write was 11-28 00:30.
- **Every diagnosis since 11-24 was cut off.** All 14 `self-review.diagnose` calls from 11-24 00:31 to 11-28 02:30
  have `stopReason=max_tokens` and `outputTokens=3000` exactly (input was 25k to 40k tokens). All went through agent
  `background`, with no error class. They were stored as status `DONE` with error "diagnosis: reply stopped: max_tokens",
  because the PARTIAL status did not exist yet. **There are no PARTIAL rows yet.**
- The last diagnosis that worked was 11-23 09:00 (catch-up for session 11-20). Before that, 11-20 00:30 failed on a JSON
  parse error.
- **Correction to the brief: no 00:30 run has happened since the fix.** SELF_REVIEW_CRON is `0 30 0 * * 2-6` (Tue-Sat).
  The fix (c50264e1 DIAGNOSIS_MAX_TOKENS=16_000, e0cd9a5b timeout 300 s) went out at 00:54 IST 11-29, a Sunday, so nothing
  fired. The 11-28 Sat 00:30 run went out before the fix and was truncated. The **first real test is the Mon 11-30 09:00
  IST catch-up** (`0 0 9 * * 1-5`, which re-verifies the last 3 sessions and has called diagnose before). After that comes
  Tue 12-01 00:30 for session 11-30.
- The prod config file config/ai-agents.json sets `self-review.diagnose` maxTokens to null, so the caller's 16k applies.
  The registry cap MAX_PROFILE_TOKENS is 16_000. No AGENT_*_MAX_TOKENS override is set in any container.
- Minor: `self_review_runs.ai_call_id` is NULL on every row, so a run is never linked to its AI call.
- Status: scoring WORKING. Diagnosis BROKEN 11-24 to 11-28. The fix is NOT VERIFIED until Mon 09:00.

## 2. Fix tickets, lessons, tuning proposals and auto-apply: the improvement loop is not producing anything

- `fix_tickets`: 14 OPEN and 4 DONE. The newest first_seen is 11-20 02:30 and the newest last_seen is 11-23 09:00.
  **Nothing was created or touched after 11-23**, which matches the diagnosis outage. No ticket has been closed since 11-11.
- All 14 OPEN tickets are the same defect under different keys: approved live calls are dropped by risk_manager,
  entry_tolerance or sl_side with no stored numbers and no alert. Combined listed cost is about Rs 1.0 lakh. So the key
  dedup is not merging repeats. They point at one unfixed root cause that has been open since 11-12.
- `agent_lessons`: 35 ACTIVE. The newest last_seen is 11-21 00:31, so no lesson was added or updated in 8 days.
- `tuning_proposals`: **0 created since 10-28** (8 ever: 2 APPLIED and 6 REJECTED, all decided by the owner's user id).
  `tuning_overrides` has the 2 rows applied by hand on 10-22.
- Auto-apply cron (01:15 Tue-Sat, default on): its logs are gone after the restart. With 0 PENDING proposals since 10-28
  it has had nothing to do. **It is wired in code but has never applied anything in prod** (all applies were manual and
  came before it was added on 11-04). Status: INERT. This is silent-absence type: it runs, but there is no input.

## 3. Sanity audit: WORKING

- `sanity_violations` last_seen is 11-29 12:05, refreshed every 5 minutes.
- 3 open JOBS_RAN warnings, all `noise-follow`: DMART29DEC263550CE ×2 (exits on 11-25) and BHARATFORG29DEC261760PE
  (exit on 11-27). For these reads `underlying_after_30m` is still empty 2,700 to 5,800 minutes after the exit.
- The last alert was sent 11-27 17:25. The older PNL_ARITHMETIC error (last 11-11), EXIT_NEAR_TRIGGER (11-24) and the
  'known' rows are no longer firing.
- The self-review JOBS_RAN check only tests whether a DONE run exists. That is why it never flagged the 6 truncated nights;
  the PARTIAL fix (ee123cf9) is meant to change that.

## 4. Exit shadow record: WORKING, with a gap on stock underlyings

- `exit_noise_reads`, 7 days: 66 reads, all followed (`followed_at` set) and all with a verdict. Each read carries a
  `read.shadow` block with p, the gate "hold if read NOISE and p < 0.4" and wouldHold. **9 of 66 have
  underlying_after_30m NULL and 6 have underlying_after_15m NULL.** These are the stock-option underlyings, the same ones
  the sanity warnings above point at. The last read was 11-27 16:22.
- `paper_exit_shadows`, 14 days: 409 rows, 402 settled. Rules covered: HELD, AI_TRIGGER, FLOOR, TRACK, GIVEBACK and
  AI_EXIT. The last row was 11-27 14:29.

## 5. Shadow scoring and grading jobs (last session Fri 11-27): mostly WORKING

| job | evidence (7d) | status |
|---|---|---|
| scorecard outcomes 18:30 | analysis_scorecards 31/50 filled, last fill 11-27 18:30 | WORKING |
| news-ideas outcomes | 18/36 filled, last 11-27 18:30; ideas written 11-28 23:31 | WORKING |
| message-reader score 18:30 | message_readings 370/447 with outcomes, last 11-27 18:30 | WORKING |
| desk-grade 23:45 | desk_manager_decisions 500/699 graded, last 11-27 23:51 | WORKING |
| setup-grade 18:40/23:45 | ai_setups 2/15 graded (11-27 18:40); 13 are SKIPPED and never graded | WORKING, almost no input |
| trade-setups (23:50 build + 16:15 outcomes) | 8/8 setups filled in 14d; the 11-30 build ran at boot and made 0 setups (all 9 news ideas NO_TRADE) | WORKING, thin |
| MBM shadow (mbm_predictions) | 11-23 78, 11-25 148, 11-26 150, 11-27 73; all scored (outcome_at) | DEGRADED: **on 11-27 only the 30m horizon was written, no 60m rows** (earlier days had 74/74). Needs a check |
| intraday-carry score 10:20 | 2 DONE ever of 145 rows; 105 NO_DATA; 36 PENDING since 11-23; last scored 11-25 | DEGRADED / inert: the pending rows are the stale PAPER- Oct contracts with a null decisionPrice |
| level-break-log outcomes | 6/6 filled, last 11-25 15:35 (only 2 breaks logged in 7d) | WORKING, low volume |
| sentinel overnight | equity 15:45 and pre-open 08:30/09:10 ran 11-25, 11-26 and 11-27 (end_turn) | WORKING for equity. **No MCX 23:45 review in 14 days and no overnight calls at all 11-17 to 11-24** (probably no carried positions; not confirmed) |
| AI setups (live paper since 11-25) | 15 setups, 0 traded (13 SKIPPED, 2 NO_TRADE); last 11-27 12:03 | Running but produces nothing. The gate of 20 traded setups is far off |
| weekly report Sun 23:00 | ai_weekly_reports 11-08, 11-15, 11-22 at 23:00 with real numbers | WORKING; next run tonight |

## 6. MBM export (systemd 01:15 IST): WORKING

- journal: on 11-26, oi_snapshots 211,694, oi_wall 11 and option_chain 429 rows were exported. On 11-27, 247,892, 38 and
  433 rows. On 11-28 (Saturday) all three were 0, which is expected. Result=success. Next run 01:15 IST tonight.

## 7. Instrument master cron: WORKING

- The 08:00 weekday refresh shows in instruments.updatedAt: 11-26 08:xx 4,040 rows and 11-27 08:xx 1,815 rows (MCX 1,632).
  The boot refresh at 00:56 today touched 81,739 rows across NFO, MCX, BSE, NSE and BFO.

## 8. Housekeeping, retention and backups

- hub-oi-prune 02:45: SUCCESS every day, but it is a **no-op by design** because OI_SNAPSHOT_RETENTION_DAYS is unset (the
  owner keeps OI as training data). oi_snapshots is 498 MB. No Timescale retention policies are set at all.
- hub-candle-fixup 00:15 Tue-Sat: SUCCESS, last 11-28 00:15. Daily candle backfill is writing (`candles` timeframe 1d,
  last bar 11-27; 716 rows in 7d).
- **`candles_1d` table is stale: max ts is 2026-10-01.** It is legacy, but signal-intake still has it as a bounded fallback.
- **oi-history-backfill 01:30: DEGRADED.** It logs `stopped=error rows=0` on both boot and nightly runs: 2006/2017
  contracts done, with 10 errors of `AB1012 Invalid Bad Request` on far expiries (for example NIFTY23FEB2726350CE). The
  history itself is mostly complete (1.76M rows).
- **billing sweep 02:00: BROKEN.** It throws every night with "Cannot set the key "tenant". No CLS context available"
  (TenantContextService.runWithoutTenant ← BillingSweepService.expireLapsedSubscriptions). It has probably never worked.
  It does not affect trading, but it is a lapsed-subscription expiry job for the SaaS.
- ai-calls-size-watch 02:50: WORKING (ai_calls 82 MB, 12,901 rows).
- grw-backup (00:15 IST): WORKING. The 11-28 run uploaded 434 MB to R2 on the 2nd attempt after a 501 NotImplemented on
  the 1st. pg_dump warns about continuous_agg circular FKs and suggests a full dump; worth a restore test.
- grw-restore-test (monthly, 1st, 01:00 IST): NOT VERIFIABLE. The timer says the last run was 11-01, but the journal (only
  kept since the 11-21 reboot) has no entries. Next run 12-02 01:00 IST.
- VPS disk: 83% used, 3.3 GB free of 20 GB. Database is 2.45 GB.

## 9. Desk-manager missed-run alert: NOT VERIFIABLE

- Added in f861edf3 on 11-28 16:59, after the last session, and no venue has been open since.
- Desk runs on 11-27: 286 desk.manager calls from 10:25 to 23:53 IST. The longest gap inside venue hours was 4 min 32 s,
  so the 15-minute alert would not have fired anyway.

## 10. The three AI agent containers: WORKING

- grw-agents-trading, grw-agents-reading and grw-agents-background are all healthy and Up since 00:54 IST, with 0 restarts.
  All run image 5bcd764f and each uses 61 MB RSS at boot.
- All 3 groups are enabled: AI_AGENTS=on and SENTINEL_JUDGE=vertex in grw-api. The registry assigns
  trading = sentinel.judge/thesis, entry.judge, signal.judge, desk.manager, desk.confirm;
  reading = signal.vision/parse/info/read/image-setup, setup.build, news.impact, news.sentiment;
  background = sentinel.overnight, self-review.diagnose, news.brief, news.ideas, assist.*, strategy.*, backtest.*.
- AgentHealthService: "health checks on for trading, reading, background every 60s". Since boot there have been no
  down/recovered/fallback/quota lines. Health state lives in memory only; there is no DB heartbeat table.
- ai_calls over 7 days, by agent:
  - **trading**: 1,945 calls, 10 errors (BadRequest "compiled grammar", last 11-27 10:43). Last OK 11-27 23:53.
  - **reading**: 3,635 calls, 36 errors (BadRequest output_config, last 11-23). Last OK 11-29 12:00.
  - **background**: 303 calls, 0 errors. Last OK 11-28 23:31 (news.ideas). The 14 diagnose calls are all truncated.
  - fallbackFrom = 0 for every agent.
- Since the restart: reading has served 60 jobs, all ok (news.sentiment, signal.read). Trading and background have served
  0, which is expected on a closed Sunday.
- TELEGRAM_ALERT_BOT_TOKEN, CHAT_ID and OWNER_USER_ID are now set in grw-api and the agent containers (presence checked
  only, values not read). The memory note "alerts never configured" is out of date.
- telegram_outbox records only from 00:54 today: 1 row, the exit-authority boot check, ok=true. No agent alerts have been
  sent since then.
- Side note: NewsSentimentService falls back to keyword scoring because AI_ENGINE_URL resolves to `ai-engine.invalid`
  (13 warnings today).

## 11. Telegram reader listener after the 11-29 fix: WORKING (catch-up confirmed), live push not seen

- 00:54:43 "listening (8 channel(s))". At 00:54:59, "catch-up after (re)connect stored 1 post(s) not seen before".
- Every 10-minute summary since then reads "state listening, last answer 2-3 s ago". There are no STALLED or outage lines
  and no outage alert in the outbox.
- The last post stored was 11-29 11:23 IST. Today's lag is 4 s; it arrived through the poll (polled_new=1).
- **The live push reported `received=0` in every 10-minute window for more than 11 hours**, even though raw updates were 1
  to 13 per window. So every stored post has come from polling, not push. The posts still arrive in seconds, but the push
  path is either dead or not counted.
- The earlier outage shows in the data: posts from 11-28 arrived with a median lag of 11,173 s (3.1 h, max 14 h), and one
  post from 11-27 arrived 30.8 h late. The catch-up brought them in after the reconnect.

## Jobs wired in code that never ran in prod, or stopped running

1. **self-review AI diagnosis**: stopped working 11-24 (truncated at 3000 tokens). The fix is not yet exercised.
2. **fix_tickets / agent_lessons**: no new rows since 11-23 and 11-21 respectively, as a result of item 1.
3. **tuning_proposals → auto-apply**: 0 proposals since 10-28. Auto-apply has never applied anything in prod.
4. **billing sweep 02:00**: crashes every night (CLS context). It has probably never succeeded.
5. **intraday-carry score**: 2 DONE ever, last scored 11-25. Its input is the stale paper trades.
6. **MBM 60m horizon prediction**: missing on 11-27.
7. **sentinel overnight MCX (23:45 / 00:03)**: no runs in 14 days. Possibly no carried MCX positions; not confirmed.
8. **telegram live push**: received=0 since boot; poll carries everything.
9. **hub-oi-prune**: always a no-op by design (retention env unset). Listed for completeness, not a bug.
10. `candles_1d` table: not fed since 10-01. Still read as a fallback.

## Ranked problems (most harmful to trading first)

1. **The nightly AI diagnosis was cut off for 6 sessions in a row (11-24 to 11-28, 14 of 14 calls at max_tokens 3000).**
   The runs were still marked DONE, so nobody saw it. Because of that, no fix tickets, lessons or tuning proposals were
   produced for a week. The 16k fix has **not run yet**: Sunday has no 00:30 run. Watch the Mon 11-30 09:00 IST catch-up
   for `stopReason=end_turn` and `outputTokens` well above 3000, and confirm that a failure shows up as PARTIAL.
2. **The self-improvement loop does not feed back into trading.** There have been 0 tuning proposals since 10-28 and
   auto-apply has never applied anything. The 14 open fix tickets are duplicates of one defect that has been open since
   11-12 (approved live calls silently dropped by risk_manager, entry_tolerance or sl_side; about Rs 1 lakh cost listed).
   Ticket dedup is not merging them.
3. **On 11-27 the MBM shadow wrote only 30m predictions, no 60m.** Earlier days had both. The cause is unknown; if the
   60m reading feeds the entry gate or the packet, it was missing all of that session.
4. **The Telegram reader depends on polling only.** Live push is received=0 all day. It works now (lag about 4 s, catch-up
   confirmed), but the 11-27 and 11-28 outage delivered posts 3 to 30 h late. Watch the first weekday session for STALLED
   or outage alerts and lag.
5. **Background jobs that are broken or doing nothing:**
   - The billing sweep crashes every night.
   - oi-history-backfill reports error with rows=0 (AB1012 on far expiries).
   - intraday-carry scoring has no usable input (stale PAPER- contracts).
   - `candles_1d` has been stale since 10-01.
   - 9 of 66 exit-noise reads never get their +30m underlying price (stock underlyings), which shows up as 3 sanity
     warnings.
   - Only 6 jobs record to `job_runs`, so most cron failures leave no trace once the container restarts.
   - VPS disk is at 83%.
