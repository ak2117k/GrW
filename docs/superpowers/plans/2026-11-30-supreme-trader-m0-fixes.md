# M0 Fix Track Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove today's proven money leaks and silent failures (spec §5, F1–F10) so the M1 trading agents build on sound plumbing.

**Architecture:** Ten small, independent fixes in existing NestJS modules, each with a failing spec first, each separately reviewable and deployable after market close. One new table (`gate_block_grades`) and one new module (`gate-grades`) that M1 will reuse for nightly grading.

**Tech Stack:** NestJS 10, Prisma (raw SQL in places), PostgreSQL 17 + Timescale, Jest, @nestjs/schedule.

**Spec:** `docs/superpowers/specs/2026-11-30-supreme-trader-design.md` (§5, §9, §9a). Root-cause evidence with file:line for every fix: `.superpowers/sdd/2026-11-30-supreme-trader-m0-fixes/m0-root-causes.md` (copied there by the controller before Task 1).

## Global Constraints
- Tree: `C:\Users\AryanKumar\Desktop\GrW-news`, branch `feature/supreme-trader`. Shared by the team: touch ONLY your task's files (+ their specs); commit with explicit pathspecs (`git commit -m "..." -- <files>`); never `git add -A`, `commit -a`, stash, reset, rebase, push or deploy.
- node_modules are junctions to GrW-speed — never delete or reinstall; never `pnpm/npm install`.
- Disk: run `df -h /c` before EVERY jest run; STOP and report BLOCKED if free < 800 MB.
- Tests from `apps/api`: `npx jest <paths> --maxWorkers=1`. tsc: `npx tsc --noEmit -p apps/api/tsconfig.json 2>&1 | grep "error TS" | grep -E "<your files>"` → none.
- 15m is the smallest unit for any decision, measure or test. No 1m or 3m decisions.
- Hard limits are code the AI cannot override; never loosen a limit value.
- Never print secrets; credentials never logged. Prod DB is read-only (SELECT via `ssh -i ~/.ssh/grw_oracle root@157.10.98.70 "docker exec -i grw-postgres psql -U grw -d grw" < file.sql`).
- SmartAPI SDK never rejects (errors resolve to `{}`): every cancel/order is confirmed from the order book.
- Push to main = prod deploy — only the controller merges/pushes, after market close, one fix at a time, F3 and F4 first.
- CRLF files: use the Edit tool, not sed.
- Commit messages conventional, ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Owner decisions (approved 2026-11-30): F3 = yes (hard-risk exits cancel the owner's exit-side resting order on the same contract, owner told after).

## Review Focus
1. F3: an owner resting order that is entry-side, or on a different contract, or on a HOLD-list position, must never be cancelled — the exit stays `OPEN_ORDER_EXISTS` (Task 1 test).
2. F1: many exits in one session must not push live positions out of the hub's slots — recent exits are capped and lower priority (Task 3 test).
3. F2: MCX bars 15:15–15:29 are untouched; only NSE/BSE analysis drops them (Task 4 test).
4. F4: the per-session block counter is per IST day — a block at 23:59 and one at 00:01 do not add up (Task 2 test).
5. F6: a real outage (no bars on any future of the name) still raises NO_BARS (Task 8 test).

---

### Task 1 (F3): hard-risk exits may cancel the owner's exit-side resting order

**Files:**
- Create: `apps/api/src/modules/sentinel-executor/domain/hard-risk-exit.ts` (+ `.spec.ts`)
- Modify: `apps/api/src/modules/sentinel-executor/services/sentinel-exit-executor.service.ts` (`executeAttempt` override at ~:312-320; `escalateBlocked` at ~:506)
- Test: `apps/api/src/modules/sentinel-executor/services/sentinel-exit-executor.service.spec.ts`

**Interfaces:**
- Produces: `isHardRiskExit(v: { promptVersion: string; reason: string; trigger: ExitTrigger; alarmRule?: string | null }): boolean` — true when the verdict's alarm rule (via `ruleAlarmFor` / the alarm row) is `HARD_LOSS` or `HARD_LOSS_FAST`. If a money-based SUPREME_EXIT carries a machine-readable money-limit marker, include it; if it does not, do not parse prose — record the ruling in your report.

- [ ] **Step 1: Write failing tests** in the executor spec, all with `TRADE_AGENT_AUTHORITY=live`:
  - `hard-loss exit cancels one exit-side owner SL-LIMIT on the same contract, re-reads the book (cancelled), then places the exit` → `cancelOrder` called once; exit placed.
  - `hard-loss exit with an entry-side owner order → OPEN_ORDER_EXISTS, no cancel`.
  - `hard-loss exit with an owner order on another contract → no cancel`.
  - `AI discretionary exit (rule FLOOR / LADDER) → OPEN_ORDER_EXISTS, no cancel` (unchanged behaviour).
  - `cancel never shows as cancelled in the book → OWNER_ORDER_CANCEL_FAILED, no exit sent`.
  - `5 blocked attempts on one tracker within 10 min → escalateBlocked sends 1 owner message`.
- [ ] **Step 2: Run** `npx jest src/modules/sentinel-executor --maxWorkers=1` → the new tests FAIL.
- [ ] **Step 3: Implement** `isHardRiskExit` and change the override to `if (!ownerAction && !isHardRiskExit(...) && ...)`. Keep the HOLD-list and exit-side-only filters (`domain/owner-orders.ts`) exactly as they are. Add a per-tracker 10-minute cooldown (in-memory `Map<trackerId, lastSentMs>`) to `escalateBlocked`.
- [ ] **Step 4: Run** the same jest command → PASS; tsc clean on owned files.
- [ ] **Step 5: Commit** `fix(sentinel-executor): hard-risk exits cancel the owner's exit-side resting order (owner OK 2026-11-30); one blocked-exit alert per tracker per 10 min`.

### Task 2 (F4): risk_manager blocks carry their numbers; paper never counts against live

**Files:**
- Modify: `apps/api/src/modules/trade-engine/dto/trade.dto.ts` (`RiskValidation` :214)
- Modify: `apps/api/src/modules/trade-engine/services/risk-manager.service.ts` (each check; `checkDuplicatePosition` :408-433; paper-cash check :124-127)
- Modify: `apps/api/src/modules/signal-trader/domain/gate.ts` (:458-460), `apps/api/src/modules/signal-trader/services/signal-trader.service.ts` (:605-651 and `skip()`)
- Modify: `apps/api/src/modules/self-review/decisions/detectors.ts` (:71-111)
- Tests: the specs next to each file.

**Interfaces:**
- Produces: `RiskValidation { allowed: boolean; reason?: string; limitName?: RiskLimitName; limitValue?: number | null; exposureUsed?: number | string | null }` with `type RiskLimitName = 'MAX_DAILY_LOSS' | 'MAX_CONCURRENT' | 'MAX_CAPITAL' | 'DUPLICATE' | 'PAPER_CASH' | 'MARKET_HOURS' | 'KILL_SWITCH'`. Decisions store `liveGateLimit: { name, value, used }`.

- [ ] **Step 1: Write failing tests:**
  - risk-manager spec: `live request + open PAPER trade on the same symbol → allowed`; `live BUY with settings.paperTrading=true → paper-cash check not applied`; `each blocking check returns its limitName/limitValue/exposureUsed` (daily loss: `{ 'MAX_DAILY_LOSS', 5000, 17661.63 }` style values from the test fixture).
  - signal-trader spec: `blocked live call stores liveGateLimit on the decision`; `3rd risk_manager block in an IST day → exactly one owner alert (dedupe key risk-blocks:<ymd>) listing the limits hit; 4th → none`; `block at 23:59 IST and at 00:01 IST next day → counters separate`.
  - detectors spec: facts carry `limitName/limitValue/exposureUsed`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-engine src/modules/signal-trader src/modules/self-review/decisions --maxWorkers=1` → new tests FAIL.
- [ ] **Step 3: Implement.** Owner alert through the existing owner-alert path (not `sendOpsAlert`). Do NOT change any limit value, and do not change the futures ₹2,00,000 max-capital rule — only record it (`MAX_CAPITAL`).
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `fix(risk): store limit/value/exposure on risk_manager blocks, alert once per session after 2, never count paper against live`.

### Task 3 (F1): keep recording a contract and its underlying after the position exits

**Files:**
- Modify: `apps/api/src/modules/market-hub/market-hub.service.ts` (`refreshPositions` :385-419)
- Modify: `apps/api/src/modules/market-hub/hub-engine.ts` (`setPositions` :331-341, `onPolled` :421-424)
- Modify: `apps/api/src/modules/trade-tracker/services/trade-tracker.service.ts` (next to `openPositionRefsByUser` ~:1067)
- Tests: `hub-engine.spec.ts`, `market-hub.service.spec.ts`, trade-tracker spec.

**Interfaces:**
- Produces: `TradeTrackerService.recentExitRefsByUser(now: Date, limit: number): Promise<Map<string, PositionRef[]>>` (trackers CLOSED today IST, newest first, venue still open); `HubEngine.setRecentExits(refs: HubRef[]): void` holding them under owner `'recent-exit'` (contract P2, underlying pinned P1 via the existing `positionUnderlyingLines` path). Env `HUB_RECENT_EXIT_MAX` default `6`.

- [ ] **Step 1: Write failing tests:**
  - `setPositions([]) after setRecentExits([ref]) keeps the ref registered`; `a polled price for a recent-exit ref yields a ClosedBar`.
  - `a tracker CLOSED today is included as recent-exit; one closed yesterday is not; after venue close none are`.
  - `with HUB_RECENT_EXIT_MAX=6 and 10 exits, only the newest 6 are held, and live positions keep their slots when the cap (HUB_SLOT_CAP) is reached`.
- [ ] **Step 2: Run** `npx jest src/modules/market-hub src/modules/trade-tracker --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.** Recent exits never outrank an OPEN position's refs.
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `fix(market-hub): keep today's exited contracts and their underlyings streaming (recent-exit owner, capped)`.

### Task 4 (F2): NSE closing auction and the 15:40 F&O close

**Files:**
- Modify: `apps/api/src/modules/exit-discipline/session-bars.ts` (`NSE_SESSION` :31, `venueSession` :35)
- Modify: `apps/api/src/modules/market-hub/candles/session-sql.ts` (`sessionMinuteFilter` :14)
- Modify: `apps/api/src/modules/trade-sentinel/market-sessions.ts` (`EQUITY_SESSION` :51)
- Tests: `session-bars.spec.ts`, `session-sql` spec, `market-sessions.spec.ts`.

**Interfaces:**
- Produces: `NSE_ANALYSIS_SESSION = { fromMin: 9*60+15, toMin: 15*60+15 }` used by `venueSession` for NSE/BSE/NFO/BFO analysis bars (N15, ATR, trend), and the SQL filter mirrors it; `DERIVATIVES_SESSION: SessionWindow = { openMin: 9*60+15, closeMin: 15*60+40 }` used by `market-sessions` for NFO/BFO trading windows (isOpen / minutesToClose); NSE/BSE cash stays 15:30.

- [ ] **Step 1: Verify the exchange timing** — record in your report the source you used confirming F&O trades to 15:40 and the 15:15 closing auction (spec §5 F2 links). If a 2026-12-07 change is confirmed, report it; do not implement it.
- [ ] **Step 2: Write failing tests:** `a NIFTY series with 15 flat bars 15:15–15:29 gives the same N15 as without them`; `MCX bars 15:15–15:29 are kept`; `sessionMinuteFilter('NSE') excludes 15:15–15:29`; `NFO is open at 15:35 and closed at 15:40`; `NSE cash is closed at 15:30`.
- [ ] **Step 3: Run** `npx jest src/modules/exit-discipline/session-bars src/modules/market-hub/candles src/modules/trade-sentinel/market-sessions --maxWorkers=1` → FAIL.
- [ ] **Step 4: Implement.** List in your report every caller of `EQUITY_SESSION` whose behaviour changes with the 15:40 close (square-off, no-entry-last-minutes, inputs-health) — the controller reviews that list before deploy.
- [ ] **Step 5: Run** → PASS; tsc clean.
- [ ] **Step 6: Commit** `fix(sessions): drop closing-auction bars 15:15–15:29 from NSE/BSE analysis; NFO/BFO trade to 15:40`.

### Task 5 (F8): floor and ladder confirm on the underlying's N15 — behind a flag, shipped only on a passing replay

**Files:**
- Modify: `apps/api/src/modules/trade-sentinel/services/sentinel-cycle.service.ts` (HardFloorInput at ~:1808 and the ladder input at ~:2705)
- Modify: `apps/api/src/modules/exit-discipline/config.ts` (:20, :148), `apps/api/src/modules/exit-discipline/target-ladder.ts` (`profitLockStop` trip :114-160)
- Create: `apps/api/scripts/floor-n15-replay.ts` and `docs/reviews/2026-12-01-floor-n15-replay.md`
- Tests: `hard-floor.spec.ts`, `target-ladder.spec.ts`, `sentinel-cycle.hard-floor.spec.ts`.

**Interfaces:**
- Produces: env `FLOOR_CONFIRM_BASIS=1m|n15` (default `1m` = today's behaviour) and `FLOOR_NOISE_CONFIRM_N` (default `1.0`, read in N15 when basis is n15). With `n15`, `nUnderlying = tick.underlyingN15` (same source `hardLossNoiseUnit` uses at :1639) and the ladder's profit-lock trip needs the same underlying confirm. MAX_LOSS / hard loss unchanged.

- [ ] **Step 1: Write failing tests:** with `FLOOR_CONFIRM_BASIS=n15`: `premium 20% under the floor, underlying 0.4 N15 against → no trip (noiseHeld)`; `underlying 1.2 N15 against → GREEN_TO_RED`; `ladder lock broken on premium with underlying 0.3 N15 against → no trip`; `cycle input uses underlyingN15`; with the default basis every existing floor test still passes unchanged.
- [ ] **Step 2: Run** `npx jest src/modules/exit-discipline src/modules/trade-sentinel/services/sentinel-cycle.hard-floor --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement** the flag-gated input swap.
- [ ] **Step 4: Run** → PASS; tsc clean. Commit `feat(exit-discipline): FLOOR_CONFIRM_BASIS=n15 confirms floor/ladder trips on the underlying N15 (default off)`.
- [ ] **Step 5: Replay (read-only)** with `scripts/floor-n15-replay.ts` over every November floor/ladder trip (exit rows in `ai_exit_executions` with FLOOR/LADDER stamps + candles): for each trip decide held/exited under n15, and value the difference at the actual later exit or +60 min, net of charges. **Pass rule (spec §9a.8): ≥ 30 trips and net saved ≥ ₹0.** Write the table and verdict to `docs/reviews/2026-12-01-floor-n15-replay.md` and commit it. The controller flips the flag only on PASS.

### Task 6 (F9): remove the 3-minute timeframe

**Files:**
- Modify: `apps/api/src/modules/trade-sentinel/services/multi-timeframe.ts`, `multi-timeframe-reader.service.ts`, `context-packet.service.ts`, `trade-sentinel.module.ts`, `apps/api/src/modules/trade-sentinel/services/entry-judge.ts` (prompt text)
- Do NOT edit `sentinel-cycle.service.ts` (Task 5 owns it); if a change there is needed, report NEEDS_CONTEXT.
- Tests: the specs next to each file.

**Interfaces:** Produces: the multi-timeframe reading has no `3m` frame; 15m is the smallest. Packet and prompt texts mention no 3m.

- [ ] **Step 1: Write failing tests:** `timeframe list starts at 15m`; `context packet has no 3m block`; `entry-judge prompt text contains no "3m"`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-sentinel --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.** Bump the prompt version string of every prompt you change.
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `fix(trade-sentinel): drop the 3m timeframe — 15m is the smallest frame (owner rule)`.

### Task 7 (F5): one "trade closed" edit per tracker

**Files:** Modify `apps/api/src/modules/exit-authority/services/escalation-runner.service.ts` (sweep :164, `closeGone` :243-251); test `escalation-runner.service.spec.ts`.

- [ ] **Step 1: Write failing test:** `5 tracked alarms on one tracker that is no longer open → alarmRepo.update ×5, telegram.editMessage ×1`; `two gone trackers → 2 edits`.
- [ ] **Step 2: Run** `npx jest src/modules/exit-authority/services/escalation-runner --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement** a per-sweep `Set<trackerId>`: close every row, edit once.
- [ ] **Step 4: Run** → PASS. **Step 5: Commit** `fix(exit-authority): edit the trade-closed message once per tracker per sweep`.

### Task 8 (F6): inputs-health false alarms (wrong future month, mini chains)

**Files:** Modify `apps/api/src/modules/inputs-health/services/inputs-health.service.ts` (:109-147) and `inputs-health/domain/inputs-health.ts` (:118-160); tests next to them.

**Interfaces:** Produces `MINI_PARENT: Readonly<Record<string, string>> = { CRUDEOILM: 'CRUDEOIL', GOLDM: 'GOLD', SILVERM: 'SILVER', NATGASMINI: 'NATURALGAS' }` (import the existing re-entry MINI map if it is exported; do not duplicate it).

- [ ] **Step 1: Write failing tests:** `open GOLDM Dec-29 option with bars only on the Jan GOLDM future → no NO_BARS`; `CRUDEOILM line with a fresh CRUDEOIL chain → no NO_CHAIN`; `no bars on any future of the name → NO_BARS still fires`.
- [ ] **Step 2: Run** `npx jest src/modules/inputs-health --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement:** POSITION underlyings resolve their future the way the hub does (`nearestFutureFor(name, exchange, contractExpiry)`); MCX bar check accepts any active future of the name expiring within 2 months; chain check maps minis to the parent.
- [ ] **Step 4: Run** → PASS. **Step 5: Commit** `fix(inputs-health): resolve position futures like the hub; minis use the parent chain`.

### Task 9 (F7): every gate block is a graded row (re-entry judge first)

**Files:**
- Create: `prisma/migrations/202612010900_gate_block_grades/migration.sql`, model in `prisma/schema.prisma`
- Create: `apps/api/src/modules/gate-grades/{gate-grades.module.ts, gate-block.repository.ts, gate-block-grader.service.ts, domain/grade.ts}` (+ specs)
- Modify: `apps/api/src/modules/reentry-watch/reentry-watch.service.ts` (:319-346), `apps/api/src/app.module.ts` (register the module)

**Interfaces:**
- Produces table `gate_block_grades` (id text pk, source text, ref_id text, underlying text, direction text CHECK in ('LONG','SHORT'), at timestamptz, ref_price double precision, move_60m_n15 double precision null, move_close_n15 double precision null, graded_at timestamptz null; unique (source, ref_id)).
- Produces `GateBlockRepository.record(row: { source: string; refId: string; underlying: string; direction: 'LONG'|'SHORT'; at: Date; refPrice: number }): Promise<void>` (idempotent on source+refId) and `GateBlockGraderService.gradeDay(ymd: string): Promise<{ graded: number }>`; cron name `gate-block-grade` at 23:58 IST (after MCX close). `move_*_n15` = signed underlying move in the blocked direction, in N15 units, from 15m session bars (Task 4's analysis session).
- M1 consumes both.

- [ ] **Step 1: Write failing tests:** `every entry-judge refusal (WAIT or SKIP) writes limit_hit='JUDGE' — paper-source watches too`; `each refusal records one gate_block_grades row (source 'reentry-judge')`; `gradeDay computes move_60m_n15 and move_close_n15 from 15m bars, sign positive when the blocked direction would have gained`; `gradeDay is idempotent`.
- [ ] **Step 2: Run** `npx jest src/modules/gate-grades src/modules/reentry-watch --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement**; validate the migration with `npx prisma validate` (placeholder `DATABASE_URL`/`DIRECT_URL` env).
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `feat(gate-grades): record and nightly-grade every re-entry judge refusal; uniform JUDGE limit`.

### Task 10 (F10): outcome contracts in the ops manager

**Files:** Modify `apps/api/src/modules/ops-manager/contracts/trading.ts`, `data.ts`, `index.ts`, `contracts.spec.ts`.

**Interfaces:** Produces three `HealthContract`s (read-only probes, same shape as the existing ones):
- `trading.reentry-signals-no-entries` — RED when an IST session has > 10 `reentry_watch_decisions` with `action='SIGNAL'` and 0 rows with `trade_id` or `signal_order_id` set.
- `trading.gate-blocks-high` — AMBER when > 20 `limit_hit` rows in a session on one underlying.
- `data.flat-feed-continuous` — RED when a pinned line's 1m closes are identical for ≥ 10 consecutive minutes inside the continuous session (NSE/BSE 09:15–15:15, MCX venue hours), excluding the auction window.

- [ ] **Step 1: Write failing tests** for each contract with fixture rows (fires / does not fire; the 15:15–15:29 NSE flat window does not fire).
- [ ] **Step 2: Run** `npx jest src/modules/ops-manager/contracts --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.** **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `feat(ops-manager): outcome contracts — signals without entries, heavy gate blocking, flat feed`.

---

## Rulings
- Spec F2's "read index underlyings from the near future after 15:15" moves to M1 (the trading agent owns the underlying read);
  M0 only drops the auction bars from analysis. Cost if wrong: index-option exits 15:15–15:30 see a frozen index for one more
  milestone, as they have since August.

## Delivery (controller only)
- Tasks 1–10 own disjoint files and run in parallel (max 4 agents at once for disk: 1, 2, 3, 4 → 5, 6, 7, 8 → 9, 10).
- Each reviewed task is merged to `main` alone and deployed **after market close** (MCX open is fine only for NSE-only fixes): order F3 → F4 → F1 → F2 (with the caller list reviewed) → F9 → F5 → F6 → F7 → F10.
- F8 deploys with `FLOOR_CONFIRM_BASIS` unset; the flag is set to `n15` only if `docs/reviews/2026-12-01-floor-n15-replay.md` says PASS.
- After F10 deploys: set `OPS_MANAGER=observe` after a close and install the watchdog units (already approved runbook).
- Never push with an open-position decision pending; verify each deploy (image sha, boot log, flag lines).
