# Runbook: ops manager (health contracts, repairs, AI diagnosis, code-fix queue)

Design: `docs/superpowers/specs/2026-11-29-ops-manager-design.md`. Plan: `docs/superpowers/plans/2026-11-29-ops-manager.md`.
Code: `apps/api/src/modules/ops-manager/`. GitHub side (code-fix worker, merge window): `docs/runbooks/ops-fix-github.md`.

## 1. What it does

Every pass the ops manager checks each part of the app against a **health contract**: a read-only probe with a window,
a severity and an ordered list of allowlisted repairs. The registry is `HEALTH_CONTRACTS` in `contracts/index.ts`
(trading, data, jobs, infra).

A pass runs every 5 min while any venue (NSE / BSE / MCX) is open and every 30 min otherwise.

1. **Phase 1, every contract.** Probes run 4 at a time; each gets a 5 s budget from when it starts. One `ops_checks` row is written per contract. A red
   contract opens or updates its one open `ops_incidents` row. Two green passes in a row close it as `RESOLVED`.
   TRADING incidents page Telegram straight away, then again at most every `realertMin` (TRADING 30 min, DATA
   120 min, HYGIENE 720 min). The `ops_heartbeat` row is written at the end of this phase, and again on every
   30 s tick when no pass is due and none is running (so it stays fresh off-session; a hung pass lets it go stale).
   In the first 10 min after the API starts, the TRADING freshness contracts (candles-1m-fresh, telegram reader,
   desk-run-recent, sentinel cadence) are GREEN with the note "boot grace".
2. **Phase 2, red incidents only.**
   - In mode `on`, the contract's repairs run in order. Each re-probes afterwards, and a green re-probe closes the
     incident as `REPAIRED`. Every run is one `ops_actions` row. Only the loop writes ops_actions; repairs only read it.
   - If the contract is still red, the incident goes to `DIAGNOSING`. One AI diagnosis is started (at most 2 in flight
     across all incidents; the rest wait for a later pass), with a cap of 40 a day (a busy / queue-wait refusal does
     not count); the calls are recorded in `ai_calls` with job `ops.diagnose`.
   - The diagnosis ends in one of these actions:
     - `CODE_FIX`: the incident goes on the code-fix queue.
     - `OWNER_ACTION`: you have to act.
     - `RUNTIME_REPAIR`: an allowlisted repair runs on the next pass. This happens only in `on`, and only with one of
       that contract's own repairs.
     - `NO_ACTION`: it keeps watching and closes when the contract is green again.
   - If the AI is down, the result is `PENDING_AI`. Checks, repairs and pages carry on, and the diagnosis is retried
     on the next pass.
3. **Digest.** A Telegram digest goes out at 08:15 and 21:00 IST. It lists open incidents by status, plus the repairs
   and resolutions since the last digest. All sends go through `telegram_outbox`.

What it never does: touch orders, positions, trackers, exit authority, risk limits, env, config or the schema. The
two `mark-stuck-*` repairs are the only writers outside the ops tables. Each of them writes one bookkeeping row
kind, and the evidence goes in `ops_actions.detail`.

### Allowlisted repairs

| id | window | limit | what it does |
|---|---|---|---|
| `rerun-job:hub-candle-fixup` | off-session, not within 60 min of an open | 2/day, 60 min apart | `MarketHubService.candleFixup(day)` for the day the incident names (`expectedDay` / `day` / `sessionDate`), else the nightly job |
| `rerun-job:instrument-master-refresh`, `:oi-history-backfill`, `:billing-sweep` | same | same | the job's own scheduled method via the job recorder (`JOB_TRIGGERS`) |
| `reseed-levels` | always | 3/day per underlying | `DeskMarketAdapter.reseed(U, 20)` |
| `reconnect-telegram-reader` | always | 6/day, 10 min apart | `TelegramListenerService.restart()` (never during a FLOOD_WAIT backoff) |
| `resubscribe-feed-token` | always | 6/day per token | `MarketHubService.ensureSubscribed` (re-sends one stale pinned token) |
| `rerun-self-review-stage` | off-session, not within 60 min of an open | 1/day | `SelfReviewRunService.run(now, 'ops-repair', {session})` |
| `mark-stuck-exit-execution` | always | 4/day | a PLACED exit row > 24 h old whose broker order is complete and whose tracker is CLOSED → FILLED / OPS_RECONCILED |
| `mark-stuck-desk-run` | always | 6/day | a desk run unfinished > 60 min → finishedAt + `ABANDONED` |

Repairs reach their feature services lazily, through ModuleRef, when they run. If a service is absent, that repair
FAILS with "X is not available in this app" and boot is unaffected.

## 2. Modes (`OPS_MANAGER`)

| value | what runs |
|---|---|
| `off` (default, unset, anything unknown) | **Nothing.** No loop instance and no `@Interval` mounted, so no tick, no job_runs row, no heartbeat, no AI, and the trigger allowlist stays empty. The host watchdog stays silent too. |
| `observe` | Checks, incidents, heartbeat, pages, digest and AI diagnosis. **No repair ever runs.** An AI `RUNTIME_REPAIR` becomes `OWNER_ACTION` ("not run (OPS_MANAGER=observe)"). |
| `on` | `observe` plus the allowlisted repairs. The rerun-job names are put on the job recorder's trigger allowlist at boot. |

Other env (all optional): `OPS_FIX_TOKEN_SHA256`, `OPS_FIX_REPO`, `OPS_DIAGNOSE_MODEL`, `OPS_DIAGNOSE_EFFORT`,
`OPS_RETIRED_JOBS`. See `.env.example`. The diagnosis transport follows `AI_GATEWAY_SENTINEL` / `SENTINEL_JUDGE`,
the same as the self-review diagnosis.

`OPS_FIX_TOKEN_SHA256` is the hex sha256 of the GitHub worker's token. While it is unset or malformed, both
`/api/ops-manager/code-fix-queue` routes return 404, whatever the mode. Generate a token and its digest like this:
```
TOKEN=$(openssl rand -hex 32); printf %s "$TOKEN" | sha256sum   # digest → api.env; TOKEN → GitHub secret OPS_FIX_TOKEN
```

## 3. Rollout (controller / owner, in this order)

1. Deploy with `OPS_MANAGER=observe` in `/opt/grw/env/api.env`, **after 15:35 IST** (push = deploy; never push while
   a position decision is pending). Recreate the API container so it reads the new env.
2. Install the watchdog units (section 5) the same evening.
3. Watch one full trading day: the incidents (section 4), the 21:00 digest and the 08:15 digest. Expect the known
   first-day REDs (section 6).
4. After a clean day, the **owner** decides on `OPS_MANAGER=on`, then recreates the container off-session.
5. The GitHub side stays disabled until the owner has:
   - changed Cloudflare to build `main` only;
   - added the secrets and variables;
   - set `OPS_FIX_TOKEN_SHA256` on the VPS.

   See `docs/runbooks/ops-fix-github.md`. Until then the queue is only readable from the DB.

Rollback: set `OPS_MANAGER=off` and recreate the container. Nothing else needs undoing; the four ops tables just
stop growing (ops_checks prunes itself at 14 days).

## 4. Reading incidents (read-only, from the VPS)

```
ssh -i ~/.ssh/grw_oracle root@157.10.98.70 "docker exec grw-postgres psql -U grw -d grw -c \"<SELECT>\""
```
The ops tables use snake_case columns (no quoting needed). Timestamps are UTC (timestamptz).

- Open incidents:
  `SELECT id, contract_id, severity, status, diagnosis_status, opened_at, last_red_at, green_streak, left(owner_note,120) FROM ops_incidents WHERE status IN ('OPEN','DIAGNOSING','CODE_FIX','OWNER_ACTION') ORDER BY opened_at;`- What a probe saw: `SELECT at, status, numbers, note FROM ops_checks WHERE contract_id = '<id>' ORDER BY at DESC LIMIT 10;`
- What repairs did: `SELECT at, repair_id, outcome, detail FROM ops_actions WHERE incident_id = '<id>' ORDER BY at;`
  Rows with repair_id `pr-status:ticket:<key>` are the code-fix worker's PR states for self-review fix tickets. They
  are not repairs.
- Heartbeat: `SELECT at, pass_count, last_error FROM ops_heartbeat;` (`last_error` holds the last pass's errors.)

What each status means:
- `OPEN`: red; this pass's repairs are pending or running.
- `DIAGNOSING`: repairs are done or skipped and the contract is still red, so the AI is working on it (`PENDING_AI`
  = retried next pass). In `on`, `REPAIR_PENDING` means an AI-proposed repair is waiting for its guard.
- `CODE_FIX`: queued for the GitHub worker. After the PR is MERGED and deployed, two green passes close it.
- `OWNER_ACTION`: you have to act; `owner_note` says why. Covers a reviewer REJECT, a spent repair limit, a non-allowlisted AI proposal, or observe mode.
- Closed: `REPAIRED` (a repair turned it green), `RESOLVED` (green twice), `OWNER_REJECTED` (PR closed unmerged).

A red incident whose cause is outside the code goes to `OWNER_ACTION`. Examples are a holiday list, a broker session
or an env flag. Do not "fix" those by loosening a contract. A contract change is a code change with a spec.

## 5. Host watchdog (who watches the watcher)

The files are `deploy/systemd/grw-ops-watchdog.{service,timer}` and `scripts/ops/ops-watchdog.sh`. The service runs
every 5 min as user `grw`. It pages through the alert bot in `/opt/grw/env/ops.env`, at most once an hour, when:
- the heartbeat is older than 15 min, missing, or the database cannot be reached;
- free disk on `/` is under 2 GiB;
- the newest `/opt/grw/backups/grw-*.dump` is older than 26 h.

It reads `OPS_MANAGER` from api.env and does nothing in `off`. Install it:
```
cp /opt/grw/app/deploy/systemd/grw-ops-watchdog.service /opt/grw/app/deploy/systemd/grw-ops-watchdog.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now grw-ops-watchdog.timer
systemctl list-timers grw-ops-watchdog.timer; journalctl -u grw-ops-watchdog.service -n 20
```
Free disk was about 3.5 GB at the last check, so a disk page may come soon after install. That is the watchdog doing
its job.

**Telegram alerts must be configured** (`TELEGRAM_ALERT_BOT_TOKEN` / `TELEGRAM_ALERT_CHAT_ID`) in api.env for pages and
digests, and in ops.env for the watchdog. If they are unset, every send is recorded as not sent and dropped; the API logs one boot warning, pages are still
stamped (no retry storm) and `ops_heartbeat.last_error` carries `telegramConfigured:false`.

## 6. Known gaps and first-day REDs (expected, not regressions)

- **2027 holiday lists missing (NSE and MCX).** `infra.holiday-calendar-present` goes RED from 2026-12-01. Until the
  lists are added, every window and "last trading day" in 2027 runs on a weekday-only calendar. Owner or ticket.
- **MIDCPNIFTY / BANKEX bars:** `data.index-bars-stored.MIDCPNIFTY` and `.BANKEX`. These lines are only pinned on
  demand, so stored bars may be missing.
- **candles_1d / candles_1h:** `data.hub-fixup-1d` and `-1h`. `rerun-job:hub-candle-fixup` runs first (in `on`); if the
  probe is still red after that, it goes to diagnosis.
- **Self-review truncation:** `jobs.self-review-diagnosis-complete` (a DONE / PARTIAL run with a cut-off diagnose).
- **Stale fix tickets:** `jobs.fix-tickets-not-stale`.
- **Stuck exit row since 10-14:** `trading.exit-execution-reconciled`. `mark-stuck-exit-execution` reconciles it only
  when the order book says complete AND the tracker is CLOSED; otherwise it is refused with the reason in `detail.refused`.
- **2 unfinished desk runs:** `trading.desk-run-unfinished`. `mark-stuck-desk-run` closes them as ABANDONED in `on`.
- **UserFeedSession `close` / `error` never fire with smartapi SDK 1.0.27** (pre-existing). The feed's own reconnect
  state machine is inert, and the SDK's 20 s watchdog is what recovers. `resubscribe-feed-token` covers single tokens.
- **Jobs that use CronLeaseService directly** report RAN when the lease was held elsewhere. Their job_runs SUCCESS
  rows are not proof of work, which is why contracts judge output, not outcome.
