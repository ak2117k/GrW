-- Ops manager (2026-11-29, apps/api/src/modules/ops-manager). Expand-only: four new tables and one nullable
-- column on job_runs; nothing dropped or rewritten.
ALTER TABLE "job_runs" ADD COLUMN "outputCount" INTEGER;

CREATE TABLE "ops_checks" (
    "id" TEXT NOT NULL,
    "contract_id" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "status" TEXT NOT NULL,
    "numbers" JSONB NOT NULL,
    "note" TEXT NOT NULL,
    CONSTRAINT "ops_checks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ops_checks_contract_id_at_idx" ON "ops_checks"("contract_id", "at");
CREATE INDEX "ops_checks_at_idx" ON "ops_checks"("at");

CREATE TABLE "ops_incidents" (
    "id" TEXT NOT NULL,
    "contract_id" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "opened_at" TIMESTAMPTZ(6) NOT NULL,
    "closed_at" TIMESTAMPTZ(6),
    "last_red_at" TIMESTAMPTZ(6) NOT NULL,
    "last_paged_at" TIMESTAMPTZ(6),
    "green_streak" INTEGER NOT NULL DEFAULT 0,
    "numbers" JSONB NOT NULL,
    "diagnosis" JSONB,
    "diagnosis_status" TEXT,
    "code_fix" JSONB,
    "pr_url" TEXT,
    "pr_state" TEXT,
    "owner_note" TEXT,
    CONSTRAINT "ops_incidents_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ops_incidents_status_opened_at_idx" ON "ops_incidents"("status", "opened_at");
CREATE INDEX "ops_incidents_contract_id_opened_at_idx" ON "ops_incidents"("contract_id", "opened_at");
-- One open incident per contract (Prisma cannot express a partial index; noted on the model).
CREATE UNIQUE INDEX "ops_incidents_contract_id_open_key" ON "ops_incidents"("contract_id") WHERE "status" IN ('OPEN', 'DIAGNOSING', 'CODE_FIX', 'OWNER_ACTION');

CREATE TABLE "ops_actions" (
    "id" TEXT NOT NULL,
    "incident_id" TEXT,
    "repair_id" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "outcome" TEXT NOT NULL,
    "detail" JSONB NOT NULL,
    CONSTRAINT "ops_actions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ops_actions_repair_id_at_idx" ON "ops_actions"("repair_id", "at");
CREATE INDEX "ops_actions_incident_id_idx" ON "ops_actions"("incident_id");

CREATE TABLE "ops_heartbeat" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "pass_count" INTEGER NOT NULL,
    "last_error" TEXT,
    CONSTRAINT "ops_heartbeat_pkey" PRIMARY KEY ("id")
);
