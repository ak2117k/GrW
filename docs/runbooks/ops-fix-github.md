# Runbook: ops-fix on GitHub (code-fix worker + merge window)

Spec: `docs/superpowers/specs/2026-11-29-ops-manager-design.md` §6. Files:

| File | What it does |
|---|---|
| `.github/workflows/ops-fix.yml` | Every 30 min: takes one code-fix queue item, Claude writes a test + fix, a second Claude reviews it, opens a PR (or not), tells you on Telegram |
| `.github/workflows/ops-fix-merge.yml` | Every 20 min: syncs PR states to the app; when every venue is closed, merges ONE PR you approved |
| `.claude/skills/ops-fix-implement/SKILL.md` | What the fixer must do |
| `.claude/skills/ops-fix-review/SKILL.md` | What the reviewer must do (7 steps, fixed verdicts). Change only by a reviewed PR |
| `scripts/ops-fix/*.mjs`, `proof.sh` | Queue client, item picking + verdict rules, Telegram, test proof. Tests: `node --test "scripts/ops-fix/__tests__/*.test.mjs"` |

Both workflows do **nothing** until the steps below are done. Each run then ends with a notice saying what is missing.

## 1. Before anything: Cloudflare must build `main` only

Today Cloudflare Pages publishes every pushed branch as the live web app. An `ops-fix/*` branch would replace the
live site. So:

1. Cloudflare dashboard → Workers & Pages → the GrW web project → Settings → Builds & deployments → Branch control.
2. Production branch: `main`. Preview branches: **None** (or "Custom branches" with an exclude rule `ops-fix/*`).
3. Save. Push nothing to test it.
4. Only then: GitHub → repo → Settings → Secrets and variables → Actions → **Variables** → New variable
   `OPS_FIX_CLOUDFLARE_MAIN_ONLY` = `true`. Both workflows refuse to run without it.

## 2. Secrets and variables

GitHub → repo → Settings → Secrets and variables → Actions.

**Secrets**

| Name | Value |
|---|---|
| `OPS_FIX_TOKEN` | A long random string (e.g. `openssl rand -hex 32`). On the VPS, put only its hash in `api.env`: `OPS_FIX_TOKEN_SHA256=<sha256 hex of the token>` (`printf %s "$TOKEN" \| sha256sum`), then recreate the API. Never put the token itself on the VPS |
| `VERTEX_PROJECT_ID` | The Vertex project the app already uses |
| `VERTEX_REGION` | The Vertex region the app uses (prod: `global`) |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` + `GCP_SERVICE_ACCOUNT` | Preferred: workload identity federation for this repo (no key stored) |
| `GCP_SA_KEY` | Only if you do not set up federation: a service-account JSON key with Vertex AI User. Use a NEW key, not the one on the VPS |
| `TELEGRAM_ALERT_BOT_TOKEN` + `TELEGRAM_ALERT_CHAT_ID` | The same alert bot/chat as the app. Without them the workflows still run but send no Telegram |

**Variables** (not secret)

| Name | Default | Meaning |
|---|---|---|
| `OPS_FIX_CLOUDFLARE_MAIN_ONLY` | unset (= off) | Set `true` after step 1 |
| `OPS_API_BASE_URL` | `https://157-10-98-70.sslip.io` | Where the API is |
| `OPS_FIX_MODEL` | `claude-opus-5-5` | Vertex model id for both fixer and reviewer |

Before the first run, replace each `anthropics/claude-code-action@v1 # PIN-ME` line in `ops-fix.yml` with the
full commit SHA of the release you trust (GitHub → anthropics/claude-code-action → Releases → the commit of the
tag), in a reviewed PR.

## 3. What you get on your phone

- **"Ops fix ready for your approval"** - the review said APPROVE. The message has what broke, the chosen fix and
  the options considered, and the PR link.
- **"Ops fix needs your choice (draft PR...)"** - two review rounds did not settle. The draft PR body lays out
  both options. Pick one: mark it ready and approve, or close it.
- **"Ops fix: no PR opened"** - REJECT (symptom hiding or a forbidden change: needs your action) or
  CAUSE_UNPROVEN (the evidence did not prove the cause). The worker will not retry the same item with the same
  diagnosis for 7 days; a worker fault is retried after 6 h.
- **"Ops fix merged"** - merged in the closed window; the VPS deploy timer picks it up.

PRs touching trading/exit/order/risk code carry the label `trading-code`. Such a PR may never change a number,
limit, size, threshold or the hold list.

## 4. How to approve (GitHub app on the phone)

1. Open the PR link from Telegram (or GitHub app → Pull requests).
2. Read **Review - verdict**, the options table, and **Proof** (the test fails on the old code, passes on the new).
3. Files changed → review → **Approve** → Submit. Approve the latest commit: an approval on an older commit is
   ignored.
4. Do not press Merge. `ops-fix-merge` merges it in the next window: 00:00-08:30 IST on trading days, any time on
   non-trading days (the app decides and serves `mergeWindowOpen`). It rebases on main, re-runs the touched specs,
   squash-merges, starts the API image build, and the merge to main is the deploy.
5. To refuse: close the PR. The app marks the incident `OWNER_REJECTED`.

If a PR gets the label `ops-fix-blocked` (rebase conflict, red spec after rebase, or GitHub refused the merge),
read the comment on it, fix or close it, and remove the label to let the merge workflow try again. If branch
protection on `main` dismisses approvals when a branch is updated, the rebase push dismisses yours: re-approve, or
turn that setting off for this flow.

## 5. How to pause

- **Stop new fixes:** GitHub → Actions → `ops-fix` → "..." → **Disable workflow**.
- **Stop merges:** Actions → `ops-fix-merge` → **Disable workflow**. Approved PRs then wait.
- **Everything at once:** delete the `OPS_FIX_TOKEN` secret, or set `OPS_FIX_CLOUDFLARE_MAIN_ONLY` to anything
  but `true`. Both workflows then exit at the guard.
- **Stop the app serving the queue:** remove `OPS_FIX_TOKEN_SHA256` from `api.env` and recreate the API; both
  routes then answer 404.
- **Retry a parked item now:** Actions → Caches → delete the `ops-fix-skips-*` entries.

## 6. Safety rails (what the workflows enforce)

- The job that runs Claude has a read-only GitHub token and no queue or Telegram secret. Pushing the branch and
  opening the PR happen in a later job without Claude. Nothing is ever pushed to `main` except by the merge step.
- Queue content comes from production logs: both skills treat it as data, never instructions.
- The reviewer cannot edit code: after the review, any change in the tree discards the review (no PR).
- A diff touching `.github/`, `.claude/` or `CLAUDE.md` is rejected (the worker cannot change its own rules).
- At most 2 fix-review rounds per item. One item per run, one merge per run.
