#!/usr/bin/env node
// Ops-fix worker routing (spec docs/superpowers/specs/2026-11-29-ops-manager-design.md §6):
// which queue item to work on, the branch it gets, which paths a fix may touch, and what a
// review verdict + the workflow's own proof mean for the PR.
//
// The workflows run a copy of this file taken from the pristine base commit (never the patched tree).
//
// CLI (results go to GITHUB_OUTPUT and stdout):
//   pick <queue.json> <skips.json> <item-out.json>        -> found, id, branch, severity, fingerprint
//   classify <porcelain-z-file> <allowed.txt> <refused.txt>  split `git status --porcelain -z` paths
//   check-paths <changed.txt>                               -> refused=<n>, refused_list=...
//   decide <review.json> <round> <changed.txt> <proof> <edited> <refused.txt>
//                                                           -> action, verdict, reason, report, trading
//   skip <skips.json> <fingerprint> <id> <verdict>          park an item (worker fault / failed POST)
//   trading <changed.txt>                                   -> trading=true|false

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SEVERITY_ORDER = Object.freeze(['TRADING', 'DATA', 'HYGIENE']);
export const VERDICTS = Object.freeze(['APPROVE', 'BETTER_FIX', 'NEEDS_TEST', 'REJECT', 'CAUSE_UNPROVEN']);
/** Queue prStates that mean "the worker already gave its answer for this diagnosis". */
export const ANSWERED_STATES = Object.freeze(['REVIEW_REJECTED', 'CAUSE_UNPROVEN']);
export const MAX_ROUNDS = 2;
/** Parks an item+diagnosis after a worker fault or a failed status POST. */
export const SKIP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const TRADING_MODULES = [
  'exit-authority', 'trade-sentinel', 'sentinel-executor', 'signal-trader', 'desk-manager', 'trade-engine',
  'auto-execution', 'trade-core', 'auto-trade', 'exit-discipline', 'exit-noise', 'trade-tracker',
  'entry-engine', 'paper-sentinel',
];
const TRADING_RE = new RegExp(`(^|/)modules/(${TRADING_MODULES.join('|')})(/|$)`);

const norm = (p) => String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');

/** Why a path may not be in an ops-fix diff, or null when it may. */
export function refusedReason(path) {
  const p = norm(path);
  const base = p.split('/').pop() ?? '';
  if (!p) return null;
  if (/^(\.github|\.claude|scripts\/ops-fix)(\/|$)/.test(p)) return 'worker rails (.github/.claude/scripts/ops-fix)';
  if (/(^|\/)CLAUDE\.md$/.test(p)) return 'repo instructions (CLAUDE.md)';
  if (/^gha-creds/i.test(base)) return 'cloud credentials file';
  if (/\.(pem|p12|pfx|key|keystore|jks)$/i.test(base)) return 'key material';
  if (/(credential|secret|service[-_]?account|private[-_]?key)/i.test(base)) return 'credential-like file name';
  if (/\.json$/i.test(base) && !p.startsWith('apps/')) return 'JSON outside apps/ (key-like)';
  if (/(^|\/)\.env(\.|$)/.test(p)) return 'env file';
  return null;
}

export function refusedPaths(paths) {
  return paths.map(norm).filter(Boolean).map((p) => ({ path: p, reason: refusedReason(p) })).filter((r) => r.reason);
}

/** True when the diff touches a trading module or any path segment containing `risk`. */
export function touchesTradingCode(paths) {
  return paths.map(norm).some((p) => TRADING_RE.test(p) || p.split('/').some((seg) => /risk/i.test(seg)));
}

/** Same item + same diagnosis -> same fingerprint; a re-diagnosis gives a new one. */
export function itemFingerprint(item) {
  const basis = JSON.stringify({ id: item?.id ?? null, diagnosis: item?.diagnosis ?? null });
  return createHash('sha256').update(basis).digest('hex').slice(0, 16);
}

export function liveSkips(skips, now = Date.now()) {
  const entries = Array.isArray(skips?.entries) ? skips.entries : [];
  return entries.filter((e) => e && typeof e.fingerprint === 'string' && now - Date.parse(e.at) < SKIP_TTL_MS);
}

/**
 * First item with no prUrl, not already answered (REVIEW_REJECTED / CAUSE_UNPROVEN) and not parked,
 * in severity order TRADING > DATA > HYGIENE; queue order is kept inside one severity.
 */
export function pickItem(items, { skips, now = Date.now() } = {}) {
  const parked = new Set(liveSkips(skips, now).map((e) => e.fingerprint));
  const rank = (s) => {
    const i = SEVERITY_ORDER.indexOf(s);
    return i === -1 ? SEVERITY_ORDER.length : i;
  };
  const candidates = (Array.isArray(items) ? items : [])
    .map((item, index) => ({ item, index }))
    .filter(
      ({ item }) =>
        item && item.id && !item.prUrl && !ANSWERED_STATES.includes(item.prState) && !parked.has(itemFingerprint(item)),
    );
  candidates.sort((a, b) => rank(a.item.severity) - rank(b.item.severity) || a.index - b.index);
  return candidates[0]?.item ?? null;
}

function slug(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[-.]+|[-.]+$/g, '');
}

/**
 * Collision-free branch: `ticket:<key>` -> `ops-fix/t-<key>`, other ids -> `ops-fix/i-<id>`.
 * When sanitising changed anything, a short hash of the raw id is appended so two ids never share a branch.
 */
export function branchFor(id) {
  const raw = String(id ?? '');
  const isTicket = raw.startsWith('ticket:');
  const rest = isTicket ? raw.slice('ticket:'.length) : raw;
  const s = slug(rest).slice(0, 80);
  if (!s) throw new Error(`item id ${JSON.stringify(id)} gives an empty branch name`);
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `ops-fix/${isTicket ? 't' : 'i'}-${s}${s === rest ? '' : `-${hash}`}`;
}

/** Validates the fix-review output schema (.claude/skills/ops-fix-review/SKILL.md). Returns error strings. */
export function reviewErrors(review) {
  const errs = [];
  if (!review || typeof review !== 'object') return ['review is not a JSON object'];
  for (const k of ['problem', 'context', 'chosen', 'reason']) {
    if (typeof review[k] !== 'string' || !review[k].trim()) errs.push(`${k} must be a non-empty string`);
  }
  if (typeof review.causeProven !== 'boolean') errs.push('causeProven must be true or false');
  if (!Array.isArray(review.alternatives) || review.alternatives.length < 2) {
    errs.push('alternatives must have at least 2 rows');
  } else if (review.alternatives.some((r) => !r || typeof r.option !== 'string' || !r.option.trim())) {
    errs.push('every alternatives row needs an option');
  }
  if (!VERDICTS.includes(review.verdict)) errs.push(`verdict must be one of ${VERDICTS.join('|')}`);
  return errs;
}

/**
 * What the worker does after review round `round` (1-based). `proof` is the workflow's own measurement
 * (proof.mjs): OK | NO_RUNNABLE_SPEC | FAILS_ON_FIX | PASSES_ON_OLD_CODE | OLD_CODE_SUITE_ERROR | ...
 *   PR_READY - APPROVE with a proven cause and PROOF=OK
 *   REDO     - BETTER_FIX / NEEDS_TEST / APPROVE without PROOF=OK, inside the round limit
 *   PR_DRAFT - the same after MAX_ROUNDS, or APPROVE with no runnable spec (owner must test)
 *   NO_PR    - report REVIEW_REJECTED or CAUSE_UNPROVEN to the app; report null = worker fault (park)
 */
export function decide(review, round, { changedFiles = [], proof = '', edited = false, refused = [] } = {}) {
  const fault = (verdict, reason) => ({ action: 'NO_PR', verdict, reason, report: null });
  const rejected = (reason) => ({ action: 'NO_PR', verdict: 'REJECT', reason, report: 'REVIEW_REJECTED' });
  const unproven = (reason) => ({ action: 'NO_PR', verdict: 'CAUSE_UNPROVEN', reason, report: 'CAUSE_UNPROVEN' });
  const redoOrDraft = (verdict, reason) =>
    round < MAX_ROUNDS ? { action: 'REDO', verdict, reason, report: null } : { action: 'PR_DRAFT', verdict, reason, report: null };

  if (edited) return fault('REVIEWER_EDITED', 'the reviewer changed files; review discarded');
  const bad = [
    ...refused.map((p) => ({ path: norm(p), reason: refusedReason(p) ?? 'refused by the worker' })),
    ...refusedPaths(changedFiles),
  ];
  if (bad.length) {
    return rejected(`forbidden path(s) in the fix: ${[...new Set(bad.map((b) => `${b.path} (${b.reason})`))].join(', ')}`);
  }
  const errs = reviewErrors(review);
  if (errs.length) return fault('INVALID_REVIEW', `review output unusable: ${errs.join('; ')}`);
  if (changedFiles.length === 0) return unproven(`no code change was made. ${review.reason}`);
  if (review.verdict === 'APPROVE' && review.causeProven !== true) return unproven(`approved but cause not proven. ${review.reason}`);
  if (review.verdict === 'REJECT') return rejected(review.reason);
  if (review.verdict === 'CAUSE_UNPROVEN') return unproven(review.reason);
  if (review.verdict === 'APPROVE') {
    if (proof === 'OK') return { action: 'PR_READY', verdict: 'APPROVE', reason: review.reason, report: null };
    if (proof === 'NO_RUNNABLE_SPEC') {
      return {
        action: 'PR_DRAFT',
        verdict: 'APPROVE',
        reason: `no runnable apps/api spec - the owner must test this by hand; it can never auto-merge. ${review.reason}`,
        report: null,
      };
    }
    return redoOrDraft('NEEDS_TEST', `workflow proof is ${proof || 'missing'} (needs: fails on old code, passes on the fix). ${review.reason}`);
  }
  return redoOrDraft(review.verdict, review.reason);
}

function setOutput(name, value) {
  const v = String(value ?? '').replace(/[\r\n]+/g, ' ');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${v}\n`);
  console.log(`${name}=${v}`);
}

function readJson(path, fallback) {
  if (!path || !existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

export function readLines(path) {
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/).map(norm).filter(Boolean);
}

/** Paths from `git status --porcelain=v1 -z --untracked-files=all` (no renames: nothing is staged yet). */
export function porcelainPaths(z) {
  return String(z)
    .split('\0')
    .filter((e) => e.length > 3)
    .map((e) => norm(e.slice(3)));
}

/** Paths from `git apply --numstat` output ("added<TAB>deleted<TAB>path"). */
export function numstatPaths(text) {
  return String(text)
    .split(/\r?\n/)
    .map((l) => l.split('\t'))
    .filter((c) => c.length >= 3)
    .map((c) => norm(c.slice(2).join('\t')));
}

function main(argv) {
  const [cmd, ...a] = argv;
  if (cmd === 'pick') {
    const [queuePath, skipsPath, outPath] = a;
    const queue = readJson(queuePath, null);
    if (!queue || !Array.isArray(queue.items)) throw new Error('queue file unreadable');
    const item = pickItem(queue.items, { skips: readJson(skipsPath, { entries: [] }) });
    if (!item) return setOutput('found', 'false');
    writeFileSync(outPath, JSON.stringify(item, null, 2));
    setOutput('found', 'true');
    setOutput('id', item.id);
    setOutput('branch', branchFor(item.id));
    setOutput('severity', item.severity ?? '');
    setOutput('fingerprint', itemFingerprint(item));
    return;
  }
  if (cmd === 'classify') {
    const [zPath, allowedPath, refusedPath] = a;
    const paths = porcelainPaths(readFileSync(zPath, 'utf8'));
    const refused = paths.filter((p) => refusedReason(p));
    const allowed = paths.filter((p) => !refusedReason(p));
    writeFileSync(allowedPath, allowed.join('\n') + (allowed.length ? '\n' : ''));
    writeFileSync(refusedPath, refused.join('\n') + (refused.length ? '\n' : ''));
    setOutput('changed', allowed.length);
    setOutput('refused', refused.length);
    return;
  }
  if (cmd === 'numstat') {
    // numstat <numstat.txt> <changed-out.txt>
    const paths = numstatPaths(readFileSync(a[0], 'utf8'));
    writeFileSync(a[1], paths.join('\n') + (paths.length ? '\n' : ''));
    setOutput('changed', paths.length);
    return;
  }
  if (cmd === 'check-paths') {
    const bad = refusedPaths(readLines(a[0]));
    setOutput('refused', bad.length);
    setOutput('refused_list', bad.map((b) => `${b.path} (${b.reason})`).join(', '));
    return;
  }
  if (cmd === 'decide') {
    const [reviewPath, round, filesPath, proof, edited, refusedPath] = a;
    const changedFiles = readLines(filesPath);
    const d = decide(readJson(reviewPath, null), Number(round), {
      changedFiles,
      proof: proof ?? '',
      edited: edited === 'true',
      refused: readLines(refusedPath),
    });
    setOutput('action', d.action);
    setOutput('verdict', d.verdict);
    setOutput('reason', d.reason.slice(0, 600));
    setOutput('report', d.report ?? '');
    setOutput('trading', String(touchesTradingCode(changedFiles)));
    return;
  }
  if (cmd === 'skip') {
    const [skipsPath, fingerprint, id, verdict] = a;
    const entries = liveSkips(readJson(skipsPath, { entries: [] }));
    entries.push({ fingerprint, id, verdict, at: new Date().toISOString() });
    writeFileSync(skipsPath, JSON.stringify({ entries }, null, 2));
    return;
  }
  if (cmd === 'trading') {
    setOutput('trading', String(touchesTradingCode(readLines(a[0]))));
    return;
  }
  throw new Error('usage: pick-item.mjs pick|classify|numstat|check-paths|decide|skip|trading ...');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`::error::${err?.message ?? err}`);
    process.exit(1);
  }
}
