-- News engine (2026-11-29, apps/api/src/modules/news-engine). Expand-only: seven new tables and the pg_trgm
-- extension (trigram title similarity for threading); nothing existing is dropped or rewritten.
-- pg_trgm must exist before news_threads_title_trgm_idx (declared in schema.prisma, GIN gin_trgm_ops).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- CreateTable
CREATE TABLE "news_sources" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "host" TEXT,
    "type" TEXT NOT NULL,
    "reliability" DOUBLE PRECISION NOT NULL DEFAULT 0.5,
    "graded" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "news_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "news_threads" (
    "id" TEXT NOT NULL,
    "claim_key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "event_id" TEXT,
    "horizon_end" TIMESTAMPTZ(6),
    "first_seen" TIMESTAMPTZ(6) NOT NULL,
    "last_seen" TIMESTAMPTZ(6) NOT NULL,
    "importance" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "news_threads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "news_thread_members" (
    "id" TEXT NOT NULL,
    "thread_id" TEXT NOT NULL,
    "article_id" TEXT NOT NULL,
    "source_id" TEXT,
    "wire_group" TEXT,
    "added_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "news_thread_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "news_thread_views" (
    "id" TEXT NOT NULL,
    "thread_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "made_at" TIMESTAMPTZ(6) NOT NULL,
    "trigger" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "backfilled" BOOLEAN NOT NULL DEFAULT false,
    "corroboration" JSONB NOT NULL,
    "market" JSONB NOT NULL,
    "history" JSONB NOT NULL,
    "views" JSONB NOT NULL,
    "raw" JSONB,
    "first_due_at" TIMESTAMPTZ(6),
    "grades_complete" BOOLEAN NOT NULL DEFAULT false,
    "grades_note" TEXT,

    CONSTRAINT "news_thread_views_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "news_view_grades" (
    "id" TEXT NOT NULL,
    "view_id" TEXT NOT NULL,
    "underlying" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "probability" DOUBLE PRECISION NOT NULL,
    "graded_at" TIMESTAMPTZ(6) NOT NULL,
    "horizon_end" TIMESTAMPTZ(6) NOT NULL,
    "direction_hit" BOOLEAN,
    "move_atr" DOUBLE PRECISION NOT NULL,
    "in_band" BOOLEAN NOT NULL,
    "trade_pnl" DECIMAL(14,2),
    "paper_trade_id" TEXT,
    "backfilled" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "news_view_grades_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "news_kind_status" (
    "kind" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'context',
    "since" TIMESTAMPTZ(6) NOT NULL,
    "graded" INTEGER NOT NULL DEFAULT 0,
    "brier" DOUBLE PRECISION,
    "buckets" JSONB NOT NULL,
    "paper_pnl" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "owner_ok_at" TIMESTAMPTZ(6),
    "note" TEXT,

    CONSTRAINT "news_kind_status_pkey" PRIMARY KEY ("kind")
);

-- CreateTable
CREATE TABLE "event_risk_shadow" (
    "id" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "underlying" TEXT NOT NULL,
    "event_id" TEXT,
    "decision_ref" TEXT NOT NULL,
    "would_block" BOOLEAN NOT NULL,
    "outcome_pnl" DECIMAL(14,2),
    "outcome_at" TIMESTAMPTZ(6),

    CONSTRAINT "event_risk_shadow_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "news_sources_name_key" ON "news_sources"("name");

-- CreateIndex
CREATE INDEX "news_threads_status_last_seen_idx" ON "news_threads"("status", "last_seen");

-- CreateIndex
CREATE INDEX "news_threads_claim_key_idx" ON "news_threads"("claim_key");

-- CreateIndex
CREATE INDEX "news_threads_kind_last_seen_idx" ON "news_threads"("kind", "last_seen");

-- CreateIndex
CREATE INDEX "news_threads_title_trgm_idx" ON "news_threads" USING GIN ("title" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "news_thread_members_article_id_key" ON "news_thread_members"("article_id");

-- CreateIndex
CREATE INDEX "news_thread_members_thread_id_idx" ON "news_thread_members"("thread_id");

-- CreateIndex
CREATE INDEX "news_thread_views_grades_complete_first_due_at_idx" ON "news_thread_views"("grades_complete", "first_due_at");

-- CreateIndex
CREATE INDEX "news_thread_views_made_at_idx" ON "news_thread_views"("made_at");

-- CreateIndex
CREATE UNIQUE INDEX "news_thread_views_thread_id_revision_key" ON "news_thread_views"("thread_id", "revision");

-- CreateIndex
CREATE INDEX "news_view_grades_kind_graded_at_idx" ON "news_view_grades"("kind", "graded_at");

-- CreateIndex
CREATE UNIQUE INDEX "news_view_grades_view_id_underlying_key" ON "news_view_grades"("view_id", "underlying");

-- CreateIndex
CREATE INDEX "event_risk_shadow_at_idx" ON "event_risk_shadow"("at");

-- CreateIndex
CREATE INDEX "event_risk_shadow_outcome_at_idx" ON "event_risk_shadow"("outcome_at");

-- CreateIndex
CREATE UNIQUE INDEX "event_risk_shadow_decision_ref_underlying_key" ON "event_risk_shadow"("decision_ref", "underlying");

-- AddForeignKey
ALTER TABLE "news_thread_members" ADD CONSTRAINT "news_thread_members_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "news_threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "news_thread_views" ADD CONSTRAINT "news_thread_views_thread_id_fkey" FOREIGN KEY ("thread_id") REFERENCES "news_threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "news_view_grades" ADD CONSTRAINT "news_view_grades_view_id_fkey" FOREIGN KEY ("view_id") REFERENCES "news_thread_views"("id") ON DELETE CASCADE ON UPDATE CASCADE;

