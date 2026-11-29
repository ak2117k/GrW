#!/usr/bin/env node
// Ops manager code-fix queue client (spec docs/superpowers/specs/2026-11-29-ops-manager-design.md §6).
//
// Talks to the two token-guarded API routes (Task 7):
//   GET  <base>/api/ops-manager/code-fix-queue           -> { mergeWindowOpen, items: [...] }
//   POST <base>/api/ops-manager/code-fix-queue/:id/status   { prState, prUrl, reason? }
//     prState: OPENED|APPROVED|MERGED|CLOSED|DRAFT (with prUrl) or REVIEW_REJECTED|CAUSE_UNPROVEN
//     (prUrl null, reason = the reviewer's reason). The last two need Task 7 to accept them.
//
// The bearer token (OPS_FIX_TOKEN) is read from the environment only, sent in the
// Authorization header only, and scrubbed from every message this script prints.
//
// CLI (used by .github/workflows/ops-fix*.yml):
//   node queue-client.mjs get <out.json>                 write the queue to a file
//   node queue-client.mjs status <id> <state> <prUrl|-> [reason]   report a state (exit 1 on failure)
//   node queue-client.mjs merge-gate <queue.json>        print open=true|false (+ GITHUB_OUTPUT)
//   node queue-client.mjs gate-live                      re-fetch the queue now, then the same gate

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const QUEUE_PATH = '/api/ops-manager/code-fix-queue';
export const PR_STATES = Object.freeze(['OPENED', 'APPROVED', 'MERGED', 'CLOSED', 'DRAFT']);
/** Review outcomes with no PR (prUrl null): the app moves the item to OWNER_ACTION / back to diagnosis. */
export const VERDICT_STATES = Object.freeze(['REVIEW_REJECTED', 'CAUSE_UNPROVEN']);
export const STATUS_STATES = Object.freeze([...PR_STATES, ...VERDICT_STATES]);
const TIMEOUT_MS = 30_000;

/** Replaces every non-empty secret in `text` with `***`. */
export function redact(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) out = out.split(s).join('***');
  }
  return out;
}

function baseUrl(base) {
  const b = String(base ?? '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//.test(b)) throw new Error('OPS_API_BASE_URL must be an https:// URL');
  return b;
}

async function call({ base, token, path, method = 'GET', body, fetchImpl = fetch }) {
  if (!token) throw new Error('OPS_FIX_TOKEN is not set');
  const url = `${baseUrl(base)}${path}`;
  try {
    const res = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  } catch (err) {
    throw new Error(redact(err?.message ?? err, [token]));
  }
}

/** GET the queue; validates its shape so a wrong route never looks like an empty queue. */
export async function fetchQueue({ base, token, fetchImpl }) {
  const q = await call({ base, token, path: QUEUE_PATH, fetchImpl });
  if (typeof q?.mergeWindowOpen !== 'boolean' || !Array.isArray(q?.items)) {
    throw new Error('queue response has no boolean mergeWindowOpen / items array');
  }
  return q;
}

/**
 * POST one state. PR states need a prUrl; REVIEW_REJECTED / CAUSE_UNPROVEN carry prUrl null and the
 * reviewer's reason (clipped to 2000 chars).
 */
export async function postStatus({ base, token, id, prState, prUrl, reason, fetchImpl }) {
  if (!STATUS_STATES.includes(prState)) throw new Error(`prState must be one of ${STATUS_STATES.join('|')}`);
  if (!id) throw new Error('item id is required');
  const url = prUrl && prUrl !== '-' ? prUrl : null;
  if (PR_STATES.includes(prState) && !url) throw new Error(`${prState} needs a prUrl`);
  const body = { prState, prUrl: url };
  if (VERDICT_STATES.includes(prState)) body.reason = String(reason ?? '').slice(0, 2000);
  return call({ base, token, path: `${QUEUE_PATH}/${encodeURIComponent(id)}/status`, method: 'POST', body, fetchImpl });
}

/**
 * Merge gate: merges happen only when the app says every venue is closed.
 * Anything but an explicit `mergeWindowOpen === true` refuses (fail closed).
 */
export function mergeGate(queue) {
  if (queue?.mergeWindowOpen === true) return { open: true, reason: 'merge window open (every venue closed)' };
  if (queue?.mergeWindowOpen === false) return { open: false, reason: 'merge window closed (a venue is open or opens soon)' };
  return { open: false, reason: 'merge window unknown (queue missing mergeWindowOpen) - refusing' };
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function main(argv) {
  const [cmd, ...args] = argv;
  const base = process.env.OPS_API_BASE_URL;
  const token = process.env.OPS_FIX_TOKEN;
  if (token && process.env.GITHUB_ACTIONS === 'true') console.log(`::add-mask::${token}`);
  if (cmd === 'get') {
    const q = await fetchQueue({ base, token });
    writeFileSync(args[0], JSON.stringify(q));
    console.log(`queue: ${q.items.length} item(s), mergeWindowOpen=${q.mergeWindowOpen}`);
    return;
  }
  if (cmd === 'status') {
    const [id, prState, prUrl, reason] = args;
    await postStatus({ base, token, id, prState, prUrl, reason });
    console.log(`status ${id} -> ${prState}`);
    return;
  }
  if (cmd === 'gate-live') {
    // Re-fetch and re-check right before an irreversible step; any failure -> closed.
    let gate;
    try {
      gate = mergeGate(await fetchQueue({ base, token }));
    } catch (err) {
      gate = { open: false, reason: `queue unreachable: ${redact(err?.message ?? err, [token])}` };
    }
    console.log(`open=${gate.open} (${gate.reason})`);
    setOutput('open', String(gate.open));
    return;
  }
  if (cmd === 'merge-gate') {
    const gate = mergeGate(JSON.parse(readFileSync(args[0], 'utf8')));
    console.log(`open=${gate.open} (${gate.reason})`);
    setOutput('open', String(gate.open));
    return;
  }
  throw new Error('usage: queue-client.mjs get <out> | status <id> <prState> <prUrl> | merge-gate <queue.json>');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`::error::${redact(err?.message ?? err, [process.env.OPS_FIX_TOKEN])}`);
    process.exit(1);
  });
}
