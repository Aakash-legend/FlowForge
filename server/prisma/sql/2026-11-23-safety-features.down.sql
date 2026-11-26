-- Rollback of 2026-11-23-safety-features.up.sql. Deploy the previous code first (it doesn't read these columns),
-- then run this. Drops only the columns the up script added; dry-run and replay runs stay as ordinary runs.
ALTER TABLE "RunEvent" DROP COLUMN IF EXISTS "meta";
ALTER TABLE "Run" DROP COLUMN IF EXISTS "replayFromNodeId";
ALTER TABLE "Run" DROP COLUMN IF EXISTS "replayOfId";
ALTER TABLE "Run" DROP COLUMN IF EXISTS "dryRun";
ALTER TABLE "Pipeline" DROP COLUMN IF EXISTS "taintPolicy";
