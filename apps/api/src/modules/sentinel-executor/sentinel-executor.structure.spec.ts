// apps/api/src/modules/sentinel-executor/sentinel-executor.structure.spec.ts
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const MODULES = join(__dirname, '..');
const IMPORT = /from\s+['"]([^'"]+)['"]/g;

function files(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) files(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}
const specifiers = (f: string) => [...readFileSync(f, 'utf8').matchAll(IMPORT)].map((m) => m[1]);
const source = () => files(__dirname).filter((f) => !f.endsWith('.spec.ts'));
/** Source text with line and block comments removed, so prose cannot trip a check. */
const code = (f: string) => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('sentinel-executor is decoupled from trade-sentinel (spec §4, plan R14)', () => {
  it('no executor file imports anything from trade-sentinel', () => {
    const own = files(__dirname);
    expect(own.length).toBeGreaterThan(8);
    const offenders = own.filter((f) => specifiers(f).some((s) => s.includes('trade-sentinel')));
    expect(offenders).toEqual([]);
  });

  it('no trade-sentinel file imports the executor', () => {
    const sentinel = files(join(MODULES, 'trade-sentinel'));
    expect(sentinel.length).toBeGreaterThan(10);
    const offenders = sentinel.filter((f) => specifiers(f).some((s) => s.includes('sentinel-executor')));
    expect(offenders).toEqual([]);
  });

  it('the sentinel shadow-mode spec this module relies on still exists', () => {
    expect(existsSync(join(MODULES, 'trade-sentinel', 'services', 'sentinel-cycle.service.spec.ts'))).toBe(true);
  });
});

describe('sentinel-executor safety shape (plan Global Constraints, Review Focus)', () => {
  it('placeOrder has exactly one call site in executor source (the claimed, single-leg `place`)', () => {
    const sites = source().flatMap((f) =>
      [...code(f).matchAll(/\.placeOrder(Classified)?\(/g)].map(() => relative(__dirname, f).replace(/\\/g, '/')));
    expect(sites).toEqual(['services/sentinel-exit-executor.service.ts']);
  });

  it('cancelOrder has exactly one call site in executor source (the intent-recorded `cancelProtective`), classified only', () => {
    const sites = source().flatMap((f) =>
      [...code(f).matchAll(/\.cancelOrder(Classified)?\(/g)].map((m) => `${relative(__dirname, f).replace(/\\/g, '/')}:${m[0]}`));
    expect(sites).toEqual(['services/sentinel-exit-executor.service.ts:.cancelOrderClassified(']);
    const modify = source().filter((f) => /\.modifyOrder\(/.test(code(f)));
    expect(modify).toEqual([]);
  });

  it('FLOOR_BROKER_SL: modifyOrderClassified has exactly one call site (the executor\'s `modifyResting`), and the floor-stop service reaches the broker only through the executor', () => {
    const sites = source().flatMap((f) =>
      [...code(f).matchAll(/\.modifyOrderClassified\(/g)].map(() => relative(__dirname, f).replace(/\\/g, '/')));
    expect(sites).toEqual(['services/sentinel-exit-executor.service.ts']);
    const svc = code(join(__dirname, 'services', 'floor-broker-sl.service.ts'));
    expect(svc).not.toMatch(/placeOrder|cancelOrder|modifyOrder|getPositionsEnvelope|getOrderBookEnvelope|withOwnerSession/);
    expect(svc).toMatch(/this\.executor\.syncFloorStops\(/);
    expect(svc).toMatch(/bootJobsEnabled\(\)/);
  });

  it('only the classified placement is used (review fix 1: the legacy mapping turns an SDK `{}` into REJECTED)', () => {
    const legacy = source().filter((f) => /\.placeOrder\(/.test(code(f)));
    expect(legacy).toEqual([]);
  });

  it('never consults the core kill switch (exits are never blocked) and never uses the env-first feed login', () => {
    const offenders = source().filter((f) => /coreEntryAllowed|KillSwitch|AngelOneAuthService/.test(code(f)));
    expect(offenders).toEqual([]);
  });

  it('adds no @Cron (background work is a bootJobsEnabled-gated setInterval)', () => {
    const offenders = source().filter((f) => /@Cron\(/.test(code(f)));
    expect(offenders).toEqual([]);
    const poller = code(join(__dirname, 'services', 'sentinel-exit-poller.service.ts'));
    expect(poller).toMatch(/bootJobsEnabled\(\)/);
  });
});

describe('exit gate shape (exit discipline, Review Focus 1)', () => {
  it('the executor consults the gate only on trigger === \'AI\' (positive match, never !== MANUAL)', () => {
    const src = code(join(__dirname, 'services', 'sentinel-exit-executor.service.ts'));
    const sites = [...src.matchAll(/this\.gate\.(load|decide|enabled)\(/g)];
    expect(sites.length).toBeGreaterThanOrEqual(2);
    expect(src).toMatch(/const gated = trigger === 'AI'/);
  });
  it('the gate decides before the dry-run branch and before any protective cancel', () => {
    const src = code(join(__dirname, 'services', 'sentinel-exit-executor.service.ts'));
    // execute() asks for the gate record (gateRecord → gate.decide) exactly once.
    expect([...src.matchAll(/this\.gateRecord\(/g)]).toHaveLength(1);
    expect(src).toMatch(/const gate = gated \? await this\.gateRecord\(/);
    const decide = src.indexOf('this.gateRecord(');
    expect(decide).toBeLessThan(src.indexOf("cfg.mode === 'dry-run'"));
    expect(decide).toBeLessThan(src.indexOf('this.cancelProtective('));
    expect(decide).toBeLessThan(src.indexOf("this.place(s, run, o, 'M')"));
  });
  it('no new exit-discipline file in this module writes to the broker', () => {
    for (const f of ['services/exit-gate.service.ts', 'repositories/exit-gate.repository.ts']) {
      expect(code(join(__dirname, f))).not.toMatch(/placeOrder|cancelOrder|modifyOrder|withOwnerSession/);
    }
  });
});

describe('manual exits stay out of the AI corpus (owner Exit button)', () => {
  const all = () => files(MODULES).filter((f) => !f.endsWith('.spec.ts'));
  /**
   * The one sanctioned reader outside the executor: the sentinel's futile
   * re-judge rule reads ONLY the latest attempt's status / reason / createdAt per
   * open tracker, to stop asking the judge for exits that cannot run. It is not a
   * corpus and never writes; the two modules still meet only in the database.
   */
  /*
   * Second sanctioned reader (2026-10-22): the live dashboard / journal. Read-only display of the
   * owner's own live exits (PLACED/FILLED) for "who closed it". It labels `man_` verdict ids Manual
   * and `trg_` Price trigger, so a manual exit is never shown as an AI decision, and it feeds no corpus.
   */
  const SANCTIONED_READERS = ['trade-sentinel/repositories/exit-attempt.reader.ts', 'portfolio/repositories/live-trades.repository.ts'];

  /*
   * Audit reader (2026-10-30): the sanity audit checks a FILLED AI exit's price against the sentinel's
   * last look and that each AI exit got its noise read. It needs fill prices (so not a SANCTIONED_READER),
   * writes nothing to the table, feeds no corpus, and excludes `man_` (owner Exit button) verdict ids.
   */
  const AUDIT_READERS = ['sanity-audit/repositories/ai-exit-audit.reader.ts'];

  /*
   * Grading reader (2026-11-04, self-review wrong-decision loop): grades each AI exit against the price
   * path. Read-only, and its query excludes `man_` (owner Exit button) verdict ids, so a manual exit is
   * never graded or diagnosed as an AI decision. The ledger / service only carry the table NAME as a
   * row label (refTable) and never query it.
   */
  const GRADING_READERS = ['self-review/decisions/decision-sources.repository.ts'];
  const GRADING_LABEL_ONLY = ['self-review/decisions/ledger.ts', 'self-review/decisions/decision-grading.service.ts'];

  /*
   * READ-ONLY readers (supreme-trader M1/M2, 2026-12-02). None writes the table and none feeds a corpus:
   *  - ops-manager/contracts/trading.ts: health probes COUNT DAILY_CAP skips and PLACED > 24 h rows (raw SELECT
   *    count only) to alert the owner; it never reads a verdict / price and never writes.
   *  - trade-plans/services/plan-adoption.service.ts: "who closed the position" — an app exit in flight / done on a
   *    planned tracker means APP_EXIT, else OWNER_EXIT. It excludes the owner's Exit button (MANUAL_VERDICT_PREFIX
   *    'man_') so a manual exit is never counted as the app's decision.
   *  - trade-plans/services/plan-recovery.service.ts: boot recovery reads the same exit statuses to settle a plan
   *    whose exit ran while the process was down (reads only; its man_ handling is owned by the plan-recovery fix).
   */
  const READ_ONLY_READERS = [
    'ops-manager/contracts/trading.ts',
    'trade-plans/services/plan-adoption.service.ts',
    'trade-plans/services/plan-recovery.service.ts',
  ];

  /*
   * SANCTIONED REPAIR WRITER (ops manager level B, 2026-11-29): `mark-stuck-exit-execution` moves a provably stuck
   * row (PLACED > 24 h, broker order COMPLETE, tracker CLOSED) to FILLED with reason OPS_RECONCILED. Its ONLY write
   * is that one guarded updateMany (re-checks status PLACED) — never create / upsert / delete, never a raw write.
   */
  const REPAIR_WRITERS = ['ops-manager/repairs/mark-stuck.ts'];

  it('the read-only readers never write ai_exit_executions', () => {
    for (const rel of READ_ONLY_READERS) {
      const src = code(join(MODULES, rel));
      expect(src).toMatch(/aiExitExecution|ai_exit_executions/);
      expect(src).not.toMatch(/aiExitExecution\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/);
      expect(src).not.toMatch(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"?ai_exit_executions/i);
    }
  });

  it('the sanctioned repair writer only marks PLACED → FILLED (OPS_RECONCILED) through one guarded updateMany', () => {
    for (const rel of REPAIR_WRITERS) {
      const src = code(join(MODULES, rel));
      expect(src).not.toMatch(/aiExitExecution\s*\.\s*(create|createMany|update|upsert|delete|deleteMany)\(/);
      expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b|\$executeRaw/);
      const writes = src.match(/aiExitExecution\.updateMany\(\{[\s\S]*?\}\);/g) ?? [];
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatch(/where: \{[^}]*status: 'PLACED'/);
      expect(writes[0]).toContain(`data: { status: 'FILLED', reason: 'OPS_RECONCILED' }`);
    }
  });

  it('the grading reader stays read-only and never grades a manual exit', () => {
    for (const rel of GRADING_READERS) {
      const src = code(join(MODULES, rel));
      expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b|aiExitExecution\s*\.\s*(create|update|upsert|delete)/i);
      const reads = src.match(/aiExitExecution\.findMany\(\{[\s\S]*?\}\);/g) ?? [];
      expect(reads.length).toBeGreaterThan(0);
      for (const q of reads) expect(q).toContain(`NOT: { verdictId: { startsWith: 'man_' } }`);
    }
    for (const rel of GRADING_LABEL_ONLY) expect(code(join(MODULES, rel))).not.toMatch(/aiExitExecution\s*\./);
  });

  it('the audit reader stays read-only and never counts a manual exit', () => {
    for (const rel of AUDIT_READERS) {
      const src = code(join(MODULES, rel));
      expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b|aiExitExecution\s*\.\s*(create|update|upsert|delete)/i);
      const queries = src.match(/FROM "ai_exit_executions"[\s\S]*?`/g) ?? [];
      expect(queries.length).toBeGreaterThan(0);
      for (const q of queries) expect(q).toContain(`left(a."verdictId", 4) <> 'man_'`);
    }
  });

  it('only sentinel-executor reads ai_exit_executions — no corpus writer can mistake a manual exit for an AI decision', () => {
    const offenders = all()
      .filter((f) => !f.includes(`${join('modules', 'sentinel-executor')}`))
      .filter((f) => ![...SANCTIONED_READERS, ...AUDIT_READERS, ...GRADING_READERS, ...GRADING_LABEL_ONLY, ...READ_ONLY_READERS, ...REPAIR_WRITERS].includes(relative(MODULES, f).replace(/\\/g, '/')))
      .filter((f) => /aiExitExecution|ai_exit_executions/.test(code(f)))
      .map((f) => relative(MODULES, f).replace(/\\/g, '/'));
    expect(offenders).toEqual([]);
  });

  it('the sanctioned reader stays read-only and selects no corpus fields', () => {
    for (const rel of SANCTIONED_READERS) {
      const src = code(join(MODULES, rel));
      expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b|aiExitExecution\s*\.\s*(create|update|upsert|delete)/i);
      expect(src).not.toMatch(/"(fillPrice|orderLtp|decisionLtp|verdictId|brokerOrderId)"/);
    }
  });

  it('the executor never writes a sentinel_verdicts row (a manual exit is not fabricated as a verdict)', () => {
    const offenders = source().filter((f) => /sentinelVerdict\s*\.\s*(create|createMany|upsert|update|updateMany)\(/.test(code(f)));
    expect(offenders).toEqual([]);
  });
});

describe('price triggers stay inside the executor (price-triggers plan, Review Focus 7)', () => {
  const all = () => files(MODULES).filter((f) => !f.endsWith('.spec.ts'));

  /*
   * READ-ONLY trigger readers (supreme-trader M1): the trade plans check the stop is ARMED, never arm / move it (arming
   * goes through the executor's own path):
   *  - trade-plans/services/plan-look.service.ts: the look's ARM_SL retry reads the tracker's newest ARMED UNDERLYING
   *    trigger to see whether the plan's stop is already covered.
   *  - trade-plans/services/plan-add.service.ts: a live ADD requires that same ARMED trigger at / tighter than the
   *    plan's SL (final-fix item 3, SL_NOT_ARMED).
   */
  const TRIGGER_READERS = ['trade-plans/services/plan-look.service.ts', 'trade-plans/services/plan-add.service.ts'];

  it('the trade-plan trigger readers never write sentinel_exit_triggers', () => {
    for (const rel of TRIGGER_READERS) {
      const src = code(join(MODULES, rel));
      expect(src).toMatch(/sentinelExitTrigger\.findFirst\(/);
      expect(src).not.toMatch(/sentinelExitTrigger\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/);
      expect(src).not.toMatch(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"?sentinel_exit_triggers/i);
    }
  });

  it('only sentinel-executor names sentinel_exit_triggers — trade-sentinel never reads or writes it', () => {
    const offenders = all()
      .filter((f) => !f.includes(join('modules', 'sentinel-executor')))
      .filter((f) => !TRIGGER_READERS.includes(relative(MODULES, f).replace(/\\/g, '/')))
      .filter((f) => /sentinelExitTrigger|sentinel_exit_triggers/.test(code(f)))
      .map((f) => relative(MODULES, f).replace(/\\/g, '/'));
    expect(offenders).toEqual([]);
  });

  it('the tick path (trigger-book, confirmation) imports nothing but its own domain files', () => {
    for (const name of ['trigger-book.ts', 'confirmation.ts']) {
      const specs = specifiers(join(__dirname, 'domain', name));
      expect(specs.every((s) => s.startsWith('./'))).toBe(true);
    }
  });

  it('the trigger watcher reaches orders only through the executor (no placeOrder of its own)', () => {
    const w = code(join(__dirname, 'services', 'trigger-watch.service.ts'));
    expect(w).not.toMatch(/placeOrder|getPositionsEnvelope|getOrderBookEnvelope|withOwnerSession/);
    expect(w).toMatch(/bootJobsEnabled\(\)/);
  });
});
