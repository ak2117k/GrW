import { readFileSync } from 'fs';
import { join } from 'path';
import { GateBlockRepository } from './gate-block.repository';

type RawCall = { sql: string; values: unknown[] };

function fakePrisma(result: unknown = 1) {
  const calls: RawCall[] = [];
  const answer = (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ sql: strings.join('?'), values });
    return Promise.resolve(result);
  };
  return { prisma: { $queryRaw: jest.fn(answer), $executeRaw: jest.fn(answer) }, calls };
}

describe('GateBlockRepository (M0 F7)', () => {
  it('record is idempotent on (source, ref_id): ON CONFLICT DO NOTHING', async () => {
    const { prisma, calls } = fakePrisma();
    const at = new Date('2026-11-30T05:00:00Z');
    await new GateBlockRepository(prisma as never).record({ source: 'reentry-judge', refId: 'd1', underlying: 'NIFTY', direction: 'LONG', at, refPrice: 26000 });
    expect(calls[0].sql).toContain('INSERT INTO "gate_block_grades"');
    expect(calls[0].sql).toContain('ON CONFLICT ("source", "ref_id") DO NOTHING');
    expect(calls[0].values.slice(1)).toEqual(['reentry-judge', 'd1', 'NIFTY', 'LONG', at, 26000]);
  });

  it('writeGrade only touches a still-ungraded row', async () => {
    const { prisma, calls } = fakePrisma(0);
    const ok = await new GateBlockRepository(prisma as never).writeGrade('g1', { move60mN15: 1.2, moveCloseN15: -0.4 }, new Date());
    expect(ok).toBe(false);
    expect(calls[0].sql).toContain('"graded_at" IS NULL');
  });

  it('the migration creates the table with the direction CHECK and the (source, ref_id) unique key', () => {
    const sql = readFileSync(join(__dirname, '../../../../../prisma/migrations/202612010900_gate_block_grades/migration.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE "gate_block_grades"');
    expect(sql).toMatch(/CHECK \("direction" IN \('LONG', 'SHORT'\)\)/);
    expect(sql).toContain('CREATE UNIQUE INDEX "gate_block_grades_source_ref_id_key" ON "gate_block_grades"("source", "ref_id")');
    for (const c of ['"move_60m_n15" DOUBLE PRECISION,', '"move_close_n15" DOUBLE PRECISION,', '"graded_at" TIMESTAMPTZ(6),', '"ref_price" DOUBLE PRECISION NOT NULL']) expect(sql).toContain(c);
  });
});
