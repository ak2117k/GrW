// Type check for apps/api that fails only on NEW errors (the image is built with SWC, which checks none).
// The known ones are counted per file and error code in typecheck-baseline.json; line numbers move, counts do not.
//   node scripts/ci/typecheck-ratchet.mjs            check
//   node scripts/ci/typecheck-ratchet.mjs --update   rewrite the baseline (only ever to make it smaller)
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const API = join(HERE, '..', '..', 'apps', 'api');
const BASELINE = join(HERE, 'typecheck-baseline.json');

/** tsc output → { 'src/a.ts TS2307': 2, ... } */
export function count(text) {
  const out = {};
  for (const m of text.matchAll(/^(\S[^\r\n(]*)\(\d+,\d+\): error (TS\d+):/gm)) {
    const k = `${m[1].replaceAll('\\', '/')} ${m[2]}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/** Keys with more errors now than in the baseline. */
export const worse = (now, base) => Object.keys(now).filter((k) => now[k] > (base[k] ?? 0)).sort();

function main() {
  const tsc = createRequire(join(API, 'package.json')).resolve('typescript/bin/tsc');
  const r = spawnSync(process.execPath, [tsc, '--noEmit', '--pretty', 'false', '-p', 'tsconfig.json'], { cwd: API, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const text = `${r.stdout ?? ''}`;
  const now = count(text);
  const total = Object.values(now).reduce((a, b) => a + b, 0);
  // A crash, or a config error with no file, must not read as "no errors".
  if (r.error || r.signal || (r.status !== 0 && total === 0)) {
    console.error('tsc did not run properly', r.error ?? r.signal ?? '', text, r.stderr ?? '');
    return 2;
  }
  if (process.argv.includes('--update')) {
    writeFileSync(BASELINE, `${JSON.stringify(Object.fromEntries(Object.entries(now).sort()), null, 1)}\n`);
    console.log(`baseline: ${total} known errors`);
    return 0;
  }
  const bad = worse(now, JSON.parse(readFileSync(BASELINE, 'utf8')));
  if (bad.length === 0) {
    console.log(`no new type errors (${total} known)`);
    return 0;
  }
  console.error(`New type errors in:\n  ${bad.join('\n  ')}\n`);
  for (const line of text.split(/\r?\n/)) if (bad.some((k) => line.replaceAll('\\', '/').startsWith(`${k.split(' ')[0]}(`) && line.includes(k.split(' ')[1]))) console.error(line);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main());
