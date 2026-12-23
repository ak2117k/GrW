import assert from 'node:assert/strict';
import { test } from 'node:test';
import { count, worse } from '../typecheck-ratchet.mjs';

const OUT = 'src\\a.ts(1,2): error TS2307: x\r\nsrc/a.ts(9,2): error TS2307: y\n  detail line\nsrc/b.ts(3,1): error TS2554: z\n';

test('counts per file and code, either slash', () => assert.deepEqual(count(OUT), { 'src/a.ts TS2307': 2, 'src/b.ts TS2554': 1 }));
test('only more errors than known is a failure; fewer or moved is fine', () => {
  const base = count(OUT);
  assert.deepEqual(worse(count(OUT.replace('(1,2)', '(77,2)')), base), []);
  assert.deepEqual(worse({ 'src/a.ts TS2307': 1 }, base), []);
  assert.deepEqual(worse({ ...base, 'src/a.ts TS2307': 3, 'src/c.ts TS1': 1 }, base), ['src/a.ts TS2307', 'src/c.ts TS1']);
});
