-- 20260907000000_posts_versioning.sql
-- Two columns cosmo maintains once the entry elects them (UpdatedAt /
-- Version, specs/timestamps-versions.md): the stamp advances and the counter
-- increments on every create and update cosmo compiles; `ifVersion` turns the
-- counter into an optimistic lock. The defaults only matter for rows written
-- outside cosmo.
ALTER TABLE posts
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN version integer NOT NULL DEFAULT 1;
