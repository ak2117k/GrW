# Runbook: ops-fix on GitHub (code-fix worker + merge window)

Spec: `docs/superpowers/specs/2026-11-29-ops-manager-design.md` §6.

**Read this first: `main` has no branch protection and a push to `main` is a production deploy.** Every rail below
exists so that nothing Claude writes, and no code in an ops-fix PR, can reach a token that writes to the repo.

| File | What it does |
|---|---|
| `.github/workflows/ops-fix.yml` | Every 30 min: pick one queue item, run up to 2 rounds, then open a PR (or report why not) and tell you on Telegram |
| `.github/workflows/ops-fix-round.yml` | One round, as 4 separate jobs: implement (Claude), proof (no Claude), review (Claude, read-only), decide (no Claude) |
| `.github/workflows/ops-fix-merge.yml` | Every 20 min: sync PR states to the app; when every venue is closed, merge ONE PR you approved |
| `.claude/skills/ops-fix-implement/SKILL.md` | The fixer's rules |
| `.claude/skills/ops-fix-review/SKILL.md` | The reviewer's rules (7 steps, fixed verdicts). Change it only through a PR you review |
| `scripts/ops-fix/*.mjs` | Queue client, item picking and verdict rules, proof (jest), Telegram. Tests: `node --test "scripts/ops-fix/__tests__/*.test.mjs"` |

Until the steps below are done, both workflows do **nothing**: each run ends with a notice naming what is missing.

## 1. Before anything else: Cloudflare must build only `main`

Today Cloudflare Pages publishes every pushed branch as the live web app, so an `ops-fix/*` branch would replace
the live site.

1. Cloudflare dashboard → Workers & Pages → the GrW web project → Settings → Builds & deployments → Branch control.
2. Production branch: `main`. Preview branches: **None** (or "Custom branches" excluding `ops-fix/*`).
3. Save it. Do not push anything to test it.
4. Only then add the GitHub variable `OPS_FIX_CLOUDFLARE_MAIN_ONLY` = `true` (see below). Neither workflow runs
   without it.

## 2. Google: workload identity federation only (no key)

The workflows have no service-account key path; only federation is supported.

1. Create a service account that can do **only one thing**: role `Vertex AI User` (`roles/aiplatform.user`) on the
   Vertex project. No other roles, no keys.
2. Create a workload identity pool and an OIDC provider for `https://token.actions.githubusercontent.com`.
   Attribute mapping: `google.subject=assertion.sub`, `attribute.repository=assertion.repository`,
   `attribute.workflow_ref=assertion.job_workflow_ref`, `attribute.ref=assertion.ref`.
3. **Attribute condition** (only this repo's round workflow, on `main`):
   `assertion.repository == '<owner>/<repo>' && assertion.ref == 'refs/heads/main' && assertion.job_workflow_ref.startsWith('<owner>/<repo>/.github/workflows/ops-fix-round.yml@refs/heads/main')`
4. Grant the pool principal `roles/iam.workloadIdentityUser` on the service account, restricted to
   `principalSet://iam.googleapis.com/projects/<n>/locations/global/workloadIdentityPools/<pool>/attribute.repository/<owner>/<repo>`.

## 3. Secrets and variables

GitHub → repo → Settings → Secrets and variables → Actions.

**Secrets**

| Name | Value |
|---|---|
| `OPS_FIX_TOKEN` | A long random string (`openssl rand -hex 32`). The VPS gets only its hash in `api.env`: `OPS_FIX_TOKEN_SHA256=<sha256 hex>` (`printf %s "$TOKEN" \| sha256sum`); then recreate the API. Never put the token itself on the VPS |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/<n>/locations/global/workloadIdentityPools/<pool>/providers/<provider>` |
| `GCP_SERVICE_ACCOUNT` | The Vertex-only service account's email |
| `VERTEX_PROJECT_ID` | The Vertex project |
| `VERTEX_REGION` | The region (prod uses `global`) |
| `TELEGRAM_ALERT_BOT_TOKEN` + `TELEGRAM_ALERT_CHAT_ID` | The app's alert bot and chat. Without them the workflows run but send no Telegram |

**Variables** (not secret)

| Name | Default | Meaning |
|---|---|---|
| `OPS_FIX_CLOUDFLARE_MAIN_ONLY` | unset (= off) | Set to `true` after step 1 |
| `OPS_FIX_APPROVER` | unset (= merge off) | The GitHub login whose approval counts (your own account, e.g. the one you use in the GitHub phone app). Approvals from anyone else are ignored |
| `OPS_API_HOST` | `157-10-98-70.sslip.io` | API host (https). It is also the only queue host the egress firewall allows |
| `OPS_FIX_VERTEX_HOST` | `aiplatform.googleapis.com` | Vertex endpoint host for the egress firewall. For a regional `VERTEX_REGION`, use `<region>-aiplatform.googleapis.com` |
| `OPS_FIX_MODEL` | `claude-opus-5-5` | Vertex model id for the fixer and the reviewer |

Every action is pinned to a commit SHA: claude-code-action `4411a9e9…` (v1 = v1.0.290), checkout v4.2.2,
setup-node v4.4.0, cache v4.2.3, upload-artifact v4.6.2, download-artifact v4.3.0, google auth v2.1.10, and
harden-runner v2.12.0. Update a pin only in a PR you review.

**Egress firewall.** Every job runs `step-security/harden-runner` with `egress-policy: block`. A job reaches only
GitHub, the artifact/cache stores, and whatever else it needs:
- npm and Prisma, for jobs that install;
- the Vertex and Google token endpoints, plus the Claude Code installer hosts, for the Claude jobs;
- the queue host, for jobs that call the app;
- `api.telegram.org`, only for jobs that send a note.

On the first real run, open the run's harden-runner insights. If an install was blocked, add that host in a
reviewed PR. Never switch the policy to `audit`.

## 4. What you get on your phone

| Message | What it means | What the app records |
|---|---|---|
| "Ops fix ready for your approval" | The reviewer said APPROVE, the cause is proven, and the workflow's own proof is OK: the test fails on the old code and passes on the fix | `OPENED` + PR link |
| "Ops fix needs your choice (draft PR...)" | Two rounds did not settle the review, or no apps/api spec could prove it. The draft PR lays out both options. Pick one, or close it | `DRAFT` + PR link |
| "Ops fix: no PR opened": REVIEW_REJECTED | The fix hid the symptom, made a forbidden change, or touched a forbidden path. Needs your action | `REVIEW_REJECTED` + reason |
| "Ops fix: no PR opened": CAUSE_UNPROVEN | The evidence did not prove the cause, or no change was made. Goes back to diagnosis | `CAUSE_UNPROVEN` + reason |
| "Ops fix worker failed" | A worker fault, or reporting to the app failed. The item is parked for 7 days | nothing (parked) |
| "Ops fix merged" | Merged in the closed window and the image build started. The VPS deploys it | `MERGED` |

A PR that touches trading/exit/order/risk code is labelled `trading-code`. That covers the module paths
exit-authority, trade-sentinel, sentinel-executor, signal-trader, desk-manager, trade-engine, auto-execution,
trade-core, auto-trade, exit-discipline, exit-noise, trade-tracker, entry-engine and paper-sentinel, plus any path
segment containing `risk`. Such a PR may never change a number, limit, size, threshold or the hold list.

## 5. How to approve (GitHub app on the phone)

1. Open the PR link from Telegram (or GitHub app → Pull requests).
2. Read **Review - verdict**, the options table, and **Proof**.
3. Files changed → Review → **Approve** → Submit, signed in as `OPS_FIX_APPROVER`. The approval counts only for
   the head commit you approved. If the branch changes afterwards, approve again.
4. Do not press Merge. `ops-fix-merge` merges in the next window the app reports: 00:00-08:30 IST on trading days,
   any time on non-trading days. Before merging it:
   - rebases the PR on main in a read-only job;
   - refuses forbidden paths;
   - re-runs the touched specs;
   - re-checks the window right before the merge;
   - checks main has not moved since the test, then squash-merges.

   It re-checks the window once more before it starts the API image build, and the merge to main is the deploy.
5. To refuse a PR, close it. The app marks the incident `OWNER_REJECTED`.

**The merge-time spec run is the only test gate before the deploy.** The repo has no PR CI. That run covers only
the specs next to the files the PR touches. A PR with no runnable apps/api spec is never auto-merged; if you
tested it yourself, merge it by hand.

If a PR gets the `ops-fix-blocked` label, read the comment on it, fix or close the PR, and remove the label so the
merge workflow tries again. The label goes on for:
- a rebase conflict;
- a red spec after the rebase;
- a forbidden path;
- no runnable spec;
- GitHub refusing the merge.

## 6. How to pause

- **Stop new fixes:** GitHub → Actions → `ops-fix` → "..." → **Disable workflow**.
- **Stop merges:** Actions → `ops-fix-merge` → **Disable workflow**. Approved PRs then wait.
- **Stop everything at once:** do any one of these:
  - delete the `OPS_FIX_TOKEN` secret;
  - unset `OPS_FIX_APPROVER` (stops merges);
  - set `OPS_FIX_CLOUDFLARE_MAIN_ONLY` to anything but `true`.
- **Stop the app serving the queue:** remove `OPS_FIX_TOKEN_SHA256` from `api.env` and recreate the API. Both
  routes then answer 404.
- **Retry a parked item now:** Actions → Caches → delete the `ops-fix-skips-*` entries.

## 7. Safety rails the workflows enforce

- Claude runs only in jobs with `contents: read`. Checkout never saves credentials. Claude is denied reads of
  `gha-creds-*` and the runner's temp directory.
- Every job runs the ops-fix scripts from a copy taken from the pristine base commit (`main` for merges), made
  before any patch is applied. A fix cannot change the rules that judge it.
- The patch is built from an explicit list of changed files. A fix is rejected whatever the review says if it
  touches any of these paths:
  - `.github/`, `.claude/`, `scripts/ops-fix/`, any `CLAUDE.md`;
  - env files, key or credential files, `gha-creds*`;
  - `.json` outside `apps/`.

  The publish job re-derives the file list from the patch itself before it pushes.
- Proof, verdict and publish each run on a fresh runner that Claude never touched. The proof runs jest with a
  minimal environment and no secrets.
- The write token appears in exactly one step: the push of the `ops-fix/*` branch and PR creation. The merge
  workflow's write job runs no PR code.
- At most 2 rounds per item, one item per run, one merge per run.
