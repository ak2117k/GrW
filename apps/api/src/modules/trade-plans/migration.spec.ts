import { readFileSync } from 'fs';
import { join } from 'path';

const root = join(__dirname, '..', '..', '..', '..', '..');
const sqlPath = join(root, 'prisma', 'migrations', '202612011000_trade_plans', 'migration.sql');
const readSql = (): string => readFileSync(sqlPath, 'utf8');

describe('202612011000_trade_plans migration (expand-only)', () => {
  it('drops, alters or renames nothing', () => {
    expect(readSql()).not.toMatch(/DROP |ALTER COLUMN|RENAME/);
  });

  it.each(['trade_plans', 'trade_plan_legs', 'trade_plan_events', 'trade_plan_decisions', 'agent_instances'])(
    'creates table %s',
    (name) => {
      expect(readSql()).toContain(`CREATE TABLE "${name}"`);
    },
  );

  it('keeps one live plan per tracker with a partial unique index', () => {
    expect(readSql()).toMatch(
      /CREATE UNIQUE INDEX "trade_plans_tracker_live_key"[\s\S]*WHERE "tracker_id" IS NOT NULL AND "status" NOT IN \('DONE', ?'CANCELLED'\)/,
    );
  });

  it('keeps one leg per app order with a partial unique index on signal_order_id', () => {
    expect(readSql()).toMatch(/CREATE UNIQUE INDEX "trade_plan_legs_signal_order_key" ON "trade_plan_legs"\("signal_order_id"\) WHERE "signal_order_id" IS NOT NULL/);
  });

  it('adds nullable plan columns to signal_orders', () => {
    const sql = readSql();
    expect(sql).toMatch(/ALTER TABLE "signal_orders" ADD COLUMN "plan_id" TEXT/);
    expect(sql).toMatch(/ALTER TABLE "signal_orders" ADD COLUMN "plan_intent" TEXT/);
    expect(sql).not.toMatch(/ALTER TABLE "signal_orders" ADD COLUMN "plan_(id|intent)" TEXT NOT NULL/);
  });
});
