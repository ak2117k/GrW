#!/usr/bin/env node
// Ops-fix worker routing (spec docs/superpowers/specs/2026-11-29-ops-manager-design.md §6):
// which queue item to work on, the branch it gets, which paths a fix may touch, and what a
// review verdict + the workflow's own proof mean for the PR.
//
// The workflows run a copy of this file taken from the pristine base commit (never the patched tree).
//
// Path lists are passed as JSON arrays (never newline text) and always produced from NUL-separated
// git output (-z), so no file name can smuggle a separator.
//
// CLI (results go to GITHUB_OUTPUT and stdout):
//   pick <queue.json> <faults.ndjson> <item-out.json>     -> found, id, branch, severity, fingerprint
//   classify <porcelain-z> <allowed.nul> <refused.json>   split `git status --porcelain=v1 -z` paths
//   numstat <numstat-z> <changed.json>                    paths from `git apply --numstat -z`
//   zpaths <name-only-z> <changed.json>                   paths from `git diff -z --name-only`
//   check-paths <changed.json>                            -> refused=<n>, refused_list=...
//   decide <review.json> <round> <changed.json> <proof> <edited> <refused.json>
//                                                         -> action, verdict, reason, report, trading
//   fault <out.json> <fingerprint> <id> <verdict>         one worker-fault record (uploaded as an artifact)
//   trading <changed.json>                                -> trading=true|false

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

/** No trimming or rewriting: a path is checked exactly as git reported it. */
const norm = (p) => String(p ?? '').replace(/^\.\//, '');

/** Why a path may not be in an ops-fix diff, or null when it may. */
export function refusedReason(path) {
  const raw = String(path ?? '');
  if (!raw) return null;
  // Non-ASCII, control characters, a git-quoted name, backslashes or edge spaces: never accepted, since
  // the same name can be spelled or displayed in more than one way.
  if (/[^\x20-\x7e]/.test(raw)) return 'non-ASCII or control character in the path';
  if (raw.startsWith('"')) return 'quoted path';
  if (raw.includes('\\')) return 'backslash in the path';
  if (raw !== raw.trim()) return 'leading or trailing space in the path';
  const p = norm(raw);
  const base = p.split('/').pop() ?? '';
  if (/^(\.github|scripts\/ops-fix)(\/|$)/.test(p) || /(^|\/)\.claude(\/|$)/.test(p)) return 'worker rails (.github/.claude/scripts/ops-fix)';
  if (/^CLAUDE.*\.md$/i.test(base)) return 'Claude instructions (CLAUDE*.md)';
  if (/^\.mcp\.json$/i.test(base)) return 'MCP server config (.mcp.json)';
  if (/^gha-creds/i.test(base)) return 'cloud credentials file';
  if (/\.(pem|p12|pfx|key|keystore|jks)$/i.test(base)) return 'key material';
  if (/(credential|secret|service[-_]?account|private[-_]?key)/i.test(base)) return 'credential-like file name';
  if (/\.json$/i.test(base) && !p.startsWith('apps/')) return 'JSON outside apps/ (key-like)';
  if (/(^|\/)\.env(\.|$)/.test(p)) return 'env file';
  return null;
}

export function refusedPaths(paths) {
  return paths
    .map((p) => String(p ?? ''))
    .filter((p) => p.length > 0)
    .map((p) => ({ path: p, reason: refusedReason(p) }))
    .filter((r) => r.reason);
}

/** A path rendered safely for a message (JSON-escaped when it is not plain ASCII). */
const show = (p) => (/^[\x21-\x7e]+$/.test(p) ? p : JSON.stringify(p));

/** True when the diff touches a trading module or any path segment containing `risk`. */
export function touchesTradingCode(paths) {
  return paths.map(norm).some((p) => TRADING_RE.test(p) || p.split('/').some((seg) => /risk/i.test(seg)));
}

/** Same item + same diagnosis -> same fingerprint; a re-diagnosis gives a new one. */
export function itemFingerprint(item) {
  const basis = JSON.stringify({ id: item?.id ?? null, diagnosis: item?.diagnosis ?? null });
  return createHash('sha256').update(basis).digest('hex').slice(0, 16);
}

/**
 * Worker-fault records from earlier runs: one JSON object per line (the `fault.json` of each
 * `ops-fix-fault` artifact, read with `unzip -p`, never extracted). Parsed as data only; junk is dropped.
 */
export function parseFaults(ndjson) {
  const out = [];
  for (const line of String(ndjson ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v.fingerprint === 'string' && /^[0-9a-f]{16}$/.test(v.fingerprint) && typeof v.at === 'string') {
        out.push({ fingerprint: v.fingerprint, at: v.at, verdict: String(v.verdict ?? '') });
      }
    } catch {
      /* not JSON: ignore */
    }
  }
  return out;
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
    return rejected(`forbidden path(s) in the fix: ${[...new Set(bad.map((b) => `${show(b.path)} (${b.reason})`))].join(', ')}`);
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

/** A JSON array of path strings; anything else is an error (fail closed), a missing file is []. */
export function readPathList(path) {
  if (!path || !existsSync(path)) return [];
  const v = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(v) || v.some((p) => typeof p !== 'string')) throw new Error(`${path}: not a JSON array of strings`);
  return v;
}

/** Paths from `git status --porcelain=v1 -z --untracked-files=all` (no renames: nothing is staged yet). */
export function porcelainPaths(z) {
  return String(z)
    .split('\0')
    .filter((e) => e.length > 3)
    .map((e) => e.slice(3));
}

/** Paths from `git apply --numstat -z` ("added<TAB>deleted<TAB>path<NUL>"; patches are made with --no-renames). */
export function numstatZPaths(z) {
  return String(z)
    .split('\0')
    .filter((e) => e.length > 0)
    .map((e) => {
      const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(e);
      if (!m || !m[3]) throw new Error(`unexpected numstat entry ${JSON.stringify(e.slice(0, 80))}`);
      return m[3];
    });
}

/** Paths from `git diff -z --name-only`. */
export function zPaths(z) {
  return String(z).split('\0').filter((e) => e.length > 0);
}

function main(argv) {
  const [cmd, ...a] = argv;
  if (cmd === 'pick') {
    const [queuePath, faultsPath, outPath] = a;
    const queue = readJson(queuePath, null);
    if (!queue || !Array.isArray(queue.items)) throw new Error('queue file unreadable');
    const item = pickItem(queue.items, { skips: { entries: parseFaults(existsSync(faultsPath) ? readFileSync(faultsPath, 'utf8') : '') } });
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
    // NUL-separated for `git add --pathspec-from-file --pathspec-file-nul`.
    writeFileSync(allowedPath, allowed.map((p) => `${p}\0`).join(''));
    writeFileSync(refusedPath, JSON.stringify(refused));
    setOutput('changed', allowed.length);
    setOutput('refused', refused.length);
    return;
  }
  if (cmd === 'numstat' || cmd === 'zpaths') {
    const z = readFileSync(a[0], 'utf8');
    const paths = cmd === 'numstat' ? numstatZPaths(z) : zPaths(z);
    writeFileSync(a[1], JSON.stringify(paths));
    setOutput('changed', paths.length);
    return;
  }
  if (cmd === 'check-paths') {
    const bad = refusedPaths(readPathList(a[0]));
    setOutput('refused', bad.length);
    setOutput('refused_list', bad.map((b) => `${show(b.path)} (${b.reason})`).join(', '));
    return;
  }
  if (cmd === 'decide') {
    const [reviewPath, round, filesPath, proof, edited, refusedPath] = a;
    const changedFiles = readPathList(filesPath);
    const d = decide(readJson(reviewPath, null), Number(round), {
      changedFiles,
      proof: proof ?? '',
      edited: edited === 'true',
      refused: readPathList(refusedPath),
    });
    setOutput('action', d.action);
    setOutput('verdict', d.verdict);
    setOutput('reason', d.reason.slice(0, 600));
    setOutput('report', d.report ?? '');
    setOutput('trading', String(touchesTradingCode(changedFiles)));
    return;
  }
  if (cmd === 'fault') {
    const [outPath, fingerprint, id, verdict] = a;
    writeFileSync(outPath, JSON.stringify({ fingerprint, id, verdict, at: new Date().toISOString() }));
    return;
  }
  if (cmd === 'trading') {
    setOutput('trading', String(touchesTradingCode(readPathList(a[0]))));
    return;
  }
  throw new Error('usage: pick-item.mjs pick|classify|numstat|zpaths|check-paths|decide|fault|trading ...');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`::error::${err?.message ?? err}`);
    process.exit(1);
  }
}
