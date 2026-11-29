#!/usr/bin/env node
// Ops-fix worker routing (spec docs/superpowers/specs/2026-11-29-ops-manager-design.md §6):
// which queue item to work on, the branch it gets, and what a review verdict means for the PR.
//
// CLI (used by .github/workflows/ops-fix.yml; every command writes its results to GITHUB_OUTPUT):
//   node pick-item.mjs pick <queue.json> <skips.json> <item-out.json>   -> found, id, branch, severity, fingerprint
//   node pick-item.mjs decide <OPS_FIX_REVIEW.json> <round> <changed-files.txt>  -> action, verdict, trading
//   node pick-item.mjs skip <skips.json> <fingerprint> <id> <verdict>   record a no-PR outcome
//   node pick-item.mjs trading <changed-files.txt>                       -> trading=true|false

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SEVERITY_ORDER = Object.freeze(['TRADING', 'DATA', 'HYGIENE']);
export const VERDICTS = Object.freeze(['APPROVE', 'BETTER_FIX', 'NEEDS_TEST', 'REJECT', 'CAUSE_UNPROVEN']);
export const MAX_ROUNDS = 2;
/** A no-PR outcome (REJECT / CAUSE_UNPROVEN / error) parks the same item+diagnosis this long. */
export const SKIP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A worker fault (action failed, unusable review) parks the item only this long, then it is retried. */
export const ERROR_SKIP_TTL_MS = 6 * 60 * 60 * 1000;
const WORKER_FAULTS = new Set(['ERROR', 'INVALID_REVIEW', 'REVIEWER_EDITED']);

const TRADING_MODULES =
  /(^|\/)modules\/(exit-authority|trade-sentinel|sentinel-executor|signal-trader|desk-manager|trade-engine|auto-execution|trade-core)\//;
/** The worker may never change its own rails: workflows, skills, repo instructions. */
const FORBIDDEN_PATHS = /^(\.github\/|\.claude\/|CLAUDE\.md$)/;

/** Same item + same diagnosis -> same fingerprint; a re-diagnosis gives a new one (and a new attempt). */
export function itemFingerprint(item) {
  const basis = JSON.stringify({ id: item?.id ?? null, diagnosis: item?.diagnosis ?? null });
  return createHash('sha256').update(basis).digest('hex').slice(0, 16);
}

/** Live skip entries (younger than SKIP_TTL_MS). */
export function liveSkips(skips, now = Date.now()) {
  const entries = Array.isArray(skips?.entries) ? skips.entries : [];
  return entries.filter(
    (e) =>
      e &&
      typeof e.fingerprint === 'string' &&
      now - Date.parse(e.at) < (WORKER_FAULTS.has(e.verdict) ? ERROR_SKIP_TTL_MS : SKIP_TTL_MS),
  );
}

/**
 * First item without a prUrl (and not parked by a recent no-PR outcome), in severity order
 * TRADING > DATA > HYGIENE; queue order is kept inside one severity. Unknown severity sorts last.
 */
export function pickItem(items, { skips, now = Date.now() } = {}) {
  const parked = new Set(liveSkips(skips, now).map((e) => e.fingerprint));
  const rank = (s) => {
    const i = SEVERITY_ORDER.indexOf(s);
    return i === -1 ? SEVERITY_ORDER.length : i;
  };
  const candidates = (Array.isArray(items) ? items : [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item && item.id && !item.prUrl && !parked.has(itemFingerprint(item)));
  candidates.sort((a, b) => rank(a.item.severity) - rank(b.item.severity) || a.index - b.index);
  return candidates[0]?.item ?? null;
}

/** `ops-fix/<item-id>`; characters git refs refuse (e.g. the ':' in `ticket:<key>`) become '-'. */
export function branchFor(id) {
  const slug = String(id)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 100);
  if (!slug) throw new Error(`item id ${JSON.stringify(id)} gives an empty branch name`);
  return `ops-fix/${slug}`;
}

/** True when the diff touches a trading module or any risk file -> PR label `trading-code`. */
export function touchesTradingCode(paths) {
  return paths.some((p) => {
    const n = String(p).replace(/\\/g, '/');
    const base = n.split('/').pop() ?? '';
    return TRADING_MODULES.test(n) || /risk/i.test(base);
  });
}

export function forbiddenPaths(paths) {
  return paths.map((p) => String(p).replace(/\\/g, '/')).filter((p) => FORBIDDEN_PATHS.test(p));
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
 * What the worker does after review round `round` (1-based):
 *   PR_READY  - APPROVE: PR opened ready for the owner
 *   REDO      - BETTER_FIX / NEEDS_TEST inside the round limit: fixer redoes with the review attached
 *   PR_DRAFT  - BETTER_FIX / NEEDS_TEST after MAX_ROUNDS: draft PR with both options laid out
 *   NO_PR     - REJECT (-> owner action) / CAUSE_UNPROVEN (-> back to diagnosis) / unusable output
 */
export function decide(review, round, { changedFiles = [] } = {}) {
  const errs = reviewErrors(review);
  if (errs.length) return { action: 'NO_PR', verdict: 'INVALID_REVIEW', reason: `review output unusable: ${errs.join('; ')}` };
  const forbidden = forbiddenPaths(changedFiles);
  if (forbidden.length) {
    return { action: 'NO_PR', verdict: 'REJECT', reason: `fix touches the worker's own rails: ${forbidden.join(', ')}` };
  }
  if (changedFiles.length === 0) {
    return { action: 'NO_PR', verdict: 'CAUSE_UNPROVEN', reason: `no code change was made. ${review.reason}` };
  }
  // An APPROVE with an unproven cause contradicts step 1 of the skill: treat it as unproven.
  if (review.verdict === 'APPROVE' && review.causeProven !== true) {
    return { action: 'NO_PR', verdict: 'CAUSE_UNPROVEN', reason: `approved but cause not proven. ${review.reason}` };
  }
  switch (review.verdict) {
    case 'APPROVE':
      return { action: 'PR_READY', verdict: 'APPROVE', reason: review.reason };
    case 'BETTER_FIX':
    case 'NEEDS_TEST':
      return round < MAX_ROUNDS
        ? { action: 'REDO', verdict: review.verdict, reason: review.reason }
        : { action: 'PR_DRAFT', verdict: review.verdict, reason: review.reason };
    default:
      return { action: 'NO_PR', verdict: review.verdict, reason: review.reason };
  }
}

function setOutput(name, value) {
  const v = String(value ?? '').replace(/[\r\n]+/g, ' ');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${v}\n`);
  console.log(`${name}=${v}`);
}

function readJson(path, fallback) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function readLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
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
  if (cmd === 'decide') {
    const [reviewPath, round, filesPath] = a;
    const changedFiles = readLines(filesPath);
    const d = decide(readJson(reviewPath, null), Number(round), { changedFiles });
    setOutput('action', d.action);
    setOutput('verdict', d.verdict);
    setOutput('reason', d.reason.slice(0, 500));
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
  throw new Error('usage: pick-item.mjs pick|decide|skip|trading ...');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`::error::${err?.message ?? err}`);
    process.exit(1);
  }
}
