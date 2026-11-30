# Supreme Trader M1 + M2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every trade and every watched setup gets one stored, versioned plan owned by a trading agent that decides on closed 15m bars, with the Supreme (desk manager) dispatching and reading plans, one hard-limit code gate in front of every order, and every decision and block graded nightly (spec §6–§9a; M2 = §7).

**Architecture:** A new `trade-plans` module holds the shared state (`trade_plans`, legs, events, decisions, agent instances), pure domain rules (WAIT_FOR conditions, 15m structure, transitions, validators) and the agent loop (scheduler on 15m closes → code-evaluated WAIT_FORs → AI look → version-locked plan write → actuator / re-entry / add). A small `PlanCoreModule` (repository + store + ports) is imported by the signal trader, the desk manager and the re-entry watch, so the order path never imports the agent. The sentinel cycle is untouched: in shadow the legacy path keeps acting and the plan's decisions are recorded and graded against it (§9a.3).

**Tech Stack:** NestJS 10, Prisma (raw SQL for 15m bars), PostgreSQL 17 + Timescale, @nestjs/schedule, @nestjs/event-emitter, Jest, the existing AI gateway (agents runtime, job `trade.plan`).

**Spec:** `docs/superpowers/specs/2026-11-30-supreme-trader-design.md` (§6, §7, §8 M1/M2 parts, §9, §9a). Code map: `m1-code-map.md` (copied to `.superpowers/sdd/2026-11-30-supreme-trader-m1/` by the controller before Task 1). M0 plan (`docs/superpowers/plans/2026-11-30-supreme-trader-m0-fixes.md`) ships first; this plan consumes its `gate_block_grades` table, `GateBlockRepository.record`, `GateBlockGraderService.gradeDay`, the NSE analysis session (M0 Task 4) and its ops outcome contracts.

## Global Constraints
- Tree: `C:\Users\AryanKumar\Desktop\GrW-news`, branch `feature/supreme-trader`. One shared worktree for the whole team: touch ONLY your task's files (+ their specs); commit with explicit pathspecs (`git commit -m "..." -- <files>`); never `git add -A`, `commit -a`, stash, reset, rebase, push or deploy.
- File ownership: within a wave every file belongs to exactly one task. Module files (`*.module.ts`, `app.module.ts`) are edited only by the wiring task of their wave (Task 27, then Tasks 28/29/30 in their own waves).
- node_modules are junctions to GrW-speed — never delete or reinstall; never `npm/pnpm install`.
- Disk: run `df -h /c` before EVERY jest run; STOP and report BLOCKED if free < 800 MB.
- Tests from `apps/api`: `npx jest <paths> --maxWorkers=1`. tsc: `npx tsc --noEmit -p apps/api/tsconfig.json 2>&1 | grep "error TS" | grep -E "<your files>"` → none (no new errors in owned files).
- 15m is the smallest unit for every decision, measure, test and grade. No 1m / 3m / 5m decisions; the 1m table is a raw store that 15m bars are built from.
- Hard limits are code the AI cannot override (CLAUDE.md §9); never loosen a limit value. The kill switch and `LIVE_TRADING_ENABLED` checks inside `SignalExecutorService.place()` stay exactly as they are.
- Credentials encrypted, never logged; never print secrets. Prod DB is read-only (SELECT only, via `ssh -i ~/.ssh/grw_oracle root@157.10.98.70 "docker exec -i grw-postgres psql -U grw -d grw" < file.sql`).
- SmartAPI SDK never rejects (errors resolve to `{}`): every order and cancel is confirmed from the order book.
- Push to main = prod deploy (~4 min). Agents never push or deploy; only the controller merges, after market close, never with an open-position decision pending.
- Everything ships behind flags that default off: `TRADE_PLANS=off|shadow|on`, `TRADE_PLAN_ADD=off|paper|on`, `TRADE_PLAN_REENTRY=off|paper|on`, plus `NEWS_ENGINE` / `OPS_MANAGER` for M2. With all three unset the app behaves exactly as before (every task proves this for its own files).
- Owner decisions (approved 2026-11-30): max lots per plan when adding = **2**; paper before live = **5 sessions or 20 graded decisions, whichever is later**; F3 cancel = yes (M0).
- Limits copied from the spec: per order ₹2,000 risk for plan orders; day guard ₹8,000 / drawdown ₹5,000 / 3 losers (existing desk guard); re-entries 4 per plan, 6 per day, stop after 3 losing re-entries; no new entry / re-entry / add in the venue's last 30 min; no F&O-stock entry after 15:10 IST; max live plans per user 8; ADD only when the SL on the open lots is at or beyond entry.
- CRLF files: use the Edit tool, not sed. Commit messages conventional, ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus
1. A deploy (push = deploy) lands while a plan is waiting: a WAIT_FOR met on a bar that closed during the downtime must not fire an order at a stale price — it becomes `WAIT_MET_STALE` and a look (Task 24 test).
2. The Supreme and the trading agent write the same plan in the same second: neither update is lost, the loser re-reads and re-validates on the new version (Task 13 test).
3. The owner trades by hand on a planned contract (adds, partial exit, full exit, resting SL order): owner always wins, the plan follows the broker quantity, and no MOVE_SL/ADD happens while his order rests (Tasks 6, 19, 17 tests).
4. Bars that are not real decisions — the forming bar, NSE closing-auction bars 15:15–15:29, a flat feed — must never satisfy a WAIT_FOR (Tasks 3, 4 tests).
5. A missing input at the gate (desk guard unavailable, count unreadable, venue close unknown) blocks plan orders instead of letting them through (Tasks 7, 11 tests).

---

## Wave layout

| Wave | Tasks (parallel inside a wave) | Depends on |
|---|---|---|
| 1 | 1 schema + migration · 2 domain types + config + tokens | M0 merged |
| 2 | 3 repository · 4 WAIT_FOR evaluator · 5 15m structure · 6 default plan + owner rules · 7 order gate (pure) · 8 plan-agent schema/validator/prompt · 9 capacity lane · 10 Supreme domain contract | 1, 2 |
| 3 | 11 order gate in `place()` + hand-off hook · 12 plan LLM service · 13 transitions + plan store · 14 Supreme packet · 15 Supreme actions/runner/wake · 16 legacy one-decider + judge out of re-entry · 17 actuator + owner orders · 18 replay harness | 2 |
| 4 | 19 plan on every tracker open + owner wins · 20 Supreme plan provider (dispatch/block/ownership) · 21 plan look · 22 re-entry executor | 3 |
| 5 | 23 scheduler + WAIT_FOR firing + paper settlement · 24 restart recovery + silent-agent alarm · 25 nightly grading + promotion · 26 ops result contracts | 4 |
| 6 | 27 module wiring + boot smoke | 5 |
| 7 (M2) | 28 news REPORT events · 29 ops read port | 6 |
| 8 | 30 ADD path (`TRADE_PLAN_ADD`) | 7 |

---

### Task 1 (Wave 1): tables for plans, legs, events, decisions, agent instances

**Files:**
- Modify: `prisma/schema.prisma` (append models `TradePlan`, `TradePlanLeg`, `TradePlanEvent`, `TradePlanDecision`, `AgentInstance`; add `planId`, `planIntent` to `SignalOrder` at :3399)
- Create: `prisma/migrations/202612011000_trade_plans/migration.sql`
- Test: `apps/api/src/modules/trade-plans/migration.spec.ts`

**Interfaces:**
- Produces (snake_case columns, `TIMESTAMPTZ(6)`, text ids, no FKs — same style as `202611291800_ops_manager`):
  - `trade_plans` (id, user_id, underlying, direction `LONG|SHORT`, setup `RANGE|TREND_PULLBACK|DEFAULT`, status `WATCHING|ENTRY_PENDING|IN_TRADE|STOOD_ASIDE|DONE|CANCELLED`, owner_agent, tracker_id null, created_by, mode `shadow|paper|live`, body jsonb, current_sl double null, current_targets jsonb default '[]', lots_open int 0, lots_max int 1, re_entries_used int 0, version int 1, valid_until, last_look_at null, next_look_at null, created_at, updated_at). Indexes (status, next_look_at), (user_id, status), (tracker_id); partial unique `trade_plans_tracker_live_key ON (tracker_id) WHERE tracker_id IS NOT NULL AND status NOT IN ('DONE','CANCELLED')`.
  - `trade_plan_legs` (id, plan_id, kind `ENTRY|ADD|BOOK|EXIT|REENTRY`, mode `PAPER|LIVE|OWNER`, signal_order_id null, tracker_id null, exchange, token, tradingsymbol, lots int, qty int, price double, underlying_price double null, at, decided_by, closed_at null, exit_price null, pnl null, charges null, created_at). Indexes (plan_id, at), (mode, closed_at).
  - `trade_plan_events` (id, plan_id, at, actor `supreme|trade-agent|code|owner`, kind, payload jsonb, bar_ts null, version int). Indexes (plan_id, at), (kind, at).
  - `trade_plan_decisions` (id, plan_id, user_id, at, bar_ts, action, mode, underlying, direction, underlying_price null, payload jsonb, applied bool, apply_note null, legacy jsonb null, grade jsonb null, graded_at null, latency_ms int null). Indexes (at), (plan_id, at), (graded_at).
  - `agent_instances` (id, kind, subject_id, status `RUNNING|IDLE|STOPPED|FAILED`, heartbeat_at, last_error null, started_at, updated_at); unique (kind, subject_id).
  - `signal_orders`: `ADD COLUMN plan_id TEXT`, `ADD COLUMN plan_intent TEXT`; index (plan_id).

- [ ] **Step 1: Write the failing test** `migration.spec.ts` reading the SQL file: `expect(sql).not.toMatch(/DROP |ALTER COLUMN|RENAME/)`; `for each of the 5 tables expect(sql).toContain('CREATE TABLE "<name>"')`; `expect(sql).toMatch(/CREATE UNIQUE INDEX "trade_plans_tracker_live_key"[\s\S]*WHERE "tracker_id" IS NOT NULL AND "status" NOT IN \('DONE', ?'CANCELLED'\)/)`; `expect(sql).toMatch(/ALTER TABLE "signal_orders" ADD COLUMN "plan_id" TEXT/)`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/migration.spec.ts --maxWorkers=1` → FAIL (file missing).
- [ ] **Step 3: Implement** the SQL and the Prisma models (`@@map` / `@map` to the names above; note the partial unique index in a comment on `TradePlan`, as `TradeAlarm` does). Validate: `npx prisma validate` with placeholder `DATABASE_URL`/`DIRECT_URL`. Then ask the controller before `npx prisma generate` (node_modules is a junction shared with GrW-speed); later tasks compile against the generated client.
- [ ] **Step 4: Run** the jest command → PASS; `npx prisma validate` → "The schema is valid".
- [ ] **Step 5: Commit** `feat(trade-plans): plan, leg, event, decision and agent-instance tables (expand-only)` -- the 3 files.

### Task 2 (Wave 1): domain types, flags and ports

**Files:**
- Create: `apps/api/src/modules/trade-plans/domain/plan.types.ts`, `apps/api/src/modules/trade-plans/trade-plans.config.ts`, `apps/api/src/modules/trade-plans/trade-plans.tokens.ts`
- Test: `apps/api/src/modules/trade-plans/trade-plans.config.spec.ts`

**Interfaces (Produces — every later task codes against these names):**
- `plan.types.ts`:
  - `PlanStatus`, `TERMINAL_PLAN_STATUSES = ['DONE','CANCELLED'] as const`, `PlanDirection = 'LONG'|'SHORT'`, `SetupType = 'RANGE'|'TREND_PULLBACK'|'DEFAULT'`, `PlanMode = 'shadow'|'paper'|'live'`, `PlanActor = 'supreme'|'trade-agent'|'code'|'owner'`, `LegKind`, `LegMode = 'PAPER'|'LIVE'|'OWNER'`, `OrderIntent = 'ENTRY'|'ADD'|'REENTRY'`.
  - `PlanEventKind = 'PLAN_SET'|'SL_MOVED'|'TARGET_MOVED'|'WAIT_FOR'|'WAIT_MET'|'WAIT_MET_STALE'|'WAIT_CANCELLED'|'STAND_ASIDE'|'REPORT'|'INSTRUCTION'|'ACK'|'STATUS'|'LEG'`.
  - `Bar15 { ts: number /* bar open, ms */; open; high; low; close }`, `BAR_MS = 900_000`.
  - `WaitCondition = { kind: 'CLOSE_ABOVE'|'CLOSE_BELOW'; level: number; closes: 1|2 } | { kind: 'RETEST_HOLD'; side: 'ABOVE'|'BELOW'; level: number; withinBars: number } | { kind: 'CLOSE_IN_ZONE'; low: number; high: number }` (no timeframe field: always closed 15m bars).
  - `WaitFor { id: string; condition: WaitCondition; then: 'RE_ENTER'|'ADD'|'EXIT'|'LOOK'; setAt: string; setBarTs: number; expiresAt: string; reason: string }`.
  - `PlanContract { exchange; token; tradingsymbol; lotSize; tick; kind: 'CE'|'PE'|'FUT'; expiry: string|null }`.
  - `PlanBody { setup; underlyingRef: { exchange; token; symbol } | null /* null until the first look resolves it via DeskMarket.underlyingRef */; contract: PlanContract|null; entry: { low; high }|null; sl: { underlying: number|null; premium: number|null; rule: string }; targets: { underlying: number[]; premium: number[]; rule: string }; trail: { rule: 'NONE'|'SWING_15M'|'N15'; n?: number }; add: { allowed: boolean; minProfitRisk: number; maxLots: number }; book: { rule: string }; reentry: { max: number }; waitFor: WaitFor|null; standAside: { until: WaitCondition|null; untilAt: string|null; reason: string }|null; range: { low; high; touchesLow; touchesHigh }|null; expiresAt: string; source: 'DEFAULT_SIGNAL'|'DEFAULT_THESIS'|'SUPREME'|'CODE' }`.
  - `TradePlanRow` (camelCase of the `trade_plans` row with `body: PlanBody`, `currentTargets: number[]`), `NewPlan` (row minus id/version/timestamps), `PlanPatch`, `NewPlanEvent`, `NewPlanLeg`, `NewPlanDecision`.
  - `PlanDecision` (one look's decision) `= ({action:'HOLD'} | {action:'MOVE_SL'; underlyingSl: number} | {action:'MOVE_TARGET'; underlyingTargets: number[]} | {action:'ADD'; lots: 1} | {action:'BOOK'; lots: number|'ALL'} | {action:'EXIT'} | {action:'RE_ENTER'} | {action:'WAIT_FOR'; condition: WaitCondition; then: WaitFor['then']; expiresInBars: number} | {action:'STAND_ASIDE'; until: WaitCondition|null; untilMin: number|null}) & { reason: string; evidence: string[]; profitRisk: number|null; barTs: number }`; `PlanReply { decision: PlanDecision; report: string; cancelWait: string|null }`.
  - `PlanGateFacts { planId; status; direction; mode; lotsOpen; lotsMax; reEntriesUsed; reentriesToday: number|null; reentryLossesToday: number|null; currentSlUnderlying: number|null; avgEntryUnderlying: number|null; worstCaseRupeesAfter: number|null; firstLotRiskRupees: number|null; ownerRestingOrder: boolean|null }`.
  - `PlanView` (desk view: id, underlying, direction, setup, status, mode, trackerId, currentSl, currentTargets, lotsOpen, reEntriesUsed, waitFor text, standAside text, lastDecision {action, reason, at}|null) and `PlanDeskBlock { plans: PlanView[]; reports: Array<{ planId; at; actor; text }> }`.
  - `DispatchPlanInput { planId?: string; trackerId?: string; underlying; direction; setup: 'RANGE'|'TREND_PULLBACK'; entry: {low;high}|null; stop: { underlying: number }; targets: { underlying: number[] }; waitFor: WaitCondition|null; standAsideIf: WaitCondition|null; maxReentries: number; validMin: number; note: string; reason: string }`.
- `trade-plans.config.ts`: `TradePlansConfig { mode: 'off'|'shadow'|'on'; add: 'off'|'paper'|'on'; reentry: 'off'|'paper'|'on'; maxLivePlans: number; maxLots: number; reentriesPerPlan: number; reentriesPerDay: number; reentryLossStop: number; riskRupees: number; noEntryLastMin: number; fnoStockCutoffIst: string; promoteSessions: number; promoteDecisions: number; model: string|null; ownerUserId: string|null; problems: string[] }`; `parseTradePlansConfig(env): TradePlansConfig`; defaults 8 / 2 / 4 / 6 / 3 / 2000 / 30 / `'15:10'` / 5 / 20; env names `TRADE_PLANS`, `TRADE_PLAN_ADD`, `TRADE_PLAN_REENTRY`, `TRADE_PLAN_MAX_LIVE`, `TRADE_PLAN_MAX_LOTS`, `TRADE_PLAN_REENTRIES_PER_PLAN`, `TRADE_PLAN_REENTRIES_PER_DAY`, `TRADE_PLAN_REENTRY_LOSS_STOP`, `TRADE_PLAN_RISK_RUPEES`, `TRADE_PLAN_FNO_STOCK_CUTOFF_IST`, `TRADE_PLAN_MODEL`, `HUB_OWNER_USER_ID`. Upper bounds (above → default + problem): maxLots 2 (owner cap), reentriesPerPlan 4, reentriesPerDay 6, riskRupees 2000; a value can only tighten.
- `trade-plans.tokens.ts`: `TRADE_PLANS_CONFIG`, `PLAN_GATE_READER` (`PlanGateReader { facts(planId: string, userId: string, now: Date): Promise<PlanGateFacts|null> }`), `PLAN_HANDOFF` (`PlanHandOffPort { onEntryFill(f: { userId; trackerId; orderRowId; planId: string|null; intent: OrderIntent; source: string; price: number; qty: number; lots: number; at: Date; contract: PlanContract; side: 'BUY'|'SELL'; sl: number; targets: number[]; underlying: string|null; underlyingPrice: number|null }): Promise<void> }`), `PLAN_DESK` (`PlanDeskPort { enabled(): boolean; block(userId: string, now: Date): Promise<PlanDeskBlock>; dispatch(d: DispatchPlanInput, ctx: { userId; runId; decisionId; now: Date }): Promise<{ status: 'DONE'|'REFUSED'|'FAILED'; detail: string; planId?: string }>; ownsTracker(trackerId: string): Promise<boolean> }`), `PLAN_OWNERSHIP` (`PlanOwnershipPort { ownsTracker(trackerId: string): Promise<boolean>; ownsReentry(x: { userId: string; underlying: string; trackerId: string|null }): Promise<boolean> }`), `PLAN_REENTRY` (`PlanReentryPort { reenter(planId: string, now: Date, cause: 'WAIT_MET'|'AGENT'): Promise<{ status: string; detail: string }> }`), `PLAN_ADD` (`PlanAddPort { add(planId: string, now: Date, cause: 'WAIT_MET'|'AGENT'): Promise<{ status: string; detail: string }> }`), `OWNER_ORDERS` (`OwnerOrdersPort { restingOn(userId: string, exchange: string, token: string): Promise<boolean|null> }`), events `PLAN_NUDGE_EVENT = 'trade-plan.nudge'` (`{ planId: string; reason: LookReason }`), `LookReason = 'BAR_CLOSE'|'WAIT_NEAR'|'LEVEL_TOUCH'|'INSTRUCTION'|'REPORT'|'OWNER'|'RECOVERY'|'WAIT_MET_STALE'`, `PLAN_LOOK_JOB = 'trade.plan'`.

- [ ] **Step 1: Write the failing tests:** `unset env → { mode:'off', add:'off', reentry:'off', maxLivePlans:8, maxLots:2, reentriesPerPlan:4, reentriesPerDay:6, reentryLossStop:3, riskRupees:2000 }`; `TRADE_PLANS=' Shadow ' → 'shadow'`; `TRADE_PLAN_ADD=on with TRADE_PLANS=shadow → add 'paper' + problem`; `TRADE_PLAN_REENTRY=paper with TRADE_PLANS=off → reentry 'off'`; `TRADE_PLAN_MAX_LOTS=3 → 2 + problem`; `TRADE_PLAN_RISK_RUPEES=20000 → 2000 + problem`; `TRADE_PLAN_RISK_RUPEES=1500 → 1500`; `TRADE_PLAN_REENTRIES_PER_DAY=60 → 6`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/trade-plans.config.spec.ts --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement** the three files (types + tokens are declarations only).
- [ ] **Step 4: Run** → PASS; tsc clean on the three files.
- [ ] **Step 5: Commit** `feat(trade-plans): plan domain types, TRADE_PLANS/ADD/REENTRY flags, ports` -- 4 files.

### Task 3 (Wave 2): plan repository (version lock, events, legs, decisions, heartbeats, 15m bars)

**Files:**
- Create: `apps/api/src/modules/trade-plans/repositories/trade-plan.repository.ts`
- Test: `apps/api/src/modules/trade-plans/repositories/trade-plan.repository.spec.ts`

**Interfaces:**
- Consumes: Task 1 Prisma models; Task 2 types; `sessionMinuteFilter(exchange)` (`market-hub/candles/session-sql.ts:14`, with M0 Task 4's auction exclusion).
- Produces `TradePlanRepository implements PlanGateReader`:
  - `create(p: NewPlan): Promise<TradePlanRow>`; `createForTracker(p: NewPlan & { trackerId: string }): Promise<{ row: TradePlanRow; created: boolean }>` (unique-violation → returns the existing non-terminal plan, `created:false`).
  - `byId(id)`, `activeForTracker(trackerId)`, `active(userId)`, `nonTerminal()`, `activeOnUnderlying(userId, underlying)`: `Promise<TradePlanRow | null | TradePlanRow[]>` as named.
  - `update(id: string, expectedVersion: number, patch: PlanPatch): Promise<TradePlanRow | null>` — `updateMany where { id, version: expectedVersion }`, sets `version + 1`; `null` on 0 rows.
  - `appendEvent(e: NewPlanEvent): Promise<string>`; `events(planId, limit)`; `reportsSince(userId, since: Date, limit: number)`.
  - `addLeg(l: NewPlanLeg): Promise<string>`; `openLegs(planId)`; `closeLeg(id, f: { closedAt; exitPrice; pnl; charges })`.
  - `recordDecision(d: NewPlanDecision): Promise<string>`; `decisionsOn(ymd: string)`; `setGrade(id, grade: object)`.
  - `heartbeat(kind: string, subjectId: string, status: string, error?: string|null): Promise<void>` (upsert on (kind, subject_id)); `instance(kind, subjectId)`.
  - `facts(planId, userId, now): Promise<PlanGateFacts|null>` — re-entries today = `signal_orders` with `plan_intent='REENTRY'` for the user since IST midnight, status NOT IN ('FAILED','REJECTED','CANCELLED') + PAPER `REENTRY` legs today; losses = closed REENTRY legs today with `pnl < 0`; `ownerRestingOrder: null` (filled by the gate service).
  - `nearestFuture(name: string, from: Date): Promise<{ exchange: string; token: string; symbol: string } | null>` — same query as `SignalTraderRepository.nearestFuture` (`signal-trader.repository.ts:824`, not exported from its module).
  - `closed15mBars(exchange: string, token: string, from: Date, now: Date): Promise<Bar15[]>` — same aggregation as `SignalTraderRepository.hub15mBars` (`signal-trader.repository.ts:736`) with `sessionMinuteFilter`, keeping only buckets whose end `≤ now`.

- [ ] **Step 1: Write the failing tests** (Prisma mocked as in `desk-state.repository.spec.ts`): `update with a stale version → null and updateMany called with { id, version: 3 }`; `update with the current version → returns the row with version 4`; `createForTracker when the partial unique index rejects → returns the existing plan, created false`; `closed15mBars at 10:14:50 IST drops the 10:00 bucket (end 10:15 > now)`; `closed15mBars SQL includes the session filter for 'NSE'`; `facts counts 2 live + 1 paper re-entries today and ignores a FAILED order and yesterday's leg`; `heartbeat upserts on (kind, subject_id)`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/repositories --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement** `TradePlanRepository` (`@Injectable`, `PrismaService`).
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `feat(trade-plans): repository with optimistic version lock, ledger, decisions, heartbeats, closed 15m bars`.

### Task 4 (Wave 2): WAIT_FOR conditions evaluated by code on closed 15m bars

**Files:**
- Create: `apps/api/src/modules/trade-plans/domain/wait-for.ts`
- Test: `apps/api/src/modules/trade-plans/domain/wait-for.spec.ts`

**Interfaces:**
- Produces: `evaluateWait(c: WaitCondition, bars: Bar15[], sinceTs: number): { met: boolean; metBarTs: number|null; detail: string }` (only bars with `ts >= sinceTs` count; bars must be 15-minute — any bar spacing below `BAR_MS` throws `NOT_15M`); `isNear(c: WaitCondition, lastClose: number, n15: number, k = 0.5): boolean`; `parseWaitCondition(x: unknown): { ok: true; c: WaitCondition } | { ok: false; error: string }`; `describeWait(c: WaitCondition): string`.
- Rules: CLOSE_ABOVE/BELOW: `closes` consecutive closes strictly beyond `level`. RETEST_HOLD (side ABOVE): a close > level, then within `withinBars` a later bar with `low <= level` and `close > level` → met at that bar; a close ≤ level before the hold resets the search. CLOSE_IN_ZONE: a close within [low, high].

- [ ] **Step 1: Write the failing tests:** `NIFTY 2026-11-30: wait {RETEST_HOLD, ABOVE, 25909, withinBars 4}, bars close 25,930 at 12:45 then 13:00 low 25,905 close 25,925 → met, metBarTs = 13:00`; `close exactly 25909 is not above`; `CLOSE_ABOVE closes 2 with one close above then one below → not met`; `bars before sinceTs ignored`; `RETEST that closes 25,890 → not met and the next close above restarts the search`; `CLOSE_IN_ZONE {1940,1948} met by close 1946`; `parseWaitCondition({kind:'CLOSE_ABOVE', level: NaN}) → error`; `parseWaitCondition({..., timeframe:'1m'}) → error 'NO_TIMEFRAME_FIELD'`; `evaluateWait on 1-minute bars throws NOT_15M`; `isNear(CLOSE_ABOVE 25909, 25880, n15 60) → true; 25800 → false`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/domain/wait-for.spec.ts --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement** the four pure functions.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): machine-checkable WAIT_FOR conditions on closed 15m bars`.

### Task 5 (Wave 2): 15m structure — swings, ranges, trail, profit:risk

**Files:**
- Create: `apps/api/src/modules/trade-plans/domain/structure.ts`
- Test: `apps/api/src/modules/trade-plans/domain/structure.spec.ts`

**Interfaces:**
- Produces: `n15Of(bars: Bar15[], period = 14): number|null` (ATR14 of 15m bars); `swings(bars: Bar15[], k = 2): Array<{ ts: number; kind: 'HIGH'|'LOW'; price: number }>`; `detectRange(bars: Bar15[], n15: number, tolN = 0.25): { low; high; touchesLow; touchesHigh } | null` (≥ 2 touches of each edge within `tolN × n15`, width ≥ 1.5 N15); `rangeBreak(range, bar: Bar15, n15: number): 'UP'|'DOWN'|null` (close ≥ 0.25 N15 beyond an edge); `trailStop(direction: PlanDirection, bars: Bar15[], currentSl: number|null, n15: number): number|null` (0.1 N15 beyond the last confirmed 15m swing in the trade's favour; never loosens); `rangeLevels(range, direction, n15): { entryLow; entryHigh; sl; target }` (LONG: entry [low, low + 0.25 N15], SL low − 0.5 N15, target high − 0.1 N15; mirror for SHORT); `profitRisk(direction, entry: number, sl: number, target: number): number|null`.

- [ ] **Step 1: Write the failing tests:** `LUPIN-like series (low 1940 touched 3×, high 1985 touched 2×, n15 8) → detectRange {low≈1940, high≈1985, touchesLow 3, touchesHigh 2}`; `only one touch at the high → null`; `rangeBreak: close 1988 with n15 8 → 'UP'; close 1986 → null`; `trailStop LONG moves to swingLow − 0.8 after a new higher swing low; a lower swing low never lowers it`; `profitRisk('LONG', 100, 95, 110) === 2`; `profitRisk with sl on the wrong side → null`; `rangeLevels LONG → entry [1940, 1942], sl 1936, target 1984.2`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/domain/structure.spec.ts --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement** (pure).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): 15m structure — ranges, swings, trail, profit:risk`.

### Task 6 (Wave 2): default plan from today's thesis/brief, and the owner-wins rules

**Files:**
- Create: `apps/api/src/modules/trade-plans/domain/default-plan.ts`, `apps/api/src/modules/trade-plans/domain/owner-rules.ts`
- Test: `apps/api/src/modules/trade-plans/domain/default-plan.spec.ts`, `apps/api/src/modules/trade-plans/domain/owner-rules.spec.ts`

**Interfaces:**
- Consumes: `bullishExposure(symbol, qty)` (`desk-manager/services/desk-exit-actions.service.ts:41`).
- Produces:
  - `defaultPlanFromFill(i: { userId; trackerId; underlying: string; underlyingRef; contract: PlanContract; side: 'BUY'|'SELL'; qty: number; lots: number; sl: number; targets: number[]; now: Date; venueClose: Date; cfg: TradePlansConfig }): NewPlan` — setup `DEFAULT`, source `DEFAULT_SIGNAL`, status `IN_TRADE`, `sl.premium = sl`, `targets.premium = targets`, `sl.underlying = null`, `lotsOpen = lots`, `lotsMax = cfg.maxLots`, `add.allowed = false`, `reentry.max = cfg.reentriesPerPlan`, `mode = cfg.mode === 'on' ? 'live' : 'shadow'`, `nextLookAt = now` (first look sets the 15m structure SL).
  - `defaultPlanFromTracker(i: { tracker: { id; userId; symbol; exchange; token; qty }; underlying: string; underlyingRef; contract: PlanContract; thesis: { direction; invalidation: number|null; targetPrice: number|null; reason: string }|null; brief: string|null; now; venueClose; cfg }): NewPlan` — source `DEFAULT_THESIS`; numeric SL left null (the thesis unit is not machine-known), thesis/brief text copied into `sl.rule` / `book.rule`; `nextLookAt = now`.
  - `ownerChange(i: { ledgerQty: number; brokerQty: number; trackerStatus: 'OPEN'|'CLOSED'; appOrderInFlight: boolean; appExitInFlight: boolean }): { kind: 'NONE' } | { kind: 'OWNER_ADD'|'OWNER_REDUCE'; qtyDelta: number } | { kind: 'OWNER_EXIT' } | { kind: 'APP_EXIT' }`.
  - `ownerBlocks(action: PlanDecision['action'], ownerRestingOrder: boolean|null): boolean` — true for `MOVE_SL` and `ADD` when resting is `true` or `null` (unknown = blocked); never for EXIT/BOOK (exits keep F3's rule in the executor).

- [ ] **Step 1: Write the failing tests:** `CE BUY fill → LONG, IN_TRADE, lotsOpen 1, lotsMax 2, mode 'shadow' under TRADE_PLANS=shadow`; `PE BUY fill → SHORT`; `FUT SELL fill → SHORT`; `defaultPlanFromTracker with no thesis → sl.underlying null and nextLookAt = now`; `expiresAt = venue close`; `ownerChange broker 150 vs ledger 75, no app order in flight → OWNER_ADD 75`; `same with app ADD in flight → NONE`; `tracker CLOSED, no app exit in flight → OWNER_EXIT`; `tracker CLOSED with app exit in flight → APP_EXIT`; `ownerBlocks('MOVE_SL', true) → true; ('MOVE_SL', null) → true; ('EXIT', true) → false; ('ADD', false) → false`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/domain/default-plan.spec.ts src/modules/trade-plans/domain/owner-rules.spec.ts --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement** (pure).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): default plan per tracker and owner-wins rules (§9a.1, §9a.2)`.

### Task 7 (Wave 2): the hard-limit order gate (pure)

**Files:**
- Create: `apps/api/src/modules/signal-trader/domain/order-gate.ts`
- Test: `apps/api/src/modules/signal-trader/domain/order-gate.spec.ts`

**Interfaces:**
- Consumes: `OrderIntent`, `PlanGateFacts` (Task 2); `INDEX_UNDERLYINGS` (`market-hub/underlying.ts:21`, keys = index names); `istMinuteOf`, `hhmmToMin` (`reentry-watch/domain/reentry-live-gate.ts:70,81`).
- Produces:
  - `OrderGateLimit = 'UNKNOWN_INPUT'|'VENUE_CLOSED'|'LAST_30_MIN'|'FNO_STOCK_CUTOFF'|'DAY_GUARD'|'RISK_PER_ORDER'|'PLAN_MISSING'|'REENTRY_PER_PLAN'|'REENTRY_PER_DAY'|'REENTRY_LOSS_STOP'|'OWNER_RESTING_ORDER'|'ADD_LOTS_MAX'|'ADD_SL_NOT_AT_ENTRY'|'ADD_WORST_CASE'`.
  - `OrderGateLimits { maxLots: number; reentriesPerPlan: number; reentriesPerDay: number; reentryLossStop: number; noEntryLastMin: number; fnoStockCutoffIst: string }`.
  - `OrderGateInput { source: 'signal'|'reentry'|'manager'|'plan'; intent: OrderIntent; exchange: string; underlying: string|null; at: Date; minutesToClose: number|null; riskRupees: number|null; riskCap: number; lots: number; guard: { blocked: boolean; reasons: string[] } | null | 'NOT_REQUIRED'; plan: PlanGateFacts|null }`.
  - `evaluateOrderGate(i: OrderGateInput, l: OrderGateLimits): { ok: true } | { ok: false; limit: OrderGateLimit; detail: string }`. Order: UNKNOWN_INPUT (minutesToClose null) → VENUE_CLOSED (≤ 0) → LAST_30_MIN (≤ noEntryLastMin) → FNO_STOCK_CUTOFF (exchange NFO/BFO, underlying not an index, IST ≥ cutoff) → DAY_GUARD (guard null = `DESK_GUARD_UNAVAILABLE`; `'NOT_REQUIRED'` skips — only legacy sources without a wired guard, as today) → RISK_PER_ORDER (riskRupees null or > riskCap) → source `plan`: PLAN_MISSING → REENTRY_* (intent REENTRY; any null count = UNKNOWN_INPUT) → ADD rules (intent ADD): OWNER_RESTING_ORDER (true or null) → ADD_LOTS_MAX (lotsOpen + lots > min(lotsMax, maxLots)) → ADD_SL_NOT_AT_ENTRY (LONG: sl < avgEntry; SHORT: sl > avgEntry; null → block) → ADD_WORST_CASE (worstCaseRupeesAfter > firstLotRiskRupees, null → block).

- [ ] **Step 1: Write the failing tests** (one per limit, plus): `plan REENTRY at 14:00 NSE index, guard ok, risk 1,800/2,000, 3 used → ok`; `reEntriesUsed 4 → REENTRY_PER_PLAN`; `reentriesToday 6 → REENTRY_PER_DAY`; `reentryLossesToday 3 → REENTRY_LOSS_STOP`; `reentriesToday null → UNKNOWN_INPUT`; `minutesToClose 30 → LAST_30_MIN; 31 → passes`; `LUPIN NFO at 15:10 IST → FNO_STOCK_CUTOFF; NIFTY NFO at 15:10 → passes the cutoff`; `source plan, guard null → DAY_GUARD 'DESK_GUARD_UNAVAILABLE'`; `source signal, guard 'NOT_REQUIRED' → ok (today's behaviour)`; `risk 2,001 / cap 2,000 → RISK_PER_ORDER`; `ADD LONG with sl 25,840 < avgEntry 25,850 → ADD_SL_NOT_AT_ENTRY; sl 25,850 → passes`; `ADD with lotsOpen 2 → ADD_LOTS_MAX (owner cap 2)`; `ADD with worstCaseAfter 1,900 > firstLotRisk 1,800 → ADD_WORST_CASE`; `ADD with ownerRestingOrder null → OWNER_RESTING_ORDER`.
- [ ] **Step 2: Run** `npx jest src/modules/signal-trader/domain/order-gate.spec.ts --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement** `evaluateOrderGate` (pure, the order above).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(signal-trader): one pure hard-limit gate for every order source (§6.4)`.

### Task 8 (Wave 2): plan-agent reply schema, validator and prompt

**Files:**
- Create: `apps/api/src/modules/trade-plans/domain/plan-agent-schema.ts`, `apps/api/src/modules/trade-plans/domain/plan-agent-validate.ts`, `apps/api/src/modules/trade-plans/prompts/plan-agent-prompt.ts`
- Test: `apps/api/src/modules/trade-plans/domain/plan-agent-schema.spec.ts`, `apps/api/src/modules/trade-plans/domain/plan-agent-validate.spec.ts`, `apps/api/src/modules/trade-plans/prompts/plan-agent-prompt.spec.ts`

**Interfaces:**
- Consumes: `parseWaitCondition`, `describeWait` (Task 4); `ownerBlocks` (Task 6); Task 2 types.
- Produces:
  - `PLAN_REPLY_SCHEMA` (sent in the prompt only, as `MANAGER_REPLY_SCHEMA` is) and `parsePlanReply(raw: unknown): { ok: true; reply: PlanReply } | { ok: false; error: string }` — exactly one decision; `report` ≤ 600 chars; `cancelWait` string|null.
  - `validatePlanDecision(r: PlanReply, ctx: { plan: TradePlanRow; barTs: number; lastClose: number; n15: number|null; ownerRestingOrder: boolean|null }): string[]` (problems; empty = valid). Problems: `STALE_BAR` (barTs ≠ packet bar), `WRONG_STATUS` (IN_TRADE actions HOLD/MOVE_SL/MOVE_TARGET/ADD/BOOK/EXIT only when IN_TRADE; RE_ENTER only when WATCHING), `NEVER_LOOSEN` (LONG new SL < current; SHORT >), `SL_WRONG_SIDE`, `TARGET_WRONG_SIDE`, `ADD_NOT_ALLOWED` (plan.body.add.allowed false), `BOOK_PARTIAL_NEEDS_LOTS` (lotsOpen 1 and lots ≠ 'ALL'), `GOALPOST_WITHOUT_REASON` (an active WAIT_FOR and a WAIT_FOR/STAND_ASIDE/RE_ENTER that replaces it with `cancelWait` empty), `NO_PROFIT_RISK` (every action but HOLD), `NO_EVIDENCE`, `OWNER_ORDER` (`ownerBlocks` true), `BAD_WAIT` (parse error).
  - `planAgentSystemPrompt(cfg: Pick<TradePlansConfig,'maxLots'|'reentriesPerPlan'>): string`, `PLAN_PROMPT_VERSION = 'trade-plan/1'`. Content: you own this plan; decide on closed 15m bars of the underlying only; SL/target/trail on 15m structure and N15, never premium alone; your stored WAIT_FOR is binding — code acts on it, you cancel it only with `cancelWait`; one decision with its profit:risk; the setups RANGE and TREND_PULLBACK; the limits are code (the gate) and asking is not getting.

- [ ] **Step 1: Write the failing tests:** `parsePlanReply rejects two decisions`; `rejects report of 601 chars`; `LONG MOVE_SL 25,850 → 25,800 → NEVER_LOOSEN`; `NIFTY goalpost: active WAIT_FOR CLOSE_ABOVE 25,909, new WAIT_FOR CLOSE_ABOVE 26,000 with cancelWait null → GOALPOST_WITHOUT_REASON; with cancelWait 'retest failed: 13:00 close 25,880' → []`; `ADD with add.allowed false → ADD_NOT_ALLOWED`; `BOOK lots 1 when lotsOpen 1 → BOOK_PARTIAL_NEEDS_LOTS`; `RE_ENTER on IN_TRADE → WRONG_STATUS`; `barTs of the previous bar → STALE_BAR`; `MOVE_SL with ownerRestingOrder true → OWNER_ORDER`; `prompt text matches /15m/ and not /\b(1m|3m|5m)\b/`; `prompt contains PLAN_PROMPT_VERSION`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/domain/plan-agent src/modules/trade-plans/prompts --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement** the three files.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): plan-agent reply contract, validators (never-loosen, no silent goalpost), prompt`.

### Task 9 (Wave 2): capacity lane — exit looks keep a reserved slot

**Files:**
- Modify: `apps/api/src/modules/ai-gateway/agents/global-limiter.ts`, `apps/api/src/modules/ai-gateway/agents/agent-registry.ts` (`TRADING_JOBS` :55), `config/ai-agents.json`
- Test: `apps/api/src/modules/ai-gateway/agents/global-limiter.spec.ts`, `apps/api/src/modules/ai-gateway/agents/agent-registry.spec.ts`

**Interfaces:**
- Produces: `GlobalLimiterOptions.exitReserve?: number` (env `AGENTS_EXIT_RESERVE`, default `DEFAULT_EXIT_RESERVE = 2`); `PLAN_LOOK_JOBS: ReadonlySet<string> = new Set(['trade.plan'])` — a plan-look call is trading-tier but admitted only while `inFlight < total − exitReserve`, and is drained after every other trading waiter. Registry: `'trade.plan'` added to `TRADING_JOBS`; `config/ai-agents.json` entry `"trade.plan": { "agent": "trading", "concurrency": 2, "timeoutMs": 120000, "model": null, "effort": null, "maxTokens": null }`.

- [ ] **Step 1: Write the failing tests:** `total 16, exitReserve 2, 14 in flight → acquire('trade.plan') waits; acquire('sentinel.judge') admitted`; `waiters trade.plan then sentinel.judge, one slot frees → sentinel.judge admitted first`; `AGENTS_EXIT_RESERVE unset → 2`; `parseAgentRegistry of the repo file → 'trade.plan' profile agent 'trading', concurrency 2`; `isTradingJob('trade.plan', profile) → true`.
- [ ] **Step 2: Run** `npx jest src/modules/ai-gateway/agents/global-limiter src/modules/ai-gateway/agents/agent-registry --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.** Existing tiers and every existing test unchanged.
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `feat(ai-gateway): plan looks never take the exit lane (AGENTS_EXIT_RESERVE, job trade.plan)`.

### Task 10 (Wave 2): Supreme domain contract — plans block, DISPATCH_PLAN, richer memory, ops slot

**Files:**
- Modify: `apps/api/src/modules/desk-manager/domain/desk.types.ts`, `domain/manager-schema.ts`, `domain/decision-validate.ts`, `domain/manager-prompt.ts`
- Test: the `.spec.ts` next to each of the three domain files (`manager-schema.spec.ts`, `decision-validate.spec.ts`, `manager-prompt.spec.ts`)

**Interfaces:**
- Consumes: `PlanDeskBlock`, `WaitCondition` (Task 2), `parseWaitCondition` (Task 4).
- Produces in `desk.types.ts`: `DeskPacket.plans?: Block<PlanDeskBlock>` (absent key when the port is off); `ManagerDecision` variant `({ action: 'DISPATCH_PLAN' } & Omit<DispatchPlanInput, 'reason'> & Why)`; `MANAGER_ACTIONS` gains `'DISPATCH_PLAN'`; `MemoryView.today[]` items gain `note: string|null; reason: string|null`, and `MemoryView.watches: Array<{ at: string; underlying: string; note: string; recheckMin: number; reason: string }>`; `HealthView.incidents?: Array<{ contractId: string; severity: string; openedAt: string; note: string }>`; `DeskOpsPort { enabled(): boolean; openTradingIncidents(now: Date): Promise<NonNullable<HealthView['incidents']>> }`, `DESK_OPS = Symbol('DESK_OPS')`; `WakeReason` gains `'plan_report'`.
- `parseManagerReply` accepts DISPATCH_PLAN; `validateDecision` for DISPATCH_PLAN: stop on the right side of the underlying LTP (`packet.instruments`), reward:risk from entry mid (or LTP) to first target ≥ `MIN_REWARD_RISK` (1.2), `maxReentries` 0..4, `validMin` 15..390, `planId` (if given) present in `packet.plans`, `trackerId` (if given) present in `packet.positions`, waitFor/standAsideIf parse.
- `managerSystemPrompt(cfg, { authority, news, plans?: boolean })` — the plans section (block, reports, DISPATCH_PLAN, "the plan owns SL/targets/re-entries of the trades it holds") only when `plans` is true.

- [ ] **Step 1: Write the failing tests:** `parse accepts a valid DISPATCH_PLAN (LUPIN RANGE LONG, entry 1940–1942, stop 1936, targets [1984])`; `parse rejects DISPATCH_PLAN without stop`; `validate LONG with stop above LTP → problem`; `reward:risk 1.0 → problem`; `maxReentries 5 → problem`; `unknown planId → problem`; `managerSystemPrompt(cfg, {authority, news}) is byte-identical to before (existing snapshot)`; `with plans:true the prompt mentions DISPATCH_PLAN`.
- [ ] **Step 2: Run** `npx jest src/modules/desk-manager/domain --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS (existing desk tests too); tsc clean.
- [ ] **Step 5: Commit** `feat(desk-manager): DISPATCH_PLAN, plans block and richer memory in the Supreme contract`.

### Task 11 (Wave 3): the gate in `SignalExecutorService.place()` and the plan hand-off hook

**Files:**
- Create: `apps/api/src/modules/signal-trader/services/order-gate.service.ts`
- Modify: `apps/api/src/modules/signal-trader/services/signal-executor.service.ts` (`PlaceInput` :34, `place` :91, `handOff` :283), `apps/api/src/modules/signal-trader/repositories/signal-trader.repository.ts` (`claimOrder` :478, `claimReentryOrder` :500), `apps/api/src/modules/desk-manager/services/desk-guard.service.ts` (`GuardSource` :11)
- Test: `apps/api/src/modules/signal-trader/services/order-gate.service.spec.ts`, `apps/api/src/modules/signal-trader/services/signal-executor.service.spec.ts`

**Interfaces:**
- Consumes: `evaluateOrderGate` (Task 7); `PLAN_GATE_READER`, `PLAN_HANDOFF`, `TRADE_PLANS_CONFIG` (Task 2); for intent ADD the owner's resting order is read with the executor's own `OwnerBrokerSessionProvider` + `answeredPositions` + `hasOpenOrderFor` (`sentinel-executor/domain/exit-order.ts:242`; unreadable book → `null` → blocked); `minutesToClose` (`trade-sentinel/market-sessions.ts:147`); `riskCapFor` (`signal-trader/domain/gate.ts:166`); `classCeilingFor` (`common/utils/loss-limit.ts`); M0 `GateBlockRepository.record`.
- Produces:
  - `PlaceInput` gains `source?: 'signal'|'reentry'|'manager'|'plan'; planId?: string|null; intent?: OrderIntent; underlyingPrice?: number|null` (absent = today's behaviour).
  - `GuardSource = 'signal'|'reentry'|'manager'|'plan'`.
  - `OrderGateService.check(i: PlaceInput, guard: GuardState | null | 'NOT_REQUIRED', now: Date): Promise<{ ok: true } | { ok: false; limit: OrderGateLimit; detail: string; enforced: boolean }>`; env `ORDER_GATE=observe|enforce` (default `observe`) applies to legacy sources only — source `plan` is always enforced. riskCap: plan/reentry → `riskCapFor(underlying, tradingsymbol, cfg.riskRupees)`; manager → the class ceiling it uses today; signal → `SIGNAL_MAX_LOSS_PER_TRADE`. Every non-ok result writes `GateBlockRepository.record({ source: enforced ? 'order-gate' : 'order-gate.observe', refId: orderRowId, underlying, direction, at, refPrice: underlyingPrice })` (skipped with a warning when underlying or price is unknown).
  - `place()` order: claim → desk guard (unchanged; for source `plan` an absent guard is passed as `null`) → `OrderGateService.check` → owner session (kill switch + `LIVE_TRADING_ENABLED` unchanged). An enforced block = `updateOrder FAILED 'BLOCKED: ORDER_GATE <limit>: <detail>'`, returns `{ kind: 'BLOCKED' }`.
  - `claimOrder` stores `planId`, `planIntent`, `source 'plan'`.
  - `handOff`: intent `ADD` → no `writeThesis`, no `recordSlVerdict` (the plan's SL is not overwritten); always (after the existing work) `PLAN_HANDOFF?.onEntryFill({...})` inside try/catch — a throw is logged, never fails the fill.

- [ ] **Step 1: Write the failing tests:** `plan REENTRY with facts.reEntriesUsed 4 → BLOCKED 'ORDER_GATE REENTRY_PER_PLAN', placeOrderClassified not called, one gate_block row source 'order-gate'`; `source plan with no DESK_GUARD provider → BLOCKED DESK_GUARD_UNAVAILABLE`; `source signal at minutesToClose 20, ORDER_GATE unset → order sent, one 'order-gate.observe' row`; `ORDER_GATE=enforce, source manager, LUPIN NFO at 15:12 → BLOCKED FNO_STOCK_CUTOFF`; `intent ADD fill → writeThesis and recordSlVerdict not called; onEntryFill called with intent 'ADD'`; `intent absent fill → thesis + SL verdict as before, then onEntryFill with intent 'ENTRY'`; `onEntryFill throws → handOff still returns 'thesis set; SL trigger proposed …'`; `claimOrder receives planId 'p1' and planIntent 'REENTRY'`; every existing executor test unchanged.
- [ ] **Step 2: Run** `npx jest src/modules/signal-trader/services/order-gate src/modules/signal-trader/services/signal-executor src/modules/desk-manager/services/desk-guard --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `feat(signal-trader): every order passes one hard-limit gate in place(); plan hand-off hook; ADD keeps the plan's SL`.

### Task 12 (Wave 3): plan-agent LLM service (job `trade.plan`)

**Files:**
- Create: `apps/api/src/modules/trade-plans/services/plan-agent-llm.service.ts`
- Test: `apps/api/src/modules/trade-plans/services/plan-agent-llm.service.spec.ts`

**Interfaces:**
- Consumes: `parsePlanReply`, `planAgentSystemPrompt`, `PLAN_PROMPT_VERSION` (Task 8); the same transport stack as `EntryJudgeService.ask` (`trade-sentinel/services/entry-judge.service.ts:150-190`: `directRecordedTransport`, `judgeTransportFrom(SENTINEL_JUDGE)`, `runInSharedSlot(... { job: PLAN_LOOK_JOB })`, `withAiCallContext`).
- Produces: `PlanAgentLlmService.decide(packet: Record<string, unknown>, userId: string): Promise<{ ok: true; reply: PlanReply; latencyMs: number } | { ok: false; reason: string; latencyMs: number }>` — never throws; model `TRADE_PLAN_MODEL || SENTINEL_MODEL_TRIGGERED`; timeout 120 s, slot wait 60 s; optional injected transport token `'PLAN_AGENT_TRANSPORT'` for tests.

- [ ] **Step 1: Write the failing tests** (injected transport): `valid JSON reply → ok with the decision`; `transport throws → ok false, reason contains the message`; `reply with two decisions → ok false 'malformed'`; `request.system text contains 'trade-plan/1'`; `runInSharedSlot called with job 'trade.plan'`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/services/plan-agent-llm --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): plan-agent model call on the trading agent (job trade.plan)`.

### Task 13 (Wave 3): plan transitions and the version-locked plan store

**Files:**
- Create: `apps/api/src/modules/trade-plans/domain/plan-transitions.ts`, `apps/api/src/modules/trade-plans/services/plan-store.service.ts`
- Test: `apps/api/src/modules/trade-plans/domain/plan-transitions.spec.ts`, `apps/api/src/modules/trade-plans/services/plan-store.service.spec.ts`

**Interfaces:**
- Consumes: `TradePlanRepository` (Task 3); `validatePlanDecision` (Task 8); `trailStop` (Task 5).
- Produces:
  - `PlanEffect = { kind: 'ARM_SL'; underlying: number } | { kind: 'EXIT' } | { kind: 'BOOK'; lots: number|'ALL' } | { kind: 'REENTER' } | { kind: 'ADD' } | { kind: 'NONE' }`.
  - `applyDecision(plan: TradePlanRow, d: PlanDecision, ctx: { actor: PlanActor; now: Date; cfg: TradePlansConfig; cancelWait: string|null }): { patch: PlanPatch; events: NewPlanEvent[]; effects: PlanEffect[] }` — pure. Transitions: WATCHING + RE_ENTER → ENTRY_PENDING (+REENTER); IN_TRADE + EXIT → WATCHING if `reEntriesUsed < reentry.max` and before `expiresAt`, else DONE (+EXIT); IN_TRADE + BOOK ALL → same as EXIT; MOVE_SL → currentSl + SL_MOVED (+ARM_SL); MOVE_TARGET → TARGET_MOVED; WAIT_FOR → body.waitFor (+WAIT_FOR, and WAIT_CANCELLED with the reason when one is replaced); STAND_ASIDE → STOOD_ASIDE (+STAND_ASIDE); HOLD → no patch but `lastLookAt`.
  - `applyOwnerEvent(plan, e: { kind: 'OWNER_ADD'|'OWNER_REDUCE'; qtyDelta: number } | { kind: 'OWNER_EXIT'|'APP_EXIT'; price: number }, now)` → same shape (OWNER_EXIT → WATCHING with re-entry, actor owner).
  - `PlanStore` (`@Injectable`): `create(p: NewPlan, actor: PlanActor, createdBy: string): Promise<TradePlanRow>` (PLAN_SET); `apply(planId, reply: PlanReply, ctx: { actor; now; barTs; revalidate?: (plan) => string[] }): Promise<{ ok: true; plan: TradePlanRow; effects: PlanEffect[] } | { ok: false; reason: 'NOT_FOUND'|'TERMINAL'|'VERSION_CONFLICT'|'INVALID'; problems?: string[] }>` — on a version conflict re-reads once, re-runs `revalidate` on the new version, retries; a second conflict → `VERSION_CONFLICT`; `instruct(planId, payload, now)` (INSTRUCTION, actor supreme) and `report(planId, text, actor, now)` (REPORT) both emit `PLAN_NUDGE_EVENT` and, for REPORT, `DESK_WAKE_EVENT` `{ reason: 'plan_report' }` via an optional `EventEmitter2`.

- [ ] **Step 1: Write the failing tests:** transitions table (one test per row above); `EXIT with reEntriesUsed 4 → DONE`; `EXIT after expiresAt → DONE`; `OWNER_EXIT → WATCHING, event actor 'owner'`; store: `concurrent INSTRUCTION refine and agent MOVE_SL on version 3 → both land, final version 5, no event lost`; `revalidate on the new version returns problems → INVALID, plan unchanged`; `apply on a DONE plan → TERMINAL`; `report emits 'desk.wake' with reason 'plan_report' and 'trade-plan.nudge'`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/domain/plan-transitions src/modules/trade-plans/services/plan-store --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): plan state machine and version-locked store (single source of truth §6.2)`.

### Task 14 (Wave 3): Supreme packet — plans, reports, WATCH memory, ops incidents slot

**Files:**
- Modify: `apps/api/src/modules/desk-manager/services/desk-state.service.ts` (`build` :174, `memory` :510, `health` :487), `apps/api/src/modules/desk-manager/repositories/desk-state.repository.ts` (`decisionsToday` :488), `apps/api/src/modules/desk-manager/domain/packet-blocks.ts`
- Test: `apps/api/src/modules/desk-manager/services/desk-state.service.spec.ts`, `apps/api/src/modules/desk-manager/repositories/desk-state.repository.spec.ts`

**Interfaces:**
- Consumes: `PLAN_DESK` / `PlanDeskPort` (Task 2), `DESK_OPS` / `DeskOpsPort`, `MemoryView`, `HealthView` (Task 10).
- Produces: `plans` block (`timedBlock`, source `'trade_plans+trade_plan_events'`) only when `PLAN_DESK` is injected and `enabled()`; `decisionsToday` returns every non-`NO_ACTION` decision first, then the newest `NO_ACTION`s, total ≤ `MEMORY_DECISIONS_CAP` (30), with `note` (WATCH payload.note) and `reason` (payload.reason, cut to `TEXT_CAP`); `watchesToday(userId, now)` (all WATCH decisions today, ≤ `WATCH_MEMORY_CAP = 20`); `health.incidents` from `DESK_OPS` when injected and enabled (a throw → `failedBlocks` gains `'ops'`, no `incidents` key).

- [ ] **Step 1: Write the failing tests:** `no PLAN_DESK → the built packet has no 'plans' key (deep-equal to today's packet fixture)`; `PLAN_DESK enabled → plans block present with 2 views and 1 report`; `180 NO_ACTION + 3 WATCH rows today → memory.today keeps the 3 WATCH rows with note and reason; memory.watches has 3`; `DESK_OPS returns 1 TRADING incident → health.incidents length 1`; `DESK_OPS throws → health present, no incidents, failedBlocks includes 'ops'`.
- [ ] **Step 2: Run** `npx jest src/modules/desk-manager/services/desk-state src/modules/desk-manager/repositories/desk-state --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `feat(desk-manager): Supreme packet carries plans, agent reports, WATCH notes with reasons, ops incidents`.

### Task 15 (Wave 3): Supreme acts — DISPATCH_PLAN, one decider, report wake

**Files:**
- Modify: `apps/api/src/modules/desk-manager/services/desk-actions.service.ts` (`execute` :222), `apps/api/src/modules/desk-manager/services/manager-runner.service.ts` (`ORDER` :32, prompt flag), `apps/api/src/modules/desk-manager/services/desk-wake.listener.ts` (`REASONS` :13)
- Test: `desk-actions.service.spec.ts`, `manager-runner.service.spec.ts` (same folder)

**Interfaces:**
- Consumes: `PLAN_DESK` (Task 2), the DISPATCH_PLAN decision (Task 10).
- Produces: `execute` case `'DISPATCH_PLAN'` → mode off → refused; port absent/disabled → `REFUSED 'plans not wired'`; else `PlanDeskPort.dispatch(d, { userId: cfg.ownerUserId, runId, decisionId, now })` mapped to `ActionResult` with `ref = planId`. `EXIT`/`BOOK`/`TIGHTEN` on a tracker where `ownsTracker` is true → `REFUSED 'PLAN_OWNS: plan <id> owns this trade'` (hard-loss backstop and kill switch are not desk actions and stay above everyone). `ORDER.DISPATCH_PLAN = 2`. Runner passes `plans: !!planDesk?.enabled()` to `managerSystemPrompt`. `REASONS` gains `'plan_report'`.

- [ ] **Step 1: Write the failing tests:** `DISPATCH_PLAN with an enabled port → dispatch called with the owner id; result DONE, ref 'plan-1'`; `port absent → REFUSED 'plans not wired'`; `TIGHTEN on a tracker owned by a plan → REFUSED PLAN_OWNS and exits.tighten not called`; `TIGHTEN when ownsTracker false → unchanged path`; `ORDER puts EXIT before DISPATCH_PLAN before WATCH`; `a 'plan_report' wake event wakes the runner`.
- [ ] **Step 2: Run** `npx jest src/modules/desk-manager/services/desk-actions src/modules/desk-manager/services/manager-runner --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `feat(desk-manager): DISPATCH_PLAN, legacy EXIT/TIGHTEN read-only on plan-owned trades, plan_report wake`.

### Task 16 (Wave 3): legacy writers stand down; the entry judge leaves re-entry

**Files:**
- Modify: `apps/api/src/modules/reentry-watch/reentry-watch.service.ts` (`watch` :257, judge call :320), `apps/api/src/modules/desk-manager/services/target-watch.service.ts` (`pass` :106)
- Test: `apps/api/src/modules/reentry-watch/reentry-watch.service.spec.ts`, `apps/api/src/modules/desk-manager/services/target-watch.service.spec.ts`

**Interfaces:**
- Consumes: `PLAN_OWNERSHIP` / `PlanOwnershipPort` (Task 2) — `ownsReentry` is true when `TRADE_PLAN_REENTRY ≠ off` and a non-terminal plan covers the exit's tracker or underlying; `ownsTracker` is true only when `TRADE_PLANS=on`.
- Produces: in `watch()`, before the judge: `ownsReentry` true → result `SKIP` with reason `PLAN_OWNS_REENTRY`, recorded as today, judge NOT called, no paper/live; the port throws → `SKIP PLAN_OWNERSHIP_UNKNOWN` (no entry; never two deciders). Port absent → unchanged. `TargetWatchService.pass` skips positions where `ownsTracker` is true. The entry engine and signal trader keep the judge (§9a.6) — no change there.

- [ ] **Step 1: Write the failing tests:** `ownsReentry true → judge.judge not called, decision SKIP PLAN_OWNS_REENTRY, openPaper and signalLive not called`; `port throws → SKIP PLAN_OWNERSHIP_UNKNOWN`; `port absent → existing SIGNAL path calls the judge as before`; target-watch `owned position → no TARGET_LOCK alarm`; `not owned → unchanged`.
- [ ] **Step 2: Run** `npx jest src/modules/reentry-watch/reentry-watch.service.spec.ts src/modules/desk-manager/services/target-watch --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS (including `reentry-watch.service.live.spec.ts`); tsc clean.
- [ ] **Step 5: Commit** `feat(reentry-watch): plans own re-entry — no judge veto on plan re-entries; target-watch stands down on plan-owned trades`.

### Task 17 (Wave 3): actuator and owner-order reader

**Files:**
- Create: `apps/api/src/modules/trade-plans/services/plan-actuator.service.ts`, `apps/api/src/modules/trade-plans/adapters/owner-orders.adapter.ts`
- Test: `apps/api/src/modules/trade-plans/services/plan-actuator.service.spec.ts`, `apps/api/src/modules/trade-plans/adapters/owner-orders.adapter.spec.ts`

**Interfaces:**
- Consumes: `PlanEffect` (Task 13); `TradePlanRepository` (Task 3); `TRADE_ALARMS` / `TradeAlarmsPort.raise` (`exit-authority/exit-authority.tokens.ts:55`); `SIGNAL_QUOTES` (`QuotesLike.ltp(userId, token, exchange)`); `estimateCharges`, `segmentFor` (`trade-sentinel/charges.ts`); `OwnerBrokerSessionProvider.withOwnerSession` + `answeredPositions` + `hasOpenOrderFor` (`sentinel-executor/domain/exit-order.ts:242`).
- Produces:
  - `OwnerOrdersAdapter implements OwnerOrdersPort` — `restingOn` returns `null` when the book is unreadable.
  - `PlanActuator.act(plan: TradePlanRow, effect: PlanEffect, ctx: { now: Date; reason: string; decisionId: string }): Promise<{ status: 'RECORDED'|'DONE'|'REFUSED'|'FAILED'; detail: string }>`:
    - `cfg.mode !== 'on'` or `plan.mode === 'shadow'` → `RECORDED` (no broker, no verdict, no alarm).
    - live: `ARM_SL` → owner resting order (true/null) → `REFUSED OWNER_RESTING_ORDER`; else one `sentinel_verdicts` row (verdict HOLD, `promptVersion 'trade-plan-v1'`, `triggeredBy ['PLAN_SL']`, `exitTrigger { instrument: 'UNDERLYING', op: LONG ? 'BELOW' : 'ABOVE', price }`) — the existing trigger watch arms it; `EXIT` / `BOOK 'ALL'` → `TradeAlarmsPort.raise({ rule: 'SUPREME_EXIT', urgency: 'normal', reason: 'PLAN <id>: <reason>', wouldHave: 'PLAN EXIT' })`; `BOOK n < lotsOpen` → `REFUSED PARTIAL_BOOK_LIVE_UNSUPPORTED`.
    - paper legs (`plan.mode === 'paper'`): `EXIT`/`BOOK` close open PAPER legs (all, or `n` lots oldest first) at the contract LTP; `pnl = (exit − entry) × qty` (BUY), `charges = estimateCharges(...)`.

- [ ] **Step 1: Write the failing tests:** `TRADE_PLANS=shadow MOVE_SL → RECORDED, no prisma write, no alarm`; `on + live LONG ARM_SL 25,850 → one sentinelVerdict with exitTrigger {UNDERLYING, BELOW, 25850}`; `owner resting order → REFUSED OWNER_RESTING_ORDER`; `restingOn null → REFUSED OWNER_RESTING_ORDER`; `EXIT → raise called once with rule SUPREME_EXIT`; `BOOK 1 of 2 live → REFUSED PARTIAL_BOOK_LIVE_UNSUPPORTED`; `paper EXIT closes the 1 open PAPER leg at LTP 132 (entry 120, qty 75) → pnl 900, charges > 0`; adapter: `order book with an open SL order on the token → true; unanswered book → null`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/services/plan-actuator src/modules/trade-plans/adapters --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): actuator — shadow records, live moves SL via exit triggers and exits via the exit authority`.

### Task 18 (Wave 3): November replay of the plan rules (read-only)

**Files:**
- Create: `apps/api/src/modules/trade-plans/replay/plan-replay.ts`, `apps/api/scripts/plan-replay.ts`
- Test: `apps/api/src/modules/trade-plans/replay/plan-replay.spec.ts`

**Interfaces:**
- Consumes: `detectRange`, `rangeLevels`, `rangeBreak`, `trailStop`, `swings`, `n15Of` (Task 5); `evaluateWait` (Task 4); `estimateCharges`.
- Produces: `replayDay(i: { underlying: string; bars: Bar15[]; contractBars?: Bar15[]; lotQty: number; riskRupees: number; maxReentries: number }): ReplayTrade[]` (`{ setup, direction, entryTs, entry, exitTs, exit, reason, pnlUnderlyingN15, pnlRupees, charges }`) running the code-only rules: RANGE (buy near support / sell near resistance, SL outside, target the far edge, re-enter on the next touch up to `maxReentries`, range break ends range trades and opens the trend watch) and TREND_PULLBACK (enter when a pullback closes back beyond the broken level, trail under each new 15m swing). The script reads a CSV exported by a read-only SELECT of November 15m bars (NIFTY, BANKNIFTY, SENSEX, CRUDEOIL, GOLD, LUPIN, MAZDOCK) and writes `docs/reviews/2026-12-0X-plan-replay.md` (per setup: trades, win rate, net ₹ after charges, vs the legacy re-entry watch's paper record).

- [ ] **Step 1: Write the failing tests:** `synthetic LUPIN 40–44 range day → ≥ 3 RANGE round trips, each SL outside the range`; `NIFTY 25,750 → 26,150 trend day → no RANGE trade after the break and ≥ 1 TREND_PULLBACK entry`; `1-minute bars → throws NOT_15M`; `re-entries stop at maxReentries`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/replay --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement**; then run the script on the exported CSV (prod SELECT only) and write the review doc.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): read-only November replay of range and trend-pullback rules` (+ the review doc in a separate `docs(review)` commit).

### Task 19 (Wave 4): a plan for every open tracker; owner always wins

**Files:**
- Create: `apps/api/src/modules/trade-plans/services/plan-handoff.service.ts`, `apps/api/src/modules/trade-plans/services/plan-adoption.service.ts`
- Test: `apps/api/src/modules/trade-plans/services/plan-handoff.service.spec.ts`, `apps/api/src/modules/trade-plans/services/plan-adoption.service.spec.ts`

**Interfaces:**
- Consumes: `defaultPlanFromFill`, `defaultPlanFromTracker`, `ownerChange` (Task 6); `PlanStore`, `applyOwnerEvent` (Task 13); `TradePlanRepository`; `TradeTrackerService.onOpenSetChanged` (`trade-tracker/services/trade-tracker.service.ts:780`); `sentinel_theses` / `trade_briefs` reads; `isExchangeOpen` (`market-sessions.ts:112`).
- Produces:
  - `PlanHandoffService implements PlanHandOffPort` — `onEntryFill`: `cfg.mode === 'off'` → nothing; `planId` null + intent ENTRY → `createForTracker(defaultPlanFromFill(...))` + `LIVE ENTRY` leg; `planId` set + intent REENTRY → `REENTRY` leg, status IN_TRADE, `reEntriesUsed + 1`, tracker bound; intent ADD → `ADD` leg, `lotsOpen + lots`.
  - `PlanAdoptionService.sweep(userId: string, now: Date): Promise<{ created: number; ownerEvents: number }>` — runs on every `onOpenSetChanged` and every 60 s while a venue is open: each OPEN POSITION tracker without a non-terminal plan → `defaultPlanFromTracker` (with an `OWNER` ENTRY leg when no app order is linked); each planned tracker → `ownerChange` vs the plan's legs and in-flight `signal_orders` → `applyOwnerEvent` (OWNER legs; OWNER_EXIT → WATCHING for re-entry, nudge a look). Default plans ignore `maxLivePlans` (every trade has an owner).

- [ ] **Step 1: Write the failing tests:** `signal fill, no planId → one IN_TRADE DEFAULT plan + LIVE ENTRY leg`; `fill with planId and intent REENTRY → REENTRY leg on that plan, reEntriesUsed 1 → 2, status IN_TRADE`; `TRADE_PLANS off → nothing written`; `owner's manual tracker appears → DEFAULT_THESIS plan with an OWNER ENTRY leg`; `second sweep → no duplicate (createForTracker created false)`; `owner adds 75 qty → OWNER ADD leg, lotsOpen 2`; `owner closes the position → plan WATCHING, STATUS event actor 'owner', nudge emitted`; `9 open trackers with maxLivePlans 8 → 9 plans`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/services/plan-handoff src/modules/trade-plans/services/plan-adoption --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): every open tracker gets a plan (hand-off + adoption); owner fills and exits are adopted`.

### Task 20 (Wave 4): the Supreme's plan provider — block, dispatch, ownership

**Files:**
- Create: `apps/api/src/modules/trade-plans/services/plan-desk.provider.ts`
- Test: `apps/api/src/modules/trade-plans/services/plan-desk.provider.spec.ts`

**Interfaces:**
- Consumes: `PlanStore` (Task 13), `TradePlanRepository`, `describeWait` (Task 4), `parseWaitCondition`.
- Produces: `PlanDeskProvider implements PlanDeskPort, PlanOwnershipPort`:
  - `enabled()` = `cfg.mode !== 'off'`.
  - `block(userId, now)` → IN_TRADE first, then WATCHING / ENTRY_PENDING / STOOD_ASIDE, ≤ `maxLivePlans` non-tracker plans; reports = REPORT events of the last 3 h, newest 20, text cut to 300.
  - `dispatch(d, ctx)`: `planId` or `trackerId` → refine via `PlanStore.apply` as actor `supreme` with an INSTRUCTION event (SL changes still pass never-loosen); else create a WATCHING plan (`source 'SUPREME'`, `setup`, `waitFor` from `d.waitFor` with `then 'RE_ENTER'`, `reentry.max = d.maxReentries`, `validUntil = now + validMin`, mode by flags); refused `PLAN_CAP` when the user's non-tracker non-terminal plans ≥ `maxLivePlans`.
  - `ownsTracker(trackerId)` = `cfg.mode === 'on'` and a non-terminal plan holds it; `ownsReentry(x)` = `cfg.reentry !== 'off'` and a non-terminal plan on the tracker or underlying.

- [ ] **Step 1: Write the failing tests:** `dispatch LUPIN RANGE LONG → WATCHING plan with waitFor CLOSE_IN_ZONE, PLAN_SET + INSTRUCTION events, returns planId`; `dispatch with planId lowering a LONG SL → REFUSED (never loosen)`; `9th WATCHING dispatch → REFUSED PLAN_CAP`; `block lists IN_TRADE first and shows the WAIT_FOR text`; `ownsTracker false under shadow, true under on`; `ownsReentry true under TRADE_PLAN_REENTRY=paper for the underlying`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/services/plan-desk --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): Supreme plan provider — packet block, DISPATCH_PLAN, single-decider ownership`.

### Task 21 (Wave 4): one plan look

**Files:**
- Create: `apps/api/src/modules/trade-plans/services/plan-look.service.ts`, `apps/api/src/modules/trade-plans/domain/plan-packet.ts`
- Test: `apps/api/src/modules/trade-plans/services/plan-look.service.spec.ts`, `apps/api/src/modules/trade-plans/domain/plan-packet.spec.ts`

**Interfaces:**
- Consumes: `PlanAgentLlmService.decide` (Task 12), `validatePlanDecision` (Task 8), `PlanStore.apply/report` (Task 13), `PlanActuator.act` (Task 17), `PLAN_REENTRY`, `PLAN_ADD` (optional), `OWNER_ORDERS`, `TradePlanRepository.closed15mBars/heartbeat/recordDecision` (Task 3), `n15Of` (Task 5), `ContextPacketService.marketRead` (`trade-sentinel/services/context-packet.service.ts:1156`), latest `sentinel_verdicts` + open `trade_alarms` for the tracker (legacy snapshot), M0 `GateBlockRepository.record`, `sendOpsAlert`, `INDEX_UNDERLYINGS`, `TradePlanRepository.nearestFuture` (Task 3), `SETUP_WATCH_MARKET` as `DeskMarket` (`desk-manager/services/desk-actions.ports.ts:19`: `underlyingRef`, `ltps`, `minutesToClose`).
- Produces:
  - `buildPlanPacket(i: { plan: TradePlanRow; events: unknown[]; legs: unknown[]; bars: Bar15[]; n15: number|null; underlyingNow: number; read: { indicators: unknown; oiRead: unknown; news: unknown; events: unknown }; legacy: unknown; ownerRestingOrder: boolean|null; minutesToClose: number|null; nowIst: string }): Record<string, unknown>` — keeps only timeframes ≥ 15m from `read.indicators.timeframes` (drops `1m`, `3m`, `5m` keys whatever M0 left), last 40 closed 15m bars, the plan body with `waitFor` described in words, last 12 events, `barTs` = last closed bar.
  - `PlanLookService.look(planId: string, why: LookReason, now: Date): Promise<{ status: 'APPLIED'|'INVALID'|'NO_LOOK'|'SKIPPED'; decisionId?: string; detail: string }>` — a null `body.underlyingRef` is resolved with `DeskMarket.underlyingRef` and stored first; index underlyings after 15:15 IST read the near-future price (M0 ruling); one decision row per look (`mode` = plan.mode, `legacy` = snapshot, `applied`, `apply_note` with problems); valid → `PlanStore.apply` → effects: ARM_SL/EXIT/BOOK → actuator; REENTER → `PLAN_REENTRY.reenter(... 'AGENT')`; ADD → `PLAN_ADD?.add` or recorded `ADD_PATH_OFF`; WAIT_FOR / STAND_ASIDE → `GateBlockRepository.record({ source: 'plan.wait' | 'plan.stand_aside', refId: decisionId, underlying, direction, at, refPrice: underlyingNow })`; non-empty `report` → `PlanStore.report`; heartbeat `agent_instances('trade-plan', planId)`; in `shadow`/paper plans one owner Telegram per decision per bar via `sendOpsAlert('plan:<planId>:<barTs>', ...)` (action, levels, profit:risk) so the owner can take it by hand. LLM failure → decision row `action 'NO_LOOK'`, heartbeat with `last_error`.

- [ ] **Step 1: Write the failing tests:** packet: `indicators with 3m/5m/15m/1h → packet has 15m and 1h only`; `NIFTY at 15:20 IST uses the near-future price as underlyingNow`; look: `shadow MOVE_SL → decision applied, plan SL moved in the plan, actuator called (RECORDED), one Telegram`; `GOALPOST without cancelWait → decision applied false with 'GOALPOST_WITHOUT_REASON', plan version unchanged, no Telegram`; `WAIT_FOR → one gate_block row source 'plan.wait'`; `RE_ENTER → PLAN_REENTRY.reenter called with cause 'AGENT'`; `ADD with no PLAN_ADD → recorded ADD_PATH_OFF`; `LLM failure → NO_LOOK row and heartbeat last_error set`; `second look on the same bar → no second Telegram`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/services/plan-look src/modules/trade-plans/domain/plan-packet --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): plan look — 15m packet, validated decision, version-locked write, graded rows, owner suggestion`.

### Task 22 (Wave 4): re-entry executor (paper ledger, live through the gate)

**Files:**
- Create: `apps/api/src/modules/trade-plans/services/plan-reentry.service.ts`
- Test: `apps/api/src/modules/trade-plans/services/plan-reentry.service.spec.ts`

**Interfaces:**
- Consumes: `SignalExecutorService.place` with the Task 11 `PlaceInput`; `PlanStore`, `TradePlanRepository`; `SIGNAL_QUOTES`; `pickContractSpec` (`desk-manager/domain/premium-risk.ts:88`), `estimatePremiumLoss` (:28), `defaultDelta`; `marketableLimit` (`signal-trader/domain/gate.ts:123`); `engineContract` (`entry-engine/domain/engine-contract.ts:168`); `SETUP_WATCH_MARKET` as `DeskMarket` (`master()`, `underlyingRef`, `ltps`) — the same reads `DeskActionsService.act` uses (`desk-actions.service.ts:451-468`).
- Produces: `PlanReentryService implements PlanReentryPort` — `reenter(planId, now, cause)`:
  - `cfg.reentry === 'off'` → `REFUSED REENTRY_OFF`.
  - contract = `plan.body.contract` if still listed and unexpired, else ATM via `pickContractSpec` (stock options included — no underlying universe).
  - 1-lot risk = `estimatePremiumLoss` from underlying entry to `plan.currentSl` (underlying); null SL → `STAND_ASIDE NO_SL`; risk > `cfg.riskRupees` → plan `STAND_ASIDE RISK_OVER_CAP` (no lot shrink, §9a.5).
  - paper (`cfg.reentry === 'paper'` or `cfg.mode !== 'on'`) → PAPER `REENTRY` leg at LTP, `reEntriesUsed + 1`, status IN_TRADE (the gate's plan limits are evaluated with `evaluateOrderGate` before the paper leg, so paper obeys the same limits).
  - live (`cfg.reentry === 'on'` and `cfg.mode === 'on'`) → `place({ source: 'plan', intent: 'REENTRY', planId, decisionId: 'plan-reentry:<planId>:<barTs>', underlying, underlyingPrice, plan: EntryPlan (LIMIT, 1 lot) })` → ENTRY_PENDING; `BLOCKED` → back to WATCHING with a STATUS event carrying the limit; fill binds through Task 19.

- [ ] **Step 1: Write the failing tests:** `reentry off → REFUSED, no leg`; `paper → PAPER REENTRY leg at LTP 118, reEntriesUsed 0 → 1, status IN_TRADE`; `paper with reentriesToday 6 → no leg, STATUS REENTRY_PER_DAY`; `live: 1-lot risk 2,400 > 2,000 → STAND_ASIDE RISK_OVER_CAP, place not called`; `live: place called with source 'plan', intent 'REENTRY', decisionId 'plan-reentry:p1:<barTs>'`; `same bar twice → place returns DUPLICATE, no second leg`; `LUPIN stock option accepted`; `gate BLOCKED → WATCHING with the limit in the event`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/services/plan-reentry --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): plan re-entries — paper ledger first, live only through the order gate`.

### Task 23 (Wave 5): scheduler — 15m closes, WAIT_FOR by code, paper settlement

**Files:**
- Create: `apps/api/src/modules/trade-plans/services/plan-scheduler.service.ts`, `apps/api/src/modules/trade-plans/domain/look-due.ts`
- Test: `apps/api/src/modules/trade-plans/services/plan-scheduler.service.spec.ts`, `apps/api/src/modules/trade-plans/domain/look-due.spec.ts`

**Interfaces:**
- Consumes: `evaluateWait`, `isNear` (Task 4); `detectRange`, `rangeBreak`, `n15Of` (Task 5); `PlanStore` (Task 13); `PlanLookService.look` (Task 21); `PLAN_REENTRY`, `PLAN_ADD`, `PlanActuator` (Tasks 22, 17); `TradePlanRepository`; `isExchangeOpen`.
- Produces:
  - `PLAN_BAR_CRON = '20 0,15,30,45 * * * *'` (IST, 20 s after each 15m close).
  - `lookDue(plan: TradePlanRow, lastBar: Bar15, n15: number|null): LookReason|null` — IN_TRADE → `BAR_CLOSE`; WATCHING → `WAIT_NEAR` when `isNear(waitFor)`, `LEVEL_TOUCH` when the bar closed within 0.25 N15 of the entry zone or a range edge, else null; STOOD_ASIDE / ENTRY_PENDING → null.
  - `PlanSchedulerService.pass(now: Date): Promise<{ evaluated: number; looks: number; acted: number }>` — `cfg.mode === 'off'` → zeros. Per non-terminal plan with its venue open: (1) WAIT_FOR / standAside.until met on the last closed bar → one `WAIT_MET` event (idempotent per `waitFor.id`) and act on `then` with no look (RE_ENTER → `reenter('WAIT_MET')`, EXIT → actuator, ADD → `PLAN_ADD` if present, LOOK → look); stand-aside met → WATCHING + look; (2) `expiresAt` passed and not IN_TRADE → DONE; (3) RANGE plan + `rangeBreak` → WATCHING range plan DONE and a TREND_PULLBACK WATCHING plan in the break's direction created (IN_TRADE range plans get a look); (4) PAPER legs: the bar crossed `currentSl` → close at the contract's 15m close; (5) `lookDue` looks, at most `maxLivePlans` per user per pass, IN_TRADE first; (6) every evaluated plan gets `lastLookAt = now`, `nextLookAt` = next close; heartbeat `agent_instances('plan-scheduler', 'main')`. `@OnEvent(PLAN_NUDGE_EVENT)` → look debounced 20 s per plan.

- [ ] **Step 1: Write the failing tests:** `RETEST_HOLD met with then RE_ENTER → reenter called once with 'WAIT_MET', look not called`; `same pass repeated → no second reenter`; `WATCHING plan 3 N15 from every level → no look`; `IN_TRADE → exactly one look per pass`; `STOOD_ASIDE until met → WATCHING and one look`; `RANGE WATCHING plan, close 0.3 N15 above high → plan DONE and one TREND_PULLBACK LONG WATCHING plan`; `PAPER leg LONG, bar low below SL → leg closed at the contract bar close`; `TRADE_PLANS off → pass returns zeros and reads nothing`; `20 due plans, maxLivePlans 8 → 8 looks, IN_TRADE first`; `MCX plan evaluated at 22:00 IST, NSE plan skipped`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/services/plan-scheduler src/modules/trade-plans/domain/look-due --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): 15m scheduler — code acts on met WAIT_FORs, looks only when due, paper legs settled`.

### Task 24 (Wave 5): restart recovery and the silent-agent alarm

**Files:**
- Create: `apps/api/src/modules/trade-plans/services/plan-recovery.service.ts`
- Test: `apps/api/src/modules/trade-plans/services/plan-recovery.service.spec.ts`

**Interfaces:**
- Consumes: `TradePlanRepository`, `PlanStore`, `applyOwnerEvent`, `evaluateWait`, `sendOpsAlert`, `isExchangeOpen`.
- Produces: `PlanRecoveryService.recover(now: Date): Promise<{ rearmed: number; reconciled: number; stale: number }>` (on `onApplicationBootstrap`, `cfg.mode !== 'off'`): every non-terminal plan → `agent_instances` RUNNING; IN_TRADE with its tracker CLOSED → APP_EXIT/OWNER_EXIT per linked orders; ENTRY_PENDING whose `signal_orders` row is terminal without a fill → WATCHING; a WAIT_FOR met on a bar older than the last closed bar → `WAIT_MET_STALE` event + look (`RECOVERY`), never an order; `nextLookAt` = next close. `silentCheck(now: Date): Promise<number>` every 5 min: plan in an open venue with `lastLookAt` older than 2 × 15 min → `sendOpsAlert('plan-silent:<planId>', ...)` (the helper's 30 min cooldown), agent_instance FAILED, STATUS event; scheduler heartbeat older than 35 min while a venue is open → `sendOpsAlert('plan-scheduler-silent', ...)`.

- [ ] **Step 1: Write the failing tests:** `deploy recovery re-arms a WATCHING plan: nextLookAt = next 15m close`; `wait met at 13:00 while down, last closed bar 13:30 → WAIT_MET_STALE + look, reenter not called`; `IN_TRADE plan whose tracker closed during downtime with no app exit → WATCHING (owner exit)`; `ENTRY_PENDING with a REJECTED order → WATCHING`; `plan last look 31 min ago in NSE hours → one alert; 20 min → none; after venue close → none`; `scheduler heartbeat 36 min old during MCX hours → 'plan-scheduler-silent' alert`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/services/plan-recovery --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): boot recovery from the DB and the silent-agent alarm (§6.8)`.

### Task 25 (Wave 5): nightly grading of every plan decision, shadow vs legacy, promotion readiness

**Files:**
- Create: `apps/api/src/modules/trade-plans/domain/plan-grade.ts`, `apps/api/src/modules/trade-plans/services/plan-grade.cron.ts`
- Test: `apps/api/src/modules/trade-plans/domain/plan-grade.spec.ts`, `apps/api/src/modules/trade-plans/services/plan-grade.cron.spec.ts`

**Interfaces:**
- Consumes: `TradePlanRepository.decisionsOn/setGrade/closed15mBars`, `trade_trackers` exits, `gate_block_grades` (M0, already graded at 23:58 IST), `estimateCharges`, `sendOpsAlert`.
- Produces:
  - `PLAN_GRADE_CRON = '10 0 * * 2-6'` (IST, after M0's grader).
  - `gradeInTrade(d, i: { contractBars: Bar15[]; underlyingBars: Bar15[]; legacy: { exitAt: Date|null; exitPrice: number|null; pnl: number|null }; qty; charges }): { planPnl: number; legacyPnl: number|null; deltaVsLegacy: number|null }` — the plan's decision (HOLD / MOVE_SL / MOVE_TARGET / EXIT / BOOK) simulated on 15m bars to the plan's own exit or venue close, net of charges, against what the legacy path really did (§9a.3).
  - `gradeWait(row: { move60mN15: number|null; moveCloseN15: number|null })` → `{ move60mN15, moveCloseN15, verdict: 'SAVED'|'COST'|'FLAT' }` for WAIT_FOR / STAND_ASIDE / RE_ENTER (from the M0 row with the same `refId`; ungraded M0 row → left for the next night).
  - `promotionStatus(rows: Array<{ setup: SetupType; ymd: string; graded: boolean; netPnl: number; deltaVsLegacy: number|null }>, cfg): Array<{ setup; sessions; graded; netPnl; beatsLegacy: boolean; ready: boolean }>` — `ready` iff sessions ≥ `promoteSessions` (5) AND graded ≥ `promoteDecisions` (20) AND netPnl > 0 AND beatsLegacy. Never flips a flag; one owner Telegram summary per night.
  - `PlanGradeCron.gradeDay(ymd: string): Promise<{ graded: number; pending: number }>` — idempotent (skips rows with `graded_at`); every grade JSON carries `{ basis: '15m', netOfCharges: true }`.

- [ ] **Step 1: Write the failing tests:** `plan EXIT at 120 while legacy held to 160 (qty 75) → deltaVsLegacy ≈ −3,000 net of charges`; `plan MOVE_SL that stopped at 140 vs legacy giving back to 110 → positive delta`; `WAIT_FOR graded from the M0 row move_60m_n15 1.4 → 'COST'`; `M0 row not graded → pending, no grade written`; `promotion: 4 sessions/30 graded → not ready; 5/19 → not ready; 5/20, net 4,200, beats legacy → ready`; `gradeDay twice → second run grades 0`; `1-minute bars passed → throws NOT_15M`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/domain/plan-grade src/modules/trade-plans/services/plan-grade --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): nightly grade of every plan decision vs legacy; paper-to-live readiness (5 sessions / 20 graded)`.

### Task 26 (Wave 5): result alarms as ops contracts

**Files:**
- Create: `apps/api/src/modules/ops-manager/contracts/plans.ts`
- Modify: `apps/api/src/modules/ops-manager/contracts/index.ts` (`HEALTH_CONTRACTS`)
- Test: `apps/api/src/modules/ops-manager/contracts/plans.spec.ts`

**Interfaces:**
- Consumes: `HealthContract`, `green`, `red`, `withBootGrace` (`ops-manager/contracts/probe-kit.ts`, `domain/ops.types.ts:32`).
- Produces `PLAN_CONTRACTS: HealthContract[]`, severity TRADING, read-only SQL:
  - `trading.plan-silent` — red when a non-terminal plan in an open venue has `last_look_at` older than 30 min (`withBootGrace`).
  - `trading.plan-waits-met-no-entries` — red when an IST session has ≥ 3 `WAIT_MET` events with `then 'RE_ENTER'` and 0 REENTRY legs (paper or live): the "safe because it never trades" anti-goal.
  - `trading.order-gate-blocks-high` — red when > 5 `gate_block_grades` rows with source `'order-gate'` in a session.
  - `trading.plan-scheduler-heartbeat` — red when `agent_instances('plan-scheduler','main')` heartbeat is older than 35 min in an open venue (only when any plan is non-terminal).

- [ ] **Step 1: Write the failing tests** with fixture rows: each contract fires / does not fire; `no non-terminal plans → plan-scheduler-heartbeat green`; `HEALTH_CONTRACTS includes the 4 ids`.
- [ ] **Step 2: Run** `npx jest src/modules/ops-manager/contracts --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `feat(ops-manager): plan result alarms — silent plan, waits met without entries, heavy gate blocking, scheduler heartbeat`.

### Task 27 (Wave 6): module wiring and boot smoke

**Files:**
- Create: `apps/api/src/modules/trade-plans/plan-core.module.ts`, `apps/api/src/modules/trade-plans/trade-plans.module.ts`
- Modify: `apps/api/src/app.module.ts`, `apps/api/src/modules/signal-trader/signal-trader.module.ts`, `apps/api/src/modules/desk-manager/desk-manager.module.ts`, `apps/api/src/modules/reentry-watch/reentry-watch.module.ts`
- Test: `apps/api/src/modules/trade-plans/trade-plans.module.spec.ts`

**Interfaces:**
- Produces: `PlanCoreModule` (imports `PrismaModule`; provides `TRADE_PLANS_CONFIG` via `parseTradePlansConfig(process.env)`, `TradePlanRepository`, `PlanStore`, `PlanHandoffService`, `PlanDeskProvider`; binds `PLAN_GATE_READER → TradePlanRepository`, `PLAN_HANDOFF → PlanHandoffService`, `PLAN_DESK`/`PLAN_OWNERSHIP → PlanDeskProvider`; exports all; no feature-module imports) — imported by `SignalTraderModule` (+ provides `OrderGateService`), `DeskManagerModule` and `ReentryWatchModule`, so the order path never imports the agent. `TradePlansModule` imports `PlanCoreModule`, `SignalTraderModule`, `TradeSentinelModule`, `ExitAuthorityModule`, `GateGradesModule` (M0), `AiGatewayModule`, `AiSetupsModule` (for `SETUP_WATCH_MARKET`), `SentinelExecutorModule` (for `OwnerBrokerSessionProvider`); provides `OwnerOrdersAdapter` bound to `OWNER_ORDERS`; provides Tasks 12, 17, 19 (adoption), 21–25 services; binds `PLAN_REENTRY → PlanReentryService`. Registered in `app.module.ts` after `DeskManagerModule`.

- [ ] **Step 1: Write the failing test** (pattern of `trade-sentinel.module.spec.ts`, Prisma mocked): `TradePlansModule compiles`; `SignalExecutorService resolves with PLAN_GATE_READER and PLAN_HANDOFF injected`; `DeskActionsService resolves with PLAN_DESK`; `with TRADE_PLANS unset: PlanSchedulerService.pass returns zeros, PlanAdoptionService.sweep creates nothing, PlanRecoveryService.recover touches nothing, DeskStateService.build has no 'plans' key`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/trade-plans.module.spec.ts --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.** If Nest reports a circular import, use `forwardRef` only on the edge it names and record it in your report.
- [ ] **Step 4: Run** → PASS; then the regression set `npx jest src/modules/signal-trader src/modules/desk-manager src/modules/reentry-watch src/modules/trade-plans --maxWorkers=1` → PASS; tsc: no new errors in any file of this plan.
- [ ] **Step 5: Commit** `feat(trade-plans): wire PlanCoreModule into the order path and TradePlansModule into the app (all flags off)`.

### Task 28 (Wave 7, M2): news reports into plans

**Files:**
- Create: `apps/api/src/modules/trade-plans/services/plan-news-reporter.service.ts`
- Modify: `apps/api/src/modules/trade-plans/trade-plans.module.ts` (register the service)
- Test: `apps/api/src/modules/trade-plans/services/plan-news-reporter.service.spec.ts`

**Interfaces:**
- Consumes: `NEWS_ENGINE_MODE` (`news-engine/news-engine.tokens.ts:16`), `newsEngineModeFrom`, `NEWS_THREAD_WAKE_MIN_PROBABILITY` (0.65), `corroboratedEnough` (`news-engine/sentinel/news-thread-wake.ts:37,105`); `news_thread_views` / `news_threads` / `news_kind_status` reads; `PlanStore.report`; `TradePlanRepository.activeOnUnderlying`.
- Produces: `PlanNewsReporterService.pass(now: Date): Promise<number>` on `'55 */5 * * * *'` (IST): NEWS_ENGINE off or TRADE_PLANS off → 0, nothing read; views made since the cursor (restored on boot from the newest news REPORT event) whose underlying has a non-terminal plan, probability ≥ 0.65 and `corroboratedEnough` → one REPORT event per (plan, viewId) with payload `{ source: 'news', threadId, viewId, direction, probability, horizonEnd, kindState }` (which nudges the plan look and wakes the Supreme, Task 13). Reports carry the kind state; money use stays behind the news engine's promotion rules (§7).

- [ ] **Step 1: Write the failing tests:** `NEWS_ENGINE off → nothing read`; `p 0.70, corroboration 2, UP on NIFTY, NIFTY plan WATCHING → one REPORT with kindState`; `same view next pass → none`; `p 0.60 → none`; `no plan on the underlying → none`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/services/plan-news-reporter --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement**; register in `TradePlansModule`.
- [ ] **Step 4: Run** → PASS; module spec still PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): news engine views report into the plans they touch (M2, shadow-safe)`.

### Task 29 (Wave 7, M2): ops read port for the Supreme

**Files:**
- Create: `apps/api/src/modules/ops-manager/services/ops-desk.provider.ts`
- Modify: `apps/api/src/modules/ops-manager/ops-manager.module.ts` (provide + export `DESK_OPS`), `apps/api/src/modules/desk-manager/desk-manager.module.ts` (import `OpsManagerModule`)
- Test: `apps/api/src/modules/ops-manager/services/ops-desk.provider.spec.ts`

**Interfaces:**
- Consumes: `DeskOpsPort`, `DESK_OPS` (Task 10); `OPS_MODE`; `ops_incidents`.
- Produces: `OpsDeskProvider implements DeskOpsPort` — `enabled()` = `OPS_MANAGER !== 'off'`; `openTradingIncidents(now)` = severity TRADING, status IN ('OPEN','DIAGNOSING','CODE_FIX','OWNER_ACTION'), newest 10, `note` = the contract's last red note cut to 200. OpsManagerModule still imports no feature module (no cycle).

- [ ] **Step 1: Write the failing tests:** `OPS_MANAGER off → enabled false`; `2 open TRADING + 1 DATA + 1 RESOLVED TRADING → 2 incidents`; `desk module test: DeskStateService gets DESK_OPS`.
- [ ] **Step 2: Run** `npx jest src/modules/ops-manager/services/ops-desk src/modules/desk-manager --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; tsc clean.
- [ ] **Step 5: Commit** `feat(ops-manager): read port of open TRADING incidents for the Supreme packet (M2)`.

### Task 30 (Wave 8): ADD path behind `TRADE_PLAN_ADD`

**Files:**
- Create: `apps/api/src/modules/trade-plans/services/plan-add.service.ts`, `apps/api/src/modules/trade-plans/domain/add-risk.ts`
- Modify: `apps/api/src/modules/trade-plans/trade-plans.module.ts` (bind `PLAN_ADD`)
- Test: `apps/api/src/modules/trade-plans/services/plan-add.service.spec.ts`, `apps/api/src/modules/trade-plans/domain/add-risk.spec.ts`

**Interfaces:**
- Consumes: `evaluateOrderGate` (Task 7), `SignalExecutorService.place` with `intent 'ADD'` (Task 11 keeps the plan's SL on the fill), `PlanStore`, `TradePlanRepository`, `OWNER_ORDERS`, `estimatePremiumLoss`, `SIGNAL_QUOTES`.
- Produces:
  - `addRisk(i: { direction; legs: Array<{ lots; qty; underlyingEntry: number; premiumEntry: number }>; currentSl: number; newLot: { qty; underlyingEntry; premiumEntry; delta: number|null }; valueFactor: number }): { avgEntryUnderlying: number; worstCaseRupeesAfter: number; firstLotRiskRupees: number; slAtOrBeyondEntry: boolean }` — open lots at an SL at/above entry contribute ≤ 0; the first lot's original risk is the cap.
  - `PlanAddService implements PlanAddPort` — `add(planId, now, cause)`: `cfg.add === 'off'` → `REFUSED ADD_OFF`; plan must be IN_TRADE with `body.add.allowed`; gate facts from `addRisk` + owner resting order; paper (`cfg.add === 'paper'` or `cfg.mode !== 'on'`) → PAPER `ADD` leg at LTP, `lotsOpen + 1`; live → `place({ source: 'plan', intent: 'ADD', planId, decisionId: 'plan-add:<planId>:<barTs>', ... })` on the plan's own contract; fill → Task 19 ADD leg; the tracker keeps the broker's average, the plan keeps its legs. BOOK of N lots stays paper-only in M1 (Task 17).

- [ ] **Step 1: Write the failing tests:** `add off → REFUSED ADD_OFF`; `LONG plan SL 25,840 below avg entry 25,850 → gate ADD_SL_NOT_AT_ENTRY, no leg`; `SL moved to 25,860 (≥ entry), lotsOpen 1 → paper ADD leg, lotsOpen 2`; `lotsOpen 2 → ADD_LOTS_MAX`; `owner resting order → OWNER_RESTING_ORDER`; `live: place called with intent 'ADD' and the plan's contract`; `addRisk: two lots, SL at entry → worstCaseRupeesAfter = new lot risk only, ≤ firstLotRisk`.
- [ ] **Step 2: Run** `npx jest src/modules/trade-plans/services/plan-add src/modules/trade-plans/domain/add-risk --maxWorkers=1` → FAIL.
- [ ] **Step 3: Implement**; bind `PLAN_ADD` in `TradePlansModule`.
- [ ] **Step 4: Run** → PASS; module spec and `src/modules/signal-trader` still PASS.
- [ ] **Step 5: Commit** `feat(trade-plans): ADD lots only when the open lots are risk-free and lots ≤ 2 (TRADE_PLAN_ADD, default off)`.

---

## Rulings (designer's calls inside the spec)
- The sentinel cycle is not modified. The plan look is its own job (`trade.plan`) that reuses the sentinel's market read, alarms, exit triggers and exit authority; the legacy sentinel keeps acting in shadow (§9a.3) and its alarms stay on (§9a.4). Muting legacy alarms on plan-owned trades at go-live is not built here — it needs a graded record and the owner's OK per setup type.
- Owner manual trades never pass `SignalExecutorService.handOff()`; their default plan comes from the adoption sweep (Task 19). App fills get theirs in `handOff()` (Task 11 → Task 19).
- Legacy sources (signal, reentry watch, desk manager) run through the new gate in `ORDER_GATE=observe` (recorded, not blocking) until the owner approves `enforce`; each keeps its current per-order cap. Plan orders are always enforced at ₹2,000.
- Live partial BOOK needs a partial-quantity exit the executor does not have; in M1 a live BOOK closes the whole net position, partial BOOK exists in the paper ledger only.
- `maxLivePlans` (8) caps dispatched setups and looks per pass, never the default plan of an open trade.
- M0's ruling moved "read index underlyings from the near future after 15:15" to M1: Task 21.

## Rollout (controller only, after each wave's review)
1. Merge waves 1–6 with every flag unset; deploy after close; verify boot log, `TRADE_PLANS` absent, desk packet unchanged.
2. Task 18 replay doc reviewed with the owner.
3. `TRADE_PLANS=shadow`, `TRADE_PLAN_REENTRY=paper` after a close: plans on every trade, decisions graded nightly vs legacy, re-entries in the paper ledger, one Telegram per decision.
4. Per setup type, when Task 25 says ready (5 sessions AND 20 graded, net > 0, beats legacy) and the owner says OK: `TRADE_PLANS=on`, then `TRADE_PLAN_REENTRY=on`.
5. Waves 7 (M2: `NEWS_ENGINE=shadow`, `OPS_MANAGER=observe → on`) and 8 (`TRADE_PLAN_ADD=paper`, live last with the owner's OK).
