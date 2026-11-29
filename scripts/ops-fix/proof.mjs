#!/usr/bin/env node
// Proof for the ops-fix reviewer and the merge gate (spec §6 step 6), measured by the workflow,
// never by Claude. Runs in a job with no secrets and no saved git credentials, from a copy of this
// file taken from the pristine base commit.
//
//   node proof.mjs run <base-sha> <changed.json> <out.txt>
//     touched apps/api specs (jest --json) must all pass on the fix; then every changed non-test file
//     is put back to <base> (files new in the fix are removed, files deleted by the fix come back) and
//     the same specs must show >= 1 failed test with 0 suites failing to run.
//     -> GITHUB_OUTPUT proof=OK|NO_RUNNABLE_SPEC|FAILS_ON_FIX|PASSES_ON_OLD_CODE|OLD_CODE_SUITE_ERROR|NO_RESULT
//   node proof.mjs specs <changed.json> <out.txt>
//     merge-time re-run on the rebased head -> specs=PASS|FAIL|NO_RUNNABLE_SPEC
//
// Jest runs with a minimal environment (no GITHUB_* file-command paths, no tokens).

import { spawnSync, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const norm = (p) => String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');

/** Test files and their support (kept on the old-code run). */
export function isTestPath(p) {
  return /(\.spec\.|\.test\.|(^|\/)__tests__\/|(^|\/)__fixtures__\/|(^|\/)__mocks__\/|^apps\/api\/test\/)/.test(norm(p));
}

/** Touched apps/api specs + the sibling spec of every touched apps/api source file (that exists). */
export function specsFor(changed, exists = existsSync) {
  const out = new Set();
  for (const raw of changed) {
    const p = norm(raw);
    if (!p.startsWith('apps/api/') || !p.endsWith('.ts')) continue;
    if (p.endsWith('.spec.ts')) {
      if (exists(p)) out.add(p);
    } else {
      const sib = p.replace(/\.ts$/, '.spec.ts');
      if (exists(sib)) out.add(sib);
    }
  }
  return [...out].sort();
}

const passedAll = (r) =>
  !!r && r.numTotalTests > 0 && r.numFailedTests === 0 && (r.numRuntimeErrorTestSuites ?? 0) === 0 && (r.numFailedTestSuites ?? 0) === 0;

/** Fix vs old code from two jest --json results. */
export function evaluateProof(fixRes, oldRes) {
  if (!fixRes) return 'NO_RESULT';
  if (!passedAll(fixRes)) return 'FAILS_ON_FIX';
  if (!oldRes) return 'NO_RESULT';
  if ((oldRes.numRuntimeErrorTestSuites ?? 0) > 0) return 'OLD_CODE_SUITE_ERROR';
  if ((oldRes.numFailedTests ?? 0) >= 1) return 'OK';
  return 'PASSES_ON_OLD_CODE';
}

export function evaluateSpecs(res) {
  return passedAll(res) ? 'PASS' : 'FAIL';
}

function cleanEnv() {
  const keep = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'TZ'];
  const env = { CI: 'true' };
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return env;
}

function runJest(specs, label) {
  const outFile = join(process.env.RUNNER_TEMP || tmpdir(), `ops-fix-jest-${label}-${process.pid}.json`);
  rmSync(outFile, { force: true });
  const rel = specs.map((s) => s.replace(/^apps\/api\//, ''));
  const r = spawnSync('npx', ['--no-install', 'jest', '--ci', '--maxWorkers=2', '--json', `--outputFile=${outFile}`, '--runTestsByPath', ...rel], {
    cwd: 'apps/api',
    env: cleanEnv(),
    encoding: 'utf8',
    timeout: 20 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  let json = null;
  try {
    json = JSON.parse(readFileSync(outFile, 'utf8'));
  } catch {
    json = null;
  }
  const tail = `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n').slice(-40).join('\n');
  return { json, exit: r.status, tail };
}

function summary(j) {
  if (!j) return 'no jest result';
  return `tests ${j.numTotalTests} failed ${j.numFailedTests} | suites failed ${j.numFailedTestSuites} failed-to-run ${j.numRuntimeErrorTestSuites}`;
}

/**
 * git after untrusted code ran: no hooks, no fsmonitor, no pager/external diff, no global/system config,
 * no replace refs. (.git/config is the base checkout's; the jest run may still have touched it, which is
 * why this job holds no secrets.)
 */
export const HARDENED_GIT_ARGS = Object.freeze(['-c', 'core.fsmonitor=', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'diff.external=']);
const HARDENED_GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' };
const git = (args, opts = {}) =>
  execFileSync('git', [...HARDENED_GIT_ARGS, ...args], { ...opts, env: { ...cleanEnv(), ...HARDENED_GIT_ENV } });

function restoreToBase(base, paths) {
  for (const p of paths) {
    let inBase = true;
    try {
      git(['cat-file', '-e', `${base}:${p}`], { stdio: 'ignore' });
    } catch {
      inBase = false;
    }
    if (inBase) {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, git(['show', `${base}:${p}`], { maxBuffer: 64 * 1024 * 1024 }));
    } else {
      rmSync(p, { force: true });
    }
  }
}

function tscLines(changed) {
  const names = changed.filter((p) => p.startsWith('apps/api/') && p.endsWith('.ts')).map((p) => p.split('/').pop());
  if (!names.length) return 'no apps/api .ts touched';
  const r = spawnSync('npx', ['--no-install', 'tsc', '--noEmit', '-p', 'apps/api/tsconfig.json'], {
    env: cleanEnv(),
    encoding: 'utf8',
    timeout: 15 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const lines = `${r.stdout ?? ''}`.split('\n').filter((l) => l.includes('error TS') && names.some((n) => l.includes(n)));
  return lines.length ? lines.join('\n') : 'none';
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  console.log(`${name}=${value}`);
}

/** changed.json: a JSON array of path strings (from NUL-separated git output). */
function readLines(path) {
  if (!existsSync(path)) return [];
  const v = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(v) || v.some((p) => typeof p !== 'string')) throw new Error(`${path}: not a JSON array of strings`);
  return v;
}

function main(argv) {
  const [cmd, ...a] = argv;
  // GITHUB_OUTPUT is captured before any untrusted code runs and only written at the end.
  const report = [];
  if (cmd === 'run') {
    const [base, changedPath, outPath] = a;
    const changed = readLines(changedPath);
    const specs = specsFor(changed);
    report.push(`touched files: ${changed.join(', ') || 'none'}`, `touched specs: ${specs.join(', ') || 'none'}`);
    let proof;
    if (!specs.length) {
      proof = 'NO_RUNNABLE_SPEC';
    } else {
      const fix = runJest(specs, 'fix');
      report.push(`--- on the fix: ${summary(fix.json)}`, fix.tail);
      report.push('--- tsc errors in touched files:', tscLines(changed));
      let old = null;
      if (passedAll(fix.json)) {
        restoreToBase(base, changed.filter((p) => !isTestPath(p)));
        old = runJest(specs, 'old');
        report.push(`--- on the old code (tests kept, sources from base): ${summary(old.json)}`, old.tail);
      }
      proof = evaluateProof(fix.json, old?.json ?? null);
    }
    report.push(`PROOF=${proof}`);
    writeFileSync(outPath, report.join('\n') + '\n');
    setOutput('proof', proof);
    return;
  }
  if (cmd === 'specs') {
    const [changedPath, outPath] = a;
    const changed = readLines(changedPath);
    const specs = specsFor(changed);
    let res = 'NO_RUNNABLE_SPEC';
    report.push(`touched specs: ${specs.join(', ') || 'none'}`);
    if (specs.length) {
      const r = runJest(specs, 'merge');
      report.push(summary(r.json), r.tail);
      res = evaluateSpecs(r.json);
    }
    report.push(`SPECS=${res}`);
    writeFileSync(outPath, report.join('\n') + '\n');
    setOutput('specs', res);
    return;
  }
  throw new Error('usage: proof.mjs run <base> <changed.txt> <out.txt> | specs <changed.txt> <out.txt>');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`::error::${err?.message ?? err}`);
    process.exit(1);
  }
}
