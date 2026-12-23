-- ANAND SWING paper trading (2026-12-24): the owner's scanner and exit rule. Paper only.
CREATE TABLE "anand_swing_trades" (
    "id" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "signal_day" TEXT NOT NULL,
    "done" BOOLEAN NOT NULL DEFAULT false,
    "state" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "anand_swing_trades_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "anand_swing_scans" (
    "day" TEXT NOT NULL,
    "checked" INTEGER NOT NULL,
    "unread" INTEGER NOT NULL,
    "picks" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "anand_swing_scans_pkey" PRIMARY KEY ("day")
);

-- CreateIndex
CREATE INDEX "anand_swing_trades_done_idx" ON "anand_swing_trades"("done");

-- CreateIndex
CREATE UNIQUE INDEX "anand_swing_trades_symbol_signal_day_key" ON "anand_swing_trades"("symbol", "signal_day");
