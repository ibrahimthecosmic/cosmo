-- Deterministic seed rows for the read-path suite (loaded after fixture.sql).
INSERT INTO users
  (name, email, tags, scores, big_scores, flags, ratio, tiny, approx,
   settings, plain_json, nickname, country_code, balance, legacy_blob,
   legacy_times, created_at, updated_at, deleted_at)
VALUES
  ('Alice', 'alice@example.com', '{a,b}', '{1,2}', '{9007199254740993}',
   '{t}', 0.5, 3, 1.5,
   '{"theme":"dark","level":3,"features":["x","y"],"profile":{"public":true}}',
   '{"a":1}', 'ally', 'US', 12.34, '<x/>',
   '{"2026-01-01T00:00:00Z"}',
   '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', NULL),
  ('Bob', 'bob@example.com', '{b,c}', NULL, NULL, NULL, NULL, NULL, NULL,
   '{"theme":"light","level":1}', NULL, NULL, 'DE', NULL, NULL, NULL,
   '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z', NULL),
  ('Carol', 'carol@example.com', '{}', NULL, NULL, NULL, NULL, NULL, NULL,
   '{}', NULL, NULL, NULL, NULL, NULL, NULL,
   '2026-01-04T00:00:00Z', '2026-01-04T00:00:00Z', '2026-02-01T00:00:00Z');

INSERT INTO profiles (id, age, bio, image) VALUES (1, 30, 'hi there', NULL);

INSERT INTO articles (user_id, slug, tags, created_at, deleted_at) VALUES
  (1, 'hello', '{t1}', '2026-01-05T00:00:00Z', NULL),
  (2, 'bye', '{}', '2026-01-06T00:00:00Z', '2026-03-01T00:00:00Z'),
  (1, 'third', '{t1,t2}', '2026-01-07T00:00:00Z', NULL);

INSERT INTO articles_i18n (article_id, lang, title, meta, content) VALUES
  (1, 'en', 'Hello', '{"description":"greeting","keywords":["hi"]}',
   'hello world content'),
  (1, 'bn', 'Halo', '{"description":"ovibadon","keywords":["hi"]}',
   'bengali content'),
  (2, 'en', 'Goodbye', '{"description":"farewell","keywords":[]}',
   'goodbye content'),
  (3, 'bn', 'Tritiyo', '{"description":"third one","keywords":[]}',
   'tritiyo content');

INSERT INTO videos (author_id, title, url, meta) VALUES
  (1, 'Sailing boats', 'https://v/1', '{"description":"sailing the sea"}'),
  (2, 'Cooking pasta', 'https://v/2', '{"description":"pasta at home"}');

INSERT INTO comments (user_id, article_id, parent_id, content, created_at)
VALUES
  (2, 1, NULL, 'first comment', '2026-01-10T00:00:00Z'),
  (1, 1, 1, 'a reply', '2026-01-11T00:00:00Z'),
  (1, 3, NULL, 'on third', '2026-01-12T00:00:00Z');

INSERT INTO friend_ships (user_id, friend_id) VALUES (1, 2), (2, 1), (1, 3);

INSERT INTO assignments (article_id, editor_id, note) VALUES (1, 2, 'ed');

INSERT INTO revisions (entity, record_id, data) VALUES
  ('Article', 1, '{"comment":"article rev"}'),
  ('Video', 1, '{"comment":"video rev"}'),
  ('Comment', 2, '{"comment":"comment rev"}'),
  ('legacy-note', 1, '{"comment":"legacy rev"}');

-- Article 1 and video 1 share an id: only the taggable_type tells their
-- taggings apart (B105).
INSERT INTO topics (name) VALUES ('sea'), ('food');
INSERT INTO taggings (topic_id, taggable_type, taggable_id) VALUES
  (1, 'Article', 1),
  (1, 'Video', 1),
  (2, 'Video', 1),
  (2, 'Article', 3);

INSERT INTO payments
  (id, user_id, amount, fee, receipt, processing_time, settles_at,
   settles_at_tz, paid_on, local_ts, is_test, status)
VALUES
  ('00000000-0000-0000-0000-000000000001', 1, 12.345, 9007199254740993,
   '\xdeadbeef', '1 hour', '12:30:00', '12:30:00+00', '2026-03-01',
   '2026-03-01 10:00:00', false, 'settled'),
  ('00000000-0000-0000-0000-000000000002', 2, 5, 1, NULL, '2 days',
   '08:00:00', NULL, '2026-04-01', '2026-04-01 08:00:00', true, 'pending');

INSERT INTO places
  (user_id, name, location, footprint, route, any_geom, plain_search)
VALUES
  (1, 'Berlin', ST_GeographyFromText('SRID=4326;POINT(13.4 52.5)'),
   ST_GeomFromText('POLYGON((0 0,0 10,10 10,10 0,0 0))', 3857),
   ST_GeomFromText('LINESTRING(0 0,1 1)', 4326),
   ST_GeomFromText('POINT(1 2)', 4326),
   to_tsvector('simple', 'hello world')),
  (NULL, 'Paris', ST_GeographyFromText('SRID=4326;POINT(2.35 48.85)'),
   NULL, NULL, NULL, NULL);

INSERT INTO documents (user_id, handle, path, aliases, embedding, any_vec)
VALUES
  (1, 'Readme', 'docs.guide.intro', '{"README","Read-Me"}', '[1,0,0]', '[1]'),
  (1, 'Api', 'docs.api', NULL, '[0,1,0]', '[1,2]'),
  (NULL, 'Orphan', 'misc', NULL, NULL, '[0]');

INSERT INTO bookings
  (user_id, period, seats, price, stay, ticket_block, local_window)
VALUES
  (1, '["2026-01-01T00:00:00Z","2026-02-01T00:00:00Z")', '[1,5)',
   '[10.5,20)', '[2026-01-01,2026-01-05]', '[100,200)',
   '[2026-01-01 10:00,2026-01-01 12:00)'),
  (1, '["2026-03-01T00:00:00Z",)', 'empty', NULL, '[2026-03-01,2026-03-02)',
   '[9007199254740000,9007199254740993)', '[2026-03-01 10:00,)');

INSERT INTO page_views (occurred_at, path, user_id) VALUES
  ('2026-05-01T00:00:00Z', '/a', 1),
  ('2026-05-02T00:00:00Z', '/a', 2),
  ('2026-05-03T00:00:00Z', '/b', NULL);

INSERT INTO auth.users (login, level) VALUES ('root', 'grant');

INSERT INTO edge_cases (coach_id, "coachId", auth_user_id) VALUES (1, 2, 1);

REFRESH MATERIALIZED VIEW trending_articles;

-- M3 seed: labels linked through article_labels, and a PK-less api key.
INSERT INTO labels (name) VALUES ('news'), ('tech'), ('idle');
INSERT INTO article_labels (article_id, label_id) VALUES (1, 1), (1, 2), (3, 1);
INSERT INTO api_keys (token, label) VALUES ('k-alpha', 'alpha');
