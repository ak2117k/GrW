-- CreateTable
CREATE TABLE "swing_plan_series" (
    "symbol" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "last_day" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "swing_plan_series_pkey" PRIMARY KEY ("symbol")
);

-- CreateTable
CREATE TABLE "swing_plan_days" (
    "version" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "above" INTEGER NOT NULL,
    "total" INTEGER NOT NULL,
    "signals" INTEGER NOT NULL,
    "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "swing_plan_days_pkey" PRIMARY KEY ("version","day")
);

-- CreateTable
CREATE TABLE "swing_plan_signals" (
    "id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "close" DOUBLE PRECISION NOT NULL,
    "result" TEXT NOT NULL,
    "settled" BOOLEAN NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "swing_plan_signals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "swing_plan_trades" (
    "id" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "signal_id" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "buy_day" TEXT NOT NULL,
    "buy" DOUBLE PRECISION NOT NULL,
    "held" INTEGER NOT NULL,
    "last_close" DOUBLE PRECISION NOT NULL,
    "exit_day" TEXT,
    "exit_price" DOUBLE PRECISION,
    "reason" TEXT,
    "split" BOOLEAN NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "swing_plan_trades_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "swing_plan_profit" (
    "symbol" TEXT NOT NULL,
    "usable_from" TEXT NOT NULL,
    "crore" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "swing_plan_profit_pkey" PRIMARY KEY ("symbol","usable_from")
);

-- CreateIndex
CREATE UNIQUE INDEX "swing_plan_signals_version_day_symbol_key" ON "swing_plan_signals"("version", "day", "symbol");

-- CreateIndex
CREATE UNIQUE INDEX "swing_plan_trades_signal_id_key" ON "swing_plan_trades"("signal_id");

-- CreateIndex
CREATE INDEX "swing_plan_trades_version_exit_day_idx" ON "swing_plan_trades"("version", "exit_day");

