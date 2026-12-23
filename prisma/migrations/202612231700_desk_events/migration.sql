-- What happened in the app and which desk run saw it (stage 3, 2026-12-23): a restart or a failed run loses nothing.
CREATE TABLE "desk_events" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT,
    "what" JSONB NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "closed_at" TIMESTAMPTZ(6),
    "outcome" TEXT,
    "run_id" TEXT,

    CONSTRAINT "desk_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "desk_events_user_id_at_idx" ON "desk_events"("user_id", "at");
