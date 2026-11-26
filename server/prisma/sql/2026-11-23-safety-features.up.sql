-- Taint tracking, dry run and replay: additive only (new nullable columns or columns with defaults).
-- Safe to apply to a live database; `npm run db:setup` (prisma db push) applies the same change.
ALTER TABLE "Pipeline" ADD COLUMN IF NOT EXISTS "taintPolicy" TEXT;
ALTER TABLE "Run" ADD COLUMN IF NOT EXISTS "dryRun" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Run" ADD COLUMN IF NOT EXISTS "replayOfId" TEXT;
ALTER TABLE "Run" ADD COLUMN IF NOT EXISTS "replayFromNodeId" TEXT;
ALTER TABLE "RunEvent" ADD COLUMN IF NOT EXISTS "meta" JSONB;
