-- The smoke schema (B352). This file starts with a UTF-8 BOM on purpose:
-- an editor on Windows writes one, and it must not change the checksum (B348).
CREATE TABLE authors (
  id serial PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL UNIQUE
);

CREATE TABLE posts (
  id serial PRIMARY KEY,
  author_id integer NOT NULL REFERENCES authors (id) ON DELETE CASCADE,
  title text NOT NULL,
  body text NOT NULL,
  title_length integer GENERATED ALWAYS AS (length(title)) STORED
);
