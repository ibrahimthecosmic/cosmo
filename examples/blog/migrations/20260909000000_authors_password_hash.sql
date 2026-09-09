-- 20260909000000_authors_password_hash.sql
-- A column no read should carry by accident. Declared `Hidden<…>` in
-- src/models.ts, which keeps it out of every default projection
-- (specs/hidden-columns.md); an explicit `select` still reaches it.

ALTER TABLE authors ADD COLUMN password_hash text;
