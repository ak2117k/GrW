# Runbook: news engine (story threads, AI view with probability, grading, calibration, promotion)

Design: `docs/superpowers/specs/2026-11-29-news-engine-design.md` (incl. "Decisions after the builder check").
Plan: `docs/superpowers/plans/2026-11-29-news-engine.md`. Code: `apps/api/src/modules/news-engine/`.
Event-risk backtest: `docs/reviews/news-event-backtest-README.md`, last report `docs/reviews/2026-11-29-news-event-backtest.md`.

## 1. Modes (`NEWS_ENGINE`, read once at boot; unknown = `off`)

| Mode | What runs |
|------|-----------|
| `off` (default) | Nothing. No scheduled service is even instantiated (null providers), so no cron mounts; no AI call, no DB read or write, no source seeding. The desk packet and the manager prompt are byte-identical to before (no `news` key, prompt v4 text). The read API (`GET /api/news-engine/*`) still answers with `mode: "off"`. |
| `shadow` | Threads, views, grading, calibration, promotion bookkeeping, the event-risk shadow recorder, the source-reliability nightly. Sentinel wakes are logged only. **No trades and no desk influence**: unless `NEWS_DESK=on` the desk packet and the manager prompt stay byte-identical to v4 (no `news` key, no news leads, prompt `desk-manager-v4`). No paper trade, no live effect. |
| `on` | `shadow` + kinds in `paper` may be OPENed by the desk as `NEWS_LEAD` paper trades (own ledger, own cap `NEWS_LEAD_MAX_ENTRIES`, never the live caps); kinds in `live` may be OPENed through the normal live path and code guard; live kinds can wake the sentinel. |

Switching: change the env on the VPS and recreate the API container (the flag is read at boot). Turning it back to
`off` is the kill switch: the next boot mounts nothing; stored rows stay (they are inert).

**After switching `NEWS_ENGINE` back to `off`:** its jobs stop recording `job_runs`, and the ops manager's
`jobs.job-runs-succeed` keeps them RED for about 3 weeks (their learned schedule). Add all 7 names to
`OPS_RETIRED_JOBS` (comma list, same env file, recreate the API) and remove them again when the engine is switched
back on:

```
OPS_RETIRED_JOBS=news-engine-thread,news-engine-agent,news-engine-agent-presession,news-engine-grade,news-engine-event-risk,news-engine-sentinel-wake,news-engine-source-reliability
```

(If `OPS_RETIRED_JOBS` already lists other jobs, append these to that list.)

### `NEWS_DESK` (desk influence; `off` | `on`, read once at boot; unset / unknown = `off`)

The desk manager sees the news engine ONLY when `NEWS_ENGINE` is `shadow` / `on` **and** `NEWS_DESK=on`.
`NEWS_DESK=off` (default) with any `NEWS_ENGINE`: the desk packet and prompt are byte-identical to v4.

What `NEWS_DESK=on` changes — the **live** supreme manager (whatever `DESK_MANAGER` runs, live included) sees news as
context:
- the packet gains a `news` block: the top 8 open-thread views (importance × |p − 0.5|) and the event-risk lines;
- news leads (proposal kind `news`, quota 6) appear in `packet.proposals`;
- the system prompt adds the NEWS section and its version reads `desk-manager-v5` (v4 without it).

With `NEWS_ENGINE=shadow` every lead is `acts: context`, so code refuses an OPEN on a news lead — but the manager
still READS the views, and they can colour its reasons and its other decisions (exits, declines, an OPEN that stands
on its own setup with news cited as evidence). That is real influence on a live desk: turn `NEWS_DESK=on` only with
the owner's OK. With `NEWS_ENGINE=on` + `NEWS_DESK=on`, paper / live kinds can also be OPENed (see the table).

## 2. Jobs (all IST; every one returns at once when the mode is `off`, and none exists then)

| Cron name | Schedule | What |
|-----------|----------|------|
| `news-engine-thread` | every 2 min | Threader: up to 20 unthreaded articles (read importance ≥ 40) → claim key (`news.claim`) → join/create a thread; closes stale threads. |
| `news-engine-agent` | every 5 min | Thread agent: new/changed threads → one AI view (`news.thread`) with a probability per tradeable underlying. Quiet 08:35–08:57 on trading days. |
| `news-engine-agent-presession` | 08:45, 08:55 Mon–Fri (NSE trading days) | Re-states stale views before the open (≤ 10 calls / slot, ≤ 8 min). |
| `news-engine-grade` | every 15 min | Grades views at their horizon end (event + settle, trading calendar, 20 min data lag), then promotion for every kind. |
| `news-engine-event-risk` | :40 s every 5 min | Event-risk shadow: records each desk OPEN / signal TAKE / PAPER with `would_block`, fills outcomes. Never blocks. |
| `news-engine-sentinel-wake` | :50 s every 5 min | Wakes the sentinel for an open position that a corroborated, ≥ 0.65 view on a `live` kind contradicts (`shadow`: log only). |
| `news-engine-source-reliability` | 01:30 Tue–Sat | Source reliability from 180 days of NEWS_IMPACT verdicts (Beta(5,5) prior). |

Boot (mode ≠ off): the source registry is seeded once (idempotent upserts by name).

## 3. Models and caps

| Job (`ai_calls.job`) | Default model / effort | Cap | Env override |
|-----|-----|-----|-----|
| `news.claim` | claude-haiku-5-5 / low — **on prod (`SENTINEL_JUDGE=vertex`) this runs as claude-sonnet-5-5**: Haiku is not enabled on the Vertex project, so the Vertex transport maps it (`trade-sentinel/services/llm-transport.ts`, override `VERTEX_MODEL_MAP`) | 400 per IST day (reserved before the call) | `NEWS_CLAIM_MODEL` |
| `news.thread` heavy tier (importance ≥ 60, official, or ≥ 2 independent sources) | claude-opus-5-5 / high | 80 per IST day on Opus | `NEWS_THREAD_MODEL`, `NEWS_THREAD_EFFORT` |
| `news.thread` light tier | claude-sonnet-5-5 / medium | 200 per IST day in total (both tiers) | `NEWS_THREAD_LIGHT_MODEL`, `NEWS_THREAD_LIGHT_EFFORT` |
| `news.thread.backfill` (script only) | claude-sonnet-5-5 / medium | `--max-calls`, default 150 per run | `NEWS_BACKFILL_MODEL`, `NEWS_BACKFILL_EFFORT` |

Both live jobs route to the `background` agent (`config/ai-agents.json`: news.claim concurrency 2, news.thread 1, 300 s).
When a cap is spent: threads still form (fallback key + title similarity), existing views stay, grading continues.

**Real spend caps (hard, in code, per IST day):** `news.claim` ≤ 400 calls — Sonnet 5.5 on Vertex, not Haiku;
`news.thread` ≤ 200 calls in total, of which ≤ 80 on Opus 5.5 (the rest Sonnet 5.5). Worst case per day is
therefore 400 Sonnet claim calls + 120 Sonnet + 80 Opus thread calls.

**Calls/day estimate (not measured yet):** `news.thread` 80–140 (new threads 30–60, member re-runs 15–30,
corroboration changes 10–20, market re-runs 5–10, pre-session ≤ 20); `news.claim` ≈ one per threaded article
(≤ 400). Confirm after a week of shadow:

```sql
SELECT job, model, count(*) FROM ai_calls WHERE job LIKE 'news.%' AND "createdAt" > now() - interval '7 days' GROUP BY 1, 2 ORDER BY 1, 2;
```

## 4. Rollout (controller; owner gates the last step)

1. **Deploy with `NEWS_ENGINE=off`.** The migration `202611292000_news_engine` (pg_trgm + 7 tables) applies; nothing runs.
2. **Backfill, off-hours** (after 23:55 IST or on a weekend), still `off` or `shadow`:
   ```bash
   docker exec -w /app/apps/api grw-api npx tsx scripts/news-engine-backfill.ts --dry-run          # read-only plan
   docker exec -w /app/apps/api grw-api npx tsx scripts/news-engine-backfill.ts --write --max-calls 150
   ```
   - Sources: articles of `news_impacts` clusters since 2026-10-24 and articles with `news_ai_reads` since 2026-11-23,
     published ≤ now − 72 h (newer ones are left to the live threader). Articles already in a thread are skipped, so a
     re-run only adds what is missing.
   - Threads are built without AI (one impact cluster = one thread; else title similarity), stored **CLOSED** so no
     live reader (threader, agent, desk, wake) ever sees them. One view per thread, most important first, made AS OF
     just after the thread's last story; the prompt adds "do not use knowledge of what happened after <asOf>"; the
     market check and history read only up to asOf.
   - Every view is `backfilled = true`; its grades are `backfilled = true` and **never count toward promotion**
     (HistoryService ranks them after live-made cases). Default is a dry run (no AI call, no write); `--dry-run` wins
     over `--write`. Never run it against prod during market hours.
   - Check: `SELECT backfilled, count(*) FROM news_thread_views GROUP BY 1;`
3. **Switch to `shadow`.** Watch for a week: threads forming (`news_threads`), views (`news_thread_views`), grades
   (`news_view_grades`), `event_risk_shadow` rows, and the calls/day query above. Keep `NEWS_DESK=off` (the desk
   sees nothing); the desk `news` block is reviewed only after the owner turns `NEWS_DESK=on`.
4. **Owner review before any `on`:** the event-risk backtest (re-run after the December events: MPC 4 Dec, FOMC 9 Dec,
   US CPI 10 Dec, India CPI 14 Dec) plus **2 weeks of shadow** (calibration per kind on the Threads tab, promotion
   notes). Only then `NEWS_ENGINE=on`.

## 5. Promotion (per kind; backfilled grades never count)

- context → paper: automatic at ≥ 10 graded live-made views with Brier < 0.25 (Telegram note).
- paper → live: ≥ 30 graded views, Brier < 0.25, every bucket with n ≥ 5 within ±10 pts of its mean stated
  probability, paper P&L > 0 net of fees over ≥ 5 closed NEWS_LEAD trades and none open, **and the owner's OK**:
  `POST /api/news-engine/kinds/<kind>/approve-live` (JWT + `HUB_OWNER_USER_ID`; unset = nobody can approve).
  409 with the facts when the bar is not met; 503 = retry.
- Demotion: the rolling 30 breaks the bar; a live kind whose real-money news-lead trades net ≤ 0 over ≥ 5 closed
  trades; 15 NSE trading days with no new live-made grade.

## 6. Grading prices (`CandleGradeMarket`, token `NEWS_GRADE_MARKET`)

- 15 m is the smallest unit: session 1 m rows of `candles_1m` (mbm_bars_1m for NIFTY / BANKNIFTY / EQ_<stock> when the
  hub holds none) are rolled into session-aligned 15 m buckets. Bars are stamped with their START: only a bar with
  `ts + 15 m ≤ at` is used (the bar in progress is never returned), and it must have closed at/after `notBefore`.
  Up to 21 days of history behind `at`. Holiday / weekend copies are dropped (SessionClock).
- Daily ATR: news-impact's daily store first (the same `atrOf` yardstick as the market check), else daily bars built
  from the same session 1 m rows, strictly before the story's IST day.
- No data 5 days after the grade time → the view is closed `no-data` (logged). The ops contract
  `data.news-engine-grades-no-data` (DATA, re-alert 120 min; only while `NEWS_ENGINE` is shadow / on) turns RED when
  more than 50 % of one kind's closed live views in 7 days (≥ 10 views) closed `no-data`, with the numbers per kind.
- New views go only to underlyings with a stored price line (a `candles_1m` session minute, else `mbm_bars_1m`)
  since the 2nd trading day before today (`CandleGradeMarket.recentlyPriced`). Others are context only: not offered
  to the model, and a view on one is dropped (`raw.dropped`: "no stored price line in the last 2 sessions: context
  only, not graded").
- Probability means what is graded: the thread prompt (`news-thread-v2`) defines it as the chance the underlying moves
  at least 0.3 daily ATR in the called direction by horizonEnd (smaller moves count as wrong) — calibration's rule.

## 7. Known gaps

- **2027 holidays:** `MARKET_HOLIDAYS` has no 2027 list for NSE or MCX, and the MCX 2026 list is empty. Settle
  windows, the event-risk window and grading fall back to weekends only for those years (a one-time warning is logged
  per exchange-year). Add the lists before January 2027 (Republic Day, etc.).
- **In-memory state is lost on restart:** the thread agent's backoffs (45 min per thread, 10 min provider), its
  market-check deferral counter and `notsent` skip, pre-session waiters, the claim extractor's in-process
  reservation (the ledger count still bounds it), and the sentinel wake's seen-calls (a restart seeds them; nothing
  re-wakes). Effect: a few extra retries after a deploy, never a missed cap.
- **MCX contract roll:** an MCX view whose reference and grade bars fall on either side of a futures roll is priced
  on two contracts (the near FUT of each day).
- **Desk wording:** a paper-news trade under desk shadow reads "news-lead paper …"; `recentExits` lists DESK_MANAGER
  paper exits only (NEWS_LEAD exits are not shown there).
- **Live entries before bd81ae24** carry no news-lead tag, so they are not in the live P&L check.

## 8. Quick checks

```sql
-- threads and their latest view
SELECT t.kind, t.status, count(*) FROM news_threads t GROUP BY 1, 2;
SELECT v.made_at, v.trigger, v.model, v.backfilled, v.views FROM news_thread_views v ORDER BY v.made_at DESC LIMIT 10;
-- grades and calibration
SELECT kind, backfilled, count(*), avg(CASE WHEN direction_hit THEN 1 ELSE 0 END) FROM news_view_grades GROUP BY 1, 2;
SELECT kind, state, graded, brier, note FROM news_kind_status ORDER BY kind;
-- event-risk shadow
SELECT would_block, count(*), avg(outcome_pnl) FROM event_risk_shadow GROUP BY 1;
```
