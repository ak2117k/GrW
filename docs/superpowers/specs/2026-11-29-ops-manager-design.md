# Ops manager — an agent that watches the whole app and repairs it (design)

Date: 2026-11-29 · Owner decision: level **B** (watch + diagnose + safe repairs on its own; code fixes wait for the owner's "deploy").

## Why

The full-app check of 2026-11-29 found jobs that had failed quietly for weeks: the billing sweep crashing every night
since it shipped, the OI backfill stopping itself every night, news mood calling a service that does not exist, the
hub candle fix-up reporting SUCCESS while never writing a daily bar (charts frozen since early October), the
self-review diagnosis cut off for six nights but stored as DONE, the CRUDEOILM option chain dead since 11-26 while an
alert sat in a table. Each was cheap to fix once seen. The owner's words: "it should work completely", and an agent
"who is watching everything and knows what to do", the same way Claude Code fixes and improves its own code.

The failure shape is always the same ([silent absence]): correct-looking code, inert, nothing reports it. The pieces
that could catch it exist but are not joined: sanity audit (every 5 min), inputs-health alerts, job_runs (only 6 of
~123 crons record), self-review fix_tickets (14 open, none acted on), ops alerts to Telegram.

## Goals

1. **Know what "working" means for every part** — a written health contract per component, measured from real output
   (rows, timestamps, counts), not from "the job did not throw".
2. **Notice within minutes** when a contract breaks, during and outside market hours, including "ran and produced
   nothing".
3. **Diagnose** with AI: read the evidence (job history, logs, DB, code) and name the cause.
4. **Repair on its own** when the repair is on a fixed allowlist of safe actions.
5. **Draft code fixes** (failing test first, then the fix, tests run, AI-reviewed) for everything else, and hand them to
   the owner on Telegram with Deploy / Reject buttons. It never deploys by itself.
6. **Close the self-review loop:** open fix_tickets become code-fix jobs through the same path.
7. **Tell the owner** once per problem: what broke, why, what it did or proposes. One daily digest.

## Non-goals

- No trading decisions. It never opens, exits, holds, sizes or cancels anything, never touches positions, trackers,
  exit authority, the kill switch, risk limits or the hold list. The supreme desk manager stays the trading decider.
- No config/env/secret changes, no limit changes, no DB schema changes on its own.
- No deploys on its own (level C was rejected).
- Not a replacement for the self-review (which judges trading decisions); it consumes the self-review's tickets.

## Anti-goals (failure even if it "works")

- A repair that hides the symptom (e.g. marking a job SUCCESS, deleting the evidence, widening a check until it passes).
  Checks may only be changed through a reviewed code fix, never by the agent at runtime.
- Alert spam: the same problem paged more than once per its re-alert window.
- Any action that degrades live trading during market hours (restarting the API, heavy history fetches in the session,
  running builds/tests on the VPS while venues are open).
- Being itself a silent absence: if the ops manager stops, that must be noticed by something outside it.

## Constraints

- Prod: one VPS, 1 vCPU, ~2 GB RAM (481 MB free), disk 83 % (3.3 GB free). Push to `main` deploys. Pushing ANY other
  branch to origin makes it the live web app (Cloudflare) — code-fix branches must never be pushed.
- AI runs on Vertex through the existing AI gateway (agent containers trading/reading/background; per-route budgets).
  There is no `claude` CLI on the server any more.
- Angel history is rate-limited (350 ms gate, throttles after restarts); repairs that fetch history are budgeted.
- 15 m is the smallest analysis unit; the 1 m table is a raw store.
- Credentials never logged or committed; Telegram via the existing alert bot and its owner buttons.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | Watch + diagnose, Telegram only | Safe, but the owner still does every fix — the situation today, minus the finding |
| **B (chosen)** | A + allowlisted runtime repairs on its own + drafted code fixes that wait for the owner's Deploy button | Most problems found today are either a re-run/re-seed (repairable at once) or a small code bug (drafted, one tap to ship). The only automatic actions are ones whose worst case is a wasted call |
| C | B + deploys its own code fixes | Push = live; a wrong fix during a session could stop exits. Rejected by the owner |

Placement (decided 2026-11-29):
- **Watching, diagnosing and runtime repairs: a new `ops-manager` module inside the API process**, not inside the
  supreme and not a new container. The checks need the DB and the repairs exist only in the API process (job
  registry, feed hub, Telegram reader, level books); the box has ~481 MB free, so no new container. Its AI calls go
  through the AI gateway to the existing background agent group. The supreme runs every ~1 min on a seconds budget
  with money at stake; ops work stays out of it.
- **Code fixes: on GitHub (owner decision — "do it on github side, we need to free up the server").** Nothing is
  built, tested or checked out on the VPS, and **the VPS holds no GitHub credential** (it keeps its read-only deploy key).

## Design

### 1. Health contracts (the knowledge)
A checked-in registry (`apps/api/src/modules/ops-manager/contracts/*.ts`), one entry per component, seeded from the
four check reports of 2026-11-29, now in `docs/reviews/2026-11-29-full-check/` (infra.md, trading.md, data.md,
jobs.md). Each contract:
- `id`, owning module/files, one-line purpose;
- `when`: the venue/clock window it must hold in (NSE session, MCX session, nightly window, always);
- `measure`: a read-only SQL or in-process probe returning numbers (e.g. `max(ts)` of candles_1m per pinned token;
  rows written by the last hub-candle-fixup per interval; desk runs in the last 15 min while a venue is open;
  self-review diagnose stopReason; option-chain snapshot age per underlying);
- `expect`: the rule on those numbers (staleness, minimum count, ratio), including "SUCCESS with zero output" rules;
- `severity`: TRADING (money at risk now), DATA (decisions degraded), HYGIENE;
- `repairs`: the allowlisted runtime repairs that may fix it (by id), in order;
- `realert`: minimum minutes between pages for the same breach.
Initial set covers at least every row of the four reports' tables. Adding/changing a contract is a code change.

### 2. Job visibility
Every @Cron/@Interval in apps/api and src/agents records to `job_runs` with its **output count** (rows written / items
processed) via the existing job registry, so "ran and did nothing" is measurable. A decorator or wrapper; no behaviour
change to the jobs themselves.

### 3. The loop
- Deterministic check pass every 5 min while any venue is open, every 30 min otherwise. No AI. Results stored
  (`ops_checks`: contract id, at, ok, numbers).
- A contract turning red opens an `ops_incidents` row (one open incident per contract). Green for 2 passes closes it.
- On open: try the contract's allowlisted repairs (§4) in order, re-check after each; if green → incident closed as
  `REPAIRED`, owner told in the digest (TRADING severity: also told at once).
- Still red, or no repair listed → AI diagnosis (§5).

### 4. Allowlisted runtime repairs (automatic)
Each repair is a named, coded action with its own guard (window, max per day, cool-down) and an audit row
(`ops_actions`). Initial list:
- re-run a named job through the job registry (e.g. hub-candle-fixup for a day, instrument master refresh, oi
  backfill, MBM export) — outside market hours unless the job is marked session-safe;
- re-seed the level book / bar cache for one underlying (budgeted history calls, off-session or rate-limited);
- reconnect the Telegram reader client / re-subscribe a dropped feed token / pin a missing index line;
- re-run a failed self-review stage for a session;
- mark a provably stuck bookkeeping row (e.g. ai_exit_executions PLACED whose order is COMPLETE in the order book and
  tracker CLOSED; desk run never finished > 1 h) — only kinds listed in code, with the evidence stored.
Never: restart the API container in market hours, touch orders/positions/limits/config, delete data.

### 5. AI diagnosis
Through the AI gateway (background agent group, its own route and daily budget). Input: the contract, the numbers, the
last N job_runs, filtered logs (from an in-process ring buffer of recent warn/error lines, since container logs are
wiped on each deploy), and the owning module's file list (names only — the VPS has no source; reading code happens in
the GitHub worker, §6). Output (schema): cause, confidence, evidence, and one
of: `RUNTIME_REPAIR <id>` (must be on the allowlist), `CODE_FIX <summary + files>`, `OWNER_ACTION <what>` (e.g. free
margin, a credential, a broker setting), `NO_ACTION <why>`. Stored on the incident.

### 6. Code-fix worker (drafts only, runs on GitHub)
A GitHub Actions workflow in the repo (`.github/workflows/ops-fix.yml`), so the VPS does no building or testing.
- **Hand-off without a server credential:** the API serves the CODE_FIX queue at a read-only endpoint
  (`GET /api/ops-manager/code-fix-queue`) guarded by a dedicated bearer token; GitHub holds the token as a secret and
  the server stores only its hash. Each queue item carries everything the worker needs: contract, numbers, cause,
  evidence, log excerpts, files. The queue also includes open self-review fix_tickets, deduped by cause.
- **Schedule:** the workflow polls the queue on a cron (e.g. every 30 min) and on manual dispatch; one item per run;
  an item already having an open PR is skipped. The worker reports back by PR only (the API sees PR state via the
  queue item id in the branch name, read on the GitHub side — no write from GitHub into prod).
- **Steps (Claude Code GitHub Action on the same Vertex project, credentials as GitHub secrets):** 1. a failing test
  reproducing the evidence, 2. the fix, 3. only the touched specs + type-check of the touched files, 4. a second,
  independent Claude review of the diff against the contract, 5. a PR from `ops-fix/<incident>` to `main` with the
  cause, the evidence, the test result and the review verdict. PRs are opened ready for review, never merged by the worker.
- **Fix-review skill (owner request 2026-11-29).** Step 4 is not a generic code review. It follows a checked-in skill,
  `.claude/skills/ops-fix-review/SKILL.md`, that the reviewer Claude must load. It is versioned with the code and
  changed only by a reviewed PR. It makes the reviewer, in order:
  1. **Problem:** restate what broke from the evidence alone (contract, numbers, logs), not from the fixer's summary.
     Say whether the evidence proves the stated cause. If it does not, verdict `CAUSE_UNPROVEN`.
  2. **Context:** read the surrounding code and its callers. Check git history for the same lines (an earlier fix or
     revert), the related memory/docs notes in the repo (`docs/reviews`, specs) and earlier ops incidents for the same
     contract. Name the blast radius: which trading paths read this code, and whether it runs in market hours.
  3. **Root vs symptom:** does the diff remove the cause or hide the symptom? Examples of hiding: widening a check,
     catching and ignoring an error, marking SUCCESS, a retry that masks a wrong call. Hiding → `REJECT`.
  4. **Alternatives:** list at least two other credible fixes (e.g. fix at the source vs at the reader; config vs code;
     reuse an existing helper — this codebase often already has one, like `cls.isActive()` guards). Compare them on
     correctness, size of change, risk to live trading and whether they also fix sibling cases. Look for the same bug
     shape elsewhere (grep) and say whether the fix should cover those.
  5. **Optimal?** Pick the best option. If it is not the submitted one, verdict `BETTER_FIX`, with the chosen
     approach described concretely.
  6. **Proof:** does the new test fail on the old code and pass on the new? Does it pin the real failure (prod-shaped
     data), not a toy? Missing → `NEEDS_TEST`.
  7. **Trading-code rules** (below) and the global rules (no 1 m decisions, no secrets, no limit changes).
  Output is a fixed schema stored in the PR body: problem, context, cause proven (y/n), alternatives table, chosen
  option, verdict and the reason.
- **Handling the verdict:**
  - `APPROVE` → PR opened ready for the owner.
  - `BETTER_FIX` / `NEEDS_TEST` → the fixer redoes the work with the review attached. At most 2 rounds, then the PR
    goes to the owner as a draft, with both options laid out.
  - `REJECT` (symptom hiding or a forbidden change) → no PR. The item becomes OWNER_ACTION with the reason.
  - `CAUSE_UNPROVEN` → no PR. The item goes back to diagnosis with the reviewer's question, and the next check pass
    gathers the missing evidence.
  The Telegram to the owner carries the problem, the chosen option and the alternatives considered, in plain words.
- **Trading code:** a fix may touch trading/exit/order/risk files, but such a PR is labelled `trading-code`, gets the
  stricter review instructions, and may never change a numeric limit, size, threshold or the hold list (the reviewer
  rejects any such diff; that need goes to the owner as OWNER_ACTION).
- **Status back to the app:** the workflow reports each item's PR state (opened / approved / merged / closed) to a
  second token-guarded endpoint (`POST /api/ops-manager/code-fix-queue/:id/status`) that can only set that one field on
  queue items. The incident shows the PR link; a closed-unmerged PR marks it OWNER_REJECTED.
- **Approval = the owner approves the PR on GitHub (phone app).** The workflow sends the owner a Telegram (alert bot
  token as a GitHub secret) with what broke, the cause and the PR link.
- **When it goes live:** a scheduled workflow merges approved `ops-fix/*` PRs only when every venue is closed
  (00:15–08:00 IST on trading days, any time on weekends/holidays), after rebasing and re-running the touched specs.
  The merge to `main` is the deploy (existing timer).
- **Prerequisite (owner action):** Cloudflare must build only `main` as the live web app; today any pushed branch
  becomes the live site, so `ops-fix/*` branches must not exist until that is changed (or the branches are excluded
  from Cloudflare builds).

### 7. Telling the owner
- TRADING severity: Telegram at once (once per realert window).
- Everything else: one digest at 08:15 IST (before MCX open) and one at 21:00: open incidents, repairs done, fixes
  waiting for Deploy, owner actions needed.
- Everything sent goes through telegram_outbox (already in place).

### 8. Who watches the watcher
The ops manager writes a heartbeat row each pass. A tiny systemd timer on the host (no Node, no AI) pages the owner if
the heartbeat is older than 15 min. The agent's own AI being down does not stop checks, repairs or pages — only
diagnosis and code fixes wait.

## Left to the builder
Exact contract list and thresholds (seed from the reports), table shapes, how logs are read from inside the container,
the agent-loop tool set for the code-fix worker, digest wording, budgets.
