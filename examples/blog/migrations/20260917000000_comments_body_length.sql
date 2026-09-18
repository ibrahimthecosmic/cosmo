-- A column the database computes (specs/generated-columns.md): `pull` emits
-- it as `Generated<…>`, so it reads, filters and sorts like any column and no
-- payload may write it. Postgres refuses such a write itself (428C9); the tag
-- is what makes the refusal a compile error instead.
ALTER TABLE comments
  ADD COLUMN body_length integer GENERATED ALWAYS AS (length(body)) STORED;
