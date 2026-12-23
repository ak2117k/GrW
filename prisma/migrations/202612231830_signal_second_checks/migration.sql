-- The silent second signal check (stage 4, 2026-12-23): the same question with the market sheet added. Record only.
CREATE TABLE "signal_second_checks" (
    "id" TEXT NOT NULL,
    "decision_id" TEXT NOT NULL,
    "signal_id" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "prompt_version" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "first" JSONB NOT NULL,
    "second" JSONB NOT NULL,
    "sheet" JSONB NOT NULL,
    "latency_ms" INTEGER NOT NULL,

    CONSTRAINT "signal_second_checks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "signal_second_checks_decision_id_idx" ON "signal_second_checks"("decision_id");

-- CreateIndex
CREATE INDEX "signal_second_checks_at_idx" ON "signal_second_checks"("at");
