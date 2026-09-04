-- 20260904000000_initial_schema.sql
-- The blog's schema. Applied by `cosmo migrate` (see README.md); live queries
-- additionally need `wal_level = logical` on the server and the publication
-- `cosmo subscription-setup` creates.

CREATE TABLE authors (
  id serial PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE posts (
  id serial PRIMARY KEY,
  author_id integer NOT NULL REFERENCES authors (id),
  slug text NOT NULL UNIQUE,
  tags text[] NOT NULL DEFAULT '{}',
  meta jsonb NOT NULL DEFAULT '{}',
  published_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Translations live in a shadow table named `<table>_i18n`, keyed on
-- (parent FK, lang); cosmo joins/writes it silently (specs/i18n.md).
CREATE TABLE posts_i18n (
  post_id integer NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
  lang text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  PRIMARY KEY (post_id, lang)
);

CREATE TABLE comments (
  id serial PRIMARY KEY,
  post_id integer NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
  author_id integer NOT NULL REFERENCES authors (id),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
