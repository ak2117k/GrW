// Run: node --test scripts/ops-fix/__tests__
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { branchFor, decide, itemFingerprint, pickItem, reviewErrors, touchesTradingCode } from '../pick-item.mjs';
import { buildMessage, buildPrBody, sendTelegram, TELEGRAM_MAX } from '../notify.mjs';
import { fetchQueue, mergeGate, postStatus } from '../queue-client.mjs';

const TOKEN = '123456789:AAFakeBotTokenThatMustNeverPrint';
const OPS_TOKEN = 'ops-fix-bearer-secret-value';

const goodReview = (over = {}) => ({
  problem: 'hub candles missing for NIFTY since 09:30',
  context: 'hub-candle-fixup reads the wrong session key; runs in market hours',
  causeProven: true,
  alternatives: [
    { option: 'fix the key at the writer', correctness: 'removes cause', liveTradingRisk: 'low' },
    { option: 'fix at the reader', correctness: 'leaves sibling readers broken', liveTradingRisk: 'low' },
  ],
  chosen: 'fix the key at the writer',
  verdict: 'APPROVE',
  reason: 'root fix with a prod-shaped failing test',
  ...over,
});

// ---------- pick-item ----------

test('pick: severity order TRADING > DATA > HYGIENE, queue order kept inside a severity', () => {
  const items = [
    { id: 'h1', severity: 'HYGIENE' },
    { id: 'd1', severity: 'DATA' },
    { id: 'd2', severity: 'DATA' },
    { id: 't1', severity: 'TRADING' },
    { id: 't2', severity: 'TRADING' },
  ];
  assert.equal(pickItem(items).id, 't1');
  assert.equal(pickItem(items.filter((i) => i.severity !== 'TRADING')).id, 'd1');
  assert.equal(pickItem([{ id: 'h1', severity: 'HYGIENE' }]).id, 'h1');
});

test('pick: items that already have a prUrl are skipped', () => {
  const items = [
    { id: 't1', severity: 'TRADING', prUrl: 'https://github.com/o/r/pull/7' },
    { id: 'd1', severity: 'DATA' },
  ];
  assert.equal(pickItem(items).id, 'd1');
  assert.equal(pickItem([items[0]]), null);
  assert.equal(pickItem([]), null);
});

test('pick: an item parked by a recent no-PR outcome is skipped until its diagnosis changes or the park expires', () => {
  const item = { id: 't1', severity: 'TRADING', diagnosis: { cause: 'a' } };
  const now = Date.parse('2026-11-29T00:00:00Z');
  const skips = { entries: [{ fingerprint: itemFingerprint(item), id: 't1', at: '2026-11-28T00:00:00Z' }] };
  assert.equal(pickItem([item], { skips, now }), null);
  const rediagnosed = { ...item, diagnosis: { cause: 'b' } };
  assert.equal(pickItem([rediagnosed], { skips, now }).id, 't1');
  const later = Date.parse('2026-12-10T00:00:00Z');
  assert.equal(pickItem([item], { skips, now: later }).id, 't1');
});

test('branch: ops-fix/<item-id>, ref-unsafe characters replaced', () => {
  assert.equal(branchFor('3f2a-uuid'), 'ops-fix/3f2a-uuid');
  assert.equal(branchFor('ticket:EXIT_LATE'), 'ops-fix/ticket-EXIT_LATE');
  assert.throws(() => branchFor(':::'));
});

test('trading-code label: trading modules and any risk file', () => {
  assert.equal(touchesTradingCode(['apps/api/src/modules/trade-sentinel/services/x.ts']), true);
  assert.equal(touchesTradingCode(['apps/api/src/modules/desk-manager/a.ts']), true);
  assert.equal(touchesTradingCode(['apps/api/src/common/risk-limits.ts']), true);
  assert.equal(touchesTradingCode(['apps/api/src/modules/news/news.service.ts']), false);
});

// ---------- verdict handling ----------

test('decide: APPROVE -> ready PR; BETTER_FIX/NEEDS_TEST redo once then draft; REJECT/CAUSE_UNPROVEN -> no PR', () => {
  const files = ['apps/api/src/modules/news/a.ts'];
  assert.equal(decide(goodReview(), 1, { changedFiles: files }).action, 'PR_READY');
  assert.equal(decide(goodReview({ verdict: 'BETTER_FIX' }), 1, { changedFiles: files }).action, 'REDO');
  assert.equal(decide(goodReview({ verdict: 'NEEDS_TEST' }), 2, { changedFiles: files }).action, 'PR_DRAFT');
  assert.equal(decide(goodReview({ verdict: 'REJECT' }), 1, { changedFiles: files }).action, 'NO_PR');
  assert.equal(decide(goodReview({ verdict: 'CAUSE_UNPROVEN', causeProven: false }), 1, { changedFiles: files }).action, 'NO_PR');
});

test('decide: fail closed on bad schema, empty diff, unproven APPROVE, or edits to the worker rails', () => {
  const files = ['apps/api/src/modules/news/a.ts'];
  assert.equal(decide({ verdict: 'APPROVE' }, 1, { changedFiles: files }).verdict, 'INVALID_REVIEW');
  assert.equal(decide(goodReview(), 1, { changedFiles: [] }).action, 'NO_PR');
  assert.equal(decide(goodReview({ causeProven: false }), 1, { changedFiles: files }).verdict, 'CAUSE_UNPROVEN');
  const r = decide(goodReview(), 1, { changedFiles: [...files, '.claude/skills/ops-fix-review/SKILL.md'] });
  assert.equal(r.action, 'NO_PR');
  assert.equal(r.verdict, 'REJECT');
  assert.ok(reviewErrors(goodReview({ alternatives: [{ option: 'only one' }] })).length > 0);
});

// ---------- notify ----------

test('notify: message is at most 4096 chars and keeps the PR link', () => {
  const huge = 'x'.repeat(20_000);
  const review = goodReview({ problem: huge, chosen: huge, reason: huge, alternatives: Array(9).fill({ option: huge }) });
  const msg = buildMessage({ kind: 'PR_READY', item: { id: 'i', contractId: huge, severity: 'DATA' }, review, prUrl: 'https://github.com/o/r/pull/9', reason: huge });
  assert.ok(msg.length <= TELEGRAM_MAX, `length ${msg.length}`);
  assert.ok(msg.includes('https://github.com/o/r/pull/9'));
  assert.ok(msg.includes('Options considered'));
});

test('notify: token goes only in the URL and is masked in every failure message', async () => {
  let seen;
  const ok = await sendTelegram({
    token: TOKEN,
    chatId: '42',
    text: 'hi',
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: true, text: async () => '{}' };
    },
  });
  assert.equal(ok.sent, true);
  assert.ok(seen.url.includes(TOKEN));
  assert.ok(!seen.init.body.includes(TOKEN));

  const thrown = await sendTelegram({
    token: TOKEN,
    chatId: '42',
    text: 'hi',
    fetchImpl: async (url) => {
      throw new Error(`connect ECONNRESET ${url}`);
    },
  });
  assert.equal(thrown.sent, false);
  assert.ok(!thrown.reason.includes(TOKEN));
  assert.ok(thrown.reason.includes('***'));

  const bad = await sendTelegram({
    token: TOKEN,
    chatId: '42',
    text: 'hi',
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => `bad token ${TOKEN}` }),
  });
  assert.ok(!bad.reason.includes(TOKEN));

  const none = await sendTelegram({ token: '', chatId: '42', text: 'hi', fetchImpl: async () => assert.fail('must not send') });
  assert.equal(none.sent, false);
});

test('pr body: carries the item marker the merge workflow reads, and the alternatives table', () => {
  const body = buildPrBody({ item: { id: 'ticket:K1', contractId: 'hub-candles', severity: 'DATA' }, review: goodReview(), draft: true, trading: true });
  assert.match(body, /<!-- ops-fix-item: ticket:K1 -->/);
  assert.match(body, /\| fix the key at the writer \|/);
  assert.match(body, /Draft/);
  assert.match(body, /trading-code/);
});

test('park: a worker fault is retried after 6 h, a REJECT stays parked for days', () => {
  const item = { id: 'x', severity: 'DATA' };
  const fp = itemFingerprint(item);
  const now = Date.parse('2026-11-29T12:00:00Z');
  const at = '2026-11-29T05:00:00Z'; // 7 h ago
  assert.equal(pickItem([item], { skips: { entries: [{ fingerprint: fp, verdict: 'ERROR', at }] }, now })?.id, 'x');
  assert.equal(pickItem([item], { skips: { entries: [{ fingerprint: fp, verdict: 'REJECT', at }] }, now }), null);
});

// ---------- queue client / merge gate ----------

test('merge gate refuses when mergeWindowOpen=false (and when it is missing)', () => {
  assert.equal(mergeGate({ mergeWindowOpen: false, items: [] }).open, false);
  assert.equal(mergeGate({ items: [] }).open, false);
  assert.equal(mergeGate({ mergeWindowOpen: 'true', items: [] }).open, false);
  assert.equal(mergeGate(null).open, false);
  assert.equal(mergeGate({ mergeWindowOpen: true, items: [] }).open, true);
});

test('queue client: bearer header only, status body has only prState+prUrl, token scrubbed from errors', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, text: async () => JSON.stringify({ mergeWindowOpen: false, items: [] }) };
  };
  const q = await fetchQueue({ base: 'https://api.example/', token: OPS_TOKEN, fetchImpl });
  assert.equal(q.mergeWindowOpen, false);
  assert.equal(calls[0].url, 'https://api.example/api/ops-manager/code-fix-queue');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${OPS_TOKEN}`);
  assert.ok(!calls[0].url.includes(OPS_TOKEN));

  await postStatus({ base: 'https://api.example', token: OPS_TOKEN, id: 'ticket:K1', prState: 'OPENED', prUrl: 'https://github.com/o/r/pull/1', fetchImpl });
  assert.equal(calls[1].url, 'https://api.example/api/ops-manager/code-fix-queue/ticket%3AK1/status');
  assert.deepEqual(JSON.parse(calls[1].init.body), { prState: 'OPENED', prUrl: 'https://github.com/o/r/pull/1' });
  await assert.rejects(postStatus({ base: 'https://api.example', token: OPS_TOKEN, id: 'x', prState: 'REJECTED', fetchImpl }));

  const failing = async () => ({ ok: false, status: 401, text: async () => `nope ${OPS_TOKEN}` });
  await assert.rejects(fetchQueue({ base: 'https://api.example', token: OPS_TOKEN, fetchImpl: failing }), (e) => !e.message.includes(OPS_TOKEN));
  const wrongShape = async () => ({ ok: true, text: async () => '{"items":[]}' });
  await assert.rejects(fetchQueue({ base: 'https://api.example', token: OPS_TOKEN, fetchImpl: wrongShape }));
  await assert.rejects(fetchQueue({ base: 'http://api.example', token: OPS_TOKEN, fetchImpl }));
});

// ---------- workflow files parse and keep their safety rails ----------

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

async function loadYaml(rel) {
  const { default: yaml } = await import('js-yaml').catch(() => ({ default: null }));
  const text = readFileSync(join(root, rel), 'utf8');
  return { text, doc: yaml ? yaml.load(text) : null };
}

test('workflows: valid YAML, schedules, concurrency, inert without OPS_FIX_TOKEN', async () => {
  const fix = await loadYaml('.github/workflows/ops-fix.yml');
  const merge = await loadYaml('.github/workflows/ops-fix-merge.yml');
  assert.ok(fix.doc && merge.doc, 'js-yaml must be installed (repo root pnpm install) to parse the workflows');
  {
    assert.equal(fix.doc.on.schedule[0].cron, '*/30 * * * *');
    assert.equal(fix.doc.concurrency.group, 'ops-fix');
    assert.equal(merge.doc.on.schedule[0].cron, '*/20 * * * *');
    assert.deepEqual(merge.doc.permissions, { contents: 'write', 'pull-requests': 'write', actions: 'write' });
    // The job that runs Claude never holds a write token.
    assert.equal(fix.doc.jobs.fix.permissions.contents, 'read');
  }
  for (const w of [fix.text, merge.text]) {
    assert.match(w, /OPS_FIX_TOKEN/);
    assert.doesNotMatch(w, /echo\s+"?\$\{?(OPS_FIX_TOKEN|TELEGRAM_ALERT_BOT_TOKEN|GCP_SA_KEY)/);
  }
});
