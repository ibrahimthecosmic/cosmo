-- A slug is unique among live posts only (docs/soft-delete.md "Uniqueness
-- among live rows", B251): a soft-deleted post keeps its slug, and a new post
-- may take it. `pull` records the partial index as a live unique, so
-- `findOne({ where: { slug } })` stays a unique selector and an upsert by
-- slug restores nothing it cannot see.
ALTER TABLE posts DROP CONSTRAINT posts_slug_key;
CREATE UNIQUE INDEX posts_slug_live ON posts (slug) WHERE deleted_at IS NULL;
