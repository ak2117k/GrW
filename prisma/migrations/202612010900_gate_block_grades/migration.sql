-- Gate block grades (M0 F7, 2026-11-30, apps/api/src/modules/gate-grades). Expand-only: one new table.
-- One row per gate block (re-entry AI judge refusals first; M1 adds every agent decision — `source` is free text),
-- graded nightly at 23:58 IST by what the underlying did next, in N15 units signed in the blocked direction's
-- favour (positive = the refused trade would have gained).

-- CreateTable
CREATE TABLE "gate_block_grades" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "ref_id" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "ref_price" DOUBLE PRECISION NOT NULL,
    "move_60m_n15" DOUBLE PRECISION,
    "move_close_n15" DOUBLE PRECISION,
    "graded_at" TIMESTAMPTZ(6),

    CONSTRAINT "gate_block_grades_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "gate_block_grades_direction_check" CHECK ("direction" IN ('LONG', 'SHORT'))
);

-- CreateIndex
CREATE UNIQUE INDEX "gate_block_grades_source_ref_id_key" ON "gate_block_grades"("source", "ref_id");

-- CreateIndex
CREATE INDEX "gate_block_grades_at_idx" ON "gate_block_grades"("at");
