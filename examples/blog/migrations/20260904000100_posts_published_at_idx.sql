-- 20260904000100_posts_published_at_idx.sql
-- A concurrent index cannot run inside a transaction block, so this file opts
-- out; its statements are idempotent because a failure mid-file leaves the
-- earlier ones applied (specs/migrations.md).
-- cosmo: no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS posts_published_at_idx
  ON posts (published_at);
