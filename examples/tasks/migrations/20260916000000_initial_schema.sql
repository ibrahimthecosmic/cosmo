-- 20260916000000_initial_schema.sql
-- A multi-tenant task tracker: workspaces own everything, users belong to
-- workspaces through memberships, tasks carry labels and comments. Applied by
-- `cosmo migrate` (see README.md); live queries additionally need
-- `wal_level = logical` and the publication `cosmo subscription-setup` creates.

CREATE TYPE task_status AS ENUM ('todo', 'doing', 'blocked', 'done');

CREATE TABLE workspaces (
  id serial PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id serial PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The tenancy edge: which users may see which workspace. Compound primary key,
-- no surrogate id — the pair is the identity.
CREATE TABLE memberships (
  workspace_id integer NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE labels (
  id serial PRIMARY KEY,
  workspace_id integer NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  name text NOT NULL,
  color text NOT NULL DEFAULT '#8a8a8a',
  UNIQUE (workspace_id, name)
);

CREATE TABLE tasks (
  id serial PRIMARY KEY,
  workspace_id integer NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  number integer NOT NULL,
  title text NOT NULL,
  body text,
  status task_status NOT NULL DEFAULT 'todo',
  priority smallint NOT NULL DEFAULT 2,
  assignee_id integer REFERENCES users (id) ON DELETE SET NULL,
  due_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  UNIQUE (workspace_id, number)
);

CREATE TABLE task_labels (
  task_id integer NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  label_id integer NOT NULL REFERENCES labels (id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, label_id)
);

CREATE TABLE comments (
  id serial PRIMARY KEY,
  task_id integer NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  author_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- The board reads by (workspace, status) and the "my work" view by
-- (workspace, assignee); both are per-tenant, which every index here assumes.
CREATE INDEX tasks_workspace_status_idx ON tasks (workspace_id, status);
CREATE INDEX tasks_workspace_assignee_idx ON tasks (workspace_id, assignee_id);
CREATE INDEX comments_task_idx ON comments (task_id);

COMMENT ON TABLE tasks IS 'One unit of work inside a workspace.';
COMMENT ON COLUMN tasks.number IS 'Per-workspace sequential number shown in the UI (WS-12).';
COMMENT ON COLUMN tasks.version IS 'Optimistic-lock counter; cosmo bumps it on every update it compiles.';
