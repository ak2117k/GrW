# Ops manager Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
> Owner wants a parallel team: **Task 1 first**, then **Tasks 2–9 in parallel** (disjoint file ownership), then **Task 10**.

**Goal:** An ops manager that measures every part of GrW against a written health contract, repairs what an allowlist allows, diagnoses the rest with AI, and hands code fixes to a GitHub worker that opens reviewed PRs the owner approves.

**Architecture:** A NestJS module `apps/api/src/modules/ops-manager` inside the API (checks, incidents, repairs, diagnosis, digest, code-fix queue endpoints). Cron runs are made visible by a boot-time wrapper in `common/job-registry`. The code-fix worker and the merge window are GitHub Actions workflows driven by a checked-in review skill. A host systemd timer watches the ops manager's heartbeat.

**Tech Stack:** NestJS 10, Prisma/Postgres, @nestjs/schedule, the existing AI agents transport (`config/ai-agents.json`), GitHub Actions + `anthropics/claude-code-action` on Vertex, bash + systemd.

**Spec:** `docs/superpowers/specs/2026-11-29-ops-manager-design.md` (read it before your task). Seed evidence: `docs/reviews/2026-11-29-full-check/{infra,trading,data,jobs}.md`.

## Global Constraints

- Repo `C:\Users\AryanKumar\Desktop\GrW-speed`, branch `feature/ops-manager` (shared tree; one agent per task, disjoint files). Commit with explicit pathspecs only (`git commit -m ... -- <files>`); never `git add -A`, `commit -a`, stash, reset, rebase, push or deploy.
- Commit messages conventional, ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- TDD. Run only your own specs from `apps/api`: `npx jest <paths> --maxWorkers=1`. Check `df -h /c` first; STOP if free < 800 MB. Type-check only your files: `npx tsc --noEmit -p apps/api/tsconfig.json 2>&1 | grep "error TS" | grep -E "<your files>"` → no new errors.
- CRLF files: Edit tool, not sed. Never log/print secrets. Prod is READ-ONLY (psql SELECT, docker logs) — to prove probes against real data.
- **Feature flag `OPS_MANAGER` = `off` | `observe` | `on`, default `off`.** `observe`: checks, incidents, diagnosis, digest, queue — no runtime repairs. `on`: repairs too. Unknown value → `off`.
- The ops manager never opens/exits/holds/sizes/cancels trades, never touches positions, trackers, exit authority, kill switch, risk limits, hold list, env, config or schema at runtime, never deletes data.
- Cadence: check pass every **5 min** while `isAnyVenueOpen(now)` (`modules/trade-sentinel/overnight/overnight-calendar`), else every **30 min**. Incident closes after **2** consecutive green passes. One open incident per contract.
- Owner messages: TRADING severity at once (respect `realertMin`); digest at **08:15** and **21:00 IST**. All sends via `sendOpsAlert` (records to telegram_outbox).
- AI diagnosis job name `ops.diagnose`, agent `background`, timeout 300000, at most **40** diagnosis calls per IST day.
- Merge window for `ops-fix/*` PRs: every venue closed — **00:15–08:00 IST** on trading days, any time on non-trading days — computed by the app and served on the queue endpoint (`mergeWindowOpen`). Fix-review rounds: at most **2**.
- Heartbeat stale after **15 min** → host watchdog pages.
- 15 m is the smallest analysis unit; never decide on 1 m bars (reading last-bar time from candles_1m is fine).
- Nothing new runs on the VPS for building/testing; the VPS holds no GitHub credential.

## Review Focus

1. Market closed (weekend/holiday): contracts with a `when` window must not go red when their window is not open — test in Task 2 (`probe outside window → SKIPPED, no incident`).
2. Probe throws or DB is slow: a failing probe is its own red result (`PROBE_ERROR`), never green, and never blocks the other probes (per-probe 5 s timeout) — Task 3.
3. Flapping contract (red/green/red): no second page inside `realertMin`, incident not reopened as new — Task 3.
4. Repair loop: a repair that does not help is not retried beyond its `maxPerDay`, and a repair outside its window is skipped with reason — Task 4.
5. AI down / budget spent: checks, repairs and pages keep working; incident gets `diagnosis: PENDING_AI` and is retried next pass — Task 6.

---

### Task 1: Foundation — schema, types, module shell

**Files:**
- Modify: `prisma/schema.prisma` (+ models below; add `outputCount Int?` to `JobRun`)
- Create: `prisma/migrations/202611291800_ops_manager/migration.sql`
- Create: `apps/api/src/modules/ops-manager/domain/ops.types.ts`
- Create: `apps/api/src/modules/ops-manager/repositories/ops.repository.ts` (+ spec)
- Create: `apps/api/src/modules/ops-manager/ops-manager.module.ts`, `ops-manager.tokens.ts`
- Modify: `apps/api/src/app.module.ts` (import the module)

**Tables (snake_case):** `ops_checks(id, contract_id, at, status, numbers jsonb, note)`; `ops_incidents(id, contract_id, severity, status, opened_at, closed_at, last_red_at, last_paged_at, green_streak, numbers jsonb, diagnosis jsonb, diagnosis_status, code_fix jsonb, pr_url, pr_state, owner_note)` with a partial unique index on `contract_id` where `status in ('OPEN','DIAGNOSING','CODE_FIX','OWNER_ACTION')`; `ops_actions(id, incident_id, repair_id, at, outcome, detail jsonb)`; `ops_heartbeat(id text pk = 'ops-manager', at, pass_count, last_error)`. Retention: ops_checks 14 days (pruned by the loop, same lazy rule as job_runs).

**Interfaces — Produces (exact, in `ops.types.ts`):**
```ts
export type OpsMode = 'off' | 'observe' | 'on';
export function opsModeFrom(raw: string | undefined): OpsMode;
export type Severity = 'TRADING' | 'DATA' | 'HYGIENE';
export type ContractWindow = 'always' | 'nse-session' | 'mcx-session' | 'any-venue' | 'nightly' | 'trading-day';
export type CheckStatus = 'GREEN' | 'RED' | 'SKIPPED' | 'PROBE_ERROR';
export interface ProbeResult { status: 'GREEN' | 'RED'; numbers: Record<string, number | string | null>; note: string }
export interface ProbeDeps { prisma: PrismaService; now: Date }
export interface HealthContract {
  id: string; module: string; files: string[]; purpose: string;
  when: ContractWindow; severity: Severity; realertMin: number;
  repairs: RepairId[];
  probe(deps: ProbeDeps): Promise<ProbeResult>;
}
export type RepairId = string;
export interface RepairContext { incidentId: string; contractId: string; numbers: ProbeResult['numbers']; now: Date }
export interface RepairOutcome { outcome: 'DONE' | 'SKIPPED' | 'FAILED'; detail: Record<string, unknown> }
export interface Repair { id: RepairId; window: ContractWindow | 'off-session'; maxPerDay: number; cooldownMin: number; run(ctx: RepairContext): Promise<RepairOutcome> }
export type IncidentStatus = 'OPEN' | 'DIAGNOSING' | 'CODE_FIX' | 'OWNER_ACTION' | 'REPAIRED' | 'RESOLVED' | 'OWNER_REJECTED';
export type DiagnosisAction = 'RUNTIME_REPAIR' | 'CODE_FIX' | 'OWNER_ACTION' | 'NO_ACTION';
export interface Diagnosis { cause: string; confidence: number; evidence: string[]; action: DiagnosisAction; repairId?: RepairId; codeFix?: { summary: string; files: string[] }; ownerAction?: string; reason?: string }
export interface JobTriggers { names(): string[]; run(jobName: string): Promise<'RAN' | 'UNKNOWN_JOB' | 'FAILED'> }
export const OPS_CONTRACTS = 'OPS_CONTRACTS';   // HealthContract[]
export const OPS_REPAIRS = 'OPS_REPAIRS';       // Repair[]
export const JOB_TRIGGERS = 'JOB_TRIGGERS';     // JobTriggers
export const OPS_DIAGNOSER = 'OPS_DIAGNOSER';   // { diagnose(incident): Promise<Diagnosis | 'PENDING_AI'> }
```
`OpsRepository` methods: `recordCheck`, `openIncident`, `findOpenIncident(contractId)`, `updateIncident(id, patch)`, `listIncidents(filter)`, `recordAction`, `actionsToday(repairId, now)`, `lastAction(repairId)`, `beat(passCount, lastError?)`, `pruneChecks(now)`, `codeFixQueue()`, `setPrState(id, state, url)`.

- [ ] Step 1: spec `ops.repository.spec.ts`: `openIncident` twice for the same contract while OPEN → second returns the existing row; `actionsToday` counts by IST day; `opsModeFrom('ON ') === 'on'`, `opsModeFrom('x') === 'off'`.
- [ ] Step 2: run → FAIL. Step 3: implement schema, migration (plain SQL, matches schema), types, repository, module shell providing empty arrays for `OPS_CONTRACTS`/`OPS_REPAIRS` (later tasks replace). Step 4: specs PASS; `npx prisma validate` passes. Step 5: commit.

---

### Task 2: Health contracts (the knowledge)

**Files:** Create `apps/api/src/modules/ops-manager/contracts/{index,trading,data,jobs,infra}.ts` (+ `contracts.spec.ts`), `contracts/window.ts` (+ spec).
**Consumes:** `HealthContract`, `ProbeDeps`, `ContractWindow` (Task 1). **Produces:** `export const HEALTH_CONTRACTS: HealthContract[]` and `export function windowOpen(w: ContractWindow, now: Date): boolean` (uses `isAnyVenueOpen` / the overnight-calendar helpers; `nightly` = 00:00–08:30 IST; `trading-day` = NSE trading date).
**Decisions:** one contract per table row of the four reports that is a lasting property (not one-off history). Must include at least: candles_1m freshness per pinned index/MCX token (in-session staleness ≤ 3 min); MIDCPNIFTY and BANKEX have stored bars; hub-candle-fixup wrote ≥ 1 1d bar per pinned token for the last trading day (`candles_1d` max(ts)); candles_1h same; option-chain snapshot age per traded underlying incl. CRUDEOILM (≤ 10 min in session); level book present for every packet underlying; desk manager run completed in last 15 min while venue open; desk run unfinished > 60 min; sentinel look per live non-held position ≤ 10 min; telegram listener last message/poll age; self-review diagnose last stopReason in (`end_turn`,`stop_sequence`) and run status not DONE-with-truncation; fix_tickets OPEN older than 7 days; job_runs: every job seen in the last 48 h has a SUCCESS within 2× its period, and named jobs report `outputCount > 0` (hub-candle-fixup, oi-history-backfill, mbm-export, self-review); billing sweep SUCCESS; news sentiment not in engine-down state; ai_calls failure rate < 10 % per job over 1 h; exits skipped by daily cap (`EXIT_DAILY_CAP` skip reason) = 0; telegram_outbox `ok=false` in last 24 h; disk/backup are host-side → left to Task 9. Each with `severity`, `realertMin` (TRADING 30, DATA 120, HYGIENE 720), `repairs` ids from the Task 4 list (by string id).
- [ ] Step 1: `contracts.spec.ts`: ids unique; every `repairs` id is in `KNOWN_REPAIR_IDS` (export a const list in `contracts/index.ts` mirroring Task 4's ids: `rerun-job:<name>`, `reseed-levels`, `reconnect-telegram-reader`, `resubscribe-feed-token`, `rerun-self-review-stage`, `mark-stuck-exit-execution`, `mark-stuck-desk-run`); every probe given a mocked prisma returning fresh data → GREEN, stale data → RED with the numbers present; `windowOpen('nse-session', Sunday 11:00 IST) === false`.
- [ ] Step 2 FAIL → Step 3 implement (read-only `$queryRaw` with tagged templates; no writes) → Step 4 PASS → Step 5: run each probe's SQL once against prod read-only and paste result counts in the report; commit.

---

### Task 3: Check loop, incidents, owner messages

**Files:** Create `apps/api/src/modules/ops-manager/services/{ops-loop.service,ops-notify.service}.ts` (+ specs).
**Consumes:** `OpsRepository`, `OPS_CONTRACTS`, `OPS_REPAIRS`, `OPS_DIAGNOSER`, `windowOpen` (Task 2, import from `../contracts/window`), `sendOpsAlert`.
**Produces:** `OpsLoopService.pass(now: Date): Promise<PassSummary>` (public for tests/Task 10); `OpsNotifyService.digest(now)`, `.pageNow(incident)`.
**Decisions:** 30 s tick; a pass is due every 5/30 min per Global Constraints. Mode `off` → no pass at all (heartbeat not written). Per probe 5 s timeout → `PROBE_ERROR` (counts as red). Outside `when` → `SKIPPED`. Red with no open incident → open, then (mode `on`) try repairs in listed order with Task 4 guards (call `repair.run`, record `ops_actions`, re-probe after each; GREEN → status `REPAIRED`, closed). Still red → status `DIAGNOSING`, call diagnoser (Task 6); `RUNTIME_REPAIR` on the allowlist → run it once; `CODE_FIX` → status `CODE_FIX`; `OWNER_ACTION` → status `OWNER_ACTION`; `'PENDING_AI'` → stays `DIAGNOSING`, retried next pass. Green twice → `RESOLVED`. TRADING red → page at once unless `last_paged_at` within `realertMin`. Digest 08:15/21:00 IST, once per slot (guard by a date-slot key). Heartbeat every pass; prune ops_checks.
- [ ] Step 1 specs: the five Review Focus 1–3 cases; mode observe never calls `repair.run`; RUNTIME_REPAIR id not in allowlist is refused and the incident goes to OWNER_ACTION; digest sent once per slot even with two passes in the slot.
- [ ] Step 2 FAIL → 3 implement → 4 PASS → 5 commit.

---

### Task 4: Allowlisted repairs

**Files:** Create `apps/api/src/modules/ops-manager/repairs/{index,rerun-job,reseed-levels,reconnect-telegram-reader,resubscribe-feed-token,rerun-self-review-stage,mark-stuck}.ts` (+ specs). Minimal public-method additions allowed (and reported) in: the telegram-reader listener service (a `reconnect(reason)` if none exists), the market-hub level-book provider (`reseed(underlying)`), the market feed (`ensureSubscribed(token)`), self-review runner (`rerunStage(session, stage)`).
**Consumes:** `Repair`, `RepairContext`, `JOB_TRIGGERS` (Task 5), `OpsRepository.actionsToday/lastAction`.
**Produces:** `export function buildRepairs(deps): Repair[]` with ids exactly: `rerun-job:<jobName>` (factory per allowed job: `hub-candle-fixup`, `instrument-master-refresh`, `oi-history-backfill`, `billing-sweep`; window `off-session`, maxPerDay 2, cooldown 60), `reseed-levels` (window any, maxPerDay 3 per underlying, history budget ≤ 20 calls), `reconnect-telegram-reader` (any, 6/day, cooldown 10), `resubscribe-feed-token` (any, 6/day), `rerun-self-review-stage` (off-session, 1/day), `mark-stuck-exit-execution` (only rows PLACED > 24 h whose broker order is COMPLETE in the stored order book and tracker CLOSED; sets status with `detail.evidence`), `mark-stuck-desk-run` (runs unfinished > 60 min → `ABANDONED` with evidence). A guard wrapper enforces window / maxPerDay / cooldown and returns `SKIPPED` with the reason; `off-session` = no venue open.
**Note:** use the exact job names as they appear in `job_runs.jobName` (check prod read-only); if a target job has no name yet, Task 5 gives it its `Class.method` name — use that.
- [ ] Specs: Review Focus 4; `mark-stuck-exit-execution` refuses a row whose order is not COMPLETE; `rerun-job` returns SKIPPED during a venue session. FAIL → implement → PASS → commit.

---

### Task 5: Every cron visible in job_runs, triggerable by name

**Files:** Create `apps/api/src/common/job-registry/cron-recorder.service.ts`, `output-count.ts` (+ specs); modify `job-registry.module.ts`, `job-run.repository.ts` (write `outputCount`), `index.ts`. Add `reportOutput(n)` calls in (only these): the hub candle fix-up job, `oi-history-backfill.service.ts`, the MBM export job if it is an app cron, the self-review run (rows scored).
**Produces:** `JobTriggers` implementation provided as `JOB_TRIGGERS`; `export function reportOutput(n: number): void` (AsyncLocalStorage-scoped to the current recorded run; no-op outside one).
**Decisions:** on `onApplicationBootstrap`, walk `SchedulerRegistry.getCronJobs()` and `getIntervals()`; wrap each callback once so each tick records start/end to `job_runs` with name `Class.method` (or the existing registered name) — **skip jobs already run through `JobRunnerService`** (they record themselves; detect by name present in a set the runner exposes) to avoid double rows; jobs ticking more often than every 5 min record only failures and one SUCCESS per 30 min (sampling) to keep the table small. `JobTriggers.run(name)` invokes the wrapped callback (same recording). Never changes job behaviour; a recorder failure never fails the job (same rule as the repository).
- [ ] Specs: a wrapped cron writes RUNNING→SUCCESS with outputCount from `reportOutput(7)`; a throwing cron writes FAILED and still rethrows; a 30 s interval writes one SUCCESS per 30 min; a job already on JobRunnerService gets no second row; `run('nope') === 'UNKNOWN_JOB'`. FAIL → implement → PASS → commit.

---

### Task 6: AI diagnosis + recent-log buffer

**Files:** Create `apps/api/src/modules/ops-manager/diagnosis/{ops-diagnosis.service,ops-diagnosis.prompt,ops-diagnosis.schema}.ts` (+ specs); `apps/api/src/common/logging/recent-log-buffer.ts` (+ spec) and its registration in `main.ts` (wrap the Nest logger: keep last 2,000 warn/error lines, 400 chars each, secrets-redacted by the same redactor the app uses if any, else mask `token=`, `key=`, `Bearer ` values); `config/ai-agents.json` add `"ops.diagnose": { "agent": "background", "concurrency": 1, "timeoutMs": 300000, "model": null, "effort": null, "maxTokens": null }`.
**Consumes:** `Diagnosis`, `OPS_DIAGNOSER`, the same `MessagesTransport` wiring pattern as `self-review/lessons/self-review-learning.module.ts` (`directRecordedTransport` with `jobOf: () => 'ops.diagnose'`, or `SentinelGatewayTransport` when `AI_GATEWAY_SENTINEL=true`).
**Decisions:** input = contract (id, purpose, files, severity), probe numbers, last 10 job_runs of related jobs, up to 80 log lines matching the contract's module name, the list of allowed repair ids. Output JSON per schema `Diagnosis`; parse only replies with stopReason `end_turn`/`stop_sequence`; invalid JSON or other stop → `'PENDING_AI'`. Daily cap 40 (count ai_calls rows with job `ops.diagnose` today, IST); over cap → `'PENDING_AI'`.
- [ ] Specs: Review Focus 5; a `max_tokens` reply → PENDING_AI; repair id not in the allowed list is passed through (Task 3 refuses it) but flagged `reason`; log buffer redacts `Bearer abc`. FAIL → implement → PASS → commit.

---

### Task 7: Code-fix queue endpoints

**Files:** Create `apps/api/src/modules/ops-manager/controllers/code-fix-queue.controller.ts`, `guards/ops-fix-token.guard.ts` (+ specs).
**Consumes:** `OpsRepository.codeFixQueue/setPrState`, `windowOpen`.
**Produces:** `GET /api/ops-manager/code-fix-queue` → `{ mergeWindowOpen: boolean, items: Array<{ id, contractId, severity, purpose, files, numbers, diagnosis, evidence, logLines, ticketKey? , prUrl?, prState? }> }`, including open self-review `fix_tickets` as items with `id = 'ticket:<key>'` (deduped by cause key; only status OPEN); `POST /api/ops-manager/code-fix-queue/:id/status` body `{ prState: 'OPENED'|'APPROVED'|'MERGED'|'CLOSED'|'DRAFT', prUrl }` — sets only those two fields (CLOSED unmerged → incident `OWNER_REJECTED`; MERGED → `RESOLVED` pending green probes).
**Decisions:** guard reads `OPS_FIX_TOKEN_SHA256` (hex sha256 of the token) from env; compares sha256(bearer) with `timingSafeEqual`; env unset → 404 for both routes (feature dark). Not behind the owner JWT; excluded from any auth interceptor that would reject it. Evidence and logLines are passed through the log redactor again before sending.
- [ ] Specs: wrong token → 401; env unset → 404; POST with an unknown field ignores it; queue never includes RESOLVED incidents. FAIL → implement → PASS → commit.

---

### Task 8: GitHub worker, merge window, fix-review skill

**Files:** Create `.github/workflows/ops-fix.yml`, `.github/workflows/ops-fix-merge.yml`, `.claude/skills/ops-fix-review/SKILL.md`, `.claude/skills/ops-fix-implement/SKILL.md`, `scripts/ops-fix/{queue-client.mjs,notify.mjs,pick-item.mjs}` + `scripts/ops-fix/__tests__/*.test.mjs` (node:test, run with `node --test scripts/ops-fix/__tests__`), `docs/runbooks/ops-fix-github.md`.
**Decisions:**
- `ops-fix.yml`: `schedule: '*/30 * * * *'` + `workflow_dispatch`; concurrency group `ops-fix` (one at a time); job: checkout, `pick-item.mjs` (GET queue with `OPS_FIX_TOKEN`, choose first item with no `prUrl`, severity order TRADING > DATA > HYGIENE), skip if none; set up Node + install; run `anthropics/claude-code-action` (pinned to a commit SHA) on Vertex (secrets `GCP_WORKLOAD_IDENTITY_PROVIDER`/`GCP_SERVICE_ACCOUNT` or `GCP_SA_KEY`, `VERTEX_PROJECT_ID`, `VERTEX_REGION`) with the implement skill and the item JSON; then a **second, separate** action run with the review skill on the diff; loop at most 2 rounds per spec; open PR `ops-fix/<item-id>` ready (APPROVE), draft (after 2 rounds), or none (REJECT/CAUSE_UNPROVEN) and POST status; `notify.mjs` Telegram via `TELEGRAM_ALERT_BOT_TOKEN`/`TELEGRAM_ALERT_CHAT_ID` secrets (token sent in the URL only inside the action, never echoed; `::add-mask::`). Label `trading-code` when the diff touches `modules/(exit-authority|trade-sentinel|sentinel-executor|signal-trader|desk-manager|trade-engine|auto-execution|trade-core)/` or any `risk` file.
- `ops-fix-merge.yml`: `schedule: '*/20 * * * *'`; GET queue → if `!mergeWindowOpen` exit; for each open `ops-fix/*` PR with an APPROVED review by the repo owner and green checks: rebase on main, re-run the touched specs, merge (squash), POST MERGED. Uses `GITHUB_TOKEN` (workflow `permissions: contents: write, pull-requests: write`) — no personal token.
- `ops-fix-implement/SKILL.md`: read the item; reproduce from evidence; failing test first; smallest root fix; only touched specs + tsc of touched files; obey repo CLAUDE.md and the Global Constraints of this plan; never change numeric limits/sizes/thresholds/hold list; write `OPS_FIX_SUMMARY.md` (problem, cause, fix, test) for the PR body.
- `ops-fix-review/SKILL.md`: exactly the 7 steps and verdicts of the spec §6 "Fix-review skill" and its output schema (problem, context, causeProven, alternatives table with ≥ 2 rows, chosen, verdict ∈ APPROVE|BETTER_FIX|NEEDS_TEST|REJECT|CAUSE_UNPROVEN, reason), written to `OPS_FIX_REVIEW.json`; the reviewer must not edit code.
- Runbook: owner actions (Cloudflare build branch = `main` only; secrets list; how to approve on the GitHub app; how to pause: disable the workflow).
- [ ] `node:test` cases: pick-item ordering and skip of items with prUrl; notify masks the token and builds a message ≤ 4096 chars; merge gate refuses when `mergeWindowOpen=false`. Validate YAML with `npx --yes yaml-lint` or `node -e` YAML parse (no network calls to GitHub). Commit.

---

### Task 9: Host watchdog

**Files:** Create `deploy/systemd/grw-ops-watchdog.service`, `deploy/systemd/grw-ops-watchdog.timer`, `scripts/ops/ops-watchdog.sh`, `scripts/ops/__tests__/ops-watchdog.test.sh` (bash, runs the script with a stub `docker`/`curl` on PATH).
**Decisions:** timer every 5 min; script reads `select extract(epoch from now() - at) from ops_heartbeat where id='ops-manager'` via `docker exec grw-postgres psql -tA`; also reads `OPS_MANAGER` from `/opt/grw/env/api.env` (grep, value only compared, never printed) — mode `off` → exit 0 silently; heartbeat missing or > 900 s → Telegram once per 60 min (state file `/opt/grw/state/ops-watchdog.last`), using the same `curl -K -` stdin pattern as `deploy/systemd/grw-backup.service` (token never in argv). Also checks host-only contracts: disk free < 2 GB and the last backup file age > 26 h → page (same rate limit).
- [ ] Test: stale heartbeat → one send; second run within 60 min → no send; mode off → no send; the token never appears in the stub curl's argv log. Commit.

---

### Task 10: Wire-up, end-to-end, docs (after 2–9)

**Files:** Modify `ops-manager.module.ts` (provide `HEALTH_CONTRACTS`, `buildRepairs`, diagnoser, controller), Create `apps/api/src/modules/ops-manager/ops-manager.e2e.spec.ts`, `docs/runbooks/ops-manager.md`; add `OPS_MANAGER`, `OPS_FIX_TOKEN_SHA256` to the env example/boot-config docs.
- [ ] e2e spec (Nest testing module, mocked prisma/transport): a stale-candles contract → incident opened → `rerun-job:hub-candle-fixup` attempted (mode on) → still red → diagnosis CODE_FIX → item appears on the queue endpoint with the right token → POST MERGED → two green passes → RESOLVED; mode observe runs the same path with no repair call.
- [ ] Run all ops-manager + job-registry specs together (`--maxWorkers=1`), tsc on all touched files. Commit.
- [ ] Rollout (controller, not an agent): deploy with `OPS_MANAGER=observe` after market close; install the watchdog units; after a clean day the owner decides `on`; the GitHub side stays disabled until the owner has done the Cloudflare change and added secrets.
