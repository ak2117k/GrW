#!/usr/bin/env node
// Telegram note to the owner from the ops-fix workflows (spec §6 "Handling the verdict":
// the problem, the chosen option and the alternatives considered, in plain words).
//
// The bot token comes from TELEGRAM_ALERT_BOT_TOKEN, is masked in the Actions log
// (::add-mask::), is put only in the request URL, and is scrubbed from any error.
// Missing token/chat id -> the note is skipped (workflows stay inert until secrets exist).
// A failed send never fails the workflow: it is a warning.
//
// CLI: node notify.mjs <kind> [--item item.json] [--review OPS_FIX_REVIEW.json] [--pr <url>] [--reason <text>] [--verdict <v>]
//   node notify.mjs marker < body.md                       item id from a PR body's ops-fix-item marker
//   kind: PR_READY | PR_DRAFT | NO_PR | MERGED | ERROR
//   node notify.mjs title --item item.json                 PR title to stdout
//   node notify.mjs body --item .. --review .. --summary .. --proof .. [--draft] [--trading]   PR body to stdout

import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TELEGRAM_MAX = 4096;

const HEADLINES = {
  PR_READY: 'Ops fix ready for your approval',
  PR_DRAFT: 'Ops fix needs your choice (draft PR, review not settled after 2 rounds)',
  NO_PR: 'Ops fix: no PR opened',
  MERGED: 'Ops fix merged (deploys with main)',
  ERROR: 'Ops fix worker failed',
};

export function redact(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) if (typeof s === 'string' && s.length > 0) out = out.split(s).join('***');
  return out;
}

function clip(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** Plain-text message (no parse mode, so no escaping), never longer than TELEGRAM_MAX. */
export function buildMessage({ kind, item = null, review = null, prUrl = '', reason = '', verdict: finalVerdict = '' }) {
  /** The worker's final verdict (e.g. a forbidden-path REJECT) wins over the reviewer's. */
  const verdict = finalVerdict || review?.verdict || '';
  const lines = [HEADLINES[kind] ?? `Ops fix: ${kind}`];
  if (item) lines.push(`Check: ${clip(item.contractId ?? item.id, 120)} (${item.severity ?? '?'})`);
  const problem = review?.problem || item?.diagnosis?.cause || item?.purpose;
  if (problem) lines.push('', `What broke: ${clip(problem, 900)}`);
  if (review?.chosen) lines.push('', `Chosen fix: ${clip(review.chosen, 700)}`);
  const alts = Array.isArray(review?.alternatives) ? review.alternatives : [];
  if (alts.length) {
    lines.push('', 'Options considered:');
    for (const a of alts.slice(0, 5)) {
      const note = [a.correctness, a.liveTradingRisk && `live-trading risk: ${a.liveTradingRisk}`].filter(Boolean).join('; ');
      lines.push(`- ${clip(a.option, 200)}${note ? ` (${clip(note, 200)})` : ''}`);
    }
  }
  if (review?.verdict) lines.push('', `Review: ${review.verdict}${review.reason ? ` - ${clip(review.reason, 600)}` : ''}`);
  if (reason) lines.push('', `Why: ${clip(reason, 600)}`);
  if (kind === 'NO_PR' && verdict === 'REJECT') lines.push('Marked for your action in the app (REVIEW_REJECTED); the worker will not retry it.');
  if (kind === 'NO_PR' && verdict === 'CAUSE_UNPROVEN') lines.push('Sent back to diagnosis for more evidence (CAUSE_UNPROVEN).');
  if (prUrl) lines.push('', `PR: ${prUrl}`);
  if (kind === 'PR_READY' || kind === 'PR_DRAFT') lines.push('Approve it in the GitHub app; it merges only when every venue is closed.');
  let text = lines.join('\n');
  if (text.length > TELEGRAM_MAX) {
    const tail = prUrl ? `\n…\nPR: ${prUrl}` : '\n…';
    text = text.slice(0, TELEGRAM_MAX - tail.length) + tail;
  }
  return text;
}

/** Marker the merge workflow reads to map a PR back to its queue item. */
export const ITEM_MARKER = (id) => `<!-- ops-fix-item: ${String(id).replace(/-->/g, '')} -->`;

/** Reads the item id back from a PR body; tolerant of spacing. Null when there is no marker. */
export function parseItemMarker(body) {
  const m = /<!--\s*ops-fix-item:\s*(\S(?:.*?\S)?)\s*-->/.exec(String(body ?? ''));
  return m ? m[1] : null;
}

export function prTitle(item) {
  return clip(`fix(ops): ${item?.contractId ?? item?.id} - ${item?.diagnosis?.cause ?? item?.purpose ?? 'health contract red'}`, 120);
}

function cell(s) {
  return String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

/**
 * PR body. `id` (the item pick chose) builds the marker, never the artifact's own id.
 * publicSafe (default; the repo is public): only the incident id, contract, a clipped cause summary, the
 * verdict, the chosen option, the option names and the PROOF line. No fixer summary, review prose, proof
 * output, numbers, logs or evidence.
 */
export function buildPrBody({ item, review, summary = '', proof = '', draft = false, trading = false, id, publicSafe = true }) {
  const alts = Array.isArray(review?.alternatives) ? review.alternatives : [];
  const itemId = id ?? item?.id;
  const head = [
    ITEM_MARKER(itemId),
    draft
      ? '> **Draft:** the review did not settle after 2 rounds, or no spec could prove it. Pick an option or close it.'
      : '> Reviewed by the ops-fix-review skill. Approve on GitHub to merge in the next all-venues-closed window.',
    trading ? '> **trading-code:** touches trading/exit/order/risk code. No numeric limit, size, threshold or hold-list change is allowed.' : '',
    `**Queue item:** \`${clip(itemId, 120)}\` · contract \`${clip(item?.contractId ?? '-', 120)}\` · severity ${clip(item?.severity ?? '-', 20)}`,
  ];
  if (publicSafe) {
    const proofLine = String(proof).split('\n').reverse().find((l) => /^PROOF=/.test(l.trim())) ?? 'PROOF=?';
    return [
      ...head,
      `**Cause (summary):** ${clip(item?.diagnosis?.cause ?? item?.purpose ?? '-', 300)}`,
      `**Review verdict:** \`${clip(review?.verdict ?? '?', 20)}\` · cause proven: ${review?.causeProven === true ? 'yes' : 'no'} · ${clip(proofLine, 80)}`,
      `**Chosen:** ${clip(review?.chosen ?? '-', 600)}`,
      `**Options considered:** ${alts.map((a) => clip(a?.option, 120)).join(' / ') || '-'}`,
      '_Public repo: numbers, logs, evidence, the fixer summary and the full review are kept out of this PR. They are in the app incident and the Telegram note._',
    ].filter(Boolean).join('\n\n').slice(0, 20000);
  }
  const parts = [
    ...head.slice(0, 1),
    draft
      ? '> **Draft:** the review did not settle after 2 rounds. Both options are laid out below; pick one.'
      : '> Reviewed by the ops-fix-review skill. Approve on GitHub to merge in the next all-venues-closed window.',
    trading ? '> **trading-code:** touches trading/exit/order/risk code. No numeric limit, size, threshold or hold-list change is allowed.' : '',
    `**Queue item:** \`${clip(itemId, 120)}\` · contract \`${item?.contractId ?? '-'}\` · severity ${item?.severity ?? '-'}`,
    '## Fix (from the fixer)',
    summary.trim() || '_no OPS_FIX_SUMMARY.md written_',
    `## Review - verdict \`${review?.verdict ?? '?'}\``,
    `**Problem:** ${review?.problem ?? '-'}`,
    `**Context:** ${review?.context ?? '-'}`,
    `**Cause proven:** ${review?.causeProven === true ? 'yes' : 'no'}`,
    '| Option | Correctness | Size | Live-trading risk | Covers siblings |',
    '|---|---|---|---|---|',
    ...alts.map((a) => `| ${cell(a.option)} | ${cell(a.correctness)} | ${cell(a.size)} | ${cell(a.liveTradingRisk)} | ${cell(a.coversSiblings)} |`),
    `**Chosen:** ${review?.chosen ?? '-'}`,
    `**Reason:** ${review?.reason ?? '-'}`,
    '## Proof (run by the workflow)',
    '```',
    clip(proof, 6000) || 'no proof output',
    '```',
    '## Evidence from the app',
    '```json',
    JSON.stringify({ numbers: item?.numbers, diagnosis: item?.diagnosis, evidence: item?.evidence, files: item?.files }, null, 2).slice(0, 20000),
    '```',
  ];
  return parts.filter(Boolean).join('\n\n').slice(0, 60000);
}

/** Sends one message. Returns { sent, reason }; never throws, never returns the token. */
export async function sendTelegram({ token, chatId, text, fetchImpl = fetch }) {
  if (!token || !chatId) return { sent: false, reason: 'TELEGRAM_ALERT_BOT_TOKEN / TELEGRAM_ALERT_CHAT_ID not set - skipped' };
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return { sent: false, reason: redact(`telegram HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`, [token]) };
    return { sent: true, reason: 'sent' };
  } catch (err) {
    return { sent: false, reason: redact(`telegram send failed: ${err?.message ?? err}`, [token]) };
  }
}

function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function readJson(path) {
  if (!path || !existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function readText(path) {
  return path && existsSync(path) ? readFileSync(path, 'utf8') : '';
}

async function main(argv) {
  const [kind, ...args] = argv;
  if (kind === 'marker') {
    // PR body on stdin -> item id on stdout (empty when absent)
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    process.stdout.write(parseItemMarker(Buffer.concat(chunks).toString('utf8')) ?? '');
    return;
  }
  if (kind === 'title') {
    process.stdout.write(prTitle(readJson(argValue(args, '--item'))));
    return;
  }
  if (kind === 'body') {
    process.stdout.write(
      buildPrBody({
        item: readJson(argValue(args, '--item')),
        review: readJson(argValue(args, '--review')),
        summary: readText(argValue(args, '--summary')),
        proof: readText(argValue(args, '--proof')),
        draft: args.includes('--draft'),
        trading: args.includes('--trading'),
        id: argValue(args, '--id'),
        publicSafe: args.includes('--public-safe'),
      }),
    );
    return;
  }
  const token = process.env.TELEGRAM_ALERT_BOT_TOKEN;
  if (token && process.env.GITHUB_ACTIONS === 'true') console.log(`::add-mask::${token}`);
  const text = buildMessage({
    kind,
    item: readJson(argValue(args, '--item')),
    review: readJson(argValue(args, '--review')),
    prUrl: argValue(args, '--pr') ?? '',
    reason: argValue(args, '--reason') ?? '',
    verdict: argValue(args, '--verdict') ?? '',
  });
  const r = await sendTelegram({ token, chatId: process.env.TELEGRAM_ALERT_CHAT_ID, text });
  console.log(r.sent ? 'telegram: sent' : `::warning::${r.reason}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((err) => {
    console.log(`::warning::notify failed: ${redact(err?.message ?? err, [process.env.TELEGRAM_ALERT_BOT_TOKEN])}`);
  });
}
