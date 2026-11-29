# News engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
> Parallel team: **Task 1 first**, then **Tasks 2–9 in parallel** (disjoint files), then **Task 10**.

**Goal:** Story threads with corroboration, event link, market check and history feed an AI that states a probability per tradeable underlying; every view is graded at its horizon end, calibration is tracked per kind of news, and kinds earn paper → live by evidence; the supreme sees news and event risk from day one; the event-risk rule runs in shadow with a backtest.

**Architecture:** New NestJS module `apps/api/src/modules/news-engine` that reads the existing `news_ai_reads`, `news_articles`, `news_clusters`, `market_events`, candles/OI/VIX; writes its own tables; plugs into the desk packet (new `news` block + `news` proposal kind), the sentinel (rejudge trigger) and the web news page. AI calls go through the existing agents transport (`config/ai-agents.json`, background group).

**Tech Stack:** NestJS 10, Prisma/Postgres (+ `pg_trgm`), @nestjs/schedule, existing AI transport (`directRecordedTransport`), React (apps/web).

**Spec:** `docs/superpowers/specs/2026-11-29-news-engine-design.md` (incl. "Decisions after the builder check"). Code map of the touch points: `.superpowers/sdd/2026-11-29-news-engine/code-map.md` (copy of the explorer report).

## Global Constraints

- Branch `feature/news-engine` in worktree `C:\Users\AryanKumar\Desktop\GrW-news` (node_modules junctions with ABSOLUTE targets to GrW-speed). One agent per task, disjoint files, pathspec commits only; never push/deploy.
- Commit messages conventional, ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. TDD. Only own specs, `--maxWorkers=1`, check `df -h /c` (stop < 800 MB). tsc baseline 181, no new errors in own files. CRLF via Edit. Prod read-only. Never print secrets.
- **Flag `NEWS_ENGINE` = `off` | `shadow` | `on`, default `off`.** `shadow`: threads, views, grading, calibration, desk `news` block as context, event-risk shadow records — no paper trades, no live effect. `on`: adds paper trades for kinds in `paper` and live eligibility for kinds in `live`. Unknown → `off`.
- Nothing decided on 1 m bars; 15 m is the smallest unit (reading a last price is fine).
- Probability/grading only on tradeable F&O/MCX underlyings; sectors map BANKS→BANKNIFTY, FINANCIALS→FINNIFTY, else context only.
- AI jobs: `news.claim` (claim key + kind per article; default model claude-haiku-5-5; ≤ 400 calls/day, batch 20) and `news.thread` (thread view; default claude-opus-5-5, effort high; ≤ 120 calls/day). Both route to agent `background`, timeout 300000; only `end_turn`/`stop_sequence` parsed; reserve the cap synchronously before await (ops-manager pattern).
- Articles enter threading only with `news_ai_reads.importance ≥ 40` or source type regulator/exchange.
- Thread window: up to linked event + settle, else 21 days. Settle windows by event kind: rbi_mpc/fomc/budget +1 trading day; cpi/nfp/eia +2 h; results +1 trading day.
- Kinds taxonomy (initial): `rates`, `inflation`, `flows`, `global-cues`, `commodity-supply`, `results`, `corporate-action`, `regulatory`, `geopolitics`, `other`.
- Promotion: context→paper automatic at ≥ 10 graded live-made views with Brier < 0.25; paper→live needs ≥ 30 graded views, every calibration bucket with ≥ 5 views within ±10 pts, positive paper P&L after costs, and the owner's OK (Telegram + an admin endpoint). Auto-demotion when the rolling 30 breaks the bar. Backfilled grades never count.
- Event-risk window: 1 trading day before a high-impact event for affected underlyings; in this plan it is **shadow only** (never blocks an OPEN).
- Paper ledger: `EntryEnginePaperService.open` with brand `{strategy:'NEWS_LEAD', source:'news-engine', tags:['news-lead', 'thread:<id>']}`; add `NEWS_LEAD` to `PAPER_WATCH_STRATEGIES`.

## Review Focus

1. A single wire copied by 5 outlets must count as 1 independent source (Task 3 spec with 5 IANS copies → corroboration 1).
2. A DAYS view linked to an event 4 days out must not be graded before event+settle (Task 6 spec mirroring the SBI/RBI case: published Sun 15:04, MPC Fri 10:00).
3. AI down / cap spent: threads still form, existing views stay, grading continues; no fake views (Task 5 spec).
4. Holiday/weekend: horizon ends and settle windows use the trading calendar (Task 6 spec on a Friday-before-holiday event).
5. Desk packet stays within its time box and char cap when 40 threads are open (Task 7 spec: block ≤ DESK_BLOCK_MS, top 8 by importance×probability).

---

### Task 1: Foundation — schema, types, module shell, flag
**Files:** `prisma/schema.prisma`; `prisma/migrations/202611292000_news_engine/migration.sql` (incl. `CREATE EXTENSION IF NOT EXISTS pg_trgm`); `apps/api/src/modules/news-engine/{news-engine.module.ts,news-engine.tokens.ts,domain/news-engine.types.ts,repositories/news-engine.repository.ts}` (+ spec); register in `app.module.ts`.
**Tables (snake_case):** `news_sources(id, name unique, host, type wire|newspaper|broker_research|regulator|exchange|aggregator, reliability float, graded int, updated_at)`; `news_threads(id, claim_key, kind, title, status OPEN|CLOSED, event_id null, horizon_end null, first_seen, last_seen, importance int)` + trigram index on title; `news_thread_members(thread_id, article_id unique, source_id, wire_group, added_at)`; `news_thread_views(id, thread_id, revision, made_at, trigger, model, backfilled bool, corroboration jsonb, market jsonb, history jsonb, views jsonb /* [{underlying, direction, probability, moveBand, horizonEnd, pricedIn, reasons[]}] */, raw jsonb)`; `news_view_grades(id, view_id, underlying, graded_at, horizon_end, direction_hit bool null, move_atr float, in_band bool, trade_pnl numeric null, paper_trade_id null, backfilled bool)`; `news_kind_status(kind pk, state context|paper|live, since, graded int, brier float, buckets jsonb, paper_pnl numeric, owner_ok_at null, note)`; `event_risk_shadow(id, at, underlying, event_id, decision_ref, would_block bool, outcome_pnl numeric null, outcome_at null)`.
**Produces (exact, in news-engine.types.ts):** `NewsEngineMode`, `newsEngineModeFrom(raw)`; `NewsKind` union (taxonomy above); `ThreadView {underlying: string; direction: 'UP'|'DOWN'; probability: number; moveBand: 'SMALL'|'MEDIUM'|'LARGE'; horizonEnd: string /* ISO */; pricedIn: number /* 0–1 */; reasons: string[]}`; `Corroboration {independent: number; sources: Array<{name: string; type: string; reliability: number}>; official: boolean; score: number}`; `MarketCheck {underlying: string; moveAtr: number; trend15m: 'UP'|'DOWN'|'FLAT'; oiChangeNear: number|null; vix: number|null; asOf: string}`; `HistoryCase {threadId: string; kind: NewsKind; underlying: string; direction: 'UP'|'DOWN'; probability: number; moveAtr: number; hit: boolean|null}`; tokens `NEWS_THREADER`, `NEWS_CORROBORATOR`, `NEWS_MARKET_CHECK`, `NEWS_HISTORY`, `NEWS_THREAD_AGENT`, `NEWS_GRADER`, `NEWS_KIND_STATUS`. Repository: CRUD for every table above, `openThreads(limit)`, `latestView(threadId)`, `viewsDue(now)`, `kindStatus(kind)`.
- [ ] Spec repository + mode parser (FAIL) → implement → PASS → `npx prisma validate` → commit.

### Task 2: Threading (claim key + similarity)
**Files:** `news-engine/threading/{claim.prompt.ts,claim.schema.ts,claim-extractor.service.ts,threader.service.ts,threader.domain.ts}` (+ specs); `config/ai-agents.json` (`news.claim`).
**Produces:** `ThreaderService.tick(now)` (cron 2 min, name `news-engine-thread`); `claimKey(article): {key: string /* SUBJECT|EVENT|STANCE */, kind: NewsKind, eventKind: string|null}`; `assignThread(article, claim, candidates) → threadId|null` (same claim key → join; else trigram title similarity ≥ 0.45 within window and same kind → join; else new thread).
- [ ] Specs: the 22 Oct / 26 Oct / 26–27 Nov / 29 Nov RBI-hike titles (from prod, read-only) land in ONE thread; an unrelated RBI liquidity story does not; claim-extractor cap reservation; importance < 40 skipped. FAIL → implement → PASS → commit.

### Task 3: Sources & corroboration
**Files:** `news-engine/sources/{source-registry.ts,wire-detect.ts,corroboration.ts,source-reliability.service.ts}` (+ specs).
**Produces:** `seedSources()` from `RSS_SOURCES`, `US_MACRO_RSS_SOURCES` and NSE (type assignment table in file); `wireGroup(article): string|null` (credits IANS/PTI/Reuters/ANI/Bloomberg in text + ≥ 0.8 trigram body similarity); `corroborate(members, sources): Corroboration`; `SourceReliabilityService.refresh()` nightly from self-review `newsImpactSummary(...).bySource` (Laplace-smoothed hit rate; default 0.5).
- [ ] Specs: Review Focus 1; regulator/exchange sets `official=true`; reliability smoothing. Commit.

### Task 4: Market check + history retrieval
**Files:** `news-engine/market/{market-check.service.ts,history.service.ts}` (+ specs).
**Consumes:** `DeskMarketAdapter.bars15mOf/trend15m/priceAt/chainWalls` (desk-manager, via ModuleRef), `NewsImpactRepository.dailyBars` + `atrOf`, VIX from `mbm_bars_1m` series INDIAVIX.
**Produces:** `MarketCheckService.check(underlying, since, now): MarketCheck` (≤ 2 s per underlying, null fields when data missing, never throws); `HistoryService.similar(kind, underlying, eventKind, limit=8): HistoryCase[]` (graded live-made views first, then backfilled ones flagged).
- [ ] Specs: ATR-normalised move; missing OI → null; history ordering. Commit.

### Task 5: Thread agent (AI view with probability)
**Files:** `news-engine/agent/{thread.prompt.ts,thread.schema.ts,thread-agent.service.ts,event-link.ts}` (+ specs); `config/ai-agents.json` (`news.thread`).
**Consumes:** Tasks 2–4 interfaces, `eventContextFor` / `KIND_AFFECTS` (news-events), `market_events`.
**Produces:** `ThreadAgentService.tick(now)` (cron 5 min, name `news-engine-agent`): runs a thread when a member was added, corroboration changed, |moveAtr| changed by ≥ 0.5 since last view, or pre-session (08:45 / 08:55 IST) for open threads; writes a new `news_thread_views` revision. `linkEvent(thread) → {eventId, horizonEnd}|null` using settle windows. Prompt treats all article text as data; output validated (underlyings must be tradeable; probability 0.5–0.95; horizonEnd ≤ thread window).
- [ ] Specs: Review Focus 3; probability clamp; non-tradeable underlying dropped; event link for the SBI/RBI thread → MPC 4 Dec 10:00 + 1 trading day. Commit.

### Task 6: Grading, calibration, promotion
**Files:** `news-engine/grading/{grader.service.ts,calibration.ts,promotion.ts,kind-status.controller.ts}` (+ specs).
**Produces:** `GraderService.tick(now)` (cron 15 min, `news-engine-grade`): for views past horizonEnd (trading-calendar aware) write `news_view_grades` (direction hit vs ±0.3 ATR band, move in ATR, trade P&L from the linked NEWS_LEAD paper trade when one exists); `calibration(grades): {brier, buckets: Array<{lo,hi,n,hitRate}>}`; `Promotion.evaluate(kind)` applying the Global Constraints bars, auto-demotion, Telegram via `sendOpsAlert`; `POST /api/news-engine/kinds/:kind/approve-live` (owner JWT) sets `owner_ok_at`.
- [ ] Specs: Review Focus 2 and 4; backfilled grades excluded; promotion thresholds; demotion. Commit.

### Task 7: Desk integration (news block, leads, event-risk line)
**Files:** `desk-manager/domain/desk.types.ts` (`news?: Block<DeskNewsBlock>`, Proposal kind `'news'`), `desk-manager/services/desk-state.service.ts` (one `timedBlock(SRC.news, …)`), `desk-manager/domain/packet-blocks.ts` (`PROPOSAL_QUOTAS.news = 6`), `desk-manager/repositories/desk-state.repository.ts` (5th proposal source), `desk-manager/domain/manager-prompt.ts` (v5: DATA lists `news`; rule: never OPEN on news alone unless the lead's kind is `live`; event-risk line is context), `news-engine/desk/news-desk.provider.ts` (+ specs), and the paper path for kind `paper` in `desk-actions.service.ts` (brand NEWS_LEAD), `signal-trader/domain/paper.ts` (`NEWS_LEAD`).
**Produces:** `DeskNewsBlock {views: Array<ThreadView & {threadId, kind, kindState, corroboration: number, eventAt: string|null}>; eventRisk: Array<{underlying, event, startsAt, inWindow: boolean}>}` (top 8 by importance × |probability−0.5|).
- [ ] Specs: Review Focus 5; mode off → no block; kind context → lead shown, OPEN on it refused by the prompt rule test; kind paper → OPEN goes to paper ledger. Commit.

### Task 8: Event-risk shadow + backtest
**Files:** `news-engine/event-risk/{event-risk.ts,event-risk-shadow.service.ts}` (+ specs); `apps/api/scripts/news-event-backtest.ts` (+ spec); `docs/reviews/news-event-backtest-README.md`.
**Produces:** `inEventRiskWindow(underlying, at, events): {event, startsAt}|null`; `EventRiskShadowService` records every desk OPEN / signal-trader live entry that would have been blocked (hook via desk_manager_runs decisions + signal_decisions polling, read-only) and fills `outcome_pnl` from the trade's realised P&L; backtest script: for every high-impact `market_events` row with candles, compare entries inside the window vs outside (app's own `signal_decisions`, desk decisions, paper trades; plus a mechanical baseline: 15 m breakout entry with the standard exit) → writes a markdown report (n, mean P&L, win rate, CI) to `docs/reviews/`.
- [ ] Specs: window math across holidays; shadow never blocks; backtest on a fixture dataset. Run the backtest once read-only against prod data and commit the report. Commit.

### Task 9: Sentinel trigger + web news page
**Files:** `news-engine/sentinel/news-thread-wake.ts` (+ spec) emitting into `HighImpactNewsBook` / `NEWS_IMPACT_HIGH_EVENT`-shaped event for a view that is promoted-kind, corroboration ≥ 2, probability ≥ 0.65 and against an open position's direction; `news-engine/controllers/news-engine.controller.ts` (GET threads, thread detail, kinds); `apps/web/src/components/news/{NewsThreads.tsx,ThreadCard.tsx}`, `apps/web/src/services/newsEngine.ts`, a tab in `NewsPage.tsx`.
- [ ] Specs: wake only on the stated conditions, cooldown 30 min per thread; controller shapes; web component renders sources, event countdown, probability and kind track record (vitest/RTL if present, else a render smoke test). Commit.

### Task 10: Backfill, wire-up, e2e, docs (after 2–9)
**Files:** `apps/api/scripts/news-engine-backfill.ts` (rebuild threads + views from `news_impacts` since 2026-10-24 and `news_ai_reads` since 2026-11-23, prompt adds "do not use knowledge of what happened after <date>", rows `backfilled=true`, capped spend), module wiring, `news-engine.e2e.spec.ts`, `docs/runbooks/news-engine.md`, env docs (`NEWS_ENGINE`, caps, models).
- [ ] e2e: three RBI-hike articles → one thread → event-linked view with probability → desk block shows it with eventRisk inWindow on 3 Dec → graded after 5 Dec settle → calibration row updated; mode off → nothing runs. All news-engine specs together; tsc ≤ 181. Commit.
- [ ] Rollout (controller): deploy with `NEWS_ENGINE=off`; run backfill off-hours; switch to `shadow`; owner reviews the backtest + 2 weeks of shadow before any `on`.
