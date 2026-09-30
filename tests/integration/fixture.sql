-- The e2e fixture schema: exercises every pattern tests/models.ts encodes
-- (plans/history/implementation-plan.md M1 acceptance) plus the pull edge
-- cases — every scalar family, arrays, enums + domains, cross-schema
-- homonyms, unique/compound-unique (incl. overlapping constraints), generated
-- tsvector (weighted + concatenated), PostGIS with SRID, all six ranges,
-- partitioned tables, views, matviews, replica identities, join tables (incl.
-- self-join + unique-FK through).
CREATE EXTENSION IF NOT EXISTS postgis;
-- Extensible scalars (specs/extensible-scalars.md): types with no family
-- (citext, ltree — Opaque pass-through) and pgvector.
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS ltree;
CREATE EXTENSION IF NOT EXISTS vector;

-- Generated tsvectors carry explicit regconfigs (pull extracts them); the
-- database default backs the non-generated `places.plain_search`, so pin
-- it to 'simple' for deterministic tokenizing there.
DO $$ BEGIN
  EXECUTE format(
    'ALTER DATABASE %I SET default_text_search_config = ''simple''',
    current_database());
END $$;
SET default_text_search_config = 'simple';

CREATE TYPE revision_table AS ENUM ('Article', 'Video', 'Comment', 'legacy-note');
CREATE TYPE payment_status AS ENUM
  ('pending', 'settled', 'failed', 'refunded', 'disputed', 'charged_back', 'expired');
CREATE DOMAIN money_amount AS numeric(12,2);

CREATE SCHEMA auth;
-- Same-named type in another schema: qualified lookups must stay exact.
CREATE TYPE auth.revision_table AS ENUM ('grant', 'revoke');

CREATE TABLE users (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  tags text[] NOT NULL,
  scores integer[],
  big_scores bigint[],
  flags boolean[],
  ratio double precision,
  tiny smallint,
  approx real,
  settings jsonb NOT NULL,
  plain_json json,
  nickname character varying(120),
  country_code character(2),
  balance money_amount,
  legacy_blob xml,
  legacy_times timestamptz[],
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
ALTER TABLE users REPLICA IDENTITY USING INDEX users_email_key;

-- Cross-schema homonym: PascalCase collides with public.users → AuthUsers.
CREATE TABLE auth.users (
  id serial PRIMARY KEY,
  login text NOT NULL,
  level auth.revision_table NOT NULL
);

CREATE TABLE profiles (
  id integer PRIMARY KEY REFERENCES users (id),
  age integer,
  bio text,
  image text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE profiles REPLICA IDENTITY NOTHING;

-- Database comments (specs/cli.md "pull", step 4): pull renders them as JSDoc
-- on the base interfaces, generate --classes carries them onto the classes.
-- One multi-line with a blank line, one with a `*/` that must not close the
-- block, one on an enum type.
COMMENT ON TABLE users IS 'Registered accounts.

Soft-deleted rows keep their e-mail.';
COMMENT ON COLUMN users.email IS 'Login identity; unique, case-sensitive.';
COMMENT ON COLUMN profiles.bio IS 'Free text; a stray */ must not close the block.';
COMMENT ON TYPE payment_status IS 'Lifecycle of a payment.';

CREATE TABLE articles (
  id serial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users (id),
  slug text NOT NULL UNIQUE,
  tags text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- cosmo-maintained on the entry side (specs/timestamps-versions.md):
  -- UpdatedAt stamps, Version counts and guards.
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  deleted_at timestamptz
);

-- The i18n shadow table (specs/i18n.md `${Table}I18n` convention) with a
-- weighted generated tsvector over translated sources.
CREATE TABLE articles_i18n (
  -- Hard-deleting a parent cascades its translation rows (specs/i18n.md
  -- documents the ON DELETE CASCADE DDL expectation).
  article_id integer NOT NULL REFERENCES articles (id) ON DELETE CASCADE,
  lang text NOT NULL,
  title text NOT NULL,
  meta jsonb NOT NULL,
  content text NOT NULL,
  -- Per-lang stemming (specs/full-text-search.md i18n interaction): the
  -- CASE maps each row's lang to its regconfig; pull extracts the map.
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector(
      CASE lang WHEN 'bn' THEN 'simple'::regconfig
      ELSE 'english'::regconfig END, title), 'A') ||
    setweight(to_tsvector(
      CASE lang WHEN 'bn' THEN 'simple'::regconfig
      ELSE 'english'::regconfig END, content), 'B')
  ) STORED,
  PRIMARY KEY (article_id, lang)
);

CREATE TABLE videos (
  id serial PRIMARY KEY,
  author_id integer NOT NULL REFERENCES users (id),
  title text NOT NULL,
  url text NOT NULL,
  meta jsonb NOT NULL,
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', title), 'A') ||
    setweight(to_tsvector('simple', coalesce(meta ->> 'description', '')), 'C')
  ) STORED,
  CONSTRAINT author_title UNIQUE (author_id, title)
);

-- A column in more than one unique constraint (B49): `workspace_id` is in
-- both compound keys, and `slug` is single-column unique beside one of them.
-- The shape cosmo's own `subscription-setup --tenant-key` creates on any
-- table that already had a business key.
CREATE TABLE tickets (
  id serial PRIMARY KEY,
  workspace_id integer NOT NULL,
  number integer NOT NULL,
  slug text NOT NULL UNIQUE,
  title text NOT NULL,
  CONSTRAINT ticket_workspace_number UNIQUE (workspace_id, number),
  CONSTRAINT ticket_workspace_slug UNIQUE (workspace_id, slug)
);

CREATE TABLE comments (
  id serial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users (id),
  article_id integer NOT NULL REFERENCES articles (id),
  parent_id integer REFERENCES comments (id),
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Self-join join table → HasManyThrough both directions (specs/cli.md).
CREATE TABLE friend_ships (
  user_id integer NOT NULL REFERENCES users (id),
  friend_id integer NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, friend_id)
);
ALTER TABLE friend_ships REPLICA IDENTITY FULL;

-- Unique near-FK join table → HasOneThrough (articles → editor).
CREATE TABLE assignments (
  article_id integer PRIMARY KEY REFERENCES articles (id),
  editor_id integer NOT NULL REFERENCES users (id),
  note text
);

-- Polymorphic parent: the discriminator relation is entry-file-authored.
CREATE TABLE revisions (
  id serial PRIMARY KEY,
  entity revision_table NOT NULL,
  record_id integer NOT NULL,
  data jsonb NOT NULL
);

-- Polymorphic join rows (B105): a topic tags articles and videos through
-- one (taggable_type, taggable_id) pair, with no foreign key on the pair —
-- the through hops of the inverse side, both directions entry-authored.
CREATE TABLE topics (
  id serial PRIMARY KEY,
  name text NOT NULL UNIQUE
);
CREATE TABLE taggings (
  id serial PRIMARY KEY,
  topic_id integer NOT NULL REFERENCES topics (id),
  taggable_type text NOT NULL,
  taggable_id integer NOT NULL,
  UNIQUE (topic_id, taggable_type, taggable_id)
);

-- The scalar families (specs/scalars.md).
CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id integer REFERENCES users (id),
  amount numeric NOT NULL,
  fee bigint NOT NULL,
  receipt bytea,
  processing_time interval NOT NULL,
  settles_at time NOT NULL,
  settles_at_tz time with time zone,
  paid_on date NOT NULL,
  local_ts timestamp without time zone NOT NULL,
  is_test boolean NOT NULL DEFAULT false,
  status payment_status NOT NULL
);

-- PostGIS (specs/postgis.md): typed + SRID'd columns and a bare geometry;
-- plus a non-generated tsvector (trigger-maintained pattern).
CREATE TABLE places (
  id serial PRIMARY KEY,
  user_id integer REFERENCES users (id),
  name text NOT NULL,
  location geography(Point, 4326) NOT NULL,
  footprint geometry(Polygon, 3857),
  route geometry(LineString),
  any_geom geometry,
  plain_search tsvector
);

-- All six built-in ranges (specs/ranges.md).
CREATE TABLE bookings (
  id serial PRIMARY KEY,
  user_id integer REFERENCES users (id),
  period tstzrange NOT NULL,
  seats int4range NOT NULL,
  price numrange,
  stay daterange NOT NULL,
  ticket_block int8range NOT NULL,
  local_window tsrange NOT NULL
);

-- Partitioned table (specs/partitions.md): partition key inside the PK;
-- children must never surface.
CREATE TABLE page_views (
  id bigserial,
  occurred_at timestamptz NOT NULL,
  path text NOT NULL,
  user_id integer,
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);
CREATE TABLE page_views_2026 PARTITION OF page_views
  FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');

CREATE VIEW article_stats AS
  SELECT a.id AS article_id, a.slug, count(c.id) AS comment_count
  FROM articles a LEFT JOIN comments c ON c.article_id = a.id
  GROUP BY a.id;

CREATE MATERIALIZED VIEW trending_articles AS
  SELECT id AS article_id, slug FROM articles;

-- M3 shapes: a PK-less table addressed through its unique column, an
-- all-defaults table (INSERT … DEFAULT VALUES), and an untagged
-- through-target (labels) so through `delete` hard-deletes.
CREATE TABLE api_keys (
  token text NOT NULL UNIQUE,
  label text NOT NULL
);
CREATE TABLE counters (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY
);
CREATE TABLE labels (
  id serial PRIMARY KEY,
  name text NOT NULL UNIQUE
);
CREATE TABLE article_labels (
  article_id integer NOT NULL REFERENCES articles (id),
  label_id integer NOT NULL REFERENCES labels (id),
  PRIMARY KEY (article_id, label_id)
);

-- Extensible scalars (specs/extensible-scalars.md): Opaque columns (a
-- case-insensitive unique handle, an ltree path, an array of an unmapped
-- element type) and vectors (dimensioned + bare), owned by a user so the
-- include path exercises the jsonb transport.
CREATE TABLE documents (
  id serial PRIMARY KEY,
  user_id integer REFERENCES users (id),
  handle citext NOT NULL UNIQUE,
  path ltree NOT NULL,
  aliases citext[],
  embedding vector(3),
  any_vec vector NOT NULL
);

-- Colliding belongsTo derivations (coach_id and "coachId" both strip to
-- Coach) + a third FK so this is never join-table-detected.
CREATE TABLE edge_cases (
  id serial PRIMARY KEY,
  coach_id integer REFERENCES users (id),
  "coachId" integer REFERENCES users (id),
  auth_user_id integer REFERENCES auth.users (id)
);
