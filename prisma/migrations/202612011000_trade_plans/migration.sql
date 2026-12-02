-- Trade plans (M1 Supreme trader, 2026-12-01, apps/api/src/modules/trade-plans). Expand-only: five new tables,
-- two nullable columns on signal_orders and indexes; nothing dropped, altered or rewritten. Text ids, no FKs.
-- Every new row is written only when TRADE_PLANS is shadow/on; with the flags unset nothing reads or writes these.

-- AlterTable: the plan an order belongs to and why it was placed (ENTRY | ADD | REENTRY | ...); null on every old row.
ALTER TABLE "signal_orders" ADD COLUMN "plan_id" TEXT;
ALTER TABLE "signal_orders" ADD COLUMN "plan_intent" TEXT;

-- CreateIndex
CREATE INDEX "signal_orders_plan_id_idx" ON "signal_orders"("plan_id");

-- CreateTable: one stored, versioned plan per trade idea.
CREATE TABLE "trade_plans" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "setup" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "owner_agent" TEXT NOT NULL,
    "tracker_id" TEXT,
    "created_by" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "body" JSONB NOT NULL,
    "current_sl" DOUBLE PRECISION,
    "current_targets" JSONB NOT NULL DEFAULT '[]',
    "lots_open" INTEGER NOT NULL DEFAULT 0,
    "lots_max" INTEGER NOT NULL DEFAULT 1,
    "re_entries_used" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "valid_until" TIMESTAMPTZ(6) NOT NULL,
    "last_look_at" TIMESTAMPTZ(6),
    "next_look_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "trade_plans_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trade_plans_status_next_look_at_idx" ON "trade_plans"("status", "next_look_at");
CREATE INDEX "trade_plans_user_id_status_idx" ON "trade_plans"("user_id", "status");
CREATE INDEX "trade_plans_tracker_id_idx" ON "trade_plans"("tracker_id");
-- One live plan per tracker (Prisma cannot express a partial index; noted on the model).
CREATE UNIQUE INDEX "trade_plans_tracker_live_key" ON "trade_plans"("tracker_id") WHERE "tracker_id" IS NOT NULL AND "status" NOT IN ('DONE', 'CANCELLED');

-- CreateTable: every fill-bearing step of a plan (entry, add, partial book, exit, re-entry), paper / live / owner.
CREATE TABLE "trade_plan_legs" (
    "id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "signal_order_id" TEXT,
    "tracker_id" TEXT,
    "exchange" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "tradingsymbol" TEXT NOT NULL,
    "lots" INTEGER NOT NULL,
    "qty" INTEGER NOT NULL,
    "price" DOUBLE PRECISION NOT NULL,
    "underlying_price" DOUBLE PRECISION,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "decided_by" TEXT NOT NULL,
    "closed_at" TIMESTAMPTZ(6),
    "exit_price" DOUBLE PRECISION,
    "pnl" DOUBLE PRECISION,
    "charges" DOUBLE PRECISION,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trade_plan_legs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trade_plan_legs_plan_id_at_idx" ON "trade_plan_legs"("plan_id", "at");
CREATE INDEX "trade_plan_legs_mode_closed_at_idx" ON "trade_plan_legs"("mode", "closed_at");
-- One leg per app order (the plan hand-off is idempotent per order row; a PARTIAL then FILLED updates that leg).
CREATE UNIQUE INDEX "trade_plan_legs_signal_order_key" ON "trade_plan_legs"("signal_order_id") WHERE "signal_order_id" IS NOT NULL;

-- CreateTable: the plan's audit trail (every change, by whom, at which plan version).
CREATE TABLE "trade_plan_events" (
    "id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "actor" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "bar_ts" TIMESTAMPTZ(6),
    "version" INTEGER NOT NULL,

    CONSTRAINT "trade_plan_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trade_plan_events_plan_id_at_idx" ON "trade_plan_events"("plan_id", "at");
CREATE INDEX "trade_plan_events_kind_at_idx" ON "trade_plan_events"("kind", "at");

-- CreateTable: every trading-agent decision per 15m bar, applied or not, graded later.
CREATE TABLE "trade_plan_decisions" (
    "id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "bar_ts" TIMESTAMPTZ(6) NOT NULL,
    "action" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "underlying_price" DOUBLE PRECISION,
    "payload" JSONB NOT NULL,
    "applied" BOOLEAN NOT NULL,
    "apply_note" TEXT,
    "legacy" JSONB,
    "grade" JSONB,
    "graded_at" TIMESTAMPTZ(6),
    "latency_ms" INTEGER,

    CONSTRAINT "trade_plan_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trade_plan_decisions_at_idx" ON "trade_plan_decisions"("at");
CREATE INDEX "trade_plan_decisions_plan_id_at_idx" ON "trade_plan_decisions"("plan_id", "at");
CREATE INDEX "trade_plan_decisions_graded_at_idx" ON "trade_plan_decisions"("graded_at");

-- CreateTable: one row per running agent (supreme, one trading agent per plan), with its heartbeat.
CREATE TABLE "agent_instances" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subject_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "heartbeat_at" TIMESTAMPTZ(6) NOT NULL,
    "last_error" TEXT,
    "started_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "agent_instances_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_instances_kind_subject_id_key" ON "agent_instances"("kind", "subject_id");
