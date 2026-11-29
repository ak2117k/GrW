// Run: node --test "scripts/ops-fix/__tests__/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  branchFor, decide, itemFingerprint, numstatZPaths, parseFaults, pickItem, porcelainPaths, refusedPaths, reviewErrors,
  touchesTradingCode, zPaths,
} from '../pick-item.mjs';
import { buildMessage, buildPrBody, parseItemMarker, sendTelegram, TELEGRAM_MAX } from '../notify.mjs';
import { fetchQueue, mergeGate, postStatus } from '../queue-client.mjs';
import { evaluateProof, evaluateSpecs, isTestPath, specsFor } from '../proof.mjs';

const TOKEN = '123456789:AAFakeBotTokenThatMustNeverPrint';
const OPS_TOKEN = 'ops-fix-bearer-secret-value';
const SRC = ['apps/api/src/modules/news/a.ts'];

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

// ---------- pick ----------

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

test('pick: items with a prUrl, or already answered REVIEW_REJECTED / CAUSE_UNPROVEN, are skipped', () => {
  const items = [
    { id: 't1', severity: 'TRADING', prUrl: 'https://github.com/o/r/pull/7' },
    { id: 't2', severity: 'TRADING', prState: 'REVIEW_REJECTED', prUrl: null },
    { id: 't3', severity: 'TRADING', prState: 'CAUSE_UNPROVEN' },
    { id: 'd1', severity: 'DATA' },
  ];
  assert.equal(pickItem(items).id, 'd1');
  assert.equal(pickItem(items.slice(0, 3)), null);
  assert.equal(pickItem([]), null);
});

test('pick: a parked item is skipped until its diagnosis changes or 7 days pass', () => {
  const item = { id: 't1', severity: 'TRADING', diagnosis: { cause: 'a' } };
  const now = Date.parse('2026-11-29T00:00:00Z');
  const skips = { entries: [{ fingerprint: itemFingerprint(item), id: 't1', verdict: 'ERROR', at: '2026-11-28T00:00:00Z' }] };
  assert.equal(pickItem([item], { skips, now }), null);
  assert.equal(pickItem([{ ...item, diagnosis: { cause: 'b' } }], { skips, now }).id, 't1');
  assert.equal(pickItem([item], { skips, now: Date.parse('2026-12-06T00:00:01Z') }).id, 't1');
});

test('branch: ticket ids -> ops-fix/t-<key>, others -> ops-fix/i-<id>, sanitised ids get a hash (collision-free)', () => {
  assert.equal(branchFor('3f2a-uuid'), 'ops-fix/i-3f2a-uuid');
  assert.equal(branchFor('ticket:EXIT_LATE'), 'ops-fix/t-EXIT_LATE');
  assert.notEqual(branchFor('ticket:a'), branchFor('a'));
  assert.notEqual(branchFor('ticket:a b'), branchFor('ticket:a-b'));
  assert.match(branchFor('ticket:a b'), /^ops-fix\/t-a-b-[0-9a-f]{8}$/);
  assert.throws(() => branchFor(':::'));
});

// ---------- paths ----------

test('trading-code label: full module path list and any risk path segment', () => {
  for (const m of ['trade-sentinel', 'desk-manager', 'auto-trade', 'exit-discipline', 'exit-noise', 'trade-tracker', 'entry-engine', 'paper-sentinel']) {
    assert.equal(touchesTradingCode([`apps/api/src/modules/${m}/services/x.ts`]), true, m);
  }
  assert.equal(touchesTradingCode(['apps/api/src/common/risk-limits.ts']), true);
  assert.equal(touchesTradingCode(['apps/api/src/risk/limits/config.ts']), true);
  assert.equal(touchesTradingCode(['apps/api/src/modules/news/news.service.ts']), false);
  assert.equal(touchesTradingCode(['apps/api/src/modules/trade-sentinel-docs-x/a.ts']), false);
});

test('forbidden paths: worker rails, CLAUDE.md, credentials, key-like JSON outside apps/', () => {
  const bad = (p) => refusedPaths([p]).length === 1;
  for (const p of ['.github/workflows/x.yml', '.claude/skills/ops-fix-review/SKILL.md', 'scripts/ops-fix/pick-item.mjs',
    'CLAUDE.md', 'apps/api/CLAUDE.md', 'gha-creds-abc123.json', 'apps/api/gha-creds-1.json', 'config/sa.json',
    'deploy/key.pem', 'apps/api/src/service-account.ts', '.env', 'apps/api/.env.production']) {
    assert.ok(bad(p), p);
  }
  for (const p of ['apps/api/src/modules/news/a.ts', 'apps/api/test/fixtures/rows.json', 'apps/web/src/x.tsx', 'docs/x.md']) {
    assert.ok(!bad(p), p);
  }
});

test('forbidden paths: non-ASCII, control characters and git-quoted names are always refused', () => {
  for (const p of ['.claude/ü.json', '.github/workflows/ü.yml', 'scripts/ops-fix/ü.mjs', 'apps/api/src/ü.ts',
    '"apps/api/src/a.ts"', 'apps/api/src/a\nb.ts', 'apps/api/src/a\tb.ts', 'apps/api/src/a\u0000.ts', 'apps\\api\\a.ts',
    ' apps/api/a.ts', 'apps/api/a.ts ', 'apps/api/src/‮a.ts']) {
    assert.equal(refusedPaths([p]).length, 1, JSON.stringify(p));
  }
  const r = decide(goodReview(), 1, { changedFiles: ['.github/workflows/ü.yml'], proof: 'OK' });
  assert.equal(r.report, 'REVIEW_REJECTED');
  assert.match(r.reason, /\\u00fc|ü/);
});

test('path lists: NUL-separated porcelain, numstat -z and name-only -z; faults parsed as data only', () => {
  assert.deepEqual(porcelainPaths(' M apps/api/a.ts\0?? apps/api/b.spec.ts\0 D old.ts\0?? .claude/ü.json\0'),
    ['apps/api/a.ts', 'apps/api/b.spec.ts', 'old.ts', '.claude/ü.json']);
  assert.deepEqual(numstatZPaths('3\t1\tapps/api/a.ts\0-\t-\timg.png\0'), ['apps/api/a.ts', 'img.png']);
  assert.deepEqual(numstatZPaths('1\t0\tapps/api/a\nb.ts\0'), ['apps/api/a\nb.ts']);
  assert.throws(() => numstatZPaths('garbage\0'));
  assert.deepEqual(zPaths('apps/api/a.ts\0scripts/ops-fix/ü.mjs\0'), ['apps/api/a.ts', 'scripts/ops-fix/ü.mjs']);
  const fp = itemFingerprint({ id: 'x' });
  const faults = parseFaults(`${JSON.stringify({ fingerprint: fp, at: '2026-11-29T00:00:00Z', verdict: 'ERROR' })}\nnot json\n{"fingerprint":"../../etc","at":"x"}\n\n`);
  assert.deepEqual(faults, [{ fingerprint: fp, at: '2026-11-29T00:00:00Z', verdict: 'ERROR' }]);
});

// ---------- verdict handling ----------

test('decide: APPROVE needs PROOF=OK; otherwise another round, then a draft', () => {
  assert.equal(decide(goodReview(), 1, { changedFiles: SRC, proof: 'OK' }).action, 'PR_READY');
  const weak = decide(goodReview(), 1, { changedFiles: SRC, proof: 'PASSES_ON_OLD_CODE' });
  assert.equal(weak.action, 'REDO');
  assert.equal(weak.verdict, 'NEEDS_TEST');
  assert.equal(decide(goodReview(), 2, { changedFiles: SRC, proof: 'OLD_CODE_SUITE_ERROR' }).action, 'PR_DRAFT');
  assert.equal(decide(goodReview(), 1, { changedFiles: SRC, proof: '' }).action, 'REDO');
  const noSpec = decide(goodReview(), 1, { changedFiles: SRC, proof: 'NO_RUNNABLE_SPEC' });
  assert.equal(noSpec.action, 'PR_DRAFT');
  assert.match(noSpec.reason, /never auto-merge/);
});

test('decide: BETTER_FIX/NEEDS_TEST redo once then draft; REJECT/CAUSE_UNPROVEN report to the app', () => {
  assert.equal(decide(goodReview({ verdict: 'BETTER_FIX' }), 1, { changedFiles: SRC, proof: 'OK' }).action, 'REDO');
  assert.equal(decide(goodReview({ verdict: 'NEEDS_TEST' }), 2, { changedFiles: SRC, proof: 'OK' }).action, 'PR_DRAFT');
  const rej = decide(goodReview({ verdict: 'REJECT' }), 1, { changedFiles: SRC, proof: 'OK' });
  assert.deepEqual([rej.action, rej.report], ['NO_PR', 'REVIEW_REJECTED']);
  const cu = decide(goodReview({ verdict: 'CAUSE_UNPROVEN', causeProven: false }), 1, { changedFiles: SRC });
  assert.deepEqual([cu.action, cu.report], ['NO_PR', 'CAUSE_UNPROVEN']);
  assert.equal(decide(goodReview(), 1, { changedFiles: [], proof: 'OK' }).report, 'CAUSE_UNPROVEN');
  assert.equal(decide(goodReview({ causeProven: false }), 1, { changedFiles: SRC, proof: 'OK' }).report, 'CAUSE_UNPROVEN');
});

test('decide: forbidden paths -> REVIEW_REJECTED whatever the verdict; faults report nothing (park)', () => {
  const r = decide(goodReview(), 1, { changedFiles: [...SRC, 'scripts/ops-fix/pick-item.mjs'], proof: 'OK' });
  assert.deepEqual([r.action, r.verdict, r.report], ['NO_PR', 'REJECT', 'REVIEW_REJECTED']);
  const kept = decide(goodReview(), 1, { changedFiles: SRC, proof: 'OK', refused: ['gha-creds-x.json'] });
  assert.equal(kept.report, 'REVIEW_REJECTED');
  const inv = decide({ verdict: 'APPROVE' }, 1, { changedFiles: SRC, proof: 'OK' });
  assert.deepEqual([inv.verdict, inv.report], ['INVALID_REVIEW', null]);
  const ed = decide(goodReview(), 1, { changedFiles: SRC, proof: 'OK', edited: true });
  assert.deepEqual([ed.verdict, ed.report], ['REVIEWER_EDITED', null]);
  assert.ok(reviewErrors(goodReview({ alternatives: [{ option: 'only one' }] })).length > 0);
});

// ---------- proof ----------

const jr = (o) => ({ numTotalTests: 3, numFailedTests: 0, numFailedTestSuites: 0, numRuntimeErrorTestSuites: 0, ...o });

test('proof: OK only when the fix passes all and old code has >= 1 failed test with 0 suites failing to run', () => {
  assert.equal(evaluateProof(jr({}), jr({ numFailedTests: 1, numFailedTestSuites: 1 })), 'OK');
  assert.equal(evaluateProof(jr({}), jr({})), 'PASSES_ON_OLD_CODE');
  assert.equal(evaluateProof(jr({}), jr({ numRuntimeErrorTestSuites: 1, numFailedTestSuites: 1 })), 'OLD_CODE_SUITE_ERROR');
  assert.equal(evaluateProof(jr({ numFailedTests: 1 }), jr({ numFailedTests: 2 })), 'FAILS_ON_FIX');
  assert.equal(evaluateProof(jr({ numRuntimeErrorTestSuites: 1 }), null), 'FAILS_ON_FIX');
  assert.equal(evaluateProof(jr({ numTotalTests: 0 }), null), 'FAILS_ON_FIX');
  assert.equal(evaluateProof(null, null), 'NO_RESULT');
  assert.equal(evaluateSpecs(jr({})), 'PASS');
  assert.equal(evaluateSpecs(jr({ numRuntimeErrorTestSuites: 1 })), 'FAIL');
});

test('proof: touched specs + siblings; test files are kept on the old-code run', () => {
  const have = new Set(['apps/api/src/a.spec.ts', 'apps/api/src/b.spec.ts']);
  const exists = (p) => have.has(p);
  assert.deepEqual(specsFor(['apps/api/src/a.ts', 'apps/api/src/b.spec.ts', 'apps/api/src/c.ts', 'apps/web/x.ts'], exists), [
    'apps/api/src/a.spec.ts', 'apps/api/src/b.spec.ts',
  ]);
  assert.deepEqual(specsFor(['apps/web/src/x.ts'], exists), []);
  assert.equal(isTestPath('apps/api/src/a.spec.ts'), true);
  assert.equal(isTestPath('apps/api/src/__fixtures__/rows.json'), true);
  assert.equal(isTestPath('apps/api/src/a.ts'), false);
  assert.equal(isTestPath('packages/shared/src/x.ts'), false);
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

test('notify: the worker verdict wins in the wording (forbidden-path REJECT over a reviewer APPROVE)', () => {
  const msg = buildMessage({ kind: 'NO_PR', review: goodReview(), verdict: 'REJECT', reason: 'forbidden path' });
  assert.match(msg, /REVIEW_REJECTED/);
  assert.match(buildMessage({ kind: 'NO_PR', verdict: 'CAUSE_UNPROVEN' }), /back to diagnosis/);
});

test('notify: token goes only in the URL and is masked in every failure message', async () => {
  let seen;
  const ok = await sendTelegram({
    token: TOKEN, chatId: '42', text: 'hi',
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: true, text: async () => '{}' };
    },
  });
  assert.equal(ok.sent, true);
  assert.ok(seen.url.includes(TOKEN));
  assert.ok(!seen.init.body.includes(TOKEN));
  const thrown = await sendTelegram({ token: TOKEN, chatId: '42', text: 'hi', fetchImpl: async (url) => { throw new Error(`ECONNRESET ${url}`); } });
  assert.equal(thrown.sent, false);
  assert.ok(!thrown.reason.includes(TOKEN));
  assert.ok(thrown.reason.includes('***'));
  const bad = await sendTelegram({ token: TOKEN, chatId: '42', text: 'hi', fetchImpl: async () => ({ ok: false, status: 401, text: async () => `bad ${TOKEN}` }) });
  assert.ok(!bad.reason.includes(TOKEN));
  const none = await sendTelegram({ token: '', chatId: '42', text: 'hi', fetchImpl: async () => assert.fail('must not send') });
  assert.equal(none.sent, false);
});

test('pr body: marker the merge workflow reads (tolerant of spaces) and the alternatives table', () => {
  const body = buildPrBody({ item: { id: 'ticket:K1', contractId: 'hub-candles', severity: 'DATA' }, review: goodReview(), draft: true, trading: true, publicSafe: false });
  assert.equal(parseItemMarker(body), 'ticket:K1');
  assert.equal(parseItemMarker('x <!--ops-fix-item:abc--> y'), 'abc');
  assert.equal(parseItemMarker('<!--   ops-fix-item:   ticket:K 2   -->'), 'ticket:K 2');
  assert.equal(parseItemMarker('no marker'), null);
  assert.match(body, /\| fix the key at the writer \|/);
  assert.match(body, /Draft/);
  assert.match(body, /trading-code/);
});

test('pr body: marker comes from the picked id; public-safe body carries no numbers, logs or evidence', () => {
  const item = {
    id: 'artifact-id', contractId: 'hub-candles', severity: 'DATA', diagnosis: { cause: 'session key wrong' },
    numbers: { lagMin: 98765 }, logLines: ['SECRETLOGLINE 42'], evidence: ['EVIDENCE-ROW-7'],
  };
  const safe = buildPrBody({ item, review: goodReview(), summary: 'SUMMARY-WITH-98765', proof: 'tail\nPROOF=OK', id: 'picked-id' });
  assert.equal(parseItemMarker(safe), 'picked-id');
  for (const s of ['98765', 'SECRETLOGLINE', 'EVIDENCE-ROW-7', 'SUMMARY-WITH', 'tail']) assert.ok(!safe.includes(s), s);
  assert.match(safe, /session key wrong/);
  assert.match(safe, /PROOF=OK/);
  assert.match(safe, /fix the key at the writer/);
  const full = buildPrBody({ item, review: goodReview(), summary: 'SUMMARY-WITH-98765', proof: 'PROOF=OK', id: 'picked-id', publicSafe: false });
  assert.ok(full.includes('EVIDENCE-ROW-7') && full.includes('SUMMARY-WITH'));
  assert.equal(parseItemMarker(full), 'picked-id');
  assert.match(full, /\*\*Queue item:\*\* `picked-id`/);
  assert.ok(!full.includes('artifact-id'), 'full body never shows the artifact id');
  const tg = buildMessage({ kind: 'PR_READY', item, review: goodReview(), prUrl: 'u' });
  for (const s of ['98765', 'SECRETLOGLINE', 'EVIDENCE-ROW-7']) assert.ok(!tg.includes(s), `telegram: ${s}`);
});

test('forbidden paths: any CLAUDE*.md, any .claude/ directory, any .mcp.json', () => {
  for (const p of ['CLAUDE.local.md', 'apps/api/CLAUDE.md', 'apps/web/claude.local.md', '.mcp.json', 'apps/api/.mcp.json',
    'apps/api/.claude/settings.json', 'packages/shared/.claude/x']) {
    assert.equal(refusedPaths([p]).length, 1, p);
  }
});

// ---------- queue client / merge gate ----------

test('merge gate refuses when mergeWindowOpen=false (and when it is missing or not a boolean)', () => {
  assert.equal(mergeGate({ mergeWindowOpen: false, items: [] }).open, false);
  assert.equal(mergeGate({ items: [] }).open, false);
  assert.equal(mergeGate({ mergeWindowOpen: 'true', items: [] }).open, false);
  assert.equal(mergeGate(null).open, false);
  assert.equal(mergeGate({ mergeWindowOpen: true, items: [] }).open, true);
});

test('queue client: bearer header only, PR states need a prUrl, verdict states carry a reason, token scrubbed', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, text: async () => JSON.stringify({ mergeWindowOpen: false, items: [] }) };
  };
  const q = await fetchQueue({ base: 'https://api.example/', token: OPS_TOKEN, fetchImpl });
  assert.equal(q.mergeWindowOpen, false);
  assert.equal(calls[0].url, 'https://api.example/api/ops-manager/code-fix-queue');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${OPS_TOKEN}`);

  await postStatus({ base: 'https://api.example', token: OPS_TOKEN, id: 'ticket:K1', prState: 'OPENED', prUrl: 'https://github.com/o/r/pull/1', fetchImpl });
  assert.equal(calls[1].url, 'https://api.example/api/ops-manager/code-fix-queue/ticket%3AK1/status');
  assert.deepEqual(JSON.parse(calls[1].init.body), { prState: 'OPENED', prUrl: 'https://github.com/o/r/pull/1' });

  await postStatus({ base: 'https://api.example', token: OPS_TOKEN, id: 'x', prState: 'REVIEW_REJECTED', prUrl: '-', reason: 'hides the symptom', fetchImpl });
  assert.deepEqual(JSON.parse(calls[2].init.body), { prState: 'REVIEW_REJECTED', prUrl: null, reason: 'hides the symptom' });
  await postStatus({ base: 'https://api.example', token: OPS_TOKEN, id: 'x', prState: 'CAUSE_UNPROVEN', reason: 'need log', fetchImpl });
  assert.equal(JSON.parse(calls[3].init.body).prState, 'CAUSE_UNPROVEN');

  await assert.rejects(postStatus({ base: 'https://api.example', token: OPS_TOKEN, id: 'x', prState: 'OPENED', fetchImpl }));
  await assert.rejects(postStatus({ base: 'https://api.example', token: OPS_TOKEN, id: 'x', prState: 'REJECTED', fetchImpl }));
  const failing = async () => ({ ok: false, status: 401, text: async () => `nope ${OPS_TOKEN}` });
  await assert.rejects(fetchQueue({ base: 'https://api.example', token: OPS_TOKEN, fetchImpl: failing }), (e) => !e.message.includes(OPS_TOKEN));
  await assert.rejects(fetchQueue({ base: 'https://api.example', token: OPS_TOKEN, fetchImpl: async () => ({ ok: true, text: async () => '{"items":[]}' }) }));
  await assert.rejects(fetchQueue({ base: 'http://api.example', token: OPS_TOKEN, fetchImpl }));
});

// ---------- workflow files parse and keep their safety rails ----------

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const { default: yaml } = await import('js-yaml');
const load = (rel) => {
  const text = readFileSync(join(root, rel), 'utf8');
  return { text, doc: yaml.load(text) };
};
const fix = load('.github/workflows/ops-fix.yml');
const round = load('.github/workflows/ops-fix-round.yml');
const merge = load('.github/workflows/ops-fix-merge.yml');
const all = [fix, round, merge];
const steps = (w) => Object.values(w.doc.jobs).flatMap((j) => (j.steps ?? []).map((s) => ({ job: j, s })));

test('workflows: schedules, concurrency, guards', () => {
  assert.equal(fix.doc.on.schedule[0].cron, '*/30 * * * *');
  assert.equal(fix.doc.concurrency.group, 'ops-fix');
  assert.equal(merge.doc.on.schedule[0].cron, '*/20 * * * *');
  for (const w of [fix, merge]) assert.match(w.text, /OPS_FIX_TOKEN is not set/);
  assert.match(merge.text, /OPS_FIX_APPROVER is not set/);
  assert.match(fix.text, /GCP_WORKLOAD_IDENTITY_PROVIDER \/ GCP_SERVICE_ACCOUNT are not set/);
  for (const w of all) assert.doesNotMatch(w.text, /GCP_SA_KEY|credentials_json/);
});

test('workflows: every third-party action pinned by full SHA; checkout never persists credentials', () => {
  for (const w of all) {
    for (const { s } of steps(w)) {
      if (!s.uses || s.uses.startsWith('./')) continue;
      assert.match(s.uses, /@[0-9a-f]{40}$/, s.uses);
      if (s.uses.startsWith('actions/checkout@')) assert.equal(s.with?.['persist-credentials'], false);
    }
  }
  for (const { s } of steps(round)) {
    if (s.uses?.startsWith('anthropics/claude-code-action@')) assert.ok(s.uses.endsWith('@4411a9e9b0283becf4b924f7bce360fd7756c78c'));
  }
});

test('workflows: harden-runner blocks egress in every job; telegram only where notes are sent', () => {
  for (const w of all) {
    for (const [name, job] of Object.entries(w.doc.jobs)) {
      if (!job.steps) continue; // reusable-workflow call
      const h = job.steps.find((s) => s.uses?.startsWith('step-security/harden-runner@'));
      assert.ok(h, `${name} has harden-runner`);
      assert.equal(h.with['egress-policy'], 'block');
      const tg = /api\.telegram\.org/.test(h.with['allowed-endpoints']);
      const sends = job.steps.some((s) => s.env?.TELEGRAM_ALERT_BOT_TOKEN);
      assert.equal(tg, !!sends, `${name}: telegram allowed only when it sends`);
    }
  }
});

test('workflows: jobs that run Claude or PR code never get write permission; write token only in one step', () => {
  for (const [name, job] of Object.entries(round.doc.jobs)) assert.equal(job.permissions.contents, 'read', name);
  assert.equal(merge.doc.jobs.verify.permissions.contents, 'read');
  assert.equal(merge.doc.permissions.contents, 'read');
  assert.equal(merge.doc.jobs.merge.permissions.contents, 'write');
  assert.ok(!merge.doc.jobs.merge.steps.some((s) => /proof\.mjs|jest|pnpm install/.test(s.run ?? '')), 'merge job runs no PR code');
  const pub = fix.doc.jobs.publish;
  const withToken = pub.steps.filter((s) => JSON.stringify(s.env ?? {}).includes('github.token'));
  assert.equal(withToken.length, 1);
  assert.match(withToken[0].name, /only step with a write token/);
  for (const w of all) assert.doesNotMatch(w.text, /git add -A/);
  for (const w of all) assert.doesNotMatch(w.text, /echo\s+"?\$\{?(OPS_FIX_TOKEN|TELEGRAM_ALERT_BOT_TOKEN|GH_TOKEN)\b/);
});

test('workflows: every script is written from the pinned base by `bin` in the same step that runs it', () => {
  for (const w of all) {
    for (const { s } of steps(w)) {
      const run = s.run ?? '';
      assert.doesNotMatch(run, /(node|bash) (\.\/)?scripts\/ops-fix\//, `${s.name}: runs a workspace copy`);
      assert.doesNotMatch(run, /cp -r scripts\/ops-fix/, `${s.name}: copies scripts`);
      const used = new Set([...run.matchAll(/\$RUNNER_TEMP\/bin\/([a-z-]+\.mjs)/g)].map((m) => m[1]));
      for (const f of used) {
        assert.match(run, new RegExp(`^\\s*bin [a-z. -]*\\b${f.replace('.', '\\.')}\\b`, 'm'), `${s.name}: uses ${f} without bin`);
        assert.match(run, /bin\(\) \{ .*g show "\$BASE:scripts\/ops-fix\/\$f"/, `${s.name}: bin() must git-show from $BASE`);
      }
    }
  }
});

test('workflows: git in run steps only through the hardened `g` wrapper', () => {
  const G = 'g() { env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES -u GIT_EXEC_PATH -u GIT_CONFIG -u GIT_CONFIG_PARAMETERS -u GIT_CONFIG_COUNT -u GIT_EXTERNAL_DIFF -u GIT_PAGER GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_NO_REPLACE_OBJECTS=1 git -c core.fsmonitor= -c core.hooksPath=/dev/null -c core.pager=cat -c diff.external= "$@"; }';
  for (const w of all) {
    for (const { s } of steps(w)) {
      for (const line of (s.run ?? '').split('\n')) {
        if (line.trim() === G) continue;
        assert.doesNotMatch(line, /(^|[\s;&|(`$])git\s/, `${s.name}: bare git in: ${line.trim()}`);
      }
    }
  }
});

test('workflows: no actions/cache in any job that references a secret (none at all, in fact)', () => {
  for (const w of all) {
    for (const [name, job] of Object.entries(w.doc.jobs)) {
      const text = JSON.stringify(job);
      const usesCache = (job.steps ?? []).some((s) => s.uses?.startsWith('actions/cache'));
      if (/secrets\.|id-token/.test(text) || job.uses) assert.ok(!usesCache, `${name} restores a cache while holding a secret`);
      assert.ok(!usesCache, `${name}: actions/cache is not used anywhere`);
    }
  }
});

test('workflows: sudo disabled where Claude or PR code runs', () => {
  const sudoOff = (job) => job.steps.find((s) => s.uses?.startsWith('step-security/harden-runner@')).with['disable-sudo'] === true;
  for (const n of ['implement', 'proof', 'review', 'decide']) assert.ok(sudoOff(round.doc.jobs[n]), n);
  assert.ok(sudoOff(merge.doc.jobs.verify), 'verify');
  for (const w of all) for (const { s } of steps(w)) assert.doesNotMatch(s.run ?? '', /(^|[\s;&|])sudo\s|corepack enable/, s.name);
});

test('workflows: the reviewer may write only ./OPS_FIX_REVIEW.json and is checked afterwards', () => {
  const job = round.doc.jobs.review;
  const claude = job.steps.find((s) => s.uses?.startsWith('anthropics/claude-code-action@'));
  const args = claude.with.claude_args;
  const allowed = /--allowedTools "([^"]*)"/.exec(args)[1].split(',');
  assert.deepEqual(allowed.sort(), ['Glob', 'Grep', 'Read', 'Write(./OPS_FIX_REVIEW.json)'], 'reviewer: no shell, no git, one writable file');
  const denied = /--disallowedTools "([^"]*)"/.exec(args)[1];
  for (const d of ['Bash', 'Edit', 'Write(./.git/**)', 'Write(~/**)']) assert.ok(denied.split(',').includes(d), d);
  const render = job.steps.find((s) => /diff\.patch/.test(s.run ?? '')).run;
  assert.match(render, /g diff --no-renames "\$BASE" HEAD/);
  assert.match(render, /\.ops-fix\/log\.txt/);
  assert.ok(job.steps.indexOf(job.steps.find((s) => /diff\.patch/.test(s.run ?? ''))) < job.steps.indexOf(claude));
  const check = job.steps.find((s) => s.id === 'check').run;
  assert.match(check, /g status --porcelain/);
  assert.match(check, /gitcfg\.before/);
  assert.match(check, /sha256sum \.git\/config \.git\/info\/exclude/);
  assert.match(check, /~\/\.gitconfig/);
  const impl = round.doc.jobs.implement.steps.find((s) => s.uses?.startsWith('anthropics/claude-code-action@')).with.claude_args;
  for (const d of ['Write(./.git/**)', 'Edit(./.git/**)', 'Write(~/**)']) assert.ok(impl.includes(d), `implement denies ${d}`);
});

test('all workflows: no GitHub Actions cache anywhere (type=gha or actions/cache); api-image uses a GHCR cache', () => {
  const dir = join(root, '.github', 'workflows');
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const text = readFileSync(join(dir, f), 'utf8');
    const live = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.doesNotMatch(live, /type=gha|actions\/cache/, `${f} uses the Actions cache`);
  }
  const api = yaml.load(readFileSync(join(dir, 'api-image.yml'), 'utf8'));
  const bp = api.jobs.build.steps.find((s) => s.uses?.startsWith('docker/build-push-action'));
  assert.match(bp.with['cache-from'], /^type=registry,ref=.*:buildcache$/);
  assert.match(bp.with['cache-to'], /^type=registry,ref=.*:buildcache,mode=max$/);
  assert.equal(api.permissions.packages, 'write');
  for (const w of all) {
    assert.ok(!JSON.stringify(w.doc.permissions ?? {}).includes('packages'));
    for (const job of Object.values(w.doc.jobs)) assert.ok(!JSON.stringify(job.permissions ?? {}).includes('packages'));
  }
});

test('workflows: merge re-checks the approval on the head right before gh pr merge; select skips forks', () => {
  const run = merge.doc.jobs.merge.steps.find((s) => s.id === 'merge').run;
  assert.ok(run.indexOf('pulls/$N/reviews') > -1 && run.indexOf('pulls/$N/reviews') < run.indexOf('gh pr merge'));
  assert.match(run, /"APPROVED \$HEAD_SHA"/);
  // the check runs inside the retry loop, before every attempt
  const loop = run.slice(run.indexOf('for i in'));
  assert.ok(loop.indexOf('still_ok || exit 0') > -1 && loop.indexOf('still_ok || exit 0') < loop.indexOf('gh pr merge'));
  assert.ok(run.indexOf('still_ok()') < run.indexOf('for i in') && /pulls\/\$N\/reviews/.test(run.slice(run.indexOf('still_ok()'), run.indexOf('for i in'))));
  assert.match(merge.doc.jobs.select.steps.find((s) => s.id === 'find').run, /isCrossRepository == false/);
  const faults = fix.doc.jobs.pick.steps.find((s) => /ops-fix-fault/.test(s.run ?? '')).run;
  assert.match(faults, /gh api --paginate "repos\/\$GITHUB_REPOSITORY\/actions\/workflows\/ops-fix\.yml\/runs\?branch=main&per_page=100&created=%3E%3D\$since"/);
  assert.match(faults, /date -u -d '7 days ago'/);
  assert.match(faults, /gh api --paginate "repos\/\$GITHUB_REPOSITORY\/actions\/artifacts\?name=ops-fix-fault/);
  assert.match(faults, /head_branch == "main"/);
  const verify = fix.doc.jobs.publish.steps.find((s) => s.id === 'verify').run;
  assert.match(verify, /item_id" != "\$ITEM_ID"/);
  assert.match(fix.doc.jobs.publish.steps.find((s) => s.id === 'pr').run, /--id "\$ITEM_ID"/);
});

test('workflows: public-safe by default - item-bearing artifacts kept 1 day unless OPS_FIX_PUBLIC_SAFE=false', () => {
  for (const w of [fix, round]) {
    for (const { s } of steps(w)) {
      if (!s.uses?.startsWith('actions/upload-artifact@') || s.with.name === 'ops-fix-fault') continue;
      assert.equal(s.with['retention-days'], "${{ vars.OPS_FIX_PUBLIC_SAFE == 'false' && 14 || 1 }}", s.with.name);
    }
  }
});

test('workflows: merge job re-checks the live gate before merging and before the deploy build', () => {
  const ms = merge.doc.jobs.merge.steps.map((s) => s.id ?? s.name);
  assert.ok(ms.indexOf('gate1') < ms.indexOf('merge'));
  assert.ok(ms.indexOf('merge') < ms.indexOf('gate2') && ms.indexOf('gate2') < ms.indexOf('dispatch'));
  assert.match(merge.text, /git\/ref\/heads\/main/);
});
