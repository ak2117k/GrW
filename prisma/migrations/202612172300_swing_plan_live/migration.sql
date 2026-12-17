-- AlterTable
ALTER TABLE "swing_plan_signals" ADD COLUMN     "choice" TEXT;

-- CreateTable
CREATE TABLE "swing_plan_settings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "mode" TEXT NOT NULL,
    "paused" BOOLEAN NOT NULL,
    "per_trade" INTEGER NOT NULL,
    "max_total" INTEGER NOT NULL,
    "max_per_day" INTEGER NOT NULL,
    "keep_free" INTEGER NOT NULL,
    "daily_loss" INTEGER NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "swing_plan_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "swing_plan_settings_history" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" TEXT NOT NULL,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,

    CONSTRAINT "swing_plan_settings_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "swing_plan_orders" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "signal_id" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "tradingsymbol" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "tick" DOUBLE PRECISION NOT NULL,
    "side" TEXT NOT NULL,
    "via" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "limit_price" DOUBLE PRECISION NOT NULL,
    "tag" TEXT NOT NULL,
    "broker_order_id" TEXT,
    "status" TEXT NOT NULL,
    "note" TEXT,
    "fill_qty" INTEGER NOT NULL DEFAULT 0,
    "fill_price" DOUBLE PRECISION,
    "settings" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "swing_plan_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "swing_plan_real_trades" (
    "id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "tradingsymbol" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "tick" DOUBLE PRECISION NOT NULL,
    "buy_day" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "buy" DOUBLE PRECISION NOT NULL,
    "sold" INTEGER NOT NULL DEFAULT 0,
    "sold_value" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "stop_id" TEXT,
    "stop_price" DOUBLE PRECISION NOT NULL,
    "stop_ok" BOOLEAN NOT NULL DEFAULT false,
    "kill_sale" BOOLEAN NOT NULL DEFAULT false,
    "fall_factor" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "exit_day" TEXT,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "swing_plan_real_trades_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "swing_plan_settings_history_at_idx" ON "swing_plan_settings_history"("at");

-- CreateIndex
CREATE UNIQUE INDEX "swing_plan_orders_key_key" ON "swing_plan_orders"("key");

-- CreateIndex
CREATE UNIQUE INDEX "swing_plan_orders_tag_key" ON "swing_plan_orders"("tag");

-- CreateIndex
CREATE INDEX "swing_plan_orders_version_status_idx" ON "swing_plan_orders"("version", "status");

-- CreateIndex
CREATE INDEX "swing_plan_orders_version_day_idx" ON "swing_plan_orders"("version", "day");

-- CreateIndex
CREATE INDEX "swing_plan_real_trades_version_exit_day_idx" ON "swing_plan_real_trades"("version", "exit_day");

