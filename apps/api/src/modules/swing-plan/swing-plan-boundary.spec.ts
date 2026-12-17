import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

/** Spec 11: only swing-plan/live/ may send an order, and no part of the plan may reach the old order paths. */
const FORBIDDEN = /from '[^']*\/(signal-fanout|auto-execution|trade-engine|signal-trader|auto-trade)\//;
const ORDER_CODE = /from '[^']*\/(sentinel-executor|exit-authority)\/|placeOrder|\/live\//;

const files = (readdirSync(__dirname, { recursive: true }) as string[]).map((f) => f.replace(/\\/g, '/')).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
const importing = (rule: RegExp, list: string[]) => list.filter((f) => readFileSync(join(__dirname, f), 'utf8').split('\n').some((l) => rule.test(l) && !l.startsWith('import type')));

describe('swing-plan boundary', () => {
  it('sees the module files', () => expect(files).toContain('services/swing-plan-nightly.service.ts'));
  it('never imports an old order path', () => expect(importing(FORBIDDEN, files)).toEqual([]));
  it('keeps order code inside live/', () => expect(importing(ORDER_CODE, files.filter((f) => !f.startsWith('live/') && f !== 'swing-plan.module.ts'))).toEqual([]));
  it('would catch a forbidden import', () => expect(FORBIDDEN.test("import { X } from '../../trade-engine/x';")).toBe(true));
});
