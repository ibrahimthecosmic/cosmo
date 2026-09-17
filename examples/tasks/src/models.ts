// cosmo entry file — user-owned. `cosmo pull` appends stubs for new
// tables but never edits existing lines; every model gets its public
// name and authored semantics here.
import type {
  CustomSql,
  DeletedAt,
  Hidden,
  ModelEntry,
  Nullable,
  UpdatedAt,
  Version,
} from 'cosmo';
import type {
  CommentsBase,
  LabelsBase,
  MembershipsBase,
  TaskLabelsBase,
  TasksBase,
  UsersBase,
  WorkspacesBase,
} from './models.base.ts';

export interface Comment extends CommentsBase {
  // A deleted comment stays in the table — the task's history keeps its shape
  // — but no default read sees it (specs/soft-delete.md).
  deletedAt: DeletedAt<Date>;
}

export interface Label extends LabelsBase {}

export interface Membership extends MembershipsBase {}

export interface TaskLabel extends TaskLabelsBase {}

export interface Task extends TasksBase {
  deletedAt: DeletedAt<Date>;
  // Maintained by cosmo on every create/update it compiles: the stamp moves,
  // the counter increments, and `ifVersion` turns the counter into an
  // optimistic lock on the singular verbs (specs/timestamps-versions.md).
  updatedAt: UpdatedAt<Date>;
  version: Version<number>;
  // "Is this task past its due date, as of the moment the request was
  // served?" — a SQL expression the app can select, filter and order by, with
  // the instant supplied at every use site (specs/raw-sql.md).
  overdue: CustomSql<boolean, { asOf: Date }>;
}

export interface User extends UsersBase {
  // In the table, out of every default projection: it filters and writes like
  // any other column, and only a query that names it in `select` carries it
  // (specs/hidden-columns.md). A password hash must never reach a response by
  // accident.
  passwordHash: Hidden<string>;
}

export interface Workspace extends WorkspacesBase {}

export type Models = {
  comment: ModelEntry<Comment>;
  label: ModelEntry<Label>;
  membership: ModelEntry<Membership>;
  taskLabel: ModelEntry<TaskLabel>;
  task: ModelEntry<Task>;
  user: ModelEntry<User>;
  workspace: ModelEntry<Workspace>;
};

// `Nullable` is re-exported for the app's own helpers.
export type { Nullable };
