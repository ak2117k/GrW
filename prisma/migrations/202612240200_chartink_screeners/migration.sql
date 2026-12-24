-- Chartink screeners on the swing page (2026-12-24): the owner's login (sealed), screeners, paper trades and scans.
-- CreateTable
CREATE TABLE "chartink_link" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "user_id" TEXT NOT NULL,
    "enc_email" TEXT NOT NULL,
    "enc_password" TEXT NOT NULL,
    "enc_data_key" TEXT NOT NULL,
    "key_version" TEXT NOT NULL,
    "email_masked" TEXT NOT NULL,
    "last_error" TEXT,
    "connected_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "chartink_link_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "swing_screeners" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "clause" TEXT,
    "source" TEXT NOT NULL,
    "report" JSONB,
    "status" TEXT NOT NULL DEFAULT 'OFF',
    "rule" JSONB,
    "plan_clause" TEXT,
    "started_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "swing_screeners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "screener_trades" (
    "id" TEXT NOT NULL,
    "screener_id" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "signal_day" TEXT NOT NULL,
    "done" BOOLEAN NOT NULL DEFAULT false,
    "state" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "screener_trades_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "screener_scans" (
    "screener_id" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "picks" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "screener_scans_pkey" PRIMARY KEY ("screener_id","day")
);

-- CreateIndex
CREATE UNIQUE INDEX "swing_screeners_slug_key" ON "swing_screeners"("slug");

-- CreateIndex
CREATE INDEX "screener_trades_done_idx" ON "screener_trades"("done");

-- CreateIndex
CREATE UNIQUE INDEX "screener_trades_screener_id_symbol_signal_day_key" ON "screener_trades"("screener_id", "symbol", "signal_day");

