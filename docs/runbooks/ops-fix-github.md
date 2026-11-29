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

## 0. Before enabling: this repo is public

On a public repo anyone can read the PR bodies and workflow logs, and any GitHub user can download the artifacts.
The queue items carry production evidence: numbers, log lines, the diagnosis, the files involved. Pick one of
these before you turn ops-fix on:

1. **Make the repo private** (Settings → General → Danger zone → Change visibility), then set the variable
   `OPS_FIX_PUBLIC_SAFE` = `false` to get full PR bodies and 14-day artifacts.
2. **Keep it public, with evidence out of GitHub.** This is the default: `OPS_FIX_PUBLIC_SAFE` unset or `true`.
   - The PR body carries only the incident id, the contract, a clipped cause summary, the verdict, the chosen
     option, the option names and the PROOF line.
   - It carries no numbers, logs, evidence, fixer summary or full review. The Telegram note never carries raw
     numbers, logs or evidence either.
   - Every artifact holding item data (the item, the patch, the review, the proof) is kept for 1 day.
   - Some things still become public: the code diff itself (including any prod-shaped values the fixer wrote into
     a test), the PR title (which holds the cause summary), and the Claude step logs. The action does not print
     full output by default.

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
| `OPS_FIX_PUBLIC_SAFE` | unset (= `true`) | See section 0. Set to `false` only once the repo is private |

Every action is pinned to a commit SHA: claude-code-action `4411a9e9…` (v1 = v1.0.290), checkout v4.2.2,
setup-node v4.4.0, upload-artifact v4.6.2, download-artifact v4.3.0, google auth v2.1.10, and
harden-runner v2.12.0. Update a pin only in a PR you review.

**Egress firewall.** Every job runs `step-security/harden-runner` with `egress-policy: block`. A job reaches only
GitHub, the artifact store, and whatever else it needs:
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
| "Ops fix worker failed" | A worker fault, or reporting to the app failed. An `ops-fix-fault` artifact makes later runs skip the item (same diagnosis) for 7 days | nothing |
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
4. Do not press Merge. `ops-fix-merge` merges in the next window the app reports: 00:15-08:00 IST on trading days,
   any time on non-trading days. Before merging it:
   - rebases the PR on main in a read-only job;
   - refuses forbidden paths;
   - re-runs the touched specs;
   - re-checks the window, and that your latest review is still APPROVED on the current head, right before
     the merge;
   - checks main has not moved since the test, then squash-merges.

   It re-checks the window once more before it starts the API image build, and the merge to main is the deploy.
5. To refuse a PR, close it. The app marks the incident `OWNER_REJECTED`.

**Your approval is the only hard gate.** PROOF, and the merge-time spec run, are *quality* gates, not security
gates. The tests the fix brings run inside the job that measures them, so a hostile test could fake its own
result. Read the diff before you approve.

**The merge-time spec run is the only test gate before the deploy.** The repo has no PR CI, and that run covers
only the apps/api specs next to the files the PR touches. A PR that touches `apps/web` (or anything else outside
apps/api) is tested only through whichever apps/api specs it also touches. It still auto-merges once you approve
it, as long as one runnable apps/api spec exists and passes; nothing tests the web part. A PR with no runnable
apps/api spec is never auto-merged; if you tested it yourself, merge it by hand.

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
- **Retry a skipped item now:** worker faults are kept as `ops-fix-fault` artifacts (7-day retention). Delete
  them under the failed run's Artifacts. Items the review answered (REVIEW_REJECTED / CAUSE_UNPROVEN) are skipped
  by their app state. They come back when the app re-diagnoses them or clears that state.

## 6a. Recommended (owner action, not relied on): a ruleset on `main`

The workflows do not depend on this, but it adds a second wall. GitHub → Settings → Rules → Rulesets → New
branch ruleset → target `main`:
- **Restrict updates / pushes:** add a bypass for your own account (you and your sessions push `main` directly)
  and none for `github-actions[bot]`. GitHub rulesets cannot tell one workflow's GITHUB_TOKEN from another's, so
  this blocks every Actions push to main.
- Then the merge workflow's `gh pr merge` needs a bypass of its own. Either add "GitHub Actions" as a bypass actor
  only for pull-request merges (the "Pull request" bypass mode), or accept that ops-fix PRs are merged by hand.
- Do not turn on "require approvals" for the owner's own direct pushes; it would block your normal deploys.

If this cannot be expressed in your plan's ruleset options, skip it. The rails in section 7 still hold.

## 7. Safety rails the workflows enforce

- Claude runs only in jobs with `contents: read`. Checkout never saves credentials. Claude is denied reads of
  `gha-creds-*` and the runner's temp directory.
- In every step that runs an ops-fix script, the script is first written fresh from the pinned base commit with
  `git show <base>:scripts/ops-fix/<file>` (`main` for merges). Artifacts are only data (JSON, patch, text) and
  are downloaded before that. A fix cannot change the rules that judge it.
- No workflow in this repo reads or writes the GitHub Actions cache (`actions/cache` or docker `type=gha`). This
  matters because not restoring a cache is not enough: any job on `main` can still write a cache entry that a
  later job restores. That includes the ops-fix jobs where Claude-written code runs. The API image
  (`api-image.yml`) therefore uses a GHCR registry cache (`grw-api:buildcache`), which only that job can write: it
  is the only one with `packages: write`. A test fails if `type=gha` or `actions/cache` appears in any workflow.
- Worker-fault records are small JSON artifacts. A record counts only if it comes from a run of `ops-fix.yml` on
  `main`. The next run reads each one with `unzip -p` and `JSON.parse`, and never extracts it to disk.
- Every git command in the workflows runs hardened, both after Claude or PR code has run and everywhere else:
  - no hooks and no fsmonitor;
  - no pager and no external diff;
  - no global or system git config, and no replace refs;
  - `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG*` and the object-directory variables are removed
    from the environment.
- The reviewer has **no shell and no git**: its tools are Read, Glob, Grep, and Write for `./OPS_FIX_REVIEW.json`
  only. Before the reviewer starts, a trusted step renders the diff (`.ops-fix/diff.patch`) and the history,
  patches and blame of the touched files (`.ops-fix/log.txt`). `.git/**` and `~/**` are denied to both Claudes.
  After the review the workflow checks that:
  - the tree and HEAD are unchanged;
  - `.git/config`, `.git/info/exclude` and `~/.gitconfig` hash the same as before.

  Any difference discards the review.
- `sudo` is disabled (harden-runner) wherever Claude or PR code runs.
- The patch is built from an explicit list of changed files, always from NUL-separated git output (`-z`). A fix is
  rejected whatever the review says if it touches any of these paths:
  - `.github/`, any `.claude/` directory, `scripts/ops-fix/`, any `CLAUDE*.md` (including `CLAUDE.local.md`),
    any `.mcp.json`;
  - env files, key or credential files, `gha-creds*`;
  - `.json` outside `apps/`;
  - any path with non-ASCII or control characters, a backslash, edge spaces, or a leading `"`.

  The publish job re-derives the file list from the patch itself (`git apply --numstat -z`) before it pushes.
- Proof, verdict and publish each run on a fresh runner that Claude never touched. The proof runs jest with a
  minimal environment and no secrets.
- The write token appears in exactly one step: the push of the `ops-fix/*` branch and PR creation. The merge
  workflow's write job runs no PR code.
- At most 2 rounds per item, one item per run, one merge per run.
