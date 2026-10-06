-- 20261006000000_tenant_column_everywhere.sql
-- Tenant scopes (cosmo v0.16.0, docs/tenancy.md) reach only the tables that
-- carry the tenant column themselves: a scope never follows a parent. Comments
-- and task labels took their workspace from their task, so a scoped client
-- would have read every tenant's. Both get the column, filled from the task.
--
-- The references into tasks and labels are re-keyed to include the column
-- too, so Postgres itself refuses a comment on another workspace's task or a
-- label from another workspace — from `$execute` and every other tool, not
-- just from a scoped client.

ALTER TABLE comments ADD COLUMN workspace_id integer;
UPDATE comments SET workspace_id = tasks.workspace_id
  FROM tasks WHERE tasks.id = comments.task_id;
ALTER TABLE comments ALTER COLUMN workspace_id SET NOT NULL;

ALTER TABLE task_labels ADD COLUMN workspace_id integer;
UPDATE task_labels SET workspace_id = tasks.workspace_id
  FROM tasks WHERE tasks.id = task_labels.task_id;
ALTER TABLE task_labels ALTER COLUMN workspace_id SET NOT NULL;

-- The targets of the composite keys.
ALTER TABLE tasks ADD CONSTRAINT tasks_workspace_id_id_key
  UNIQUE (workspace_id, id);
ALTER TABLE labels ADD CONSTRAINT labels_workspace_id_id_key
  UNIQUE (workspace_id, id);

ALTER TABLE comments
  DROP CONSTRAINT comments_task_id_fkey,
  ADD CONSTRAINT comments_task_fkey FOREIGN KEY (workspace_id, task_id)
    REFERENCES tasks (workspace_id, id) ON DELETE CASCADE;

ALTER TABLE task_labels
  DROP CONSTRAINT task_labels_task_id_fkey,
  DROP CONSTRAINT task_labels_label_id_fkey,
  ADD CONSTRAINT task_labels_task_fkey FOREIGN KEY (workspace_id, task_id)
    REFERENCES tasks (workspace_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT task_labels_label_fkey FOREIGN KEY (workspace_id, label_id)
    REFERENCES labels (workspace_id, id) ON DELETE CASCADE;
