// Custom-column configuration (specs/custom-columns.md): the behaviour behind
// the `CustomSql` column the entry file declares. Handed to `createClient` as
// `custom`, and typed against the models, so a wrong column name, value type
// or argument fails to compile here rather than at the first query.
import { defineCustom } from 'cosmo';
import type { Models } from './models.ts';

const define = defineCustom<Models>();

export const custom = {
  task: define('task', {
    expressions: {
      // Sees the model's own columns unqualified; must evaluate to the
      // declared carrier. A task with no due date is never overdue, and a
      // finished one stops being overdue the moment it is done.
      overdue: {
        sql: (sql, { asOf }) =>
          sql`(due_at is not null and status <> 'done' and due_at < ${asOf}::timestamptz)`,
      },
    },
  }),
};
